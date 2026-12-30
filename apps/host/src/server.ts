import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { EdgeLink } from './edge-session.ts';
import type { HttpHandler } from './runtime-types.ts';

export interface HookResponse {
  readonly status: number;
  readonly body?: unknown;
}

export interface ServerOptions {
  readonly bind: string;
  readonly port: number;
  readonly keepaliveSec: number;
  readonly hooksToken: string;
  readonly onEdge: (link: EdgeLink) => void;
  readonly hook: (topic: string, body: unknown, meta: { method: string; headers: Record<string, string> }) => Promise<HookResponse>;
  readonly mcp: () => HttpHandler | null;
  readonly health: () => Record<string, unknown>;
  readonly control?: { readonly token: string; handle(action: string, body: unknown): Promise<HookResponse> };
  readonly appDir?: string;
  readonly maxBodyBytes?: number;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
};

function serveStatic(res: ServerResponse, dir: string, path: string): boolean {
  const rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, '');
  const file = join(dir, rel === '' ? 'index.html' : rel);
  if (!file.startsWith(dir + sep) && file !== dir) return false;
  const target = existsSync(file) && statSync(file).isDirectory() ? join(file, 'index.html') : file;
  if (!existsSync(target)) return false;
  res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  res.end(readFileSync(target));
  return true;
}

export interface HostServer {
  readonly url: string;
  readonly port: number;
  readonly sockets: number;
  readonly keepaliveTimers: number;
  close(): Promise<void>;
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

function bearer(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const a = Buffer.from(match[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) return null;
  if ((req.headers['content-type'] ?? '').includes('json')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw Object.assign(new Error('invalid JSON body'), { status: 400 });
    }
  }
  return text;
}

function directLink(ws: WebSocket): EdgeLink {
  return {
    kind: 'direct',
    send: (data) => ws.send(data, { binary: typeof data !== 'string' }),
    close: (code, reason) => ws.close(code, reason),
    listen(h) {
      ws.on('message', (data, isBinary) => (isBinary ? h.binary(toBytes(data)) : h.text(toBytes(data).toString())));
      ws.on('close', () => h.close());
      ws.on('error', () => ws.terminate());
    },
  };
}

export async function startServer(opts: ServerOptions): Promise<HostServer> {
  const maxBody = opts.maxBodyBytes ?? 1024 * 1024;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const alive = new WeakSet<WebSocket>();
  let keepalive: NodeJS.Timeout | undefined;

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

  const syncKeepalive = (): void => {
    const want = opts.keepaliveSec > 0 && wss.clients.size > 0;
    if (want && !keepalive) keepalive = setInterval(sweep, opts.keepaliveSec * 1000);
    if (!want && keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
  };

  wss.on('connection', (ws) => {
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('close', syncKeepalive);
    syncKeepalive();
    opts.onEdge(directLink(ws));
  });

  const handleHook = async (req: IncomingMessage, res: ServerResponse, topic: string): Promise<void> => {
    if (req.method !== 'POST') return json(res, 405, { error: 'use POST' });
    if (!bearer(req, opts.hooksToken)) return json(res, 401, { error: 'bad hooks token' });
    let body: unknown;
    try {
      body = await readBody(req, maxBody);
    } catch (err) {
      return json(res, (err as { status?: number }).status ?? 400, { error: (err as Error).message });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'authorization') headers[k] = v;
    const result = await opts.hook(topic, body, { method: req.method, headers });
    if (result.body === undefined) {
      res.writeHead(result.status);
      res.end();
    } else if (typeof result.body === 'string') {
      res.writeHead(result.status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(result.body);
    } else json(res, result.status, result.body);
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://host.invalid');
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, ...opts.health() });
    const hook = /^\/hooks\/([A-Za-z0-9._-]{1,128})$/.exec(url.pathname);
    if (hook) {
      handleHook(req, res, hook[1]!).catch((err: unknown) => {
        if (!res.headersSent) json(res, 500, { error: err instanceof Error ? err.message : String(err) });
      });
      return;
    }
    const control = /^\/control\/([a-z-]{1,32})$/.exec(url.pathname);
    if (control && opts.control) {
      const c = opts.control;
      if (req.method !== 'POST') return json(res, 405, { error: 'use POST' });
      if (!bearer(req, c.token)) return json(res, 401, { error: 'bad token' });
      readBody(req, maxBody)
        .then((body) => c.handle(control[1]!, body))
        .then((r) => json(res, r.status, r.body ?? null))
        .catch((err: unknown) => {
          if (!res.headersSent) json(res, (err as { status?: number }).status ?? 500, { error: err instanceof Error ? err.message : String(err) });
        });
      return;
    }
    if (opts.appDir && (url.pathname === '/app' || url.pathname.startsWith('/app/'))) {
      if (url.pathname === '/app') {
        res.writeHead(301, { location: '/app/' });
        res.end();
        return;
      }
      if (serveStatic(res, opts.appDir, url.pathname.slice('/app/'.length))) return;
    }
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      const mcp = opts.mcp();
      if (mcp) return mcp(req, res);
    }
    json(res, 404, { error: 'not found' });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://host.invalid');
    if (url.pathname !== '/edge') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.bind, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  const host = opts.bind.includes(':') ? `[${opts.bind}]` : opts.bind;

  return {
    url: `http://${host}:${port}`,
    port,
    get sockets() {
      return wss.clients.size;
    },
    get keepaliveTimers() {
      return keepalive ? 1 : 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(keepalive);
        keepalive = undefined;
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
