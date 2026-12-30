import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HARDWARE_LIMITS } from '@almighty/sdk-spec';
import { analyzeLayout, renderScreenPng, type PageSpec, type Screen } from '@almighty/stdlib';
import type { HostRuntime, HttpHandler, SimulatedInput } from './runtime-types.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_BODY = 4 * 1024 * 1024;

type Json = Record<string, unknown>;

type Content = { type: 'text'; text: string } | { type: 'image'; mimeType: 'image/png'; data: string };

interface ToolResult {
  content: Content[];
  isError?: boolean;
}

interface Tool {
  readonly description: string;
  readonly inputSchema: Json;
  run(args: Json): Promise<Content[]> | Content[];
}

class ToolInputError extends Error {}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const text = (value: unknown): Content => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });

export function describeScreen(screen: Screen): Content[] {
  const layout = analyzeLayout(screen.page, { mode: 'startup' });
  const breakdown = {
    display: { width: HARDWARE_LIMITS.displayWidth, height: HARDWARE_LIMITS.displayHeight },
    textByteLimits: { startup: HARDWARE_LIMITS.startupTextBytes, upgrade: HARDWARE_LIMITS.upgradeTextBytes },
    containers: layout.containers,
    menu: screen.page.menuObject?.menuItems?.map((m) => m.itemName) ?? [],
    warnings: layout.warnings,
  };
  return [text(breakdown), { type: 'image', mimeType: 'image/png', data: Buffer.from(renderScreenPng(screen)).toString('base64') }];
}

const TAP_KINDS = ['tap', 'double_tap', 'swipe_up', 'swipe_down', 'long_press', 'long_press_release'] as const;
const SOURCES = ['right', 'left', 'ring'] as const;

function parseInput(args: Json): SimulatedInput {
  const kind = args['kind'];
  if ((TAP_KINDS as readonly unknown[]).includes(kind)) {
    const source = args['source'];
    const index = args['index'];
    if (source !== undefined && !(SOURCES as readonly unknown[]).includes(source)) throw new ToolInputError(`source must be one of ${SOURCES.join(', ')}`);
    if (index !== undefined && !Number.isInteger(index)) throw new ToolInputError('index must be an integer');
    return {
      kind: kind as (typeof TAP_KINDS)[number],
      ...(source !== undefined ? { source: source as (typeof SOURCES)[number] } : {}),
      ...(index !== undefined ? { index: index as number } : {}),
    };
  }
  if (kind === 'menu') {
    if (!Number.isInteger(args['itemId'])) throw new ToolInputError('menu input needs an integer itemId');
    return { kind, itemId: args['itemId'] as number };
  }
  if (kind === 'status') {
    if (!isRecord(args['status'])) throw new ToolInputError('status input needs a status object');
    return { kind, status: args['status'] };
  }
  if (kind === 'raw') {
    if (!isRecord(args['event'])) throw new ToolInputError('raw input needs an event object');
    return { kind, event: args['event'] };
  }
  throw new ToolInputError(`kind must be one of ${[...TAP_KINDS, 'menu', 'status', 'raw'].join(', ')}`);
}

function optionalInt(args: Json, key: string): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || (v as number) < 0) throw new ToolInputError(`${key} must be a non-negative integer`);
  return v as number;
}

function tools(runtime: HostRuntime): Record<string, Tool> {
  return {
    inspect_display: {
      description:
        'See what the glasses show right now: a JSON breakdown of every container (position, UTF-8 bytes against the 999/1999 byte limits, wrapped lines, overflow) with layout warnings, plus a PNG of the 576x288 display.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => describeScreen(runtime.currentScreen()),
    },
    inspect_runtime: {
      description: 'Runtime state of the live app: device status, recent events, timers, streams, logs, errors, Safe Mode, probation, last-good and HEAD commits, and whether the phone is connected.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: () => [text(runtime.runtimeInfo())],
    },
    simulate_input: {
      description: 'Send a simulated input event to the live app (a tap, swipe, menu choice, device status or raw event) and return the screen it shows afterwards, as layout JSON and a PNG.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...TAP_KINDS, 'menu', 'status', 'raw'] },
          source: { type: 'string', enum: [...SOURCES], description: 'Which touchpad or the ring, for gestures.' },
          index: { type: 'integer', description: 'Selected list row, for taps on a list.' },
          itemId: { type: 'integer', description: 'Menu item id, for kind menu.' },
          status: { type: 'object', description: 'Device status fields, for kind status.' },
          event: { type: 'object', description: 'A raw SDK event, for kind raw.' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      run: async (args) => describeScreen(await runtime.simulateInput(parseInput(args))),
    },
    preview_screen: {
      description: 'Render a page spec (the object you would pass to os.display.show as page) without touching the running app, and return its layout JSON and PNG.',
      inputSchema: {
        type: 'object',
        properties: { page: { type: 'object', description: 'PageSpec with textObject, listObject, imageObject and menuObject.' } },
        required: ['page'],
        additionalProperties: false,
      },
      run: (args) => {
        if (!isRecord(args['page'])) throw new ToolInputError('page must be an object');
        return describeScreen({ page: args['page'] as PageSpec });
      },
    },
    show_toast: {
      description: 'Show a short message on the glasses over the current screen.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' }, ms: { type: 'integer', minimum: 0, description: 'How long to show it, in milliseconds.' } },
        required: ['text'],
        additionalProperties: false,
      },
      run: (args) => {
        if (typeof args['text'] !== 'string') throw new ToolInputError('text must be a string');
        runtime.toast(args['text'], optionalInt(args, 'ms'));
        return [text('Shown.')];
      },
    },
    history_list: {
      description: 'List recent Userland commits, newest first. Each deployed change is one commit.',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1 } }, additionalProperties: false },
      run: async (args) => [text(await runtime.history(optionalInt(args, 'limit')))],
    },
    undo: {
      description: "Restore an earlier Userland version as a new commit and hot-swap it. ref is 'previous' (default) or a commit SHA from history_list.",
      inputSchema: { type: 'object', properties: { ref: { type: 'string' } }, additionalProperties: false },
      run: async (args) => {
        const ref = args['ref'] ?? 'previous';
        if (typeof ref !== 'string') throw new ToolInputError('ref must be a string');
        return [text(await runtime.undo(ref))];
      },
    },
  };
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  if (!m?.[1]) return false;
  const got = Buffer.from(m[1]);
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

function reply(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new RpcError(-32600, 'request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createMcpHandler(runtime: HostRuntime, token: string): HttpHandler {
  const registry = tools(runtime);

  const call = async (method: string, params: Json): Promise<unknown> => {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'almighty', version: '0.1.0' },
          instructions: 'Tools to see and drive the Even Realities G2 glasses app you are editing. Call inspect_display after a change to check the screen.',
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: Object.entries(registry).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) };
      case 'tools/call': {
        const name = params['name'];
        const tool = typeof name === 'string' && Object.hasOwn(registry, name) ? registry[name] : undefined;
        if (!tool) throw new RpcError(-32602, `unknown tool: ${String(name)}`);
        const args = params['arguments'] ?? {};
        if (!isRecord(args)) throw new RpcError(-32602, 'arguments must be an object');
        try {
          return { content: await tool.run(args) } satisfies ToolResult;
        } catch (err) {
          return { content: [text(err instanceof Error ? err.message : String(err))], isError: true } satisfies ToolResult;
        }
      }
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  };

  return (req, res) => {
    void (async () => {
      if (!bearerMatches(req.headers.authorization, token)) return reply(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
      if (req.method !== 'POST') return reply(res, 405, undefined, { allow: 'POST' });
      let msg: unknown;
      try {
        msg = JSON.parse(await readBody(req));
      } catch (err) {
        const message = err instanceof RpcError ? err.message : 'parse error';
        return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: err instanceof RpcError ? err.code : -32700, message } });
      }
      if (!isRecord(msg) || msg['jsonrpc'] !== '2.0') return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
      const id = msg['id'];
      const method = msg['method'];
      if (typeof method !== 'string' || id === undefined || id === null) return reply(res, 202);
      try {
        const result = await call(method, isRecord(msg['params']) ? msg['params'] : {});
        reply(res, 200, { jsonrpc: '2.0', id, result });
      } catch (err) {
        const code = err instanceof RpcError ? err.code : -32603;
        reply(res, 200, { jsonrpc: '2.0', id, error: { code, message: err instanceof Error ? err.message : String(err) } });
      }
    })().catch(() => {
      if (!res.headersSent) reply(res, 500);
    });
  };
}
