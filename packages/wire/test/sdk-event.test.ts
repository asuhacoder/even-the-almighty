import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedEvenHubEvent } from '@almighty/sdk-spec';
import { AudioSourceCode, SpeakerRoleCode, StreamKind, decodeBinary, decodeControl, encodeControl, joinMicFrame, splitSdkEvent, type MicFrame } from '../src/index.ts';

test('audio events split into control plus mic frame and join back losslessly', () => {
  const event: NormalizedEvenHubEvent = {
    audioEvent: { audioPcm: new Uint8Array([1, 2, 3, 4]), source: 'phone', direction: -45, speakerRole: 'other', gain: 0.5, future: { nested: true } },
    jsonData: { extra: 'kept' },
    unknownTop: 42,
  };
  const { control, mic } = splitSdkEvent(event, 12);
  assert.ok(mic);
  const wire = decodeControl(encodeControl(control));
  assert.ok(wire.ok && wire.msg.t === 'sdk.event');
  const sent = wire.msg.event;
  assert.equal('audioPcm' in (sent.audioEvent ?? {}), false);
  assert.deepEqual(sent.audioEvent, { source: 'phone', direction: -45, speakerRole: 'other', gain: 0.5, future: { nested: true } });

  const decoded = decodeBinary(mic);
  assert.ok(decoded.ok && decoded.frame.kind === StreamKind.Mic);
  const frame = decoded.frame;
  assert.equal(frame.seq, 12);
  assert.equal(frame.source, AudioSourceCode.Phone);
  assert.equal(frame.speakerRole, SpeakerRoleCode.Other);

  assert.deepEqual({ ...sent, audioEvent: joinMicFrame(frame, sent.audioEvent) }, event);
});

test('null direction and default codes survive the mic frame alone', () => {
  const { mic } = splitSdkEvent({ audioEvent: { audioPcm: new Uint8Array([7]), source: 'glasses', direction: null, speakerRole: 'self' } }, 1);
  const decoded = decodeBinary(mic!);
  assert.ok(decoded.ok);
  assert.deepEqual(joinMicFrame(decoded.frame as MicFrame), { audioPcm: new Uint8Array([7]), source: 'glasses', direction: null, speakerRole: 'self' });
});

test('events without audio pass through unchanged', () => {
  const event: NormalizedEvenHubEvent = { sysEvent: { eventType: 3, eventSource: 1, whatever: 'x' } };
  const { control, mic } = splitSdkEvent(event, 1);
  assert.equal(mic, undefined);
  assert.deepEqual(control, { t: 'sdk.event', event });
});
