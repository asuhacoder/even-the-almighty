import { createAdpcmEncoder, createVad, type AdpcmEncoder, type Vad } from '@almighty/stdlib';
import { AudioSourceCode, MicCodec, SpeakerRoleCode, StreamKind, encodeBinary } from '@almighty/wire';

export type MicOwner = 'chat' | 'userland';
export type MicSource = 'glasses' | 'phone';

export interface MicConfig {
  readonly codec: 'pcm16' | 'adpcm4';
  readonly vad: boolean;
}

export interface AudioCapture {
  open(owner: MicOwner, source: MicSource): Promise<boolean>;
  close(owner?: MicOwner): Promise<void>;
  push(audioEvent: Readonly<Record<string, unknown>>): void;
  configure(config: Partial<MicConfig>): void;
  readonly owner: MicOwner | null;
  readonly source: MicSource;
  readonly config: MicConfig;
}

export interface AudioCaptureOptions {
  readonly control: (open: boolean, source?: MicSource) => Promise<unknown>;
  readonly sendFrame: (bytes: Uint8Array) => void;
}

const ROLE_CODES: Readonly<Record<string, number>> = { unknown: SpeakerRoleCode.Unknown, self: SpeakerRoleCode.Self, other: SpeakerRoleCode.Other };

export function createAudioCapture({ control, sendFrame }: AudioCaptureOptions): AudioCapture {
  let owner: MicOwner | null = null;
  let source: MicSource = 'glasses';
  let config: MicConfig = { codec: 'pcm16', vad: false };
  let seq = 0;
  let encoder: AdpcmEncoder = createAdpcmEncoder();
  let vad: Vad | null = null;
  let meta: { speakerRole: number; direction: number | null } = { speakerRole: SpeakerRoleCode.Unknown, direction: null };

  const emit = (pcm: Uint8Array): void => {
    if (pcm.byteLength === 0) return;
    const adpcm = config.codec === 'adpcm4';
    const payload = adpcm ? encoder.encode(pcm) : pcm;
    if (payload.byteLength === 0) return;
    sendFrame(
      encodeBinary({
        kind: StreamKind.Mic,
        seq: seq++,
        codec: adpcm ? MicCodec.Adpcm4 : MicCodec.Pcm16,
        source: source === 'phone' ? AudioSourceCode.Phone : AudioSourceCode.Glasses,
        speakerRole: meta.speakerRole as 0 | 1 | 2,
        direction: meta.direction,
        payload,
      }),
    );
  };

  const reset = (): void => {
    encoder = createAdpcmEncoder();
    vad = config.vad ? createVad({ prerollMs: 1000 }) : null;
  };

  return {
    async open(next, nextSource) {
      if (owner !== null && owner !== next) return false;
      if (owner === next && source === nextSource) return true;
      owner = next;
      source = nextSource;
      reset();
      let ok = false;
      try {
        ok = (await control(true, nextSource)) !== false;
      } catch {
        ok = false;
      }
      if (!ok && owner === next) owner = null;
      return ok;
    },
    async close(which) {
      if (owner === null || (which !== undefined && owner !== which)) return;
      owner = null;
      vad = null;
      await control(false).catch(() => undefined);
    },
    push(audioEvent) {
      const pcm = audioEvent['audioPcm'];
      if (owner === null || !(pcm instanceof Uint8Array)) return;
      const direction = audioEvent['direction'];
      meta = {
        speakerRole: ROLE_CODES[String(audioEvent['speakerRole'])] ?? SpeakerRoleCode.Unknown,
        direction: typeof direction === 'number' && Number.isInteger(direction) && Math.abs(direction) <= 32767 ? direction : null,
      };
      if (!vad) return emit(pcm);
      for (const ev of vad.push(pcm)) {
        if (ev.type === 'start') emit(ev.preroll);
        else if (ev.type === 'audio') emit(ev.pcm);
      }
    },
    configure(next) {
      config = { ...config, ...next };
      reset();
    },
    get owner() {
      return owner;
    },
    get source() {
      return source;
    },
    get config() {
      return config;
    },
  };
}
