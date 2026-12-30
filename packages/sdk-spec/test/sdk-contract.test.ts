import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EvenAppMethod,
  HARDWARE_LIMITS,
  SDK_LISTENERS,
  SDK_METHODS,
  SDK_MODEL_FIELDS,
  invokeSdk,
  normalizeEvenHubEvent,
  planSdkCall,
  renderSdkReference,
  toPlain,
  type BridgeLike,
} from '../src/index.ts';

const CONSTITUTION_METHODS = [
  'getUserInfo',
  'getGlassesInfo',
  'setLocalStorage',
  'getLocalStorage',
  'getAppLocation',
  'startAppLocationUpdates',
  'stopAppLocationUpdates',
  'pickImageFromAlbum',
  'captureImageFromCamera',
  'createStartUpPageContainer',
  'rebuildPageContainer',
  'updateImageRawData',
  'textContainerUpgrade',
  'audioControl',
  'imuControl',
  'shutDownPageContainer',
];

const CONSTITUTION_FIELDS: Record<string, string[]> = {
  DeviceStatus: ['sn', 'connectType', 'isWearing', 'batteryLevel', 'isCharging', 'isInCase'],
  DeviceInfo: ['model', 'sn', 'status'],
  AudioEvent: ['audioPcm', 'source', 'direction', 'speakerRole'],
  AppLocation: ['latitude', 'longitude', 'accuracy', 'altitude', 'speed', 'heading', 'timestamp'],
  AppLocationOptions: ['accuracy', 'timeoutMs', 'distanceFilter', 'intervalMs'],
  EvenHubEvent: ['listEvent', 'textEvent', 'sysEvent', 'audioEvent', 'menuItemClickEvent', 'jsonData'],
  Sys_ItemEvent: ['eventType', 'eventSource', 'imuData', 'systemExitReasonCode'],
  List_ItemEvent: ['containerID', 'containerName', 'currentSelectItemName', 'currentSelectItemIndex', 'eventType'],
  TextContainerUpgrade: ['containerID', 'containerName', 'contentOffset', 'contentLength', 'content', 'textColor'],
  TextContainerProperty: ['content', 'textColor', 'zOrderIndex', 'isEventCapture'],
  CreateStartUpPageContainer: ['containerTotalNum', 'listObject', 'textObject', 'imageObject', 'menuObject'],
  RebuildPageContainer: ['containerTotalNum', 'listObject', 'textObject', 'imageObject', 'menuObject'],
  MenuItemClickEvent: ['itemID'],
};

class RecordingBridge implements BridgeLike {
  calls: { method: string; args: unknown[] }[] = [];
  raw: { method: string; params: unknown }[] = [];
  constructor() {
    for (const m of SDK_METHODS) {
      (this as unknown as Record<string, unknown>)[m.name] = async (...args: unknown[]) => {
        this.calls.push({ method: m.name, args });
        return { ok: m.name };
      };
    }
  }
  async callEvenApp(method: string, params?: unknown) {
    this.raw.push({ method, params });
    return { raw: method };
  }
}

test('every EvenAppMethod in the constitution is a generated bridge method', () => {
  const appMethods = new Set<string>(SDK_METHODS.map((m) => m.appMethod));
  for (const m of CONSTITUTION_METHODS) assert.ok(appMethods.has(m), `missing ${m}`);
  assert.equal(SDK_METHODS.length, Object.keys(EvenAppMethod).length);
  assert.equal(SDK_METHODS.find((m) => m.name === 'getDeviceInfo')?.appMethod, 'getGlassesInfo');
});

test('no constitution event or status field is dropped by the generated spec', () => {
  for (const [model, fields] of Object.entries(CONSTITUTION_FIELDS)) {
    const have = new Set((SDK_MODEL_FIELDS[model] ?? []).map((f) => f.name));
    for (const f of fields) assert.ok(have.has(f), `${model}.${f} missing`);
  }
  assert.deepEqual(SDK_LISTENERS.map((l) => l.name).sort(), ['onAppLocationChanged', 'onDeviceStatusChanged', 'onEvenHubEvent', 'onLaunchSource']);
});

test('hardware ceilings match the G2 limits exactly', () => {
  assert.equal(HARDWARE_LIMITS.startupTextBytes, 999);
  assert.equal(HARDWARE_LIMITS.upgradeTextBytes, 1999);
  assert.equal(HARDWARE_LIMITS.menuItemsMax, 10);
  assert.equal(HARDWARE_LIMITS.textColorMin, 0);
  assert.equal(HARDWARE_LIMITS.textColorMax, 4);
  assert.equal(HARDWARE_LIMITS.displayWidth, 576);
  assert.equal(HARDWARE_LIMITS.displayHeight, 288);
});

test('all 16 methods dispatch through the typed bridge with arguments intact', async () => {
  const bridge = new RecordingBridge();
  for (const m of SDK_METHODS) {
    const args = m.params.map((p, i) => (p.type === 'boolean' ? true : p.type === 'string' ? `v${i}` : p.type === 'number' ? 1 : {}));
    const result = await invokeSdk(bridge, { method: m.name, args });
    assert.deepEqual(result, { ok: m.name });
    assert.deepEqual(bridge.calls.at(-1), { method: m.name, args });
  }
  assert.equal(bridge.calls.length, 16);
  assert.equal(bridge.raw.length, 0);
});

test('native method names resolve to the same typed call', async () => {
  const bridge = new RecordingBridge();
  await invokeSdk(bridge, { method: 'getGlassesInfo' });
  assert.equal(bridge.calls[0]?.method, 'getDeviceInfo');
});

test('unknown future methods pass through callEvenApp untouched', async () => {
  const bridge = new RecordingBridge();
  const params = { brandNew: [1, 2, 3], nested: { deep: true } };
  const result = await invokeSdk(bridge, { method: 'setGlassesTheme', args: [params] });
  assert.deepEqual(result, { raw: 'setGlassesTheme' });
  assert.deepEqual(bridge.raw, [{ method: 'setGlassesTheme', params }]);
});

test('containers carrying fields beyond the typings bypass SDK normalization', async () => {
  const bridge = new RecordingBridge();
  const container = {
    containerTotalNum: 1,
    textObject: [{ containerID: 1, content: ' ', isEventCapture: 1, glowLevel: 3 }],
    menuObject: { menuItems: [{ itemID: 1, itemName: 'Talk to AI' }] },
  };
  const plan = planSdkCall({ method: 'createStartUpPageContainer', args: [container] });
  assert.equal(plan.route, 'raw');
  assert.match(plan.reason ?? '', /textObject\[0\]\.glowLevel/);
  await invokeSdk(bridge, { method: 'createStartUpPageContainer', args: [container] });
  assert.deepEqual(bridge.raw, [{ method: 'createStartUpPageContainer', params: container }]);
  const known = planSdkCall({ method: 'textContainerUpgrade', args: [{ containerID: 1, content: 'x', contentOffset: 4, contentLength: 2, textColor: 0 }] });
  assert.equal(known.route, 'typed');
});

test('menuObject omission and an empty menu both stay expressible', () => {
  const cleared = planSdkCall({ method: 'rebuildPageContainer', args: [{ containerTotalNum: 1, textObject: [{ containerID: 1, content: ' ' }] }] });
  assert.equal(cleared.route, 'typed');
  assert.equal('menuObject' in (cleared.args[0] as object), false);
  const ten = Array.from({ length: 10 }, (_, i) => ({ itemID: i + 1, itemName: `Item ${i + 1}` }));
  const full = planSdkCall({ method: 'rebuildPageContainer', args: [{ containerTotalNum: 1, menuObject: { menuItems: ten } }] });
  assert.equal(full.route, 'typed');
});

test('protobuf zero omission is normalized while unknown fields survive', () => {
  const e = normalizeEvenHubEvent({
    listEvent: { containerID: 2, containerName: 'list' },
    sysEvent: { imuData: { x: 1, y: 2, z: 3 }, futureFlag: 'kept' },
    textEvent: { eventType: 'DOUBLE_CLICK_EVENT' },
    jsonData: { raw: true },
    unknownTopLevel: 42,
  });
  assert.equal(e.listEvent?.eventType, 0);
  assert.equal(e.listEvent?.currentSelectItemIndex, 0);
  assert.equal(e.sysEvent?.eventType, 0);
  assert.equal(e.sysEvent?.eventSource, 0);
  assert.equal(e.sysEvent?.['futureFlag'], 'kept');
  assert.equal(e.textEvent?.eventType, 3);
  assert.deepEqual(e.jsonData, { raw: true });
  assert.equal(e['unknownTopLevel'], 42);
});

test('class instances flatten losslessly, keeping toJson and own fields', () => {
  class Status {
    sn = 'SN-1';
    extra = 'own';
    toJson() {
      return { sn: this.sn, connectType: 'connected', isInCase: false };
    }
  }
  const pcm = new Uint8Array([1, 2, 3]);
  assert.deepEqual(toPlain({ status: new Status(), audioPcm: pcm }), {
    status: { sn: 'SN-1', extra: 'own', connectType: 'connected', isInCase: false },
    audioPcm: pcm,
  });
});

test('the reference covers every method, listener and limit', () => {
  const md = renderSdkReference();
  for (const m of SDK_METHODS) assert.ok(md.includes(`\`${m.name}(`), m.name);
  for (const l of SDK_LISTENERS) assert.ok(md.includes(l.name), l.name);
  assert.ok(md.includes('callEvenApp'));
  assert.ok(md.includes('| `upgradeTextBytes` | 1999 |'));
});

test('the real SDK bridge exposes every generated method', async () => {
  const sdk = (await import('@evenrealities/even_hub_sdk')) as unknown as { EvenAppBridge: { prototype: Record<string, unknown> } };
  for (const m of SDK_METHODS) assert.equal(typeof sdk.EvenAppBridge.prototype[m.name], 'function', m.name);
  assert.equal(typeof sdk.EvenAppBridge.prototype['callEvenApp'], 'function');
  for (const l of SDK_LISTENERS) assert.equal(typeof sdk.EvenAppBridge.prototype[l.name], 'function', l.name);
});
