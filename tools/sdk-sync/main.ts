import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { diffSpec, extractSdkModel, renderGenerated } from './lib.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');

export function locateSdk(): { dts: string; version: string } {
  const require = createRequire(join(here, 'package.json'));
  const entry = require.resolve('@evenrealities/even_hub_sdk');
  const root = resolve(dirname(entry), '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  return { dts: join(root, 'dist', 'index.d.ts'), version: pkg.version };
}

export async function syncSdkSpec(opts: { check?: boolean } = {}): Promise<{ changed: boolean; report: string }> {
  const { dts, version } = locateSdk();
  const model = extractSdkModel(dts, version);
  const target = join(repoRoot, 'packages/sdk-spec/src/generated.ts');
  const next = renderGenerated(model);
  const prev = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const lines: string[] = [`SDK ${version}: ${model.methods.length} methods, ${model.listeners.length} listeners, ${Object.keys(model.models).length} models, ${Object.keys(model.enums).length} enums`];
  if (prev) {
    const old = (await import(pathToFileURL(target).href)) as {
      SDK_METHODS: readonly { name: string }[];
      SDK_MODEL_FIELDS: Readonly<Record<string, readonly { name: string }[]>>;
    };
    const d = diffSpec({ methods: old.SDK_METHODS, fields: old.SDK_MODEL_FIELDS }, model);
    for (const [label, items] of Object.entries(d)) if (items.length > 0) lines.push(`${label}: ${items.join(', ')}`);
  }
  const changed = prev !== next;
  if (changed && !opts.check) writeFileSync(target, next);
  lines.push(changed ? (opts.check ? 'generated.ts is stale' : 'generated.ts updated') : 'generated.ts up to date');
  return { changed, report: lines.join('\n') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const check = process.argv.includes('--check');
  const { changed, report } = await syncSdkSpec({ check });
  console.log(report);
  if (check && changed) process.exitCode = 1;
}
