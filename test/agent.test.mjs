import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { after, before } from 'node:test';
import WebSocket from 'ws';
import { addDays, connect, demoAccountIds, migrate, one, seed } from '../server/data.mjs';
import { damageEligibility, embeddingProvider, ingest, readPolicies, searchPolicies } from '../server/policies.mjs';
import { textProvider } from '../server/model.mjs';
import { specialistProviders } from '../server/orchestration.mjs';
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
  await db.query("INSERT INTO customers VALUES ('demo-expired','Expired Plus test account','Plus',$1)", [addDays(base, -1)]);
  await db.query("INSERT INTO order_lines VALUES ('line-1004','ORD-1004','demo-expired','headphones','Wave headphones'," +
    "'direct','loopp',$1,2900,'USD','none',NULL)", [addDays(base, -14)]);
  await ingest(db, embedding);
  agent = createAgent(db, { embedding, model, date: () => base, now: () => clock,
    accountIds: [...demoAccountIds, 'demo-expired'] });
});
after(async () => db?.close());

test('the public demo exposes only Avery, Jordan, and Morgan and rejects retired sessions', async () => {
  const publicAgent = createAgent(db, { embedding, model, date: () => base });
  assert.deepEqual((await publicAgent.accounts()).map(({ name }) => name), ['Avery Park', 'Jordan Lee', 'Morgan Diaz']);
  await assert.rejects(publicAgent.createSession('demo-expired'), { status: 400 });
  const retired = await newSession('demo-expired');
  await assert.rejects(publicAgent.snapshot(retired), { status: 404 });
});

test('saved requests resume across browsers and staff complete an authenticated handoff', async () => {
  const key = 'test-only-staff-key-for-acceptance';
  const server = supportServer(agent, { env: { LOOPP_ADMIN_KEY: key } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  function client() {
    const cookies = new Map();
    return async (path, value, expected = 200) => {
      const headers = new Headers({ Cookie: [...cookies.values()].join('; ') });
      if (value !== undefined) {
        headers.set('Origin', origin);
        headers.set('Content-Type', 'application/json');
      }
      const response = await fetch(origin + path, { headers, method: value === undefined ? 'GET' : 'POST',
        body: value === undefined ? undefined : JSON.stringify(value) });
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(';')[0];
        cookies.set(pair.split('=')[0], pair);
      }
      const body = await response.text();
      assert.equal(response.status, expected, body);
      return response.headers.get('content-type').startsWith('text/event-stream') ? body : JSON.parse(body);
    };
  }
  const send = (client, text, status = 200) => client('/api/chat', { text, turnId: randomUUID() }, status);

  try {
    const firstDevice = client();
    const first = await firstDevice('/api/session', { accountId: 'demo-plus' }, 201);
    assert.equal(first.request.status, 'OPEN');
    assert.match(await send(firstDevice, 'I want a refund.'), /Trail/i);
    const originalCode = (await firstDevice('/api/requests/resume-code', {})).code;
    const replacement = (await firstDevice('/api/requests/resume-code', {})).code;
    assert.notEqual(replacement, originalCode);
    await db.query("UPDATE request_access SET expires_at=now()-interval '1 second' WHERE request_id=$1", [first.request.id]);
    await firstDevice('/api/session', undefined, 404);

    const secondDevice = client();
    const empty = await secondDevice('/api/session', { accountId: 'demo-plus' }, 201);
    assert.notEqual(empty.request.id, first.request.id);
    assert.deepEqual(empty.messages, []);
    await secondDevice('/api/requests/resume', { code: originalCode }, 404);
    const resumed = await secondDevice('/api/requests/resume', { code: replacement });
    assert.equal(resumed.request.id, first.request.id);
    assert.equal(resumed.messages[0].text, 'I want a refund.');
    assert.match(await send(secondDevice, 'The Trail pair, please.'), /reason for the refund/i);
    assert.match(await send(secondDevice, 'It arrived damaged.'), /USD 45\.00/);
    await firstDevice('/api/requests/resume', { code: replacement });
    await send(firstDevice, yes);
    assert.match(await send(secondDevice, yes), /already refunded/);
    assert.equal((await secondDevice('/api/session')).refunds.length, 1);

    const customer = client();
    const marketplace = await customer('/api/session', { accountId: 'demo-marketplace' }, 201);
    assert.match(await send(customer, damage), /support ticket CASE-/);
    const escalated = await customer('/api/session');
    assert.equal(escalated.request.status, 'REFERRED');
    const followUpCode = (await customer('/api/requests/resume-code', {})).code;
    const path = '/api/admin/requests/' + marketplace.request.id;
    await customer(path, undefined, 401);

    const staff = client();
    await staff('/api/admin/requests', undefined, 401);
    await staff('/api/admin/session', { key: 'wrong-key' }, 401);
    await staff('/api/admin/session', { key });
    const queue = await staff('/api/admin/requests?status=REFERRED');
    assert.ok(queue.some((item) => item.id === marketplace.request.id));
    const detail = await staff(path);
    assert.equal(detail.messages[0].text, damage);
    assert.equal(detail.tickets[0].reference, escalated.tickets[0].reference);
    assert.equal('resume_hash' in detail, false);
    assert.equal('session_id' in detail, false);
    const reply = { status: 'WAITING_FOR_CUSTOMER', reply: 'Can you share the number shown on the shipping label?', actionId: randomUUID() };
    await staff(path, reply);
    await staff(path, reply);
    const returningCustomer = client();
    const waiting = await returningCustomer('/api/requests/resume', { code: followUpCode });
    assert.equal(waiting.request.id, marketplace.request.id);
    assert.equal(waiting.request.status, 'WAITING_FOR_CUSTOMER');
    assert.equal(waiting.messages.filter((message) => message.role === 'staff').length, 1);
    assert.match(await send(returningCustomer, 'The label says ABC-123.'), /human support team/);
    const later = await staff(path);
    assert.equal(later.status, 'IN_REVIEW');
    assert.ok(later.messages.some((message) => message.text === 'The label says ABC-123.'));
    assert.deepEqual(later.history.map((entry) => [entry.status, entry.actor]), [
      ['OPEN', 'customer'], ['REFERRED', 'assistant'], ['WAITING_FOR_CUSTOMER', 'staff'], ['IN_REVIEW', 'customer'],
    ]);
    await staff(path, { status: 'RESOLVED', reply: '' });
    await send(customer, 'Has this been handled?', 409);
    assert.equal((await customer('/api/session')).request.status, 'RESOLVED');
    await staff('/api/admin/logout', {});
    await staff(path, undefined, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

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
  assert.match(await send(id, 'What is the refund status for ORD-1005?'), /Pocket speaker was already refunded.*RF-DEMO1005/s);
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
  const steps = snapshot.traces.at(-1).tools.map(({ tool, detail }) => [tool, detail]);
  assert.deepEqual(steps.filter(([name]) => name === 'reviewDamageProposal').map(([, detail]) =>
    [detail.agent, detail.decision, detail.rechecked]), [['review', 'recheck', false], ['review', 'refer', true]]);
  assert.deepEqual(steps.filter(([name]) => name === 'searchPolicies').map(([, detail]) =>
    [detail.agent, detail.feedback]), [['policy', null], ['policy', { requestedBy: 'review', focus: 'seller-terms' }]]);
  assert.equal(snapshot.quote, null);
  assert.match(await send(await newSession('demo-expired'), damage), /USD 29\.00.*standard-returns/s);
  assert.match(await send(await newSession(), 'My Studio keyboard arrived damaged. Can I get a refund?'), /CASE-/);
});

test('waits for selection between owned matches and confirms the selected order by voice', async () => {
  const id = await newSession();
  const options = await send(id, 'My headphones arrived damaged. Can I get a refund?');
  assert.match(options, /ORD-1001.*Wave headphones/s);
  assert.match(options, /ORD-1007.*Trail headphones/s);
  assert.doesNotMatch(options, /ORD-100[23456]/);
  const waiting = await agent.snapshot(id);
  assert.equal(waiting.quote, null);
  assert.ok(!waiting.traces.at(-1).tools.some((step) => step.tool === 'searchPolicies'));
  assert.match(await send(id, yes), /don’t have a refund quote/);
  assert.match(await send(id, 'ORD-1001 or ORD-1007?'), /choose one order number/);
  assert.match(await send(id, 'ORD-1003'), /couldn’t verify/);
  assert.match(await send(id, 'ORD-1006, Studio keyboard'), /couldn’t verify/);
  assert.match(await send(id, 'Order number one zero zero seven.', { mode: 'voice' }), /USD 45\.00.*Trail headphones/s);
  assert.match(await send(id, 'What is your return policy?'), /30 calendar days/);
  assert.equal((await agent.snapshot(id)).quote.amount, 'USD 45.00');
  assert.match(await send(id, 'Yes. Please refund it.', { mode: 'voice' }), /USD 45\.00.*Refund reference: RF-/s);
  const complete = await agent.snapshot(id);
  assert.equal(complete.refunds.length, 1);
  assert.ok(!complete.traces.at(-1).tools.some((step) => step.detail.agent === 'review'));

  const other = await newSession('demo-expired');
  assert.match(await send(other, 'My laptop arrived damaged. Can I get a refund?'), /Which item or order number/);
  assert.equal((await agent.snapshot(other)).quote, null);
});

test('understands spoken numbers, option positions and product names only for the listed orders', async () => {
  const report = 'My headphones arrived damaged. Can I get a refund?';
  for (const selection of ['1007', 'I’ll take the second one.', 'The Trail pair, please.', 'Option two, please.']) {
    const session = await newSession();
    assert.match(await send(session, report), /1\. ORD-1001.*2\. ORD-1007/s);
    assert.match(await send(session, selection, { mode: 'voice' }), /USD 45\.00.*Trail headphones/s);
    assert.equal((await agent.snapshot(session)).refunds.length, 0);
  }

  const session = await newSession();
  await send(session, report);
  for (const answer of ['the headphones', 'first one, the Trail pair', 'the one delivered last week', 'not the Trail pair']) {
    assert.match(await send(session, answer, { mode: 'voice' }), /Which item or order number/);
    assert.equal((await agent.snapshot(session)).quote, null);
  }
  assert.match(await send(session, '1006', { mode: 'voice' }), /couldn’t verify/);
  assert.equal((await agent.snapshot(session)).quote, null);
  assert.match(await send(session, 'The first one, please.', { mode: 'voice' }), /USD 29\.00.*Wave headphones/s);
});

test('a generic refund asks for an order and reason before evaluating the selected item', async () => {
  const id = await newSession();
  assert.match(await send(id, 'I want a refund.'), /1\. ORD-1001.*4\. ORD-1007/s);
  assert.doesNotMatch(await send(id, yes), /RF-/);
  assert.match(await send(id, 'The Trail pair, please.', { mode: 'voice' }), /You selected Trail headphones \(ORD-1007\).*reason/i);
  const waiting = await agent.snapshot(id);
  assert.equal(waiting.quote, null);
  assert.equal(waiting.tickets.length, 0);
  assert.match(await send(id, 'What is your return policy?'), /30 calendar days/);
  assert.match(await send(id, yes), /reason for the refund/);
  assert.match(await send(id, 'It arrived damaged.', { mode: 'voice' }), /USD 45\.00.*Trail headphones/s);
  assert.equal((await agent.snapshot(id)).refunds.length, 0);
  assert.match(await send(id, yes), /Refund reference: RF-/);
  assert.equal((await agent.snapshot(id)).refunds.length, 1);
});

test('self-inflicted and after-delivery damage cannot produce a refund, even after an earlier quote', async () => {
  for (const [reason, mode] of [
    ['I damaged it myself.', 'chat'],
    ['I dropped it yesterday and it broke.', 'voice'],
    ['It arrived intact. It broke after delivery.', 'chat'],
    ['It arrived damaged, but I actually caused the damage.', 'voice'],
  ]) {
    const id = await newSession();
    await send(id, 'I want a refund.');
    await send(id, 'The first one, please.');
    assert.match(await send(id, reason, { mode }), /doesn’t qualify for an automatic refund/, reason);
    assert.doesNotMatch(await send(id, yes, { mode }), /Refund reference: RF-/);
    const state = await agent.snapshot(id);
    assert.equal(state.quote, null);
    assert.equal(state.refunds.length, 0);
    assert.ok(!state.traces.at(-2).tools.some(({ tool }) => tool === 'searchPolicies'));
  }

  const id = await newSession();
  assert.match(await send(id, damage), /USD 29\.00/);
  assert.match(await send(id, 'Actually, I broke it myself, if that matters.', { mode: 'voice' }), /doesn’t qualify/);
  assert.equal((await agent.snapshot(id)).quote, null);
  assert.doesNotMatch(await send(id, yes), /Refund reference: RF-/);
  assert.equal((await agent.snapshot(id)).refunds.length, 0);
});

test('ambiguous damage asks about its origin and quotes require a verified arrival claim', async () => {
  const id = await newSession();
  await send(id, 'I want a refund.');
  await send(id, 'The first one, please.');
  assert.match(await send(id, 'The headphones are broken.'), /already damaged when it arrived/);
  assert.equal((await agent.snapshot(id)).quote, null);
  assert.match(await send(id, 'They arrived broken.', { mode: 'voice' }), /USD 29\.00/);
  await db.query("UPDATE sessions SET pending_quote=pending_quote - 'claim' WHERE id=$1", [id]);
  assert.equal((await agent.snapshot(id)).quote, null);
  assert.doesNotMatch(await send(id, yes), /Refund reference: RF-/);
  assert.equal((await agent.snapshot(id)).refunds.length, 0);
});

test('a generic refund confirms a single delivery and asks for the reason before escalating', async () => {
  const id = await newSession('demo-standard');
  assert.match(await send(id, 'I want a refund.'), /1\. ORD-1002/);
  assert.equal((await agent.snapshot(id)).tickets.length, 0);
  assert.match(await send(id, 'The first one.'), /You selected Wave headphones \(ORD-1002\).*reason/i);
  assert.equal((await agent.snapshot(id)).tickets.length, 0);
  assert.match(await send(id, 'I changed my mind.'), /return requires review.*CASE-/s);
  const state = await agent.snapshot(id);
  assert.equal(state.tickets[0].reason, 'return-needs-review');
  assert.equal(state.quote, null);
  assert.equal(state.refunds.length, 0);
});

test('a generic refund lists only delivered orders and clearly reports a seeded refund as historical', async () => {
  const earlier = createAgent(db, { embedding, model, date: () => '2026-11-22' });
  const id = await earlier.createSession('demo-plus');
  const run = (text) => earlier.runTurn({ sessionId: id, turnId: randomUUID(), mode: 'chat', text });
  const options = await run('I want a refund.');
  assert.match(options, /ORD-1005.*ORD-1007/s);
  assert.doesNotMatch(options, /ORD-100[12346]/);
  assert.match(await run('ORD-1006'), /couldn’t verify/);
  assert.match(await run('The Pocket speaker.'), /Pocket speaker was already refunded.*RF-DEMO1005/s);
  const state = await earlier.snapshot(id);
  assert.equal(state.quote, null);
  assert.equal(state.refunds.length, 0);
  assert.equal(state.tickets.length, 0);
});

test('damage reasons stay tied to the chosen order across demo accounts', async () => {
  const cases = [
    ['demo-standard', '1002', /14-calendar-day.*standard-returns/s],
    ['demo-marketplace', '1003', /support ticket CASE-/],
    ['demo-expired', '1004', /USD 29\.00.*standard-returns/s],
  ];
  for (const [accountId, order, expected] of cases) {
    const id = await newSession(accountId);
    assert.ok((await send(id, 'I want a refund.')).includes('1. ORD-' + order));
    assert.match(await send(id, 'The first one.', { mode: 'voice' }), /reason for the refund/);
    const waiting = await agent.snapshot(id);
    assert.equal(waiting.quote, null);
    assert.equal(waiting.tickets.length, 0);
    assert.match(await send(id, 'It arrived damaged.', { mode: 'voice' }), expected);
    assert.equal((await agent.snapshot(id)).refunds.length, 0);
  }
});

test('records the domain handoff, corrects one wrong route, and keeps reserved orders read-only', async () => {
  const id = await newSession();
  assert.match(await send(id, 'Where is my order?'), /Order tracking.*not|Order tracking.*aren’t/);
  let state = await agent.snapshot(id);
  assert.deepEqual(state.traces.at(-1).tools.filter(({ tool }) => tool === 'routeRequest').map(({ detail }) =>
    [detail.target, detail.available]), [['orders', false]]);
  assert.ok(!state.traces.at(-1).tools.some(({ tool }) => tool === 'getOrder'));

  const misrouted = createAgent(db, { embedding, model: async () => ({ intent: 'orders' }), date: () => base });
  assert.match(await misrouted.runTurn({ sessionId: id, turnId: randomUUID(), mode: 'chat', text: damage }), /USD 29\.00/);
  state = await misrouted.snapshot(id);
  const last = state.traces.at(-1).tools;
  assert.deepEqual(last.filter(({ tool }) => tool === 'routeRequest').map(({ detail }) => [detail.target, detail.from]),
    [['orders', null], ['refund', 'orders']]);
  assert.equal(last.filter(({ tool }) => tool === 'getOrder').length, 1);
  assert.equal(state.refunds.length, 0);
});

test('independent Review Agent can veto a quote and cannot override the server’s eligibility gate', async () => {
  const calls = [];
  const provider = async (_url, options) => {
    const request = JSON.parse(options.body);
    const name = request.response_format.json_schema.name;
    const input = JSON.parse(request.messages[1].content);
    calls.push({ name, input });
    const choice = name === 'assess_damage_policy' ? { decision: 'apply' } :
      input.order.sellerType === 'direct' ? { decision: 'refer', focus: 'none' } : { decision: 'accept', focus: 'none' };
    return Response.json({ choices: [{ message: { content: JSON.stringify(choice) } }],
      usage: { total_tokens: 30, prompt_tokens: 25, completion_tokens: 5 } });
  };
  const specialists = specialistProviders({ LOOPP_TEXT: 'openai', OPENAI_API_KEY: 'test' }, provider);
  const reviewed = createAgent(db, { embedding, model, specialists, date: () => base });
  for (const account of ['demo-plus', 'demo-marketplace']) {
    const id = await reviewed.createSession(account);
    const run = (text) => reviewed.runTurn({ sessionId: id, turnId: randomUUID(), mode: 'chat', text });
    assert.match(await run(damage), /CASE-/);
    assert.doesNotMatch(await run(yes), /RF-/);
    const snapshot = await reviewed.snapshot(id);
    assert.equal(snapshot.refunds.length, 0);
    assert.equal(snapshot.quote, null);
    const trace = snapshot.traces.at(-2);
    assert.equal(trace.metrics.modelTokens, account === 'demo-marketplace' ? 120 : 60);
    assert.ok(trace.metrics.estimatedCost > 0);
    const prompt = trace.tools.find(({ tool }) => tool === 'reviewDamageProposal').detail.prompt;
    assert.equal(prompt.template, 'review_damage_proposal');
    assert.ok(prompt.instructions.includes('independently check'));
    assert.ok(prompt.inputFields.includes('evidence'));
    assert.equal(prompt.input, undefined);
  }
  assert.deepEqual(calls.map(({ name }) => name), ['assess_damage_policy', 'review_damage_proposal',
    'assess_damage_policy', 'review_damage_proposal', 'assess_damage_policy', 'review_damage_proposal']);
  assert.equal(calls[1].input.proposal.decision, 'quote');
  assert.equal(calls[3].input.proposal.decision, 'review');
  assert.equal(calls[5].input.rechecked, true);
  assert.ok(calls.every(({ input }) => !('ownerId' in input.order) && !('name' in input.order)));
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

test('an out-of-scope policy question creates a ticket without an ungrounded answer', async () => {
  const id = await newSession();
  const answer = await send(id, 'What is your asteroid mining policy?');
  assert.match(answer, /couldn’t verify an applicable policy.*CASE-/s);
  assert.doesNotMatch(answer, /Policy:/);
  const state = await agent.snapshot(id);
  assert.equal(state.tickets[0].reason, 'low-confidence-policy');
  assert.equal(state.quote, null);
  assert.equal(state.refunds.length, 0);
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
