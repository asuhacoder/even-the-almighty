import { normalizeEvenHubEvent } from '@almighty/sdk-spec';
import { systemClock, type Clock } from './power.ts';

export type InputKind =
  | 'tap'
  | 'double_tap'
  | 'swipe_up'
  | 'swipe_down'
  | 'long_press'
  | 'long_press_release'
  | 'foreground_enter'
  | 'foreground_exit'
  | 'abnormal_exit'
  | 'system_exit'
  | 'imu'
  | 'menu'
  | 'audio'
  | 'unknown';

export type InputSource = 'right' | 'left' | 'ring' | 'unknown';

export interface ImuSample {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface InputEvent {
  readonly kind: InputKind;
  readonly source: InputSource;
  readonly containerID?: number;
  readonly containerName?: string;
  readonly index?: number;
  readonly itemName?: string;
  readonly menuItemId?: number;
  readonly imu?: ImuSample;
  readonly exitReason?: number;
  readonly pcm?: Uint8Array;
  readonly raw: unknown;
}

const KIND_BY_EVENT_TYPE: readonly InputKind[] = [
  'tap',
  'swipe_up',
  'swipe_down',
  'double_tap',
  'foreground_enter',
  'foreground_exit',
  'abnormal_exit',
  'system_exit',
  'imu',
  'long_press',
  'long_press_release',
];

const SOURCE_BY_EVENT_SOURCE: readonly InputSource[] = ['unknown', 'right', 'ring', 'left'];

type Fields = { -readonly [K in keyof InputEvent]?: InputEvent[K] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const kindOf = (eventType: number): InputKind => KIND_BY_EVENT_TYPE[eventType] ?? 'unknown';

function build(kind: InputKind, source: InputSource, raw: unknown, fields: Fields): InputEvent {
  const out: Fields = { kind, source, raw };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out as InputEvent;
}

export function classifyEvent(raw: unknown): InputEvent {
  const ev = normalizeEvenHubEvent(raw);
  if (isRecord(ev.menuItemClickEvent)) {
    return build('menu', 'unknown', raw, { menuItemId: finite(ev.menuItemClickEvent['itemID']) });
  }
  if (isRecord(ev.audioEvent)) {
    const pcm = ev.audioEvent['audioPcm'];
    return build('audio', 'unknown', raw, { pcm: pcm instanceof Uint8Array ? pcm : undefined });
  }
  if (ev.listEvent) {
    const l = ev.listEvent;
    return build(kindOf(l.eventType), 'unknown', raw, {
      containerID: finite(l['containerID']),
      containerName: str(l['containerName']),
      index: l.currentSelectItemIndex,
      itemName: str(l['currentSelectItemName']),
    });
  }
  if (ev.textEvent) {
    const t = ev.textEvent;
    return build(kindOf(t.eventType), 'unknown', raw, {
      containerID: finite(t['containerID']),
      containerName: str(t['containerName']),
    });
  }
  if (ev.sysEvent) {
    const s = ev.sysEvent;
    const imu = s['imuData'];
    return build(kindOf(s.eventType), SOURCE_BY_EVENT_SOURCE[s.eventSource] ?? 'unknown', raw, {
      imu: isRecord(imu) ? { x: finite(imu['x']) ?? 0, y: finite(imu['y']) ?? 0, z: finite(imu['z']) ?? 0 } : undefined,
      exitReason: finite(s['systemExitReasonCode']),
    });
  }
  return build('unknown', 'unknown', raw, {});
}

export type RenderKind = 'create' | 'rebuild' | 'upgrade' | 'image';

export interface InputGuard {
  noteRender(kind: RenderKind): void;
  accept(ev: InputEvent): boolean;
}

const GUARDED: ReadonlySet<InputKind> = new Set<InputKind>(['tap', 'swipe_up', 'swipe_down']);

export function createInputGuard({
  afterRebuildMs = 400,
  afterUpgradeMs = 0,
  swipeGateMs = 0,
  clock = systemClock,
}: { afterRebuildMs?: number; afterUpgradeMs?: number; swipeGateMs?: number; clock?: Clock } = {}): InputGuard {
  let quietUntil = -Infinity;
  let lastSwipe = -Infinity;
  return {
    noteRender(kind) {
      const ms = kind === 'create' || kind === 'rebuild' ? afterRebuildMs : afterUpgradeMs;
      quietUntil = Math.max(quietUntil, clock.now() + ms);
    },
    accept(ev) {
      if (!GUARDED.has(ev.kind)) return true;
      const now = clock.now();
      if (now < quietUntil) return false;
      if (ev.kind === 'tap') return true;
      if (now - lastSwipe < swipeGateMs) return false;
      lastSwipe = now;
      return true;
    },
  };
}

export function bySource(sources: readonly InputSource[]): (ev: InputEvent) => boolean {
  const allowed = new Set(sources);
  return (ev) => ev.source === 'unknown' || allowed.has(ev.source);
}

export type HeadGesture = 'nod' | 'shake';

export interface HeadGestureDetector {
  push(ev: InputEvent): HeadGesture | null;
  reset(): void;
}

type Axis = 'x' | 'y' | 'z';

export function createHeadGestureDetector({
  clock = systemClock,
  nodAxis = 'x',
  shakeAxis = 'y',
  threshold = 0.5,
  windowMs = 800,
  cooldownMs = 1000,
  smoothing = 0.1,
}: {
  clock?: Clock;
  nodAxis?: Axis;
  shakeAxis?: Axis;
  threshold?: number;
  windowMs?: number;
  cooldownMs?: number;
  smoothing?: number;
} = {}): HeadGestureDetector {
  let baseline: ImuSample | null = null;
  let cooldownUntil = -Infinity;
  const peaks: Record<HeadGesture, { sign: number; at: number } | null> = { nod: null, shake: null };

  const reset = (): void => {
    baseline = null;
    peaks.nod = null;
    peaks.shake = null;
  };

  return {
    reset,
    push(ev) {
      if (ev.kind !== 'imu' || !ev.imu) return null;
      const now = clock.now();
      const sample = ev.imu;
      if (!baseline) {
        baseline = sample;
        return null;
      }
      const dNod = sample[nodAxis] - baseline[nodAxis];
      const dShake = sample[shakeAxis] - baseline[shakeAxis];
      const gesture: HeadGesture = Math.abs(dNod) >= Math.abs(dShake) ? 'nod' : 'shake';
      const delta = gesture === 'nod' ? dNod : dShake;
      const excursion = Math.abs(delta) >= threshold;
      if (!excursion) {
        baseline = {
          x: baseline.x + (sample.x - baseline.x) * smoothing,
          y: baseline.y + (sample.y - baseline.y) * smoothing,
          z: baseline.z + (sample.z - baseline.z) * smoothing,
        };
        return null;
      }
      if (now < cooldownUntil) return null;
      const sign = Math.sign(delta);
      const prev = peaks[gesture];
      if (prev && prev.sign === -sign && now - prev.at <= windowMs) {
        peaks.nod = null;
        peaks.shake = null;
        cooldownUntil = now + cooldownMs;
        return gesture;
      }
      peaks[gesture] = { sign, at: now };
      return null;
    },
  };
}
