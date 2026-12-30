import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeEvenHubEvent } from '@almighty/sdk-spec';
import { classifyEvent, fnv1a, isSystemMenuId, SYSTEM_MENU_IDS, systemClock, type Clock, type InputEvent, type Screen } from '@almighty/stdlib';
import { StreamKind, type EdgeToHost, type Hello } from '@almighty/wire';
import { loadHome, resolveHome } from './config.ts';
import { syncAgentDocs } from './agent-docs.ts';
import { createDisplayService } from './display-service.ts';
import { createEdgeSessions, type EdgeLink } from './edge-session.ts';
import { simulatedEvent } from './input-events.ts';
import { startRelayHost, type RelayHost } from './relay-host.ts';
import type { AskService, ChatController, ChatMessage, HostRuntime, RuntimeExtensions, RuntimeInfo, SimulatedInput } from './runtime-types.ts';
import { startServer } from './server.ts';
import { createMediaServices } from './services.ts';
import { createKvStore } from './store.ts';
import { createSupervisor } from './supervisor.ts';
import { initUserlandRepo } from './userland-git.ts';
import { STARTER_MAIN, userlandTemplate } from './userland-template.ts';
import { readSystemMenu, validateUserland } from './validator.ts';
import type { WorkerServices } from './userland-worker.ts';

export const HOST_VERSION = '0.1.0';

const here = dirname(fileURLToPath(import.meta.url));
const EDGE_DIST = resolve(here, '../../edge/dist');
const repoRoot = resolve(here, '../../..');

const MODULE_LINKS: Readonly<Record<string, string>> = {
  stdlib: join(repoRoot, 'packages/stdlib'),
  'sdk-spec': join(repoRoot, 'packages/sdk-spec'),
  wire: join(repoRoot, 'packages/wire'),
  host: join(repoRoot, 'apps/host'),
};

export function linkUserlandModules(userlandDir: string): void {
  const scope = join(userlandDir, 'node_modules', '@almighty');
  mkdirSync(scope, { recursive: true });
  for (const [name, target] of Object.entries(MODULE_LINKS)) {
    const link = join(scope, name);
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(link);
    } catch {
      stat = null;
    }
    if (stat?.isSymbolicLink() && readlinkSync(link) === target) continue;
    if (stat) rmSync(link, { recursive: true, force: true });
    symlinkSync(target, link, 'dir');
  }
}

export interface StartHostOptions {
  readonly home?: string;
  readonly extensions?: RuntimeExtensions;
  readonly clock?: Clock;
  readonly loadTimeoutMs?: number;
}

export interface StartedHost {
  readonly runtime: HostRuntime;
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly hooksToken: string;
  readonly mcpToken: string;
  pairingCode(): string | null;
  rotatePairing(): Promise<string>;
  keepaliveTimers(): number;
  settled(): Promise<void>;
  close(): Promise<void>;
}

const LOG_LIMIT = 200;
const EVENT_LIMIT = 50;
const ERROR_LIMIT = 50;

function ring<T>(limit: number): { push(v: T): void; list(): T[] } {
  const items: T[] = [];
  return {
    push(v) {
      items.push(v);
      if (items.length > limit) items.splice(0, items.length - limit);
    },
    list: () => [...items],
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function asScreen(value: unknown): Screen {
  if (!isRecord(value) || !isRecord(value['page'])) throw new Error('display.show needs a Screen or a PageSpec');
  const images = value['images'];
  if (images !== undefined && !(images instanceof Map)) throw new Error('Screen.images must be a Map');
  return value as unknown as Screen;
}

const CHAT_TYPES = new Set<string>(['chat.start', 'chat.stop', 'chat.cancel', 'chat.confirm', 'chat.text', 'chat.background', 'agent.reset']);

export async function startHost(opts: StartHostOptions = {}): Promise<StartedHost> {
  const home = loadHome(opts.home ?? resolveHome());
  const { paths, config, token, hooksToken, secrets } = home;
  const clock = opts.clock ?? systemClock;
  const dir = paths.userland;
  const { repo } = await initUserlandRepo(dir, userlandTemplate());
  linkUserlandModules(dir);
  if (syncAgentDocs(dir).length > 0) await repo.snapshot('Update agent docs');

  const logs = ring<string>(LOG_LIMIT);
  const errors = ring<string>(ERROR_LIMIT);
  const events = ring<Record<string, unknown>>(EVENT_LIMIT);
  const log = (text: string): void => logs.push(`${new Date(clock.now()).toISOString()} ${text}`);
  const error = (text: string): void => {
    errors.push(`${new Date(clock.now()).toISOString()} ${text}`);
    log(text);
  };
  const kv = createKvStore(paths.kv);
  let deviceStatus: Record<string, unknown> | null = null;
  let chat: ChatController | null = null;
  let ask: AskService | null = null;
  let lastBundleHash: string | null = null;

  let inSafeMode = (): boolean => false;
  const menuOptions = () => ({ systemMenu: readSystemMenu(dir), safeMode: inSafeMode() });
  const customized = (): boolean => {
    try {
      return readFileSync(join(dir, 'main.ts'), 'utf8') !== STARTER_MAIN;
    } catch {
      return true;
    }
  };

  const sendStatus = (): void => {
    const lg = supervisor.lastGood;
    sessions.send({ t: 'system.status', safeMode: supervisor.safeMode, customized: customized(), probation: supervisor.probation, ...(lg ? { lastGood: lg } : {}) });
  };

  const edgeBundle = (): { hash: string; code: string } | null => {
    const path = join(dir, 'edge.ts');
    if (!existsSync(path)) return null;
    try {
      const code = stripTypeScriptTypes(readFileSync(path, 'utf8'));
      return { hash: fnv1a(code), code };
    } catch (err) {
      error(`edge.ts: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const pushBundle = (edgeHash: string | undefined): void => {
    const bundle = edgeBundle();
    if (!bundle || bundle.hash === edgeHash) {
      lastBundleHash = bundle?.hash ?? null;
      return;
    }
    if (sessions.send({ t: 'edge.bundle', ...bundle })) lastBundleHash = bundle.hash;
  };

  const sendHistory = async (): Promise<void> => {
    const entries = await repo.log(30);
    sessions.send({ t: 'history.state', entries: entries.map((e) => ({ sha: e.sha, subject: e.subject, at: new Date(e.at).toISOString(), current: e.current })) });
  };

  const sessions = createEdgeSessions({
    token,
    clock,
    log,
    welcome: () => ({ keepaliveSec: config.keepaliveSec, systemMenu: readSystemMenu(dir), safeMode: supervisor.safeMode, customized: customized(), hostVersion: HOST_VERSION }),
    onConnect: (hello: Hello) => {
      if (hello.deviceStatus) deviceStatus = hello.deviceStatus;
      log(`edge connected (${sessions.kind})`);
      void (async () => {
        if (hello.launchSource) {
          log(`fresh launch from ${hello.launchSource}: Userland restarts at blank idle`);
          await display.blank();
          await supervisor.relaunch();
        }
        await display.connect(hello.pageHash);
      })();
      pushBundle(hello.bundleHash);
    },
    onDisconnect: () => log('edge disconnected'),
    onMessage: (msg) => handleEdge(msg),
    onBinary: (frame) => {
      if (frame.kind !== StreamKind.Mic) return;
      const chunk = media.micChunk(frame);
      if (chat?.active) chat.micChunk(chunk.pcm);
      else if (media.micOwned) supervisor.push('mic', chunk);
    },
  });

  const display = createDisplayService({
    menu: menuOptions,
    rpc: (calls) => sessions.rpc(calls),
    connected: () => sessions.connected,
    sendOffline: (msg) => sessions.send(msg),
    log,
  });

  const media = await createMediaServices({ userlandDir: dir, secrets, link: sessions, log });

  const requireChat = (): ChatController => {
    if (!chat) throw new Error('no chat controller is configured');
    return chat;
  };

  const askService = (): AskService => {
    if (ask) return ask;
    if (!opts.extensions?.ask) throw new Error('os.ai.ask is not available: no agent is configured');
    ask = opts.extensions.ask(runtime);
    return ask;
  };

  const services: WorkerServices = {
    async call(method, args) {
      switch (method) {
        case 'display.show':
          return display.show(asScreen(args[0]));
        case 'display.blank':
          return display.blank();
        case 'display.upgradeText': {
          const [id, text, o] = args;
          if (typeof id !== 'number' || typeof text !== 'string') throw new Error('upgradeText(containerID: number, text: string)');
          return display.upgradeText(id, text, isRecord(o) ? (o as { contentOffset?: number; contentLength?: number; textColor?: number }) : {});
        }
        case 'sdk.call': {
          const [name, callArgs] = args;
          if (typeof name !== 'string') throw new Error('sdk.call needs a method name');
          const value = await sessions.rpc([{ method: name, args: Array.isArray(callArgs) ? callArgs : [] }]);
          return Array.isArray(value) ? value[0] : value;
        }
        case 'system.startVoiceChat':
          requireChat().startFromSystem('glasses');
          return;
        case 'system.undo':
          void runtime.undo(typeof args[0] === 'string' ? args[0] : 'previous').catch((err: unknown) => error(`undo failed: ${String(err)}`));
          return;
        case 'system.exit': {
          const mode = args[0] === 0 ? 0 : 1;
          log(`userland asked to exit (mode ${mode})`);
          await sessions.rpc([{ method: 'shutDownPageContainer', args: [mode] }]);
          return;
        }
        case 'system.toast':
          runtime.toast(String(args[0] ?? ''), typeof args[1] === 'number' ? args[1] : 2000);
          return;
        case 'tts.speak':
          return media.speak(String(args[0] ?? ''), isRecord(args[1]) ? args[1] : {});
        case 'tts.stop':
          media.stopSpeech(true);
          return;
        case 'mic.start':
          return media.micStart(args[0] === 'phone' ? 'phone' : 'glasses');
        case 'mic.stop':
          return media.micStop();
        case 'stt.transcribe': {
          const [pcm, o] = args;
          if (!(pcm instanceof Uint8Array)) throw new Error('stt.transcribe needs PCM16 bytes');
          return media.transcribe(pcm, isRecord(o) ? (o as { language?: string; prompt?: string }) : {});
        }
        case 'ai.ask':
          return askService().ask(String(args[0] ?? ''));
      }
    },
    note(name, args) {
      switch (name) {
        case 'kv.set':
          if (typeof args[0] === 'string') kv.set('userland', args[0], args[1]);
          return;
        case 'kv.delete':
          if (typeof args[0] === 'string') kv.delete('userland', args[0]);
          return;
        case 'edge.send':
          if (typeof args[0] === 'string') sessions.send({ t: 'edge.custom', topic: args[0], data: args[1] ?? null });
          return;
        case 'offline.publish':
          if (isRecord(args[0])) display.publishOffline(args[0] as Parameters<typeof display.publishOffline>[0]);
          return;
        case 'log':
          log(`userland: ${String(args[0])}`);
          return;
        default:
          return;
      }
    },
  };

  const supervisor = createSupervisor({
    repo,
    kv,
    sqlPath: paths.sqlite,
    secrets,
    probationSec: config.probationSec,
    handlerTimeoutMs: config.handlerTimeoutMs,
    workerMemoryMb: config.workerMemoryMb,
    clock,
    services,
    screen: () => display.userScreen(),
    render: (screen) => void display.show(screen),
    status: () => deviceStatus,
    talk: () => chat?.startFromSystem('glasses'),
    log,
    error,
    onChange: () => {
      void display.refresh();
      sendStatus();
    },
  });

  inSafeMode = () => supervisor.safeMode;

  const systemMenuAction = async (id: number): Promise<void> => {
    if (id === SYSTEM_MENU_IDS.talk) return void chat?.startFromSystem('glasses');
    if (id === SYSTEM_MENU_IDS.undo) return void (await runtime.undo('previous'));
    log('system menu: exit app');
  };

  const dispatchInput = async (ev: InputEvent): Promise<void> => {
    if (ev.kind === 'menu' && isSystemMenuId(ev.menuItemId)) return systemMenuAction(ev.menuItemId!);
    if (ev.kind === 'audio') return;
    await supervisor.input(ev);
  };

  const sdkEvent = async (raw: Record<string, unknown>): Promise<void> => {
    const event = normalizeEvenHubEvent(raw) as Record<string, unknown>;
    events.push(event);
    const ev = classifyEvent(event);
    if (ev.kind !== 'audio') supervisor.push('sdk.event', event);
    await dispatchInput(ev);
  };

  const setStatus = (status: Record<string, unknown>): void => {
    deviceStatus = status;
    supervisor.push('sdk.status', status);
  };

  const handleEdge = (msg: Exclude<EdgeToHost, Hello>): void => {
    if (CHAT_TYPES.has(msg.t)) {
      if (chat) chat.handle(msg as ChatMessage);
      else runtime.sendChatState({ phase: 'error', text: 'No agent is configured on the Host.' });
      return;
    }
    switch (msg.t) {
      case 'sdk.event':
        void sdkEvent(msg.event as Record<string, unknown>);
        return;
      case 'sdk.status':
        setStatus(msg.status);
        return;
      case 'sdk.location':
        supervisor.push('sdk.location', msg.location);
        return;
      case 'sdk.launch':
        supervisor.push('sdk.launch', msg.source);
        return;
      case 'history.list':
        void sendHistory();
        return;
      case 'history.restore':
        void runtime.undo(msg.ref).catch((err: unknown) => {
          error(`restore ${msg.ref} failed: ${err instanceof Error ? err.message : String(err)}`);
          return sendHistory();
        });
        return;
      case 'input.menu': {
        const itemId = Number(msg.itemId);
        if (Number.isFinite(itemId)) void dispatchInput(classifyEvent({ menuItemClickEvent: { itemID: itemId } }));
        return;
      }
      case 'system.exit':
        log(`edge exited the app (mode ${msg.mode})`);
        return;
      case 'edge.custom':
        if (msg.topic === 'tts.stopped') media.stopSpeech(false);
        supervisor.push('edge', { topic: msg.topic, data: msg.data });
        return;
      case 'edge.health':
        if (!msg.ok) error(`edge.ts ${msg.bundleHash} failed: ${msg.error ?? 'unknown error'}`);
        return;
      default:
        return;
    }
  };

  const afterSwap = async (): Promise<void> => {
    if (await media.reloadPlugins()) log('plugins reloaded');
    const bundle = edgeBundle();
    if (bundle && bundle.hash !== lastBundleHash && sessions.send({ t: 'edge.bundle', ...bundle })) lastBundleHash = bundle.hash;
    void sendHistory();
  };

  const mcpToken = randomBytes(32).toString('base64url');
  let mcpUrl: string | null = null;
  const runtime: HostRuntime = {
    mcpEndpoint: () => (mcpUrl ? { url: mcpUrl, token: mcpToken } : null),
    userlandDir: dir,
    validate: () =>
      validateUserland(dir, { handlerTimeoutMs: config.handlerTimeoutMs, memoryMb: config.workerMemoryMb, clock, secrets, ...(opts.loadTimeoutMs ? { loadTimeoutMs: opts.loadTimeoutMs } : {}) }),
    async deploy(message) {
      const result = await supervisor.deploy(message);
      await afterSwap();
      return result;
    },
    discard: () => repo.discard(),
    async undo(ref = 'previous') {
      const result = await supervisor.undo(ref);
      await afterSwap();
      return result;
    },
    history: (limit) => repo.log(limit),
    isDirty: () => repo.isDirty(),
    currentScreen: () => display.current(),
    runtimeInfo(): RuntimeInfo {
      const t = supervisor.timers();
      return {
        deviceStatus,
        events: events.list(),
        timers: { host: t.host + server.keepaliveTimers + sessions.timers + (relay?.timers ?? 0), worker: t.worker, scheduled: t.scheduled },
        streams: [...media.streams(), ...(chat?.active ? ['chat'] : [])],
        logs: logs.list(),
        errors: errors.list(),
        safeMode: supervisor.safeMode,
        probation: supervisor.probation,
        lastGood: supervisor.lastGood,
        head: supervisor.head,
        edgeConnected: sessions.connected,
      };
    },
    async simulateInput(input: SimulatedInput) {
      if (input.kind === 'status') setStatus(input.status);
      else await sdkEvent(simulatedEvent(input));
      await display.idle();
      return display.current();
    },
    toast(text, ms = 2000) {
      sessions.send({ t: 'toast', text, ms });
    },
    sendChatState(update) {
      sessions.send({ t: 'chat.state', ...update });
    },
    transcribe: (pcm) => media.transcribe(pcm),
    speak: (text) => media.speak(text),
  };

  chat = opts.extensions?.chat?.(runtime) ?? null;
  const mcpHandler = opts.extensions?.mcp?.(runtime, mcpToken) ?? null;
  const server = await startServer({
    bind: config.bind,
    port: config.port,
    keepaliveSec: config.keepaliveSec,
    hooksToken,
    onEdge: (link: EdgeLink) => sessions.accept(link),
    mcp: () => mcpHandler,
    health: () => ({ version: HOST_VERSION, safeMode: supervisor.safeMode, edge: sessions.connected }),
    appDir: existsSync(EDGE_DIST) ? EDGE_DIST : undefined,
    control: {
      token,
      async handle(action, body) {
        const ref = typeof body === 'object' && body !== null && typeof (body as { ref?: unknown }).ref === 'string' ? (body as { ref: string }).ref : undefined;
        if (action === 'undo') return { status: 200, body: await runtime.undo(ref) };
        if (action === 'history') return { status: 200, body: await runtime.history(50) };
        if (action === 'status') return { status: 200, body: runtime.runtimeInfo() };
        return { status: 404, body: { error: `unknown action ${action}` } };
      },
    },
    async hook(topic, body, meta) {
      const result = await supervisor.hook(topic, body, meta);
      if (!result) return { status: 404, body: { error: `no handler for ${topic}` } };
      if (!result.ok) return { status: 500, body: { error: result.error ?? 'hook failed' } };
      return { status: result.value === undefined ? 204 : 200, body: result.value };
    },
  });

  if (mcpHandler) mcpUrl = `http://127.0.0.1:${server.port}/mcp`;

  const relay: RelayHost | null = config.relay
    ? await startRelayHost({ pairingPath: paths.pairing, relayUrl: config.relay.url, onLink: (link) => sessions.accept(link), log })
    : null;

  await supervisor.start();

  return {
    runtime,
    url: server.url,
    port: server.port,
    token,
    hooksToken,
    mcpToken,
    pairingCode: () => relay?.code ?? null,
    async rotatePairing() {
      if (!relay) throw new Error('relay is not configured (config.relay.url)');
      return relay.rotate();
    },
    keepaliveTimers: () => server.keepaliveTimers,
    settled: async () => {
      await supervisor.settled();
      await display.idle();
    },
    async close() {
      await supervisor.stop();
      media.stopSpeech(false);
      await chat?.dispose();
      await ask?.dispose();
      sessions.close();
      await relay?.close();
      await server.close();
    },
  };
}

