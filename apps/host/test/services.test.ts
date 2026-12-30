import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdpcmEncoder } from '@almighty/stdlib';
import { AudioSourceCode, MicCodec, SpeakerRoleCode, StreamKind, TtsFormat, decodeBinary, type HostToEdge } from '@almighty/wire';
import { createMediaServices } from '../src/services.ts';

const PCM_PLUGIN = `export default {
  id: 'fake-pcm',
  async *synthesize(req, ctx) {
    for (let i = 0; i < 3; i++) {
      if (req.text === 'slow') await new Promise((r) => setTimeout(r, 50));
      yield { format: 'pcm_s16le', sampleRate: 16000, data: new Uint8Array([i, i]) };
    }
  },
};
`;

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'almighty-media-'));
  const messages: HostToEdge[] = [];
  const frames: Uint8Array[] = [];
  const rpcs: unknown[] = [];
  const link = {
    send: (m: HostToEdge) => (messages.push(m), true),
    sendBinary: (b: Uint8Array) => (frames.push(b), true),
    rpc: async (calls: readonly unknown[]) => {
      rpcs.push(...calls);
      return [true];
    },
  };
  return { dir, messages, frames, rpcs, link, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('without a TTS plugin speech goes to the Edge as web-speech', async () => {
  const h = harness();
  try {
    const media = await createMediaServices({ userlandDir: h.dir, secrets: {}, link: h.link, log: () => {} });
    await media.speak('hi', { language: 'ja-JP' });
    assert.deepEqual(h.messages, [{ t: 'edge.custom', topic: 'tts.speak', data: { text: 'hi', lang: 'ja-JP', rate: undefined } }]);
    await assert.rejects(media.transcribe(new Uint8Array(4)), /no STT plugin/);
  } finally {
    h.cleanup();
  }
});

test('a PCM plugin streams 0x02 frames between tts.control start and end, last frame final', async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, 'plugins'));
    writeFileSync(join(h.dir, 'plugins', 'tts.ts'), PCM_PLUGIN);
    const media = await createMediaServices({ userlandDir: h.dir, secrets: {}, link: h.link, log: () => {} });
    assert.equal(media.plugins.tts?.id, 'fake-pcm');
    await media.speak('fast');
    assert.deepEqual(h.messages.map((m) => (m.t === 'tts.control' ? m.action : m.t)), ['start', 'end']);
    assert.deepEqual(h.messages[0], { t: 'tts.control', action: 'start', streamId: 1, format: TtsFormat.PcmS16le, sampleRate: 16000 });
    const decoded = h.frames.map((f) => decodeBinary(f));
    assert.deepEqual(decoded.map((d) => d.ok && d.frame.kind === StreamKind.Tts && [d.frame.seq, d.frame.final]), [[0, false], [1, false], [2, true]]);
  } finally {
    h.cleanup();
  }
});

test('stopSpeech aborts synthesis and tells the Edge to stop', async () => {
  const h = harness();
  try {
    mkdirSync(join(h.dir, 'plugins'));
    writeFileSync(join(h.dir, 'plugins', 'tts.ts'), PCM_PLUGIN);
    const media = await createMediaServices({ userlandDir: h.dir, secrets: {}, link: h.link, log: () => {} });
    const speaking = media.speak('slow');
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(media.streams(), ['tts:1']);
    media.stopSpeech(true);
    await speaking;
    assert.equal(h.messages.at(-1)?.t, 'tts.control');
    assert.equal((h.messages.at(-1) as { action: string }).action, 'stop');
    assert.ok(!h.messages.some((m) => m.t === 'tts.control' && m.action === 'end'));
    assert.deepEqual(media.streams(), []);
  } finally {
    h.cleanup();
  }
});

test('os.mic drives audioControl and decodes ADPCM frames back to PCM16', async () => {
  const h = harness();
  try {
    const media = await createMediaServices({ userlandDir: h.dir, secrets: {}, link: h.link, log: () => {} });
    await media.micStart('phone');
    assert.equal(media.micOwned, true);
    assert.deepEqual(h.rpcs, [{ method: 'audioControl', args: [true, 'phone'] }]);
    const pcm = new Uint8Array(new Int16Array([0, 1000, 2000, 3000]).buffer);
    const adpcm = createAdpcmEncoder().encode(pcm);
    const chunk = media.micChunk({ kind: StreamKind.Mic, seq: 0, codec: MicCodec.Adpcm4, source: AudioSourceCode.Phone, speakerRole: SpeakerRoleCode.Self, direction: 12, payload: adpcm });
    assert.equal(chunk.pcm.byteLength, pcm.byteLength);
    assert.equal(chunk.source, 'phone');
    assert.equal(chunk.speakerRole, 'self');
    assert.equal(chunk.direction, 12);
    await media.micStop();
    assert.equal(media.micOwned, false);
  } finally {
    h.cleanup();
  }
});
