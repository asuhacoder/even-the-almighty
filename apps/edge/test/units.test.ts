import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeSystemMenu, createAdpcmDecoder, createManualClock, float32ToPcm16, SYSTEM_MENU_IDS } from '@almighty/stdlib';
import { MicCodec, StreamKind, TtsFormat, decodeBinary } from '@almighty/wire';
import { createAudioCapture } from '../src/audio-capture.ts';
import { createAudioSink } from '../src/audio-sink.ts';
import { FakeAudioContext } from './harness.ts';

const items = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ itemName: `u${i + from}`, itemID: i + from }));
const ids = (menu: ReturnType<typeof composeSystemMenu>) => (menu?.menuItems ?? []).map((m) => m.itemID);
const { talk, undo, exit } = SYSTEM_MENU_IDS;

test('composeSystemMenu appends Talk to AI, Undo, Exit App into the free tail slots up to 10', () => {
  assert.deepEqual(ids(composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: false })), [talk, undo, exit]);
  assert.deepEqual(ids(composeSystemMenu({ menuItems: items(7) }, { systemMenu: 'auto', safeMode: false })), [1, 2, 3, 4, 5, 6, 7, talk, undo, exit]);
  assert.deepEqual(ids(composeSystemMenu({ menuItems: items(8) }, { systemMenu: 'auto', safeMode: false })), [1, 2, 3, 4, 5, 6, 7, 8, talk, undo]);
  assert.deepEqual(ids(composeSystemMenu({ menuItems: items(10) }, { systemMenu: 'auto', safeMode: false })), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const twice = composeSystemMenu(composeSystemMenu({ menuItems: items(2) }, { systemMenu: 'auto', safeMode: false }), { systemMenu: 'auto', safeMode: false });
  assert.deepEqual(ids(twice), [1, 2, talk, undo, exit], 'idempotent');
});

test('composeSystemMenu manual leaves the menu to Userland unless Safe Mode', () => {
  const user = { menuItems: items(10) };
  assert.equal(composeSystemMenu(user, { systemMenu: 'manual', safeMode: false }), user);
  assert.equal(composeSystemMenu(undefined, { systemMenu: 'manual', safeMode: false }), undefined);
  assert.deepEqual(ids(composeSystemMenu(user, { systemMenu: 'manual', safeMode: true })), [1, 2, 3, 4, 5, 6, 7, talk, undo, exit]);
});

test('audio capture: one owner at a time, PCM16 by default, ADPCM4 when configured', async () => {
  const controls: unknown[][] = [];
  const frames: Uint8Array[] = [];
  const capture = createAudioCapture({ control: async (...a) => (controls.push(a), true), sendFrame: (b) => frames.push(b) });
  assert.equal(await capture.open('chat', 'phone'), true);
  assert.equal(await capture.open('userland', 'glasses'), false, 'busy');
  const pcm = float32ToPcm16(Float32Array.from({ length: 320 }, (_, i) => Math.sin(i / 5) * 0.5));
  capture.push({ audioPcm: pcm, speakerRole: 'self', direction: 12 });
  const first = decodeBinary(frames[0]!);
  assert.ok(first.ok && first.frame.kind === StreamKind.Mic);
  assert.equal(first.frame.codec, MicCodec.Pcm16);
  assert.equal(first.frame.source, 1);
  assert.equal(first.frame.speakerRole, 1);
  assert.equal(first.frame.direction, 12);
  assert.deepEqual(first.frame.payload, pcm);
  capture.configure({ codec: 'adpcm4' });
  capture.push({ audioPcm: pcm });
  const second = decodeBinary(frames[1]!);
  assert.ok(second.ok && second.frame.kind === StreamKind.Mic);
  assert.equal(second.frame.codec, MicCodec.Adpcm4);
  assert.equal(second.frame.payload.byteLength, 160);
  assert.equal(createAdpcmDecoder().decode(second.frame.payload).byteLength, pcm.byteLength);
  await capture.close('userland');
  assert.equal(capture.owner, 'chat', 'another owner cannot close it');
  await capture.close('chat');
  assert.deepEqual(controls, [[true, 'phone'], [false]]);
  capture.push({ audioPcm: pcm });
  assert.equal(frames.length, 2, 'no frames once closed');
});

test('audio capture VAD sends only speech with 1 s of preroll', async () => {
  const frames: Uint8Array[] = [];
  const capture = createAudioCapture({ control: async () => true, sendFrame: (b) => frames.push(b) });
  capture.configure({ vad: true });
  await capture.open('userland', 'glasses');
  const silence = new Uint8Array(16000 * 2 * 2);
  capture.push({ audioPcm: silence });
  assert.equal(frames.length, 0);
  const loud = float32ToPcm16(Float32Array.from({ length: 320 }, (_, i) => (i % 2 ? 0.5 : -0.5)));
  capture.push({ audioPcm: loud });
  const payload = (b: Uint8Array): number => {
    const d = decodeBinary(b);
    return d.ok && d.frame.kind === StreamKind.Mic ? d.frame.payload.byteLength : -1;
  };
  assert.equal(payload(frames[0]!), 16000 * 2, '1 s of preroll');
  assert.equal(payload(frames[1]!), loud.byteLength);
});

test('audio sink plays PCM chunks back to back, stops at once, suspends 1.5 s after the end', async () => {
  const clock = createManualClock();
  const changes: boolean[] = [];
  const sink = createAudioSink({ AudioContext: FakeAudioContext, clock, onPlaying: (p) => changes.push(p) });
  sink.control({ t: 'tts.control', action: 'start', streamId: 3 });
  const chunk = (seq: number) => ({ kind: StreamKind.Tts, streamId: 3, seq, format: TtsFormat.PcmS16le, sampleRate: 16000, final: false, payload: new Uint8Array(3200) }) as const;
  const ctx = FakeAudioContext.last!;
  const starts: number[] = [];
  const origin = ctx.createBufferSource.bind(ctx);
  ctx.createBufferSource = () => {
    const s = origin();
    const start = s.start.bind(s);
    s.start = (when?: number) => (starts.push(when ?? 0), start(when));
    return s;
  };
  sink.frame(chunk(0));
  sink.frame(chunk(1));
  sink.frame({ ...chunk(2), streamId: 99 });
  assert.deepEqual(starts, [0, 0.1], 'gapless: the second chunk starts where the first ends');
  sink.control({ t: 'tts.control', action: 'end', streamId: 3 });
  assert.equal(sink.playing, true);
  ctx.finish();
  assert.equal(sink.playing, false);
  assert.equal(sink.armedTimers, 1);
  clock.advance(1500);
  assert.equal(ctx.state, 'suspended');
  assert.equal(sink.armedTimers, 0);
  sink.control({ t: 'tts.control', action: 'start', streamId: 4 });
  assert.equal(ctx.state, 'running');
  sink.frame({ ...chunk(0), streamId: 4 });
  sink.stop();
  assert.equal(ctx.active.size, 0, 'stop() silences at once');
  assert.deepEqual(changes, [true, false, true, false]);
});
