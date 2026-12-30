import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdpcmDecoder,
  createAdpcmEncoder,
  createVad,
  decodeWav,
  encodeWav,
  float32ToPcm16,
  pcm16ToFloat32,
  resamplePcm16,
  rms,
  type VadEvent,
} from '../src/audio.ts';

const samples = (pcm: Uint8Array): number[] => {
  const dv = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return Array.from({ length: pcm.byteLength >> 1 }, (_, i) => dv.getInt16(i * 2, true));
};

const fromSamples = (values: readonly number[]): Uint8Array => {
  const out = new Uint8Array(values.length * 2);
  const dv = new DataView(out.buffer);
  values.forEach((v, i) => dv.setInt16(i * 2, v, true));
  return out;
};

const sine = (n: number, amp: number, freq = 440, rate = 16000): Uint8Array =>
  fromSamples(Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate))));

test('pcm16 is little-endian and converts to and from float32', () => {
  const pcm = fromSamples([0, 1, -1, 32767, -32768]);
  assert.deepEqual(Array.from(pcm.subarray(0, 6)), [0, 0, 1, 0, 255, 255]);
  const f = pcm16ToFloat32(pcm);
  assert.deepEqual(Array.from(f), [0, 1 / 32768, -1 / 32768, 32767 / 32768, -1]);
  assert.deepEqual(samples(float32ToPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]))), [0, 32767, -32768, 32767, -32768, 16384]);
});

test('rms of a full-scale square wave is 1 and of silence is 0', () => {
  assert.equal(rms(fromSamples([-32768, -32768])), 1);
  assert.equal(rms(new Uint8Array(64)), 0);
  assert.equal(rms(new Uint8Array(0)), 0);
  assert.ok(Math.abs(rms(sine(16000, 16384)) - 0.5 / Math.SQRT2) < 1e-3);
});

test('wav encodes a 44-byte PCM header and decodes back', () => {
  const pcm = sine(100, 1000);
  const wav = encodeWav(pcm);
  assert.equal(wav.byteLength, 44 + pcm.byteLength);
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), 'RIFF');
  const dv = new DataView(wav.buffer);
  assert.equal(dv.getUint32(24, true), 16000);
  assert.equal(dv.getUint32(28, true), 32000);
  assert.deepEqual(decodeWav(wav), { sampleRate: 16000, channels: 1, pcm });
  const stereo = decodeWav(encodeWav(pcm, 48000, 2));
  assert.equal(stereo.sampleRate, 48000);
  assert.equal(stereo.channels, 2);
  assert.throws(() => decodeWav(new Uint8Array(20)), Error);
});

test('IMA ADPCM packs two samples per byte and round-trips a tone within bound', () => {
  const pcm = sine(1600, 12000);
  const enc = createAdpcmEncoder();
  const encoded = enc.encode(pcm);
  assert.equal(encoded.byteLength, 800);
  const decoded = samples(createAdpcmDecoder().decode(encoded));
  const original = samples(pcm);
  assert.equal(decoded.length, original.length);
  let errSq = 0;
  let sigSq = 0;
  for (let i = 100; i < original.length; i++) {
    errSq += (decoded[i]! - original[i]!) ** 2;
    sigSq += original[i]! ** 2;
  }
  const snrDb = 10 * Math.log10(sigSq / errSq);
  assert.ok(snrDb > 20, `SNR ${snrDb.toFixed(1)} dB`);
});

test('ADPCM encoder state carries across odd-sized chunks', () => {
  const pcm = sine(1001, 8000);
  const whole = createAdpcmEncoder();
  const oneShot = [whole.encode(pcm), whole.flush()];
  const chunked = createAdpcmEncoder();
  const parts = [chunked.encode(pcm.subarray(0, 6)), chunked.encode(pcm.subarray(6, 1002)), chunked.encode(pcm.subarray(1002)), chunked.flush()];
  const concat = (xs: Uint8Array[]) => Uint8Array.from(xs.flatMap((x) => Array.from(x)));
  assert.deepEqual(concat(parts), concat(oneShot));
  assert.equal(concat(oneShot).byteLength, 501);
});

test('resample changes length by the rate ratio and preserves a slow ramp', () => {
  const ramp = fromSamples(Array.from({ length: 480 }, (_, i) => i * 10));
  const down = resamplePcm16(ramp, 48000, 16000);
  assert.equal(down.byteLength, 160 * 2);
  assert.deepEqual(samples(down).slice(0, 4), [0, 30, 60, 90]);
  const up = resamplePcm16(down, 16000, 32000);
  assert.equal(up.byteLength, 320 * 2);
  assert.deepEqual(samples(up).slice(0, 3), [0, 15, 30]);
  assert.deepEqual(resamplePcm16(ramp, 16000, 16000), ramp);
});

const frame = (ms: number, loud: boolean): Uint8Array => (loud ? sine(16 * ms, 8000) : new Uint8Array(32 * ms));

test('VAD emits start with one second of preroll, audio while speaking, end after hangover', () => {
  const vad = createVad();
  const events: VadEvent[] = [];
  events.push(...vad.push(frame(2000, false)));
  assert.equal(events.length, 0);
  events.push(...vad.push(frame(200, true)));
  const start = events[0];
  assert.equal(start?.type, 'start');
  assert.equal(start?.type === 'start' && start.preroll.byteLength, 32000);
  assert.ok(events.slice(1).every((e) => e.type === 'audio'));
  assert.equal(events.length, 1 + 10);
  assert.equal(vad.speaking, true);

  const tail = vad.push(frame(580, false));
  assert.ok(tail.every((e) => e.type === 'audio'));
  assert.equal(vad.speaking, true);
  const ending = vad.push(frame(20, false));
  assert.deepEqual(ending.map((e) => e.type), ['audio', 'end']);
  assert.equal(vad.speaking, false);
});

test('VAD reassembles frames split across pushes and brief pauses do not end speech', () => {
  const vad = createVad({ prerollMs: 100 });
  const loud = frame(100, true);
  const events: VadEvent[] = [];
  for (let o = 0; o < loud.byteLength; o += 333) events.push(...vad.push(loud.subarray(o, o + 333)));
  assert.equal(events.filter((e) => e.type === 'audio').length, 5);
  assert.equal(events[0]?.type === 'start' && events[0].preroll.byteLength, 0);
  const more = [...vad.push(frame(300, false)), ...vad.push(frame(100, true))];
  assert.ok(more.every((e) => e.type === 'audio'));
  assert.deepEqual(vad.flush(), [{ type: 'end' }]);
  assert.deepEqual(vad.flush(), []);
});
