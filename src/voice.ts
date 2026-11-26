import type { TurnEvent } from './client';

export type VoicePhase = 'Connecting' | 'Listening' | 'Transcribing' | 'Speaking' | 'Mic off';

type VoiceCallbacks = {
  phase: (phase: VoicePhase) => void;
  level: (level: number) => void;
  transcript: (id: string, text: string, final: boolean) => void;
  event: (event: TurnEvent) => void;
  interrupted: (id: string) => void;
  playbackChanged: () => void;
  error: (message: string) => void;
};

type VoiceEvent =
  | { type: 'ready' | 'session.ended' }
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
  private speaking = false;
  private loudFrames = 0;
  private quietFrames = 0;
  private preRoll: Float32Array[] = [];
  private replyId?: string;
  private replyStarted = false;
  private playbackAt = 0;
  private pcmRemainder?: number;
  private sources = new Set<AudioBufferSourceNode>();
  private playbackFinished = false;

  constructor(private readonly ui: VoiceCallbacks) {}

  async start() {
    this.ui.phase('Connecting');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access requires HTTPS or localhost.');
      const context = new AudioContext({ sampleRate: 24_000 });
      this.context = context;
      await context.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (this.disposed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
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

      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      this.socket = new WebSocket(scheme + '//' + location.host + '/voice');
      this.socket.onmessage = ({ data }) => this.onEvent(JSON.parse(data) as VoiceEvent);
      this.socket.onclose = () => {
        if (!this.disposed) {
          this.ui.error('Voice disconnected. Start a new session to continue.');
          this.stop();
        }
      };
      this.socket.onerror = () => {
        this.ui.error('Could not open the voice connection.');
        this.stop();
      };
    } catch (error) {
      if (!this.disposed) {
        this.ui.error(error instanceof Error ? error.message : 'Microphone setup failed.');
        this.stop();
      }
    }
  }

  stopPlayback() {
    if (!this.replyId) return;
    this.send({ type: 'interrupt' });
    if (this.replyStarted) this.ui.interrupted(this.replyId);
    this.resetPlayback();
    this.ui.playbackChanged();
    if (this.ready) this.ui.phase('Listening');
  }

  stop() {
    if (this.disposed) return;
    this.stopPlayback();
    this.disposed = true;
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
    let level = rms;
    if (this.output && this.sources.size) {
      const samples = new Float32Array(this.output.fftSize);
      this.output.getFloatTimeDomainData(samples);
      level = Math.max(level, Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length));
    }
    this.ui.level(Math.min(1, level * 10));
    const audible = rms > 0.018;
    if (!this.speaking) {
      this.preRoll.push(frame);
      if (this.preRoll.length > 4) this.preRoll.shift();
      this.loudFrames = audible ? this.loudFrames + 1 : 0;
      if (this.loudFrames < 2) return;
      this.stopPlayback();
      this.speaking = true;
      this.quietFrames = 0;
      this.preRoll.forEach((buffer) => this.sendPcm(buffer));
      this.preRoll = [];
      return;
    }
    this.sendPcm(frame);
    this.quietFrames = audible ? 0 : this.quietFrames + 1;
    if (this.quietFrames < 13) return;
    this.speaking = false;
    this.loudFrames = 0;
    const id = crypto.randomUUID();
    this.replyId = id;
    this.ui.phase('Transcribing');
    this.send({ type: 'commit', id });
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
      this.ready = true;
      this.ui.phase('Listening');
    } else if (event.type === 'error' || event.type === 'session.ended') {
      this.ui.error(event.type === 'error' ? event.message : 'Voice session ended. Start voice to continue.');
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
