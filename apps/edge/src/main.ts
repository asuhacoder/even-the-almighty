import type { AppLocationJson, DeviceStatusJson, LaunchSource } from '@almighty/sdk-spec';
import { LAUNCH_SOURCES } from '@almighty/sdk-spec';
import { systemClock, type Clock } from '@almighty/stdlib';
import type { Identity } from '@almighty/wire';
import { createAudioCapture, type AudioCapture } from './audio-capture.ts';
import { createAudioSink, type AudioContextCtor, type AudioSink, type SpeechLike } from './audio-sink.ts';
import { createBridgeQueue, type BridgeQueue } from './bridge-queue.ts';
import { blobModuleLoader, createEdgeModules, type EdgeModules } from './edge-module.ts';
import { createLeakReaper } from './leak-reaper.ts';
import { createLink, parseLinkSettings, type Link, type LinkSettings, type WebSocketCtor } from './link.ts';
import { createOfflineStore, type OfflineStore, type StorageLike } from './offline.ts';
import { createDiagnostics, subscribeSdk, type Diagnostics, type EdgeBridge } from './sdk-proxy.ts';
import { createSystemShell, mountShellView, type SystemShell } from './system-shell.ts';

export const EDGE_VERSION = '0.1.0';
export const LINK_KEY = 'almighty.link';

export interface EventSourceLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface KeyValueLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface EdgeEnv {
  readonly bridge: EdgeBridge;
  readonly clock: Clock;
  readonly WebSocket: WebSocketCtor;
  readonly events: EventSourceLike;
  readonly isVisible?: () => boolean;
  readonly AudioContext?: AudioContextCtor;
  readonly speech?: SpeechLike;
  readonly document?: Document;
  readonly localStore?: KeyValueLike;
  readonly locationHref?: string;
  readonly clearLocationSecret?: (cleanUrl: string) => void;
  readonly loadModule?: (code: string) => Promise<{ default?: unknown }>;
  readonly identity?: () => Promise<Identity>;
  readonly edgeVersion?: string;
}

export function extractBootstrapLink(href: string | undefined): { settings: LinkSettings; cleanUrl: string } | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const hashParams = new URLSearchParams(url.hash.startsWith('#') ? url.hash.slice(1) : url.hash);
  const token = (hashParams.get('token') ?? url.searchParams.get('token') ?? '').trim();
  const host = (url.searchParams.get('host') ?? hashParams.get('host') ?? '').trim();
  const pairing = (url.searchParams.get('pairing') ?? hashParams.get('pairing') ?? '').trim();
  if (!token || (!host && !pairing)) return null;
  url.searchParams.delete('token');
  url.searchParams.delete('host');
  url.searchParams.delete('pairing');
  url.hash = '';
  const settings: LinkSettings = pairing ? { mode: 'relay', pairing, token } : { mode: 'direct', url: host, token };
  return { settings, cleanUrl: url.toString() };
}

export interface Edge {
  readonly shell: SystemShell;
  readonly link: Link;
  readonly queue: BridgeQueue;
  readonly capture: AudioCapture;
  readonly sink: AudioSink;
  readonly offline: OfflineStore;
  readonly modules: EdgeModules;
  readonly diagnostics: Diagnostics;
  armedTimers(): number;
  saveLink(settings: LinkSettings): Promise<void>;
  settle(): Promise<void>;
  dispose(): void;
}

export async function boot(env: EdgeEnv): Promise<Edge> {
  const { bridge, clock } = env;
  const diagnostics = createDiagnostics(() => clock.now());
  const queue = createBridgeQueue({ bridge, clock, observe: (record) => diagnostics.record('call', record) });
  const localGet = (key: string): string => {
    try {
      return env.localStore?.getItem(key) ?? '';
    } catch {
      return '';
    }
  };
  const localSet = (key: string, value: string): void => {
    try {
      env.localStore?.setItem(key, value);
    } catch {}
  };
  const storage: StorageLike = {
    get: async (key) => {
      let timer: ReturnType<Clock['setTimeout']> | null = null;
      let timedOut = false;
      try {
        const value = await Promise.race([
          queue.call({ method: 'getLocalStorage', args: [key] }),
          new Promise<string>((resolve) => {
            timer = clock.setTimeout(() => {
              timer = null;
              timedOut = true;
              resolve('');
            }, 1500);
          }),
        ]);
        const fromBridge = typeof value === 'string' ? value : '';
        if (fromBridge) {
          localSet(key, fromBridge);
          return fromBridge;
        }
        const fallback = localGet(key);
        if (fallback && !timedOut) void queue.call({ method: 'setLocalStorage', args: [key, fallback] }).catch(() => undefined);
        return fallback;
      } finally {
        if (timer !== null) clock.clearTimeout(timer);
      }
    },
    set: async (key, value) => {
      localSet(key, value);
      return queue.call({ method: 'setLocalStorage', args: [key, value] });
    },
  };
  let launchSource: LaunchSource | undefined;
  let deviceStatus: DeviceStatusJson | undefined;
  let firstHello = true;
  let shell: SystemShell | null = null;
  const later = <A extends unknown[]>(fn: (s: SystemShell, ...a: A) => void) => (...a: A): void => {
    if (shell) fn(shell, ...a);
  };

  const link = createLink({
    WebSocket: env.WebSocket,
    clock,
    ...(env.identity ? { identity: env.identity } : {}),
    hello: () => {
      const fields = {
        edgeVersion: env.edgeVersion ?? EDGE_VERSION,
        ...(firstHello && launchSource ? { launchSource } : {}),
        ...(deviceStatus ? { deviceStatus } : {}),
        ...(modules.current ? { bundleHash: modules.current } : {}),
        ...(queue.pageHash() ? { pageHash: queue.pageHash()! } : {}),
      };
      firstHello = false;
      return fields;
    },
    onMessage: later((s, msg) => s.host(msg)),
    onBinary: later((s, bytes) => s.binary(bytes)),
    onState: later((s, state) => s.linkState(state)),
  });
  const capture = createAudioCapture({
    control: (open, source) => queue.call({ method: 'audioControl', args: source === undefined ? [open] : [open, source] }),
    sendFrame: (bytes) => link.sendBinary(bytes),
  });
  const sink = createAudioSink({
    clock,
    ...(env.AudioContext ? { AudioContext: env.AudioContext } : {}),
    ...(env.speech ? { speech: env.speech } : {}),
    onPlaying: later((s, playing) => s.ttsPlaying(playing)),
  });
  const offline = createOfflineStore({ storage, clock, onAlarm: later((s, alarm) => s.alarm(alarm)) });
  const reaper = createLeakReaper({ capture, sink, call: (call) => queue.call(call) });
  const root = env.document?.getElementById('userland-root') ?? null;
  const modules: EdgeModules = createEdgeModules({
    load: env.loadModule ?? blobModuleLoader,
    storage,
    clock,
    root,
    send: (topic, data) => link.send({ t: 'edge.custom', topic, data }),
    sdk: (call) => queue.user(call),
    report: (health) => link.send({ t: 'edge.health', ...health }),
  });
  shell = createSystemShell({
    queue,
    link,
    capture,
    sink,
    offline,
    reaper,
    clock,
    onCustom: (topic, data) => {
      if (topic === 'edge.bundle') {
        const bundle = data as { hash: string; code: string };
        void modules.mount(bundle.hash, bundle.code);
      } else modules.dispatch(topic, data);
    },
  });
  const sh = shell;

  await sh.boot();
  const unsubscribe = subscribeSdk(
    bridge,
    {
      event: (event) => sh.event(event),
      status: (status) => {
        deviceStatus = { ...deviceStatus, ...status } as DeviceStatusJson;
        sh.status(status);
      },
      location: (location: AppLocationJson) => link.send({ t: 'sdk.location', location }),
      launch: (source) => {
        if (!(LAUNCH_SOURCES as readonly string[]).includes(source)) return;
        launchSource = source as LaunchSource;
        link.send({ t: 'sdk.launch', source: launchSource });
      },
    },
    diagnostics,
  );

  const probe = (): void => link.probe();
  const onVisibility = (): void => {
    if (env.isVisible?.() ?? true) link.probe();
  };
  env.events.addEventListener('visibilitychange', onVisibility);
  env.events.addEventListener('online', probe);
  env.events.addEventListener('pointerdown', probe);

  await offline.load();
  const bootstrap = extractBootstrapLink(env.locationHref);
  let initialLink = bootstrap?.settings ?? null;
  if (bootstrap) {
    env.clearLocationSecret?.(bootstrap.cleanUrl);
    await storage.set(LINK_KEY, JSON.stringify(bootstrap.settings));
    initialLink = parseLinkSettings(JSON.stringify(bootstrap.settings));
  } else {
    initialLink = parseLinkSettings(await storage.get(LINK_KEY));
  }
  if (initialLink) link.configure(initialLink);

  const edge: Edge = {
    shell: sh,
    link,
    queue,
    capture,
    sink,
    offline,
    modules,
    diagnostics,
    armedTimers: () => link.armedTimers + sink.armedTimers + offline.armedTimers + sh.armedTimers + modules.armedTimers,
    async saveLink(settings) {
      await storage.set(LINK_KEY, JSON.stringify(settings));
      link.configure(settings);
    },
    settle: () => sh.settle(),
    dispose() {
      unsubscribe();
      env.events.removeEventListener('visibilitychange', onVisibility);
      env.events.removeEventListener('online', probe);
      env.events.removeEventListener('pointerdown', probe);
      modules.unmount();
      link.close();
    },
  };
  if (env.document) mountShellView(env.document, { shell: sh, diagnostics, initialLink, saveLink: (s) => edge.saveLink(s) });
  return edge;
}

const browserSpeech = (): SpeechLike | undefined => {
  const synth = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  const Utterance = (globalThis as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
  if (!synth || !Utterance) return undefined;
  return {
    speak(text, onEnd) {
      const u = new Utterance(text);
      u.onend = () => onEnd();
      u.onerror = () => onEnd();
      synth.speak(u);
    },
    cancel: () => synth.cancel(),
  };
};

function previewBridge(): EdgeBridge {
  const store = new Map<string, string>();
  return {
    createStartUpPageContainer: async () => 0,
    rebuildPageContainer: async () => true,
    textContainerUpgrade: async () => true,
    updateImageRawData: async () => 'success',
    shutDownPageContainer: async () => true,
    audioControl: async () => true,
    imuControl: async () => true,
    getLocalStorage: async (k: string) => store.get(k) ?? '',
    setLocalStorage: async (k: string, v: string) => {
      store.set(k, v);
      return true;
    },
    onEvenHubEvent: () => () => undefined,
    onDeviceStatusChanged: () => () => undefined,
    onAppLocationChanged: () => () => undefined,
    onLaunchSource: () => () => undefined,
  } as unknown as EdgeBridge;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  void import('@evenrealities/even_hub_sdk').then(async ({ waitForEvenAppBridge }) => {
    const hasNative = typeof (window as { flutter_inappwebview?: unknown }).flutter_inappwebview === 'object';
    const bridge = hasNative
      ? ((await waitForEvenAppBridge()) as unknown as EdgeBridge)
      : await Promise.race([
          waitForEvenAppBridge().then((b) => b as unknown as EdgeBridge),
          new Promise<EdgeBridge>((resolve) => setTimeout(() => resolve(previewBridge()), 300)),
        ]);
    const AudioContext = (globalThis as { AudioContext?: AudioContextCtor }).AudioContext;
    const speech = browserSpeech();
    const localStore = (() => {
      try {
        return window.localStorage;
      } catch {
        return undefined;
      }
    })();
    await boot({
      bridge,
      clock: systemClock,
      WebSocket: globalThis.WebSocket as unknown as WebSocketCtor,
      events: { addEventListener: (t, l) => (t === 'visibilitychange' ? document : window).addEventListener(t, l), removeEventListener: (t, l) => (t === 'visibilitychange' ? document : window).removeEventListener(t, l) },
      isVisible: () => document.visibilityState === 'visible',
      ...(AudioContext ? { AudioContext } : {}),
      ...(speech ? { speech } : {}),
      ...(localStore ? { localStore } : {}),
      locationHref: window.location.href,
      clearLocationSecret: (cleanUrl) => window.history.replaceState(null, '', cleanUrl),
      document,
    });
  });
}
