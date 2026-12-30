import type { SdkCall } from '@almighty/sdk-spec';
import { BLANK_PAGE, canonicalJson, composePage, createRenderPlanner, fnv1a, packGray4, pageHash, type MenuOptions, type PageSpec, type Screen } from '@almighty/stdlib';
import { toBase64Url, type OfflineAlarm, type OfflineSync } from '@almighty/wire';
import type { OfflineApi } from './userland-api.ts';

export type OfflineSnapshot = Parameters<OfflineApi['publish']>[0];

export interface DisplayServiceOptions {
  readonly menu: () => MenuOptions;
  readonly rpc: (calls: readonly SdkCall[]) => Promise<unknown>;
  readonly connected: () => boolean;
  readonly sendOffline: (msg: OfflineSync) => void;
  readonly log: (text: string) => void;
}

export interface DisplayService {
  show(screen: Screen): Promise<void>;
  blank(): Promise<void>;
  upgradeText(containerID: number, text: string, opts?: { contentOffset?: number; contentLength?: number; textColor?: number }): Promise<void>;
  current(): Screen;
  userScreen(): Screen;
  connect(pageHash: string | undefined): Promise<void>;
  refresh(): Promise<void>;
  publishOffline(snapshot: OfflineSnapshot): void;
  committedHash(): string | null;
  idle(): Promise<void>;
}

const UNKNOWN_PAGE: PageSpec = { textObject: [{ containerID: -1, containerName: '\u0000unknown' }] };

export function serializeScreen(screen: Screen): Record<string, unknown> {
  const images: Record<string, unknown> = {};
  for (const [id, image] of screen.images ?? []) images[id] = { width: image.width, height: image.height, data: toBase64Url(packGray4(image)) };
  return screen.images && screen.images.size > 0 ? { page: screen.page, images } : { page: screen.page };
}

function patchText(prev: string, text: string, offset: number | undefined, length: number | undefined): string {
  if (offset === undefined) return text;
  const chars = [...prev];
  return [...chars.slice(0, offset), text, ...chars.slice(offset + (length ?? chars.length - offset))].join('');
}

export function createDisplayService(opts: DisplayServiceOptions): DisplayService {
  const planner = createRenderPlanner();
  let user: Screen = { page: BLANK_PAGE };
  let chain: Promise<void> = Promise.resolve();
  let offlineHash: string | null = null;
  let offlinePending: OfflineSync | null = null;

  const compose = (screen: Screen): Screen => ({ ...screen, page: composePage(screen.page, opts.menu()) });
  const markUnknown = (): void => planner.commit({ page: UNKNOWN_PAGE });
  planner.commit(compose(user));

  const flushNow = async (): Promise<void> => {
    if (!opts.connected()) return;
    const { commands, warnings } = planner.plan(compose(user));
    for (const w of warnings) opts.log(w);
    if (commands.length === 0) return;
    try {
      await opts.rpc(commands.map((c) => ({ method: c.method, args: c.args })));
    } catch (err) {
      markUnknown();
      opts.log(`render failed, the next render rebuilds the page: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const flush = (): Promise<void> => {
    chain = chain.then(flushNow, flushNow);
    return chain;
  };

  const show = async (screen: Screen): Promise<void> => {
    createRenderPlanner().plan(compose(screen));
    user = screen;
    return flush();
  };

  const sendOffline = (): void => {
    if (!offlinePending || !opts.connected()) return;
    opts.sendOffline(offlinePending);
    offlinePending = null;
  };

  return {
    show,
    blank: () => show({ page: BLANK_PAGE }),
    upgradeText(containerID, text, o = {}) {
      const texts = user.page.textObject ?? [];
      if (!texts.some((t) => t.containerID === containerID)) return Promise.reject(new Error(`no text container ${containerID} on the current screen`));
      const textObject = texts.map((t) =>
        t.containerID === containerID
          ? { ...t, content: patchText(t.content ?? '', text, o.contentOffset, o.contentLength), ...(o.textColor === undefined ? {} : { textColor: o.textColor }) }
          : t,
      );
      return show({ ...user, page: { ...user.page, textObject } });
    },
    current: () => compose(user),
    userScreen: () => user,
    async connect(hash) {
      const committed = planner.current;
      if (!committed || hash === undefined || pageHash(committed.page) !== hash) markUnknown();
      sendOffline();
      await flush();
    },
    refresh: flush,
    publishOffline(snapshot) {
      const alarms: OfflineAlarm[] = (snapshot.alarms ?? []).map((a) => ({ id: String(a.id), at: Number(a.at), text: String(a.text) }));
      const screen = snapshot.screen ? serializeScreen(snapshot.screen) : undefined;
      const hash = fnv1a(canonicalJson({ screen, alarms }));
      if (hash === offlineHash) return;
      offlineHash = hash;
      offlinePending = { t: 'offline.sync', hash, alarms, ...(screen ? { screen } : {}) };
      sendOffline();
    },
    committedHash: () => (planner.current ? pageHash(planner.current.page) : null),
    idle: () => chain,
  };
}
