import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { denyListFromEnv, scanDirectory, scanText, scanTrackedFiles } from '../pii.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const j = (...parts: string[]): string => parts.join('');

const rulesFor = (text: string): string[] => scanText(text, 'sample').map((f) => f.rule);

const CAUGHT: readonly { readonly rule: string; readonly samples: readonly string[] }[] = [
  {
    rule: 'private IPv4 address',
    samples: [['10', '1', '2', '3'].join('.'), ['172', '16', '0', '9'].join('.'), ['172', '31', '255', '1'].join('.'), ['192', '168', '1', '20'].join('.'), ['100', '101', '7', '8'].join('.')],
  },
  { rule: 'tailnet host name', samples: [j('laptop.', 'tail1234', '.ts', '.net')] },
  { rule: 'local user path', samples: [j('/', 'Users', '/alice/project'), j('/', 'home', '/bob/.config')] },
  { rule: 'Windows user path', samples: [j('C:', '\\', 'Users', '\\', 'alice'), j('D:', '\\\\', 'Users', '\\\\', 'bob')] },
  { rule: 'email address', samples: [j('alice', '@', 'mail.test'), j('first.last+tag', '@', 'corp.example.co.uk')] },
  { rule: 'private key', samples: [j('-----BEGIN ', 'PRIVATE KEY-----'), j('-----BEGIN ', 'OPENSSH ', 'PRIVATE KEY-----')] },
  {
    rule: 'API token',
    samples: [j('s', 'k-', 'a'.repeat(24)), j('g', 'hp_', 'A1'.repeat(18)), j('A', 'KIA', 'ABCDEFGHIJKLMNOP'), j('x', 'oxb-', '1234567890-abc')],
  },
];

test('each PII rule catches its pattern', () => {
  for (const { rule, samples } of CAUGHT) {
    for (const sample of samples) {
      const findings = scanText(`before ${sample} after`, 'sample');
      assert.ok(
        findings.some((f) => f.rule === rule && sample.includes(f.match)),
        `${rule} should catch ${JSON.stringify(sample)}, got ${JSON.stringify(findings)}`,
      );
      assert.equal(findings[0]?.where, 'sample');
    }
  }
});

test('documentation values, loopback and project placeholders pass', () => {
  const allowed = [
    'http://192.0.2.10:7777/edge',
    'ws://127.0.0.1:8765/edge',
    ['172', '32', '0', '1'].join('.'),
    ['100', '63', '0', '1'].join('.'),
    'https://example.com/path',
    j('someone', '@', 'example.com'),
    j('ops', '@', 'mail.example.org'),
    j('12345+octocat', '@', 'users.noreply.github.com'),
    j('almighty', '@', 'localhost'),
    j('bot', '@', 'almighty.invalid'),
    '/home/user/.almighty',
    '/home/runner/work',
    j('/', 'Users', '/example/project'),
    'sk-short',
  ];
  for (const sample of allowed) assert.deepEqual(rulesFor(sample), [], JSON.stringify(sample));
});

test('the deny list matches case-insensitively and ignores words shorter than three characters', () => {
  const findings = scanText('Built for ACME Industries by jd', 'notes.md', ['acme', 'jd']);
  assert.deepEqual(findings, [{ where: 'notes.md', rule: 'deny-listed word', match: 'acme' }]);
  assert.deepEqual(denyListFromEnv({ ALMIGHTY_PII_DENYLIST: ' acme , ,secret-project ' }), ['acme', 'secret-project']);
  assert.deepEqual(denyListFromEnv({}), []);
});

test('scanDirectory reports text files by relative path and skips binary assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'almighty-pii-'));
  try {
    writeFileSync(join(dir, 'clean.txt'), 'http://192.0.2.10/');
    writeFileSync(join(dir, 'leak.txt'), j('mail me at alice', '@', 'mail.test'));
    writeFileSync(join(dir, 'logo.png'), j('alice', '@', 'mail.test'));
    assert.deepEqual(
      scanDirectory(dir).map((f) => [f.where, f.rule]),
      [['leak.txt', 'email address']],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the tracked files of this repository and these test files are clean', () => {
  assert.deepEqual(scanTrackedFiles(root), []);
  for (const name of readdirSync(here).filter((n) => n.endsWith('.ts'))) assert.deepEqual(scanText(readFileSync(join(here, name), 'utf8'), name), [], name);
});
