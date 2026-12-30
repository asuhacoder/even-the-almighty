import type { InputEvent, Screen } from '@almighty/stdlib';
import type { ChatPhase, EdgeToHost } from '@almighty/wire';
import type { HistoryEntry } from './userland-git.ts';

export interface ValidationResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly screens: readonly Screen[];
  readonly warnings: readonly string[];
}

export interface RuntimeInfo {
  readonly deviceStatus: Record<string, unknown> | null;
  readonly events: readonly Record<string, unknown>[];
  readonly timers: { readonly host: number; readonly worker: number; readonly scheduled: number };
  readonly streams: readonly string[];
  readonly logs: readonly string[];
  readonly errors: readonly string[];
  readonly safeMode: boolean;
  readonly probation: boolean;
  readonly lastGood: string | null;
  readonly head: string | null;
  readonly edgeConnected: boolean;
}

export type SimulatedInput =
  | { readonly kind: 'tap' | 'double_tap' | 'swipe_up' | 'swipe_down' | 'long_press' | 'long_press_release'; readonly source?: 'right' | 'left' | 'ring'; readonly index?: number }
  | { readonly kind: 'menu'; readonly itemId: number }
  | { readonly kind: 'status'; readonly status: Record<string, unknown> }
  | { readonly kind: 'raw'; readonly event: Record<string, unknown> };

export interface ChatStateUpdate {
  readonly phase: ChatPhase;
  readonly text?: string;
  readonly transcript?: string;
  readonly background?: boolean;
  readonly jobId?: string;
}

export interface HostRuntime {
  validate(): Promise<ValidationResult>;
  deploy(message: string): Promise<{ readonly sha: string }>;
  discard(): Promise<void>;
  undo(ref?: string): Promise<{ readonly sha: string }>;
  history(limit?: number): Promise<HistoryEntry[]>;
  isDirty(): Promise<boolean>;
  currentScreen(): Screen;
  runtimeInfo(): RuntimeInfo;
  simulateInput(input: SimulatedInput): Promise<Screen>;
  toast(text: string, ms?: number): void;
  sendChatState(update: ChatStateUpdate): void;
  transcribe(pcm16kMono: Uint8Array): Promise<string>;
  speak(text: string): Promise<void>;
  mcpEndpoint(): { readonly url: string; readonly token: string } | null;
  readonly userlandDir: string;
}

export type ChatMessage = Extract<EdgeToHost, { t: 'chat.start' | 'chat.stop' | 'chat.cancel' | 'chat.confirm' | 'chat.text' | 'chat.background' | 'agent.reset' }>;

export interface ChatController {
  handle(msg: ChatMessage): void;
  micChunk(pcm16: Uint8Array): void;
  startFromSystem(source: 'glasses' | 'phone'): void;
  readonly active: boolean;
  dispose(): Promise<void>;
}

export interface AskService {
  ask(prompt: string): Promise<string>;
  dispose(): Promise<void>;
}

export type HttpHandler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void;

export interface RuntimeExtensions {
  readonly chat?: (runtime: HostRuntime) => ChatController;
  readonly ask?: (runtime: HostRuntime) => AskService;
  readonly mcp?: (runtime: HostRuntime, token: string) => HttpHandler;
}

export type { InputEvent };
