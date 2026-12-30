const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const sampleCount = (pcm16: Uint8Array): number => pcm16.byteLength >> 1;

export function pcm16ToFloat32(pcm16: Uint8Array): Float32Array {
  const dv = view(pcm16);
  const out = new Float32Array(sampleCount(pcm16));
  for (let i = 0; i < out.length; i++) out[i] = dv.getInt16(i * 2, true) / 32768;
  return out;
}

export function float32ToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const dv = view(out);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] ?? 0));
    dv.setInt16(i * 2, v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), true);
  }
  return out;
}

export function rms(pcm16: Uint8Array): number {
  const n = sampleCount(pcm16);
  if (n === 0) return 0;
  const dv = view(pcm16);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = dv.getInt16(i * 2, true) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

export function rmsDb(pcm16: Uint8Array): number {
  const r = rms(pcm16);
  return r > 0 ? 20 * Math.log10(r) : -Infinity;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function encodeWav(pcm16: Uint8Array, sampleRate = 16000, channels = 1): Uint8Array {
  const header = new Uint8Array(44);
  const dv = view(header);
  header.set(ascii('RIFF'), 0);
  dv.setUint32(4, 36 + pcm16.byteLength, true);
  header.set(ascii('WAVE'), 8);
  header.set(ascii('fmt '), 12);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * channels * 2, true);
  dv.setUint16(32, channels * 2, true);
  dv.setUint16(34, 16, true);
  header.set(ascii('data'), 36);
  dv.setUint32(40, pcm16.byteLength, true);
  return concatBytes([header, pcm16]);
}

export interface DecodedWav {
  readonly sampleRate: number;
  readonly channels: number;
  readonly pcm: Uint8Array;
}

export function decodeWav(bytes: Uint8Array): DecodedWav {
  const dv = view(bytes);
  const tag = (o: number): string => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let fmt: { sampleRate: number; channels: number } | null = null;
  for (let o = 12; o + 8 <= bytes.byteLength; ) {
    const id = tag(o);
    const size = dv.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      const format = dv.getUint16(body, true);
      const bits = dv.getUint16(body + 14, true);
      if (format !== 1 || bits !== 16) throw new Error(`unsupported WAV format ${format}/${bits}-bit`);
      fmt = { channels: dv.getUint16(body + 2, true), sampleRate: dv.getUint32(body + 4, true) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data chunk before fmt chunk');
      return { ...fmt, pcm: bytes.slice(body, Math.min(body + size, bytes.byteLength)) };
    }
    o = body + size + (size & 1);
  }
  throw new Error('WAV has no data chunk');
}

const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];

const IMA_STEP = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130,
  143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282,
  1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630,
  9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

interface ImaState {
  predictor: number;
  index: number;
}

const clampIndex = (i: number): number => Math.max(0, Math.min(88, i));

function imaDecodeNibble(s: ImaState, nibble: number): number {
  const step = IMA_STEP[s.index]!;
  let diff = step >> 3;
  if (nibble & 4) diff += step;
  if (nibble & 2) diff += step >> 1;
  if (nibble & 1) diff += step >> 2;
  s.predictor = Math.max(-32768, Math.min(32767, s.predictor + (nibble & 8 ? -diff : diff)));
  s.index = clampIndex(s.index + IMA_INDEX[nibble]!);
  return s.predictor;
}

function imaEncodeSample(s: ImaState, sample: number): number {
  const step = IMA_STEP[s.index]!;
  let diff = sample - s.predictor;
  let nibble = 0;
  if (diff < 0) {
    nibble = 8;
    diff = -diff;
  }
  if (diff >= step) {
    nibble |= 4;
    diff -= step;
  }
  if (diff >= step >> 1) {
    nibble |= 2;
    diff -= step >> 1;
  }
  if (diff >= step >> 2) nibble |= 1;
  imaDecodeNibble(s, nibble);
  return nibble;
}

export interface AdpcmEncoder {
  encode(pcm16: Uint8Array): Uint8Array;
  flush(): Uint8Array;
  reset(): void;
}

export interface AdpcmDecoder {
  decode(adpcm: Uint8Array): Uint8Array;
  reset(): void;
}

export function createAdpcmEncoder(): AdpcmEncoder {
  const state: ImaState = { predictor: 0, index: 0 };
  let pending: number | null = null;
  return {
    encode(pcm16) {
      const dv = view(pcm16);
      const n = sampleCount(pcm16);
      const out = new Uint8Array((n + (pending === null ? 0 : 1)) >> 1);
      let o = 0;
      for (let i = 0; i < n; i++) {
        const nibble = imaEncodeSample(state, dv.getInt16(i * 2, true));
        if (pending === null) pending = nibble;
        else {
          out[o++] = pending | (nibble << 4);
          pending = null;
        }
      }
      return out;
    },
    flush() {
      if (pending === null) return new Uint8Array(0);
      const out = Uint8Array.of(pending);
      pending = null;
      return out;
    },
    reset() {
      state.predictor = 0;
      state.index = 0;
      pending = null;
    },
  };
}

export function createAdpcmDecoder(): AdpcmDecoder {
  const state: ImaState = { predictor: 0, index: 0 };
  return {
    decode(adpcm) {
      const out = new Uint8Array(adpcm.byteLength * 4);
      const dv = view(out);
      for (let i = 0; i < adpcm.byteLength; i++) {
        const b = adpcm[i]!;
        dv.setInt16(i * 4, imaDecodeNibble(state, b & 15), true);
        dv.setInt16(i * 4 + 2, imaDecodeNibble(state, b >> 4), true);
      }
      return out;
    },
    reset() {
      state.predictor = 0;
      state.index = 0;
    },
  };
}

export function resamplePcm16(pcm16: Uint8Array, from: number, to: number): Uint8Array {
  if (from === to) return pcm16.slice();
  const src = view(pcm16);
  const n = sampleCount(pcm16);
  const outN = Math.floor((n * to) / from);
  const out = new Uint8Array(outN * 2);
  const dst = view(out);
  for (let i = 0; i < outN; i++) {
    const pos = (i * from) / to;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, n - 1);
    const t = pos - i0;
    const a = src.getInt16(i0 * 2, true);
    const b = src.getInt16(i1 * 2, true);
    dst.setInt16(i * 2, Math.round(a + (b - a) * t), true);
  }
  return out;
}

export type VadEvent =
  | { readonly type: 'start'; readonly preroll: Uint8Array }
  | { readonly type: 'audio'; readonly pcm: Uint8Array }
  | { readonly type: 'end' };

export interface Vad {
  push(pcm16: Uint8Array): VadEvent[];
  flush(): VadEvent[];
  readonly speaking: boolean;
}

export function createVad({
  sampleRate = 16000,
  frameMs = 20,
  prerollMs = 1000,
  thresholdDb = -45,
  hangoverMs = 600,
}: { sampleRate?: number; frameMs?: number; prerollMs?: number; thresholdDb?: number; hangoverMs?: number } = {}): Vad {
  const frameBytes = Math.max(2, Math.round((sampleRate * frameMs) / 1000) * 2);
  const prerollFrames = Math.max(0, Math.round(prerollMs / frameMs));
  let carry = new Uint8Array(0);
  let preroll: Uint8Array[] = [];
  let speaking = false;
  let silentMs = 0;

  const onFrame = (frame: Uint8Array, out: VadEvent[]): void => {
    const loud = rmsDb(frame) > thresholdDb;
    if (!speaking) {
      if (!loud) {
        preroll.push(frame);
        if (preroll.length > prerollFrames) preroll.shift();
        return;
      }
      speaking = true;
      silentMs = 0;
      out.push({ type: 'start', preroll: concatBytes(preroll) });
      preroll = [];
      out.push({ type: 'audio', pcm: frame });
      return;
    }
    out.push({ type: 'audio', pcm: frame });
    silentMs = loud ? 0 : silentMs + frameMs;
    if (silentMs >= hangoverMs) {
      speaking = false;
      silentMs = 0;
      out.push({ type: 'end' });
    }
  };

  return {
    push(pcm16) {
      const out: VadEvent[] = [];
      const data = carry.byteLength > 0 ? concatBytes([carry, pcm16]) : pcm16;
      let o = 0;
      for (; o + frameBytes <= data.byteLength; o += frameBytes) onFrame(data.slice(o, o + frameBytes), out);
      carry = data.slice(o);
      return out;
    },
    flush() {
      carry = new Uint8Array(0);
      preroll = [];
      if (!speaking) return [];
      speaking = false;
      silentMs = 0;
      return [{ type: 'end' }];
    },
    get speaking() {
      return speaking;
    },
  };
}
