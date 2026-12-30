import { LAUNCH_SOURCES, type AppLocationJson, type DeviceStatusJson, type LaunchSource, type SdkCall, type NormalizedEvenHubEvent } from '@almighty/sdk-spec';

export const PROTOCOL_VERSION = 1;

export interface Hello { t: 'hello'; v: number; token: string; edgeVersion: string; launchSource?: LaunchSource; deviceStatus?: DeviceStatusJson; bundleHash?: string; pageHash?: string }
export interface SdkEventMsg { t: 'sdk.event'; event: NormalizedEvenHubEvent }
export interface SdkStatusMsg { t: 'sdk.status'; status: DeviceStatusJson }
export interface SdkLocationMsg { t: 'sdk.location'; location: AppLocationJson }
export interface SdkLaunchMsg { t: 'sdk.launch'; source: LaunchSource }
export interface RpcResult { t: 'rpc.result'; id: number; ok: boolean; value?: unknown; error?: string }
export interface ChatStart { t: 'chat.start'; source: 'glasses' | 'phone' }
export interface ChatStop { t: 'chat.stop' }
export interface ChatCancel { t: 'chat.cancel' }
export interface ChatConfirm { t: 'chat.confirm'; action: 'send' | 'rerecord' }
export interface ChatText { t: 'chat.text'; text: string }
export interface ChatBackground { t: 'chat.background' }
export interface HistoryList { t: 'history.list' }
export interface HistoryRestore { t: 'history.restore'; ref: string }
export interface AgentReset { t: 'agent.reset' }
export interface InputMenu { t: 'input.menu'; itemId: string }
export interface SystemExit { t: 'system.exit'; mode: number }
export interface EdgeCustom { t: 'edge.custom'; topic: string; data: unknown }
export interface EdgeHealth { t: 'edge.health'; bundleHash: string; ok: boolean; error?: string }

export interface Welcome { t: 'welcome'; v: number; sessionId: string; keepaliveSec: number; systemMenu: 'auto' | 'manual'; safeMode: boolean; customized: boolean; hostVersion: string }
export interface Denied { t: 'denied'; reason: string }
export interface RpcCall { t: 'rpc.call'; id: number; calls: SdkCall[]; expectReply: boolean }
export type ChatPhase = 'idle' | 'listening' | 'transcribing' | 'confirm' | 'thinking' | 'done' | 'error';
export interface ChatState { t: 'chat.state'; phase: ChatPhase; text?: string; transcript?: string; background?: boolean; jobId?: string }
export interface HistoryEntry { sha: string; subject: string; at: string; current: boolean }
export interface HistoryState { t: 'history.state'; entries: HistoryEntry[] }
export interface SystemStatus { t: 'system.status'; safeMode: boolean; customized: boolean; probation: boolean; lastGood?: string; agent?: string }
export interface OfflineAlarm { id: string; at: number; text: string }
export interface OfflineSync { t: 'offline.sync'; hash: string; screen?: unknown; alarms: OfflineAlarm[] }
export interface TtsControl { t: 'tts.control'; action: 'start' | 'stop' | 'flush' | 'end'; streamId: number; format?: number; sampleRate?: number }
export interface EdgeBundle { t: 'edge.bundle'; hash: string; code: string }
export interface Toast { t: 'toast'; text: string; ms: number }

export type EdgeToHost =
  | Hello | SdkEventMsg | SdkStatusMsg | SdkLocationMsg | SdkLaunchMsg | RpcResult
  | ChatStart | ChatStop | ChatCancel | ChatConfirm | ChatText | ChatBackground
  | HistoryList | HistoryRestore | AgentReset | InputMenu | SystemExit | EdgeCustom | EdgeHealth;

export type HostToEdge =
  | Welcome | Denied | RpcCall | ChatState | HistoryState | SystemStatus | OfflineSync
  | TtsControl | EdgeBundle | EdgeCustom | Toast;

export type ControlMessage = EdgeToHost | HostToEdge;
export type ControlType = ControlMessage['t'];

type Kind = 'string' | 'number' | 'boolean' | 'object' | 'present' | readonly string[] | { readonly items: Shape };
interface Shape { readonly req?: Readonly<Record<string, Kind>>; readonly opt?: Readonly<Record<string, Kind>> }
interface Spec extends Shape { readonly from: 'edge' | 'host' | 'both' }

const SPECS: Readonly<Record<ControlType, Spec>> = {
  hello: { from: 'edge', req: { v: 'number', token: 'string', edgeVersion: 'string' }, opt: { launchSource: LAUNCH_SOURCES, deviceStatus: 'object', bundleHash: 'string', pageHash: 'string' } },
  'sdk.event': { from: 'edge', req: { event: 'object' } },
  'sdk.status': { from: 'edge', req: { status: 'object' } },
  'sdk.location': { from: 'edge', req: { location: 'object' } },
  'sdk.launch': { from: 'edge', req: { source: LAUNCH_SOURCES } },
  'rpc.result': { from: 'edge', req: { id: 'number', ok: 'boolean' }, opt: { error: 'string' } },
  'chat.start': { from: 'edge', req: { source: ['glasses', 'phone'] } },
  'chat.stop': { from: 'edge' },
  'chat.cancel': { from: 'edge' },
  'chat.confirm': { from: 'edge', req: { action: ['send', 'rerecord'] } },
  'chat.text': { from: 'edge', req: { text: 'string' } },
  'chat.background': { from: 'edge' },
  'history.list': { from: 'edge' },
  'history.restore': { from: 'edge', req: { ref: 'string' } },
  'agent.reset': { from: 'edge' },
  'input.menu': { from: 'edge', req: { itemId: 'string' } },
  'system.exit': { from: 'edge', req: { mode: 'number' } },
  'edge.custom': { from: 'both', req: { topic: 'string', data: 'present' } },
  'edge.health': { from: 'edge', req: { bundleHash: 'string', ok: 'boolean' }, opt: { error: 'string' } },
  welcome: {
    from: 'host',
    req: { v: 'number', sessionId: 'string', keepaliveSec: 'number', systemMenu: ['auto', 'manual'], safeMode: 'boolean', customized: 'boolean', hostVersion: 'string' },
  },
  denied: { from: 'host', req: { reason: 'string' } },
  'rpc.call': { from: 'host', req: { id: 'number', calls: { items: { req: { method: 'string' } } }, expectReply: 'boolean' } },
  'chat.state': {
    from: 'host',
    req: { phase: ['idle', 'listening', 'transcribing', 'confirm', 'thinking', 'done', 'error'] },
    opt: { text: 'string', transcript: 'string', background: 'boolean', jobId: 'string' },
  },
  'history.state': { from: 'host', req: { entries: { items: { req: { sha: 'string', subject: 'string', at: 'string', current: 'boolean' } } } } },
  'system.status': { from: 'host', req: { safeMode: 'boolean', customized: 'boolean', probation: 'boolean' }, opt: { lastGood: 'string', agent: 'string' } },
  'offline.sync': { from: 'host', req: { hash: 'string', alarms: { items: { req: { id: 'string', at: 'number', text: 'string' } } } } },
  'tts.control': { from: 'host', req: { action: ['start', 'stop', 'flush', 'end'], streamId: 'number' }, opt: { format: 'number', sampleRate: 'number' } },
  'edge.bundle': { from: 'host', req: { hash: 'string', code: 'string' } },
  toast: { from: 'host', req: { text: 'string', ms: 'number' } },
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function checkKind(kind: Kind, value: unknown, path: string): string | null {
  if (kind === 'present') return null;
  if (kind === 'object') return isRecord(value) ? null : `${path} must be an object`;
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : `${path} must be a finite number`;
  if (kind === 'string' || kind === 'boolean') return typeof value === kind ? null : `${path} must be a ${kind}`;
  if (Array.isArray(kind)) return typeof value === 'string' && kind.includes(value) ? null : `${path} must be one of ${kind.join('|')}`;
  if (!Array.isArray(value)) return `${path} must be an array`;
  const items = (kind as { readonly items: Shape }).items;
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (!isRecord(item)) return `${path}[${i}] must be an object`;
    const error = checkShape(items, item, `${path}[${i}]`);
    if (error) return error;
  }
  return null;
}

function checkShape(shape: Shape, value: Record<string, unknown>, path: string): string | null {
  for (const [key, kind] of Object.entries(shape.req ?? {})) {
    if (!(key in value)) return `${path}.${key} is required`;
    const error = checkKind(kind, value[key], `${path}.${key}`);
    if (error) return error;
  }
  for (const [key, kind] of Object.entries(shape.opt ?? {})) {
    if (value[key] === undefined) continue;
    const error = checkKind(kind, value[key], `${path}.${key}`);
    if (error) return error;
  }
  return null;
}

const isControlType = (t: unknown): t is ControlType => typeof t === 'string' && Object.hasOwn(SPECS, t);

export function encodeControl(msg: ControlMessage): string {
  return JSON.stringify(msg);
}

export function decodeControl(text: string): { ok: true; msg: ControlMessage } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  if (!isRecord(value)) return { ok: false, error: 'message must be an object' };
  if (!isControlType(value['t'])) return { ok: false, error: `unknown message type ${JSON.stringify(value['t'])}` };
  const error = checkShape(SPECS[value['t']], value, value['t']);
  if (error) return { ok: false, error };
  return { ok: true, msg: value as unknown as ControlMessage };
}

export function isEdgeToHost(msg: ControlMessage): msg is EdgeToHost {
  return SPECS[msg.t].from !== 'host';
}

export function isHostToEdge(msg: ControlMessage): msg is HostToEdge {
  return SPECS[msg.t].from !== 'edge';
}
