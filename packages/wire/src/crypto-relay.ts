type Subtle = typeof globalThis.crypto.subtle;
export type CryptoKey = Awaited<ReturnType<Subtle['importKey']>>;

export type RelayRole = 'host' | 'edge';

export interface Identity {
  privateKey: CryptoKey;
  publicKey: Uint8Array;
}

export type Opened = { type: 'text'; text: string } | { type: 'binary'; bytes: Uint8Array };

export interface RelaySession {
  seal(data: string | Uint8Array): Promise<Uint8Array>;
  open(envelope: Uint8Array): Promise<Opened>;
}

export interface RelayHello {
  t: 'relay.hello';
  role: RelayRole;
  pub: string;
  nonce?: string;
}

export interface Pairing {
  relayUrl: string;
  roomId: string;
  hostPub: Uint8Array;
}

const subtle = (): Subtle => globalThis.crypto.subtle;
const ENVELOPE_MAGIC = 0xe0;
const ENVELOPE_HEADER = 1 + 1 + 8;
const INFO = 'almighty-relay-v1';
const DIRECTION_TAGS: Readonly<Record<RelayRole, Uint8Array>> = {
  host: new TextEncoder().encode('h->e'),
  edge: new TextEncoder().encode('e->h'),
};
const ROOM_ID = /^[A-Za-z0-9_-]{22,128}$/;

const buf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('invalid base64url');
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

export async function generateIdentity(): Promise<Identity> {
  const pair = (await subtle().generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: CryptoKey; privateKey: CryptoKey };
  const publicKey = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey };
}

export function generateRoomId(): string {
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

function serial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}

function nonce(tag: Uint8Array, counter: bigint): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12);
  out.set(tag, 0);
  new DataView(out.buffer).setBigUint64(4, counter);
  return out;
}

export async function deriveSession(args: { myPrivateKey: CryptoKey; myPublic: Uint8Array; peerPublic: Uint8Array; role: RelayRole }): Promise<RelaySession> {
  const { myPrivateKey, myPublic, peerPublic, role } = args;
  if (peerPublic.byteLength !== 32) throw new Error('peer public key must be 32 bytes');
  const peerKey = await subtle().importKey('raw', buf(peerPublic), { name: 'X25519' }, false, []);
  const shared = await subtle().deriveBits({ name: 'X25519', public: peerKey }, myPrivateKey, 256);
  const [hostPub, edgePub] = role === 'host' ? [myPublic, peerPublic] : [peerPublic, myPublic];
  const salt = await subtle().digest('SHA-256', buf(new Uint8Array([...hostPub, ...edgePub])));
  const ikm = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const okm = new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(INFO) }, ikm, 512));
  const aes = (raw: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> => subtle().importKey('raw', buf(raw), { name: 'AES-GCM' }, false, [usage]);
  const hostToEdge = okm.subarray(0, 32);
  const edgeToHost = okm.subarray(32, 64);
  const peer: RelayRole = role === 'host' ? 'edge' : 'host';
  const sendKey = await aes(role === 'host' ? hostToEdge : edgeToHost, 'encrypt');
  const recvKey = await aes(role === 'host' ? edgeToHost : hostToEdge, 'decrypt');
  const queue = serial();
  let sent = 0n;
  let accepted = 0n;

  const seal = (data: string | Uint8Array): Promise<Uint8Array> =>
    queue(async () => {
      sent += 1n;
      const header = new Uint8Array(ENVELOPE_HEADER);
      header[0] = ENVELOPE_MAGIC;
      header[1] = typeof data === 'string' ? 0 : 1;
      new DataView(header.buffer).setBigUint64(2, sent);
      const plain = typeof data === 'string' ? new TextEncoder().encode(data) : buf(data);
      const cipher = await subtle().encrypt({ name: 'AES-GCM', iv: nonce(DIRECTION_TAGS[role], sent), additionalData: header }, sendKey, plain);
      const out = new Uint8Array(ENVELOPE_HEADER + cipher.byteLength);
      out.set(header, 0);
      out.set(new Uint8Array(cipher), ENVELOPE_HEADER);
      return out;
    });

  const open = (envelope: Uint8Array): Promise<Opened> =>
    queue(async () => {
      if (envelope.byteLength < ENVELOPE_HEADER + 16 || envelope[0] !== ENVELOPE_MAGIC) throw new Error('malformed envelope');
      const type = envelope[1];
      if (type !== 0 && type !== 1) throw new Error('unknown envelope type');
      const counter = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength).getBigUint64(2);
      if (counter <= accepted) throw new Error('replayed envelope');
      const header = buf(envelope.subarray(0, ENVELOPE_HEADER));
      const plain = new Uint8Array(
        await subtle().decrypt({ name: 'AES-GCM', iv: nonce(DIRECTION_TAGS[peer], counter), additionalData: header }, recvKey, buf(envelope.subarray(ENVELOPE_HEADER))),
      );
      accepted = counter;
      return type === 0 ? { type: 'text', text: new TextDecoder().decode(plain) } : { type: 'binary', bytes: plain };
    });

  return { seal, open };
}

export function encodeRelayHello(role: RelayRole, pub: Uint8Array, nonce?: string): string {
  return JSON.stringify({ t: 'relay.hello', role, pub: toBase64Url(pub), ...(nonce ? { nonce } : {}) } satisfies RelayHello);
}

export function parseRelayHello(
  text: string,
  pinned?: Uint8Array,
): { ok: true; role: RelayRole; pub: Uint8Array; nonce?: string } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid JSON' };
  }
  const hello = value as Partial<RelayHello> | null;
  if (typeof hello !== 'object' || hello === null || hello.t !== 'relay.hello') return { ok: false, error: 'not a relay.hello' };
  if (hello.role !== 'host' && hello.role !== 'edge') return { ok: false, error: 'invalid role' };
  if (typeof hello.pub !== 'string') return { ok: false, error: 'missing pub' };
  let pub: Uint8Array;
  try {
    pub = fromBase64Url(hello.pub);
  } catch {
    return { ok: false, error: 'pub is not base64url' };
  }
  if (pub.byteLength !== 32) return { ok: false, error: 'pub must be 32 bytes' };
  if (pinned && !sameBytes(pinned, pub)) return { ok: false, error: 'pub does not match pinned key' };
  return { ok: true, role: hello.role, pub, ...(typeof hello.nonce === 'string' ? { nonce: hello.nonce } : {}) };
}

export function pairingCode(pairing: Pairing): string {
  const params = new URLSearchParams({ relay: pairing.relayUrl, room: pairing.roomId, key: toBase64Url(pairing.hostPub) });
  return `almighty://pair?${params}`;
}

export function parsePairingCode(code: string): { ok: true; pairing: Pairing } | { ok: false; error: string } {
  if (!code.startsWith('almighty://pair?')) return { ok: false, error: 'not a pairing code' };
  const params = new URLSearchParams(code.slice('almighty://pair?'.length));
  const relayUrl = params.get('relay') ?? '';
  const roomId = params.get('room') ?? '';
  if (!/^wss?:\/\/[^\s]+$/.test(relayUrl)) return { ok: false, error: 'relay must be a ws:// or wss:// URL' };
  if (!ROOM_ID.test(roomId)) return { ok: false, error: 'invalid room id' };
  let hostPub: Uint8Array;
  try {
    hostPub = fromBase64Url(params.get('key') ?? '');
  } catch {
    return { ok: false, error: 'key is not base64url' };
  }
  if (hostPub.byteLength !== 32) return { ok: false, error: 'key must be 32 bytes' };
  return { ok: true, pairing: { relayUrl, roomId, hostPub } };
}
