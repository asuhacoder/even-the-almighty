import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { qrLines, runCli, USAGE, type CliIo } from '../src/cli.ts';
import { launchdPlist, systemdUnit } from '../src/service-templates.ts';
import { openUserlandRepo } from '../src/userland-git.ts';

function io(env: NodeJS.ProcessEnv = {}): CliIo & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (l) => lines.push(l), err: (l) => errors.push(l), env };
}

const tempHome = () => join(mkdtempSync(join(tmpdir(), 'almighty-cli-')), 'home');

test('help lists every command', async () => {
  const o = io();
  assert.equal(await runCli(['--help'], o), 0);
  for (const cmd of ['init', 'start', 'doctor', 'qr', 'pack', 'pair', 'sdk-sync', 'undo', 'logs', 'service']) assert.match(USAGE, new RegExp(`\\n  ${cmd} `));
  assert.equal(await runCli(['bogus'], o), 2);
  assert.match(o.errors.join('\n'), /unknown command bogus/);
});

test('init creates a private home and an independent Userland repository', async () => {
  const home = tempHome();
  const o = io();
  assert.equal(await runCli(['init', '--home', home, '--agent', 'codex', '--public-url', 'https://host.example.com'], o), 0);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  for (const f of ['config.json', 'secrets.json', 'token', 'hooks-token']) assert.equal(statSync(join(home, f)).mode & 0o777, 0o600, f);
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { agent: { preset: string }; publicUrl: string };
  assert.equal(cfg.agent.preset, 'codex');
  assert.equal(cfg.publicUrl, 'https://host.example.com');
  for (const f of ['main.ts', 'manifest.json', 'USER.md', 'AGENTS.md', 'CLAUDE.md', 'plugins/tts.ts.example', 'plugins/stt.ts.example']) assert.ok(existsSync(join(home, 'userland', f)), f);
  const repo = openUserlandRepo(join(home, 'userland'));
  assert.equal(await repo.isDirty(), false);
  writeFileSync(join(home, 'userland', 'USER.md'), '# mine\n');
  await repo.snapshot('edit USER.md');
  assert.equal(await runCli(['init', '--home', home], io()), 0);
  assert.equal(readFileSync(join(home, 'userland', 'USER.md'), 'utf8'), '# mine\n', 'USER.md is never overwritten');
  assert.equal(await runCli(['init', '--home', home, '--agent', 'nope'], io()), 2);
});

test('doctor reports each check and fails without an initialized home', async () => {
  const home = tempHome();
  const o = io();
  assert.equal(await runCli(['doctor', '--home', home], o), 1);
  assert.match(o.lines.join('\n'), /FAIL home/);
  await runCli(['init', '--home', home, '--agent', 'dsh'], io());
  const o2 = io();
  await runCli(['doctor', '--home', home], o2);
  const text = o2.lines.join('\n');
  for (const label of ['node', 'git', 'config', 'permissions', 'agent', 'userland', 'plugins', 'keepalive']) assert.match(text, new RegExp(`^(ok  |FAIL) ${label}`, 'm'));
  assert.match(text, /^ok   permissions/m);
  assert.match(text, /^ok   userland +clean/m);
});

test('undo without a running host restores the previous version as a new commit', async () => {
  const home = tempHome();
  await runCli(['init', '--home', home, '--port', '0'], io());
  const dir = join(home, 'userland');
  const repo = openUserlandRepo(dir);
  const before = readFileSync(join(dir, 'main.ts'), 'utf8');
  writeFileSync(join(dir, 'main.ts'), 'export default function main() {}\n');
  await repo.snapshot('change');
  const o = io();
  assert.equal(await runCli(['undo', '--home', home], o), 0);
  assert.match(o.lines[0] ?? '', /restored previous as [0-9a-f]{12}/);
  assert.equal(readFileSync(join(dir, 'main.ts'), 'utf8'), before);
  assert.equal((await repo.log(1))[0]?.subject.startsWith('Restore'), true);
});

test('qr prints a square terminal QR code with the app URL', async () => {
  const lines = qrLines('http://192.0.2.10:8765/app/');
  assert.ok(lines.length > 10);
  assert.ok(lines.every((l) => l.length === lines[0]!.length));
  const home = tempHome();
  await runCli(['init', '--home', home, '--bind', '192.0.2.10'], io());
  const o = io();
  assert.equal(await runCli(['qr', '--home', home], o), 0);
  assert.ok(o.lines.includes('http://192.0.2.10:8765/app/'));
});

test('pair needs a relay and prints a pinned-key pairing code', async () => {
  const home = tempHome();
  await runCli(['init', '--home', home], io());
  const o = io();
  assert.equal(await runCli(['pair', '--home', home], o), 2);
  const o2 = io();
  assert.equal(await runCli(['pair', '--home', home, '--relay', 'wss://relay.example.com'], o2), 0);
  assert.ok(o2.lines.some((l) => l.startsWith('almighty://pair?')));
  assert.equal(statSync(join(home, 'pairing')).mode & 0o777, 0o600);
});

test('service templates carry the home and the start command', async () => {
  const spec = { nodePath: '/usr/bin/node', cliPath: '/opt/almighty/apps/host/src/cli.ts', home: '/var/lib/almighty' };
  const plist = launchdPlist(spec);
  assert.match(plist, /<key>ALMIGHTY_HOME<\/key>\s*<string>\/var\/lib\/almighty<\/string>/);
  assert.match(plist, /<string>start<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  const unit = systemdUnit({ ...spec, home: '/var/lib/my almighty' });
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/almighty\/apps\/host\/src\/cli\.ts start$/m);
  assert.match(unit, /^Environment=ALMIGHTY_HOME="\/var\/lib\/my almighty"$/m);
  const o = io();
  assert.equal(await runCli(['service', '--platform', 'linux', '--home', tempHome()], o), 0);
  assert.match(o.lines.join('\n'), /\[Service\]/);
});

test('sdk-sync --check reports an up-to-date contract', async () => {
  const o = io();
  assert.equal(await runCli(['sdk-sync', '--check', '--home', tempHome()], o), 0);
  assert.match(o.lines.join('\n'), /SDK 0\.0\.16: 16 methods/);
});
