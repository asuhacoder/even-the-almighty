import { HARDWARE_LIMITS } from '@almighty/sdk-spec';
import { hashGray4 } from './gray4.ts';
import type { InputEvent } from './input.ts';
import { systemClock, type Clock } from './power.ts';
import type { PageSpec, Screen } from './types.ts';

export const BLANK_PAGE: PageSpec = {
  textObject: [
    {
      xPosition: 0,
      yPosition: 0,
      width: HARDWARE_LIMITS.displayWidth,
      height: HARDWARE_LIMITS.displayHeight,
      containerID: 1,
      containerName: 'idle',
      content: ' ',
      isEventCapture: 1,
    },
  ],
};

export type SwipeDirection = 'up' | 'down';

export type RouterState = 'blank' | 'root' | 'sub';

export interface RouteContext {
  readonly nav: Nav;
  readonly depth: number;
}

export interface Route {
  readonly id: string;
  render(ctx: RouteContext): Screen | PageSpec;
  onTap?(ev: InputEvent, nav: Nav): void;
  onSwipe?(dir: SwipeDirection, ev: InputEvent, nav: Nav): void;
  onEnter?(nav: Nav): void;
  onLeave?(nav: Nav): void;
}

export interface Nav {
  push(route: Route): void;
  pop(): void;
  replace(route: Route): void;
  home(): void;
  hide(): void;
  readonly depth: number;
  readonly current: Route | null;
}

export interface StackRouterOptions {
  readonly root: Route;
  readonly starter?: Route;
  readonly customized?: boolean | (() => boolean);
  readonly blank?: Route;
  readonly render: (screen: Screen) => void;
  readonly clock?: Clock;
  readonly toggleDebounceMs?: number;
  readonly onBlankTap?: (ev: InputEvent, nav: Nav) => void;
  readonly onBlankSwipe?: (dir: SwipeDirection, ev: InputEvent, nav: Nav) => void;
}

export interface StackRouter {
  handle(ev: InputEvent): boolean;
  rerender(force?: boolean): void;
  readonly state: RouterState;
  readonly nav: Nav;
}

const toScreen = (value: Screen | PageSpec): Screen => ('page' in value ? (value as Screen) : { page: value as PageSpec });

function screenKey(screen: Screen): string {
  const images = [...(screen.images ?? new Map())].map(([id, img]) => `${id}=${hashGray4(img)}`).sort();
  return `${JSON.stringify(screen.page)}|${images.join(',')}`;
}

export function createStackRouter(options: StackRouterOptions): StackRouter {
  const { root, starter, blank, render, clock = systemClock, toggleDebounceMs = 350, onBlankTap, onBlankSwipe } = options;
  const stack: Route[] = [];
  let lastToggle = -Infinity;
  let lastKey: string | null = null;
  let batching = 0;
  let dirty = false;

  const isCustomized = (): boolean =>
    typeof options.customized === 'function' ? options.customized() : options.customized ?? false;

  const homeRoute = (): Route => (starter && !isCustomized() ? starter : root);

  const flush = (): void => {
    dirty = false;
    const top = stack[stack.length - 1];
    const screen = top ? toScreen(top.render({ nav, depth: stack.length })) : blank ? toScreen(blank.render({ nav, depth: 0 })) : { page: BLANK_PAGE };
    const key = screenKey(screen);
    if (key === lastKey) return;
    lastKey = key;
    render(screen);
  };

  const changed = (): void => {
    dirty = true;
    if (batching === 0) flush();
  };

  const remove = (): void => {
    const route = stack.pop();
    route?.onLeave?.(nav);
  };

  const add = (route: Route): void => {
    stack.push(route);
    route.onEnter?.(nav);
  };

  const nav: Nav = {
    push(route) {
      add(route);
      changed();
    },
    pop() {
      if (stack.length === 0) return;
      remove();
      changed();
    },
    replace(route) {
      if (stack.length > 0) remove();
      add(route);
      changed();
    },
    home() {
      while (stack.length > 1) remove();
      if (stack.length === 0) add(homeRoute());
      changed();
    },
    hide() {
      while (stack.length > 0) remove();
      changed();
    },
    get depth() {
      return stack.length;
    },
    get current() {
      return stack[stack.length - 1] ?? null;
    },
  };

  const toggle = (action: () => void): boolean => {
    const now = clock.now();
    if (now - lastToggle < toggleDebounceMs) return true;
    lastToggle = now;
    action();
    return true;
  };

  const dispatch = (ev: InputEvent): boolean => {
    const top = stack[stack.length - 1];
    const swipe: SwipeDirection | null = ev.kind === 'swipe_up' ? 'up' : ev.kind === 'swipe_down' ? 'down' : null;
    if (ev.kind === 'double_tap') {
      if (stack.length === 0) return toggle(() => nav.home());
      if (stack.length === 1) return toggle(() => nav.hide());
      nav.pop();
      return true;
    }
    if (ev.kind === 'tap') {
      if (!top) {
        onBlankTap?.(ev, nav);
        return onBlankTap !== undefined;
      }
      top.onTap?.(ev, nav);
      return top.onTap !== undefined;
    }
    if (swipe) {
      if (!top) {
        onBlankSwipe?.(swipe, ev, nav);
        return onBlankSwipe !== undefined;
      }
      top.onSwipe?.(swipe, ev, nav);
      return top.onSwipe !== undefined;
    }
    return false;
  };

  return {
    handle(ev) {
      batching++;
      try {
        return dispatch(ev);
      } finally {
        batching--;
        if (batching === 0 && dirty) flush();
      }
    },
    rerender(force = false) {
      if (force) lastKey = null;
      flush();
    },
    get state() {
      return stack.length === 0 ? 'blank' : stack.length === 1 ? 'root' : 'sub';
    },
    nav,
  };
}
