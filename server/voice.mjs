import WebSocket from 'ws';

const sessionLimitMs = 2 * 60_000;
const utteranceLimitBytes = 20 * 24_000 * 2;
const audioLimitBytes = 60 * 24_000 * 2;
const renewalGraceMs = 65_000;

export function openVoice(client, config, { Socket = WebSocket, request = fetch,
  renewAfterMs = sessionLimitMs, renewAfterAudioBytes = audioLimitBytes - utteranceLimitBytes } = {}) {
  const provider = new Socket('wss://api.openai.com/v1/realtime?intent=transcription', {
    headers: { Authorization: 'Bearer ' + config.apiKey },
  });
  let ready = false;
  let inputBytes = 0;
  let totalBytes = 0;
  let generation = 0;
  let playback;
  let activeTurn;
  let lastPlayback;
  let renewal;
  const pendingCommits = [];
  const utterances = new Map();

  function send(event) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
  }

  function interrupt() {
    generation += 1;
    playback?.abort();
    if (lastPlayback) record(lastPlayback, { playback: 'interrupted' });
    lastPlayback = undefined;
  }

  function record(id, values) {
    if (!config.recordAudio) return;
    void config.recordAudio(id, values).then(() => send({ type: 'playback.updated', turnId: id })).catch(() => {});
  }

  function fail(message) {
    send({ type: 'error', message });
    client.close(1011, 'Voice unavailable');
  }

  function requestRenewal(reason) {
    if (renewal || client.readyState !== WebSocket.OPEN) return;
    send({ type: 'session.renew', reason });
    renewal = setTimeout(() => client.close(4000, 'Voice connection renewal'), renewalGraceMs);
  }

  provider.on('open', () => provider.send(JSON.stringify({
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription: { model: config.transcribeModel },
          turn_detection: null,
        },
      },
    },
  })));

  provider.on('message', async (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      fail('The transcription provider sent an invalid event.');
      return;
    }
    switch (event.type) {
      case 'session.updated':
      case 'transcription_session.updated':
        if (ready) break;
        ready = true;
        send({ type: 'ready' });
        break;
      case 'input_audio_buffer.committed': {
        const turn = pendingCommits.shift();
        if (turn) utterances.set(event.item_id, turn);
        break;
      }
      case 'conversation.item.input_audio_transcription.delta': {
        const turn = utterances.get(event.item_id);
        if (turn) send({ type: 'transcript.delta', id: turn.id, text: event.delta });
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const turn = utterances.get(event.item_id);
        utterances.delete(event.item_id);
        if (!turn) break;
        const text = typeof event.transcript === 'string' ? event.transcript.trim() : '';
        send({ type: 'transcript.final', id: turn.id, text });
        if (!text) {
          send({ type: 'speech.ended', id: turn.id });
        } else if (turn.generation === generation) {
          await reply(turn, text);
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const turn = utterances.get(event.item_id);
        utterances.delete(event.item_id);
        if (turn) send({ type: 'transcript.failed', id: turn.id });
        break;
      }
      case 'error':
        console.warn('Transcription error:', event.error?.code ?? 'unknown');
        fail('Transcription is unavailable. Try starting a new voice session.');
        break;
    }
  });
  provider.on('error', () => fail('Could not reach the transcription provider.'));
  provider.on('close', () => {
    if (client.readyState === WebSocket.OPEN) fail('The transcription connection closed.');
  });

  function reply(turn, text) {
    // Keep the next utterance queued until a canceled turn has released the session.
    const previous = activeTurn;
    const run = async () => {
      if (turn.generation !== generation) return;
      playback?.abort();
      const controller = new AbortController();
      playback = controller;
      try {
        const answer = await config.runTurn({ turnId: turn.id, mode: 'voice', text, signal: controller.signal, send });
        record(turn.id, { sttAudioSeconds: turn.audioSeconds });
        if (controller.signal.aborted) return;
        if (answer) await speak(turn, answer, controller);
        else send({ type: 'speech.ended', id: turn.id });
      } catch (error) {
        if (!controller.signal.aborted) send({ type: 'turn.error', turnId: turn.id,
          message: error.status ? error.message : 'Could not finish this voice turn.' });
        if (!controller.signal.aborted) send({ type: 'speech.ended', id: turn.id });
      } finally {
        if (playback === controller) playback = undefined;
      }
    };
    const result = previous ? previous.then(run) : run();
    activeTurn = result;
    void result.finally(() => {
      if (activeTurn === result) activeTurn = undefined;
    });
    return result;
  }

  async function speak({ id, committedAt }, text, controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    let bytes = 0;
    try {
      const response = await request('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.speechModel, input: text, voice: 'coral', response_format: 'pcm' }),
        signal,
      });
      if (!response.ok || !response.body) throw new Error('Speech request failed');
      signal.throwIfAborted();
      lastPlayback = id;
      send({ type: 'speech.started', id, text });
      for await (const chunk of response.body) {
        signal.throwIfAborted();
        if (bytes < 2 && bytes + chunk.byteLength >= 2) {
          record(id, { firstAudioMs: Math.round(performance.now() - committedAt), playback: 'streaming' });
        }
        bytes += chunk.byteLength;
        send({ type: 'speech.chunk', id, audio: Buffer.from(chunk).toString('base64') });
      }
      signal.throwIfAborted();
      record(id, { audioSeconds: bytes / 48_000, audioStreamMs: Math.round(performance.now() - committedAt), playback: 'delivered' });
      send({ type: 'speech.ended', id });
    } catch {
      if (!controller.signal.aborted) {
        record(id, { playback: 'failed', audioSeconds: bytes / 48_000 });
        send({ type: 'speech.failed', id });
      } else if (bytes) {
        record(id, { audioSeconds: bytes / 48_000 });
      }
    }
  }

  client.on('message', (raw, binary) => {
    if (!ready || provider.readyState !== WebSocket.OPEN) return;
    if (binary) {
      if (raw.length % 2 || inputBytes + raw.length > utteranceLimitBytes ||
          totalBytes + raw.length > audioLimitBytes || provider.bufferedAmount > 256_000) {
        fail('Voice audio limit reached. Start a new session to continue.');
        return;
      }
      inputBytes += raw.length;
      totalBytes += raw.length;
      provider.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: raw.toString('base64') }));
      return;
    }

    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (event?.type === 'interrupt') interrupt();
    if (event?.type === 'playback.finished' && event.id === lastPlayback) {
      record(event.id, { playback: 'finished' });
      lastPlayback = undefined;
    }
    if (event?.type !== 'commit' || typeof event.id !== 'string' || event.id.length > 64 || !inputBytes) return;
    if (pendingCommits.length + utterances.size >= 4) {
      fail('Too many voice turns are waiting for transcription.');
      return;
    }
    if (inputBytes < 4_800) {
      inputBytes = 0;
      provider.send(JSON.stringify({ type: 'input_audio_buffer.clear' }));
      send({ type: 'transcript.failed', id: event.id });
      return;
    }
    pendingCommits.push({ id: event.id, generation, committedAt: performance.now(), audioSeconds: inputBytes / 48_000 });
    inputBytes = 0;
    provider.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    if (totalBytes >= renewAfterAudioBytes) requestRenewal('audio-budget');
  });

  const expiration = setTimeout(() => requestRenewal('connection-age'), renewAfterMs);
  client.on('close', () => {
    clearTimeout(expiration);
    clearTimeout(renewal);
    interrupt();
    provider.terminate();
  });
  client.on('error', () => client.terminate());
}
