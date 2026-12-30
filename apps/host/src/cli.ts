#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { encodeQr } from '@almighty/stdlib';
import { agentExtensions } from './agent-wiring.ts';
import { AGENT_PRESETS, agentCommand, ensureHome, loadHome, parseConfig, permissionProblems, resolveHome, saveConfig, type AgentPreset } from './config.ts';
import { syncAgentDocs } from './agent-docs.ts';
import { loadPlugins } from './plugins.ts';
import { createPairing } from './relay-host.ts';
import { startHost } from './runtime.ts';
import { launchdPlist, systemdUnit } from './service-templates.ts';
import { initUserlandRepo, openUserlandRepo } from './userland-git.ts';
import { userlandTemplate } from './userland-template.ts';

const here = dirname(fileURLToPath(import.meta.url));

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  env: NodeJS.ProcessEnv;
}

const defaultIo: CliIo = {
  out: (l) => process.stdout.write(l + '\n'),
  err: (l) => process.stderr.write(l + '\n'),
  env: process.env,
};

export const USAGE = `almighty <command> [options]

Commands:
  init      Create ~/.almighty (or $ALMIGHTY_HOME) and the Userland git repository
  start     Run the host (Edge WebSocket, /mcp, /hooks) in the foreground
  doctor    Check Node, git, permissions, config, the agent command and Userland
  qr        Show a QR code for sideloading the phone app from this host
  pack      Build the phone app and pack an .ehpk for Even Hub
  pair      Create or rotate the relay pairing and show its code
  sdk-sync  Regenerate the SDK contract and the Userland AGENTS.md / CLAUDE.md
  undo      Restore a previous Userland version (default: previous) as a new commit
  logs      Print the host log
  service   Print a launchd (macOS) or systemd (Linux) service definition

Options:
  --home <dir>   Use this home instead of ~/.almighty
  --help         Show this help`;

function homeFrom(values: { home?: string | undefined }, io: CliIo): string {
  return resolve(values.home ?? resolveHome(io.env));
}

export function qrLines(text: string): string[] {
  const { modules, size } = encodeQr(text, { ecc: 'M' });
  const dark = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && modules[y]![x] === true;
  const lines: string[] = [];
  for (let y = -2; y < size + 2; y += 2) {
    let line = '';
    for (let x = -2; x < size + 2; x++) {
      const top = dark(x, y);
      const bottom = dark(x, y + 1);
      line += top && bottom ? ' ' : top ? '▄' : bottom ? '▀' : '█';
    }
    lines.push(line);
  }
  return lines;
}

function lanAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address;
  }
  return '127.0.0.1';
}

async function cmdInit(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { home: { type: 'string' }, agent: { type: 'string' }, 'public-url': { type: 'string' }, bind: { type: 'string' }, port: { type: 'string' }, relay: { type: 'string' } },
  });
  const home = homeFrom(values, io);
  const paths = ensureHome(home);
  const loaded = loadHome(home);
  const cfg = { ...loaded.config };
  if (values.agent) {
    if (!(values.agent in AGENT_PRESETS)) {
      io.err(`unknown agent preset ${values.agent}; use one of ${Object.keys(AGENT_PRESETS).join(', ')} or edit config.json for a custom command`);
      return 2;
    }
    cfg.agent = { ...cfg.agent, preset: values.agent as AgentPreset };
  }
  if (values['public-url']) cfg.publicUrl = values['public-url'];
  if (values.bind) cfg.bind = values.bind;
  if (values.port) cfg.port = Number(values.port);
  if (values.relay) cfg.relay = { url: values.relay };
  saveConfig(paths, parseConfig(cfg));
  const { created } = await initUserlandRepo(paths.userland, userlandTemplate());
  const changed = syncAgentDocs(paths.userland);
  if (changed.length > 0) await openUserlandRepo(paths.userland).snapshot('Update agent docs');
  io.out(`home      ${paths.home}`);
  io.out(`userland  ${paths.userland} (${created ? 'created' : 'already there'})`);
  io.out(`agent     ${agentCommand(cfg.agent).join(' ')}`);
  io.out('next      almighty start, then open the phone app and enter the host URL and the token from the token file');
  return 0;
}

async function cmdStart(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' } } });
  const home = homeFrom(values, io);
  const loaded = loadHome(home);
  const host = await startHost({ home, extensions: agentExtensions(loaded) });
  io.out(`almighty host listening on ${host.url} (edge: /edge, mcp: /mcp, hooks: /hooks/:topic)`);
  if (existsSync(join(here, '../../edge/dist/index.html'))) io.out(`phone app served at ${host.url}/app/`);
  const code = host.pairingCode();
  if (code) io.out(`relay pairing code: ${code}`);
  await new Promise<void>((done) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      void host.close().then(done);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
}

function which(cmd: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function cmdDoctor(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' } } });
  const home = homeFrom(values, io);
  const results: { ok: boolean; label: string; detail: string }[] = [];
  const check = (ok: boolean, label: string, detail: string) => results.push({ ok, label, detail });
  const major = Number(process.versions.node.split('.')[0]);
  check(major >= 24, 'node', `v${process.versions.node}${major >= 24 ? '' : ' (need 24 or newer)'}`);
  check(which('git'), 'git', which('git') ? 'found' : 'not on PATH');
  if (!existsSync(join(home, 'config.json'))) {
    check(false, 'home', `${home} is not initialized; run almighty init`);
  } else {
    try {
      const loaded = loadHome(home);
      check(true, 'config', 'valid');
      const problems = permissionProblems(loaded.paths);
      check(problems.length === 0, 'permissions', problems.length === 0 ? '0700 home, 0600 secrets' : problems.join('; '));
      const cmd = agentCommand(loaded.config.agent);
      check(cmd.length > 0 && which(cmd[0]!), 'agent', `${cmd.join(' ')}${cmd[0] && which(cmd[0]) ? '' : ' (not on PATH; install it or choose another preset)'}`);
      const repo = openUserlandRepo(loaded.paths.userland);
      const dirty = existsSync(join(loaded.paths.userland, '.git')) ? await repo.isDirty() : null;
      check(dirty !== null, 'userland', dirty === null ? 'missing; run almighty init' : dirty ? 'has uncommitted edits' : 'clean');
      const plugins = await loadPlugins(loaded.paths.userland);
      check(plugins.errors.length === 0, 'plugins', [plugins.tts ? `tts ${plugins.tts.id}` : 'no tts', plugins.stt ? `stt ${plugins.stt.id}` : 'no stt', ...plugins.errors].join(', '));
      check(loaded.config.keepaliveSec >= 0, 'keepalive', loaded.config.keepaliveSec === 0 ? 'pings off' : `one ws.ping every ${loaded.config.keepaliveSec} s`);
    } catch (err) {
      check(false, 'config', err instanceof Error ? err.message : String(err));
    }
  }
  for (const r of results) io.out(`${r.ok ? 'ok  ' : 'FAIL'} ${r.label.padEnd(12)} ${r.detail}`);
  return results.every((r) => r.ok) ? 0 : 1;
}

async function cmdQr(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, url: { type: 'string' } } });
  const loaded = loadHome(homeFrom(values, io));
  const url = values.url ?? `http://${loaded.config.bind === '127.0.0.1' || loaded.config.bind === '0.0.0.0' ? lanAddress() : loaded.config.bind}:${loaded.config.port}/app/`;
  for (const line of qrLines(url)) io.out(line);
  io.out(url);
  io.out('Scan it in the Even app (Even Hub, developer section), then enter this host URL and your token in the [∀] drawer.');
  return 0;
}

async function cmdPack(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, out: { type: 'string' } } });
  const home = homeFrom(values, io);
  const { packFromHome, verifyEhpk } = await import('@almighty/pack-ehpk');
  const r = await packFromHome({ home, out: values.out ?? join(process.cwd(), 'almighty.ehpk') });
  const v = verifyEhpk(r.ehpk);
  io.out(`packed ${r.ehpk} (${r.bytes} bytes), ${r.app.package_id} ${r.app.version}`);
  io.out(`whitelist ${(r.app.permissions.find((p) => p.name === 'network') as { whitelist?: string[] } | undefined)?.whitelist?.join(' ') ?? '-'}`);
  io.out(`icon ${r.icon}`);
  if (!v.ok) io.err(v.problems.join('\n'));
  return v.ok ? 0 : 1;
}

async function cmdPair(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, relay: { type: 'string' } } });
  const loaded = loadHome(homeFrom(values, io));
  const relayUrl = values.relay ?? loaded.config.relay?.url;
  if (!relayUrl) {
    io.err('no relay configured: pass --relay wss://relay.example.com or set relay.url in config.json');
    return 2;
  }
  const code = await createPairing(loaded.paths.pairing, relayUrl);
  for (const line of qrLines(code)) io.out(line);
  io.out(code);
  io.out('Paste or scan this code in the [∀] drawer. A running host picks up the new pairing on restart.');
  return 0;
}

async function cmdSdkSync(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, check: { type: 'boolean' } } });
  const { syncSdkSpec } = await import('@almighty/sdk-sync');
  const { changed, report } = await syncSdkSpec({ check: values.check ?? false });
  io.out(report);
  const home = homeFrom(values, io);
  if (existsSync(join(home, 'userland', '.git')) && !values.check) {
    const docs = syncAgentDocs(join(home, 'userland'));
    if (docs.length > 0) await openUserlandRepo(join(home, 'userland')).snapshot('Update agent docs');
    io.out(docs.length > 0 ? `updated ${docs.join(', ')}` : 'agent docs up to date');
  }
  return values.check && changed ? 1 : 0;
}

async function runningHost(home: string): Promise<{ url: string; token: string } | null> {
  const loaded = loadHome(home);
  const url = `http://127.0.0.1:${loaded.config.port}`;
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1000) });
    return res.ok ? { url, token: loaded.token } : null;
  } catch {
    return null;
  }
}

async function cmdUndo(argv: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: { home: { type: 'string' } }, allowPositionals: true });
  const home = homeFrom(values, io);
  const ref = positionals[0] ?? 'previous';
  const live = await runningHost(home);
  if (live) {
    const res = await fetch(`${live.url}/control/undo`, { method: 'POST', headers: { authorization: `Bearer ${live.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ref }) });
    const body = (await res.json()) as { sha?: string; error?: string };
    if (!res.ok) {
      io.err(body.error ?? `undo failed (${res.status})`);
      return 1;
    }
    io.out(`restored ${ref} as ${body.sha?.slice(0, 12)} on the running host`);
    return 0;
  }
  const sha = await openUserlandRepo(join(home, 'userland')).restore(ref);
  io.out(`restored ${ref} as ${sha.slice(0, 12)}; it runs on the next start`);
  return 0;
}

async function cmdLogs(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, lines: { type: 'string' } } });
  const home = homeFrom(values, io);
  const n = Number(values.lines ?? 200);
  let printed = false;
  for (const name of ['host.log', 'host.err.log']) {
    const path = join(home, 'state', 'logs', name);
    if (!existsSync(path)) continue;
    printed = true;
    io.out(`== ${name}`);
    for (const line of readFileSync(path, 'utf8').split('\n').slice(-n)) if (line) io.out(line);
  }
  const live = await runningHost(home);
  if (live) {
    const res = await fetch(`${live.url}/control/status`, { method: 'POST', headers: { authorization: `Bearer ${live.token}` } });
    if (res.ok) {
      const info = (await res.json()) as { logs?: string[]; errors?: string[] };
      printed = true;
      io.out('== running host');
      for (const line of [...(info.logs ?? []).slice(-n)]) io.out(line);
      for (const line of info.errors ?? []) io.out(`error ${line}`);
    }
  }
  if (!printed) io.out('no logs yet');
  return 0;
}

async function cmdService(argv: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, install: { type: 'boolean' }, platform: { type: 'string' }, label: { type: 'string' } } });
  const home = homeFrom(values, io);
  const label = values.label ?? (existsSync(join(home, 'config.json')) ? loadHome(home).config.ehpk.packageId : 'com.example.almighty');
  const inheritedPath = io.env['PATH'] ?? '';
  const pathEnv = inheritedPath ? `${join(home, 'bin')}:${inheritedPath}` : '';
  const spec = { nodePath: process.execPath, cliPath: fileURLToPath(import.meta.url), home, label, ...(pathEnv ? { pathEnv } : {}) };
  const platform = values.platform ?? process.platform;
  const isMac = platform === 'darwin';
  const text = isMac ? launchdPlist(spec) : systemdUnit(spec);
  if (!values.install) {
    io.out(text);
    return 0;
  }
  const target = isMac ? join(homedir(), `Library/LaunchAgents/${label}.plist`) : join(homedir(), '.config/systemd/user/almighty.service');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
  io.out(`wrote ${target}`);
  io.out(isMac ? `load it with: launchctl load -w ${target}` : 'enable it with: systemctl --user daemon-reload && systemctl --user enable --now almighty');
  return 0;
}

const COMMANDS: Record<string, (argv: string[], io: CliIo) => Promise<number>> = {
  init: cmdInit,
  start: cmdStart,
  doctor: cmdDoctor,
  qr: cmdQr,
  pack: cmdPack,
  pair: cmdPair,
  'sdk-sync': cmdSdkSync,
  undo: cmdUndo,
  logs: cmdLogs,
  service: cmdService,
};

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    io.out(USAGE);
    return name ? 0 : 2;
  }
  const cmd = COMMANDS[name];
  if (!cmd) {
    io.err(`unknown command ${name}\n\n${USAGE}`);
    return 2;
  }
  try {
    return await cmd(rest, io);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const invoked = process.argv[1] && existsSync(process.argv[1]) ? pathToFileURL(realpathSync(process.argv[1])).href : '';
if (import.meta.url === invoked) process.exitCode = await runCli(process.argv.slice(2));
