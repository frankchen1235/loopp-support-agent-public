import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { connect, migrate, seed } from '../server/data.mjs';
import { embeddingProvider, ingest } from '../server/policies.mjs';
import { createAgent } from '../server/agent.mjs';
import { textProvider } from '../server/model.mjs';
import { supportServer } from '../server/index.mjs';

const base = '2026-11-25';
const damage = 'My headphones arrived damaged yesterday. Can I get a refund?';
const confirm = 'Yes, please refund it.';
const lookup = 'What’s the refund reference?';
const embedding = embeddingProvider({});
const db = await connect({ url: '', directory: 'memory://' });
await migrate(db);
await seed(db, base);
await ingest(db, embedding);
const localModel = textProvider({});
let observerDelay = false;
const agent = createAgent(db, { embedding, date: () => base, async model(...args) {
  if (observerDelay) await sleep(800);
  return localModel(...args);
} });
let turns = 0;
let audio = 0;
let interruptions = 0;
let connections = 0;
class MockTranscription extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  constructor() {
    super();
    connections++;
    setImmediate(() => this.emit('open'));
  }
  send(raw) {
    const event = JSON.parse(raw);
    if (event.type === 'session.update') this.deliver({ type: 'session.updated' });
    if (event.type === 'input_audio_buffer.append') audio += Buffer.from(event.audio, 'base64').length;
    if (event.type !== 'input_audio_buffer.commit') return;
    const item_id = String(++turns);
    this.deliver({ type: 'input_audio_buffer.committed', item_id });
    this.deliver({ type: 'conversation.item.input_audio_transcription.delta', item_id, delta: 'Test transcript' });
    setTimeout(() => this.deliver({ type: 'conversation.item.input_audio_transcription.completed', item_id,
      transcript: item_id === '1' ? confirm : lookup }), 1500);
  }
  deliver(event) { this.emit('message', JSON.stringify(event)); }
  terminate() { this.readyState = 3; }
}
const server = supportServer(agent, { env: {}, allowVoiceWithoutKey: true, voiceOptions: {
  Socket: MockTranscription,
  renewAfterAudioBytes: 10_000,
  request: async (_url, { signal }) => {
    signal.addEventListener('abort', () => interruptions++, { once: true });
    return new Response(new ReadableStream({
      async start(controller) {
        const pcm = new Int16Array(2400);
        for (let sample = 0; sample < pcm.length; sample++) pcm[sample] = Math.sin(sample / 12) * 500;
        const bytes = new Uint8Array(pcm.buffer);
        for (let index = 0; index < 50 && !signal.aborted; index++) {
          controller.enqueue(bytes);
          await sleep(60);
        }
        controller.close();
      },
    }));
  },
} });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async ({ audio }) => {
        if (window.denyMicrophone) throw new DOMException('Permission denied', 'NotAllowedError');
        window.microphoneStarts = (window.microphoneStarts || 0) + 1;
        window.requestedMicrophone = audio.deviceId?.exact ?? '';
        const context = new AudioContext();
        await context.resume();
        const destination = context.createMediaStreamDestination();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        gain.gain.value = 0;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        window.injectSpeech = (volume = 0.25) => {
          gain.gain.value = volume;
          setTimeout(() => { gain.gain.value = 0; }, 350);
        };
        return destination.stream;
      },
    });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
      value: async () => [
        { kind: 'audioinput', deviceId: 'built-in', label: 'Built-in microphone' },
        { kind: 'audioinput', deviceId: 'headset', label: 'Headset microphone' },
      ],
    });
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const input = page.getByRole('textbox', { name: 'Message' });
  const send = async (text) => {
    await input.fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
  };
  await send('I want a refund.');
  await page.getByText(/I found several matching orders/).filter({ hasText: /ORD-1001.*ORD-1007/s }).waitFor();
  assert.deepEqual(await page.getByLabel('Demo account').locator('option').allTextContents(),
    ['Avery Park · Plus', 'Jordan Lee · Standard', 'Morgan Diaz · Plus']);
  assert.equal(await page.getByText(/Pending refund/).count(), 0);
  await send('I’ll take the first one.');
  await page.getByText(/You selected Wave headphones.*reason for the refund/).waitFor();
  await send('It arrived damaged.');
  await page.getByText('Pending refund · USD 29.00. Confirm in chat or voice.').waitFor();
  const voiceButton = page.getByRole('button', { name: 'Start voice' });
  await page.evaluate(() => { window.denyMicrophone = true; });
  await voiceButton.click();
  await page.getByRole('alert').getByText('Permission denied').waitFor();
  await page.evaluate(() => { window.denyMicrophone = false; });
  await voiceButton.click();
  await page.getByText('Listening', { exact: true }).waitFor();
  await page.getByLabel('Microphone', { exact: true }).selectOption('headset');
  await page.waitForFunction(() => window.requestedMicrophone === 'headset');
  await page.getByText('Listening', { exact: true }).waitFor();
  await page.evaluate(() => window.injectSpeech(0.01));
  await page.getByText('Hearing you', { exact: true }).waitFor();
  await page.getByText('Test transcript', { exact: true }).waitFor();
  await page.getByText('Speaking', { exact: true }).waitFor();
  const confirmation = page.getByText(/Your simulated refund of USD 29.00/);
  const receipt = (await confirmation.textContent()).match(/RF-[A-Z0-9]+/)[0];
  const renewed = page.waitForEvent('websocket', (socket) => socket.url().endsWith('/voice'));
  await page.evaluate(() => window.injectSpeech());
  await page.getByText('Loopp Support · playback interrupted').waitFor();
  await page.getByText(lookup, { exact: true }).waitFor();
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(1).waitFor();
  assert.ok(audio > 10000 && turns === 2 && interruptions >= 1);
  await renewed;
  await page.getByText('Listening', { exact: true }).waitFor();
  assert.equal(connections, 3);
  assert.equal(await page.evaluate(() => window.microphoneStarts), 2);
  await page.evaluate(() => window.injectSpeech());
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(2).waitFor();
  await page.getByRole('button', { name: 'End voice' }).click();
  await page.reload();
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(2).waitFor();
  await send('What is the refund reference?');
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(3).waitFor();
  await page.getByLabel('Demo account').selectOption('demo-marketplace');
  await page.getByText(new RegExp(receipt)).first().waitFor({ state: 'detached' });
  await send(damage);
  await page.getByRole('log').getByText(/support ticket CASE-/).waitFor();
  assert.equal(await page.getByText('Turn details', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('Current tool steps').count(), 0);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('link', { name: 'Demo observer' }).click();
  const observer = page.getByRole('complementary', { name: 'Demo observer' });
  const architecture = observer.getByRole('region', { name: 'Agent architecture' });
  const timeline = observer.getByRole('region', { name: 'Execution timeline' });
  await timeline.getByText('Targeted policy recheck', { exact: true }).waitFor();
  await observer.getByText('Policy recheck requested', { exact: true }).waitFor();
  await page.getByText('Turn details', { exact: true }).click();
  await page.getByLabel('Inject a fault on the next turn').selectOption('tool.failed');
  await send(damage);
  await timeline.getByText('Demo fault: tool.failed', { exact: true }).waitFor();
  await page.getByRole('log').getByText(/support ticket CASE-/).nth(1).waitFor();
  assert.ok((await observer.boundingBox()).x > (await input.boundingBox()).x);
  const inactiveBackground = await architecture.locator('[data-agent="orders"][data-state="idle"]')
    .evaluate(node => getComputedStyle(node).backgroundColor);
  for (const agent of ['supervisor', 'reasoning', 'router', 'refund']) {
    const node = architecture.locator('[data-agent="' + agent + '"][data-state="completed"]');
    await node.waitFor();
    assert.notEqual(await node.evaluate(element => getComputedStyle(element).backgroundColor), inactiveBackground, agent);
  }

  const view = observer.getByLabel('View', { exact: true });
  await view.selectOption({ label: 'Turn 1 · chat' });
  await observer.getByRole('button', { name: 'Play replay', exact: true }).click();
  await architecture.locator('[data-agent="supervisor"][aria-current="step"]').waitFor();
  const scrubber = observer.getByRole('slider', { name: 'Replay step' });
  await scrubber.press('Home');
  await timeline.getByText('No steps at this point in the replay.', { exact: true }).waitFor();
  await scrubber.press('End');
  await timeline.getByText(/CASE-[A-Z0-9]+/).waitFor();

  await view.selectOption('');
  observerDelay = true;
  await send(damage);
  await architecture.locator('[data-agent="reasoning"][data-state="running"]').waitFor();
  await observer.getByText('Chat · Completed', { exact: true }).waitFor();
  observerDelay = false;
  await timeline.getByText('Targeted policy recheck', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'Start voice', exact: true }).click();
  await page.getByText('Listening', { exact: true }).waitFor();
  await page.evaluate(() => window.injectSpeech());
  await observer.getByText('Voice · Completed', { exact: true }).waitFor();
  await timeline.getByText('Assigned to Refund Agent', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'End voice', exact: true }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log('Chromium synthetic flow passed: order selection, quiet voice confirmation, microphone selection, interruption, automatic renewal on the same microphone and session, receipt recovery, marketplace ticket and tool recovery.');
  console.log('Demo observer passed: historical replay, live Agent highlights, marketplace recheck and ticket, voice updates, and mobile layout.');
} catch (error) {
  console.error({ audio, turns, interruptions });
  const page = browser?.contexts()[0]?.pages()[0];
  if (page && !page.isClosed()) console.error(await page.locator('main').innerText({ timeout: 1000 }).catch(() => 'Page unavailable'));
  throw error;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await db.close();
}
