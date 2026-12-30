import type { SdkCall } from '@almighty/sdk-spec';
import type { InputKind } from '@almighty/stdlib';
import type { AudioCapture } from './audio-capture.ts';
import type { AudioSink } from './audio-sink.ts';

export type ReapReason = 'system_exit' | 'abnormal_exit' | 'explicit_exit' | 'in_case';

export interface LeakReaper {
  reap(reason: ReapReason): Promise<void>;
  readonly reaps: readonly ReapReason[];
}

export interface LeakReaperOptions {
  readonly capture: AudioCapture;
  readonly sink: AudioSink;
  readonly call: (call: SdkCall) => Promise<unknown>;
}

const REAPING_KINDS: ReadonlySet<InputKind> = new Set<InputKind>(['system_exit', 'abnormal_exit']);

export const reapsOn = (kind: InputKind): ReapReason | undefined => (REAPING_KINDS.has(kind) ? (kind as ReapReason) : undefined);

export function createLeakReaper({ capture, sink, call }: LeakReaperOptions): LeakReaper {
  const reaps: ReapReason[] = [];
  const quiet = (c: SdkCall): Promise<unknown> => call(c).catch(() => undefined);
  return {
    async reap(reason) {
      reaps.push(reason);
      sink.stop();
      await Promise.all([
        capture.owner ? capture.close() : quiet({ method: 'audioControl', args: [false] }),
        quiet({ method: 'imuControl', args: [false] }),
        quiet({ method: 'stopAppLocationUpdates', args: [] }),
        sink.suspendNow(),
      ]);
    },
    get reaps() {
      return reaps;
    },
  };
}
