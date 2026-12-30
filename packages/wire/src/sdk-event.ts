import { AudioInputSource, AudioSpeakerRole, type NormalizedEvenHubEvent } from '@almighty/sdk-spec';
import { AudioSourceCode, MicCodec, SpeakerRoleCode, StreamKind, encodeBinary, type MicFrame } from './binary.ts';
import type { ControlMessage } from './control.ts';

const SOURCE_CODES: Readonly<Record<AudioInputSource, AudioSourceCode>> = {
  [AudioInputSource.Glasses]: AudioSourceCode.Glasses,
  [AudioInputSource.Phone]: AudioSourceCode.Phone,
};

const ROLE_CODES: Readonly<Record<AudioSpeakerRole, SpeakerRoleCode>> = {
  [AudioSpeakerRole.Unknown]: SpeakerRoleCode.Unknown,
  [AudioSpeakerRole.Self]: SpeakerRoleCode.Self,
  [AudioSpeakerRole.Other]: SpeakerRoleCode.Other,
};

const codeOf = <K extends string, C>(table: Readonly<Record<K, C>>, value: unknown, fallback: C): C =>
  typeof value === 'string' && Object.hasOwn(table, value) ? table[value as K] : fallback;

const keyOf = <K extends string, C>(table: Readonly<Record<K, C>>, code: C): K =>
  (Object.keys(table) as K[]).find((k) => table[k] === code)!;

export function splitSdkEvent(event: NormalizedEvenHubEvent, seq: number): { control: ControlMessage; mic?: Uint8Array } {
  const audio = event.audioEvent;
  if (!audio || !(audio['audioPcm'] instanceof Uint8Array)) return { control: { t: 'sdk.event', event } };
  const { audioPcm, ...audioRest } = audio;
  const direction = audio['direction'];
  const mic = encodeBinary({
    kind: StreamKind.Mic,
    seq,
    codec: MicCodec.Pcm16,
    source: codeOf(SOURCE_CODES, audio['source'], AudioSourceCode.Glasses),
    speakerRole: codeOf(ROLE_CODES, audio['speakerRole'], SpeakerRoleCode.Unknown),
    direction: typeof direction === 'number' ? direction : null,
    payload: audioPcm as Uint8Array,
  });
  return { control: { t: 'sdk.event', event: { ...event, audioEvent: audioRest } }, mic };
}

export interface JoinedAudio {
  audioPcm: Uint8Array;
  source: string;
  direction: number | null;
  speakerRole: string;
  [key: string]: unknown;
}

export function joinMicFrame(frame: MicFrame, audioEvent: Record<string, unknown> = {}): JoinedAudio {
  return {
    source: keyOf(SOURCE_CODES, frame.source),
    direction: frame.direction,
    speakerRole: keyOf(ROLE_CODES, frame.speakerRole),
    ...audioEvent,
    audioPcm: frame.payload,
  };
}
