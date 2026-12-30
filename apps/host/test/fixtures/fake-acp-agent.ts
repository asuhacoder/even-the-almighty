import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

const log = process.env['FAKE_ACP_LOG'];
const loadSession = process.env['FAKE_ACP_LOAD'] !== '0';
const ignoreCancel = new Set<string>();
const waiting = new Map<string, () => void>();
const permissionReplies = new Map<number, (result: Json) => void>();
let nextId = 1000;
let cwd = process.cwd();

const send = (msg: Json): void => void process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const chunk = (sessionId: string, text: string) =>
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });

function askPermission(sessionId: string, title: string): Promise<Json> {
  const id = nextId++;
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: `call-${id}`, title },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  return new Promise((resolve) => permissionReplies.set(id, resolve));
}

async function prompt(sessionId: string, text: string): Promise<string> {
  const write = /^(force-)?write ([^:]+): (.*)$/s.exec(text);
  if (write) {
    const [, force, file = '', content = ''] = write;
    if (!force) {
      const result = await askPermission(sessionId, `Write ${file}`);
      const outcome = result['outcome'] as Json | undefined;
      if (outcome?.['outcome'] !== 'selected' || outcome['optionId'] === 'no') {
        chunk(sessionId, 'permission denied');
        return 'end_turn';
      }
    }
    writeFileSync(join(cwd, file), content);
    chunk(sessionId, `wrote ${file}`);
    return 'end_turn';
  }
  if (text === 'crash') process.exit(3);
  if (text === 'probe') {
    const id = nextId++;
    send({ id, method: 'fs/read_text_file', params: { sessionId, path: '/etc/hosts' } });
    const reply = await new Promise<Json>((resolve) => permissionReplies.set(id, resolve));
    chunk(sessionId, String((reply['error'] as Json | undefined)?.['code']));
    return 'end_turn';
  }
  if (text === 'pid') chunk(sessionId, String(process.pid));
  else if (text === 'session') chunk(sessionId, sessionId);
  else if (text === 'hang' || text === 'slow') {
    if (text === 'hang') ignoreCancel.add(sessionId);
    chunk(sessionId, 'working');
    await new Promise<void>((resolve) => waiting.set(sessionId, resolve));
    return 'cancelled';
  } else for (const part of ['you ', 'said: ', text]) chunk(sessionId, part);
  return 'end_turn';
}

function handle(msg: Json): void {
  const { id, method } = msg;
  const params = (msg['params'] ?? {}) as Json;
  if (log && typeof method === 'string') appendFileSync(log, JSON.stringify({ pid: process.pid, method, params }) + '\n');
  if (method === undefined && typeof id === 'number') {
    permissionReplies.get(id)?.((msg['result'] ?? { error: msg['error'] }) as Json);
    permissionReplies.delete(id);
    return;
  }
  const sessionId = String(params['sessionId'] ?? '');
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession } } });
    case 'session/new':
      cwd = String(params['cwd']);
      return send({ id, result: { sessionId: `sess-${process.pid}-${Math.random().toString(36).slice(2, 8)}` } });
    case 'session/load':
      if (!sessionId.startsWith('sess-')) return send({ id, error: { code: -32002, message: 'unknown session' } });
      cwd = String(params['cwd']);
      chunk(sessionId, 'replayed history');
      return send({ id, result: null });
    case 'session/prompt': {
      const block = (params['prompt'] as Json[] | undefined)?.[0];
      void prompt(sessionId, String(block?.['text'] ?? '')).then((stopReason) => send({ id, result: { stopReason } }));
      return;
    }
    case 'session/cancel':
      if (!ignoreCancel.has(sessionId)) waiting.get(sessionId)?.();
      for (const [pid, reply] of permissionReplies) reply({ outcome: { outcome: 'cancelled' } }), permissionReplies.delete(pid);
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'method not found' } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim()) handle(JSON.parse(line) as Json);
});
