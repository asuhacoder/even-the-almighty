import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { AskService } from './runtime-types.ts';
import { openUserlandRepo } from './userland-git.ts';

export interface McpServerSpec {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface AcpUpdate {
  readonly sessionUpdate: string;
  readonly [key: string]: unknown;
}

export interface AcpClientOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly mcpServers?: readonly McpServerSpec[];
  readonly permission: 'allow' | 'deny';
  readonly sessionFile?: string;
  readonly onUpdate?: (update: AcpUpdate) => void;
  readonly idleShutdownSec?: number;
  readonly turnTimeoutSec?: number;
  readonly cancelGraceMs?: number;
  readonly clock?: Clock;
}

export interface PromptOptions {
  readonly signal?: AbortSignal;
  readonly onText?: (chunk: string) => void;
}

export interface PromptResult {
  readonly stopReason: string;
  readonly text: string;
}

export interface AcpClient {
  prompt(text: string, opts?: PromptOptions): Promise<PromptResult>;
  cancel(): void;
  reset(): void;
  close(): Promise<void>;
  readonly running: boolean;
}

export type AcpErrorKind = 'timeout' | 'exited' | 'rpc';

export class AcpError extends Error {
  readonly kind: AcpErrorKind;
  constructor(kind: AcpErrorKind, message: string) {
    super(message);
    this.name = 'AcpError';
    this.kind = kind;
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface Turn {
  readonly sessionId: string;
  text: string;
  cancelled: boolean;
  readonly onText: ((chunk: string) => void) | undefined;
}

interface Agent {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly pending: Map<number, Pending>;
  readonly exited: Promise<void>;
  nextId: number;
  alive: boolean;
  loadSession: boolean;
  sessionId: string | null;
  stderr: string;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const ALLOW_KINDS = ['allow_once', 'allow_always'];
const REJECT_KINDS = ['reject_once', 'reject_always'];

function pickPermission(params: unknown, policy: 'allow' | 'deny', cancelled: boolean): Json {
  const options = isRecord(params) && Array.isArray(params['options']) ? params['options'].filter(isRecord) : [];
  if (!cancelled)
    for (const kind of policy === 'allow' ? ALLOW_KINDS : REJECT_KINDS) {
      const option = options.find((o) => o['kind'] === kind && typeof o['optionId'] === 'string');
      if (option) return { outcome: { outcome: 'selected', optionId: option['optionId'] } };
    }
  return { outcome: { outcome: 'cancelled' } };
}

function readSessionFile(path: string | undefined, command: readonly string[]): string | null {
  if (!path) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(raw) || typeof raw['sessionId'] !== 'string') return null;
    return JSON.stringify(raw['command']) === JSON.stringify(command) ? raw['sessionId'] : null;
  } catch {
    return null;
  }
}

export function createAcpClient(opts: AcpClientOptions): AcpClient {
  const clock = opts.clock ?? systemClock;
  const turnTimeoutMs = (opts.turnTimeoutSec ?? 600) * 1000;
  const cancelGraceMs = opts.cancelGraceMs ?? 5000;
  let agent: Agent | null = null;
  let turn: Turn | null = null;
  let idleTimer: unknown = null;
  let queue: Promise<unknown> = Promise.resolve();
  let forgetSession = false;
  let cancelTurn = () => {};

  const clearIdle = () => {
    if (idleTimer !== null) clock.clearTimeout(idleTimer);
    idleTimer = null;
  };

  const send = (a: Agent, msg: Json) => {
    if (a.alive) a.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  };

  const request = (a: Agent, method: string, params: Json): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (!a.alive) return reject(new AcpError('exited', `agent is not running${a.stderr ? `: ${a.stderr.trim()}` : ''}`));
      const id = a.nextId++;
      a.pending.set(id, { resolve, reject });
      send(a, { id, method, params });
    });

  const kill = (a: Agent, signal: NodeJS.Signals = 'SIGTERM') => {
    if (!a.alive) return;
    a.proc.kill(signal);
    setTimeout(() => a.alive && a.proc.kill('SIGKILL'), 3000).unref();
  };

  const onAgentRequest = (a: Agent, id: unknown, method: string, params: unknown) => {
    if (method === 'session/request_permission') {
      send(a, { id, result: pickPermission(params, opts.permission, turn?.cancelled ?? false) });
      return;
    }
    send(a, { id, error: { code: -32601, message: `method not found: ${method}` } });
  };

  const onNotification = (method: string, params: unknown) => {
    if (method !== 'session/update' || !isRecord(params) || !isRecord(params['update'])) return;
    const update = params['update'];
    if (typeof update['sessionUpdate'] !== 'string') return;
    if (!turn || params['sessionId'] !== turn.sessionId) return;
    opts.onUpdate?.(update as AcpUpdate);
    const content = update['content'];
    if (update['sessionUpdate'] === 'agent_message_chunk' && isRecord(content) && content['type'] === 'text' && typeof content['text'] === 'string') {
      turn.text += content['text'];
      turn.onText?.(content['text']);
    }
  };

  const onLine = (a: Agent, line: string) => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    const method = msg['method'];
    if (typeof method === 'string') {
      if ('id' in msg) onAgentRequest(a, msg['id'], method, msg['params']);
      else onNotification(method, msg['params']);
      return;
    }
    if (typeof msg['id'] !== 'number') return;
    const pending = a.pending.get(msg['id']);
    if (!pending) return;
    a.pending.delete(msg['id']);
    const error = msg['error'];
    if (isRecord(error)) pending.reject(new AcpError('rpc', `agent error ${String(error['code'])}: ${String(error['message'])}`));
    else pending.resolve(msg['result']);
  };

  const start = (): Agent => {
    const [cmd, ...args] = opts.command;
    if (!cmd) throw new AcpError('exited', 'no agent command configured');
    const proc = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let markExited = () => {};
    const a: Agent = {
      proc,
      pending: new Map(),
      exited: new Promise((r) => (markExited = r)),
      nextId: 1,
      alive: true,
      loadSession: false,
      sessionId: null,
      stderr: '',
    };
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onLine(a, line);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => (a.stderr = (a.stderr + chunk).slice(-2000)));
    proc.stdin.on('error', () => {});
    const die = (reason: string) => {
      if (!a.alive) return;
      a.alive = false;
      if (agent === a) {
        agent = null;
        clearIdle();
      }
      const err = new AcpError('exited', `agent ${reason}${a.stderr ? `: ${a.stderr.trim().slice(-500)}` : ''}`);
      for (const p of a.pending.values()) p.reject(err);
      a.pending.clear();
      markExited();
    };
    proc.on('error', (err) => die(`failed to start (${err.message})`));
    proc.on('exit', (code, signal) => die(`exited (${signal ?? code})`));
    return a;
  };

  const ready = async (): Promise<{ a: Agent; sessionId: string }> => {
    if (!agent) {
      const a = start();
      agent = a;
      try {
        const init = await request(a, 'initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        });
        a.loadSession = isRecord(init) && isRecord(init['agentCapabilities']) && init['agentCapabilities']['loadSession'] === true;
      } catch (err) {
        kill(a);
        throw err;
      }
    }
    const a = agent;
    if (forgetSession) {
      a.sessionId = null;
      forgetSession = false;
    }
    if (a.sessionId) return { a, sessionId: a.sessionId };
    const mcpServers = opts.mcpServers ?? [];
    const stored = readSessionFile(opts.sessionFile, opts.command);
    if (stored && a.loadSession) {
      try {
        await request(a, 'session/load', { sessionId: stored, cwd: opts.cwd, mcpServers });
        a.sessionId = stored;
        return { a, sessionId: stored };
      } catch (err) {
        if (!a.alive) throw err;
      }
    }
    const created = await request(a, 'session/new', { cwd: opts.cwd, mcpServers });
    if (!isRecord(created) || typeof created['sessionId'] !== 'string') throw new AcpError('rpc', 'session/new returned no sessionId');
    a.sessionId = created['sessionId'];
    if (opts.sessionFile) {
      mkdirSync(dirname(opts.sessionFile), { recursive: true });
      writeFileSync(opts.sessionFile, JSON.stringify({ sessionId: a.sessionId, command: opts.command }) + '\n', { mode: 0o600 });
    }
    return { a, sessionId: a.sessionId };
  };

  const armIdle = () => {
    clearIdle();
    const sec = opts.idleShutdownSec ?? 0;
    const a = agent;
    if (sec <= 0 || !a) return;
    idleTimer = clock.setTimeout(() => {
      idleTimer = null;
      if (agent === a && !turn) kill(a);
    }, sec * 1000);
  };

  const runTurn = async (text: string, popts: PromptOptions): Promise<PromptResult> => {
    clearIdle();
    if (popts.signal?.aborted) return { stopReason: 'cancelled', text: '' };
    const { a, sessionId } = await ready();
    if (popts.signal?.aborted) {
      armIdle();
      return { stopReason: 'cancelled', text: '' };
    }
    const t: Turn = { sessionId, text: '', cancelled: false, onText: popts.onText };
    turn = t;
    let timer: unknown = null;
    let graceTimer: unknown = null;
    const abort = () => cancelTurn();
    try {
      const outcome = new Promise<never>((_, reject) => {
        timer = clock.setTimeout(() => {
          send(a, { method: 'session/cancel', params: { sessionId } });
          kill(a, 'SIGKILL');
          reject(new AcpError('timeout', `agent turn timed out after ${turnTimeoutMs / 1000}s`));
        }, turnTimeoutMs);
      });
      cancelTurn = () => {
        if (t.cancelled) return;
        t.cancelled = true;
        send(a, { method: 'session/cancel', params: { sessionId } });
        graceTimer = clock.setTimeout(() => kill(a, 'SIGKILL'), cancelGraceMs);
      };
      popts.signal?.addEventListener('abort', abort, { once: true });
      const result = await Promise.race([request(a, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] }), outcome]);
      const stopReason = isRecord(result) && typeof result['stopReason'] === 'string' ? result['stopReason'] : 'end_turn';
      return { stopReason, text: t.text };
    } catch (err) {
      if (t.cancelled && err instanceof AcpError && err.kind === 'exited') return { stopReason: 'cancelled', text: t.text };
      throw err;
    } finally {
      popts.signal?.removeEventListener('abort', abort);
      if (timer !== null) clock.clearTimeout(timer);
      if (graceTimer !== null) clock.clearTimeout(graceTimer);
      cancelTurn = () => {};
      turn = null;
      armIdle();
    }
  };

  return {
    prompt(text, popts = {}) {
      const run = queue.then(() => runTurn(text, popts));
      queue = run.catch(() => {});
      return run;
    },
    cancel() {
      cancelTurn();
    },
    reset() {
      forgetSession = true;
      if (opts.sessionFile) rmSync(opts.sessionFile, { force: true });
    },
    async close() {
      clearIdle();
      cancelTurn();
      const a = agent;
      agent = null;
      if (!a) return;
      kill(a);
      await a.exited;
    },
    get running() {
      return agent !== null && agent.alive;
    },
  };
}

export interface AskServiceOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly userlandDir: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly idleShutdownSec?: number;
  readonly turnTimeoutSec?: number;
  readonly clock?: Clock;
}

function statusEntries(porcelain: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of porcelain.split('\0')) if (line.length > 3) out.set(line.slice(3), line.slice(0, 2));
  return out;
}

export function createAskService(opts: AskServiceOptions): AskService {
  const client = createAcpClient({
    command: opts.command,
    cwd: opts.cwd,
    permission: 'deny',
    mcpServers: [],
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.idleShutdownSec !== undefined ? { idleShutdownSec: opts.idleShutdownSec } : {}),
    ...(opts.turnTimeoutSec !== undefined ? { turnTimeoutSec: opts.turnTimeoutSec } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  const repo = openUserlandRepo(opts.userlandDir);
  const status = async () => {
    const { stdout } = await promisify(execFile)('git', ['-C', opts.userlandDir, 'status', '--porcelain', '-z', '--untracked-files=all']);
    return statusEntries(stdout);
  };
  const revertNew = async (before: Map<string, string>) => {
    const after = await status();
    for (const [path, code] of after) {
      if (before.get(path) === code) continue;
      if (code === '??') rmSync(join(opts.userlandDir, path), { force: true, recursive: true });
      else await repo.git('checkout', 'HEAD', '--', path).catch(() => rmSync(join(opts.userlandDir, path), { force: true, recursive: true }));
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  return {
    ask(prompt) {
      const run = queue.then(async () => {
        client.reset();
        const before = await status();
        try {
          return (await client.prompt(prompt)).text;
        } finally {
          await revertNew(before);
        }
      });
      queue = run.catch(() => {});
      return run;
    },
    dispose: () => client.close(),
  };
}
