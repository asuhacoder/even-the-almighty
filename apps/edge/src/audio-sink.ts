import { concatBytes, pcm16ToFloat32, type Clock, type TimerHandle } from '@almighty/stdlib';
import { TtsFormat, type TtsControl, type TtsFrame } from '@almighty/wire';

export interface AudioBufferLike {
  readonly duration: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceLike {
  buffer: AudioBufferLike | null;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly destination: unknown;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource(): AudioBufferSourceLike;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

export type AudioContextCtor = new () => AudioContextLike;

export interface SpeechLike {
  speak(text: string, onEnd: () => void): void;
  cancel(): void;
}

export interface AudioSink {
  control(msg: TtsControl): void;
  frame(frame: TtsFrame): void;
  speak(text: string): void;
  stop(): void;
  finish(): void;
  suspendNow(): Promise<void>;
  readonly playing: boolean;
  readonly armedTimers: number;
  readonly contextState: string;
}

export interface AudioSinkOptions {
  readonly AudioContext?: AudioContextCtor;
  readonly speech?: SpeechLike;
  readonly clock: Clock;
  readonly suspendAfterMs?: number;
  readonly onPlaying?: (playing: boolean) => void;
}

export function createAudioSink({ AudioContext, speech, clock, suspendAfterMs = 1500, onPlaying }: AudioSinkOptions): AudioSink {
  let ctx: AudioContextLike | null = null;
  let streamId: number | null = null;
  let streamOpen = false;
  let speaking = false;
  let decoding = 0;
  let nextAt = 0;
  let pending: Uint8Array[] = [];
  let playing = false;
  let timer: TimerHandle | null = null;
  const active = new Set<AudioBufferSourceLike>();

  const disarm = (): void => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };

  const setPlaying = (next: boolean): void => {
    if (playing === next) return;
    playing = next;
    onPlaying?.(next);
  };

  const settle = (): void => {
    if (streamOpen || speaking || decoding > 0 || active.size > 0) return;
    setPlaying(false);
    disarm();
    if (!ctx || ctx.state === 'suspended') return;
    const context = ctx;
    timer = clock.setTimeout(() => {
      timer = null;
      if (!playing) void context.suspend();
    }, suspendAfterMs);
  };

  const context = (): AudioContextLike | null => {
    if (!ctx && AudioContext) ctx = new AudioContext();
    if (ctx && ctx.state === 'suspended') void ctx.resume();
    return ctx;
  };

  const play = (buffer: AudioBufferLike): void => {
    const c = ctx;
    if (!c) return;
    const source = c.createBufferSource();
    source.buffer = buffer;
    source.connect(c.destination);
    source.onended = () => {
      active.delete(source);
      settle();
    };
    nextAt = Math.max(nextAt, c.currentTime);
    active.add(source);
    source.start(nextAt);
    nextAt += buffer.duration;
  };

  const decodePending = (): void => {
    const c = ctx;
    if (!c || pending.length === 0) return;
    const bytes = concatBytes(pending);
    pending = [];
    decoding++;
    const id = streamId;
    c.decodeAudioData(bytes.slice().buffer).then(
      (buffer) => {
        decoding--;
        if (streamId === id) play(buffer);
        settle();
      },
      () => {
        decoding--;
        settle();
      },
    );
  };

  const begin = (): void => {
    disarm();
    setPlaying(true);
  };

  const stop = (): void => {
    for (const source of active) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        void 0;
      }
    }
    active.clear();
    pending = [];
    streamOpen = false;
    streamId = null;
    nextAt = 0;
    if (speaking) speech?.cancel();
    speaking = false;
    settle();
  };

  return {
    control(msg) {
      if (msg.action === 'start') {
        stop();
        streamId = msg.streamId;
        streamOpen = true;
        context();
        begin();
        return;
      }
      if (msg.streamId !== streamId) return;
      if (msg.action === 'stop') return stop();
      decodePending();
      if (msg.action === 'end') {
        streamOpen = false;
        settle();
      }
    },
    frame(f) {
      if (!streamOpen || f.streamId !== streamId) return;
      const c = context();
      if (c && f.payload.byteLength > 0) {
        if (f.format === TtsFormat.PcmS16le) {
          const samples = pcm16ToFloat32(f.payload);
          if (samples.length > 0) {
            const buffer = c.createBuffer(1, samples.length, f.sampleRate || 24000);
            buffer.getChannelData(0).set(samples);
            play(buffer);
          }
        } else pending.push(f.payload);
      }
      if (f.final) {
        decodePending();
        streamOpen = false;
        settle();
      }
    },
    speak(text) {
      if (!speech) return;
      stop();
      speaking = true;
      begin();
      speech.speak(text, () => {
        speaking = false;
        settle();
      });
    },
    stop,
    finish() {
      if (!streamOpen) return;
      decodePending();
      streamOpen = false;
      settle();
    },
    async suspendNow() {
      disarm();
      if (ctx && ctx.state !== 'suspended') await ctx.suspend();
    },
    get playing() {
      return playing;
    },
    get armedTimers() {
      return timer === null ? 0 : 1;
    },
    get contextState() {
      return ctx?.state ?? 'none';
    },
  };
}
