import type { IncomingMessage } from 'node:http';
import { parseArgs } from 'node:util';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

export interface RelayOptions {
  port: number;
  host?: string;
  keepaliveSec?: number;
  maxFrameBytes?: number;
  onForward?: (bytes: Uint8Array) => void;
}

export interface RelayStats {
  rooms: number;
  sockets: number;
  forwarded: number;
  dropped: number;
  timers: number;
}

export interface Relay {
  url: string;
  port: number;
  close(): Promise<void>;
  stats(): RelayStats;
}

type Role = 'host' | 'edge';
type Room = Partial<Record<Role, WebSocket>>;

const ROOM_ID = /^[A-Za-z0-9_-]{16,128}$/;
export const REPLACED_CLOSE_CODE = 4001;

function parseTarget(req: IncomingMessage): { roomId: string; role: Role } | null {
  const url = new URL(req.url ?? '/', 'http://relay.invalid');
  const match = /^\/r\/([^/]+)$/.exec(url.pathname);
  const roomId = match?.[1];
  const role = url.searchParams.get('role');
  if (!roomId || !ROOM_ID.test(roomId) || (role !== 'host' && role !== 'edge')) return null;
  return { roomId, role };
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

export async function createRelay(options: RelayOptions): Promise<Relay> {
  const { port, host = '127.0.0.1', keepaliveSec = 90, maxFrameBytes = 8 * 1024 * 1024, onForward } = options;
  const rooms = new Map<string, Room>();
  const alive = new WeakSet<WebSocket>();
  let forwarded = 0;
  let dropped = 0;
  let timer: NodeJS.Timeout | undefined;

  const wss = new WebSocketServer({ port, host, maxPayload: maxFrameBytes, verifyClient: ({ req }: { req: IncomingMessage }) => parseTarget(req) !== null });

  const sweep = (): void => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) {
        ws.terminate();
        continue;
      }
      alive.delete(ws);
      ws.ping();
    }
  };

  const syncTimer = (): void => {
    const want = keepaliveSec > 0 && wss.clients.size > 0;
    if (want && !timer) timer = setInterval(sweep, keepaliveSec * 1000);
    if (!want && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  wss.on('connection', (ws, req) => {
    const target = parseTarget(req);
    if (!target) return ws.close(1008, 'bad target');
    const { roomId, role } = target;
    const peerRole: Role = role === 'host' ? 'edge' : 'host';
    const room = rooms.get(roomId) ?? {};
    rooms.set(roomId, room);
    room[role]?.close(REPLACED_CLOSE_CODE, 'replaced');
    room[role] = ws;
    alive.add(ws);
    syncTimer();
    const waiting = room.edge;
    if (role === 'host' && waiting && waiting.readyState === WebSocket.OPEN) waiting.send(JSON.stringify({ t: 'relay.peer', role: 'host' }));

    ws.on('pong', () => alive.add(ws));
    ws.on('message', (data, isBinary) => {
      const peer = room[peerRole];
      if (!peer || peer.readyState !== WebSocket.OPEN) {
        dropped++;
        return;
      }
      onForward?.(toBytes(data));
      peer.send(data, { binary: isBinary });
      forwarded++;
    });
    ws.on('close', () => {
      if (room[role] === ws) delete room[role];
      if (!room.host && !room.edge && rooms.get(roomId) === room) rooms.delete(roomId);
      syncTimer();
    });
  });

  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });
  const address = wss.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;

  return {
    url: `ws://${host.includes(':') ? `[${host}]` : host}:${boundPort}`,
    port: boundPort,
    stats: () => ({ rooms: rooms.size, sockets: wss.clients.size, forwarded, dropped, timers: timer ? 1 : 0 }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const ws of wss.clients) ws.terminate();
        clearInterval(timer);
        timer = undefined;
        wss.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { port: { type: 'string', default: '8787' }, host: { type: 'string', default: '127.0.0.1' }, keepalive: { type: 'string', default: '90' } },
  });
  const relay = await createRelay({ port: Number(values.port), host: values.host, keepaliveSec: Number(values.keepalive) });
  console.log(`relay listening on ${relay.url}`);
}
