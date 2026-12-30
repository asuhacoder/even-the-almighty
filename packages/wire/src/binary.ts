export const StreamKind = { Mic: 0x01, Tts: 0x02, Image: 0x03, Asset: 0x04 } as const;
export const MicCodec = { Pcm16: 0, Adpcm4: 1, Opus: 2 } as const;
export const AudioSourceCode = { Glasses: 0, Phone: 1 } as const;
export const SpeakerRoleCode = { Unknown: 0, Self: 1, Other: 2 } as const;
export const TtsFormat = { PcmS16le: 0, Mp3: 1, Wav: 2, Opus: 3, Aac: 4 } as const;
export const ImageFormat = { Gray4Packed: 0, Png: 1 } as const;

type ValueOf<T> = T[keyof T];
export type MicCodec = ValueOf<typeof MicCodec>;
export type AudioSourceCode = ValueOf<typeof AudioSourceCode>;
export type SpeakerRoleCode = ValueOf<typeof SpeakerRoleCode>;
export type TtsFormat = ValueOf<typeof TtsFormat>;
export type ImageFormat = ValueOf<typeof ImageFormat>;

export interface MicFrame {
  kind: typeof StreamKind.Mic;
  seq: number;
  codec: MicCodec;
  source: AudioSourceCode;
  speakerRole: SpeakerRoleCode;
  direction: number | null;
  payload: Uint8Array;
}

export interface TtsFrame {
  kind: typeof StreamKind.Tts;
  streamId: number;
  seq: number;
  format: TtsFormat;
  sampleRate: number;
  final: boolean;
  payload: Uint8Array;
}

export interface ImageFrame {
  kind: typeof StreamKind.Image;
  containerID: number;
  width: number;
  height: number;
  format: ImageFormat;
  payload: Uint8Array;
}

export interface AssetFrame {
  kind: typeof StreamKind.Asset;
  requestId: number;
  mime: string;
  name: string;
  payload: Uint8Array;
}

export type BinaryFrame = MicFrame | TtsFrame | ImageFrame | AssetFrame;

const NULL_DIRECTION = -32768;
const MIC_HEADER = 4 + 1 + 1 + 1 + 2;
const TTS_HEADER = 4 + 4 + 1 + 4 + 1;
const IMAGE_HEADER = 4 + 2 + 2 + 1;

function frame(kind: number, headerBytes: number, payload: Uint8Array): { out: Uint8Array; view: DataView } {
  const out = new Uint8Array(1 + headerBytes + payload.byteLength);
  out[0] = kind;
  out.set(payload, 1 + headerBytes);
  return { out, view: new DataView(out.buffer, 1, headerBytes) };
}

function encodeDirection(direction: number | null): number {
  if (direction === null) return NULL_DIRECTION;
  if (!Number.isInteger(direction) || direction < -32767 || direction > 32767) throw new RangeError(`direction out of range: ${direction}`);
  return direction;
}

export function encodeBinary(f: BinaryFrame): Uint8Array {
  switch (f.kind) {
    case StreamKind.Mic: {
      const { out, view } = frame(f.kind, MIC_HEADER, f.payload);
      view.setUint32(0, f.seq);
      view.setUint8(4, f.codec);
      view.setUint8(5, f.source);
      view.setUint8(6, f.speakerRole);
      view.setInt16(7, encodeDirection(f.direction));
      return out;
    }
    case StreamKind.Tts: {
      const { out, view } = frame(f.kind, TTS_HEADER, f.payload);
      view.setUint32(0, f.streamId);
      view.setUint32(4, f.seq);
      view.setUint8(8, f.format);
      view.setUint32(9, f.sampleRate);
      view.setUint8(13, f.final ? 1 : 0);
      return out;
    }
    case StreamKind.Image: {
      const { out, view } = frame(f.kind, IMAGE_HEADER, f.payload);
      view.setUint32(0, f.containerID);
      view.setUint16(4, f.width);
      view.setUint16(6, f.height);
      view.setUint8(8, f.format);
      return out;
    }
    case StreamKind.Asset: {
      if (!/^[\x20-\x7e]*$/.test(f.mime) || f.mime.length > 0xff) throw new RangeError('mime must be printable ASCII of at most 255 bytes');
      const name = new TextEncoder().encode(f.name);
      if (name.byteLength > 0xffff) throw new RangeError('name exceeds 65535 bytes');
      const header = 4 + 1 + f.mime.length + 2 + name.byteLength;
      const { out, view } = frame(f.kind, header, f.payload);
      view.setUint32(0, f.requestId);
      view.setUint8(4, f.mime.length);
      for (let i = 0; i < f.mime.length; i++) view.setUint8(5 + i, f.mime.charCodeAt(i));
      view.setUint16(5 + f.mime.length, name.byteLength);
      out.set(name, 1 + 7 + f.mime.length);
      return out;
    }
  }
}

function oneOf<T extends Readonly<Record<string, number>>>(table: T, value: number): value is ValueOf<T> {
  return Object.values(table).includes(value);
}

type Decoded = { ok: true; frame: BinaryFrame } | { ok: false; error: string };

export function decodeBinary(bytes: Uint8Array): Decoded {
  if (bytes.byteLength < 1) return { ok: false, error: 'empty frame' };
  const kind = bytes[0];
  const view = new DataView(bytes.buffer, bytes.byteOffset + 1, bytes.byteLength - 1);
  const rest = (offset: number): Uint8Array => bytes.slice(1 + offset);
  const truncated = { ok: false, error: `truncated frame of kind ${kind}` } as const;
  switch (kind) {
    case StreamKind.Mic: {
      if (view.byteLength < MIC_HEADER) return truncated;
      const codec = view.getUint8(4);
      const source = view.getUint8(5);
      const speakerRole = view.getUint8(6);
      if (!oneOf(MicCodec, codec)) return { ok: false, error: `unknown mic codec ${codec}` };
      if (!oneOf(AudioSourceCode, source)) return { ok: false, error: `unknown audio source ${source}` };
      if (!oneOf(SpeakerRoleCode, speakerRole)) return { ok: false, error: `unknown speaker role ${speakerRole}` };
      const direction = view.getInt16(7);
      return {
        ok: true,
        frame: { kind, seq: view.getUint32(0), codec, source, speakerRole, direction: direction === NULL_DIRECTION ? null : direction, payload: rest(MIC_HEADER) },
      };
    }
    case StreamKind.Tts: {
      if (view.byteLength < TTS_HEADER) return truncated;
      const format = view.getUint8(8);
      if (!oneOf(TtsFormat, format)) return { ok: false, error: `unknown tts format ${format}` };
      return {
        ok: true,
        frame: { kind, streamId: view.getUint32(0), seq: view.getUint32(4), format, sampleRate: view.getUint32(9), final: (view.getUint8(13) & 1) === 1, payload: rest(TTS_HEADER) },
      };
    }
    case StreamKind.Image: {
      if (view.byteLength < IMAGE_HEADER) return truncated;
      const format = view.getUint8(8);
      if (!oneOf(ImageFormat, format)) return { ok: false, error: `unknown image format ${format}` };
      return { ok: true, frame: { kind, containerID: view.getUint32(0), width: view.getUint16(4), height: view.getUint16(6), format, payload: rest(IMAGE_HEADER) } };
    }
    case StreamKind.Asset: {
      if (view.byteLength < 5) return truncated;
      const mimeLen = view.getUint8(4);
      if (view.byteLength < 7 + mimeLen) return truncated;
      const nameLen = view.getUint16(5 + mimeLen);
      const header = 7 + mimeLen + nameLen;
      if (view.byteLength < header) return truncated;
      let mime = '';
      for (let i = 0; i < mimeLen; i++) mime += String.fromCharCode(view.getUint8(5 + i));
      let name: string;
      try {
        name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(1 + 7 + mimeLen, 1 + header));
      } catch {
        return { ok: false, error: 'asset name is not valid UTF-8' };
      }
      return { ok: true, frame: { kind, requestId: view.getUint32(0), mime, name, payload: rest(header) } };
    }
    default:
      return { ok: false, error: `unknown frame kind ${kind}` };
  }
}
