import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, SYSTEM_MENU_IDS, systemClock } from '../../../packages/stdlib/src/index.ts';
import { agentExtensions } from '../../../apps/host/src/agent-wiring.ts';
import { homePaths, loadHome } from '../../../apps/host/src/config.ts';
import { createPairing } from '../../../apps/host/src/relay-host.ts';
import { startHost, type StartedHost } from '../../../apps/host/src/runtime.ts';
import { initUserlandRepo } from '../../../apps/host/src/userland-git.ts';
import { userlandTemplate } from '../../../apps/host/src/userland-template.ts';
import { tempHome, until } from '../../../apps/host/test/support.ts';
import { boot, LINK_KEY, type Edge } from '../../../apps/edge/src/main.ts';
import type { WebSocketCtor } from '../../../apps/edge/src/link.ts';
import { audio, containerNames, createFakeBridge, createFakeEvents, createFakeSpeech, doubleTap, FakeAudioContext, menuClick, tap, type FakeBridge } from '../../../apps/edge/test/harness.ts';
import { createRelay } from '../../../apps/relay/src/main.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = resolve(here, '../../../apps/host/test/fixtures/fake-acp-agent.ts');
const GUARD_MS = 450;
const HELLO = 'Hello from the AI \u2200';

const AI_MAIN = `import { createStackRouter } from '@almighty/stdlib';
import type { Os } from '@almighty/host/userland';

export default function main(os: Os): void {
  const hello = {
    id: 'hello',
    render: () => ({
      textObject: [{ containerID: 1, containerName: 'hello', xPosition: 0, yPosition: 0, width: 576, height: 288, content: ${JSON.stringify(HELLO)}, isEventCapture: 1 }],
    }),
  };
  const router = createStackRouter({ root: hello, render: (screen) => void os.display.show(screen), clock: os.clock });
  os.input.on((ev) => {
    router.handle(ev);
  });
}
`;

const TRANSCRIPT = `write main.ts: ${AI_MAIN}`;

const STT_PLUGIN = `const transcript = ${JSON.stringify(TRANSCRIPT)};

export default {
  id: 'e2e-stt',
  async transcribe(audio) {
    const probe = Reflect.get(globalThis, 'almightyE2e');
    probe?.stt.push(audio.pcm16kMono.length);
    return audio.pcm16kMono.length > 0 ? transcript : '';
  },
};
`;

const TTS_PLUGIN = `export default {
  id: 'e2e-tts',
  async *synthesize(req, ctx) {
    const probe = Reflect.get(globalThis, 'almightyE2e');
    const call = { text: req.text, signal: ctx.signal, chunks: 0 };
    probe?.tts.push(call);
    for (let i = 0; i < 400 && !ctx.signal.aborted; i++) {
      call.chunks++;
      yield { format: 'pcm_s16le', sampleRate: 16000, data: new Uint8Array(1600) };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  },
};
`;

interface TtsCall {
  readonly text: string;
  readonly signal: AbortSignal;
  readonly chunks: number;
}

interface Probe {
  readonly stt: number[];
  readonly tts: TtsCall[];
}

const probe: Probe = { stt: [], tts: [] };
Reflect.set(globalThis, 'almightyE2e', probe);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Page = Record<string, unknown>;

const texts = (page: Page | null | undefined): string[] => {
  const list = page?.['textObject'];
  return Array.isArray(list) ? list.map((t) => String((t as Page)['content'] ?? '')) : [];
};

const menuIds = (page: Page | null | undefined): number[] => {
  const items = (page?.['menuObject'] as { menuItems?: { itemID: number }[] } | undefined)?.menuItems ?? [];
  return items.map((m) => m.itemID);
};

const isBlank = (page: Page | null | undefined): boolean => containerNames(page).join() === 'idle' && texts(page).join() === ' ';

async function seedSpeechPlugins(home: string): Promise<void> {
  const dir = homePaths(home).userland;
  const { repo } = await initUserlandRepo(dir, userlandTemplate());
  mkdirSync(join(dir, 'plugins'), { recursive: true });
  writeFileSync(join(dir, 'plugins', 'stt.ts'), STT_PLUGIN);
  writeFileSync(join(dir, 'plugins', 'tts.ts'), TTS_PLUGIN);
  await repo.snapshot('Add the e2e speech plugins');
}

async function bootEdge(fake: FakeBridge): Promise<Edge> {
  FakeAudioContext.last = null;
  return boot({
    bridge: fake.bridge,
    clock: systemClock,
    WebSocket: globalThis.WebSocket as unknown as WebSocketCtor,
    events: createFakeEvents(),
    AudioContext: FakeAudioContext,
    speech: createFakeSpeech(),
  });
}

function callsAfter(fake: FakeBridge, from: number, method: string): { index: number; args: readonly unknown[] }[] {
  const out: { index: number; args: readonly unknown[] }[] = [];
  fake.calls.forEach((c, index) => {
    if (index >= from && c.method === method) out.push({ index, args: c.args });
  });
  return out;
}

const PAGE_METHODS = new Set(['createStartUpPageContainer', 'rebuildPageContainer']);

async function drawnSince(fake: FakeBridge, from: number, what: string, check: (page: Page) => boolean, timeoutMs = 5000): Promise<Page> {
  return until(
    () => {
      for (let i = from; i < fake.calls.length; i++) {
        const c = fake.calls[i]!;
        if (PAGE_METHODS.has(c.method) && check(c.args[0] as Page)) return c.args[0] as Page;
      }
      return null;
    },
    timeoutMs,
    what,
  );
}

async function screenWith(fake: FakeBridge, what: string, check: (page: Page) => boolean, timeoutMs = 5000): Promise<Page> {
  return until(() => (fake.screen && check(fake.screen) ? fake.screen : null), timeoutMs, what);
}

interface McpContent {
  readonly type: string;
  readonly text?: string;
  readonly mimeType?: string;
  readonly data?: string;
}

async function mcpCall(host: StartedHost, token: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; content: McpContent[] }> {
  const res = await fetch(`${host.url}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (res.status !== 200) return { status: res.status, content: [] };
  const body = (await res.json()) as { result?: { content: McpContent[]; isError?: boolean } };
  assert.notEqual(body.result?.isError, true, JSON.stringify(body));
  return { status: res.status, content: body.result?.content ?? [] };
}

function layoutOf(content: readonly McpContent[]): { containers: { name?: string; bytes?: number }[] } {
  const block = content.find((c) => c.type === 'text');
  assert.ok(block?.text, 'a text block with the layout JSON');
  return JSON.parse(block.text) as { containers: { name?: string; bytes?: number }[] };
}

test('the real Host and the real Edge: wake, voice self-rewrite, visual MCP, speech, undo, exit', async (t) => {
  const { home, cleanup } = tempHome({ probationSec: 1, handlerTimeoutMs: 2000 });
  await seedSpeechPlugins(home);
  const host = await startHost({ home, extensions: agentExtensions(loadHome(home), [process.execPath, FAKE_AGENT]) });
  const url = `ws://127.0.0.1:${host.port}/edge`;
  const fake = createFakeBridge({ storage: new Map([[LINK_KEY, JSON.stringify({ mode: 'direct', url, token: host.token })]]) });
  const edge = await bootEdge(fake);
  try {
    await t.test('1. blank idle: the startup page, then no bridge calls and no timers', async () => {
      const first = fake.calls[0];
      assert.equal(first?.method, 'createStartUpPageContainer');
      const page = first.args[0] as Page;
      assert.ok(isBlank(page), JSON.stringify(page));
      assert.deepEqual(menuIds(page), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
      await until(() => edge.link.online, 5000, 'welcome from the Host');
      await host.settled();
      await edge.settle();
      await sleep(200);
      const before = fake.calls.length;
      await sleep(1000);
      assert.deepEqual(fake.calls.slice(before), [], 'no bridge calls while idle');
      assert.equal(callsAfter(fake, 0, 'rebuildPageContainer').length, 0, 'the Host keeps the blank page the Edge already shows');
      assert.equal(edge.armedTimers(), 0);
      assert.equal(host.runtime.runtimeInfo().edgeConnected, true);
    });

    await t.test('2. a double-tap wakes the starter card', async () => {
      const from = fake.calls.length;
      fake.event(doubleTap());
      const page = await screenWith(fake, 'the starter card', (p) => texts(p).some((s) => s.includes('Almighty is running')));
      assert.ok(callsAfter(fake, from, 'rebuildPageContainer').length >= 1);
      assert.deepEqual(menuIds(page), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
    });

    const headBefore = (await host.runtime.history(1))[0]!.sha;

    await t.test('3. voice chat rewrites main.ts through the agent and deploys it', async () => {
      await sleep(GUARD_MS);
      const from = fake.calls.length;
      fake.event(tap());
      await drawnSince(fake, from, 'C1 listening', (p) => containerNames(p).includes('\u2200c1'));
      await until(() => fake.mic === 'glasses', 3000, 'the glasses mic on');
      assert.ok(callsAfter(fake, from, 'audioControl').some((c) => c.args[0] === true && c.args[1] === 'glasses'));

      for (let i = 0; i < 4; i++) fake.event(audio(320));
      await sleep(GUARD_MS);
      const tapAt = Date.now();
      const tapFrom = fake.calls.length;
      fake.event(tap());
      await until(() => fake.mic === false, 3000, 'the mic off after the tail');
      assert.ok(Date.now() - tapAt >= 380, 'the mic stays on for the 400 ms tail');
      await drawnSince(fake, tapFrom, 'C2 transcribing', (p) => containerNames(p).includes('\u2200c2'));
      const confirm = await screenWith(fake, 'C3 confirm', (p) => containerNames(p).includes('\u2200c3'));
      assert.ok(texts(confirm)[0]?.startsWith('write main.ts:'), 'C3 shows the transcript');
      assert.equal(probe.stt.length, 1);
      assert.equal(probe.stt[0], 4 * 320, 'every mic frame reached the STT plugin');

      await sleep(GUARD_MS);
      const sendFrom = fake.calls.length;
      fake.event(tap(0, '\u2200c3'));
      await drawnSince(fake, sendFrom, 'C4 thinking', (p) => containerNames(p).includes('\u2200c4'));
      const done = await screenWith(fake, 'C5 with the reply', (p) => containerNames(p).includes('\u2200c5'), 30_000);
      assert.match(texts(done)[0] ?? '', /wrote main\.ts/);

      const history = await host.runtime.history(5);
      assert.notEqual(history[0]?.sha, headBefore);
      assert.match(history[0]?.subject ?? '', /^AI: write main\.ts:/);
      assert.equal(await host.runtime.isDirty(), false);
    });

    await t.test('4. the visual MCP server shows and drives the live app', async () => {
      const denied = await mcpCall(host, host.token, 'inspect_display');
      assert.equal(denied.status, 401, 'the edge token does not open /mcp');

      const shown = await mcpCall(host, host.mcpToken, 'simulate_input', { kind: 'double_tap' });
      assert.ok(layoutOf(shown.content).containers.some((c) => c.name === 'hello'), 'simulate_input returns the new screen');

      const inspected = await mcpCall(host, host.mcpToken, 'inspect_display');
      const container = layoutOf(inspected.content).containers.find((c) => c.name === 'hello');
      assert.equal(container?.bytes, Buffer.byteLength(HELLO, 'utf8'));
      assert.notEqual(container?.bytes, HELLO.length, 'the count is in UTF-8 bytes, not characters');
      const image = inspected.content.find((c) => c.type === 'image');
      assert.equal(image?.mimeType, 'image/png');
      const png = new Uint8Array(Buffer.from(image!.data!, 'base64'));
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.equal(Buffer.from(png.subarray(12, 16)).toString('latin1'), 'IHDR');
      const decoded = decodePng(png);
      assert.deepEqual([decoded.width, decoded.height], [576, 288]);
      assert.ok(decoded.rgba.some((v, i) => i % 4 !== 3 && v > 0), 'the PNG shows the text');

      await sleep(GUARD_MS);
      const hidden = await mcpCall(host, host.mcpToken, 'simulate_input', { kind: 'double_tap' });
      assert.ok(layoutOf(hidden.content).containers.every((c) => c.name !== 'hello'), 'a second double-tap hides it again');
      assert.ok(containerNames(fake.screen).includes('\u2200c5'), 'the chat overlay stays on the glasses meanwhile');
    });

    await t.test('5. the reply is spoken through the TTS plugin; double-tap interrupts; the AudioContext suspends', async () => {
      const speaking = await until(() => probe.tts[0], 5000, 'the TTS plugin call');
      assert.match(speaking.text, /wrote main\.ts/);
      const ctx = await until(() => FakeAudioContext.last, 5000, 'an AudioContext');
      await until(() => ctx.started >= 2 && edge.sink.playing, 5000, 'TTS frames playing');
      assert.equal(ctx.state, 'running');

      await sleep(GUARD_MS);
      fake.event(tap());
      await screenWith(fake, 'C5 closed back to blank', isBlank);
      assert.equal(edge.sink.playing, true, 'closing the chat does not stop speech');
      assert.equal(speaking.signal.aborted, false);

      const from = fake.calls.length;
      fake.event(doubleTap());
      assert.equal(ctx.active.size, 0, 'playback stops at once');
      assert.equal(edge.sink.playing, false);
      await until(() => speaking.signal.aborted, 3000, 'the Host aborting synthesis');
      const chunks = speaking.chunks;
      await sleep(300);
      assert.equal(speaking.chunks, chunks, 'the plugin stops yielding');
      assert.deepEqual(host.runtime.runtimeInfo().streams, []);
      assert.equal(callsAfter(fake, from, 'rebuildPageContainer').length, 0, 'the double-tap on blank is consumed');
      assert.equal(ctx.state, 'running');
      await until(() => ctx.state === 'suspended', 2500, 'AudioContext.suspend 1.5 s after the last sound');
      assert.equal(edge.armedTimers(), 0);
    });

    await t.test('6. the rewritten app runs on the glasses', async () => {
      await sleep(GUARD_MS);
      fake.event(doubleTap());
      await screenWith(fake, 'the AI screen', (p) => texts(p).includes(HELLO));
      await sleep(GUARD_MS);
      fake.event(doubleTap());
      await screenWith(fake, 'blank again', isBlank);
    });

    await t.test('7. Undo from the system menu restores the starter as a new commit', async () => {
      const aiHead = (await host.runtime.history(1))[0]!.sha;
      fake.event(menuClick(SYSTEM_MENU_IDS.undo));
      await until(() => host.runtime.runtimeInfo().head !== aiHead, 10_000, 'the undo commit');
      const history = await host.runtime.history(3);
      assert.match(history[0]?.subject ?? '', /^(Undo|Restore)/);
      assert.equal(history[1]?.sha, aiHead, 'undo moves forward, it does not rewrite history');
      await host.settled();
      await sleep(GUARD_MS);
      fake.event(doubleTap());
      await screenWith(fake, 'the starter card again', (p) => texts(p).some((s) => s.includes('Almighty is running')));
    });

    await t.test('8. Exit App releases the mic, IMU and location, then shuts the page down', async () => {
      fake.mic = 'glasses';
      fake.imu = true;
      fake.location = true;
      const from = fake.calls.length;
      fake.event(menuClick(SYSTEM_MENU_IDS.exit));
      await until(() => fake.shutDown === 1, 5000, 'shutDownPageContainer(1)');
      const order = fake.calls.slice(from).map((c) => (c.method === 'audioControl' ? `audioControl(${String(c.args[0])})` : c.method));
      const steps = ['audioControl(false)', 'imuControl', 'stopAppLocationUpdates', 'shutDownPageContainer'];
      assert.deepEqual(
        order.filter((m) => steps.includes(m)),
        steps,
        `bridge calls after Exit App: ${order.join(', ')}`,
      );
      assert.deepEqual(callsAfter(fake, from, 'shutDownPageContainer')[0]?.args, [1]);
      assert.deepEqual([fake.mic, fake.imu, fake.location], [false, false, false]);
      await until(() => host.runtime.runtimeInfo().logs.some((l) => l.includes('edge exited the app (mode 1)')), 3000, 'the Host logging the exit');
    });
  } finally {
    edge.dispose();
    await host.close();
    cleanup();
  }
});

test('through the real relay, an Edge that connects before the Host still completes the handshake', async () => {
  const relay = await createRelay({ port: 0, keepaliveSec: 0 });
  const { home, cleanup } = tempHome({ relay: { url: relay.url }, probationSec: 1, handlerTimeoutMs: 2000 });
  const pairing = await createPairing(homePaths(home).pairing, relay.url);
  const token = loadHome(home).token;
  const fake = createFakeBridge();
  const edge = await bootEdge(fake);
  let host: StartedHost | null = null;
  try {
    await edge.saveLink({ mode: 'relay', pairing, token });
    await until(() => relay.stats().sockets === 1, 5000, 'the Edge waiting on the relay');
    await sleep(200);
    assert.equal(edge.link.online, false);

    host = await startHost({ home });
    assert.equal(host.pairingCode(), pairing, 'the Host reuses the pairing the Edge holds');
    await until(() => edge.link.online, 10_000, 'welcome through the relay');
    assert.equal(host.runtime.runtimeInfo().edgeConnected, true);

    fake.event(doubleTap());
    await screenWith(fake, 'the starter card through the encrypted link', (p) => texts(p).some((s) => s.includes('Almighty is running')));
  } finally {
    edge.dispose();
    await host?.close();
    await relay.close();
    cleanup();
  }
});
