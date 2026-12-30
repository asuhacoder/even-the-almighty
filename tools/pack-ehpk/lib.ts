import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { decodePng, encodePng } from '@almighty/stdlib';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../..');

export const PERMISSION_NAMES = ['network', 'g2-microphone', 'phone-microphone', 'album', 'location', 'camera'] as const;
export type PermissionName = (typeof PERMISSION_NAMES)[number];

const PERMISSION_DESC: Record<PermissionName, string> = {
  network: 'Connects to the Almighty host that the owner runs on their own computer, which supplies the screens and the AI chat.',
  'g2-microphone': 'Records spoken requests from the glasses microphone when the wearer starts a voice chat or their own app asks; audio goes only to the owner\'s host.',
  'phone-microphone': 'Records spoken requests from the phone microphone when the wearer starts it; audio goes only to the owner\'s host.',
  album: 'Lets apps the owner builds use a photo the wearer picks.',
  location: 'Lets apps the owner builds show location-based information, only when such an app asks.',
  camera: 'Lets apps the owner builds take a photo, only when such an app asks and the wearer confirms.',
};

export interface PackSettings {
  readonly packageId: string;
  readonly appName: string;
  readonly version: string;
  readonly supportedLanguages: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly publicUrl?: string;
  readonly relayUrl?: string;
}

export interface UserlandManifest {
  readonly permissions?: readonly string[];
  readonly whitelist?: readonly string[];
}

export interface AppJson {
  package_id: string;
  edition: '202601';
  name: string;
  version: string;
  min_sdk_version: string;
  entrypoint: 'index.html';
  permissions: ({ name: 'network'; desc: string; whitelist: string[] } | { name: Exclude<PermissionName, 'network'>; desc: string })[];
  supported_languages: string[];
}

const LANGUAGES = new Set(['en', 'de', 'fr', 'es', 'it', 'zh', 'ja', 'ko']);

export function normalizeOrigin(value: string): string {
  if (value.includes('*')) throw new Error(`whitelist entries must be exact origins, wildcards are rejected: ${value}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`not a URL: ${value}`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) throw new Error(`unsupported scheme in ${value}; use http, https, ws or wss`);
  if (url.username || url.password) throw new Error(`credentials are not allowed in ${value}`);
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) throw new Error(`whitelist entries are origins only (no path or query): ${value}`);
  return `${url.protocol}//${url.host}`;
}

function pairedOrigins(value: string): string[] {
  const origin = normalizeOrigin(value);
  const url = new URL(origin);
  const twin = { 'http:': 'ws:', 'https:': 'wss:', 'ws:': 'http:', 'wss:': 'https:' }[url.protocol];
  return twin ? [origin, `${twin}//${url.host}`] : [origin];
}

export function buildAppJson(settings: PackSettings, manifest: UserlandManifest, sdkVersion = '0.0.16'): AppJson {
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(settings.packageId)) throw new Error(`invalid package id ${settings.packageId}`);
  if (settings.appName.length === 0 || settings.appName.length > 20) throw new Error('app name must be 1..20 characters');
  if (/even/i.test(settings.appName)) throw new Error('app name must not contain "Even" (Even Hub review rule)');
  if (!/^\d+\.\d+\.\d+$/.test(settings.version)) throw new Error(`version must be x.y.z, got ${settings.version}`);
  const whitelist = new Set<string>();
  for (const entry of [settings.publicUrl, settings.relayUrl, ...settings.allowedOrigins, ...(manifest.whitelist ?? [])]) {
    if (!entry) continue;
    for (const o of pairedOrigins(entry)) whitelist.add(o);
  }
  const requested = new Set<PermissionName>(['network']);
  for (const p of manifest.permissions ?? []) {
    if (!(PERMISSION_NAMES as readonly string[]).includes(p)) throw new Error(`unknown permission ${p}; allowed: ${PERMISSION_NAMES.join(', ')}`);
    requested.add(p as PermissionName);
  }
  const permissions: AppJson['permissions'] = [];
  for (const name of PERMISSION_NAMES) {
    if (!requested.has(name)) continue;
    if (name === 'network') permissions.push({ name, desc: PERMISSION_DESC[name], whitelist: [...whitelist].sort() });
    else permissions.push({ name, desc: PERMISSION_DESC[name] });
  }
  const languages = settings.supportedLanguages.map((l) => l.toLowerCase());
  for (const l of languages) if (!LANGUAGES.has(l)) throw new Error(`unsupported language ${l}`);
  return {
    package_id: settings.packageId,
    edition: '202601',
    name: settings.appName,
    version: settings.version,
    min_sdk_version: sdkVersion,
    entrypoint: 'index.html',
    permissions,
    supported_languages: languages.length > 0 ? languages : ['en'],
  };
}

const GLYPH = [
  '............',
  '.##......##.',
  '.##......##.',
  '..##....##..',
  '..########..',
  '..##....##..',
  '...##..##...',
  '...##..##...',
  '....####....',
  '....####....',
  '.....##.....',
  '............',
];

export function iconBitmap(): boolean[][] {
  const out: boolean[][] = [];
  for (let y = 0; y < 24; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < 24; x++) row.push(GLYPH[y >> 1]?.[x >> 1] === '#');
    out.push(row);
  }
  return out;
}

export function generateIconPng(): Uint8Array {
  const bits = iconBitmap();
  const data = new Uint8Array(24 * 24);
  for (let y = 0; y < 24; y++) for (let x = 0; x < 24; x++) data[y * 24 + x] = bits[y]![x] ? 1 : 0;
  return encodePng({ width: 24, height: 24, channels: 1, bitDepth: 1, data });
}

export function checkIcon(png: Uint8Array): string[] {
  const problems: string[] = [];
  const img = decodePng(png);
  if (img.width !== 24 || img.height !== 24) problems.push(`icon must be 24x24, got ${img.width}x${img.height}`);
  const at = (x: number, y: number) => {
    const i = (y * img.width + x) * 4;
    const v = img.rgba[i] ?? 0;
    if (v !== 0 && v !== 255) problems.push(`pixel ${x},${y} is not pure black or white`);
    return v;
  };
  for (let y = 0; y + 1 < img.height; y += 2) {
    for (let x = 0; x + 1 < img.width; x += 2) {
      const v = at(x, y);
      if (at(x + 1, y) !== v || at(x, y + 1) !== v || at(x + 1, y + 1) !== v) problems.push(`2x2 block at ${x},${y} is not uniform`);
    }
  }
  return [...new Set(problems)];
}

function cliEntry(): string {
  const require = createRequire(join(here, 'package.json'));
  const pkgDir = dirname(require.resolve('@evenrealities/evenhub-cli/package.json'));
  return join(pkgDir, 'main.js');
}

export async function buildEdge(outDir: string): Promise<string> {
  const edgeDir = join(REPO_ROOT, 'apps/edge');
  const vite = join(REPO_ROOT, 'node_modules/vite/bin/vite.js');
  const viteBin = existsSync(vite) ? vite : join(edgeDir, 'node_modules/vite/bin/vite.js');
  await run(process.execPath, [viteBin, 'build', '--outDir', outDir, '--emptyOutDir'], { cwd: edgeDir, maxBuffer: 16 * 1024 * 1024 });
  if (!existsSync(join(outDir, 'index.html'))) throw new Error('edge build produced no index.html');
  return outDir;
}

export interface PackResult {
  readonly ehpk: string;
  readonly appJson: string;
  readonly icon: string;
  readonly bytes: number;
}

export async function packEhpk(opts: { appJson: AppJson; distDir: string; outFile: string; iconFile?: string }): Promise<PackResult> {
  const work = mkdtempSync(join(tmpdir(), 'almighty-pack-'));
  const manifestPath = join(work, 'app.json');
  writeFileSync(manifestPath, JSON.stringify(opts.appJson, null, 2) + '\n');
  const out = resolve(opts.outFile);
  await run(process.execPath, [cliEntry(), 'pack', manifestPath, opts.distDir, '-o', out, '--sdk-ver', opts.appJson.min_sdk_version], { maxBuffer: 16 * 1024 * 1024 });
  if (!existsSync(out)) throw new Error('evenhub pack produced no file');
  const icon = opts.iconFile ?? out.replace(/\.ehpk$/, '') + '.icon.png';
  writeFileSync(icon, generateIconPng());
  const appJsonCopy = out.replace(/\.ehpk$/, '') + '.app.json';
  writeFileSync(appJsonCopy, JSON.stringify(opts.appJson, null, 2) + '\n');
  return { ehpk: out, appJson: appJsonCopy, icon, bytes: statSync(out).size };
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function verifyEhpk(path: string): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (!existsSync(path)) return { ok: false, problems: [`${path} does not exist`] };
  const bytes = readFileSync(path);
  if (bytes.byteLength < 16) problems.push('file is too small to be an .ehpk');
  if (bytes.subarray(0, 4).toString('latin1') !== 'EHPK') problems.push('missing EHPK magic');
  return { ok: problems.length === 0, problems };
}

export interface HomeSettings {
  readonly settings: PackSettings;
  readonly manifest: UserlandManifest;
}

export function readHomeSettings(home: string | null): HomeSettings {
  const fallback: PackSettings = { packageId: 'com.example.almighty', appName: 'Almighty', version: '0.1.0', supportedLanguages: ['en', 'ja'], allowedOrigins: [], publicUrl: 'https://host.example.com' };
  if (!home) return { settings: fallback, manifest: { permissions: ['g2-microphone', 'phone-microphone'] } };
  const cfgPath = join(home, 'config.json');
  const cfg = existsSync(cfgPath) ? readJson<{ publicUrl?: string; relay?: { url?: string } | null; ehpk?: Partial<PackSettings> }>(cfgPath) : {};
  const manifestPath = join(home, 'userland', 'manifest.json');
  const manifest = existsSync(manifestPath) ? readJson<UserlandManifest>(manifestPath) : {};
  const e = cfg.ehpk ?? {};
  return {
    settings: {
      packageId: e.packageId ?? fallback.packageId,
      appName: e.appName ?? fallback.appName,
      version: e.version ?? fallback.version,
      supportedLanguages: e.supportedLanguages ?? fallback.supportedLanguages,
      allowedOrigins: e.allowedOrigins ?? [],
      ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
      ...(cfg.relay?.url ? { relayUrl: cfg.relay.url } : {}),
    },
    manifest,
  };
}

export async function packFromHome(opts: { home: string | null; out: string; stage?: string }): Promise<PackResult & { stage: string; app: AppJson }> {
  const { settings, manifest } = readHomeSettings(opts.home);
  const app = buildAppJson(settings, manifest);
  const stage = opts.stage ?? mkdtempSync(join(tmpdir(), 'almighty-stage-'));
  const dist = await buildEdge(join(stage, 'dist'));
  writeFileSync(join(stage, 'app.json'), JSON.stringify(app, null, 2) + '\n');
  const result = await packEhpk({ appJson: app, distDir: dist, outFile: opts.out });
  return { ...result, stage, app };
}
