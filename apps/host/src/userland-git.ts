import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const IDENTITY = ['-c', 'user.name=almighty', '-c', 'user.email=almighty@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

export interface HistoryEntry {
  readonly sha: string;
  readonly subject: string;
  readonly at: number;
  readonly current: boolean;
}

export interface UserlandRepo {
  readonly dir: string;
  git(...args: string[]): Promise<string>;
  head(): Promise<string>;
  isDirty(): Promise<boolean>;
  snapshot(message: string): Promise<string | null>;
  log(limit?: number): Promise<HistoryEntry[]>;
  restore(ref: string, message?: string): Promise<string>;
  discard(): Promise<void>;
  resolve(ref: string): Promise<string>;
  show(ref: string, path: string): Promise<string>;
}

export function openUserlandRepo(dir: string): UserlandRepo {
  const git = async (...args: string[]) => {
    const { stdout } = await run('git', [...IDENTITY, '-C', dir, ...args], { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return stdout.trim();
  };
  const head = () => git('rev-parse', 'HEAD');
  const isDirty = async () => (await git('status', '--porcelain', '--untracked-files=all')).length > 0;
  const resolve = (ref: string) => git('rev-parse', '--verify', `${ref === 'previous' ? 'HEAD~1' : ref}^{commit}`);
  return {
    dir,
    git,
    head,
    isDirty,
    resolve,
    async snapshot(message) {
      if (!(await isDirty())) return null;
      await git('add', '-A');
      await git('commit', '-q', '-m', message);
      return head();
    },
    async log(limit = 30) {
      const current = await head();
      const out = await git('log', `-n${limit}`, '--format=%H%x1f%ct%x1f%s');
      return out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha = '', ct = '0', subject = ''] = line.split('\x1f');
          return { sha, subject, at: Number(ct) * 1000, current: sha === current };
        });
    },
    async restore(ref, message) {
      const target = await resolve(ref);
      await git('reset', '-q', '--hard');
      await git('clean', '-fdq');
      await git('restore', `--source=${target}`, '--staged', '--worktree', '--', '.');
      await git('clean', '-fdq');
      if (!(await isDirty())) return head();
      await git('add', '-A');
      await git('commit', '-q', '-m', message ?? `Restore ${target.slice(0, 12)}`);
      return head();
    },
    async discard() {
      await git('reset', '-q', '--hard');
      await git('clean', '-fdq');
    },
    show(ref, path) {
      return git('show', `${ref}:${path}`);
    },
  };
}

export interface TemplateFile {
  readonly path: string;
  readonly content: string;
  readonly protect?: boolean;
}

export async function initUserlandRepo(dir: string, files: readonly TemplateFile[]): Promise<{ repo: UserlandRepo; created: boolean }> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = !existsSync(join(dir, '.git'));
  const repo = openUserlandRepo(dir);
  if (created) await run('git', ['init', '-q', '-b', 'main', dir]);
  for (const f of files) {
    const target = join(dir, f.path);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
  }
  await repo.snapshot(created ? 'Initialize userland' : 'Add missing userland files');
  return { repo, created };
}
