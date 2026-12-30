import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLANK_PAGE, composeSystemMenu, pageHash, SYSTEM_MENU_IDS } from '@almighty/stdlib';
import { type PageJson } from '../src/bridge-queue.ts';
import { extractBootstrapLink } from '../src/main.ts';
import { mountShellView } from '../src/system-shell.ts';
import { containerNames, doubleTap, lifecycle, menuClick, longPress, startWorld, tap } from './harness.ts';

const page = (name: string, content = name): PageJson => ({
  containerTotalNum: 1,
  textObject: [{ xPosition: 0, yPosition: 0, width: 576, height: 288, containerID: 1, containerName: name, content, isEventCapture: 1 }],
  menuObject: composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: false }),
});

test('boot creates the blank startup page with the system menu, subscribes all listeners, connects and says hello with pageHash', async () => {
  const w = await startWorld();
  const first = w.fake.calls.find((c) => c.method === 'createStartUpPageContainer');
  assert.ok(first, 'startup page created');
  assert.equal(w.fake.calls.filter((c) => c.method === 'createStartUpPageContainer').length, 1);
  const expected = { containerTotalNum: 1, ...BLANK_PAGE, menuObject: composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: false }) };
  assert.deepEqual(first.args[0], expected);
  assert.deepEqual(
    (first.args[0] as PageJson)['menuObject'],
    { menuItems: [{ itemName: 'Talk to AI', itemID: 0x7a000001 }, { itemName: 'Undo', itemID: 0x7a000002 }, { itemName: 'Exit App', itemID: 0x7a000003 }] },
  );
  assert.deepEqual(w.fake.listenerCounts(), { launch: 1, status: 1, event: 1, location: 1 });
  const hello = w.host.of('hello')[0];
  assert.ok(hello);
  assert.equal(hello.token, 'secret-token');
  const { containerTotalNum: _n, ...bootPage } = expected;
  assert.equal(hello.pageHash, pageHash(bootPage as never));
  assert.equal(w.edge.link.state, 'online');
  assert.equal(w.edge.shell.view().online, true);
});

test('the shadow pageHash tracks text, list, image and menu containers and partial text upgrades', async () => {
  const sample: PageJson = {
    containerTotalNum: 3,
    textObject: [{ containerID: 1, containerName: 'title', content: 'h\u00e9llo w\u00f6rld', xPosition: 0, yPosition: 0, width: 300, height: 40, isEventCapture: 0, textColor: undefined }],
    listObject: [{ containerID: 2, containerName: 'menu', itemContainer: { itemCount: 2, itemName: ['a', 'b'] }, isEventCapture: 1 }],
    imageObject: [{ containerID: 3, containerName: 'img', xPosition: 300, yPosition: 0, width: 100, height: 100 }],
    menuObject: composeSystemMenu({ menuItems: [{ itemName: 'Mine', itemID: 7 }] }, { systemMenu: 'auto', safeMode: false }),
  };
  const w = await startWorld();
  const result = await w.host.rpc([
    { method: 'rebuildPageContainer', args: [sample] },
    { method: 'updateImageRawData', args: [{ containerID: 3, containerName: 'img', imageData: [1, 2, 3] }] },
    { method: 'textContainerUpgrade', args: [{ containerID: 1, containerName: 'title', contentOffset: 6, contentLength: 5, content: 'there' }] },
  ]);
  assert.equal(result.ok, true);
  const patched = structuredClone(sample);
  (patched['textObject'] as PageJson[])[0]!['content'] = 'h\u00e9llo there';
  assert.equal(w.edge.queue.pageHash(), pageHash(patched as never));
});

test('rpc.call batches run in order on the bridge and reply with every value', async () => {
  const w = await startWorld();
  const before = w.fake.calls.length;
  const result = await w.host.rpc([
    { method: 'rebuildPageContainer', args: [page('root')] },
    { method: 'textContainerUpgrade', args: [{ containerID: 1, containerName: 'root', content: 'two' }] },
    { method: 'getLocalStorage', args: ['missing'] },
  ]);
  assert.deepEqual(result, { t: 'rpc.result', id: 1, ok: true, value: [true, true, ''] });
  assert.deepEqual(w.fake.calls.slice(before).map((c) => c.method), ['rebuildPageContainer', 'textContainerUpgrade', 'getLocalStorage']);
  w.fake.fail = (m) => m === 'textContainerUpgrade';
  const failed = await w.host.rpc([
    { method: 'textContainerUpgrade', args: [{ containerID: 1, content: 'x' }] },
    { method: 'rebuildPageContainer', args: [page('never')] },
  ]);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /textContainerUpgrade failed/);
  assert.ok(!w.fake.calls.some((c) => containerNames(c.args[0] as PageJson).includes('never')), 'a failed call stops the batch');
});

test('a createStartUpPageContainer from the Host after boot is sent as a rebuild', async () => {
  const w = await startWorld();
  const result = await w.host.rpc([{ method: 'createStartUpPageContainer', args: [page('root')] }]);
  assert.deepEqual(result.value, [0]);
  assert.equal(w.fake.calls.filter((c) => c.method === 'createStartUpPageContainer').length, 1);
  assert.deepEqual(containerNames(w.fake.screen), ['root']);
});

test('an open overlay keeps Userland batches in the shadow and restores the page and its images on close', async () => {
  const w = await startWorld();
  await w.host.rpc([{ method: 'rebuildPageContainer', args: [page('root')] }]);
  w.clock.advance(500);
  await w.gesture(longPress());
  await w.gesture(menuClick(SYSTEM_MENU_IDS.talk));
  assert.deepEqual(containerNames(w.fake.screen), ['\u2200c1']);
  const withImage: PageJson = { ...page('next'), containerTotalNum: 2, imageObject: [{ containerID: 2, containerName: 'pic', width: 10, height: 10 }] };
  const before = w.fake.calls.length;
  const result = await w.host.rpc([
    { method: 'rebuildPageContainer', args: [withImage] },
    { method: 'updateImageRawData', args: [{ containerID: 2, containerName: 'pic', imageData: [9, 9] }] },
  ]);
  assert.deepEqual(result.value, [true, 'success']);
  assert.equal(w.fake.calls.length, before, 'nothing reached the glasses while the overlay is up');
  assert.deepEqual(containerNames(w.fake.screen), ['\u2200c1']);
  w.clock.advance(500);
  await w.gesture(doubleTap());
  assert.deepEqual(containerNames(w.fake.screen), ['next', 'pic']);
  const resent = w.fake.calls.filter((c) => c.method === 'updateImageRawData').at(-1);
  assert.deepEqual(resent?.args[0], { containerID: 2, containerName: 'pic', imageData: [9, 9] });
});

test('input guard drops taps and swipes within 400 ms of a rebuild, never a double-tap', async () => {
  const w = await startWorld();
  await w.host.rpc([{ method: 'rebuildPageContainer', args: [page('root')] }]);
  const forwarded = (): number => w.host.of('sdk.event').length;
  const base = forwarded();
  w.clock.advance(100);
  await w.gesture(tap());
  await w.gesture({ sysEvent: { eventType: 1, eventSource: 1 } });
  assert.equal(forwarded(), base, 'tap and swipe dropped');
  await w.gesture(doubleTap());
  assert.equal(forwarded(), base + 1, 'double-tap kept');
  w.clock.advance(300);
  await w.gesture(tap());
  assert.equal(forwarded(), base + 2, 'tap accepted after 400 ms');
  await w.host.rpc([{ method: 'textContainerUpgrade', args: [{ containerID: 1, content: 'x' }] }]);
  await w.gesture(tap());
  assert.equal(forwarded(), base + 3, 'textContainerUpgrade does not guard');
});

test('denied closes the link and stops reconnecting until probed', async () => {
  const w = await startWorld({ host: { token: 'other' } });
  assert.equal(w.edge.link.state, 'denied');
  assert.equal(w.host.of('hello').length, 1);
  assert.equal(w.edge.armedTimers(), 0);
});

test('a plain long-press followed by long_press_release clears menuOpen so subsequent taps reach Userland', async () => {
  const w = await startWorld();
  await w.host.rpc([{ method: 'rebuildPageContainer', args: [page('root')] }]);
  w.clock.advance(500);
  await w.gesture(longPress());
  assert.equal(w.edge.shell.view().menuOpen, true);
  await w.gesture({ sysEvent: { eventType: 10, eventSource: 2 } });
  assert.equal(w.edge.shell.view().menuOpen, false);
  const before = w.host.of('sdk.event').length;
  await w.gesture(tap());
  assert.equal(w.host.of('sdk.event').length, before + 1, 'tap reaches Host after long_press_release');
});

test('system_exit invalidates the startup container session so re-entry runs createStartUpPageContainer again', async () => {
  const w = await startWorld();
  await w.host.rpc([{ method: 'rebuildPageContainer', args: [page('root')] }]);
  const createsBefore = w.fake.calls.filter((c) => c.method === 'createStartUpPageContainer').length;
  assert.equal(createsBefore, 1);
  await w.gesture(lifecycle(7));
  await w.gesture(lifecycle(4));
  await w.settle();
  const createsAfter = w.fake.calls.filter((c) => c.method === 'createStartUpPageContainer').length;
  assert.equal(createsAfter, 2, 're-entry after system_exit recreates startup page container');
});

test('extractBootstrapLink absorbs ?host and #token and strips credentials from the clean URL', () => {
  const res = extractBootstrapLink('http://192.0.2.10:8765/app/?host=http://192.0.2.10:8765#token=my-secret');
  assert.deepEqual(res, {
    settings: { mode: 'direct', url: 'http://192.0.2.10:8765', token: 'my-secret' },
    cleanUrl: 'http://192.0.2.10:8765/app/',
  });
});

class FakeNode {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly children: (FakeNode | string)[] = [];
  readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  value = '';
  checked = false;
  textContent = '';
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  constructor(tag: string) {
    this.tag = tag;
  }
  get hidden(): boolean {
    return this.attrs.has('hidden');
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
    if (k === 'value' && !this.value) this.value = v;
  }
  addEventListener(k: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(k) ?? [];
    list.push(fn);
    this.listeners.set(k, list);
  }
  dispatch(k: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(k) ?? []) fn(ev);
  }
  append(...nodes: (FakeNode | string)[]): void {
    this.children.push(...nodes);
    if (this.tag === 'select' && !this.value) {
      const first = this.children.find((c): c is FakeNode => typeof c !== 'string' && c.tag === 'option');
      if (first) this.value = first.attrs.get('value') ?? '';
    }
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    this.children.length = 0;
    this.children.push(...nodes);
  }
  remove(): void {}
  findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) if (typeof c !== 'string') out.push(...c.findAll(pred));
    return out;
  }
}

function fakeDoc(): { doc: Document; body: FakeNode } {
  const body = new FakeNode('body');
  const doc = {
    body,
    createElement: (tag: string) => new FakeNode(tag),
  } as unknown as Document;
  return { doc, body };
}

test('mountShellView opens the drawer when unconfigured, hides it when configured, and shows only the active link mode input', async () => {
  const w = await startWorld();
  const unconfigured = fakeDoc();
  const unmountA = mountShellView(unconfigured.doc, {
    shell: w.edge.shell,
    diagnostics: { enabled: false, toJSON: () => '{}' },
    initialLink: null,
    saveLink: async () => undefined,
  });
  const drawerA = unconfigured.body.findAll((n) => n.attrs.get('class') === 'a-drawer')[0]!;
  const urlA = drawerA.findAll((n) => n.attrs.get('placeholder') === 'host:port')[0]!;
  const pairingA = drawerA.findAll((n) => n.attrs.get('placeholder') === 'pairing code')[0]!;
  const selectA = drawerA.findAll((n) => n.tag === 'select')[0]!;
  assert.equal(drawerA.hidden, false, 'drawer opens on first boot');
  assert.equal(urlA.hidden, false);
  assert.equal(pairingA.hidden, true);
  selectA.value = 'relay';
  selectA.dispatch('change');
  assert.equal(urlA.hidden, true);
  assert.equal(pairingA.hidden, false);
  unmountA();

  const configured = fakeDoc();
  const unmountB = mountShellView(configured.doc, {
    shell: w.edge.shell,
    diagnostics: { enabled: false, toJSON: () => '{}' },
    initialLink: { mode: 'direct', url: 'ws://192.0.2.10:8765/edge', token: 't' },
    saveLink: async () => undefined,
  });
  const drawerB = configured.body.findAll((n) => n.attrs.get('class') === 'a-drawer')[0]!;
  assert.equal(drawerB.hidden, true, 'drawer stays closed when link settings exist');
  unmountB();
});
