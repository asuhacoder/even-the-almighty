import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffSpec, extractSdkModel, renderGenerated } from '../lib.ts';
import { locateSdk, syncSdkSpec } from '../main.ts';

test('generated.ts is in sync with the installed SDK typings', async () => {
  const { changed, report } = await syncSdkSpec({ check: true });
  assert.equal(changed, false, report);
});

test('extraction maps all 16 EvenAppMethod values and the 4 listeners', () => {
  const { dts, version } = locateSdk();
  const model = extractSdkModel(dts, version);
  assert.equal(version, '0.0.16');
  assert.equal(model.methods.length, 16);
  assert.equal(model.listeners.length, 4);
  assert.equal(model.constants['MAX_TEXT_BRIGHTNESS'], 4);
});

test('a future SDK method and field are picked up and reported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-sync-'));
  const dts = join(dir, 'index.d.ts');
  writeFileSync(
    dts,
    `declare enum EvenAppMethod { GetUserInfo = "getUserInfo", SetBrightness = "setBrightness" }
declare enum BridgeEvent { EvenHubEvent = "evenHubEvent" }
declare class DeviceStatus { sn: string; isInCase?: boolean; temperature?: number; }
declare class EvenAppBridge {
  callEvenApp(method: string, params?: any): Promise<any>;
  getUserInfo(): Promise<any>;
  setBrightness(level: number): Promise<boolean>;
  onEvenHubEvent(callback: (event: any) => void): () => void;
}
export { EvenAppBridge };`,
  );
  const model = extractSdkModel(dts, '9.9.9');
  const d = diffSpec({ methods: [{ name: 'getUserInfo' }], fields: { DeviceStatus: [{ name: 'sn' }, { name: 'isInCase' }] } }, model);
  assert.deepEqual(d.addedMethods, ['setBrightness']);
  assert.deepEqual(d.addedFields, ['DeviceStatus.temperature']);
  assert.match(renderGenerated(model), /appMethod: "setBrightness"/);
});

test('an EvenAppMethod without a bridge method fails loudly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-sync-'));
  const dts = join(dir, 'index.d.ts');
  writeFileSync(
    dts,
    `declare enum EvenAppMethod { GetUserInfo = "getUserInfo", Orphan = "orphan" }
declare class EvenAppBridge { callEvenApp(method: string): Promise<any>; getUserInfo(): Promise<any>; }`,
  );
  assert.throws(() => extractSdkModel(dts, '0.0.0'), /without a bridge method: Orphan/);
});
