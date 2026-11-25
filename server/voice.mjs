import WebSocket from 'ws';

const sessionLimitMs = 2 * 60_000;
const utteranceLimitBytes = 20 * 24_000 * 2;
const audioLimitBytes = 60 * 24_000 * 2;

export function openVoice(client, config, { Socket = WebSocket, request = fetch } = {}) {
  const provider = new Socket('wss://api.openai.com/v1/realtime?intent=transcription', {
    headers: { Authorization: 'Bearer ' + config.apiKey },
  });
  let ready = false;
  let inputBytes = 0;
  let totalBytes = 0;
  let generation = 0;
  let playback;
  const pendingCommits = [];
  const utterances = new Map();

  function send(event) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
  }

  function interrupt() {
    generation += 1;
    playback?.abort();
  }

  function fail(message) {
    send({ type: 'error', message });
    client.close(1011, 'Voice unavailable');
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
    const event = JSON.parse(raw.toString());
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
        const text = event.transcript.trim();
        send({ type: 'transcript.final', id: turn.id, text });
        if (!text) {
          send({ type: 'speech.ended', id: turn.id });
        } else if (turn.generation === generation) {
          await speak(turn.id);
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

  async function speak(id) {
    playback?.abort();
    const controller = new AbortController();
    playback = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const text = 'Thanks, I heard you. This is the Loopp Support voice check. You can interrupt me by speaking again, or press Stop playback to end this response.';
    try {
      const response = await request('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.speechModel, input: text, voice: 'coral', response_format: 'pcm' }),
        signal,
      });
      if (!response.ok || !response.body) throw new Error('Speech request failed');
      if (signal.aborted) return;
      send({ type: 'speech.started', id, text });
      for await (const chunk of response.body) {
        if (signal.aborted) return;
        send({ type: 'speech.chunk', id, audio: Buffer.from(chunk).toString('base64') });
      }
      send({ type: 'speech.ended', id });
    } catch {
      if (!controller.signal.aborted) send({ type: 'speech.failed', id });
    } finally {
      if (playback === controller) playback = undefined;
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
    pendingCommits.push({ id: event.id, generation });
    inputBytes = 0;
    provider.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
  });

  const expiration = setTimeout(() => {
    send({ type: 'session.ended' });
    client.close(1000, 'Voice session expired');
  }, sessionLimitMs);
  client.on('close', () => {
    clearTimeout(expiration);
    interrupt();
    provider.terminate();
  });
  client.on('error', () => client.terminate());
}
