import { EventEmitter } from 'node:events';
import { setImmediate, setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openVoice } from '../server/voice.mjs';

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  send(message) { this.sent.push(JSON.parse(message)); }
  close() { this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  receive(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
}

function setup(t, request, options = {}) {
  const client = new FakeSocket();
  const provider = new FakeSocket();
  openVoice(client, { apiKey: 'fake', transcribeModel: 'fake-stt', speechModel: 'fake-tts',
    runTurn: () => 'Verified support response.' }, {
    Socket: function () { return provider; },
    request, ...options,
  });
  t.after(() => client.close());
  provider.emit('open');
  provider.receive({ type: 'session.updated' });
  return { client, provider };
}

test('a timed renewal leaves committed input and its reply on the existing socket', async (t) => {
  const { client, provider } = setup(t, async () => new Response(Uint8Array.of(0, 0)), { renewAfterMs: 5 });
  commit(client, provider);
  await wait(15);
  assert.deepEqual(client.sent.at(-1), { type: 'session.renew', reason: 'connection-age' });
  assert.equal(client.readyState, 1);
  provider.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: 'Hello' });
  await setImmediate();
  assert.equal(client.sent.at(-1).type, 'speech.ended');
  assert.equal(client.readyState, 1);
});

function commit(client, provider) {
  client.emit('message', Buffer.alloc(5760), true);
  client.receive({ type: 'commit', id: 'turn-1' });
  provider.receive({ type: 'input_audio_buffer.committed', item_id: 'item-1' });
}

test('relays PCM, partial and final transcripts, and streamed speech', async (t) => {
  const { client, provider } = setup(t, async () => new Response(Uint8Array.of(0, 0, 0, 0)));
  assert.equal(provider.sent[0].session.audio.input.format.rate, 24000);
  commit(client, provider);
  assert.deepEqual(provider.sent.slice(1).map((event) => event.type), [
    'input_audio_buffer.append', 'input_audio_buffer.commit',
  ]);
  provider.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item-1', delta: 'Hel' });
  provider.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: 'Hello' });
  await setImmediate();
  assert.deepEqual(client.sent.map((event) => event.type), [
    'ready', 'transcript.delta', 'transcript.final', 'speech.started', 'speech.chunk', 'speech.ended',
  ]);
  assert.equal(client.sent[2].id, 'turn-1');
  assert.equal(client.sent[2].text, 'Hello');
});

test('interrupting prevents late audio from playing and aborts the speech request', async (t) => {
  let speechSignal;
  let resolveSpeech;
  const { client, provider } = setup(t, (_url, { signal }) => {
    speechSignal = signal;
    return new Promise((resolve) => { resolveSpeech = resolve; });
  });
  commit(client, provider);
  provider.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item-1', transcript: 'Hello' });
  await setImmediate();
  client.receive({ type: 'interrupt' });
  assert.equal(speechSignal.aborted, true);
  resolveSpeech(new Response(Uint8Array.of(0, 0)));
  await setImmediate();
  assert.deepEqual(client.sent.map((event) => event.type), ['ready', 'transcript.final']);
});
