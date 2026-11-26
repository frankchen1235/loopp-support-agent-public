import { randomUUID } from 'node:crypto';
import { one, today } from './data.mjs';
import { concepts, searchPolicies, damageEligibility } from './policies.mjs';
import { getOrderNumber, isConfirmation, isDamageClaim, promptVersion } from './model.mjs';

const limit = 12;
const quoteMinutes = 10;
const sessionHours = 24;
export const faults = ['model.timeout', 'model.429', 'retrieval.failed', 'tool.failed'];
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const isId = (value) => typeof value === 'string' && uuid.test(value);
const reference = (prefix) => prefix + '-' + randomUUID().slice(0, 12).replace('-', '').toUpperCase();
const amount = (cents, currency) => currency + ' ' + Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
const citationText = (items) => [...new Set(items.map((p) => p.title + ' (' + p.id + ', ' + p.version + ', ' + p.section + ')'))].join('; ');
const redact = (input) => ({ characters: input.length, topic: Object.keys(concepts).filter((key) => concepts[key].test(input)) });
const ageSql = "created_at >= now() - interval '" + sessionHours + " hours'";
const rate = (value) => typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) && Number(value) >= 0
  ? Number(value) : null;

export class TurnError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function contextAccount(account, date) {
  const contractStatus = account.tier === 'Standard' ? 'none' : account.ends >= date ? 'active' : 'expired';
  return { id: account.id, name: account.name, tier: account.tier, contractStatus,
    effectiveTier: contractStatus === 'active' ? 'Plus' : 'Standard' };
}

export function createAgent(db, { embedding, model, date = today, now = Date.now, env = process.env }) {
  const running = new Set();
  const activeSession = async (id) => isId(id) && one(db, 'SELECT * FROM sessions WHERE id=$1 AND ' + ageSql, [id]);
  const inputRate = rate(env.LOOPP_TEXT_INPUT_USD_PER_MILLION);
  const outputRate = rate(env.LOOPP_TEXT_OUTPUT_USD_PER_MILLION);
  const sttRate = rate(env.LOOPP_STT_USD_PER_AUDIO_MINUTE);
  const ttsRate = rate(env.LOOPP_TTS_USD_PER_AUDIO_MINUTE);

  async function accounts() {
    const result = await db.query('SELECT id,name,tier,membership_ends::text AS ends FROM customers ORDER BY ' +
      "CASE id WHEN 'demo-plus' THEN 0 WHEN 'demo-standard' THEN 1 WHEN 'demo-marketplace' THEN 2 ELSE 3 END");
    return result.rows.map((account) => {
      const { effectiveTier, ...clientAccount } = contextAccount(account, date());
      return clientAccount;
    });
  }

  async function createSession(ownerId) {
    if (typeof ownerId !== 'string' || !await one(db, 'SELECT id FROM customers WHERE id=$1', [ownerId])) {
      throw new TurnError(400, 'Select a demo account.');
    }
    const id = randomUUID();
    await db.query('INSERT INTO sessions (id,owner_id) VALUES ($1,$2)', [id, ownerId]);
    return id;
  }

  async function snapshot(id) {
    const session = await activeSession(id);
    if (!session) throw new TurnError(404, 'Select a demo account to continue.');
    const [messages, refunds, tickets, traces] = await Promise.all([
      db.query('SELECT turn_id,role,text FROM messages WHERE session_id=$1 ORDER BY position', [id]),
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
      accountId: session.owner_id, messages: messages.rows, refunds: refunds.rows, tickets: tickets.rows,
      quote: session.pending_quote?.expiresAt > now() ? {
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
    let step = 0;
    let firstEventMs = null;
    let firstAnswerMs = null;
    let modelUsage = null;
    let modelTokens = null;
    let fault;
    let failedStep;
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
    async function tool(name, operation, summarize = () => null) {
      signal.throwIfAborted();
      if (++step > limit) throw new Error('Tool step limit exceeded');
      const current = step;
      const start = elapsed();
      await db.query('INSERT INTO tool_runs VALUES ($1,$2,$3,$4,$5,NULL,NULL)', [id, turnId, current, name, 'running']);
      emit('tool.started', { tool: name, step: current });
      let result;
      try {
        signal.throwIfAborted();
        const matchingFault = (name === 'getOrder' && fault === 'tool.failed') ||
          (name === 'searchPolicies' && fault === 'retrieval.failed') || (name === 'selectNextStep' && fault?.startsWith('model.'));
        if (matchingFault) {
          const injected = fault;
          fault = null;
          throw new Error('Demo fault: ' + injected);
        }
        result = await operation();
        const detail = summarize(result);
        await db.query('UPDATE tool_runs SET status=$4,detail=$5,elapsed_ms=$6 WHERE session_id=$1 AND turn_id=$2 AND step=$3',
          [id, turnId, current, 'completed', JSON.stringify(detail), elapsed() - start]);
        emit('tool.completed', { tool: name, step: current, detail });
      } catch (error) {
        failedStep = name;
        const message = error.message?.startsWith('Demo fault:') ? error.message : signal.aborted ? 'Turn interrupted or timed out.' :
          error.name === 'TimeoutError' || error.name === 'AbortError' ? 'Operation timed out.' :
          /^(Text|Embedding) provider HTTP (429|5\d\d)$/.test(error.message) ? error.message : 'Operation unavailable.';
        await db.query('UPDATE tool_runs SET status=$4,detail=$5,elapsed_ms=$6 WHERE session_id=$1 AND turn_id=$2 AND step=$3',
          [id, turnId, current, 'failed', JSON.stringify({ message }), elapsed() - start]);
        emit('tool.failed', { tool: name, step: current, message });
        throw error;
      }
      return result;
    }
    async function retry(name, operation, summarize) {
      try {
        return await tool(name, operation, summarize);
      } catch (error) {
        if (signal.aborted) throw error;
        return tool(name, operation, summarize);
      }
    }
    async function escalate(reason, line, citations = []) {
      decision = reason;
      const ticket = await tool('createEscalationTicket', async () => {
        signal.throwIfAborted();
        return one(db, 'INSERT INTO tickets VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING reference',
          [reference('CASE'), id, turnId, line?.id ?? null, reason, JSON.stringify(citations), failedStep ?? null]);
      });
      const source = citationText(citations);
      const ticketReason = {
        incomplete: 'I couldn’t verify the applicable seller or refund terms.',
        conflict: 'I found conflicting active policy terms.',
        irrelevant: 'I couldn’t find a policy that supports this request.',
        'low-confidence': 'I couldn’t verify enough policy evidence for an automatic refund.',
        'outside-auto-refund-limit': 'The item exceeds the automatic refund limit or uses a different currency.',
        'return-needs-review': 'This return requires review under the applicable terms.',
      }[reason] ?? 'This request needs a human review.';
      return ticketReason + ' I opened support ticket ' + ticket.reference + '.' + (source ? ' Policy: ' + source + '.' : '');
    }

    async function execute(session) {
      const account = await tool('verifyAccount', async () => {
        const row = await one(db, 'SELECT *,membership_ends::text AS ends FROM customers WHERE id=$1', [session.owner_id]);
        if (!row) throw new Error('Account unavailable');
        return contextAccount(row, date());
      }, ({ tier, contractStatus, effectiveTier }) => ({ tier, contractStatus, effectiveTier }));
      const choice = await retry('selectNextStep', () => model(text, session.last_intent, signal),
        ({ intent, tokens }) => ({ intent, tokens: tokens ?? null }));
      modelTokens = choice.tokens ?? null;
      modelUsage = choice.usage ?? null;
      empathetic = choice.style === 'empathetic';
      const intent = choice.intent;
      if (intent === 'clarify') return 'I can help with a damaged delivery, the return policy, or a refund reference. What happened?';
      if (intent === 'cancel') {
        await db.query('UPDATE sessions SET pending_quote=NULL WHERE id=$1', [id]);
        return 'I cleared the pending refund quote. If you already confirmed a refund, you can still look up its reference.';
      }
      if (intent === 'human') return escalate('customer-requested', null);
      const pending = session.pending_quote;
      const orderNumber = getOrderNumber(text);
      const claim = isDamageClaim(text) ? text : orderNumber && session.last_intent === 'damage' ? session.claim_text : null;
      if (intent === 'damage' && !claim) return 'Did the item arrive damaged? Tell me what happened and which order it was.';
      if (intent === 'confirm' && (!isConfirmation(text) || !pending && !session.active_line)) {
        return 'I don’t have a refund quote to confirm. Tell me which item arrived damaged.';
      }
      const found = await retry('getOrder', async () => {
        const { rows } = await db.query('SELECT *,delivered_on::text AS delivered_on FROM order_lines WHERE owner_id=$1 ORDER BY id', [account.id]);
        if (intent === 'confirm') return { matches: rows.filter((row) => row.id === (pending?.lineId ?? session.active_line)) };
        const products = rows.filter((row) => text.toLowerCase().includes(row.product_type.toLowerCase()));
        if (orderNumber) return { matches: rows.filter((row) => row.order_id === orderNumber &&
          (!products.length || products.some((product) => product.id === row.id))) };
        if (products.length) return { matches: products };
        if (session.active_line) return { matches: rows.filter((row) => row.id === session.active_line) };
        if (intent === 'status') {
          const { rows: completed } = await db.query('SELECT line_id FROM refunds WHERE session_id=$1', [id]);
          const matches = rows.filter((row) => row.refund_reference || completed.some((refund) => refund.line_id === row.id));
          if (matches.length) return { matches };
        }
        return { matches: rows };
      }, ({ matches }) => ({ matches: matches.length === 1 ? 'one' : matches.length ? 'multiple' : 'none' }));
      const order = found.matches.length === 1 ? found.matches[0] : null;
      if (!order && orderNumber && found.matches.length === 0) {
        await db.query('UPDATE sessions SET pending_quote=NULL,active_line=NULL,last_intent=$2,claim_text=NULL WHERE id=$1', [id, intent]);
        return 'I couldn’t verify that order for this demo account. Check the order number or select the correct account.';
      }
      if (!order && intent !== 'policy') {
        await db.query('UPDATE sessions SET last_intent=$2,pending_quote=NULL,active_line=NULL,claim_text=$3 WHERE id=$1', [id, intent, claim]);
        return 'Which item or order number should I look up?';
      }
      if (order) {
        await db.query('UPDATE sessions SET active_line=$2,last_intent=$3,claim_text=NULL,' +
          'pending_quote=CASE WHEN active_line IS DISTINCT FROM $2 OR $3 = $4 THEN NULL ELSE pending_quote END WHERE id=$1',
        [id, order.id, intent, 'damage']);
        const previous = await one(db, 'SELECT reference FROM refunds WHERE session_id=$1 AND line_id=$2', [id, order.id]);
        const receipt = previous?.reference ?? order.refund_reference;
        if (receipt && ['status', 'confirm', 'damage', 'return'].includes(intent)) {
          decision = 'existing-refund';
          return 'The simulated refund for ' + order.product_name + ' (' + amount(order.paid_cents, order.currency) +
            ') is complete. Refund reference: ' + receipt + '.';
        }
      }
      if (intent === 'status') return 'There’s no completed refund recorded for ' + order.product_name + '.';
      if (intent === 'confirm' && (!pending || pending.expiresAt <= now())) {
        return 'The quote is missing or has expired. Ask for a new refund quote before confirming.';
      }
      const purpose = ['confirm', 'damage'].includes(intent) ? 'damage' : 'information';
      const policyTopics = intent === 'policy' && order?.seller_type === 'marketplace' ? ['marketplace'] :
        intent === 'policy' && (concepts.damage.test(text) || concepts.deadline.test(text) || /\breturns?\b/i.test(text))
          ? ['damage-window'] : [];
      let query = intent === 'confirm' ? pending.query : intent === 'damage' ? claim : text;
      if (policyTopics.includes('marketplace')) query += ' marketplace seller terms and returns';
      if (policyTopics.includes('damage-window') && !concepts.damage.test(text)) query += ' damaged delivery reporting window days';
      const result = await retry('searchPolicies', () => searchPolicies(db, embedding, {
        query, tier: account.effectiveTier, sellerType: order?.seller_type ?? 'direct',
        sellerId: order?.seller_id ?? 'loopp', purpose,
      }, signal), ({ decision, candidates, evidence }) => ({ decision, candidates, evidence }));
      decision = result.decision;
      if (intent === 'policy') {
        const relevant = result.candidates.filter((policy) => policy.score >= embedding.threshold);
        const matching = policyTopics.length ? relevant.filter((policy) => policyTopics.includes(policy.topic)) : relevant;
        if (!matching.length) return 'I couldn’t find an applicable policy. Tell me what happened and include the item or order number.';
        const distinct = new Set(matching.map((policy) => policy.id + '/' + policy.version));
        if (policyTopics.length && distinct.size > 1) return escalate('conflict', order, matching);
        const policy = matching[0];
        return policy.text.replace(/^.*?\n\n/s, '').replace(/\*\*/g, '') + '\n\nPolicy: ' + citationText([policy]) + '.';
      }
      const context = [...result.evidence, ...result.candidates.filter((p) => p.topic === 'marketplace' && p.score >= embedding.threshold)];
      if (intent === 'return') return escalate('return-needs-review', order, context);
      const eligibility = damageEligibility(result, order, date());
      if (eligibility.decision === 'review') return escalate(eligibility.reason, order, context);
      if (eligibility.decision === 'decline') {
        decision = 'declined';
        return 'The damage report is outside the ' + eligibility.days + '-calendar-day window for ' + account.effectiveTier +
          ' orders. Policy: ' + citationText(result.evidence.slice(0, 1)) + '.';
      }
      if (intent === 'confirm') {
        let refund;
        try {
          refund = await tool('issueMockRefund', () => issueMockRefund(id, account, order, pending, result.evidence, signal),
            (saved) => ({ committed: Boolean(saved) }));
        } catch (error) {
          if (signal.aborted) throw error;
          refund = await tool('checkRefundCommit', () => one(db, 'SELECT * FROM refunds WHERE session_id=$1 AND line_id=$2',
            [id, order.id]), (saved) => ({ committed: Boolean(saved) }));
          if (!refund) throw error;
        }
        if (!refund) return 'The quote or applicable terms have changed. Ask for a new refund quote before confirming.';
        decision = 'refund-committed';
        return 'Your simulated refund of ' + amount(refund.paid_cents, refund.currency) + ' for ' + order.product_name +
          ' is complete. Refund reference: ' + refund.reference + '.';
      }
      signal.throwIfAborted();
      await db.query('UPDATE sessions SET pending_quote=$2 WHERE id=$1', [id, JSON.stringify({
        id: randomUUID(), sessionId: id, lineId: order.id, paidCents: order.paid_cents, currency: order.currency,
        expiresAt: now() + quoteMinutes * 60_000, query,
        versions: result.evidence.map((p) => [p.id, p.version, p.policyHash].join('/')).sort().join('|'),
      })]);
      decision = 'quoted';
      return 'I can offer a simulated refund of ' + amount(order.paid_cents, order.currency) + ' for your ' + order.product_name +
        '. Please confirm to submit it.\n\nPolicy: ' + citationText(result.evidence) + '.';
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
      if (count.count >= 40) throw new TurnError(429, 'This demo session reached its message limit. Select a demo account to start again.');
      await db.transaction(async (tx) => {
        await tx.query('INSERT INTO turns (session_id,id,mode,input) VALUES ($1,$2,$3,$4)', [id, turnId, mode, text]);
        await tx.query("INSERT INTO messages (session_id,turn_id,role,text) VALUES ($1,$2,'user',$3)", [id, turnId, text]);
      });
      opened = true;
      if (session.fault) {
        const consumed = await one(db, 'UPDATE sessions SET fault=NULL WHERE id=$1 AND fault=$2 RETURNING id', [id, session.fault]);
        if (consumed) fault = session.fault;
      }
      answer = await execute(session);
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

  return { accounts, createSession, activeSession, snapshot, setFault, runTurn, recordAudio };
}
