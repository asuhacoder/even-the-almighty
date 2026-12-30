import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { SdkCall } from '@almighty/sdk-spec';
import type { Clock } from '@almighty/stdlib';
import { PROTOCOL_VERSION, decodeBinary, decodeControl, encodeControl, isEdgeToHost, type BinaryFrame, type EdgeToHost, type Hello, type HostToEdge, type Welcome } from '@almighty/wire';

export interface LinkHandlers {
  text(text: string): void;
  binary(bytes: Uint8Array): void;
  close(): void;
}

export interface EdgeLink {
  readonly kind: 'direct' | 'relay';
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  listen(handlers: LinkHandlers): void;
}

export type WelcomeFields = Omit<Welcome, 't' | 'sessionId' | 'v'>;

export interface EdgeSessionOptions {
  readonly token: string;
  readonly clock: Clock;
  readonly welcome: () => WelcomeFields;
  readonly onConnect: (hello: Hello) => void;
  readonly onMessage: (msg: Exclude<EdgeToHost, Hello>) => void;
  readonly onBinary: (frame: BinaryFrame) => void;
  readonly onDisconnect: () => void;
  readonly log: (text: string) => void;
  readonly handshakeMs?: number;
  readonly rpcTimeoutMs?: number;
}

export interface EdgeSessions {
  accept(link: EdgeLink): void;
  send(msg: HostToEdge): boolean;
  sendBinary(bytes: Uint8Array): boolean;
  rpc(calls: readonly SdkCall[]): Promise<unknown>;
  readonly connected: boolean;
  readonly kind: EdgeLink['kind'] | null;
  readonly timers: number;
  close(): void;
}

export const REPLACED_CODE = 4001;
export const DENIED_CODE = 4003;

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: unknown;
}

export function createEdgeSessions(opts: EdgeSessionOptions): EdgeSessions {
  const { token, clock, handshakeMs = 10_000, rpcTimeoutMs = 15_000 } = opts;
  let current: EdgeLink | null = null;
  const handshakes = new Set<unknown>();
  const pending = new Map<number, PendingRpc>();
  let rpcSeq = 0;

  const failPending = (reason: string): void => {
    for (const p of pending.values()) {
      clock.clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
  };

  const drop = (link: EdgeLink): void => {
    if (current !== link) return;
    current = null;
    failPending('edge disconnected');
    opts.onDisconnect();
  };

  const handle = (msg: Exclude<EdgeToHost, Hello>): void => {
    if (msg.t === 'rpc.result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clock.clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error ?? 'rpc failed'));
      return;
    }
    opts.onMessage(msg);
  };

  const accept = (link: EdgeLink): void => {
    let authed = false;
    const timer = clock.setTimeout(() => {
      handshakes.delete(timer);
      if (!authed) link.close(DENIED_CODE, 'hello timeout');
    }, handshakeMs);
    handshakes.add(timer);
    const endHandshake = (): void => {
      clock.clearTimeout(timer);
      handshakes.delete(timer);
    };
    const deny = (reason: string): void => {
      endHandshake();
      link.send(encodeControl({ t: 'denied', reason }));
      link.close(DENIED_CODE, reason);
    };
    link.listen({
      text(text) {
        const decoded = decodeControl(text);
        if (!decoded.ok || !isEdgeToHost(decoded.msg)) {
          if (!authed) deny(decoded.ok ? 'expected hello' : decoded.error);
          else opts.log(`edge sent an invalid message: ${decoded.ok ? decoded.msg.t : decoded.error}`);
          return;
        }
        const msg = decoded.msg;
        if (!authed) {
          if (msg.t !== 'hello') return deny('expected hello');
          if (msg.v !== PROTOCOL_VERSION) return deny(`protocol ${msg.v} is not supported (host speaks ${PROTOCOL_VERSION})`);
          if (!sameToken(msg.token, token)) return deny('bad token');
          endHandshake();
          authed = true;
          const previous = current;
          current = link;
          if (previous) {
            failPending('edge replaced');
            previous.close(REPLACED_CODE, 'replaced');
          }
          link.send(encodeControl({ t: 'welcome', v: PROTOCOL_VERSION, sessionId: randomUUID(), ...opts.welcome() }));
          opts.onConnect(msg);
          return;
        }
        if (current !== link || msg.t === 'hello') return;
        handle(msg);
      },
      binary(bytes) {
        if (!authed || current !== link) return;
        const decoded = decodeBinary(bytes);
        if (decoded.ok) opts.onBinary(decoded.frame);
        else opts.log(`edge sent an invalid frame: ${decoded.error}`);
      },
      close() {
        endHandshake();
        drop(link);
      },
    });
  };

  const send = (msg: HostToEdge): boolean => {
    if (!current) return false;
    current.send(encodeControl(msg));
    return true;
  };

  return {
    accept,
    send,
    sendBinary(bytes) {
      if (!current) return false;
      current.send(bytes);
      return true;
    },
    rpc(calls) {
      if (!current) return Promise.reject(new Error('edge is not connected'));
      const id = ++rpcSeq;
      return new Promise((resolve, reject) => {
        const timer = clock.setTimeout(() => {
          pending.delete(id);
          reject(new Error(`rpc ${id} timed out`));
        }, rpcTimeoutMs);
        pending.set(id, { resolve, reject, timer });
        send({ t: 'rpc.call', id, calls: [...calls], expectReply: true });
      });
    },
    get connected() {
      return current !== null;
    },
    get kind() {
      return current?.kind ?? null;
    },
    get timers() {
      return handshakes.size + pending.size;
    },
    close() {
      const link = current;
      current = null;
      failPending('host closing');
      link?.close(1001, 'host closing');
    },
  };
}
