import { normalizeEvenHubEvent, toPlain, type AppLocationJson, type BridgeLike, type DeviceStatusJson, type NormalizedEvenHubEvent } from '@almighty/sdk-spec';

export interface EdgeBridge extends BridgeLike {
  onLaunchSource(callback: (source: never) => void): () => void;
  onDeviceStatusChanged(callback: (status: never) => void): () => void;
  onEvenHubEvent(callback: (event: never) => void): () => void;
  onAppLocationChanged(callback: (location: never) => void): () => void;
}

export interface SdkHandlers {
  event(event: NormalizedEvenHubEvent): void;
  status(status: DeviceStatusJson): void;
  location(location: AppLocationJson): void;
  launch(source: string): void;
}

export interface DiagEntry {
  readonly at: number;
  readonly kind: string;
  readonly data: unknown;
}

export interface Diagnostics {
  enabled: boolean;
  record(kind: string, data: unknown): void;
  entries(): readonly DiagEntry[];
  toJSON(): string;
  clear(): void;
}

export function createDiagnostics(now: () => number, capacity = 200): Diagnostics {
  const ring: DiagEntry[] = [];
  const diagnostics: Diagnostics = {
    enabled: false,
    record(kind, data) {
      if (!diagnostics.enabled) return;
      ring.push({ at: now(), kind, data });
      if (ring.length > capacity) ring.shift();
    },
    entries: () => ring.slice(),
    toJSON: () => JSON.stringify(ring, (_k, v: unknown) => (v instanceof Uint8Array ? { bytes: v.byteLength } : v)),
    clear() {
      ring.length = 0;
    },
  };
  return diagnostics;
}

const asRecord = <T>(value: unknown): T => (typeof value === 'object' && value !== null ? value : {}) as T;

export function subscribeSdk(bridge: EdgeBridge, handlers: SdkHandlers, diagnostics?: Diagnostics): () => void {
  const off = [
    bridge.onEvenHubEvent(((raw: unknown) => {
      const event = normalizeEvenHubEvent(raw);
      diagnostics?.record('event', event);
      handlers.event(event);
    }) as (e: never) => void),
    bridge.onDeviceStatusChanged(((raw: unknown) => {
      const status = asRecord<DeviceStatusJson>(toPlain(raw));
      diagnostics?.record('status', status);
      handlers.status(status);
    }) as (s: never) => void),
    bridge.onAppLocationChanged(((raw: unknown) => {
      const location = asRecord<AppLocationJson>(toPlain(raw));
      diagnostics?.record('location', location);
      handlers.location(location);
    }) as (l: never) => void),
    bridge.onLaunchSource(((raw: unknown) => {
      diagnostics?.record('launch', raw);
      handlers.launch(String(raw));
    }) as (s: never) => void),
  ];
  return () => {
    for (const unsubscribe of off) unsubscribe();
  };
}
