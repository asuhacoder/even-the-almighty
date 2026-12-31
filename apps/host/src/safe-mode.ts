import { HARDWARE_LIMITS as L } from '@almighty/sdk-spec';
import { createStackRouter, type Clock, type InputEvent, type Route, type Screen, type StackRouter } from '@almighty/stdlib';

export const RESCUE_TEXT = [
  'Safe Mode',
  '',
  'The app stopped and no earlier version runs.',
  'Tap: talk to the AI to fix it.',
  'Menu: Talk to AI, Undo, Exit App.',
  'Double-tap: hide this card.',
].join('\n');

export interface SafeModeOptions {
  readonly render: (screen: Screen) => void;
  readonly talk: () => void;
  readonly clock: Clock;
}

export interface SafeMode {
  handle(ev: InputEvent): boolean;
  readonly state: StackRouter['state'];
  readonly screen: Screen | null;
}

export function createSafeMode(opts: SafeModeOptions): SafeMode {
  const rescue: Route = {
    id: 'rescue',
    render: () => ({
      textObject: [
        { containerID: 1, containerName: 'rescue', xPosition: 0, yPosition: 0, width: L.displayWidth, height: L.displayHeight, paddingLength: 12, content: RESCUE_TEXT, isEventCapture: 1 },
      ],
    }),
    onTap: () => opts.talk(),
  };
  let screen: Screen | null = null;
  const render = (next: Screen): void => {
    screen = next;
    opts.render(next);
  };
  const router = createStackRouter({ root: rescue, render, clock: opts.clock });
  router.rerender(true);
  return {
    handle: (ev) => router.handle(ev),
    get state() {
      return router.state;
    },
    get screen() {
      return screen;
    },
  };
}
