import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioSourceCode, ImageFormat, MicCodec, SpeakerRoleCode, StreamKind, TtsFormat, decodeBinary, encodeBinary, type BinaryFrame } from '../src/index.ts';

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

const frames: BinaryFrame[] = [
  { kind: StreamKind.Mic, seq: 0xfffffffe, codec: MicCodec.Pcm16, source: AudioSourceCode.Glasses, speakerRole: SpeakerRoleCode.Self, direction: null, payload: bytes(1, 2, 3) },
  { kind: StreamKind.Mic, seq: 1, codec: MicCodec.Opus, source: AudioSourceCode.Phone, speakerRole: SpeakerRoleCode.Other, direction: -90, payload: bytes() },
  { kind: StreamKind.Mic, seq: 2, codec: MicCodec.Adpcm4, source: AudioSourceCode.Phone, speakerRole: SpeakerRoleCode.Unknown, direction: 32767, payload: bytes(9) },
  { kind: StreamKind.Tts, streamId: 5, seq: 9, format: TtsFormat.Mp3, sampleRate: 24000, final: true, payload: bytes(0xff, 0xfb) },
  { kind: StreamKind.Tts, streamId: 5, seq: 10, format: TtsFormat.PcmS16le, sampleRate: 16000, final: false, payload: bytes() },
  { kind: StreamKind.Image, containerID: 3, width: 288, height: 144, format: ImageFormat.Gray4Packed, payload: bytes(0x12, 0x34) },
  { kind: StreamKind.Image, containerID: 4, width: 1, height: 1, format: ImageFormat.Png, payload: bytes() },
  { kind: StreamKind.Asset, requestId: 77, mime: 'image/png', name: 'photo-é.png', payload: bytes(0x89, 0x50) },
  { kind: StreamKind.Asset, requestId: 78, mime: '', name: '', payload: bytes() },
];

test('every frame kind roundtrips', () => {
  for (const frame of frames) assert.deepEqual(decodeBinary(encodeBinary(frame)), { ok: true, frame });
});

test('decoding works on a subarray view at a nonzero offset', () => {
  const encoded = encodeBinary(frames[3]!);
  const padded = new Uint8Array(encoded.byteLength + 5);
  padded.set(encoded, 5);
  assert.deepEqual(decodeBinary(padded.subarray(5)), { ok: true, frame: frames[3] });
});

test('mic header is big-endian with null direction sentinel', () => {
  const encoded = encodeBinary(frames[0]!);
  assert.deepEqual([...encoded.subarray(0, 10)], [0x01, 0xff, 0xff, 0xff, 0xfe, 0, 0, 1, 0x80, 0x00]);
});

test('truncated frames are rejected at every cut point', () => {
  for (const frame of frames) {
    const encoded = encodeBinary(frame);
    const headerEnd = encoded.byteLength - frame.payload.byteLength;
    for (let cut = 0; cut < headerEnd; cut++) assert.equal(decodeBinary(encoded.subarray(0, cut)).ok, false, `kind ${frame.kind} cut ${cut}`);
  }
});

test('unknown kinds and codes are rejected', () => {
  assert.equal(decodeBinary(bytes(0x09, 0, 0)).ok, false);
  assert.equal(decodeBinary(bytes(0x01, 0, 0, 0, 0, 9, 0, 0, 0, 0)).ok, false);
  assert.equal(decodeBinary(bytes(0x03, 0, 0, 0, 0, 0, 1, 0, 1, 7)).ok, false);
});

test('out of range direction is refused on encode', () => {
  assert.throws(() => encodeBinary({ ...(frames[0] as Extract<BinaryFrame, { kind: 1 }>), direction: -32768 }));
});
