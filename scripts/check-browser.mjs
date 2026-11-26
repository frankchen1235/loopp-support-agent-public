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
const agent = createAgent(db, { embedding, date: () => base, model: textProvider({}) });
let turns = 0;
let audio = 0;
let interruptions = 0;
class MockTranscription extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  constructor() {
    super();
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
      value: async () => {
        if (window.denyMicrophone) throw new DOMException('Permission denied', 'NotAllowedError');
        const context = new AudioContext();
        await context.resume();
        const destination = context.createMediaStreamDestination();
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        gain.gain.value = 0;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        window.injectSpeech = () => {
          gain.gain.value = 0.25;
          setTimeout(() => { gain.gain.value = 0; }, 350);
        };
        return destination.stream;
      },
    });
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const input = page.getByRole('textbox', { name: 'Message' });
  const send = async (text) => {
    await input.fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
  };
  await send(damage);
  await page.getByText('Pending refund · USD 29.00. Confirm in chat or voice.').waitFor();
  const voiceButton = page.getByRole('button', { name: 'Start voice' });
  await page.evaluate(() => { window.denyMicrophone = true; });
  await voiceButton.click();
  await page.getByRole('alert').getByText('Permission denied').waitFor();
  await page.evaluate(() => { window.denyMicrophone = false; });
  await voiceButton.click();
  await page.getByText('Listening', { exact: true }).waitFor();
  await page.evaluate(() => window.injectSpeech());
  await page.getByText('Test transcript', { exact: true }).waitFor();
  await page.getByText('Speaking', { exact: true }).waitFor();
  const confirmation = page.getByText(/Your simulated refund of USD 29.00/);
  const receipt = (await confirmation.textContent()).match(/RF-[A-Z0-9]+/)[0];
  await page.evaluate(() => window.injectSpeech());
  await page.getByText('Loopp Support · playback interrupted').waitFor();
  await page.getByText(lookup, { exact: true }).waitFor();
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(1).waitFor();
  assert.ok(audio > 10000 && turns === 2 && interruptions >= 1);
  await page.getByRole('button', { name: 'End voice' }).click();
  await page.reload();
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(1).waitFor();
  await send('What is the refund reference?');
  await page.getByText(new RegExp('Refund reference: ' + receipt)).nth(2).waitFor();
  await page.getByLabel('Demo account').selectOption('demo-marketplace');
  await page.getByText(new RegExp(receipt)).first().waitFor({ state: 'detached' });
  await send(damage);
  await page.getByText(/support ticket CASE-/).waitFor();
  await page.getByText('Turn details', { exact: true }).click();
  await page.getByLabel('Inject a fault on the next turn').selectOption('tool.failed');
  await send(damage);
  const failed = page.getByText(/Find order · failed/).last();
  await failed.waitFor();
  assert.deepEqual(errors, []);
  console.log('Chromium synthetic flow passed: chat quote, microphone denial recovery, PCM, voice confirmation, interruption, receipt lookup/reload, marketplace ticket, tool recovery.');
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
