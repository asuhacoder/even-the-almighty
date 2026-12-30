export type BaseScreen =
  | 'S0_BLANK_IDLE'
  | 'S0_STARTER_CARD'
  | 'S1_USER_ROOT'
  | 'S2_USER_SUB'
  | 'S_OFFLINE_CACHE'
  | 'S_SAFE_IDLE'
  | 'S_SAFE_CARD'
  | 'S_PAUSED_AWAY'
  | 'S_EXITED';

export type ReturnBase = Exclude<BaseScreen, 'S_PAUSED_AWAY' | 'S_EXITED'>;

export type ChatOverlay = 'NONE' | 'C1_LISTENING' | 'C2_TRANSCRIBING' | 'C3_CONFIRM' | 'C4_THINKING' | 'C5_DONE';

export interface G2State {
  readonly base: BaseScreen;
  readonly returnBase: ReturnBase;
  readonly chat: ChatOverlay;
  readonly bgThinking: boolean;
  readonly tts: boolean;
  readonly mic: boolean;
  readonly online: boolean;
  readonly customized: boolean;
  readonly hasLastGood: boolean;
  readonly osMenuOpen: boolean;
}

export const G2_INPUTS = [
  'tap',
  'double_tap',
  'swipe_up',
  'swipe_down',
  'tap_long_press',
  'menu_ai_chat',
  'menu_undo',
  'menu_exit_app',
  'confirm_retry_voice',
  'os_overlay_dismiss',
  'stt_ready_confirm',
  'acp_done_swap',
  'tts_start',
  'tts_end',
  'userland_crash',
  'host_down',
  'host_up',
  'case_in',
  'wear_resume',
  'relaunch_app',
] as const;

export type G2Input = (typeof G2_INPUTS)[number];

export const G2_INITIAL_STATE: G2State = {
  base: 'S0_BLANK_IDLE',
  returnBase: 'S0_BLANK_IDLE',
  chat: 'NONE',
  bgThinking: false,
  tts: false,
  mic: false,
  online: true,
  customized: false,
  hasLastGood: false,
  osMenuOpen: false,
};

export function stepG2(s: G2State, input: G2Input): G2State {
  if (s.base === 'S_EXITED') {
    if (input === 'relaunch_app') {
      return {
        ...s,
        base: 'S0_BLANK_IDLE',
        returnBase: 'S0_BLANK_IDLE',
        chat: 'NONE',
        bgThinking: false,
        tts: false,
        mic: false,
        osMenuOpen: false,
      };
    }
    return s;
  }

  if (input === 'case_in') {
    if (s.base === 'S_PAUSED_AWAY') return s;
    return { ...s, returnBase: s.base, base: 'S_PAUSED_AWAY', chat: 'NONE', mic: false, tts: false, osMenuOpen: false };
  }

  if (s.base === 'S_PAUSED_AWAY') {
    if (input === 'wear_resume') {
      const restored = s.returnBase === 'S0_STARTER_CARD' || s.returnBase === 'S_OFFLINE_CACHE' ? 'S0_BLANK_IDLE' : s.returnBase;
      return { ...s, base: restored };
    }
    if (input === 'host_down') return { ...s, online: false, bgThinking: false };
    if (input === 'host_up') return { ...s, online: true };
    return s;
  }

  if (input === 'host_down') {
    const activeChatAborted = s.chat !== 'NONE' && s.chat !== 'C5_DONE';
    return { ...s, online: false, mic: false, bgThinking: false, chat: activeChatAborted ? 'C5_DONE' : s.chat };
  }
  if (input === 'host_up') {
    const base = s.base === 'S_OFFLINE_CACHE' ? (s.customized ? 'S1_USER_ROOT' : 'S0_BLANK_IDLE') : s.base;
    return { ...s, online: true, base };
  }

  if (input === 'tts_start' && s.online) return { ...s, tts: true };
  if (input === 'tts_end') return { ...s, tts: false };

  if (input === 'userland_crash') {
    if (s.hasLastGood) {
      return { ...s, customized: true, base: 'S1_USER_ROOT', returnBase: 'S1_USER_ROOT', mic: s.chat === 'C1_LISTENING' };
    }
    return { ...s, customized: false, base: 'S_SAFE_CARD', returnBase: 'S_SAFE_CARD', mic: s.chat === 'C1_LISTENING' };
  }

  if (input === 'stt_ready_confirm' && s.chat === 'C2_TRANSCRIBING' && s.online) {
    return { ...s, chat: 'C3_CONFIRM', mic: false };
  }
  if (input === 'acp_done_swap' && s.online && (s.chat === 'C4_THINKING' || s.bgThinking)) {
    const nextBase: ReturnBase =
      s.base === 'S_SAFE_CARD' || s.base === 'S_SAFE_IDLE' || s.base === 'S0_STARTER_CARD' ? 'S1_USER_ROOT' : s.base;
    return {
      ...s,
      customized: true,
      hasLastGood: true,
      bgThinking: false,
      base: nextBase,
      returnBase: nextBase === 'S0_BLANK_IDLE' ? 'S0_BLANK_IDLE' : 'S1_USER_ROOT',
      chat: s.chat === 'C4_THINKING' ? 'C5_DONE' : s.chat,
    };
  }

  if (input === 'tap_long_press') return { ...s, osMenuOpen: true };
  if (s.osMenuOpen) {
    if (input === 'os_overlay_dismiss' || input === 'double_tap') return { ...s, osMenuOpen: false };
    if (input === 'menu_ai_chat') {
      if (!s.online) return { ...s, osMenuOpen: false, chat: 'C5_DONE', mic: false };
      return {
        ...s,
        osMenuOpen: false,
        returnBase: s.chat === 'NONE' ? s.base : s.returnBase,
        chat: 'C1_LISTENING',
        mic: true,
        tts: false,
      };
    }
    if (input === 'menu_undo') {
      if (!s.online) return { ...s, osMenuOpen: false };
      const restoredCustomized = s.hasLastGood;
      return {
        ...s,
        osMenuOpen: false,
        chat: 'NONE',
        mic: false,
        bgThinking: false,
        customized: restoredCustomized,
        base: restoredCustomized ? 'S1_USER_ROOT' : 'S0_BLANK_IDLE',
      };
    }
    if (input === 'menu_exit_app') {
      return { ...s, osMenuOpen: false, chat: 'NONE', bgThinking: false, mic: false, tts: false, base: 'S_EXITED' };
    }
    return s;
  }

  switch (s.chat) {
    case 'NONE':
      break;
    case 'C1_LISTENING':
      if (input === 'tap') return { ...s, chat: 'C2_TRANSCRIBING', mic: false };
      if (input === 'double_tap') return { ...s, chat: 'NONE', mic: false, base: s.returnBase };
      return s;
    case 'C2_TRANSCRIBING':
      if (input === 'double_tap') return { ...s, chat: 'NONE', mic: false, base: s.returnBase };
      return s;
    case 'C3_CONFIRM':
      if (input === 'tap') return { ...s, chat: 'C4_THINKING', mic: false };
      if (input === 'confirm_retry_voice') return { ...s, chat: 'C1_LISTENING', mic: true };
      if (input === 'double_tap') return { ...s, chat: 'NONE', mic: false, base: s.returnBase };
      return s;
    case 'C4_THINKING':
      if (input === 'tap') return { ...s, chat: 'NONE', bgThinking: true, base: s.returnBase };
      if (input === 'double_tap') return { ...s, chat: 'NONE', bgThinking: false, base: s.returnBase };
      return s;
    case 'C5_DONE':
      if (input === 'tap' || input === 'double_tap') {
        const target = s.returnBase === 'S0_STARTER_CARD' && s.customized ? 'S1_USER_ROOT' : s.returnBase;
        return { ...s, chat: 'NONE', base: target };
      }
      return s;
  }

  switch (s.base) {
    case 'S0_BLANK_IDLE':
      if (input === 'double_tap') {
        if (s.tts) return { ...s, tts: false };
        if (!s.online) return { ...s, base: 'S_OFFLINE_CACHE' };
        return { ...s, base: s.customized ? 'S1_USER_ROOT' : 'S0_STARTER_CARD' };
      }
      return s;
    case 'S0_STARTER_CARD':
      if (input === 'double_tap') return { ...s, tts: false, base: 'S0_BLANK_IDLE' };
      if (input === 'tap') {
        if (!s.online) return { ...s, base: 'S_OFFLINE_CACHE' };
        return { ...s, returnBase: 'S0_STARTER_CARD', chat: 'C1_LISTENING', mic: true, tts: false };
      }
      return s;
    case 'S1_USER_ROOT':
      if (input === 'double_tap') return { ...s, tts: false, base: 'S0_BLANK_IDLE' };
      if (input === 'tap') return { ...s, base: 'S2_USER_SUB' };
      return s;
    case 'S2_USER_SUB':
      if (input === 'double_tap') return { ...s, base: 'S1_USER_ROOT' };
      return s;
    case 'S_OFFLINE_CACHE':
      if (input === 'double_tap') return { ...s, tts: false, base: 'S0_BLANK_IDLE' };
      return s;
    case 'S_SAFE_IDLE':
      if (input === 'double_tap') {
        if (s.tts) return { ...s, tts: false };
        return { ...s, base: 'S_SAFE_CARD' };
      }
      return s;
    case 'S_SAFE_CARD':
      if (input === 'double_tap') return { ...s, tts: false, base: 'S_SAFE_IDLE' };
      if (input === 'tap') {
        if (!s.online) return s;
        return { ...s, returnBase: 'S_SAFE_CARD', chat: 'C1_LISTENING', mic: true, tts: false };
      }
      return s;
  }
}

export const G2_INVARIANTS = [
  'no_mic_leak',
  'exited_and_paused_hardware_reap',
  'zero_accidental_exit_on_tap_doubletap_swipe',
  'os_menu_overlay_nondestructive',
  'universal_explicit_app_exit_from_every_state',
  'every_visible_state_returns_to_blank_idle_within_4_double_taps',
  'stock_g2_double_tap_wake_and_hide_toggle_on_blank_idle',
] as const;

const keyOf = (s: G2State): string => JSON.stringify(s);

const sameState = (a: G2State, b: G2State): boolean => keyOf(a) === keyOf(b);

function check(ok: boolean, invariant: (typeof G2_INVARIANTS)[number], detail: string): void {
  if (!ok) throw new Error(`G2 invariant ${invariant} violated: ${detail}`);
}

const isQuietIdle = (s: G2State): boolean =>
  (s.base === 'S0_BLANK_IDLE' || s.base === 'S_SAFE_IDLE') && s.chat === 'NONE' && !s.osMenuOpen && !s.tts;

export function exploreG2(
  step: (s: G2State, input: G2Input) => G2State = stepG2,
): { reachableStates: number; checkedTransitions: number; invariants: string[] } {
  const visited = new Map<string, G2State>([[keyOf(G2_INITIAL_STATE), G2_INITIAL_STATE]]);
  const queue: G2State[] = [G2_INITIAL_STATE];
  let transitions = 0;

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const inp of G2_INPUTS) {
      const next = step(cur, inp);
      transitions++;
      const where = `${keyOf(cur)} --${inp}--> ${keyOf(next)}`;
      check(next.chat === 'C1_LISTENING' || !next.mic, 'no_mic_leak', where);
      if (next.base === 'S_EXITED' || next.base === 'S_PAUSED_AWAY') {
        check(!next.mic && !next.tts, 'exited_and_paused_hardware_reap', where);
      }
      if (cur.base !== 'S_EXITED' && (inp === 'tap' || inp === 'double_tap' || inp === 'swipe_up' || inp === 'swipe_down')) {
        check(next.base !== 'S_EXITED', 'zero_accidental_exit_on_tap_doubletap_swipe', where);
      }
      if (!cur.osMenuOpen && cur.base !== 'S_PAUSED_AWAY' && cur.base !== 'S_EXITED') {
        const closed = step(step(cur, 'tap_long_press'), 'double_tap');
        check(sameState(closed, cur), 'os_menu_overlay_nondestructive', keyOf(cur));
      }
      const k = keyOf(next);
      if (!visited.has(k)) {
        visited.set(k, next);
        queue.push(next);
      }
    }
  }

  for (const s of visited.values()) {
    if (s.base === 'S_PAUSED_AWAY' || s.base === 'S_EXITED') continue;
    const exited = step(step(s, 'tap_long_press'), 'menu_exit_app');
    check(exited.base === 'S_EXITED' && !exited.mic && !exited.tts, 'universal_explicit_app_exit_from_every_state', keyOf(s));

    let cur = s;
    let reached = isQuietIdle(cur);
    for (let i = 0; i < 4 && !reached; i++) {
      cur = step(cur, 'double_tap');
      reached = isQuietIdle(cur);
    }
    check(reached, 'every_visible_state_returns_to_blank_idle_within_4_double_taps', `${keyOf(s)} stuck at ${keyOf(cur)}`);

    if (s.base === 'S0_BLANK_IDLE' && s.chat === 'NONE' && !s.osMenuOpen && !s.tts) {
      const woken = step(s, 'double_tap');
      const hidden = step(woken, 'double_tap');
      check(
        (woken.base === 'S1_USER_ROOT' || woken.base === 'S0_STARTER_CARD' || woken.base === 'S_OFFLINE_CACHE') &&
          hidden.base === 'S0_BLANK_IDLE',
        'stock_g2_double_tap_wake_and_hide_toggle_on_blank_idle',
        keyOf(s),
      );
    }
  }

  return { reachableStates: visited.size, checkedTransitions: transitions, invariants: [...G2_INVARIANTS] };
}
