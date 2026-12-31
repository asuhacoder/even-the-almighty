import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { BLANK_PAGE, composePage, pageHash } from '@almighty/stdlib';
import { PROTOCOL_VERSION, decodeControl, encodeControl, type ControlMessage, type EdgeToHost, type Hello, type HostToEdge } from '@almighty/wire';
import { DEFAULT_CONFIG, ensureHome, saveConfig, type AlmightyConfig } from '../src/config.ts';
import type { ChatController, ChatMessage } from '../src/runtime-types.ts';
import { initUserlandRepo } from '../src/userland-git.ts';
import { userlandTemplate } from '../src/userland-template.ts';

export function tempHome(overrides: Partial<AlmightyConfig> = {}): { home: string; cleanup(): void } {
  const home = mkdtempSync(join(tmpdir(), 'almighty-test-'));
  saveConfig(ensureHome(home), { ...DEFAULT_CONFIG, port: 0, keepaliveSec: 0, probationSec: 0.5, handlerTimeoutMs: 300, ...overrides });
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

export async function seedUserland(home: string, main: string): Promise<void> {
  const dir = join(home, 'userland');
  const { repo } = await initUserlandRepo(dir, userlandTemplate());
  writeFileSync(join(dir, 'main.ts'), main);
  await repo.snapshot('Seed main.ts');
}

export const blankHash = (): string => pageHash(composePage(BLANK_PAGE, { systemMenu: 'auto', safeMode: false }));

export async function until<T>(check: () => T | undefined | null | false, timeoutMs = 5000, what = 'condition'): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface FakeEdge {
  readonly messages: HostToEdge[];
  readonly binary: Uint8Array[];
  readonly closed: boolean;
  readonly closeCode: number | null;
  send(msg: EdgeToHost): void;
  sendBinary(bytes: Uint8Array): void;
  next<T extends HostToEdge['t']>(t: T, timeoutMs?: number): Promise<Extract<HostToEdge, { t: T }>>;
  close(): Promise<void>;
}

export async function connectEdge(url: string, token: string, opts: { pageHash?: string; rpcOk?: boolean; launchSource?: Hello['launchSource'] } = {}): Promise<FakeEdge> {
  const ws = new WebSocket(url.replace(/^http/, 'ws') + '/edge');
  const messages: HostToEdge[] = [];
  const binary: Uint8Array[] = [];
  let seen = 0;
  let closed = false;
  let closeCode: number | null = null;
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      binary.push(new Uint8Array(data as Buffer));
      return;
    }
    const decoded = decodeControl(String(data));
    if (!decoded.ok) return;
    const msg = decoded.msg as HostToEdge;
    messages.push(msg);
    if (msg.t === 'rpc.call') ws.send(encodeControl({ t: 'rpc.result', id: msg.id, ok: opts.rpcOk ?? true, value: msg.calls.map(() => true) }));
  });
  ws.on('close', (code) => {
    closed = true;
    closeCode = code;
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(encodeControl({ t: 'hello', v: PROTOCOL_VERSION, token, edgeVersion: 'test', ...(opts.pageHash ? { pageHash: opts.pageHash } : {}), ...(opts.launchSource ? { launchSource: opts.launchSource } : {}) } as ControlMessage));
  return {
    messages,
    binary,
    get closed() {
      return closed;
    },
    get closeCode() {
      return closeCode;
    },
    send: (msg) => ws.send(encodeControl(msg)),
    sendBinary: (bytes) => ws.send(bytes),
    async next(t, timeoutMs = 5000) {
      const found = await until(
        () => {
          const i = messages.findIndex((m, idx) => idx >= seen && m.t === t);
          if (i < 0) return null;
          seen = i + 1;
          return messages[i];
        },
        timeoutMs,
        `edge message ${t}`,
      );
      return found as never;
    },
    async close() {
      if (closed) return;
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    },
  };
}

export interface FakeChat extends ChatController {
  readonly handled: ChatMessage[];
  readonly started: string[];
  readonly mic: Uint8Array[];
  activate(): void;
}

export function fakeChat(): FakeChat {
  const handled: ChatMessage[] = [];
  const started: string[] = [];
  const mic: Uint8Array[] = [];
  let active = false;
  return {
    handled,
    started,
    mic,
    activate() {
      active = true;
    },
    handle(msg) {
      handled.push(msg);
      if (msg.t === 'chat.start') active = true;
      if (msg.t === 'chat.cancel') active = false;
    },
    micChunk(pcm) {
      mic.push(pcm);
    },
    startFromSystem(source) {
      started.push(source);
      active = true;
    },
    get active() {
      return active;
    },
    async dispose() {},
  };
}

export const textPage = (content: string, extra = ''): string => `import type { Os } from '@almighty/host/userland';
export default function main(os: Os): void {
  ${extra}
  void os.display.show({ textObject: [{ containerID: 1, containerName: 'main', xPosition: 0, yPosition: 0, width: 576, height: 288, content: ${JSON.stringify(content)}, isEventCapture: 1 }] });
}
`;
