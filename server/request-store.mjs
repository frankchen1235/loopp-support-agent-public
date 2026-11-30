import { randomBytes, randomUUID } from 'node:crypto';
import { hash, one } from './data.mjs';

export class TurnError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const isId = (value) => typeof value === 'string' && uuid.test(value);
export const requestStatuses = ['OPEN', 'REFERRED', 'IN_REVIEW', 'WAITING_FOR_CUSTOMER', 'RESOLVED'];
const codeFormat = /^[A-Za-z0-9_-]{32}$/;

export async function addRequest(tx, sessionId) {
  const request = await one(tx, 'INSERT INTO support_requests (session_id) VALUES ($1) RETURNING id', [sessionId]);
  await tx.query("INSERT INTO request_status_history (request_id,status,actor) VALUES ($1,'OPEN','customer')", [request.id]);
}

export async function changeRequestStatus(tx, request, status, actor) {
  if (request.status === status) return;
  await tx.query('UPDATE support_requests SET status=$2,updated_at=now() WHERE id=$1', [request.id, status]);
  await tx.query('INSERT INTO request_status_history (request_id,status,actor) VALUES ($1,$2,$3)', [request.id, status, actor]);
}

export function createRequestStore(db) {
  const get = (sessionId) => one(db, 'SELECT id,status,updated_at FROM support_requests WHERE session_id=$1', [sessionId]);

  async function issueAccess(sessionId) {
    const token = randomUUID();
    await db.transaction(async (tx) => {
      const request = await one(tx, 'SELECT id FROM support_requests WHERE session_id=$1', [sessionId]);
      if (!request) throw new TurnError(404, 'Support request not found.');
      await tx.query('DELETE FROM request_access WHERE request_id=$1 AND expires_at<=now()', [request.id]);
      await tx.query("INSERT INTO request_access VALUES ($1,$2,now()+interval '24 hours')", [hash(token), request.id]);
    });
    return token;
  }

  async function resolveAccess(token) {
    if (!isId(token)) return undefined;
    const row = await one(db,
      'SELECT r.session_id FROM request_access a JOIN support_requests r ON r.id=a.request_id ' +
      'WHERE a.token_hash=$1 AND a.expires_at>now() UNION ALL ' +
      'SELECT session_id FROM support_requests WHERE session_id=$2 AND legacy_access_until>now() LIMIT 1',
      [hash(token), token]);
    return row?.session_id;
  }

  async function generateCode(sessionId) {
    const code = randomBytes(24).toString('base64url');
    const updated = await one(db, 'UPDATE support_requests SET resume_hash=$2 WHERE session_id=$1 RETURNING id',
      [sessionId, hash(code)]);
    if (!updated) throw new TurnError(404, 'Support request not found.');
    return code;
  }

  async function resume(code) {
    if (typeof code !== 'string' || !codeFormat.test(code.trim())) return undefined;
    const row = await one(db, 'SELECT session_id FROM support_requests WHERE resume_hash=$1', [hash(code.trim())]);
    return row?.session_id;
  }

  async function list(status, updatedSince = null) {
    if (status !== 'all' && !requestStatuses.includes(status)) throw new TurnError(400, 'Unknown request status.');
    return (await db.query(
      'SELECT r.id,r.status,r.updated_at,c.name AS customer_name,' +
      ' (SELECT reference FROM tickets WHERE session_id=r.session_id ORDER BY reference LIMIT 1) AS ticket' +
      ' FROM support_requests r JOIN sessions s ON s.id=r.session_id JOIN customers c ON c.id=s.owner_id' +
      " WHERE ($1='all' OR r.status=$1) AND EXISTS (SELECT 1 FROM messages WHERE session_id=s.id)" +
      ' AND ($2::timestamptz IS NULL OR r.updated_at >= $2::timestamptz)' +
      ' ORDER BY r.updated_at DESC,r.id DESC LIMIT 100', [status, updatedSince])).rows;
  }

  async function detail(id) {
    if (!isId(id)) throw new TurnError(404, 'Support request not found.');
    const request = await one(db,
      'SELECT r.id,r.status,r.updated_at,r.session_id,c.name AS customer_name,o.product_name,o.order_id' +
      ' FROM support_requests r JOIN sessions s ON s.id=r.session_id JOIN customers c ON c.id=s.owner_id' +
      ' LEFT JOIN order_lines o ON o.id=s.active_line WHERE r.id=$1', [id]);
    if (!request) throw new TurnError(404, 'Support request not found.');
    const { session_id: sessionId, ...summary } = request;
    const [transcript, history, tickets] = await Promise.all([
      db.query('SELECT position,role,text FROM messages WHERE session_id=$1 ORDER BY position', [sessionId]),
      db.query('SELECT position,status,actor,created_at FROM request_status_history WHERE request_id=$1 ORDER BY position', [id]),
      db.query('SELECT t.reference,t.reason,t.citations FROM tickets t JOIN turns ON turns.session_id=t.session_id' +
        ' AND turns.id=t.turn_id WHERE t.session_id=$1 ORDER BY turns.started_at,t.reference', [sessionId]),
    ]);
    return { ...summary, messages: transcript.rows, history: history.rows, tickets: tickets.rows };
  }

  async function update(id, { status, reply, actionId }) {
    if (!isId(id)) throw new TurnError(404, 'Support request not found.');
    if (!requestStatuses.includes(status) || typeof reply !== 'string' || reply.trim().length > 2000 ||
        (reply.trim() && !isId(actionId))) throw new TurnError(400, 'Enter a valid status and reply.');
    const text = reply.trim();
    return db.transaction(async (tx) => {
      const session = await one(tx,
        'SELECT s.id,s.lease_until>now() AS busy FROM sessions s JOIN support_requests r ON r.session_id=s.id ' +
        'WHERE r.id=$1 FOR UPDATE OF s', [id]);
      if (!session) throw new TurnError(404, 'Support request not found.');
      if (session.busy) throw new TurnError(409, 'The customer’s current turn is still running. Try again shortly.');
      const request = await one(tx, 'SELECT id,status FROM support_requests WHERE id=$1 FOR UPDATE', [id]);
      if (text) {
        const inserted = await one(tx, "INSERT INTO messages (session_id,role,text,staff_action_id) VALUES ($1,'staff',$2,$3)" +
          ' ON CONFLICT (staff_action_id) DO NOTHING RETURNING position', [session.id, text, actionId]);
        if (!inserted) {
          const saved = await one(tx, 'SELECT session_id,text FROM messages WHERE staff_action_id=$1', [actionId]);
          if (saved?.session_id !== session.id || saved.text !== text) throw new TurnError(409, 'That reply ID has already been used.');
          return;
        }
        await tx.query('UPDATE support_requests SET updated_at=now() WHERE id=$1', [id]);
      }
      const nextStatus = text && (status === 'OPEN' || status === 'REFERRED') ? 'IN_REVIEW' : status;
      if (['IN_REVIEW', 'WAITING_FOR_CUSTOMER', 'RESOLVED'].includes(nextStatus)) {
        await tx.query('UPDATE sessions SET pending_quote=NULL WHERE id=$1 AND pending_quote IS NOT NULL', [session.id]);
      }
      await changeRequestStatus(tx, request, nextStatus, 'staff');
    });
  }

  return { get, issueAccess, resolveAccess, generateCode, resume, list, detail, update };
}
