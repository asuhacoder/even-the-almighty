import { SDK_METHODS, type SdkCall } from '@almighty/sdk-spec';
import { createManualClock, type ManualClock } from '@almighty/stdlib';
import { decodeControl, encodeControl, type ControlMessage, type EdgeToHost, type HostToEdge, type RpcResult, type Welcome } from '@almighty/wire';
import type { AudioBufferLike, AudioBufferSourceLike, AudioContextLike, SpeechLike } from '../src/audio-sink.ts';
import type { PageJson } from '../src/bridge-queue.ts';
import type { WebSocketLike } from '../src/link.ts';
import { boot, LINK_KEY, type Edge, type EdgeEnv, type EventSourceLike } from '../src/main.ts';
import type { EdgeBridge } from '../src/sdk-proxy.ts';

export interface BridgeCall {
  readonly method: string;
  readonly args: readonly unknown[];
}

type Listener = (value: unknown) => void;

const DEFAULTS: Readonly<Record<string, unknown>> = {
  createStartUpPageContainer: 0,
  rebuildPageContainer: true,
  textContainerUpgrade: true,
  updateImageRawData: 'success',
  getDeviceInfo: null,
  getAppLocation: null,
  pickImageFromAlbum: null,
  captureImageFromCamera: null,
};

export interface FakeBridge {
  readonly bridge: EdgeBridge;
  readonly calls: BridgeCall[];
  readonly storage: Map<string, string>;
  readonly listenerCounts: () => Record<string, number>;
  mic: false | string;
  imu: boolean;
  location: boolean;
  shutDown: number | null;
  screen: PageJson | null;
  fail: ((method: string) => boolean) | null;
  event(raw: unknown): void;
  status(status: unknown): void;
  launch(source: string): void;
}

export function createFakeBridge(opts: { launchSource?: string; storage?: ReadonlyMap<string, string> } = {}): FakeBridge {
  const listeners: Record<string, Set<Listener>> = { launch: new Set(), status: new Set(), event: new Set(), location: new Set() };
  const fake: FakeBridge = {
    bridge: undefined as unknown as EdgeBridge,
    calls: [],
    storage: new Map(opts.storage ?? []),
    listenerCounts: () => Object.fromEntries(Object.entries(listeners).map(([k, v]) => [k, v.size])),
    mic: false,
    imu: false,
    location: false,
    shutDown: null,
    screen: null,
    fail: null,
    event: (raw) => listeners['event']!.forEach((l) => l(raw)),
    status: (s) => listeners['status']!.forEach((l) => l(s)),
    launch: (s) => listeners['launch']!.forEach((l) => l(s)),
  };
  const handle = async (method: string, args: unknown[]): Promise<unknown> => {
    fake.calls.push({ method, args });
    if (fake.fail?.(method)) throw new Error(`${method} failed`);
    switch (method) {
      case 'setLocalStorage':
        fake.storage.set(String(args[0]), String(args[1]));
        return true;
      case 'getLocalStorage':
        return fake.storage.get(String(args[0])) ?? '';
      case 'createStartUpPageContainer':
      case 'rebuildPageContainer':
        fake.screen = structuredClone(args[0] as PageJson);
        break;
      case 'audioControl':
        fake.mic = args[0] === true ? String(args[1] ?? 'glasses') : false;
        return true;
      case 'imuControl':
        fake.imu = args[0] === true;
        return true;
      case 'startAppLocationUpdates':
        fake.location = true;
        return true;
      case 'stopAppLocationUpdates':
        fake.location = false;
        return true;
      case 'shutDownPageContainer':
        fake.shutDown = Number(args[0] ?? 0);
        return true;
    }
    return DEFAULTS[method] ?? true;
  };
  const bridge: Record<string, unknown> = {
    callEvenApp: (method: string, params?: unknown) => handle(method, Array.isArray(params) ? params : params === undefined ? [] : [params]),
    onLaunchSource: (cb: Listener) => {
      listeners['launch']!.add(cb);
      if (opts.launchSource) cb(opts.launchSource);
      return () => listeners['launch']!.delete(cb);
    },
    onDeviceStatusChanged: (cb: Listener) => (listeners['status']!.add(cb), () => listeners['status']!.delete(cb)),
    onEvenHubEvent: (cb: Listener) => (listeners['event']!.add(cb), () => listeners['event']!.delete(cb)),
    onAppLocationChanged: (cb: Listener) => (listeners['location']!.add(cb), () => listeners['location']!.delete(cb)),
  };
  for (const m of SDK_METHODS) bridge[m.name] = (...args: unknown[]) => handle(m.name === 'getDeviceInfo' ? 'getDeviceInfo' : m.name, args);
  (fake as { bridge: EdgeBridge }).bridge = bridge as unknown as EdgeBridge;
  return fake;
}

export interface ServerConn {
  readonly url: string;
  send(data: string | Uint8Array): void;
  close(): void;
  onMessage: ((data: string | Uint8Array) => void) | null;
  onClose: (() => void) | null;
  readonly open: boolean;
}

export interface FakeNet {
  readonly WebSocket: new (url: string) => WebSocketLike;
  handler: ((conn: ServerConn) => void) | null;
  readonly conns: ServerConn[];
  attempts: number;
  clientFrames: number;
}

export function createFakeNet(): FakeNet {
  const net: FakeNet = { WebSocket: undefined as never, handler: null, conns: [], attempts: 0, clientFrames: 0 };
  class FakeSocket implements WebSocketLike {
    binaryType = 'blob';
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    private conn: ServerConn | null = null;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      net.attempts++;
      const handler = net.handler;
      queueMicrotask(() => {
        if (!handler || this.readyState !== 0) {
          this.readyState = 3;
          this.onerror?.({});
          this.onclose?.({});
          return;
        }
        const socket = this;
        let open = true;
        const conn: ServerConn = {
          url,
          onMessage: null,
          onClose: null,
          get open() {
            return open;
          },
          send(data) {
            if (!open) return;
            const payload = typeof data === 'string' ? data : data.slice().buffer;
            queueMicrotask(() => socket.onmessage?.({ data: payload }));
          },
          close() {
            if (!open) return;
            open = false;
            queueMicrotask(() => {
              socket.readyState = 3;
              socket.onclose?.({});
              conn.onClose?.();
            });
          },
        };
        this.conn = conn;
        net.conns.push(conn);
        this.readyState = 1;
        handler(conn);
        this.onopen?.({});
      });
    }
    send(data: string | Uint8Array): void {
      if (this.readyState !== 1 || !this.conn) throw new Error('socket not open');
      net.clientFrames++;
      const conn = this.conn;
      const payload = typeof data === 'string' ? data : data.slice();
      queueMicrotask(() => conn.open && conn.onMessage?.(payload));
    }
    close(): void {
      const conn = this.conn;
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (!conn) return;
      conn.close();
    }
  }
  (net as { WebSocket: unknown }).WebSocket = FakeSocket;
  return net;
}

export interface FakeHostOptions {
  token?: string;
  welcome?: Partial<Welcome>;
  onMessage?: (msg: EdgeToHost, host: FakeHost) => void;
  onBinary?: (bytes: Uint8Array, host: FakeHost) => void;
}

export interface FakeHost {
  readonly received: EdgeToHost[];
  readonly binaries: Uint8Array[];
  conn: ServerConn | null;
  up(): void;
  down(): void;
  send(msg: HostToEdge): void;
  sendBinary(bytes: Uint8Array): void;
  rpc(calls: SdkCall[]): Promise<RpcResult>;
  of<T extends EdgeToHost['t']>(t: T): Extract<EdgeToHost, { t: T }>[];
}

export function createFakeHost(net: FakeNet, opts: FakeHostOptions = {}): FakeHost {
  const token = opts.token ?? 'secret-token';
  let nextId = 1;
  const waiting = new Map<number, (r: RpcResult) => void>();
  const host: FakeHost = {
    received: [],
    binaries: [],
    conn: null,
    up() {
      net.handler = (conn) => {
        conn.onMessage = (data) => {
          if (typeof data !== 'string') {
            host.binaries.push(data);
            opts.onBinary?.(data, host);
            return;
          }
          const decoded = decodeControl(data);
          if (!decoded.ok) throw new Error(`edge sent invalid control: ${decoded.error}`);
          const msg = decoded.msg as EdgeToHost;
          host.received.push(msg);
          if (msg.t === 'hello') {
            if (msg.token !== token) {
              conn.send(encodeControl({ t: 'denied', reason: 'bad token' }));
              conn.close();
              return;
            }
            host.conn = conn;
            conn.send(
              encodeControl({
                t: 'welcome',
                v: 1,
                sessionId: 'session-1',
                keepaliveSec: 90,
                systemMenu: 'auto',
                safeMode: false,
                customized: false,
                hostVersion: 'test',
                ...opts.welcome,
              }),
            );
          }
          if (msg.t === 'rpc.result') waiting.get(msg.id)?.(msg);
          opts.onMessage?.(msg, host);
        };
        conn.onClose = () => {
          if (host.conn === conn) host.conn = null;
        };
      };
    },
    down() {
      net.handler = null;
      host.conn?.close();
      host.conn = null;
    },
    send(msg) {
      host.conn?.send(encodeControl(msg as ControlMessage));
    },
    sendBinary(bytes) {
      host.conn?.send(bytes);
    },
    rpc(calls) {
      const id = nextId++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        host.send({ t: 'rpc.call', id, calls: calls.map((c) => ({ method: c.method, args: c.args ?? [] })), expectReply: true });
      });
    },
    of: (t) => host.received.filter((m) => m.t === t) as never,
  };
  return host;
}

export class FakeAudioContext implements AudioContextLike {
  static last: FakeAudioContext | null = null;
  state = 'running';
  currentTime = 0;
  readonly destination = {};
  readonly active = new Set<AudioBufferSourceLike>();
  started = 0;
  suspends = 0;
  constructor() {
    FakeAudioContext.last = this;
  }
  createBuffer(_channels: number, length: number, sampleRate: number): AudioBufferLike {
    const data = new Float32Array(length);
    return { duration: length / sampleRate, getChannelData: () => data };
  }
  createBufferSource(): AudioBufferSourceLike {
    const ctx = this;
    const source: AudioBufferSourceLike = {
      buffer: null,
      onended: null,
      connect: () => undefined,
      start() {
        ctx.started++;
        ctx.active.add(source);
      },
      stop() {
        ctx.active.delete(source);
      },
    };
    return source;
  }
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    return Promise.resolve(this.createBuffer(1, Math.max(1, data.byteLength), 8000));
  }
  suspend(): Promise<void> {
    this.state = 'suspended';
    this.suspends++;
    return Promise.resolve();
  }
  resume(): Promise<void> {
    this.state = 'running';
    return Promise.resolve();
  }
  finish(): void {
    for (const source of [...this.active]) {
      this.active.delete(source);
      source.onended?.();
    }
  }
}

export interface FakeSpeech extends SpeechLike {
  readonly spoken: string[];
  end(): void;
  cancels: number;
}

export function createFakeSpeech(): FakeSpeech {
  let onEnd: (() => void) | null = null;
  const speech: FakeSpeech = {
    spoken: [],
    cancels: 0,
    speak(text, done) {
      speech.spoken.push(text);
      onEnd = done;
    },
    cancel() {
      speech.cancels++;
      onEnd = null;
    },
    end() {
      const done = onEnd;
      onEnd = null;
      done?.();
    },
  };
  return speech;
}

export interface FakeEvents extends EventSourceLike {
  dispatch(type: string): void;
  visible: boolean;
}

export function createFakeEvents(): FakeEvents {
  const map = new Map<string, Set<() => void>>();
  return {
    visible: true,
    addEventListener(type, l) {
      const set = map.get(type) ?? new Set();
      map.set(type, set);
      set.add(l);
    },
    removeEventListener(type, l) {
      map.get(type)?.delete(l);
    },
    dispatch(type) {
      for (const l of [...(map.get(type) ?? [])]) l();
    },
  };
}

export const drain = async (rounds = 40): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

export interface World {
  readonly edge: Edge;
  readonly fake: FakeBridge;
  readonly net: FakeNet;
  readonly host: FakeHost;
  readonly clock: ManualClock;
  readonly events: FakeEvents;
  readonly speech: FakeSpeech;
  readonly env: EdgeEnv;
  settle(): Promise<void>;
  gesture(raw: unknown): Promise<void>;
  ctx(): FakeAudioContext | null;
}

export interface WorldOptions {
  readonly host?: FakeHostOptions;
  readonly linked?: boolean;
  readonly hostUp?: boolean;
  readonly fake?: FakeBridge;
  readonly net?: FakeNet;
  readonly clock?: ManualClock;
  readonly loadModule?: EdgeEnv['loadModule'];
}

export async function startWorld(opts: WorldOptions = {}): Promise<World> {
  const fake = opts.fake ?? createFakeBridge();
  const net = opts.net ?? createFakeNet();
  const host = createFakeHost(net, opts.host);
  const clock = opts.clock ?? createManualClock(1_000_000);
  const events = createFakeEvents();
  const speech = createFakeSpeech();
  if (opts.linked !== false) fake.storage.set(LINK_KEY, JSON.stringify({ mode: 'direct', url: 'ws://192.0.2.10:7777/edge', token: 'secret-token' }));
  if (opts.hostUp !== false) host.up();
  FakeAudioContext.last = null;
  const env: EdgeEnv = {
    bridge: fake.bridge,
    clock,
    WebSocket: net.WebSocket,
    events,
    isVisible: () => events.visible,
    AudioContext: FakeAudioContext,
    speech,
    ...(opts.loadModule ? { loadModule: opts.loadModule } : {}),
  };
  const edge = await boot(env);
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
      await edge.settle();
      await drain();
    }
  };
  await settle();
  return {
    edge,
    fake,
    net,
    host,
    clock,
    events,
    speech,
    env,
    settle,
    async gesture(raw) {
      fake.event(raw);
      await settle();
    },
    ctx: () => FakeAudioContext.last,
  };
}

export const tap = (index?: number, containerName?: string): unknown =>
  index === undefined && containerName === undefined
    ? { sysEvent: { eventType: 0, eventSource: 1 } }
    : { listEvent: { eventType: 0, currentSelectItemIndex: index ?? 0, ...(containerName ? { containerName } : {}) } };
export const doubleTap = (): unknown => ({ sysEvent: { eventType: 3, eventSource: 1 } });
export const swipeUp = (): unknown => ({ sysEvent: { eventType: 1, eventSource: 1 } });
export const swipeDown = (): unknown => ({ sysEvent: { eventType: 2, eventSource: 1 } });
export const longPress = (): unknown => ({ sysEvent: { eventType: 9, eventSource: 1 } });
export const lifecycle = (eventType: 4 | 5 | 6 | 7): unknown => ({ sysEvent: { eventType, eventSource: 0 } });
export const menuClick = (itemID: number): unknown => ({ menuItemClickEvent: { itemID } });
export const audio = (bytes: number): unknown => ({ audioEvent: { audioPcm: new Uint8Array(bytes), source: 'glasses' } });

export const containerNames = (page: PageJson | null | undefined): string[] => {
  if (!page) return [];
  const names: string[] = [];
  for (const key of ['textObject', 'listObject', 'imageObject']) {
    const list = page[key];
    if (Array.isArray(list)) for (const c of list) names.push(String((c as PageJson)['containerName'] ?? ''));
  }
  return names;
};
