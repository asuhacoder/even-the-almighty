import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLANK_PAGE, classifyEvent, composeSystemMenu, createManualClock, createStackRouter, exploreG2, G2_INITIAL_STATE, G2_INPUTS, stepG2, SYSTEM_MENU_IDS, type BaseScreen, type G2Input, type G2State, type ManualClock, type PageSpec, type Route, type StackRouter } from '@almighty/stdlib';
import { StreamKind, TtsFormat, encodeBinary, encodeControl, decodeControl, type EdgeToHost, type HostToEdge } from '@almighty/wire';
import { type PageJson } from '../src/bridge-queue.ts';
import { pageHash } from '@almighty/stdlib';
import { LINK_KEY, boot, type Edge } from '../src/main.ts';
import {
  FakeAudioContext,
  containerNames,
  createFakeBridge,
  createFakeEvents,
  createFakeNet,
  createFakeSpeech,
  doubleTap,
  drain,
  lifecycle,
  longPress,
  menuClick,
  swipeDown,
  swipeUp,
  tap,
  type FakeBridge,
  type FakeEvents,
  type FakeNet,
  type ServerConn,
} from './harness.ts';

test('exploreG2 reaches 1277 states over 25540 transitions with every invariant holding', () => {
  const result = exploreG2();
  assert.equal(result.reachableStates, 1277);
  assert.equal(result.checkedTransitions, 25540);
  assert.equal(result.invariants.length, 7);
});

const textPage = (name: string): PageSpec => ({
  textObject: [{ xPosition: 0, yPosition: 0, width: 576, height: 288, containerID: 1, containerName: name, content: name, isEventCapture: 1 }],
});

interface ModelHost {
  customized: boolean;
  hasLastGood: boolean;
  safeMode: boolean;
  safeCard: boolean;
  chat: 'idle' | 'listening' | 'transcribing' | 'confirm' | 'thinking';
  bgThinking: boolean;
  conn: ServerConn | null;
  router: StackRouter;
  up(): void;
  down(): void;
  send(msg: HostToEdge): void;
  push(): void;
  status(): void;
}

function createModelHost(net: FakeNet, clock: ManualClock): ModelHost {
  let routerPage: PageSpec = BLANK_PAGE;
  let committed: PageJson | null = null;
  const sub: Route = { id: 'sub', render: () => textPage('sub') };
  const root: Route = { id: 'root', render: () => textPage('root'), onTap: (_ev, nav) => nav.push(sub) };
  const starter: Route = { id: 'starter', render: () => textPage('starter'), onTap: () => startVoiceChat() };
  const host: ModelHost = {
    customized: false,
    hasLastGood: false,
    safeMode: false,
    safeCard: false,
    chat: 'idle',
    bgThinking: false,
    conn: null,
    router: undefined as unknown as StackRouter,
    up() {
      net.handler = accept;
    },
    down() {
      net.handler = null;
      host.conn?.close();
      host.conn = null;
      host.chat = 'idle';
      host.bgThinking = false;
    },
    send(msg) {
      host.conn?.send(encodeControl(msg));
    },
    push() {
      const base = host.safeMode ? (host.safeCard ? textPage('safe-card') : BLANK_PAGE) : routerPage;
      const page: PageJson = { containerTotalNum: 1, ...base };
      const menu = composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: host.safeMode });
      if (menu) page['menuObject'] = menu;
      if (committed && pageHash(committed) === pageHash(page)) return;
      committed = page;
      host.send({ t: 'rpc.call', id: 1, calls: [{ method: 'rebuildPageContainer', args: [page] }], expectReply: false });
    },
    status() {
      host.send({ t: 'system.status', safeMode: host.safeMode, customized: host.customized, probation: false });
    },
  };
  const startVoiceChat = (): void => {
    host.chat = 'listening';
    host.send({ t: 'chat.state', phase: 'listening' });
  };
  host.router = createStackRouter({
    root,
    starter,
    customized: () => host.customized,
    clock,
    render: (screen) => {
      routerPage = screen.page;
      host.push();
    },
  });
  const onMessage = (msg: EdgeToHost, conn: ServerConn): void => {
    switch (msg.t) {
      case 'hello':
        if (msg.launchSource) {
          host.router.nav.hide();
          host.safeMode = false;
          host.safeCard = false;
          host.chat = 'idle';
          host.bgThinking = false;
          host.push();
        }
        conn.send(encodeControl({ t: 'welcome', v: 1, sessionId: 's', keepaliveSec: 90, systemMenu: 'auto', safeMode: host.safeMode, customized: host.customized, hostVersion: 'model' }));
        host.conn = conn;
        if (!committed) host.push();
        else if (msg.pageHash !== pageHash(committed)) host.send({ t: 'rpc.call', id: 1, calls: [{ method: 'rebuildPageContainer', args: [committed] }], expectReply: false });
        return;
      case 'sdk.event': {
        const ev = classifyEvent(msg.event);
        if (host.safeMode) {
          if (ev.kind === 'double_tap') {
            host.safeCard = !host.safeCard;
            host.push();
          } else if (ev.kind === 'tap' && host.safeCard) startVoiceChat();
          return;
        }
        host.router.handle(ev);
        return;
      }
      case 'sdk.status':
        if (msg.status.isInCase === true && !host.safeMode && host.router.state === 'root' && !host.customized) host.router.nav.hide();
        return;
      case 'chat.start':
        host.chat = 'listening';
        return;
      case 'chat.stop':
        host.chat = 'transcribing';
        return;
      case 'chat.cancel':
        host.chat = 'idle';
        host.bgThinking = false;
        return;
      case 'chat.confirm':
        host.chat = msg.action === 'send' ? 'thinking' : 'listening';
        return;
      case 'chat.background':
        host.chat = 'idle';
        host.bgThinking = true;
        return;
      case 'history.restore':
        host.customized = host.hasLastGood;
        host.safeMode = false;
        host.safeCard = false;
        host.chat = 'idle';
        host.bgThinking = false;
        host.router.nav.hide();
        if (host.customized) host.router.nav.home();
        host.push();
        host.status();
        return;
      default:
        return;
    }
  };
  function accept(conn: ServerConn): void {
    conn.onMessage = (data) => {
      if (typeof data !== 'string') return;
      const decoded = decodeControl(data);
      if (decoded.ok) onMessage(decoded.msg as EdgeToHost, conn);
    };
    conn.onClose = () => {
      if (host.conn === conn) {
        host.conn = null;
        host.chat = 'idle';
        host.bgThinking = false;
      }
    };
  }
  return host;
}

interface System {
  readonly host: ModelHost;
  readonly clock: ManualClock;
  fake: FakeBridge;
  edge: Edge;
  events: FakeEvents;
  apply(input: G2Input, before: G2State): Promise<void>;
  settle(): Promise<void>;
}

const LINK = JSON.stringify({ mode: 'direct', url: 'ws://192.0.2.10:7777/edge', token: 'secret-token' });

async function bootEdge(net: FakeNet, clock: ManualClock, storage: ReadonlyMap<string, string>): Promise<{ fake: FakeBridge; edge: Edge; events: FakeEvents }> {
  const fake = createFakeBridge({ launchSource: 'appMenu', storage });
  const events = createFakeEvents();
  FakeAudioContext.last = null;
  const edge = await boot({ bridge: fake.bridge, clock, WebSocket: net.WebSocket, events, isVisible: () => true, AudioContext: FakeAudioContext, speech: createFakeSpeech() });
  return { fake, edge, events };
}

async function createSystem(): Promise<System> {
  const net = createFakeNet();
  const clock = createManualClock(0);
  const host = createModelHost(net, clock);
  host.up();
  let { fake, edge, events } = await bootEdge(net, clock, new Map([[LINK_KEY, LINK]]));
  let ctx = FakeAudioContext.last as FakeAudioContext | null;
  const settle = async (): Promise<void> => {
    let last = '';
    for (let i = 0; i < 10; i++) {
      await sys.edge.settle();
      await drain(12);
      const mark = `${sys.fake.calls.length}/${net.clientFrames}/${net.attempts}/${host.conn ? 1 : 0}`;
      if (mark === last) return;
      last = mark;
    }
  };
  const gesture = async (...raws: unknown[]): Promise<void> => {
    clock.advance(500);
    for (const raw of raws) {
      sys.fake.event(raw);
      await settle();
    }
  };
  const pcm = (seq: number): Uint8Array =>
    encodeBinary({ kind: StreamKind.Tts, streamId: 1, seq, format: TtsFormat.PcmS16le, sampleRate: 16000, final: false, payload: new Uint8Array(320) });
  const sys: System = {
    host,
    clock,
    fake,
    edge,
    events,
    settle,
    async apply(input, before) {
      switch (input) {
        case 'tap':
          await gesture(tap());
          break;
        case 'double_tap':
          await gesture(doubleTap());
          break;
        case 'swipe_up':
          await gesture(swipeUp());
          break;
        case 'swipe_down':
          await gesture(swipeDown());
          break;
        case 'tap_long_press':
          await gesture(longPress(), lifecycle(5));
          break;
        case 'menu_ai_chat':
          if (before.osMenuOpen) await gesture(menuClick(SYSTEM_MENU_IDS.talk));
          break;
        case 'menu_undo':
          if (before.osMenuOpen) await gesture(menuClick(SYSTEM_MENU_IDS.undo));
          break;
        case 'menu_exit_app':
          if (before.osMenuOpen) await gesture(menuClick(SYSTEM_MENU_IDS.exit));
          break;
        case 'confirm_retry_voice':
          await gesture(tap(1, '\u2200c3'));
          break;
        case 'os_overlay_dismiss':
          await gesture(lifecycle(4));
          break;
        case 'stt_ready_confirm':
          if (host.chat === 'transcribing') host.chat = 'confirm';
          host.send({ t: 'chat.state', phase: 'confirm', transcript: 'hello' });
          break;
        case 'acp_done_swap': {
          if (!host.conn || (host.chat !== 'thinking' && !host.bgThinking)) break;
          const inC4 = host.chat === 'thinking';
          const inOverlay = host.chat !== 'idle';
          host.customized = true;
          host.hasLastGood = true;
          const wasSafe = host.safeMode;
          host.safeMode = false;
          host.safeCard = false;
          const state = host.router.state;
          if (wasSafe || (state === 'root' && host.router.nav.current?.id === 'starter')) {
            host.router.nav.hide();
            host.router.nav.home();
          } else if (state === 'sub' && inOverlay) host.router.nav.home();
          host.push();
          host.status();
          host.send({ t: 'chat.state', phase: 'done', text: 'done', ...(inC4 ? {} : { background: true }) });
          host.chat = 'idle';
          host.bgThinking = false;
          break;
        }
        case 'tts_start':
          host.send({ t: 'tts.control', action: 'start', streamId: 1, format: TtsFormat.PcmS16le, sampleRate: 16000 });
          host.conn?.send(pcm(0));
          break;
        case 'tts_end':
          host.send({ t: 'tts.control', action: 'end', streamId: 1 });
          await settle();
          ctx?.finish();
          break;
        case 'userland_crash':
          if (host.hasLastGood) {
            host.customized = true;
            host.safeMode = false;
            host.safeCard = false;
            host.router.nav.hide();
            host.router.nav.home();
          } else {
            host.customized = false;
            host.safeMode = true;
            host.safeCard = true;
            host.router.nav.hide();
          }
          host.push();
          host.status();
          break;
        case 'host_down':
          host.down();
          break;
        case 'host_up':
          host.up();
          sys.events.dispatch('online');
          break;
        case 'case_in':
          sys.fake.status({ sn: 'g2', connectType: 'connected', isInCase: true });
          break;
        case 'wear_resume':
          sys.fake.status({ sn: 'g2', connectType: 'connected', isInCase: false, isWearing: true });
          break;
        case 'relaunch_app':
          if (before.base === 'S_EXITED') {
            const storage = new Map(sys.fake.storage);
            sys.edge.dispose();
            await settle();
            ({ fake, edge, events } = await bootEdge(net, clock, storage));
            sys.fake = fake;
            sys.edge = edge;
            sys.events = events;
            ctx = FakeAudioContext.last;
          }
          break;
      }
      await settle();
      clock.advance(450);
      await settle();
      ctx = FakeAudioContext.last ?? ctx;
    },
  };
  await settle();
  return sys;
}

type BaseClass = 'blank' | 'starter-or-root' | 'sub' | 'offline' | 'safe' | 'paused' | 'exited';

interface Projection {
  readonly base: BaseClass;
  readonly chat: G2State['chat'];
  readonly mic: boolean;
  readonly tts: boolean;
}

const CLASS: Readonly<Record<BaseScreen, BaseClass>> = {
  S0_BLANK_IDLE: 'blank',
  S0_STARTER_CARD: 'starter-or-root',
  S1_USER_ROOT: 'starter-or-root',
  S2_USER_SUB: 'sub',
  S_OFFLINE_CACHE: 'offline',
  S_SAFE_IDLE: 'safe',
  S_SAFE_CARD: 'safe',
  S_PAUSED_AWAY: 'paused',
  S_EXITED: 'exited',
};

function modelProjection(s: G2State): Projection {
  const base = s.chat === 'NONE' || s.base === 'S_PAUSED_AWAY' || s.base === 'S_EXITED' ? s.base : closeTargetOf(s);
  return { base: CLASS[base], chat: s.chat, mic: s.mic, tts: s.tts };
}

const CHAT_BY_NAME: Readonly<Record<string, G2State['chat']>> = {
  '\u2200c1': 'C1_LISTENING',
  '\u2200c2': 'C2_TRANSCRIBING',
  '\u2200c3t': 'C3_CONFIRM',
  '\u2200c4': 'C4_THINKING',
  '\u2200c5': 'C5_DONE',
};

function realProjection(sys: System): Projection {
  const view = sys.edge.shell.view();
  const screen = containerNames(sys.fake.screen);
  const mic = sys.fake.mic !== false;
  const tts = (FakeAudioContext.last?.active.size ?? 0) > 0;
  if (view.exited) return { base: 'exited', chat: 'NONE', mic, tts };
  if (view.paused === 'case') return { base: 'paused', chat: 'NONE', mic, tts };
  const chat = CHAT_BY_NAME[screen[0] ?? ''] ?? 'NONE';
  const underOffline = view.overlay.kind === 'offline' || (view.overlay.kind === 'chat' && view.overlay.back === 'offline');
  const shadowName = containerNames(sys.edge.queue.shadow?.page)[0] ?? 'idle';
  const fromShadow: BaseClass =
    shadowName === 'idle' ? (view.safeMode ? 'safe' : 'blank') : shadowName === 'safe-card' ? 'safe' : shadowName === 'sub' ? 'sub' : 'starter-or-root';
  const base: BaseClass = underOffline ? 'offline' : fromShadow;
  if (chat === 'NONE' && !underOffline && view.overlay.kind === 'none') {
    assert.deepEqual(screen, containerNames(sys.edge.queue.shadow?.page), 'with no overlay the glasses show the shadow page');
  }
  return { base, chat, mic, tts };
}

const GESTURES: ReadonlySet<G2Input> = new Set<G2Input>(['tap', 'double_tap', 'swipe_up', 'swipe_down']);
const HOST_PAGES: ReadonlySet<BaseScreen> = new Set<BaseScreen>(['S0_STARTER_CARD', 'S1_USER_ROOT', 'S2_USER_SUB', 'S_SAFE_IDLE', 'S_SAFE_CARD']);

type Step = (s: G2State, input: G2Input) => G2State;

const closeTargetOf = (s: G2State): BaseScreen => (s.returnBase === 'S0_STARTER_CARD' && s.customized ? 'S1_USER_ROOT' : s.returnBase);

const live = (s: G2State): boolean => s.base !== 'S_PAUSED_AWAY' && s.base !== 'S_EXITED';

const DOC_CORRECTIONS = {
  offline_talk_sets_return_base: (s: G2State, input: G2Input): boolean => live(s) && input === 'menu_ai_chat' && s.osMenuOpen && !s.online && s.chat === 'NONE' && s.returnBase !== s.base,
  double_tap_on_sub_silences_tts: (s: G2State, input: G2Input): boolean => live(s) && input === 'double_tap' && s.base === 'S2_USER_SUB' && s.chat === 'NONE' && !s.osMenuOpen && s.tts,
  host_up_clears_offline_return_base: (s: G2State, input: G2Input): boolean => live(s) && input === 'host_up' && stepG2(s, input).returnBase === 'S_OFFLINE_CACHE',
} as const;

type Correction = keyof typeof DOC_CORRECTIONS;

const correctionOf = (s: G2State, input: G2Input): Correction | null =>
  (Object.keys(DOC_CORRECTIONS) as Correction[]).find((k) => DOC_CORRECTIONS[k](s, input)) ?? null;

export function stepDoc(s: G2State, input: G2Input): G2State {
  const next = stepG2(s, input);
  switch (correctionOf(s, input)) {
    case 'offline_talk_sets_return_base':
      return { ...next, returnBase: s.base as G2State['returnBase'] };
    case 'double_tap_on_sub_silences_tts':
      return { ...next, tts: false };
    case 'host_up_clears_offline_return_base':
      return { ...next, returnBase: s.customized ? 'S1_USER_ROOT' : 'S0_BLANK_IDLE' };
    default:
      return next;
  }
}

type Limit = 'offline_gesture_to_host_page' | 'offline_userland_crash';

function limitOf(s: G2State, input: G2Input, step: Step): Limit | null {
  if (!s.online && s.chat === 'NONE' && !s.osMenuOpen && GESTURES.has(input) && HOST_PAGES.has(s.base) && step(s, input).base !== s.base) return 'offline_gesture_to_host_page';
  if (!s.online && input === 'userland_crash' && live(s)) return 'offline_userland_crash';
  return null;
}

const hiddenEffectLost = (s: G2State, input: G2Input): boolean => input === 'case_in' && !s.online && s.base === 'S0_STARTER_CARD';

const keyOf = (s: G2State): string => JSON.stringify(s);

function reachable(step: Step, allow: (s: G2State, input: G2Input) => boolean = () => true): Map<string, { state: G2State; path: G2Input[] }> {
  const paths = new Map<string, { state: G2State; path: G2Input[] }>([[keyOf(G2_INITIAL_STATE), { state: G2_INITIAL_STATE, path: [] }]]);
  const queue: G2State[] = [G2_INITIAL_STATE];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    const { path } = paths.get(keyOf(cur))!;
    for (const input of G2_INPUTS) {
      if (!allow(cur, input)) continue;
      const next = step(cur, input);
      const k = keyOf(next);
      if (paths.has(k)) continue;
      paths.set(k, { state: next, path: [...path, input] });
      queue.push(next);
    }
  }
  return paths;
}

interface BfsReport {
  readonly states: number;
  readonly compared: number;
  readonly skipped: Record<string, number>;
  readonly mismatches: readonly string[];
}

async function conform(step: Step, skip: (s: G2State, input: G2Input) => string | null): Promise<BfsReport> {
  const paths = reachable(step, (s, input) => skip(s, input) === null && !hiddenEffectLost(s, input));
  const skipped: Record<string, number> = {};
  const mismatches: string[] = [];
  let compared = 0;
  for (const { state, path } of paths.values()) {
    let checkedRebuild = false;
    for (const input of G2_INPUTS) {
      const reason = skip(state, input);
      if (reason) {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
        continue;
      }
      const sys = await createSystem();
      let before = G2_INITIAL_STATE;
      for (const p of path) {
        await sys.apply(p, before);
        before = step(before, p);
      }
      if (!checkedRebuild) {
        checkedRebuild = true;
        const got = realProjection(sys);
        const want = modelProjection(state);
        if (JSON.stringify(got) !== JSON.stringify(want)) mismatches.push(`rebuild ${path.join(' > ')}: want ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
      }
      await sys.apply(input, state);
      compared++;
      const got = realProjection(sys);
      const want = modelProjection(step(state, input));
      if (JSON.stringify(got) !== JSON.stringify(want)) mismatches.push(`${[...path, input].join(' > ')}: want ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
      sys.edge.dispose();
    }
  }
  return { states: paths.size, compared, skipped, mismatches };
}

const G2_KEYS: ReadonlySet<string> = new Set(reachable(stepG2).keys());

test('the doc-corrected model changes three stepG2 rules and keeps every invariant', () => {
  const corrected = exploreG2(stepDoc);
  assert.equal(corrected.invariants.length, 7);
  assert.ok([...reachable(stepDoc).keys()].every((k) => G2_KEYS.has(k)), 'every stepDoc state is a stepG2 state');
  console.log(`stepDoc ${JSON.stringify({ reachableStates: corrected.reachableStates, checkedTransitions: corrected.checkedTransitions })}`);
});

test('BFS pass A: the real Edge matches stepG2 exactly wherever stepG2 and the doc agree', { timeout: 600_000 }, async () => {
  const passA = await conform(stepG2, (s, input) => limitOf(s, input, stepG2) ?? correctionOf(s, input));
  console.log(`g2-bfs stepG2 ${JSON.stringify({ states: passA.states, of: G2_KEYS.size, compared: passA.compared, skipped: passA.skipped, mismatches: passA.mismatches.length })}`);
  assert.deepEqual(passA.mismatches.slice(0, 10), []);
});

test('BFS pass B: the real Edge matches the doc-corrected model on every state it reaches', { timeout: 600_000 }, async () => {
  const report = await conform(stepDoc, (s, input) => limitOf(s, input, stepDoc));
  console.log(`g2-bfs stepDoc ${JSON.stringify({ states: report.states, compared: report.compared, skipped: report.skipped, mismatches: report.mismatches.length })}`);
  assert.deepEqual(report.mismatches.slice(0, 10), []);
});
