import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { WebSocket, type RawData } from 'ws';
import {
  deriveSession,
  encodeRelayHello,
  fromBase64Url,
  generateIdentity,
  generateRoomId,
  pairingCode,
  parseRelayHello,
  toBase64Url,
  type CryptoKey,
  type RelaySession,
} from '@almighty/wire';
import type { EdgeLink, LinkHandlers } from './edge-session.ts';

export interface PairingRecord {
  readonly relayUrl: string;
  readonly roomId: string;
  readonly privateKey: string;
  readonly publicKey: string;
}

interface LoadedPairing {
  readonly record: PairingRecord;
  readonly privateKey: CryptoKey;
  readonly publicKey: Uint8Array;
  readonly code: string;
}

const codeOf = (r: PairingRecord): string => pairingCode({ relayUrl: r.relayUrl, roomId: r.roomId, hostPub: fromBase64Url(r.publicKey) });

export async function createPairing(path: string, relayUrl: string): Promise<string> {
  const identity = await generateIdentity();
  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey('pkcs8', identity.privateKey));
  const record: PairingRecord = { relayUrl, roomId: generateRoomId(), privateKey: toBase64Url(pkcs8), publicKey: toBase64Url(identity.publicKey) };
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  return codeOf(record);
}

async function loadPairing(path: string): Promise<LoadedPairing | null> {
  if (!existsSync(path)) return null;
  const record = JSON.parse(readFileSync(path, 'utf8')) as PairingRecord;
  const privateKey = await globalThis.crypto.subtle.importKey('pkcs8', new Uint8Array(fromBase64Url(record.privateKey)), { name: 'X25519' }, false, ['deriveBits']);
  return { record, privateKey, publicKey: fromBase64Url(record.publicKey), code: codeOf(record) };
}

export async function ensurePairing(path: string, relayUrl: string): Promise<string> {
  const existing = await loadPairing(path);
  if (existing && existing.record.relayUrl === relayUrl) return existing.code;
  return createPairing(path, relayUrl);
}

export interface RelayHostOptions {
  readonly pairingPath: string;
  readonly relayUrl: string;
  readonly onLink: (link: EdgeLink) => void;
  readonly log: (text: string) => void;
}

export interface RelayHost {
  readonly connected: boolean;
  readonly code: string;
  readonly timers: number;
  rotate(): Promise<string>;
  close(): Promise<void>;
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

export async function startRelayHost(opts: RelayHostOptions): Promise<RelayHost> {
  await ensurePairing(opts.pairingPath, opts.relayUrl);
  let pairing = (await loadPairing(opts.pairingPath))!;
  let ws: WebSocket | null = null;
  let open = false;
  let closed = false;
  let retry: NodeJS.Timeout | undefined;
  let backoff = 1000;
  let endLink: (() => void) | null = null;

  const endCurrent = (): void => {
    const end = endLink;
    endLink = null;
    end?.();
  };

  const makeLink = (socket: WebSocket, session: RelaySession): { link: EdgeLink; deliver(bytes: Uint8Array): void; end(): void } => {
    let handlers: LinkHandlers | null = null;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      handlers?.close();
    };
    const link: EdgeLink = {
      kind: 'relay',
      send(data) {
        if (ended) return;
        session.seal(data).then(
          (envelope) => socket.readyState === WebSocket.OPEN && socket.send(envelope, { binary: true }),
          (err: unknown) => opts.log(`relay seal failed: ${String(err)}`),
        );
      },
      close: () => {
        if (endLink === end) endLink = null;
        end();
      },
      listen(h) {
        handlers = h;
      },
    };
    const deliver = (bytes: Uint8Array): void => {
      session.open(bytes).then(
        (opened) => {
          if (ended || !handlers) return;
          if (opened.type === 'text') handlers.text(opened.text);
          else handlers.binary(opened.bytes);
        },
        (err: unknown) => opts.log(`relay envelope rejected: ${err instanceof Error ? err.message : String(err)}`),
      );
    };
    return { link, deliver, end };
  };

  const connect = (): void => {
    retry = undefined;
    if (closed) return;
    const { record, privateKey, publicKey } = pairing;
    const socket = new WebSocket(`${record.relayUrl.replace(/\/+$/, '')}/r/${record.roomId}?role=host`);
    ws = socket;
    let deliver: ((bytes: Uint8Array) => void) | null = null;
    socket.on('open', () => {
      open = true;
      backoff = 1000;
    });
    socket.on('message', (data, isBinary) => {
      const bytes = toBytes(data);
      if (isBinary) {
        deliver?.(bytes);
        return;
      }
      const hello = parseRelayHello(Buffer.from(bytes).toString('utf8'));
      if (!hello.ok || hello.role !== 'edge') return;
      endCurrent();
      deliver = null;
      void deriveSession({ myPrivateKey: privateKey, myPublic: publicKey, peerPublic: hello.pub, role: 'host' }).then((session) => {
        if (ws !== socket) return;
        const made = makeLink(socket, session);
        deliver = made.deliver;
        endLink = made.end;
        socket.send(encodeRelayHello('host', publicKey, hello.nonce));
        opts.onLink(made.link);
      });
    });
    socket.on('error', (err) => opts.log(`relay: ${err.message}`));
    socket.on('close', () => {
      if (ws === socket) {
        ws = null;
        open = false;
        endCurrent();
      }
      if (!closed && ws === null && retry === undefined) {
        retry = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    });
  };

  connect();

  return {
    get connected() {
      return open;
    },
    get code() {
      return pairing.code;
    },
    get timers() {
      return retry ? 1 : 0;
    },
    async rotate() {
      await createPairing(opts.pairingPath, opts.relayUrl);
      pairing = (await loadPairing(opts.pairingPath))!;
      endCurrent();
      const old = ws;
      ws = null;
      old?.close(1000, 'rotated');
      clearTimeout(retry);
      connect();
      return pairing.code;
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      retry = undefined;
      endCurrent();
      const old = ws;
      ws = null;
      if (old && old.readyState !== WebSocket.CLOSED) {
        await new Promise<void>((resolve) => {
          old.once('close', () => resolve());
          old.terminate();
        });
      }
    },
  };
}
