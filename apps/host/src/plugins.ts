import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { encodeWav } from '@almighty/stdlib';

const runFile = promisify(execFile);

export type ExecFn = (file: string, args?: readonly string[], opts?: { input?: string; timeoutMs?: number; cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

export interface PluginContext {
  readonly fetch: typeof fetch;
  readonly exec: ExecFn;
  readonly secrets: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface TtsRequest {
  text: string;
  voice?: string;
  speed?: number;
  language?: string;
  options?: Record<string, unknown>;
}

export type AudioChunk =
  | { format: 'pcm_s16le'; sampleRate: number; data: Uint8Array }
  | { format: 'mp3' | 'wav' | 'opus' | 'aac'; data: Uint8Array }
  | { format: 'web-speech'; text: string; lang?: string; rate?: number };

export interface TtsPlugin {
  id: string;
  synthesize(req: TtsRequest, ctx: PluginContext): AsyncIterable<AudioChunk> | Promise<AudioChunk> | AudioChunk;
}

export interface SttAudio {
  readonly pcm16kMono: Uint8Array;
  wav(): Uint8Array;
}

export interface SttPlugin {
  id: string;
  transcribe(audio: SttAudio, opts: { language?: string; prompt?: string }, ctx: PluginContext): Promise<string>;
}

export interface LoadedPlugins {
  readonly tts: TtsPlugin | null;
  readonly stt: SttPlugin | null;
  readonly errors: readonly string[];
}

export const exec: ExecFn = async (file, args = [], opts = {}) => {
  const child = runFile(file, [...args], { timeout: opts.timeoutMs ?? 30_000, cwd: opts.cwd, maxBuffer: 16 * 1024 * 1024 });
  if (opts.input !== undefined) child.child.stdin?.end(opts.input);
  const { stdout, stderr } = await child;
  return { stdout: String(stdout), stderr: String(stderr) };
};

export function pluginContext(secrets: Readonly<Record<string, string>>, signal: AbortSignal): PluginContext {
  return { fetch: globalThis.fetch.bind(globalThis), exec, secrets, signal };
}

export function sttAudio(pcm16kMono: Uint8Array): SttAudio {
  return { pcm16kMono, wav: () => encodeWav(pcm16kMono, 16000, 1) };
}

async function loadOne(path: string): Promise<unknown> {
  const version = statSync(path).mtimeMs;
  const mod = (await import(`${pathToFileURL(path).href}?v=${version}`)) as { default?: unknown };
  return mod.default;
}

function isTts(v: unknown): v is TtsPlugin {
  return typeof v === 'object' && v !== null && typeof (v as TtsPlugin).id === 'string' && typeof (v as TtsPlugin).synthesize === 'function';
}

function isStt(v: unknown): v is SttPlugin {
  return typeof v === 'object' && v !== null && typeof (v as SttPlugin).id === 'string' && typeof (v as SttPlugin).transcribe === 'function';
}

export async function loadPlugins(userlandDir: string): Promise<LoadedPlugins> {
  const errors: string[] = [];
  const load = async <T>(file: string, check: (v: unknown) => v is T): Promise<T | null> => {
    const path = join(userlandDir, 'plugins', file);
    if (!existsSync(path)) return null;
    try {
      const value = await loadOne(path);
      if (check(value)) return value;
      errors.push(`plugins/${file} must export default an object with id and the plugin method`);
    } catch (err) {
      errors.push(`plugins/${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  };
  return { tts: await load('tts.ts', isTts), stt: await load('stt.ts', isStt), errors };
}

export async function* synthesizeChunks(plugin: TtsPlugin, req: TtsRequest, ctx: PluginContext): AsyncIterable<AudioChunk> {
  const out = plugin.synthesize(req, ctx);
  if (out && typeof (out as AsyncIterable<AudioChunk>)[Symbol.asyncIterator] === 'function') {
    for await (const chunk of out as AsyncIterable<AudioChunk>) {
      if (ctx.signal.aborted) return;
      yield chunk;
    }
    return;
  }
  const single = await (out as Promise<AudioChunk> | AudioChunk);
  if (!ctx.signal.aborted) yield single;
}
