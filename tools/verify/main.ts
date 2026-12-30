import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { denyListFromEnv, scanDirectory, scanHistory, scanText, scanTrackedFiles, type PiiFinding } from './pii.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface Step {
  readonly name: string;
  run(): StepResult;
}

interface StepResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly full?: string;
}

function node(args: string[], cwd = root): StepResult {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: r.status === 0, detail: out };
}

function testSummary(out: string): string {
  const pick = (k: string) => out.match(new RegExp(`ℹ ${k} (\\d+)`))?.[1] ?? '?';
  return `${pick('tests')} tests, ${pick('pass')} pass, ${pick('fail')} fail`;
}

function testStep(name: string, files: string[]): Step {
  return {
    name,
    run() {
      const missing = files.filter((f) => !existsSync(join(root, f)));
      if (missing.length > 0) return { ok: false, detail: `missing ${missing.join(', ')}` };
      const r = node(['--test', '--test-concurrency=1', ...files]);
      return { ok: r.ok, detail: r.ok ? testSummary(r.detail) : failures(r.detail), full: r.detail };
    },
  };
}

function failures(out: string): string {
  const failed = [...new Set(out.split('\n').filter((l) => l.startsWith('✖')))];
  return [testSummary(out), ...failed.slice(0, 20)].join('\n');
}

function findings(list: readonly PiiFinding[]): string {
  return list.map((f) => `${f.where}: ${f.rule}: ${f.match}`).join('\n');
}

function resolveBase(): string {
  const wanted = process.env['ALMIGHTY_VERIFY_BASE'] ?? 'v2-base';
  const has = spawnSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${wanted}^{commit}`]).status === 0;
  if (has) return wanted;
  return spawnSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).stdout.trim().split('\n')[0] ?? 'HEAD';
}

const baseRef = resolveBase();
const deny = denyListFromEnv();
let ehpkStage = '';

const steps: Step[] = [
  {
    name: 'typecheck',
    run() {
      const r = node(['tools/verify/typecheck.ts']);
      return { ok: r.ok, detail: r.ok ? `${(r.detail.match(/^tsc -p/gm) ?? []).length} projects clean` : r.detail.slice(-6000) };
    },
  },
  {
    name: 'build + .ehpk pack check',
    run() {
      ehpkStage = mkdtempSync(join(tmpdir(), 'almighty-verify-'));
      const r = node(['tools/pack-ehpk/main.ts', '--stage', join(ehpkStage, 'stage'), '--out', join(ehpkStage, 'almighty.ehpk'), '--verify']);
      if (!r.ok) return { ok: false, detail: r.detail.trim().split('\n').slice(-4).join('\n') };
      const distFound = scanDirectory(join(ehpkStage, 'stage', 'dist'), []);
      const urls: string[] = [];
      const distAssets = join(ehpkStage, 'stage', 'dist', 'assets');
      if (existsSync(distAssets)) {
        const ls = spawnSync('grep', ['-Eo', '(https?|wss?)://[^"\' )>`]+', distAssets, '-r'], { encoding: 'utf8' });
        for (const line of (ls.stdout ?? '').split('\n').filter(Boolean)) urls.push(line);
      }
      if (urls.length > 0 || distFound.length > 0) {
        return { ok: false, detail: [...urls, ...distFound.map((f) => `${f.where}: ${f.match}`)].join('\n') };
      }
      return { ok: true, detail: `${r.detail.trim().split('\n').slice(-4).join('\n')}\nzero literal URLs in built bundle` };
    },
  },
  testStep('SDK 100% passthrough contract', ['packages/sdk-spec/test/sdk-contract.test.ts', 'tools/sdk-sync/test/sdk-sync.test.ts']),
  testStep('1-hour zero-idle power test', ['apps/edge/test/zero-idle-power.test.ts']),
  testStep('exhaustive G2 input state-machine BFS', ['packages/stdlib/test/g2-machine.test.ts', 'apps/edge/test/g2-bfs.test.ts']),
  testStep('chaos + 4-layer rollback survival', ['apps/host/test/chaos.test.ts']),
  testStep('full E2E: wake, self-rewrite, visual MCP, speech, undo, exit', ['tools/verify/test/e2e.test.ts']),
  {
    name: 'all unit and integration tests',
    run() {
      const r = node(['--test', '--test-concurrency=1', 'packages/*/test/*.test.ts', 'apps/*/test/*.test.ts', 'tools/*/test/*.test.ts']);
      return { ok: r.ok, detail: r.ok ? testSummary(r.detail) : failures(r.detail), full: r.detail };
    },
  },
  {
    name: 'zero-PII scan (tracked files, commit history, .ehpk inputs)',
    run() {
      const found = [...scanTrackedFiles(root, deny), ...scanHistory(root, `${baseRef}..HEAD`, deny)];
      if (ehpkStage && existsSync(join(ehpkStage, 'stage'))) found.push(...scanDirectory(join(ehpkStage, 'stage'), deny));
      if (ehpkStage && existsSync(join(ehpkStage, 'almighty.ehpk'))) found.push(...scanText(readFileSync(join(ehpkStage, 'almighty.ehpk')).toString('latin1'), 'almighty.ehpk', deny));
      return { ok: found.length === 0, detail: found.length === 0 ? 'no findings' : findings(found) };
    },
  },
];

let failed = 0;
for (const step of steps) {
  const started = Date.now();
  const r = step.run();
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  let detail = r.detail;
  if (!r.ok) {
    failed++;
    const dir = join(root, '.tmp');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, `verify-${step.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.log`);
    writeFileSync(log, r.full ?? r.detail);
    detail += `\nfull output: ${log}`;
  }
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${step.name} (${secs}s)\n  ${detail.replace(/\n/g, '\n  ')}`);
}
console.log(failed === 0 ? `verify: all ${steps.length} checks passed` : `verify: ${failed} of ${steps.length} checks failed`);
process.exitCode = failed === 0 ? 0 : 1;
