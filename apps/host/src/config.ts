import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const AGENT_PRESETS = {
  claude: ['claude-code-acp'],
  codex: ['codex-acp'],
  gemini: ['gemini', '--experimental-acp'],
  opencode: ['opencode', 'acp'],
  dsh: ['dsh', '--profile', 'acp'],
} as const;

export type AgentPreset = keyof typeof AGENT_PRESETS;

export interface AgentConfig {
  preset: AgentPreset | 'custom';
  command?: string[];
  env?: Record<string, string>;
  idleShutdownSec: number;
  turnTimeoutSec: number;
}

export interface EhpkConfig {
  packageId: string;
  appName: string;
  version: string;
  allowedOrigins: string[];
  supportedLanguages: string[];
}

export interface AlmightyConfig {
  port: number;
  bind: string;
  publicUrl: string;
  keepaliveSec: number;
  relay: { url: string } | null;
  agent: AgentConfig;
  ehpk: EhpkConfig;
  probationSec: number;
  handlerTimeoutMs: number;
  workerMemoryMb: number;
  diagnostics: boolean;
}

export const DEFAULT_CONFIG: AlmightyConfig = {
  port: 8765,
  bind: '127.0.0.1',
  publicUrl: 'http://127.0.0.1:8765',
  keepaliveSec: 90,
  relay: null,
  agent: { preset: 'claude', idleShutdownSec: 0, turnTimeoutSec: 600 },
  ehpk: {
    packageId: 'com.example.almighty',
    appName: 'Almighty',
    version: '0.1.0',
    allowedOrigins: [],
    supportedLanguages: ['en', 'ja'],
  },
  probationSec: 15,
  handlerTimeoutMs: 5000,
  workerMemoryMb: 256,
  diagnostics: false,
};

export interface HomePaths {
  readonly home: string;
  readonly config: string;
  readonly secrets: string;
  readonly token: string;
  readonly hooksToken: string;
  readonly pairing: string;
  readonly state: string;
  readonly kv: string;
  readonly sqlite: string;
  readonly acpSession: string;
  readonly userland: string;
  readonly logs: string;
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['ALMIGHTY_HOME'] || join(homedir(), '.almighty');
}

export function homePaths(home: string): HomePaths {
  const state = join(home, 'state');
  return {
    home,
    config: join(home, 'config.json'),
    secrets: join(home, 'secrets.json'),
    token: join(home, 'token'),
    hooksToken: join(home, 'hooks-token'),
    pairing: join(home, 'pairing'),
    state,
    kv: join(state, 'kv.json'),
    sqlite: join(state, 'userland.sqlite'),
    acpSession: join(state, 'acp-session.json'),
    userland: join(home, 'userland'),
    logs: join(state, 'logs'),
  };
}

const PRIVATE_FILES = ['config', 'secrets', 'token', 'hooksToken', 'pairing'] as const;

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function ensureHome(home = resolveHome()): HomePaths {
  const p = homePaths(home);
  for (const dir of [p.home, p.state, p.logs]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  if (!existsSync(p.config)) writePrivate(p.config, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  if (!existsSync(p.secrets)) writePrivate(p.secrets, '{}\n');
  if (!existsSync(p.token)) writePrivate(p.token, randomBytes(32).toString('base64url') + '\n');
  if (!existsSync(p.hooksToken)) writePrivate(p.hooksToken, randomBytes(32).toString('base64url') + '\n');
  for (const key of PRIVATE_FILES) if (existsSync(p[key])) chmodSync(p[key], 0o600);
  return p;
}

export function permissionProblems(p: HomePaths): string[] {
  const problems: string[] = [];
  const check = (path: string, want: number) => {
    if (!existsSync(path)) return;
    const mode = statSync(path).mode & 0o777;
    if ((mode & ~want) !== 0) problems.push(`${path} is ${mode.toString(8)}, expected ${want.toString(8)}`);
  };
  check(p.home, 0o700);
  check(p.state, 0o700);
  for (const key of PRIVATE_FILES) check(p[key], 0o600);
  return problems;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, patch: unknown): T {
  if (!isRecord(base) || !isRecord(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = k in base ? merge((base as Record<string, unknown>)[k], v) : v;
  return out as T;
}

export function parseConfig(raw: unknown): AlmightyConfig {
  const cfg = merge(DEFAULT_CONFIG, raw);
  const errors: string[] = [];
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) errors.push('port must be an integer 0..65535');
  if (typeof cfg.bind !== 'string') errors.push('bind must be a string');
  if (typeof cfg.keepaliveSec !== 'number' || cfg.keepaliveSec < 0) errors.push('keepaliveSec must be >= 0 (0 disables pings)');
  const preset = cfg.agent.preset;
  if (preset !== 'custom' && !(preset in AGENT_PRESETS)) errors.push(`agent.preset must be one of ${Object.keys(AGENT_PRESETS).join(', ')}, custom`);
  if (preset === 'custom' && (!Array.isArray(cfg.agent.command) || cfg.agent.command.length === 0)) errors.push('agent.command is required for the custom preset');
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(cfg.ehpk.packageId)) errors.push('ehpk.packageId must look like com.example.app');
  if (cfg.ehpk.appName.length === 0 || cfg.ehpk.appName.length > 20) errors.push('ehpk.appName must be 1..20 characters');
  if (!/^\d+\.\d+\.\d+$/.test(cfg.ehpk.version)) errors.push('ehpk.version must be x.y.z');
  if (errors.length > 0) throw new Error(`invalid config: ${errors.join('; ')}`);
  return cfg;
}

export function agentCommand(agent: AgentConfig): string[] {
  if (agent.preset === 'custom') return [...(agent.command ?? [])];
  return [...AGENT_PRESETS[agent.preset]];
}

export interface LoadedHome {
  readonly paths: HomePaths;
  readonly config: AlmightyConfig;
  readonly token: string;
  readonly hooksToken: string;
  readonly secrets: Readonly<Record<string, string>>;
}

export function loadHome(home = resolveHome()): LoadedHome {
  const paths = ensureHome(home);
  const config = parseConfig(JSON.parse(readFileSync(paths.config, 'utf8')));
  const secretsRaw: unknown = JSON.parse(readFileSync(paths.secrets, 'utf8'));
  const secrets: Record<string, string> = {};
  if (isRecord(secretsRaw)) for (const [k, v] of Object.entries(secretsRaw)) if (typeof v === 'string') secrets[k] = v;
  return {
    paths,
    config,
    token: readFileSync(paths.token, 'utf8').trim(),
    hooksToken: readFileSync(paths.hooksToken, 'utf8').trim(),
    secrets: Object.freeze(secrets),
  };
}

export function saveConfig(paths: HomePaths, config: AlmightyConfig): void {
  writePrivate(paths.config, JSON.stringify(parseConfig(config), null, 2) + '\n');
}
