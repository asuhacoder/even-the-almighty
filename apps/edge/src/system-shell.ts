import type { DeviceStatusJson, NormalizedEvenHubEvent, SdkCall } from '@almighty/sdk-spec';
import { BLANK_PAGE, classifyEvent, composeSystemMenu, pageHash, systemMenuAction, utf8Prefix, type Clock, type InputEvent, type SystemMenuAction, type SystemMenuMode, type TimerHandle } from '@almighty/stdlib';
import { StreamKind, decodeBinary, splitSdkEvent, type ChatState, type EdgeToHost, type HistoryEntry, type HostToEdge, type OfflineAlarm, type RpcCall } from '@almighty/wire';
import type { AudioCapture, MicSource } from './audio-capture.ts';
import type { AudioSink } from './audio-sink.ts';
import { type BridgeQueue, type PageJson } from './bridge-queue.ts';
import { reapsOn, type LeakReaper } from './leak-reaper.ts';
import type { LinkSettings, LinkState } from './link.ts';
import type { OfflineStore } from './offline.ts';

export type ChatPhase = 'C1' | 'C2' | 'C3' | 'C4' | 'C5';

export type Overlay =
  | { readonly kind: 'none' }
  | { readonly kind: 'chat'; readonly phase: ChatPhase; readonly text: string; readonly transcript: string; readonly page: number; readonly back: 'page' | 'offline' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'toast'; readonly text: string };

export type PauseReason = 'case' | 'exit';

export interface ShellView {
  readonly overlay: Overlay;
  readonly online: boolean;
  readonly linkState: LinkState;
  readonly paused: PauseReason | null;
  readonly exited: boolean;
  readonly safeMode: boolean;
  readonly customized: boolean;
  readonly systemMenu: SystemMenuMode;
  readonly menuOpen: boolean;
  readonly tts: boolean;
  readonly history: readonly HistoryEntry[];
  readonly reply: string;
}

export interface LinkPort {
  send(msg: EdgeToHost): boolean;
  sendBinary(bytes: Uint8Array): boolean;
  probe(): void;
}

export interface ShellDeps {
  readonly queue: BridgeQueue;
  readonly link: LinkPort;
  readonly capture: AudioCapture;
  readonly sink: AudioSink;
  readonly offline: OfflineStore;
  readonly reaper: LeakReaper;
  readonly clock: Clock;
  readonly micTailMs?: number;
  readonly micSource?: MicSource;
  readonly onCustom?: (topic: string, data: unknown) => void;
}

export interface SystemShell {
  boot(): Promise<void>;
  event(event: NormalizedEvenHubEvent): void;
  status(status: DeviceStatusJson): void;
  host(msg: HostToEdge): void;
  binary(bytes: Uint8Array): void;
  linkState(state: LinkState): void;
  menu(action: SystemMenuAction): void;
  exit(mode?: number): Promise<void>;
  chatText(text: string): void;
  talk(source: MicSource): void;
  requestHistory(): void;
  restoreHistory(ref: string): void;
  ttsPlaying(playing: boolean): void;
  alarm(alarm: OfflineAlarm): void;
  view(): ShellView;
  subscribe(listener: () => void): () => void;
  settle(): Promise<void>;
  readonly armedTimers: number;
}

export const L0_PREFIX = '\u2200';
const NAMES = { C1: `${L0_PREFIX}c1`, C2: `${L0_PREFIX}c2`, C3: `${L0_PREFIX}c3`, C3T: `${L0_PREFIX}c3t`, C4: `${L0_PREFIX}c4`, C5: `${L0_PREFIX}c5`, offline: `${L0_PREFIX}offline`, toast: `${L0_PREFIX}toast` } as const;
const W = 576;
const H = 288;
const PAGE_CHARS = 240;
const ALARM_TOAST_MS = 8000;
const UNREACHABLE = 'Host unreachable';
const NONE: Overlay = { kind: 'none' };
const BLANK_HASH = pageHash({ ...BLANK_PAGE } as PageJson);
const TOUCH = new Set<InputEvent['kind']>(['tap', 'double_tap', 'swipe_up', 'swipe_down', 'long_press', 'long_press_release']);
const ACTIVE_CHAT: ReadonlySet<ChatPhase> = new Set<ChatPhase>(['C1', 'C2', 'C3', 'C4']);

const pagesOf = (text: string): string[] => {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += PAGE_CHARS) out.push(chars.slice(i, i + PAGE_CHARS).join(''));
  return out.length > 0 ? out : [''];
};

export function isBlankPage(page: PageJson | undefined): boolean {
  if (!page) return true;
  const { menuObject: _m, ...rest } = page;
  return pageHash(rest) === BLANK_HASH;
}

export function createSystemShell(deps: ShellDeps): SystemShell {
  const { queue, link, capture, sink, offline, reaper, clock, micTailMs = 400, micSource = 'glasses' } = deps;
  let overlay: Overlay = NONE;
  let online = false;
  let linkState: LinkState = 'idle';
  let paused: PauseReason | null = null;
  let exited = false;
  let safeMode = false;
  let customized = false;
  let systemMenu: SystemMenuMode = 'auto';
  let menuOpen = false;
  let tts = false;
  let history: readonly HistoryEntry[] = [];
  let reply = '';
  let tail: TimerHandle | null = null;
  let toastTimer: TimerHandle | null = null;
  const pending = new Set<Promise<unknown>>();
  const listeners = new Set<() => void>();

  const changed = (): void => {
    for (const l of [...listeners]) l();
  };

  const spawn = (work: Promise<unknown>): void => {
    const p = work.catch(() => undefined);
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  const send = (msg: EdgeToHost): boolean => link.send(msg);

  const menuObject = (): PageJson | undefined => composeSystemMenu(undefined, { systemMenu, safeMode });

  const textPage = (name: string, content: string): PageJson => {
    const page: PageJson = {
      containerTotalNum: 1,
      textObject: [{ xPosition: 0, yPosition: 0, width: W, height: H, containerID: 1, containerName: name, content: utf8Prefix(content || ' ', 999), isEventCapture: 1 }],
    };
    const menu = menuObject();
    if (menu) page['menuObject'] = menu;
    return page;
  };

  const confirmPage = (transcript: string): PageJson => {
    const page: PageJson = {
      containerTotalNum: 2,
      textObject: [{ xPosition: 0, yPosition: 0, width: W, height: 200, containerID: 1, containerName: NAMES.C3T, content: utf8Prefix(transcript || ' ', 999), isEventCapture: 0 }],
      listObject: [
        {
          xPosition: 0,
          yPosition: 200,
          width: W,
          height: H - 200,
          containerID: 2,
          containerName: NAMES.C3,
          isEventCapture: 1,
          itemContainer: { itemCount: 2, itemWidth: W, isItemSelectBorderEn: 1, itemName: ['\u25b6 Send', '\u21bb Re-record'] },
        },
      ],
    };
    const menu = menuObject();
    if (menu) page['menuObject'] = menu;
    return page;
  };

  const chatPage = (o: Extract<Overlay, { kind: 'chat' }>): PageJson => {
    switch (o.phase) {
      case 'C1':
        return textPage(NAMES.C1, 'Listening...');
      case 'C2':
        return textPage(NAMES.C2, 'Transcribing...');
      case 'C3':
        return confirmPage(o.transcript);
      case 'C4':
        return textPage(NAMES.C4, o.text ? `Thinking...\n${o.text}` : 'Thinking...');
      case 'C5': {
        const pages = pagesOf(o.text);
        const index = Math.min(o.page, pages.length - 1);
        return textPage(NAMES.C5, pages.length > 1 ? `${pages[index]}\n(${index + 1}/${pages.length})` : pages[index]!);
      }
    }
  };

  const overlayName = (): string | undefined => {
    if (overlay.kind === 'chat') return NAMES[overlay.phase];
    if (overlay.kind === 'offline') return NAMES.offline;
    if (overlay.kind === 'toast') return NAMES.toast;
    return undefined;
  };

  const offlinePage = (): PageJson => {
    const screen = offline.record?.screen as { page?: PageJson } | undefined;
    if (screen?.page && typeof screen.page === 'object') {
      const page = structuredClone(screen.page);
      const menu = composeSystemMenu(page['menuObject'] as PageJson | undefined, { systemMenu, safeMode });
      if (menu) page['menuObject'] = menu;
      return page;
    }
    return textPage(NAMES.offline, UNREACHABLE);
  };

  const draw = (page: PageJson): void => spawn(queue.draw({ method: 'rebuildPageContainer', args: [page] }));

  const clearTail = (): void => {
    if (tail !== null) clock.clearTimeout(tail);
    tail = null;
  };

  const clearToast = (): void => {
    if (toastTimer !== null) clock.clearTimeout(toastTimer);
    toastTimer = null;
  };

  const show = (next: Overlay): void => {
    const prev = overlay;
    overlay = next;
    if (next.kind !== 'toast') clearToast();
    if (next.kind === 'none') {
      queue.setOverlay(false);
      if (prev.kind !== 'none') spawn(queue.restore());
      changed();
      return;
    }
    queue.setOverlay(true);
    if (next.kind === 'chat') {
      if (prev.kind === 'chat' && prev.phase === next.phase && next.phase === 'C4') {
        spawn(queue.draw({ method: 'textContainerUpgrade', args: [{ containerID: 1, containerName: NAMES.C4, content: utf8Prefix(next.text ? `Thinking...\n${next.text}` : 'Thinking...', 1999) }] }));
      } else draw(chatPage(next));
    } else if (next.kind === 'offline') draw(offlinePage());
    else draw(textPage(NAMES.toast, next.text));
    changed();
  };

  const micOff = (): void => {
    clearTail();
    spawn(capture.close('chat'));
  };

  const stopTts = (): void => {
    if (!tts) return;
    sink.stop();
    send({ t: 'edge.custom', topic: 'tts.stopped', data: null });
  };

  let listenSource: MicSource = micSource;

  const backOf = (): 'page' | 'offline' => (overlay.kind === 'chat' ? overlay.back : overlay.kind === 'offline' ? 'offline' : 'page');

  const openListening = (announce: boolean, silence = true): void => {
    if (silence) stopTts();
    clearTail();
    const back = backOf();
    overlay = NONE;
    show({ kind: 'chat', phase: 'C1', text: '', transcript: '', page: 0, back });
    spawn(
      (async () => {
        await capture.close('userland');
        await capture.open('chat', listenSource);
      })(),
    );
    if (announce) send({ t: 'chat.start', source: listenSource });
  };

  const closeChat = (cancel: boolean): void => {
    if (overlay.kind !== 'chat') return;
    const active = ACTIVE_CHAT.has(overlay.phase);
    micOff();
    if (cancel && active) send({ t: 'chat.cancel' });
    if (overlay.back === 'offline') {
      overlay = NONE;
      show({ kind: 'offline' });
    } else show(NONE);
  };

  const chatGesture = (o: Extract<Overlay, { kind: 'chat' }>, ev: InputEvent): void => {
    const kind = ev.kind;
    switch (o.phase) {
      case 'C1':
        if (kind === 'double_tap') return closeChat(true);
        if (kind === 'tap' && tail === null) {
          tail = clock.setTimeout(() => {
            tail = null;
            if (overlay.kind !== 'chat' || overlay.phase !== 'C1') return;
            spawn(capture.close('chat'));
            send({ t: 'chat.stop' });
            show({ ...overlay, phase: 'C2' });
          }, micTailMs);
        }
        return;
      case 'C2':
        if (kind === 'double_tap') closeChat(true);
        return;
      case 'C3':
        if (kind === 'double_tap') return closeChat(true);
        if (kind !== 'tap') return;
        if ((ev.index ?? 0) === 1) {
          send({ t: 'chat.confirm', action: 'rerecord' });
          return openListening(false, false);
        }
        send({ t: 'chat.confirm', action: 'send' });
        return show({ ...o, phase: 'C4', text: '' });
      case 'C4':
        if (kind === 'double_tap') return closeChat(true);
        if (kind === 'tap') {
          send({ t: 'chat.background' });
          closeChat(false);
        }
        return;
      case 'C5': {
        if (kind === 'tap' || kind === 'double_tap') return closeChat(false);
        const pages = pagesOf(o.text).length;
        if (kind === 'swipe_down' && o.page < pages - 1) show({ ...o, page: o.page + 1 });
        if (kind === 'swipe_up' && o.page > 0) show({ ...o, page: o.page - 1 });
        return;
      }
    }
  };

  const failChat = (text: string): void => {
    micOff();
    const back = backOf();
    overlay = overlay.kind === 'chat' ? overlay : NONE;
    show({ kind: 'chat', phase: 'C5', text, transcript: '', page: 0, back });
  };

  const forward = (event: NormalizedEvenHubEvent): void => {
    if (!online) return;
    send({ t: 'sdk.event', event });
  };

  const pause = (reason: PauseReason, reap: Promise<void>): void => {
    if (overlay.kind === 'chat') closeChat(true);
    clearTail();
    clearToast();
    overlay = NONE;
    menuOpen = false;
    queue.setOverlay(false);
    queue.setPaused(true);
    if (paused !== 'case') paused = reason;
    spawn(reap);
    changed();
  };

  const resume = (): void => {
    if (!paused) return;
    paused = null;
    queue.setPaused(false);
    spawn(queue.restore());
    changed();
  };

  const runUserCall = async (call: SdkCall): Promise<unknown> => {
    const args = call.args ?? [];
    if (call.method === 'audioControl') {
      if (args[0] === true) return capture.open('userland', args[1] === 'phone' ? 'phone' : 'glasses');
      await capture.close('userland');
      return true;
    }
    if (call.method === 'shutDownPageContainer') {
      await reaper.reap('explicit_exit');
      exited = true;
      changed();
      return queue.call(call);
    }
    return queue.user(call);
  };

  const runBatch = (msg: RpcCall): void => {
    spawn(
      (async () => {
        const values: unknown[] = [];
        for (const call of msg.calls) {
          try {
            values.push(await runUserCall(call));
          } catch (err) {
            if (msg.expectReply) send({ t: 'rpc.result', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }
        if (msg.expectReply) send({ t: 'rpc.result', id: msg.id, ok: true, value: values });
      })(),
    );
  };

  const onChatState = (msg: ChatState): void => {
    if (msg.text !== undefined && (msg.phase === 'done' || msg.phase === 'error' || msg.phase === 'thinking')) reply = msg.text;
    if (msg.background || paused || exited) return changed();
    const phase = overlay.kind === 'chat' ? overlay.phase : null;
    switch (msg.phase) {
      case 'listening':
        if (phase === null) openListening(false);
        return;
      case 'transcribing':
        if (phase === 'C1') {
          micOff();
          show({ kind: 'chat', phase: 'C2', text: '', transcript: '', page: 0, back: backOf() });
        }
        return;
      case 'confirm':
        if (phase === 'C2') {
          micOff();
          show({ kind: 'chat', phase: 'C3', text: '', transcript: msg.transcript ?? '', page: 0, back: backOf() });
        }
        return;
      case 'thinking':
        if (phase === 'C3' || phase === 'C4') show({ kind: 'chat', phase: 'C4', text: msg.text ?? '', transcript: '', page: 0, back: backOf() });
        return;
      case 'done':
        if (phase === 'C4') show({ kind: 'chat', phase: 'C5', text: msg.text ?? '', transcript: '', page: 0, back: backOf() });
        return;
      case 'error':
        if (phase !== null && phase !== 'C5') failChat(msg.text ?? 'Error');
        return;
      case 'idle':
        if (phase !== null && phase !== 'C5') closeChat(false);
        return;
    }
  };

  const hostUp = (welcome: Extract<HostToEdge, { t: 'welcome' }>): void => {
    online = true;
    customized = welcome.customized;
    safeMode = welcome.safeMode;
    systemMenu = welcome.systemMenu;
    offline.setOnline(true);
    const wasOffline = overlay.kind === 'offline' || (overlay.kind === 'chat' && overlay.back === 'offline');
    if (overlay.kind === 'offline') show(NONE);
    else if (overlay.kind === 'chat') overlay = { ...overlay, back: 'page' };
    if (wasOffline && customized) send({ t: 'sdk.event', event: { sysEvent: { eventType: 3, eventSource: 0 } } });
    changed();
  };

  const hostDown = (): void => {
    if (!online) return;
    online = false;
    offline.setOnline(false);
    clearTail();
    sink.finish();
    spawn(capture.close());
    if (overlay.kind === 'chat' && ACTIVE_CHAT.has(overlay.phase)) failChat(UNREACHABLE);
    changed();
  };

  const menu = (action: SystemMenuAction, source: MicSource = micSource): void => {
    menuOpen = false;
    if (exited) return;
    if (action === 'talk') {
      listenSource = source;
      if (!online) return failChat(UNREACHABLE);
      if (overlay.kind === 'chat' && overlay.phase === 'C1') {
        stopTts();
        return changed();
      }
      if (overlay.kind === 'toast') overlay = NONE;
      return openListening(true);
    }
    if (action === 'undo') {
      if (!online) return changed();
      closeChat(true);
      if (overlay.kind !== 'none') show(NONE);
      send({ t: 'history.restore', ref: 'previous' });
      return changed();
    }
    spawn(exit(1));
  };

  const exit = async (mode = 1): Promise<void> => {
    if (exited) return;
    exited = true;
    clearTail();
    clearToast();
    overlay = NONE;
    menuOpen = false;
    queue.setOverlay(false);
    changed();
    await reaper.reap('explicit_exit');
    send({ t: 'system.exit', mode });
    queue.invalidateSession();
    await queue.call({ method: 'shutDownPageContainer', args: [mode] });
  };

  const event = (raw: NormalizedEvenHubEvent): void => {
    if (exited) return;
    const ev = classifyEvent(raw);
    switch (ev.kind) {
      case 'foreground_exit':
        return forward(raw);
      case 'foreground_enter':
        forward(raw);
        menuOpen = false;
        link.probe();
        if (paused === 'exit') resume();
        return changed();
      case 'system_exit':
      case 'abnormal_exit':
        forward(raw);
        queue.invalidateSession();
        return pause('exit', reaper.reap(reapsOn(ev.kind) ?? 'system_exit'));
      case 'audio':
        if (capture.owner) return capture.push(raw.audioEvent ?? {});
        if (online && !paused) {
          const split = splitSdkEvent(raw, 0);
          send(split.control as EdgeToHost);
          if (split.mic) link.sendBinary(split.mic);
        }
        return;
      case 'imu':
        if (!paused) forward(raw);
        return;
      default:
        break;
    }
    if (paused === 'case') return;
    if (TOUCH.has(ev.kind)) {
      link.probe();
      if (paused === 'exit') return resume();
    }
    if (ev.kind === 'menu') {
      const action = systemMenuAction(ev.menuItemId);
      if (action) return menu(action);
      menuOpen = false;
      if (overlay.kind === 'none') forward(raw);
      return changed();
    }
    if (ev.kind === 'long_press') {
      menuOpen = true;
      if (overlay.kind === 'none') forward(raw);
      return changed();
    }
    if (ev.kind === 'long_press_release') {
      menuOpen = false;
      if (overlay.kind === 'none') forward(raw);
      changed();
      return;
    }
    if (menuOpen) {
      if (ev.kind === 'double_tap') {
        menuOpen = false;
        changed();
      }
      return;
    }
    if (ev.containerName?.startsWith(L0_PREFIX) && ev.containerName !== overlayName() && !(overlay.kind === 'chat' && overlay.phase === 'C3' && ev.containerName === NAMES.C3T)) return;
    if (!queue.accept(ev)) return;
    if (overlay.kind === 'chat') return chatGesture(overlay, ev);
    if (overlay.kind === 'offline') {
      if (ev.kind === 'double_tap') {
        if (tts) sink.stop();
        show(NONE);
      }
      return;
    }
    if (overlay.kind === 'toast') show(NONE);
    if (tts && ev.kind === 'double_tap') {
      stopTts();
      if (isBlankPage(queue.shadow?.page)) return;
    }
    if (!online) {
      if (ev.kind === 'double_tap' && isBlankPage(queue.shadow?.page)) show({ kind: 'offline' });
      return;
    }
    forward(raw);
  };

  const status = (s: DeviceStatusJson): void => {
    if (exited) return;
    if (online) send({ t: 'sdk.status', status: s });
    if (s.isInCase === true) {
      if (paused !== 'case') pause('case', reaper.reap('in_case'));
      return;
    }
    if (s.isInCase === false && s.connectType !== 'disconnected' && s.connectType !== 'none') resume();
  };

  const host = (msg: HostToEdge): void => {
    if (exited) return;
    switch (msg.t) {
      case 'welcome':
        return hostUp(msg);
      case 'denied':
        return changed();
      case 'rpc.call':
        return runBatch(msg);
      case 'chat.state':
        return onChatState(msg);
      case 'history.state':
        history = msg.entries;
        return changed();
      case 'system.status':
        safeMode = msg.safeMode;
        customized = msg.customized;
        return changed();
      case 'offline.sync':
        return spawn(offline.sync(msg));
      case 'tts.control':
        if (paused && msg.action === 'start') return;
        return sink.control(msg);
      case 'toast':
        if (paused || overlay.kind === 'chat' || overlay.kind === 'offline') return;
        clearToast();
        overlay = NONE;
        show({ kind: 'toast', text: msg.text });
        toastTimer = clock.setTimeout(() => {
          toastTimer = null;
          if (overlay.kind === 'toast') show(NONE);
        }, Math.max(0, msg.ms));
        return;
      case 'edge.custom':
        if (msg.topic === 'tts.speak') {
          const text = (msg.data as { text?: unknown } | null)?.text;
          if (!paused && typeof text === 'string') sink.speak(text);
          return;
        }
        if (msg.topic === 'mic.config') {
          const data = (msg.data ?? {}) as { codec?: unknown; vad?: unknown };
          capture.configure({
            ...(data.codec === 'pcm16' || data.codec === 'adpcm4' ? { codec: data.codec } : {}),
            ...(typeof data.vad === 'boolean' ? { vad: data.vad } : {}),
          });
          return;
        }
        deps.onCustom?.(msg.topic, msg.data);
        return;
      case 'edge.bundle':
        deps.onCustom?.('edge.bundle', msg);
        return;
    }
  };

  const binary = (bytes: Uint8Array): void => {
    if (exited) return;
    const decoded = decodeBinary(bytes);
    if (!decoded.ok) return;
    const f = decoded.frame;
    if (f.kind === StreamKind.Tts) {
      if (!paused) sink.frame(f);
      return;
    }
    if (f.kind === StreamKind.Image) {
      spawn(queue.user({ method: 'updateImageRawData', args: [{ containerID: f.containerID, imageData: f.payload }] }));
      return;
    }
    deps.onCustom?.('asset', f);
  };

  return {
    async boot() {
      const page: PageJson = { ...BLANK_PAGE };
      const menu = menuObject();
      if (menu) page['menuObject'] = menu;
      await queue.user({ method: 'createStartUpPageContainer', args: [{ containerTotalNum: 1, ...page }] });
      changed();
    },
    event,
    status,
    host,
    binary,
    linkState(state) {
      linkState = state;
      if (state !== 'online') hostDown();
      changed();
    },
    menu: (action) => menu(action),
    exit,
    chatText(text) {
      if (send({ t: 'chat.text', text })) reply = '';
      changed();
    },
    talk(source) {
      menu('talk', source);
    },
    requestHistory() {
      send({ t: 'history.list' });
    },
    restoreHistory(ref) {
      send({ t: 'history.restore', ref });
    },
    ttsPlaying(playing) {
      tts = playing;
      changed();
    },
    alarm(a) {
      if (online || paused || exited) return;
      host({ t: 'toast', text: a.text, ms: ALARM_TOAST_MS });
    },
    view: () => ({ overlay, online, linkState, paused, exited, safeMode, customized, systemMenu, menuOpen, tts, history, reply }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async settle() {
      for (let i = 0; i < 20 && pending.size > 0; i++) await Promise.all([...pending]);
      await queue.idle();
    },
    get armedTimers() {
      return (tail === null ? 0 : 1) + (toastTimer === null ? 0 : 1);
    },
  };
}

export interface ShellViewHost {
  readonly shell: SystemShell;
  readonly diagnostics: { enabled: boolean; toJSON(): string };
  readonly initialLink?: LinkSettings | null;
  saveLink(settings: LinkSettings): Promise<void>;
}

type Props = Record<string, string | ((ev: Event) => void)>;

export function mountShellView(doc: Document, host: ShellViewHost): () => void {
  const { shell } = host;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (typeof v === 'function') node.addEventListener(k, v);
      else node.setAttribute(k, v);
    }
    node.append(...children);
    return node;
  };
  const style = el('style', {}, [
    '.a-pill{position:fixed;right:12px;bottom:12px;z-index:2147483646;padding:6px 10px;border-radius:16px;background:#111;color:#fff;font:14px system-ui;touch-action:none;user-select:none}',
    '.a-dot{display:inline-block;width:8px;height:8px;border-radius:4px;margin-left:6px;background:#c33}',
    '.a-dot[data-online="true"]{background:#3c3}',
    '.a-drawer{position:fixed;inset:10% 4% 4% 4%;z-index:2147483647;overflow:auto;background:#fff;color:#111;border-radius:12px;padding:12px;font:14px system-ui;box-shadow:0 4px 24px #0006}',
    '.a-drawer section{margin-bottom:12px}.a-drawer input,.a-drawer select{width:100%;box-sizing:border-box;margin:2px 0}',
  ].join(''));
  const dot = el('span', { class: 'a-dot' });
  const drawer = el('div', { class: 'a-drawer', ...(host.initialLink ? { hidden: '' } : {}) });
  const pill = el('div', { class: 'a-pill', role: 'button', 'aria-label': 'Almighty system drawer' }, '[\u2200]', dot);

  let dragged = false;
  let start: { x: number; y: number; left: number; top: number } | null = null;
  pill.addEventListener('pointerdown', (ev) => {
    const r = pill.getBoundingClientRect();
    start = { x: ev.clientX, y: ev.clientY, left: r.left, top: r.top };
    dragged = false;
  });
  pill.addEventListener('pointermove', (ev) => {
    if (!start) return;
    const dx = ev.clientX - start.x;
    const dy = ev.clientY - start.y;
    if (!dragged && Math.hypot(dx, dy) < 6) return;
    dragged = true;
    Object.assign(pill.style, { left: `${start.left + dx}px`, top: `${start.top + dy}px`, right: 'auto', bottom: 'auto' });
  });
  pill.addEventListener('pointerup', () => {
    start = null;
    if (!dragged) drawer.hidden = !drawer.hidden;
  });

  const reply = el('pre', { style: 'white-space:pre-wrap' });
  const input = el('input', { placeholder: 'Message the agent' });
  const chat = el(
    'section',
    {},
    el('h3', {}, 'Chat'),
    reply,
    input,
    el('button', { click: () => { if (input.value.trim()) shell.chatText(input.value.trim()); input.value = ''; } }, 'Send'),
    el('button', { click: () => shell.talk('glasses') }, 'Glasses mic'),
    el('button', { click: () => shell.talk('phone') }, 'Phone mic'),
  );
  const historyList = el('ul');
  const historySection = el('section', {}, el('h3', {}, 'History'), el('button', { click: () => shell.requestHistory() }, 'Load'), historyList);
  const statusLine = el('div', { style: 'font-size:12px;margin-bottom:4px' });
  const mode = el('select', {}, el('option', { value: 'direct' }, 'Direct'), el('option', { value: 'relay' }, 'Relay'));
  const url = el('input', { placeholder: 'host:port' });
  const pairing = el('input', { placeholder: 'pairing code' });
  const token = el('input', { placeholder: 'Token', type: 'password' });
  const syncMode = (): void => {
    const isRelay = mode.value === 'relay';
    url.hidden = isRelay;
    pairing.hidden = !isRelay;
  };
  mode.addEventListener('change', syncMode);
  if (host.initialLink) {
    mode.value = host.initialLink.mode;
    token.value = host.initialLink.token;
    if (host.initialLink.mode === 'direct') url.value = host.initialLink.url;
    else pairing.value = host.initialLink.pairing;
  }
  syncMode();
  const linkSection = el(
    'section',
    {},
    el('h3', {}, 'Host'),
    statusLine,
    mode,
    url,
    pairing,
    token,
    el('button', {
      click: () =>
        void host.saveLink(mode.value === 'relay' ? { mode: 'relay', pairing: pairing.value.trim(), token: token.value.trim() } : { mode: 'direct', url: url.value.trim(), token: token.value.trim() }),
    }, 'Save and connect'),
  );
  const diag = el('input', { type: 'checkbox', change: () => (host.diagnostics.enabled = diag.checked) });
  const diagSection = el(
    'section',
    {},
    el('h3', {}, 'Diagnostics'),
    el('label', {}, diag, ' Record diagnostics'),
    el('button', { click: () => void (globalThis.navigator as Navigator | undefined)?.clipboard?.writeText(host.diagnostics.toJSON()) }, 'Copy JSON'),
    el('button', { click: () => void shell.exit(1) }, 'Exit glasses display'),
  );
  drawer.append(chat, historySection, linkSection, diagSection);

  const render = (): void => {
    const v = shell.view();
    dot.dataset['online'] = String(v.online);
    statusLine.textContent = `Status: ${v.linkState}`;
    reply.textContent = v.reply;
    historyList.replaceChildren(
      ...v.history.map((h) => el('li', {}, `${h.current ? '\u2022 ' : ''}${h.subject} `, el('button', { click: () => shell.restoreHistory(h.sha) }, 'Restore'))),
    );
  };
  const off = shell.subscribe(render);
  render();
  doc.body.append(style, pill, drawer);
  return () => {
    off();
    style.remove();
    pill.remove();
    drawer.remove();
  };
}
