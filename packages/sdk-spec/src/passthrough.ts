import { EventSourceType, OsEventTypeList, SDK_METHODS, SDK_MODEL_FIELDS, type FieldSpec, type SdkMethodName } from './generated.ts';

export interface SdkCall {
  readonly method: string;
  readonly args?: readonly unknown[];
}

export interface BridgeLike {
  callEvenApp(method: string, params?: unknown): Promise<unknown>;
}

type MethodSpec = (typeof SDK_METHODS)[number];

const byName = new Map<string, MethodSpec>();
for (const m of SDK_METHODS) {
  byName.set(m.name, m);
  byName.set(m.appMethod, m);
}

export function resolveMethod(name: string): MethodSpec | undefined {
  return byName.get(name);
}

export function isKnownMethod(name: string): name is SdkMethodName {
  return byName.get(name)?.name === name;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !ArrayBuffer.isView(v) && !(v instanceof ArrayBuffer);

function modelOf(type: string): string | undefined {
  const base = type.replace(/\[\]$/, '').trim();
  return base in SDK_MODEL_FIELDS ? base : undefined;
}

export function unknownFields(model: string, value: unknown, path = ''): string[] {
  const fields = SDK_MODEL_FIELDS[model];
  if (!fields || !isRecord(value)) return [];
  const known = new Map<string, FieldSpec>(fields.map((f) => [f.name, f]));
  const out: string[] = [];
  for (const [key, v] of Object.entries(value)) {
    const spec = known.get(key);
    const here = path ? `${path}.${key}` : key;
    if (!spec) {
      out.push(here);
      continue;
    }
    const nested = modelOf(spec.type);
    if (!nested) continue;
    if (Array.isArray(v)) v.forEach((item, i) => out.push(...unknownFields(nested, item, `${here}[${i}]`)));
    else out.push(...unknownFields(nested, v, here));
  }
  return out;
}

export interface DispatchPlan {
  readonly route: 'typed' | 'raw';
  readonly bridgeMethod?: SdkMethodName;
  readonly appMethod: string;
  readonly args: readonly unknown[];
  readonly reason?: string;
}

export function planSdkCall(call: SdkCall): DispatchPlan {
  const args = call.args ?? [];
  const spec = resolveMethod(call.method);
  if (!spec) return { route: 'raw', appMethod: call.method, args, reason: 'unknown method' };
  for (let i = 0; i < spec.params.length; i++) {
    const param = spec.params[i]!;
    const model = modelOf(param.type);
    if (!model) continue;
    const extra = unknownFields(model, args[i]);
    if (extra.length > 0) {
      return { route: 'raw', appMethod: spec.appMethod, args, reason: `fields beyond SDK typings: ${extra.join(', ')}` };
    }
  }
  return { route: 'typed', bridgeMethod: spec.name, appMethod: spec.appMethod, args };
}

export async function invokeSdk(bridge: BridgeLike, call: SdkCall): Promise<unknown> {
  const plan = planSdkCall(call);
  if (plan.route === 'typed' && plan.bridgeMethod) {
    const fn = (bridge as unknown as Record<string, unknown>)[plan.bridgeMethod];
    if (typeof fn !== 'function') throw new Error(`bridge has no method ${plan.bridgeMethod}`);
    return toPlain(await (fn as (...a: unknown[]) => Promise<unknown>).apply(bridge, [...plan.args]));
  }
  return toPlain(await bridge.callEvenApp(plan.appMethod, plan.args.length > 1 ? plan.args : plan.args[0]));
}

export function toPlain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return value.map(toPlain);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v !== 'function') out[k] = toPlain(v);
  const toJson = (value as { toJson?: unknown }).toJson;
  if (typeof toJson === 'function') {
    const json = (toJson as () => unknown).call(value);
    if (isRecord(json)) for (const [k, v] of Object.entries(json)) out[k] = toPlain(v);
  }
  return out;
}

export interface NormalizedEvenHubEvent {
  listEvent?: Record<string, unknown> & { eventType: number; currentSelectItemIndex: number };
  textEvent?: Record<string, unknown> & { eventType: number };
  sysEvent?: Record<string, unknown> & { eventType: number; eventSource: number };
  audioEvent?: Record<string, unknown>;
  menuItemClickEvent?: Record<string, unknown>;
  jsonData?: Record<string, unknown>;
  [key: string]: unknown;
}

export function normalizeEvenHubEvent(raw: unknown): NormalizedEvenHubEvent {
  const plain = toPlain(raw);
  const event: NormalizedEvenHubEvent = isRecord(plain) ? { ...plain } : {};
  if (isRecord(event.listEvent)) {
    const l = event.listEvent;
    event.listEvent = { ...l, eventType: enumNum(OsEventTypeList, l['eventType']), currentSelectItemIndex: num(l['currentSelectItemIndex'], 0) };
  }
  if (isRecord(event.textEvent)) {
    const t = event.textEvent;
    event.textEvent = { ...t, eventType: enumNum(OsEventTypeList, t['eventType']) };
  }
  if (isRecord(event.sysEvent)) {
    const s = event.sysEvent;
    event.sysEvent = { ...s, eventType: enumNum(OsEventTypeList, s['eventType']), eventSource: enumNum(EventSourceType, s['eventSource']) };
  }
  return event;
}

function enumNum(table: Readonly<Record<string, number>>, v: unknown): number {
  if (typeof v === 'string' && v in table) return table[v]!;
  return num(v, 0);
}

function num(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return fallback;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
