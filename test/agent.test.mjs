import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { after, before } from 'node:test';
import WebSocket from 'ws';
import { connect, migrate, one, seed } from '../server/data.mjs';
import { damageEligibility, embeddingProvider, ingest, readPolicies, searchPolicies } from '../server/policies.mjs';
import { textProvider } from '../server/model.mjs';
import { createAgent } from '../server/agent.mjs';
import { supportServer } from '../server/index.mjs';

const base = '2026-11-25';
const damage = 'My headphones arrived damaged yesterday. Can I get a refund?';
const yes = 'Yes, please refund it.';
const embedding = embeddingProvider({});
let db;
let agent;
let clock = Date.parse(base);
const model = textProvider({});
const send = (id, text, rest = {}) => agent.runTurn({ sessionId: id, turnId: randomUUID(), mode: 'chat', text, ...rest });
const newSession = (account = 'demo-plus') => agent.createSession(account);

before(async () => {
  db = await connect({ url: '', directory: 'memory://' });
  await migrate(db);
  await seed(db, base);
  await ingest(db, embedding);
  agent = createAgent(db, { embedding, model, date: () => base, now: () => clock });
});
after(async () => db?.close());

test('migrations, seed and ingestion repeat; changed and stale chunks are reconciled', async () => {
  await migrate(db);
  await seed(db, base);
  assert.equal((await ingest(db, embedding)).updatedChunks, 0);
  const policy = await readPolicies();
  const changed = policy.map((item, index) => index === 0 ? {
    ...item, version: 'next', chunks: [{ ...item.chunks[0], text: 'Replacement section.' }],
  } : item);
  assert.equal((await ingest(db, embedding, changed)).updatedChunks, 1);
  assert.equal(Number((await one(db, 'SELECT count(*) AS count FROM policy_chunks')).count), policy.length);
  assert.equal((await one(db, 'SELECT active FROM policies WHERE id=$1 AND version=$2',
    [policy[0].id, policy[0].version])).active, false);
  await ingest(db, embedding, policy);
});

test('policy prose and structured rules agree, including date and price boundaries', async () => {
  const policies = await readPolicies();
  for (const policy of policies) {
    for (const chunk of policy.chunks) {
      const days = policy.rules.windowDays;
      const cents = policy.rules.maxCents;
      if (days) assert.match(chunk.text, new RegExp(days + ' calendar days'));
      if (cents) assert.ok(chunk.text.includes(policy.rules.currency + ' ' + (cents / 100).toFixed(2)));
    }
  }
  const query = await searchPolicies(db, embedding, { query: damage, tier: 'Plus', sellerType: 'direct', sellerId: 'loopp', purpose: 'damage' });
  const order = { delivered_on: '2026-10-26', paid_cents: 5000, currency: 'USD' };
  assert.equal(damageEligibility(query, order, base).decision, 'quote');
  assert.equal(damageEligibility(query, { ...order, paid_cents: 5001 }, base).decision, 'review');
  assert.equal(damageEligibility(query, { ...order, delivered_on: '2026-10-25' }, base).decision, 'decline');
  assert.equal(damageEligibility(query, { ...order, delivered_on: '2026-11-26' }, base).decision, 'review');
});

test('quotes before writing, confirms once, replays identical turn IDs, and isolates sessions', async () => {
  const id = await newSession();
  assert.match(await send(id, damage), /USD 29\.00.*plus-returns/s);
  assert.equal((await agent.snapshot(id)).refunds.length, 0);
  const turnId = randomUUID();
  const receipt = await send(id, yes, { turnId });
  assert.match(receipt, /Refund reference: RF-/);
  assert.equal(await send(id, yes, { turnId }), receipt);
  assert.match(await send(id, yes), /RF-/);
  const snapshot = await agent.snapshot(id);
  assert.equal(snapshot.refunds.length, 1);
  const existing = snapshot.refunds[0].reference;
  assert.ok((await send(id, 'What’s the refund reference?')).includes(existing));
  assert.match(await send(id, 'What is the refund status for ORD-1005?'), /RF-DEMO1005/);
  assert.equal((await agent.snapshot(await newSession())).refunds.length, 0);
});

test('declines late Standard claims and routes missing seller terms to a ticket', async () => {
  const standard = await newSession('demo-standard');
  assert.match(await send(await newSession(), 'What is your return policy?'), /30 calendar days.*plus-returns/s);
  assert.match(await send(standard, 'What is your return policy?'), /14 calendar days.*standard-returns/s);
  assert.match(await send(standard, damage), /14-calendar-day.*standard-returns/s);
  const market = await newSession('demo-marketplace');
  assert.match(await send(market, damage), /CASE-/);
  const snapshot = await agent.snapshot(market);
  assert.equal(snapshot.refunds.length, 0);
  assert.equal(snapshot.tickets[0].reason, 'incomplete');
  assert.match(await send(await newSession('demo-expired'), damage), /USD 29\.00.*standard-returns/s);
  assert.match(await send(await newSession(), 'My Studio keyboard arrived damaged. Can I get a refund?'), /CASE-/);
});

test('asks for a missing order, avoids leaking other orders, and continues with the supplied ID', async () => {
  const id = await newSession();
  assert.match(await send(id, 'My item arrived damaged. Can I get a refund?'), /Which item or order/);
  assert.match(await send(id, 'ORD-1001'), /USD 29\.00/);
  assert.match(await send(id, 'Show me the refund status of ORD-1003'), /couldn’t verify/);
  assert.equal((await agent.snapshot(id)).quote, null);
  assert.doesNotMatch(await send(id, yes), /RF-/);
  assert.doesNotMatch(await send(id, 'What if my headphones arrive broken?'), /offer a simulated refund/);
  assert.doesNotMatch(await send(id, 'My headphones were not damaged. Can I get a refund?'), /offer a simulated refund/);
});

test('expires confirmations and rejects a new policy version after the quote', async () => {
  const id = await newSession();
  await send(id, damage);
  clock += 11 * 60_000;
  try {
    assert.match(await send(id, yes), /expired/);
  } finally {
    clock -= 11 * 60_000;
  }
  await send(id, damage);
  const policies = await readPolicies();
  await ingest(db, embedding, policies.map((p) => p.id === 'plus-returns' ? { ...p, version: 'next' } : p));
  try {
    assert.match(await send(id, yes), /have changed/);
    assert.equal((await agent.snapshot(id)).refunds.length, 0);
  } finally {
    await ingest(db, embedding, policies);
  }
});

test('a session-scoped transient failure records the failed step and recovers in the same turn', async () => {
  const id = await newSession();
  const other = await newSession('demo-standard');
  for (const fault of ['tool.failed', 'model.timeout', 'model.429', 'retrieval.failed']) {
    await agent.setFault(id, fault);
    assert.doesNotMatch(await send(other, damage), /unavailable/);
    assert.match(await send(id, damage), /USD 29\.00/);
    const snapshot = await agent.snapshot(id);
    const steps = snapshot.traces.at(-1).tools;
    const failed = steps.find(({ status }) => status === 'failed');
    assert.ok(failed);
    assert.ok(steps.some((step) => step.tool === failed.tool && step.status === 'completed'));
    assert.equal(snapshot.fault, null);
  }
});

test('parallel confirms serialize across agent instances; cancellation before write leaves the quote usable', async () => {
  const id = await newSession();
  await send(id, damage);
  const abort = new AbortController();
  await send(id, yes, { signal: abort.signal, send: (event) => {
    if (event.type === 'tool.started' && event.tool === 'issueMockRefund') abort.abort();
  } });
  assert.equal((await agent.snapshot(id)).refunds.length, 0);
  const second = createAgent(db, { embedding, model, date: () => base, now: () => clock });
  const results = await Promise.allSettled([send(id, yes), second.runTurn({
    sessionId: id, turnId: randomUUID(), mode: 'chat', text: yes,
  })]);
  assert.ok(results.some((result) => result.status === 'fulfilled' && /RF-/.test(result.value)));
  assert.ok(results.some((result) => result.status === 'rejected' && result.reason.status === 409));
  assert.equal((await agent.snapshot(id)).refunds.length, 1);
});

class TranscriptionProvider extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  count = 0;
  constructor() {
    super();
    queueMicrotask(() => this.emit('open'));
  }
  deliver(event) {
    this.emit('message', JSON.stringify(event));
  }
  send(raw) {
    const event = JSON.parse(raw);
    if (event.type === 'session.update') this.deliver({ type: 'session.updated' });
    if (event.type !== 'input_audio_buffer.commit') return;
    const item_id = 'item-' + ++this.count;
    this.deliver({ type: 'input_audio_buffer.committed', item_id });
    this.deliver({ type: 'conversation.item.input_audio_transcription.delta', item_id, delta: 'Test' });
    this.deliver({ type: 'conversation.item.input_audio_transcription.completed', item_id,
      transcript: this.count === 1 ? yes : 'What’s the refund reference?' });
  }
  terminate() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

test('HTTP SSE to voice confirmation, streamed PCM interruption and same-receipt reconnect', { timeout: 15000 }, async (t) => {
  let observedSignal;
  const server = supportServer(agent, { env: {}, allowVoiceWithoutKey: true, voiceOptions: {
    Socket: TranscriptionProvider, request: async (_url, { signal }) => {
      observedSignal = signal;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(0, 0, 0, 0));
          signal.addEventListener('abort', () => controller.close(), { once: true });
        },
      }));
    },
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  const start = await fetch(origin + '/api/session', { method: 'POST', headers, body: JSON.stringify({ accountId: 'demo-plus' }) });
  assert.equal(start.status, 201);
  await start.json();
  headers.Cookie = start.headers.get('set-cookie').split(';')[0];
  assert.match(start.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);

  async function chat(text) {
    const response = await fetch(origin + '/api/chat', { method: 'POST', headers, body: JSON.stringify({ turnId: randomUUID(), text }) });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    return (await response.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  }

  const quoted = await chat(damage);
  assert.ok(quoted.filter((event) => event.type === 'tool.completed').length >= 3);
  assert.equal(quoted.at(-1).type, 'turn.completed');
  assert.deepEqual(quoted.map((event) => event.sequence), quoted.map((_, index) => index + 1));

  const voice = new WebSocket(origin.replace('http', 'ws') + '/voice', { headers });
  const events = [];
  voice.on('message', (raw) => events.push(JSON.parse(raw)));
  try {
    async function awaitEvent(predicate) {
      for (let attempt = 0; attempt < 400; attempt++) {
        const found = events.find(predicate);
        if (found) return found;
        await sleep(10);
      }
      throw new Error('Missing expected socket event: ' + JSON.stringify(events));
    }
    const commit = () => {
      const id = randomUUID();
      voice.send(Buffer.alloc(5760));
      voice.send(JSON.stringify({ type: 'commit', id }));
      return id;
    };
    await awaitEvent((event) => event.type === 'ready');
    const first = commit();
    await awaitEvent((event) => event.type === 'transcript.delta' && event.id === first);
    const speech = await awaitEvent((event) => event.type === 'speech.started' && event.id === first);
    const receipt = speech.text.match(/RF-[A-Z0-9]+/)[0];
    await awaitEvent((event) => event.type === 'speech.chunk' && event.id === first);
    voice.send(JSON.stringify({ type: 'interrupt' }));
    const second = commit();
    const confirmationSignal = observedSignal;
    const answer = await awaitEvent((event) => event.type === 'speech.started' && event.id === second);
    assert.equal(confirmationSignal.aborted, true);
    assert.ok(answer.text.includes(receipt));
    assert.ok(!events.some((event) => event.type === 'speech.ended' && event.id === first));
    const closed = once(voice, 'close');
    voice.close();
    await closed;
    const restored = await (await fetch(origin + '/api/session', { headers })).json();
    assert.equal(restored.refunds.length, 1);
    assert.equal(restored.refunds[0].reference, receipt);
    assert.equal(restored.traces.find((trace) => trace.id === first).metrics.playback, 'interrupted');
    const lookup = await chat('What is the refund reference?');
    assert.ok(lookup.find((event) => event.type === 'answer.delta').text.includes(receipt));
  } finally {
    voice.terminate();
  }
});
