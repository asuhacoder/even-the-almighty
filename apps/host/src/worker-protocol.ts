import type { InputEvent, Screen } from '@almighty/stdlib';
import type { MicChunk } from './userland-api.ts';

export type WorkerMode = 'live' | 'validate';

export interface WorkerBoot {
  readonly mainPath: string;
  readonly mode: WorkerMode;
  readonly secrets: Readonly<Record<string, string>>;
  readonly kv: Readonly<Record<string, unknown>>;
  readonly sqlPath: string;
  readonly screen: Screen;
  readonly status: Record<string, unknown> | null;
}

export const CALL_METHODS = [
  'display.show',
  'display.blank',
  'display.upgradeText',
  'sdk.call',
  'system.startVoiceChat',
  'system.undo',
  'system.exit',
  'system.toast',
  'tts.speak',
  'tts.stop',
  'mic.start',
  'mic.stop',
  'stt.transcribe',
  'ai.ask',
] as const;

export type CallMethod = (typeof CALL_METHODS)[number];

export const NOTE_NAMES = ['kv.set', 'kv.delete', 'edge.send', 'offline.publish', 'hooks.on', 'hooks.off', 'log'] as const;

export type NoteName = (typeof NOTE_NAMES)[number];

export interface WorkerTimers {
  readonly timers: number;
  readonly scheduled: number;
}

export type FromWorker =
  | { t: 'call'; id: number; method: CallMethod; args: unknown[] }
  | { t: 'note'; name: NoteName; args: unknown[] }
  | { t: 'loaded' }
  | { t: 'ready' }
  | { t: 'busy'; job: number }
  | ({ t: 'done'; job: number; ok: boolean; value?: unknown; error?: string } & WorkerTimers)
  | { t: 'alive' };

export type PushTopic = 'sdk.event' | 'sdk.status' | 'sdk.location' | 'sdk.launch' | 'edge' | 'mic' | 'screen';

export interface PushData {
  'sdk.event': Record<string, unknown>;
  'sdk.status': Record<string, unknown>;
  'sdk.location': Record<string, unknown>;
  'sdk.launch': string;
  edge: { topic: string; data: unknown };
  mic: MicChunk;
  screen: Screen;
}

export type ToWorker =
  | { t: 'reply'; id: number; ok: boolean; value?: unknown; error?: string }
  | { t: 'input'; job: number; event: InputEvent }
  | { t: 'hook'; job: number; topic: string; body: unknown; meta: { method: string; headers: Record<string, string> } }
  | { t: 'push'; topic: PushTopic; data: unknown }
  | { t: 'probe' };

export const MAIN_JOB = 0;
