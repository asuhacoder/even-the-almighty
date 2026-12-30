import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARDWARE_LIMITS as L } from '@almighty/sdk-spec';
import { analyzeLayout, BLANK_PAGE, classifyEvent, composePage, createRenderPlanner, RenderLimitError, systemClock, type Clock, type MenuOptions, type PageSpec, type Screen, type SystemMenuMode } from '@almighty/stdlib';
import type { ValidationResult } from './runtime-types.ts';
import { spawnUserland, type UserlandWorker } from './userland-worker.ts';
import { simulatedEvent } from './input-events.ts';

export interface ValidateOptions {
  readonly handlerTimeoutMs: number;
  readonly memoryMb: number;
  readonly loadTimeoutMs?: number;
  readonly clock?: Clock;
  readonly secrets?: Readonly<Record<string, string>>;
}

export function readSystemMenu(dir: string): SystemMenuMode {
  const path = join(dir, 'manifest.json');
  if (!existsSync(path)) return 'auto';
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { systemMenu?: unknown };
    return raw.systemMenu === 'manual' ? 'manual' : 'auto';
  } catch {
    return 'auto';
  }
}

export function screenProblems(screen: Screen): string[] {
  const page = screen.page;
  const problems: string[] = [];
  try {
    createRenderPlanner().plan(screen);
  } catch (err) {
    if (!(err instanceof RenderLimitError)) throw err;
    problems.push(err.message);
  }
  const texts = page.textObject ?? [];
  const lists = page.listObject ?? [];
  const images = page.imageObject ?? [];
  const all = [...texts, ...lists, ...images];
  if (all.length > L.containersMax) problems.push(`the page has ${all.length} containers, above the limit of ${L.containersMax}`);
  if (texts.length + lists.length > L.textContainersMax) problems.push(`the page has ${texts.length + lists.length} text and list containers, above the limit of ${L.textContainersMax}`);
  if (images.length > L.imageContainersMax) problems.push(`the page has ${images.length} image containers, above the limit of ${L.imageContainersMax}`);
  const capture = all.filter((c) => c.isEventCapture === 1).length;
  if (capture !== 1) problems.push(`${capture} containers set isEventCapture: 1; exactly one must`);
  for (const c of images) {
    const w = c.width ?? 0;
    const h = c.height ?? 0;
    if (w < L.imageMinWidth || w > L.imageMaxWidth || h < L.imageMinHeight || h > L.imageMaxHeight)
      problems.push(`image container ${c.containerID ?? '?'} is ${w}x${h}; images must be ${L.imageMinWidth}..${L.imageMaxWidth} x ${L.imageMinHeight}..${L.imageMaxHeight}`);
    const data = c.containerID === undefined ? undefined : screen.images?.get(c.containerID);
    if (data && (data.width !== w || data.height !== h)) problems.push(`image ${c.containerID} data is ${data.width}x${data.height} but its container is ${w}x${h}`);
  }
  const menu = page.menuObject?.menuItems ?? [];
  if (menu.length > L.menuItemsMax) problems.push(`the menu has ${menu.length} items, above the limit of ${L.menuItemsMax}`);
  return problems;
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function validateUserland(dir: string, opts: ValidateOptions): Promise<ValidationResult> {
  const menu: MenuOptions = { systemMenu: readSystemMenu(dir), safeMode: false };
  const screens: Screen[] = [];
  let last: Screen = { page: BLANK_PAGE };
  const record = (screen: Screen): void => {
    last = screen;
    screens.push({ ...screen, page: composePage(screen.page, menu) });
  };
  let crashed: string | null = null;
  let worker: UserlandWorker | null = null;
  const fail = (error: string): ValidationResult => ({ ok: false, error, screens, warnings: [] });
  const mainPath = join(dir, 'main.ts');
  if (!existsSync(mainPath)) return fail('main.ts is missing');
  try {
    worker = spawnUserland({
      boot: { mainPath, mode: 'validate', secrets: opts.secrets ?? {}, kv: {}, sqlPath: ':memory:', screen: last, status: null },
      clock: opts.clock ?? systemClock,
      handlerTimeoutMs: opts.handlerTimeoutMs,
      loadTimeoutMs: opts.loadTimeoutMs ?? 10_000,
      memoryMb: opts.memoryMb,
      onCrash: (reason) => {
        crashed = reason;
      },
      services: {
        async call(method, args) {
          switch (method) {
            case 'display.show':
              record(args[0] as Screen);
              return;
            case 'display.blank':
              record({ page: BLANK_PAGE });
              return;
            case 'display.upgradeText': {
              const [id, text] = args as [number, string];
              const page: PageSpec = { ...last.page, textObject: (last.page.textObject ?? []).map((t) => (t.containerID === id ? { ...t, content: text } : t)) };
              record({ ...last, page });
              return;
            }
            case 'ai.ask':
            case 'stt.transcribe':
              throw new Error(`${method} is not available during validation`);
            case 'sdk.call':
              return null;
            default:
              return;
          }
        },
        note() {},
      },
    });
    await worker.ready;
    for (const kind of ['double_tap', 'tap'] as const) await worker.input(classifyEvent(simulatedEvent({ kind })));
  } catch (err) {
    return fail(crashed ?? describe(err));
  } finally {
    await worker?.stop();
  }
  if (crashed) return fail(crashed);
  const warnings = new Set<string>();
  const errors: string[] = [];
  screens.forEach((screen, i) => {
    for (const p of screenProblems(screen)) errors.push(`screen ${i + 1}: ${p}`);
    for (const w of analyzeLayout(screen.page).warnings) warnings.add(w);
  });
  if (errors.length > 0) return { ok: false, error: errors.join('\n'), screens, warnings: [...warnings] };
  return { ok: true, screens, warnings: [...warnings] };
}
