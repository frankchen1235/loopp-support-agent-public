import { randomUUID } from 'node:crypto';
import { demoAccountIds, one, today } from './data.mjs';
import { citationText, concepts, damageEligibility } from './policies.mjs';
import { isDamageClaim, promptVersion } from './model.mjs';
import { createRefundReview, specialistProviders } from './orchestration.mjs';
import { amount, createRefundAgent } from './refund.mjs';
import { answerPolicyQuestion } from './policy-faq.mjs';
import { routeRequest, understandRequest } from './routing.mjs';
import { createTurnRuntime, faults } from './runtime.mjs';
import { addRequest, changeRequestStatus, createRequestStore, isId, TurnError } from './request-store.mjs';

export { faults, isId, TurnError };
const reference = (prefix) => prefix + '-' + randomUUID().slice(0, 12).replace('-', '').toUpperCase();
const redact = (input) => ({ characters: input.length, topic: Object.keys(concepts).filter((key) => concepts[key].test(input)) });
const rate = (value) => typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) && Number(value) >= 0
  ? Number(value) : null;

function contextAccount(account, date) {
  const contractStatus = account.tier === 'Standard' ? 'none' : account.ends >= date ? 'active' : 'expired';
  return { id: account.id, name: account.name, tier: account.tier, contractStatus,
    effectiveTier: contractStatus === 'active' ? 'Plus' : 'Standard' };
}

export function createAgent(db, { embedding, model, date = today, now = Date.now, env = process.env,
  specialists = specialistProviders(env), accountIds = demoAccountIds }) {
  const { reviewDamage } = createRefundReview({ specialists });
  const refund = createRefundAgent({ db, embedding, reviewDamage, issueMockRefund, date, now });
  const requestStore = createRequestStore(db);
  const running = new Set();
  const activeSession = async (id) => isId(id) && one(db,
    'SELECT * FROM sessions WHERE id=$1 AND owner_id=ANY($2::text[])', [id, accountIds]);
  const knownText = ['gpt-4o-mini', 'gpt-4o-mini-2024-07-18'].includes(env.OPENAI_TEXT_MODEL || 'gpt-4o-mini');
  const knownStt = (env.OPENAI_TRANSCRIBE_MODEL || 'gpt-live-transcribe') === 'gpt-live-transcribe';
  const knownTts = (env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts') === 'gpt-4o-mini-tts';
  const inputRate = rate(env.LOOPP_TEXT_INPUT_USD_PER_MILLION) ?? (knownText ? 0.15 : null);
  const outputRate = rate(env.LOOPP_TEXT_OUTPUT_USD_PER_MILLION) ?? (knownText ? 0.60 : null);
  const sttRate = rate(env.LOOPP_STT_USD_PER_AUDIO_MINUTE) ?? (knownStt ? 0.017 : null);
  const ttsRate = rate(env.LOOPP_TTS_USD_PER_AUDIO_MINUTE) ?? (knownTts ? 0.015 : null);

  async function accounts() {
    const result = await db.query('SELECT id,name,tier,membership_ends::text AS ends FROM customers ' +
      'WHERE id=ANY($1::text[]) ORDER BY array_position($1::text[],id)', [accountIds]);
    return result.rows.map((account) => {
      const { effectiveTier, ...clientAccount } = contextAccount(account, date());
      return clientAccount;
    });
  }

  async function createSession(ownerId) {
    if (!accountIds.includes(ownerId) || !await one(db, 'SELECT id FROM customers WHERE id=$1', [ownerId])) {
      throw new TurnError(400, 'Select a demo account.');
    }
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.query('INSERT INTO sessions (id,owner_id) VALUES ($1,$2)', [id, ownerId]);
      await addRequest(tx, id);
    });
    return id;
  }

  async function snapshot(id) {
    const session = await activeSession(id);
    if (!session) throw new TurnError(404, 'Select a demo account to continue.');
    const [request, messages, refunds, tickets, traces] = await Promise.all([
      requestStore.get(id),
      db.query("SELECT coalesce(turn_id::text,'staff-' || position::text) AS turn_id,role,text " +
        'FROM messages WHERE session_id=$1 ORDER BY position', [id]),
      db.query('SELECT reference,paid_cents,currency FROM refunds WHERE session_id=$1 ORDER BY created_at', [id]),
      db.query('SELECT reference,reason FROM tickets WHERE session_id=$1', [id]),
      db.query('SELECT t.id,t.mode,t.outcome,t.metrics,r.step,r.tool,r.status,r.detail,r.elapsed_ms ' +
        'FROM turns t LEFT JOIN tool_runs r ON (t.session_id,t.id)=(r.session_id,r.turn_id) ' +
        'WHERE t.session_id=$1 ORDER BY t.started_at,r.step', [id]),
    ]);
    const trace = new Map();
    for (const row of traces.rows) {
      if (!trace.has(row.id)) trace.set(row.id, { id: row.id, mode: row.mode, outcome: row.outcome, metrics: row.metrics, tools: [] });
      if (row.tool) trace.get(row.id).tools.push({ step: row.step, tool: row.tool, status: row.status,
        detail: row.detail, elapsedMs: row.elapsed_ms });
    }
    return {
      accountId: session.owner_id, request, messages: messages.rows, refunds: refunds.rows, tickets: tickets.rows,
      quote: ['OPEN', 'REFERRED'].includes(request.status) && session.pending_quote?.expiresAt > now() &&
        isDamageClaim(session.pending_quote.claim) ? {
        amount: amount(session.pending_quote.paidCents, session.pending_quote.currency), expiresAt: session.pending_quote.expiresAt,
      } : null,
      traces: [...trace.values()], fault: session.fault,
    };
  }

  async function setFault(id, fault) {
    if (!await activeSession(id)) throw new TurnError(404, 'Select a demo account to continue.');
    if (fault !== null && !faults.includes(fault)) throw new TurnError(400, 'Unknown demo fault.');
    await db.query('UPDATE sessions SET fault=$2 WHERE id=$1', [id, fault]);
  }

  async function issueMockRefund(id, account, order, quote, evidence, signal) {
    return db.transaction(async (tx) => {
      const locked = await one(tx, 'SELECT * FROM sessions WHERE id=$1 FOR UPDATE', [id]);
      if (locked?.owner_id !== account.id || order.owner_id !== account.id) return null;
      const prior = await one(tx, 'SELECT * FROM refunds WHERE session_id=$1 AND line_id=$2', [id, order.id]);
      if (prior) return prior;
      const freshOrder = await one(tx, 'SELECT *, delivered_on::text AS delivered_on FROM order_lines WHERE id=$1 AND owner_id=$2 FOR SHARE', [order.id, account.id]);
      const freshMember = await one(tx, 'SELECT *, membership_ends::text AS ends FROM customers WHERE id=$1 FOR SHARE', [account.id]);
      const current = locked.pending_quote;
      if (!freshOrder || !freshMember || !current || current.id !== quote.id || current.expiresAt <= now() ||
          !isDamageClaim(current.claim) || current.claim !== quote.claim ||
          current.sessionId !== id || current.lineId !== freshOrder.id || current.paidCents !== freshOrder.paid_cents ||
          current.currency !== freshOrder.currency || freshOrder.refund_status !== 'none' || freshOrder.seller_type !== 'direct') return null;
      // Serialize against ingestion and compare the entire active authorization scope, including new conflicting versions.
      await tx.query('SELECT pg_advisory_xact_lock_shared(914011)');
      const tier = contextAccount(freshMember, date()).effectiveTier;
      const { rows } = await tx.query('SELECT id,version,content_hash FROM policies WHERE active AND $1=ANY(tiers) ' +
        "AND 'direct'=ANY(sellers) AND (seller_id IS NULL OR seller_id=$2) AND topic IN ('damage-window','damage-refund')",
      [tier, freshOrder.seller_id]);
      const versions = (list) => list.map((p) => [p.id, p.version, p.policyHash ?? p.content_hash].join('/')).sort().join('|');
      if (versions(rows) !== current.versions || versions(evidence) !== current.versions ||
          damageEligibility({ decision: 'supported', evidence }, freshOrder, date()).decision !== 'quote') return null;
      signal.throwIfAborted();
      const refund = await one(tx, 'INSERT INTO refunds (session_id,line_id,paid_cents,currency,policy_versions,reference) ' +
        'VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [id, freshOrder.id, freshOrder.paid_cents, freshOrder.currency, JSON.stringify(current.versions.split('|')), reference('RF')]);
      await tx.query('UPDATE sessions SET pending_quote=NULL WHERE id=$1', [id]);
      return refund;
    });
  }

  async function runTurn({ sessionId: id, turnId, mode, text, signal: upstream, send = () => {} }) {
    if (!isId(id)) throw new TurnError(404, 'Select a demo account to continue.');
    if (!isId(turnId) || !['chat', 'voice'].includes(mode) || typeof text !== 'string' || !text.trim() || text.length > 1000) {
      throw new TurnError(400, 'Enter a message of 1–1,000 characters.');
    }
    if (running.has(id)) throw new TurnError(409, 'A turn is already running. Try again when it finishes.');
    running.add(id);
    const started = performance.now();
    const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(upstream ? [upstream] : [])]);
    let sequence = 0;
    let firstEventMs = null;
    let firstAnswerMs = null;
    let modelUsage = null;
    let modelTokens = null;
    let decision;
    let outcome = 'completed';
    let answer = '';
    let opened = false;
    let leased = false;
    let empathetic = false;
    const elapsed = () => Math.round(performance.now() - started);
    const emit = (type, data = {}) => {
      if (upstream?.aborted) return;
      firstEventMs ??= elapsed();
      if (type === 'answer.delta') firstAnswerMs ??= elapsed();
      send({ type, turnId, sequence: ++sequence, ...data });
    };
    const runtime = createTurnRuntime({ db, sessionId: id, turnId, signal, emit, elapsed });
    const { run: tool, retry } = runtime;
    function recordUsage({ tokens, usage }) {
      if (Number.isInteger(tokens)) modelTokens = (modelTokens ?? 0) + tokens;
      if (Number.isInteger(usage?.input) && Number.isInteger(usage?.output)) {
        modelUsage = { input: (modelUsage?.input ?? 0) + usage.input, output: (modelUsage?.output ?? 0) + usage.output };
      }
    }
    async function escalate(reason, line, citations = []) {
      decision = reason;
      const ticket = await tool('createEscalationTicket', async () => {
        signal.throwIfAborted();
        return db.transaction(async (tx) => {
          const saved = await one(tx, 'INSERT INTO tickets VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING reference',
            [reference('CASE'), id, turnId, line?.id ?? null, reason, JSON.stringify(citations), runtime.failedStep ?? null]);
          const request = await one(tx, 'SELECT id,status FROM support_requests WHERE session_id=$1 FOR UPDATE', [id]);
          if (request.status === 'OPEN') await changeRequestStatus(tx, request, 'REFERRED', 'assistant');
          return saved;
        });
      }, ({ reference }) => ({ reference }));
      const source = citationText(citations);
      const ticketReason = {
        incomplete: 'I couldn’t verify the applicable seller or refund terms.',
        conflict: 'I found conflicting active policy terms.',
        irrelevant: 'I couldn’t find a policy that supports this request.',
        'low-confidence': 'I couldn’t verify enough policy evidence for an automatic refund.',
        'low-confidence-policy': 'I couldn’t verify an applicable policy for that question.',
        'outside-auto-refund-limit': 'The item exceeds the automatic refund limit or uses a different currency.',
        'return-needs-review': 'This return requires review under the applicable terms.',
        'review-needs-human': 'I couldn’t verify the proposed refund.',
        'specialist-unavailable': 'The refund review couldn’t finish.',
      }[reason] ?? 'This request needs a human review.';
      return ticketReason + ' I opened support ticket ' + ticket.reference + '.' + (source ? ' Policy: ' + source + '.' : '');
    }

    async function execute(session) {
      const account = await tool('verifyAccount', async () => {
        const row = await one(db, 'SELECT *,membership_ends::text AS ends FROM customers WHERE id=$1', [session.owner_id]);
        if (!row) throw new Error('Account unavailable');
        return contextAccount(row, date());
      }, ({ tier, contractStatus, effectiveTier }) => ({ tier, contractStatus, effectiveTier }));
      const request = await retry('selectNextStep', () => understandRequest(text, session, model, signal),
        ({ intent, clarity, model, tokens, prompt, context, orderReferences }) =>
          ({ intent, clarity, model, tokens: tokens ?? null, prompt, context, orderReferenceCount: orderReferences.length }), 'reasoning');
      recordUsage(request);
      empathetic = request.style === 'empathetic';
      const setDecision = (value) => { decision = value; };
      const orderNumber = request.orderReferences[0];
      return routeRequest({ request, tool, escalate, handlers: {
        refund: (intent) => refund({
          session, account, text, intent, orderNumbers: request.orderReferences, selectingOrder: request.selectingOrder,
          answeringReason: request.answeringReason, signal, runtime, recordUsage, escalate, setDecision,
        }),
        faq: () => request.orderReferences.length > 1
          ? 'Please choose one order number so I can look up the right policy.'
          : answerPolicyQuestion({ db, embedding, session, account, orderNumber, text, signal, runtime, escalate, setDecision }),
      } });
    }

    try {
      if (!await activeSession(id)) throw new TurnError(404, 'Select a demo account to continue.');
      const session = await one(db, 'UPDATE sessions SET turn_lease=$2,lease_until=now()+interval \'90 seconds\' ' +
        'WHERE id=$1 AND (lease_until IS NULL OR lease_until<=now()) RETURNING *', [id, turnId]);
      if (!session) throw new TurnError(409, 'A turn is already running. Try again when it finishes.');
      leased = true;
      const replay = await one(db, 'SELECT input,mode,outcome FROM turns WHERE session_id=$1 AND id=$2', [id, turnId]);
      if (replay) {
        if (replay.input !== text || replay.mode !== mode) throw new TurnError(409, 'That turn ID has already been used.');
        const reply = await one(db, "SELECT text FROM messages WHERE session_id=$1 AND turn_id=$2 AND role='assistant'", [id, turnId]);
        if (reply) emit('answer.delta', { text: reply.text });
        emit('turn.completed', { outcome: replay.outcome });
        return reply?.text ?? '';
      }
      const count = await one(db, 'SELECT count(*)::int AS count FROM turns WHERE session_id=$1', [id]);
      if (count.count >= 40) throw new TurnError(429, 'This demo request reached its message limit. Start a new request to continue.');
      const staffOwned = await db.transaction(async (tx) => {
        const request = await one(tx, 'SELECT id,status FROM support_requests WHERE session_id=$1 FOR UPDATE', [id]);
        if (request.status === 'RESOLVED') throw new TurnError(409, 'This request has been resolved. Start a new request for more help.');
        await tx.query('INSERT INTO turns (session_id,id,mode,input) VALUES ($1,$2,$3,$4)', [id, turnId, mode, text]);
        await tx.query("INSERT INTO messages (session_id,turn_id,role,text) VALUES ($1,$2,'user',$3)", [id, turnId, text]);
        await tx.query('UPDATE support_requests SET updated_at=now() WHERE id=$1', [request.id]);
        if (request.status === 'WAITING_FOR_CUSTOMER') await changeRequestStatus(tx, request, 'IN_REVIEW', 'customer');
        return ['IN_REVIEW', 'WAITING_FOR_CUSTOMER'].includes(request.status);
      });
      opened = true;
      if (staffOwned) {
        decision = 'staff-follow-up';
        answer = 'Your message was added to this request for the human support team.';
      } else {
        if (session.fault) {
          const consumed = await one(db, 'UPDATE sessions SET fault=NULL WHERE id=$1 AND fault=$2 RETURNING id', [id, session.fault]);
          if (consumed) runtime.injectFault(session.fault);
        }
        answer = await execute(session);
      }
      if (empathetic && decision === 'quoted') answer = 'I’m sorry your item arrived damaged. ' + answer;
    } catch (error) {
      if (!opened) throw error;
      if (upstream?.aborted) {
        outcome = 'interrupted';
      } else {
        outcome = 'failed';
        answer = 'I couldn’t finish that request. Try again in this conversation or ask for human support.';
      }
    } finally {
      try {
        if (opened) {
          if (answer) await db.query("INSERT INTO messages (session_id,turn_id,role,text) VALUES ($1,$2,'assistant',$3)", [id, turnId, answer]);
          if (answer && !upstream?.aborted) {
            for (const [index, paragraph] of answer.split('\n\n').entries()) emit('answer.delta', { text: (index ? '\n\n' : '') + paragraph });
          }
          await db.query('UPDATE turns SET outcome=$3,metrics=$4 WHERE session_id=$1 AND id=$2',
            [id, turnId, outcome, JSON.stringify({ promptVersion, input: redact(text), decision: decision ?? null,
              firstEventMs, firstAnswerMs, elapsedMs: elapsed(), modelTokens, modelUsage,
              estimatedCost: inputRate !== null && outputRate !== null && Number.isInteger(modelUsage?.input) &&
                Number.isInteger(modelUsage?.output) ? (modelUsage.input * inputRate + modelUsage.output * outputRate) / 1_000_000 : null })]);
          emit('turn.completed', { outcome });
        }
      } finally {
        try {
          if (leased) await db.query('UPDATE sessions SET turn_lease=NULL,lease_until=NULL WHERE id=$1 AND turn_lease=$2', [id, turnId]);
        } finally {
          running.delete(id);
        }
      }
    }
    return answer;
  }

  async function recordAudio(id, turnId, values) {
    if (Number.isFinite(values.sttAudioSeconds) && sttRate !== null) values.sttEstimatedCost = values.sttAudioSeconds * sttRate / 60;
    if (Number.isFinite(values.audioSeconds) && ttsRate !== null) values.ttsEstimatedCost = values.audioSeconds * ttsRate / 60;
    await db.query('UPDATE turns SET metrics=coalesce(metrics,\'{}\'::jsonb) || $3::jsonb WHERE session_id=$1 AND id=$2',
      [id, turnId, JSON.stringify(values)]);
  }

  return { accounts, createSession, activeSession, snapshot, setFault, runTurn, recordAudio, requestStore };
}
