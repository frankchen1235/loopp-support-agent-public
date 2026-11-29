import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const target = new URL(process.argv[2] ?? 'http://127.0.0.1:3000');
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
assert.ok(target.protocol === 'https:' || (loopback && target.protocol === 'http:'),
  'A deployed target must use HTTPS.');
assert.ok(!target.username && !target.password, 'Use a URL without embedded credentials.');
const expectedDatabase = process.argv[3] ?? (loopback ? 'pglite' : 'postgres');
assert.ok(['postgres', 'pglite'].includes(expectedDatabase), 'Expected database must be postgres or pglite.');

const damage = 'My headphones arrived damaged yesterday. Can I get a refund?';
const confirm = 'Yes, please refund it.';
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH }
  : { channel: 'chrome' });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(12000);

  const healthResponse = await context.request.get(new URL('/api/health', target).href, { timeout: 90000 });
  assert.ok(healthResponse.ok(), 'Health check failed with HTTP ' + healthResponse.status());
  const health = await healthResponse.json();
  assert.equal(health.dataReady, true);
  assert.equal(health.database, expectedDatabase);
  const home = await page.goto(target.origin, { timeout: 90000 });
  assert.ok(home?.ok(), 'Could not load the demo homepage.');
  const accounts = page.getByLabel('Demo account');
  await page.waitForFunction(() => {
    const select = document.querySelector('#account');
    return select?.value === 'demo-plus' && !select.disabled;
  });
  if (target.protocol === 'https:') {
    assert.ok((await context.cookies(target.origin)).some((cookie) =>
      cookie.name === 'loopp_session' && cookie.secure && cookie.httpOnly), 'Expected a secure HTTP-only session cookie.');
  }
  console.log('PASS homepage, demo accounts, database readiness (' + health.database + ')' +
    (target.protocol === 'https:' ? ', HTTPS session cookie' : ''));

  const message = page.getByRole('textbox', { name: 'Message' });
  const answerLog = page.getByRole('log');
  async function send(text) {
    await message.fill(text);
    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/chat' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const response = await responsePromise;
    assert.equal(response.status(), 200);
    assert.match(response.headers()['content-type'], /^text\/event-stream\b/);
    const events = (await response.text()).split('\n')
      .filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1));
    return events;
  }
  async function session() {
    const response = await context.request.get(new URL('/api/session', target).href);
    assert.ok(response.ok());
    return response.json();
  }
  async function switchAccount(id) {
    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/session' && response.request().method() === 'POST');
    await accounts.selectOption(id);
    assert.equal((await responsePromise).status(), 201);
    await page.waitForFunction((value) => document.querySelector('#account')?.value === value, id);
    await answerLog.getByRole('article').nth(1).waitFor({ state: 'detached' });
  }

  const quoted = await send(damage);
  assert.ok(quoted.filter((event) => event.type === 'tool.completed').length >= 3);
  await answerLog.getByText(/plus-returns/).waitFor();
  await page.getByText(/Pending refund · USD 29\.00/).waitFor();
  assert.equal((await session()).refunds.length, 0);
  await send(confirm);
  const reply = await answerLog.getByText(/Your simulated refund of USD 29\.00/).textContent();
  const receipt = reply?.match(/RF-[A-Z0-9]+/)?.[0];
  assert.ok(receipt);
  await send(confirm);
  await page.reload();
  await answerLog.getByText(receipt, { exact: false }).first().waitFor();
  assert.deepEqual((await session()).refunds.map(({ reference }) => reference), [receipt]);
  console.log('PASS streamed tools, Plus policy citation, confirmation, replay and refresh (one refund)');

  await switchAccount('demo-standard');
  await send(damage);
  await answerLog.getByText(/14-calendar-day.*standard-returns/).waitFor();
  assert.equal((await session()).refunds.length, 0);

  await switchAccount('demo-marketplace');
  await send(damage);
  await answerLog.getByText(/support ticket CASE-/).waitFor();
  const marketplace = await session();
  assert.equal(marketplace.tickets.length, 1);
  assert.equal(marketplace.refunds.length, 0);
  console.log('PASS cited Standard decline and marketplace escalation without refund');

  assert.equal(await page.getByText('Turn details', { exact: true }).count(), 0);
  await page.getByRole('link', { name: 'Demo observer' }).click();
  await page.getByRole('complementary', { name: 'Demo observer' }).waitFor();
  await page.getByText('Turn details', { exact: true }).click();
  const faults = [
    ['model.429', 'selectNextStep'],
    ['model.timeout', 'selectNextStep'],
    ['retrieval.failed', 'searchPolicies'],
    ['tool.failed', 'getOrder'],
  ];
  for (const [fault, tool] of faults) {
    const responsePromise = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/fault' && response.request().method() === 'POST');
    await page.getByLabel('Inject a fault on the next turn').selectOption(fault);
    assert.ok((await responsePromise).ok());
    const events = await send(damage);
    assert.ok(events.some((event) => event.type === 'tool.failed' && event.tool === tool), 'Missing failure for ' + fault);
    assert.ok(events.some((event) => event.type === 'tool.completed' && event.tool === tool), 'Missing retry for ' + fault);
    assert.equal(events.at(-1).outcome, 'completed');
  }
  const trace = (await session()).traces.at(-1);
  assert.ok(Number.isFinite(trace.metrics.elapsedMs));
  assert.ok(Number.isFinite(trace.metrics.firstEventMs));
  await page.locator('details.trace').getByText('Turn duration', { exact: true }).waitFor();
  await page.getByText('Text estimate', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS injected 429, model timeout, retrieval failure, tool failure and visible turn metrics');
  console.log(health.voiceEnabled ? 'PENDING real microphone and OpenAI voice acceptance' :
    'PENDING voice acceptance until OPENAI_API_KEY is configured on the target');
} finally {
  await browser.close();
}
