import type { TurnEvent } from './client';

export type VoicePhase = 'Connecting' | 'Reconnecting' | 'Listening' | 'Hearing you' | 'Transcribing' | 'Speaking' | 'Mic off';

type VoiceCallbacks = {
  phase: (phase: VoicePhase) => void;
  level: (level: number) => void;
  microphone: (label: string, inputs: MediaDeviceInfo[]) => void;
  transcript: (id: string, text: string, final: boolean) => void;
  discardTranscript: (id: string) => void;
  event: (event: TurnEvent) => void;
  interrupted: (id: string) => void;
  playbackChanged: () => void;
  error: (message: string) => void;
};

type VoiceEvent =
  | { type: 'ready' | 'session.ended' | 'session.renew' }
  | { type: 'transcript.delta' | 'transcript.final' | 'speech.started'; id: string; text: string }
  | { type: 'speech.chunk'; id: string; audio: string }
  | { type: 'transcript.failed' | 'speech.ended' | 'speech.failed'; id: string }
  | { type: 'error'; message: string }
  | TurnEvent;

export class VoiceSession {
  private context?: AudioContext;
  private stream?: MediaStream;
  private socket?: WebSocket;
  private recorder?: AudioWorkletNode;
  private output?: AnalyserNode;
  private disposed = false;
  private ready = false;
  private connected = false;
  private renewalRequested = false;
  private reconnectAttempts = 0;
  private connectionTimer?: number;
  private retryTimer?: number;
  private speaking = false;
  private loudFrames = 0;
  private quietFrames = 0;
  private noiseFloor = 0.001;
  private preRoll: Float32Array[] = [];
  private replyId?: string;
  private replyStarted = false;
  private playbackAt = 0;
  private pcmRemainder?: number;
  private sources = new Set<AudioBufferSourceNode>();
  private playbackFinished = false;

  constructor(private readonly ui: VoiceCallbacks) {}

  async start(deviceId = '') {
    this.ui.phase('Connecting');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires HTTPS or localhost.');
      const context = new AudioContext({ sampleRate: 24_000 });
      this.context = context;
      await context.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
      });
      if (this.disposed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('No microphone input is available.');
      track.addEventListener('ended', () => {
        if (this.disposed) return;
        this.ui.error('Microphone disconnected. Select an input and start voice again.');
        this.stop();
      }, { once: true });
      this.ui.microphone(track.label, []);
      void navigator.mediaDevices.enumerateDevices().then((devices) => {
        if (this.disposed) return;
        const inputs = devices.filter(({ kind, deviceId }) =>
          kind === 'audioinput' && deviceId && deviceId !== 'default' && deviceId !== 'communications');
        this.ui.microphone(track.label, inputs);
      }).catch(() => {});
      await context.audioWorklet.addModule('/mic-processor.js');
      if (this.disposed) return;

      this.recorder = new AudioWorkletNode(context, 'mic-processor');
      const mute = context.createGain();
      mute.gain.value = 0;
      this.recorder.connect(mute).connect(context.destination);
      context.createMediaStreamSource(stream).connect(this.recorder);
      this.recorder.port.onmessage = ({ data }: MessageEvent<Float32Array>) => this.onFrame(data);
      this.output = context.createAnalyser();
      this.output.fftSize = 128;
      this.output.connect(context.destination);

      this.connect();
    } catch (error) {
      if (!this.disposed) {
        this.ui.error(error instanceof Error ? error.message : 'Microphone setup failed.');
        this.stop();
      }
    }
  }

  private connect() {
    if (this.disposed) return;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(scheme + '//' + location.host + '/voice');
    this.socket = socket;
    this.connectionTimer = window.setTimeout(() => socket.close(), 10_000);
    socket.onmessage = ({ data }) => {
      if (this.socket === socket) this.onEvent(JSON.parse(data) as VoiceEvent);
    };
    socket.onclose = () => {
      if (this.disposed || this.socket !== socket) return;
      window.clearTimeout(this.connectionTimer);
      if (!this.connected || this.reconnectAttempts >= 2) {
        this.ui.error('Voice disconnected. Start voice to continue.');
        this.stop();
        return;
      }
      const interrupted = this.speaking || Boolean(this.replyId);
      if (this.replyId) {
        if (this.replyStarted) this.ui.interrupted(this.replyId);
        this.ui.discardTranscript(this.replyId);
      }
      this.resetPlayback();
      this.speaking = false;
      this.ready = false;
      this.renewalRequested = false;
      this.loudFrames = 0;
      this.preRoll = [];
      this.ui.level(0);
      if (interrupted) {
        this.ui.error('Your last voice turn may have been interrupted. Check the transcript before continuing.');
        this.ui.playbackChanged();
      }
      this.ui.phase('Reconnecting');
      this.retryTimer = window.setTimeout(() => this.connect(), 150 * ++this.reconnectAttempts);
    };
  }

  private renewIfIdle() {
    if (!this.ready || !this.renewalRequested || this.speaking || this.replyId) return;
    this.ready = false;
    this.ui.phase('Reconnecting');
    this.socket?.close(1000, 'Renew voice connection');
  }

  stopPlayback(renew = true) {
    if (!this.replyId) return;
    this.send({ type: 'interrupt' });
    if (this.replyStarted) this.ui.interrupted(this.replyId);
    this.resetPlayback();
    this.ui.playbackChanged();
    if (this.ready) this.ui.phase('Listening');
    if (renew) this.renewIfIdle();
  }

  sendUtterance() {
    if (!this.speaking) return;
    this.speaking = false;
    this.loudFrames = 0;
    const id = crypto.randomUUID();
    this.replyId = id;
    this.ui.phase('Transcribing');
    this.send({ type: 'commit', id });
  }

  stop() {
    if (this.disposed) return;
    this.stopPlayback(false);
    this.disposed = true;
    window.clearTimeout(this.connectionTimer);
    window.clearTimeout(this.retryTimer);
    this.recorder?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    if (this.context && this.context.state !== 'closed') void this.context.close();
    this.socket?.close();
    this.ui.level(0);
    this.ui.phase('Mic off');
  }

  private send(event: object) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(event));
  }

  private onFrame(frame: Float32Array) {
    if (!this.ready || this.disposed) return;
    const rms = Math.sqrt(frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length);
    const playing = this.sources.size > 0;
    let level = rms;
    if (this.output && playing) {
      const samples = new Float32Array(this.output.fftSize);
      this.output.getFloatTimeDomainData(samples);
      level = Math.max(level, Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length));
    }
    this.ui.level(Math.min(1, Math.sqrt(level * 10)));
    if (!this.speaking) {
      const startThreshold = Math.max(0.004, this.noiseFloor * 3, playing ? 0.018 : 0);
      const audible = rms > startThreshold;
      if (!audible && !playing) this.noiseFloor += (Math.min(rms, 0.012) - this.noiseFloor) * 0.08;
      this.preRoll.push(frame);
      if (this.preRoll.length > 4) this.preRoll.shift();
      this.loudFrames = audible ? this.loudFrames + 1 : 0;
      if (this.loudFrames < 2) return;
      this.stopPlayback(false);
      this.speaking = true;
      this.quietFrames = 0;
      this.ui.phase('Hearing you');
      this.preRoll.forEach((buffer) => this.sendPcm(buffer));
      this.preRoll = [];
      return;
    }
    this.sendPcm(frame);
    const continueThreshold = Math.max(0.0025, this.noiseFloor * 1.6);
    this.quietFrames = rms > continueThreshold ? 0 : this.quietFrames + 1;
    if (this.quietFrames >= 13) this.sendUtterance();
  }

  private sendPcm(samples: Float32Array) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.socket.bufferedAmount > 128_000) {
      this.ui.error('The connection could not keep up with microphone audio.');
      this.stop();
      return;
    }
    const data = new ArrayBuffer(samples.length * 2);
    const pcm = new DataView(data);
    samples.forEach((sample, index) => {
      const clamped = Math.max(-1, Math.min(1, sample));
      pcm.setInt16(index * 2, clamped * (clamped < 0 ? 32768 : 32767), true);
    });
    this.socket.send(data);
  }

  private onEvent(event: VoiceEvent) {
    if (this.disposed) return;
    if ('turnId' in event) {
      this.ui.event(event);
    } else if (event.type === 'ready') {
      window.clearTimeout(this.connectionTimer);
      this.connected = true;
      this.reconnectAttempts = 0;
      this.ready = true;
      this.ui.phase('Listening');
    } else if (event.type === 'session.renew' || event.type === 'session.ended') {
      this.renewalRequested = true;
      this.renewIfIdle();
    } else if (event.type === 'error') {
      this.ui.error(event.message);
      this.stop();
    } else if (event.type === 'transcript.delta' || event.type === 'transcript.final') {
      if (event.text) this.ui.transcript(event.id, event.text, event.type === 'transcript.final');
    } else if ('id' in event && event.id === this.replyId) {
      if (event.type === 'speech.started') {
        this.replyStarted = true;
      } else if (event.type === 'speech.chunk') {
        this.playPcm(event.audio);
      } else if (event.type === 'speech.ended') {
        this.playbackFinished = true;
        this.finishIfDrained();
      } else if (event.type === 'speech.failed' || event.type === 'transcript.failed') {
        this.ui.error(event.type === 'speech.failed' ? 'Speech playback failed.' : 'Could not transcribe that utterance. Try again.');
        this.resetPlayback();
        this.ui.phase('Listening');
        this.renewIfIdle();
      }
    }
  }

  private playPcm(encoded: string) {
    const context = this.context;
    if (!context) return;
    const value = atob(encoded);
    const bytes = this.pcmRemainder === undefined ? value : String.fromCharCode(this.pcmRemainder) + value;
    const length = Math.floor(bytes.length / 2);
    this.pcmRemainder = bytes.length % 2 ? bytes.charCodeAt(bytes.length - 1) : undefined;
    if (!length) return;
    const buffer = context.createBuffer(1, length, 24_000);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < length; index++) {
      const signed = (bytes.charCodeAt(index * 2 + 1) << 24 | bytes.charCodeAt(index * 2) << 16) >> 16;
      samples[index] = signed / 32768;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output ?? context.destination);
    const start = Math.max(context.currentTime + 0.02, this.playbackAt);
    this.playbackAt = start + buffer.duration;
    this.sources.add(source);
    this.ui.phase('Speaking');
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      this.finishIfDrained();
    };
    source.start(start);
  }

  private finishIfDrained() {
    if (!this.playbackFinished || this.sources.size) return;
    if (this.replyStarted) this.send({ type: 'playback.finished', id: this.replyId });
    this.resetPlayback();
    this.ui.phase('Listening');
    this.ui.playbackChanged();
    this.renewIfIdle();
  }

  private resetPlayback() {
    this.replyId = undefined;
    this.replyStarted = false;
    this.playbackAt = 0;
    this.pcmRemainder = undefined;
    this.playbackFinished = false;
    for (const source of this.sources) source.stop();
    this.sources.clear();
  }
}
