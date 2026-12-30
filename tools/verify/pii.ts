import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface PiiFinding {
  readonly where: string;
  readonly rule: string;
  readonly match: string;
}

const join_ = (...parts: string[]) => parts.join('');

const ALLOWED_EMAILS = ['noreply@github.com'];

const ALLOWED_EMAIL_DOMAINS = ['example.com', 'example.org', 'example.net', 'localhost', 'users.noreply.github.com', 'almighty.invalid'];

const RULES: { readonly rule: string; readonly pattern: RegExp; readonly allow?: (m: string) => boolean }[] = [
  {
    rule: 'private IPv4 address',
    pattern: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g,
  },
  { rule: 'tailnet host name', pattern: new RegExp(join_('[a-z0-9-]+\\.[a-z0-9-]+', '\\.ts', '\\.net\\b'), 'gi') },
  { rule: 'local user path', pattern: new RegExp(join_('(?:/', 'Users|/', 'home)/(?!user\\b|runner\\b|example\\b)[A-Za-z0-9._-]+'), 'g') },
  { rule: 'Windows user path', pattern: new RegExp(join_('[A-Za-z]:', '\\\\{1,2}', 'Users', '\\\\{1,2}[A-Za-z0-9._-]+'), 'g') },
  {
    rule: 'email address',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    allow: (m) => ALLOWED_EMAILS.includes(m.toLowerCase()) || ALLOWED_EMAIL_DOMAINS.some((d) => m.toLowerCase().endsWith(`@${d}`) || m.toLowerCase().endsWith(`.${d}`)),
  },
  { rule: 'private key', pattern: new RegExp(join_('-----BEGIN ', '(?:RSA |EC |OPENSSH )?', 'PRIVATE KEY-----'), 'g') },
  { rule: 'API token', pattern: new RegExp(join_('\\b(?:s', 'k-[A-Za-z0-9_-]{20,}|g', 'h[pousr]_[A-Za-z0-9]{30,}|A', 'KIA[0-9A-Z]{16}|x', 'ox[bpa]-[A-Za-z0-9-]{10,})'), 'g') },
];

export function scanText(text: string, where: string, extraDeny: readonly string[] = []): PiiFinding[] {
  const out: PiiFinding[] = [];
  for (const { rule, pattern, allow } of RULES) {
    for (const m of text.matchAll(pattern)) {
      if (allow?.(m[0])) continue;
      out.push({ where, rule, match: m[0] });
    }
  }
  for (const word of extraDeny) {
    if (word.length < 3) continue;
    if (text.toLowerCase().includes(word.toLowerCase())) out.push({ where, rule: 'deny-listed word', match: word });
  }
  return out;
}

const BINARY = /\.(png|jpe?g|gif|wasm|ehpk|ico|woff2?|ttf)$/i;

export function scanTrackedFiles(root: string, extraDeny: readonly string[] = []): PiiFinding[] {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const out: PiiFinding[] = [];
  for (const f of files) {
    if (BINARY.test(f)) continue;
    out.push(...scanText(readFileSync(join(root, f), 'utf8'), f, extraDeny));
  }
  return out;
}

export function scanHistory(root: string, range: string, extraDeny: readonly string[] = []): PiiFinding[] {
  const log = execFileSync('git', ['-C', root, 'log', '-p', '--format=commit %H%nAuthor: %an <%ae>%nCommitter: %cn <%ce>%n%n%B', range], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return scanText(log, `git log -p ${range}`, extraDeny);
}

export function scanDirectory(dir: string, extraDeny: readonly string[] = []): PiiFinding[] {
  const out: PiiFinding[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (!BINARY.test(p)) out.push(...scanText(readFileSync(p, 'utf8'), relative(dir, p), extraDeny));
    }
  };
  walk(dir);
  return out;
}

export function denyListFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env['ALMIGHTY_PII_DENYLIST'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}
