import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { PageSpec, Screen } from '@almighty/stdlib';
import { createMcpHandler } from '../src/mcp-server.ts';
import type { HostRuntime, RuntimeInfo, SimulatedInput } from '../src/runtime-types.ts';

const TOKEN = 'secret-token';

const page = (content: string): PageSpec => ({
  textObject: [{ xPosition: 0, yPosition: 0, width: 576, height: 288, containerID: 1, containerName: 'main', content, isEventCapture: 1 }],
});

function fakeRuntime() {
  const calls: { method: string; args: unknown[] }[] = [];
  let screen: Screen = { page: page('Hello glasses') };
  const info: RuntimeInfo = {
    deviceStatus: null,
    events: [],
    timers: { host: 0, worker: 0, scheduled: 0 },
    streams: [],
    logs: ['booted'],
    errors: [],
    safeMode: false,
    probation: false,
    lastGood: 'abc',
    head: 'abc',
    edgeConnected: true,
  };
  const runtime: HostRuntime = {
    userlandDir: '/nowhere',
    mcpEndpoint: () => null,
    validate: async () => ({ ok: true, screens: [], warnings: [] }),
    deploy: async () => ({ sha: 'deployed' }),
    discard: async () => {},
    async undo(ref) {
      calls.push({ method: 'undo', args: [ref] });
      return { sha: 'restored-sha' };
    },
    async history(limit) {
      calls.push({ method: 'history', args: [limit] });
      return [{ sha: 'abc', subject: 'AI: add clock', at: 1, current: true }];
    },
    isDirty: async () => false,
    currentScreen: () => screen,
    runtimeInfo: () => info,
    async simulateInput(input: SimulatedInput) {
      calls.push({ method: 'simulateInput', args: [input] });
      screen = { page: page('After tap') };
      return screen;
    },
    toast(text, ms) {
      calls.push({ method: 'toast', args: [text, ms] });
    },
    sendChatState: () => {},
    transcribe: async () => '',
    speak: async () => {},
  };
  return { runtime, calls };
}

async function serve(runtime: HostRuntime) {
  const server: Server = createServer(createMcpHandler(runtime, TOKEN));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  let id = 0;
  const post = (body: unknown, token: string | null = TOKEN) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  const rpc = async (method: string, params?: unknown) => {
    const res = await post({ jsonrpc: '2.0', id: ++id, method, ...(params === undefined ? {} : { params }) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    return (await res.json()) as { id: number; result?: any; error?: { code: number; message: string } };
  };
  const tool = async (name: string, args?: unknown) => {
    const r = await rpc('tools/call', { name, ...(args === undefined ? {} : { arguments: args }) });
    assert.equal(r.error, undefined);
    return r.result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
  };
  return { url, post, rpc, tool, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function assertPng576x288(base64: string | undefined) {
  const png = Buffer.from(base64 ?? '', 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.subarray(12, 16).toString('latin1'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 576);
  assert.equal(png.readUInt32BE(20), 288);
}

test('rejects requests without the bearer token', async () => {
  const s = await serve(fakeRuntime().runtime);
  try {
    assert.equal((await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, null)).status, 401);
    assert.equal((await s.post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong')).status, 401);
  } finally {
    await s.close();
  }
});

test('GET is not allowed and notifications get 202', async () => {
  const s = await serve(fakeRuntime().runtime);
  try {
    const get = await fetch(s.url, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(get.status, 405);
    const note = await s.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);
    assert.equal(await note.text(), '');
  } finally {
    await s.close();
  }
});

test('initialize echoes the protocol version and advertises tools', async () => {
  const s = await serve(fakeRuntime().runtime);
  try {
    const r = await s.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent', version: '1' } });
    assert.equal(r.result.protocolVersion, '2025-03-26');
    assert.ok(r.result.capabilities.tools);
    assert.equal(r.result.serverInfo.name, 'almighty');
    assert.equal((await s.rpc('initialize', {})).result.protocolVersion, '2025-06-18');
    assert.deepEqual((await s.rpc('ping')).result, {});
  } finally {
    await s.close();
  }
});

test('tools/list names every tool with an object schema', async () => {
  const s = await serve(fakeRuntime().runtime);
  try {
    const { tools } = (await s.rpc('tools/list')).result as { tools: { name: string; inputSchema: { type: string } }[] };
    assert.deepEqual(tools.map((t) => t.name).sort(), ['history_list', 'inspect_display', 'inspect_runtime', 'preview_screen', 'show_toast', 'simulate_input', 'undo']);
    for (const t of tools) assert.equal(t.inputSchema.type, 'object');
  } finally {
    await s.close();
  }
});

test('inspect_display returns the layout breakdown and a 576x288 PNG', async () => {
  const s = await serve(fakeRuntime().runtime);
  try {
    const r = await s.tool('inspect_display');
    const [layout, image] = r.content;
    const json = JSON.parse(layout?.text ?? '');
    assert.equal(json.containers[0].bytes, 13);
    assert.deepEqual(json.containers[0].lines, ['Hello glasses']);
    assert.deepEqual(json.textByteLimits, { startup: 999, upgrade: 1999 });
    assert.deepEqual(json.warnings, []);
    assert.equal(image?.type, 'image');
    assert.equal(image?.mimeType, 'image/png');
    assertPng576x288(image?.data);
  } finally {
    await s.close();
  }
});

test('simulate_input forwards the input and returns the new screen', async () => {
  const { runtime, calls } = fakeRuntime();
  const s = await serve(runtime);
  try {
    const r = await s.tool('simulate_input', { kind: 'tap', source: 'ring', index: 2 });
    assert.deepEqual(calls, [{ method: 'simulateInput', args: [{ kind: 'tap', source: 'ring', index: 2 }] }]);
    assert.deepEqual(JSON.parse(r.content[0]?.text ?? '').containers[0].lines, ['After tap']);
    assertPng576x288(r.content[1]?.data);
    const bad = await s.tool('simulate_input', { kind: 'menu' });
    assert.equal(bad.isError, true);
    assert.equal(calls.length, 1);
  } finally {
    await s.close();
  }
});

test('preview_screen renders a page without touching the app', async () => {
  const { runtime, calls } = fakeRuntime();
  const s = await serve(runtime);
  try {
    const r = await s.tool('preview_screen', { page: page('x'.repeat(1200)) });
    const json = JSON.parse(r.content[0]?.text ?? '');
    assert.equal(json.containers[0].bytes, 1200);
    assert.ok(json.warnings.some((w: string) => w.includes('1200 bytes')));
    assertPng576x288(r.content[1]?.data);
    assert.deepEqual(calls, []);
    assert.equal(JSON.parse((await s.tool('inspect_display')).content[0]?.text ?? '').containers[0].bytes, 13);
    assert.equal((await s.tool('preview_screen', {})).isError, true);
  } finally {
    await s.close();
  }
});

test('history_list, undo, show_toast and inspect_runtime call the runtime', async () => {
  const { runtime, calls } = fakeRuntime();
  const s = await serve(runtime);
  try {
    assert.equal(JSON.parse((await s.tool('history_list', { limit: 5 })).content[0]?.text ?? '')[0].subject, 'AI: add clock');
    assert.equal(JSON.parse((await s.tool('undo')).content[0]?.text ?? '').sha, 'restored-sha');
    await s.tool('undo', { ref: 'abc' });
    await s.tool('show_toast', { text: 'hi', ms: 500 });
    assert.equal(JSON.parse((await s.tool('inspect_runtime')).content[0]?.text ?? '').logs[0], 'booted');
    assert.deepEqual(calls, [
      { method: 'history', args: [5] },
      { method: 'undo', args: ['previous'] },
      { method: 'undo', args: ['abc'] },
      { method: 'toast', args: ['hi', 500] },
    ]);
  } finally {
    await s.close();
  }
});

test('tool failures are isError results, protocol failures are JSON-RPC errors', async () => {
  const { runtime } = fakeRuntime();
  runtime.undo = async () => {
    throw new Error('nothing to undo');
  };
  const s = await serve(runtime);
  try {
    const r = await s.tool('undo');
    assert.equal(r.isError, true);
    assert.equal(r.content[0]?.text, 'nothing to undo');
    assert.equal((await s.rpc('tools/call', { name: 'nope' })).error?.code, -32602);
    assert.equal((await s.rpc('resources/list')).error?.code, -32601);
    const parse = await fetch(s.url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{' });
    assert.equal(parse.status, 400);
    assert.equal(((await parse.json()) as { error: { code: number } }).error.code, -32700);
  } finally {
    await s.close();
  }
});
