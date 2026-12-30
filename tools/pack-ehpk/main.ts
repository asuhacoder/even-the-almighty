import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { checkIcon, packFromHome, verifyEhpk } from './lib.ts';
import { readFileSync } from 'node:fs';

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string' }, out: { type: 'string' }, stage: { type: 'string' }, verify: { type: 'boolean' } } });
  const r = await packFromHome({ home: values.home ?? null, out: values.out ?? 'almighty.ehpk', ...(values.stage ? { stage: values.stage } : {}) });
  console.log(`packed ${r.ehpk} (${r.bytes} bytes) for ${r.app.package_id} ${r.app.version}`);
  console.log(`permissions: ${r.app.permissions.map((p) => p.name).join(', ')}`);
  console.log(`icon ${r.icon}, app.json ${r.appJson}`);
  if (values.verify) {
    const v = verifyEhpk(r.ehpk);
    const icon = checkIcon(readFileSync(r.icon));
    if (!v.ok || icon.length > 0) {
      console.error([...v.problems, ...icon].join('\n'));
      return 1;
    }
    console.log('verified: EHPK container, 1-bit 24x24 2x2-block icon');
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main(process.argv.slice(2));
