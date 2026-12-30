import type { InputEvent, PageSpec, Screen } from '@almighty/stdlib';

export type { InputEvent, PageSpec, Screen };

export type Unsubscribe = () => void;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DisplayApi {
  show(screen: Screen | PageSpec): Promise<void>;
  blank(): Promise<void>;
  upgradeText(containerID: number, text: string, opts?: { contentOffset?: number; contentLength?: number; textColor?: number }): Promise<void>;
  current(): Screen;
}

export interface SdkApi {
  call(method: string, ...args: unknown[]): Promise<unknown>;
  onEvent(cb: (event: Record<string, unknown>) => void): Unsubscribe;
  onStatus(cb: (status: Record<string, unknown>) => void): Unsubscribe;
  onLocation(cb: (location: Record<string, unknown>) => void): Unsubscribe;
  onLaunch(cb: (source: string) => void): Unsubscribe;
  status(): Record<string, unknown> | null;
}

export interface InputApi {
  on(cb: (ev: InputEvent) => void): Unsubscribe;
}

export interface SystemApi {
  startVoiceChat(): Promise<void>;
  undo(ref?: string): Promise<void>;
  exit(mode?: 0 | 1): Promise<void>;
  toast(text: string, ms?: number): Promise<void>;
  readonly safeMode: boolean;
}

export interface TtsApi {
  speak(text: string, opts?: { voice?: string; speed?: number; language?: string; options?: Record<string, unknown> }): Promise<void>;
  stop(): Promise<void>;
}

export interface MicChunk {
  readonly pcm: Uint8Array;
  readonly source: 'glasses' | 'phone';
  readonly direction: number | null;
  readonly speakerRole: 'self' | 'other' | 'unknown';
}

export interface MicApi {
  start(source?: 'glasses' | 'phone'): Promise<void>;
  stop(): Promise<void>;
  on(cb: (chunk: MicChunk) => void): Unsubscribe;
}

export interface SttApi {
  transcribe(pcm16kMono: Uint8Array, opts?: { language?: string; prompt?: string }): Promise<string>;
}

export interface AiApi {
  ask(prompt: string): Promise<string>;
}

export interface KvApi {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  keys(): string[];
}

export interface SqlApi {
  exec(sql: string): void;
  all(sql: string, ...params: unknown[]): Record<string, unknown>[];
  get(sql: string, ...params: unknown[]): Record<string, unknown> | undefined;
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
}

export interface ScheduleApi {
  at(time: number, fn: () => void): Unsubscribe;
  after(ms: number, fn: () => void): Unsubscribe;
  every(ms: number, fn: () => void): Unsubscribe;
}

export interface HooksApi {
  on(topic: string, handler: (body: unknown, meta: { method: string; headers: Record<string, string> }) => unknown): Unsubscribe;
}

export interface EdgeApi {
  send(topic: string, data: unknown): void;
  on(topic: string, cb: (data: unknown) => void): Unsubscribe;
}

export interface OfflineApi {
  publish(snapshot: { screen?: Screen; alarms?: { id: string; at: number; text: string }[] }): void;
}

export interface Os {
  readonly display: DisplayApi;
  readonly sdk: SdkApi;
  readonly input: InputApi;
  readonly system: SystemApi;
  readonly tts: TtsApi;
  readonly mic: MicApi;
  readonly stt: SttApi;
  readonly ai: AiApi;
  readonly kv: KvApi;
  readonly sql: SqlApi;
  readonly schedule: ScheduleApi;
  readonly hooks: HooksApi;
  readonly edge: EdgeApi;
  readonly offline: OfflineApi;
  readonly secrets: Readonly<Record<string, string>>;
  readonly clock: Clock;
  readonly log: (...args: unknown[]) => void;
  readonly fetch: typeof fetch;
}

export type UserlandMain = (os: Os) => void | Promise<void>;
