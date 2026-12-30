import type { Clock, TimerHandle } from '@almighty/stdlib';
import {
  PROTOCOL_VERSION,
  decodeControl,
  deriveSession,
  encodeControl,
  encodeRelayHello,
  generateIdentity,
  generateRoomId,
  isHostToEdge,
  parsePairingCode,
  parseRelayHello,
  type EdgeToHost,
  type Hello,
  type HostToEdge,
  type Identity,
  type Pairing,
  type RelaySession,
} from '@almighty/wire';

function isHostJoined(text: string): boolean {
  try {
    const v = JSON.parse(text) as { t?: unknown; role?: unknown };
    return v.t === 'relay.peer' && v.role === 'host';
  } catch {
    return false;
  }
}

export type LinkSettings = { mode: 'direct'; url: string; token: string } | { mode: 'relay'; pairing: string; token: string };

export type LinkState = 'idle' | 'connecting' | 'handshake' | 'online' | 'waiting' | 'denied';

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export type HelloFields = Omit<Hello, 't' | 'v' | 'token'>;

export interface LinkOptions {
  readonly WebSocket: WebSocketCtor;
  readonly clock: Clock;
  readonly hello: () => HelloFields;
  readonly onMessage: (msg: HostToEdge) => void;
  readonly onBinary: (bytes: Uint8Array) => void;
  readonly onState: (state: LinkState) => void;
  readonly identity?: () => Promise<Identity>;
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface Link {
  configure(settings: LinkSettings | null): void;
  send(msg: EdgeToHost): boolean;
  sendBinary(bytes: Uint8Array): boolean;
  probe(): void;
  close(): void;
  readonly state: LinkState;
  readonly online: boolean;
  readonly armedTimers: number;
  readonly backoffMs: number;
}

const OPEN = 1;

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
};

const WS_SEP = [':', '//'].join('');

export function normalizeDirectUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `ws${WS_SEP}${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return trimmed;
  }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = '/edge';
  return parsed.toString();
}

export function parseLinkSettings(text: string): LinkSettings | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['token'] !== 'string') return null;
  if (v['mode'] === 'direct' && typeof v['url'] === 'string') return { mode: 'direct', url: normalizeDirectUrl(v['url']), token: v['token'] };
  if (v['mode'] === 'relay' && typeof v['pairing'] === 'string') return { mode: 'relay', pairing: v['pairing'], token: v['token'] };
  return null;
}

export function createLink(opts: LinkOptions): Link {
  const { clock, minBackoffMs = 1000, maxBackoffMs = 600_000 } = opts;
  let settings: LinkSettings | null = null;
  let pairing: Pairing | null = null;
  let state: LinkState = 'idle';
  let ws: WebSocketLike | null = null;
  let session: RelaySession | null = null;
  let identity: Promise<Identity> | null = null;
  let timer: TimerHandle | null = null;
  let backoff = minBackoffMs;
  let closed = false;

  const setState = (next: LinkState): void => {
    if (state === next) return;
    state = next;
    opts.onState(next);
  };

  const myIdentity = (): Promise<Identity> => (identity ??= (opts.identity ?? generateIdentity)());

  const disarm = (): void => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };

  const raw = (socket: WebSocketLike, data: string | Uint8Array): void => {
    if (socket.readyState === OPEN) socket.send(data);
  };

  const transmit = (socket: WebSocketLike, data: string | Uint8Array): void => {
    if (!session) return raw(socket, data);
    void session.seal(data).then((envelope) => ws === socket && raw(socket, envelope), () => undefined);
  };

  const sendHello = (socket: WebSocketLike): void => {
    if (!settings) return;
    const hello: Hello = { t: 'hello', v: PROTOCOL_VERSION, token: settings.token, ...opts.hello() };
    transmit(socket, encodeControl(hello));
  };

  const handleText = (socket: WebSocketLike, text: string): void => {
    const decoded = decodeControl(text);
    if (!decoded.ok || !isHostToEdge(decoded.msg)) return;
    const msg = decoded.msg;
    if (msg.t === 'welcome') {
      backoff = minBackoffMs;
      setState('online');
    } else if (msg.t === 'denied') {
      setState('denied');
      ws = null;
      socket.close();
    }
    opts.onMessage(msg);
  };

  let helloNonce: string | null = null;

  const sendRelayHello = (socket: WebSocketLike): void => {
    const nonce = generateRoomId();
    helloNonce = nonce;
    void myIdentity().then((me) => ws === socket && raw(socket, encodeRelayHello('edge', me.publicKey, nonce)));
  };

  const onRelayText = (socket: WebSocketLike, text: string): void => {
    if (!pairing) return;
    if (isHostJoined(text)) {
      session = null;
      sendRelayHello(socket);
      return;
    }
    const hello = parseRelayHello(text, pairing.hostPub);
    if (!hello.ok || hello.role !== 'host' || hello.nonce === undefined || hello.nonce !== helloNonce) return;
    helloNonce = null;
    void myIdentity()
      .then((me) => deriveSession({ myPrivateKey: me.privateKey, myPublic: me.publicKey, peerPublic: hello.pub, role: 'edge' }))
      .then((derived) => {
        if (ws !== socket) return;
        session = derived;
        sendHello(socket);
      });
  };

  const onRelayBinary = (socket: WebSocketLike, bytes: Uint8Array): void => {
    const current = session;
    if (!current) return;
    current.open(bytes).then(
      (opened) => {
        if (ws !== socket || session !== current) return;
        if (opened.type === 'text') handleText(socket, opened.text);
        else opts.onBinary(opened.bytes);
      },
      () => undefined,
    );
  };

  const schedule = (): void => {
    disarm();
    setState('waiting');
    timer = clock.setTimeout(() => {
      timer = null;
      connect();
    }, backoff);
    backoff = Math.min(backoff * 2, maxBackoffMs);
  };

  function connect(): void {
    disarm();
    if (closed || !settings) return setState('idle');
    const url = settings.mode === 'direct' ? settings.url : pairing ? `${pairing.relayUrl.replace(/\/+$/, '')}/r/${pairing.roomId}?role=edge` : null;
    if (!url) return setState('idle');
    setState('connecting');
    session = null;
    helloNonce = null;
    let socket: WebSocketLike;
    try {
      socket = new opts.WebSocket(url);
    } catch {
      return schedule();
    }
    ws = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (ws !== socket) return;
      setState('handshake');
      if (settings?.mode === 'relay') sendRelayHello(socket);
      else sendHello(socket);
    };
    socket.onmessage = (ev) => {
      if (ws !== socket) return;
      const bytes = toBytes(ev.data);
      if (settings?.mode === 'relay') {
        if (bytes) onRelayBinary(socket, bytes);
        else if (typeof ev.data === 'string') onRelayText(socket, ev.data);
        return;
      }
      if (bytes) opts.onBinary(bytes);
      else if (typeof ev.data === 'string') handleText(socket, ev.data);
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      session = null;
      if (closed) return setState('idle');
      schedule();
    };
  }

  const drop = (): void => {
    const socket = ws;
    ws = null;
    session = null;
    socket?.close();
  };

  return {
    configure(next) {
      settings = next?.mode === 'direct' ? { ...next, url: normalizeDirectUrl(next.url) } : next;
      pairing = null;
      if (next?.mode === 'relay') {
        const parsed = parsePairingCode(next.pairing);
        pairing = parsed.ok ? parsed.pairing : null;
      }
      closed = false;
      backoff = minBackoffMs;
      drop();
      connect();
    },
    send(msg) {
      if (state !== 'online' || !ws) return false;
      transmit(ws, encodeControl(msg));
      return true;
    },
    sendBinary(bytes) {
      if (state !== 'online' || !ws) return false;
      transmit(ws, bytes);
      return true;
    },
    probe() {
      if (closed || !settings) return;
      if (state !== 'waiting' && state !== 'denied') return;
      backoff = minBackoffMs;
      connect();
    },
    close() {
      closed = true;
      disarm();
      drop();
      setState('idle');
    },
    get state() {
      return state;
    },
    get online() {
      return state === 'online';
    },
    get armedTimers() {
      return timer === null ? 0 : 1;
    },
    get backoffMs() {
      return backoff;
    },
  };
}
