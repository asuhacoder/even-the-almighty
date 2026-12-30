import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAppJson, checkIcon, generateIconPng, iconBitmap, normalizeOrigin, packEhpk, verifyEhpk } from '../lib.ts';

const base = { packageId: 'com.example.almighty', appName: 'Almighty', version: '0.1.0', supportedLanguages: ['en', 'ja'], allowedOrigins: [] as string[] };

test('app.json is synthesized from settings and the userland manifest', () => {
  const app = buildAppJson({ ...base, publicUrl: 'http://192.0.2.10:8765', relayUrl: 'wss://relay.example.com' }, { permissions: ['g2-microphone', 'phone-microphone'], whitelist: ['https://example.com'] });
  assert.equal(app.package_id, 'com.example.almighty');
  assert.equal(app.edition, '202601');
  assert.equal(app.min_sdk_version, '0.0.16');
  assert.deepEqual(app.permissions.map((p) => p.name), ['network', 'g2-microphone', 'phone-microphone']);
  const network = app.permissions[0];
  assert.ok(network && 'whitelist' in network);
  assert.deepEqual(network.whitelist, ['http://192.0.2.10:8765', 'https://example.com', 'https://relay.example.com', 'ws://192.0.2.10:8765', 'wss://example.com', 'wss://relay.example.com']);
  for (const p of app.permissions) assert.ok(p.desc.length > 0 && p.desc.length <= 300);
});

test('wildcards, paths and unknown schemes are rejected', () => {
  assert.throws(() => normalizeOrigin('https://*.example.com'), /wildcards are rejected/);
  assert.throws(() => normalizeOrigin('https://example.com/api'), /origins only/);
  assert.throws(() => normalizeOrigin('ftp://example.com'), /unsupported scheme/);
  assert.throws(() => buildAppJson(base, { whitelist: ['wss://*.example.com'] }), /wildcards/);
  assert.equal(normalizeOrigin('https://example.com/'), 'https://example.com');
});

test('review rules on the name, id, version and permissions are enforced', () => {
  assert.throws(() => buildAppJson({ ...base, appName: 'My Even App' }, {}), /must not contain "Even"/);
  assert.throws(() => buildAppJson({ ...base, appName: 'x'.repeat(21) }, {}), /1\.\.20/);
  assert.throws(() => buildAppJson({ ...base, packageId: 'Almighty' }, {}), /invalid package id/);
  assert.throws(() => buildAppJson({ ...base, version: '1.0' }, {}), /x\.y\.z/);
  assert.throws(() => buildAppJson(base, { permissions: ['bluetooth'] }), /unknown permission/);
});

test('the icon is a 1-bit 24x24 PNG drawn in 2x2 blocks showing the ∀ glyph', () => {
  const png = generateIconPng();
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png[24], 1);
  assert.equal(png[25], 0);
  assert.deepEqual(checkIcon(png), []);
  const bits = iconBitmap();
  assert.ok(bits[2]![2] && bits[2]![21], 'both arms of the ∀ reach the top');
  assert.ok(bits[20]![11] && !bits[20]![3], 'the point is centred at the bottom');
  assert.ok(bits[8]!.slice(4, 20).every(Boolean), 'the crossbar is solid');
});

test('pack produces a verified .ehpk with the app.json and icon beside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-test-'));
  const dist = join(dir, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Almighty</title>');
  const app = buildAppJson({ ...base, publicUrl: 'https://host.example.com' }, { permissions: ['g2-microphone'] });
  const r = await packEhpk({ appJson: app, distDir: dist, outFile: join(dir, 'almighty.ehpk') });
  assert.deepEqual(verifyEhpk(r.ehpk), { ok: true, problems: [] });
  assert.deepEqual(JSON.parse(readFileSync(r.appJson, 'utf8')), app);
  assert.deepEqual(checkIcon(readFileSync(r.icon)), []);
  assert.equal(verifyEhpk(join(dir, 'missing.ehpk')).ok, false);
});
