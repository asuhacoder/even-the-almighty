import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export function projects(): string[] {
  const out: string[] = [];
  for (const group of ['packages', 'apps', 'tools']) {
    const dir = join(root, group);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      const cfg = join(dir, name, 'tsconfig.json');
      if (existsSync(cfg)) out.push(cfg);
    }
  }
  return out;
}

export function typecheckAll(): void {
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  for (const cfg of projects()) {
    process.stdout.write(`tsc -p ${cfg.slice(root.length + 1)}\n`);
    execFileSync(process.execPath, [tsc, '-p', cfg], { stdio: 'inherit' });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) typecheckAll();
