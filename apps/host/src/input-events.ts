import { EventSourceType, OsEventTypeList } from '@almighty/sdk-spec';
import type { SimulatedInput } from './runtime-types.ts';

type Gesture = 'tap' | 'double_tap' | 'swipe_up' | 'swipe_down' | 'long_press' | 'long_press_release';

const EVENT_TYPE: Readonly<Record<Gesture, number>> = {
  tap: OsEventTypeList.CLICK_EVENT,
  double_tap: OsEventTypeList.DOUBLE_CLICK_EVENT,
  swipe_up: OsEventTypeList.SCROLL_TOP_EVENT,
  swipe_down: OsEventTypeList.SCROLL_BOTTOM_EVENT,
  long_press: OsEventTypeList.LONG_PRESS_EVENT,
  long_press_release: OsEventTypeList.LONG_PRESS_RELEASE_EVENT,
};

const SOURCE = {
  right: EventSourceType.TOUCH_EVENT_FROM_GLASSES_R,
  ring: EventSourceType.TOUCH_EVENT_FROM_RING,
  left: EventSourceType.TOUCH_EVENT_FROM_GLASSES_L,
} as const;

export function simulatedEvent(input: Exclude<SimulatedInput, { kind: 'status' }>): Record<string, unknown> {
  switch (input.kind) {
    case 'raw':
      return input.event;
    case 'menu':
      return { menuItemClickEvent: { itemID: input.itemId } };
    default: {
      const eventType = EVENT_TYPE[input.kind];
      if (input.index !== undefined) return { listEvent: { eventType, currentSelectItemIndex: input.index } };
      return { sysEvent: { eventType, eventSource: SOURCE[input.source ?? 'right'] } };
    }
  }
}
