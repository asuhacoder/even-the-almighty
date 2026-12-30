import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SdkCall } from '@almighty/sdk-spec';
import { createAdpcmDecoder } from '@almighty/stdlib';
import { MicCodec, StreamKind, TtsFormat, encodeBinary, joinMicFrame, type HostToEdge, type MicFrame } from '@almighty/wire';
import { loadPlugins, pluginContext, sttAudio, synthesizeChunks, type AudioChunk, type LoadedPlugins, type TtsRequest } from './plugins.ts';
import type { MicChunk } from './userland-api.ts';

export interface MediaLink {
  send(msg: HostToEdge): boolean;
  sendBinary(bytes: Uint8Array): boolean;
  rpc(calls: readonly SdkCall[]): Promise<unknown>;
}

export interface MediaOptions {
  readonly userlandDir: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly link: MediaLink;
  readonly log: (text: string) => void;
}

export interface MediaServices {
  speak(text: string, opts?: Omit<TtsRequest, 'text'>): Promise<void>;
  stopSpeech(notifyEdge: boolean): void;
  micStart(source: 'glasses' | 'phone'): Promise<void>;
  micStop(): Promise<void>;
  readonly micOwned: boolean;
  micChunk(frame: MicFrame): MicChunk;
  transcribe(pcm16kMono: Uint8Array, opts?: { language?: string; prompt?: string }): Promise<string>;
  reloadPlugins(force?: boolean): Promise<boolean>;
  readonly plugins: LoadedPlugins;
  streams(): string[];
}

const FORMAT_CODE = {
  pcm_s16le: TtsFormat.PcmS16le,
  mp3: TtsFormat.Mp3,
  wav: TtsFormat.Wav,
  opus: TtsFormat.Opus,
  aac: TtsFormat.Aac,
} as const;

function pluginFingerprint(dir: string): string {
  const pluginDir = join(dir, 'plugins');
  if (!existsSync(pluginDir)) return '';
  return readdirSync(pluginDir)
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => {
      const s = statSync(join(pluginDir, f));
      return `${f}:${s.mtimeMs}:${s.size}`;
    })
    .join('|');
}

export async function createMediaServices(opts: MediaOptions): Promise<MediaServices> {
  const { link, log } = opts;
  let plugins: LoadedPlugins = { tts: null, stt: null, errors: [] };
  let fingerprint: string | null = null;
  let streamSeq = 0;
  let speech: { id: number; abort: AbortController } | null = null;
  let micOwned = false;
  const decoder = createAdpcmDecoder();

  const reloadPlugins = async (force = false): Promise<boolean> => {
    const next = pluginFingerprint(opts.userlandDir);
    if (!force && next === fingerprint) return false;
    fingerprint = next;
    plugins = await loadPlugins(opts.userlandDir);
    for (const e of plugins.errors) log(e);
    return true;
  };
  await reloadPlugins(true);

  const stopSpeech = (notifyEdge: boolean): void => {
    const current = speech;
    if (!current) return;
    speech = null;
    current.abort.abort();
    if (notifyEdge) link.send({ t: 'tts.control', action: 'stop', streamId: current.id });
  };

  const sendChunks = async (id: number, chunks: AsyncIterable<AudioChunk>, signal: AbortSignal): Promise<void> => {
    let started = false;
    let seq = 0;
    let held: { format: number; sampleRate: number; data: Uint8Array } | null = null;
    const emit = (final: boolean): void => {
      if (!held) return;
      link.sendBinary(encodeBinary({ kind: StreamKind.Tts, streamId: id, seq: seq++, format: held.format as TtsFormat, sampleRate: held.sampleRate, final, payload: held.data }));
      held = null;
    };
    for await (const chunk of chunks) {
      if (signal.aborted) return;
      if (chunk.format === 'web-speech') {
        link.send({ t: 'edge.custom', topic: 'tts.speak', data: { text: chunk.text, lang: chunk.lang, rate: chunk.rate } });
        continue;
      }
      const format = FORMAT_CODE[chunk.format];
      const sampleRate = chunk.format === 'pcm_s16le' ? chunk.sampleRate : 0;
      if (!started) {
        started = true;
        link.send({ t: 'tts.control', action: 'start', streamId: id, format, sampleRate });
      }
      emit(false);
      held = { format, sampleRate, data: chunk.data };
    }
    if (signal.aborted) return;
    emit(true);
    if (started) link.send({ t: 'tts.control', action: 'end', streamId: id });
  };

  return {
    async speak(text, req = {}) {
      stopSpeech(true);
      const id = ++streamSeq;
      const abort = new AbortController();
      speech = { id, abort };
      try {
        const chunks = plugins.tts
          ? synthesizeChunks(plugins.tts, { ...req, text }, pluginContext(opts.secrets, abort.signal))
          : (async function* (): AsyncIterable<AudioChunk> {
              yield { format: 'web-speech', text, ...(req.language ? { lang: req.language } : {}), ...(req.speed ? { rate: req.speed } : {}) };
            })();
        await sendChunks(id, chunks, abort.signal);
      } finally {
        if (speech?.id === id) speech = null;
      }
    },
    stopSpeech,
    async micStart(source) {
      decoder.reset();
      micOwned = true;
      await link.rpc([{ method: 'audioControl', args: [true, source] }]);
    },
    async micStop() {
      micOwned = false;
      await link.rpc([{ method: 'audioControl', args: [false] }]);
    },
    get micOwned() {
      return micOwned;
    },
    micChunk(frame) {
      const joined = joinMicFrame(frame);
      const pcm = frame.codec === MicCodec.Adpcm4 ? decoder.decode(frame.payload) : frame.payload;
      return {
        pcm,
        source: joined.source === 'phone' ? 'phone' : 'glasses',
        direction: joined.direction,
        speakerRole: joined.speakerRole === 'self' || joined.speakerRole === 'other' ? joined.speakerRole : 'unknown',
      };
    },
    async transcribe(pcm, o = {}) {
      if (!plugins.stt) throw new Error('no STT plugin: copy plugins/stt.ts.example to plugins/stt.ts');
      return plugins.stt.transcribe(sttAudio(pcm), o, pluginContext(opts.secrets, AbortSignal.timeout(120_000)));
    },
    reloadPlugins,
    get plugins() {
      return plugins;
    },
    streams: () => [...(speech ? [`tts:${speech.id}`] : []), ...(micOwned ? ['mic:userland'] : [])],
  };
}
