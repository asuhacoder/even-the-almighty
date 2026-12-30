import test from 'node:test';
import assert from 'node:assert/strict';
import { utf8Bytes } from '@almighty/sdk-spec';
import { RenderLimitError, createRenderPlanner, partialUpgrade, upgradeTextCommand } from '../src/display.ts';
import { createGray4, packGray4 } from '../src/gray4.ts';
import type { Gray4Image, PageSpec, Screen } from '../src/types.ts';

const text = (id: number, content: string, extra: Record<string, unknown> = {}) => ({
  xPosition: 0,
  yPosition: id * 30,
  width: 576,
  height: 30,
  containerID: id,
  containerName: `t${id}`,
  isEventCapture: id === 1 ? 1 : 0,
  content,
  ...extra,
});

const image = (id: number) => ({ xPosition: 300, yPosition: 0, width: 40, height: 20, containerID: id, containerName: `img${id}` });

const page = (...contents: string[]): PageSpec => ({ textObject: contents.map((c, i) => text(i + 1, c)) });

const methods = (screen: Screen, planner = createRenderPlanner()) => planner.plan(screen).commands.map((c) => c.method);

test('first plan creates the startup page with containerTotalNum', () => {
  const planner = createRenderPlanner();
  const { commands, warnings } = planner.plan({ page: { ...page('a', 'b'), imageObject: [image(9)] } });
  assert.deepEqual(warnings, []);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.method, 'createStartUpPageContainer');
  const arg = commands[0]!.args[0] as Record<string, unknown>;
  assert.equal(arg['containerTotalNum'], 3);
  assert.deepEqual(arg['textObject'], page('a', 'b').textObject);
});

test('identical screen plans zero commands', () => {
  const planner = createRenderPlanner();
  planner.plan({ page: page('a', 'b') });
  assert.deepEqual(planner.plan({ page: page('a', 'b') }), { commands: [], warnings: [] });
});

test('content-only change upgrades just the changed text containers', () => {
  const planner = createRenderPlanner();
  planner.plan({ page: page('a', 'b', 'c') });
  const next: PageSpec = { textObject: [text(1, 'a'), text(2, 'B', { textColor: 3 }), text(3, 'C')] };
  const { commands } = planner.plan({ page: next });
  assert.deepEqual(commands, [
    { method: 'textContainerUpgrade', args: [{ containerID: 2, containerName: 't2', content: 'B', textColor: 3 }] },
    { method: 'textContainerUpgrade', args: [{ containerID: 3, containerName: 't3', content: 'C' }] },
  ]);
  assert.deepEqual(planner.plan({ page: next }).commands, []);
});

test('geometry, capture, container set, list items or menu changes rebuild', () => {
  const variants: PageSpec[] = [
    { textObject: [text(1, 'a', { width: 500 }), text(2, 'b')] },
    { textObject: [text(1, 'a', { isEventCapture: 0 }), text(2, 'b')] },
    { textObject: [text(1, 'a')] },
    { textObject: [text(1, 'a', { containerName: 'renamed' }), text(2, 'b')] },
    { ...page('a', 'b'), menuObject: { menuItems: [{ itemID: 1, itemName: 'Exit' }] } },
    { ...page('a', 'b'), listObject: [{ containerID: 5, itemContainer: { itemCount: 1, itemName: ['x'] } }] },
  ];
  for (const variant of variants) {
    const planner = createRenderPlanner();
    planner.plan({ page: page('a', 'b') });
    assert.deepEqual(methods({ page: variant }, planner), ['rebuildPageContainer']);
  }
  const lists = createRenderPlanner();
  lists.plan({ page: { listObject: [{ containerID: 5, itemContainer: { itemCount: 1, itemName: ['x'] } }] } });
  assert.deepEqual(methods({ page: { listObject: [{ containerID: 5, itemContainer: { itemCount: 1, itemName: ['y'] } }] } }, lists), [
    'rebuildPageContainer',
  ]);
});

test('text between 999 and 1999 bytes is created with a safe chunk then upgraded losslessly', () => {
  const long = 'あ'.repeat(500);
  assert.equal(utf8Bytes(long), 1500);
  const planner = createRenderPlanner();
  const { commands, warnings } = planner.plan({ page: page(long) });
  assert.deepEqual(warnings, []);
  assert.deepEqual(commands.map((c) => c.method), ['createStartUpPageContainer', 'textContainerUpgrade']);
  const created = (commands[0]!.args[0] as { textObject: { content: string }[] }).textObject[0]!.content;
  assert.ok(utf8Bytes(created) <= 999);
  assert.equal(created, 'あ'.repeat(333));
  assert.deepEqual(commands[1]!.args[0], { containerID: 1, containerName: 't1', content: long });
  assert.deepEqual(planner.plan({ page: page(long) }).commands, []);
});

test('text over 1999 bytes throws RenderLimitError unless truncation is chosen', () => {
  const huge = 'x'.repeat(2500);
  const strict = createRenderPlanner();
  assert.throws(() => strict.plan({ page: page(huge) }), RenderLimitError);
  assert.equal(strict.current, null);

  const lenient = createRenderPlanner({ overflow: 'truncate' });
  const { commands, warnings } = lenient.plan({ page: page(huge) });
  assert.equal(warnings.length, 1);
  assert.deepEqual(commands.map((c) => c.method), ['createStartUpPageContainer', 'textContainerUpgrade']);
  assert.equal((commands[1]!.args[0] as { content: string }).content, 'x'.repeat(1999));
});

const img = (fill: number): Gray4Image => createGray4(40, 20, fill);

test('images are sent after every create or rebuild and only when changed otherwise', () => {
  const planner = createRenderPlanner();
  const base = { ...page('a'), imageObject: [image(7), image(8)] };
  const first = planner.plan({ page: base, images: new Map([[7, img(1)], [8, img(2)]]) });
  assert.deepEqual(first.commands.map((c) => c.method), ['createStartUpPageContainer', 'updateImageRawData', 'updateImageRawData']);
  assert.deepEqual(first.commands[1]!.args[0], { containerID: 7, containerName: 'img7', imageData: Array.from(packGray4(img(1))) });

  const same = planner.plan({ page: base, images: new Map([[7, img(1)], [8, img(2)]]) });
  assert.deepEqual(same.commands, []);

  const changed = planner.plan({ page: base, images: new Map([[7, img(1)], [8, img(5)]]) });
  assert.deepEqual(changed.commands.map((c) => [c.method, (c.args[0] as { containerID: number }).containerID]), [
    ['updateImageRawData', 8],
  ]);

  const moved = { ...page('a'), imageObject: [{ ...image(7), xPosition: 0 }, image(8)] };
  const rebuilt = planner.plan({ page: moved, images: new Map([[7, img(1)], [8, img(5)]]) });
  assert.deepEqual(rebuilt.commands.map((c) => c.method), ['rebuildPageContainer', 'updateImageRawData', 'updateImageRawData']);
});

test('reset forgets the page so the next plan creates again; commit adopts a page without commands', () => {
  const planner = createRenderPlanner();
  planner.plan({ page: page('a') });
  planner.reset();
  assert.deepEqual(methods({ page: page('a') }, planner), ['createStartUpPageContainer']);
  const other = createRenderPlanner();
  other.commit({ page: page('a') });
  assert.deepEqual(methods({ page: page('b') }, other), ['textContainerUpgrade']);
});

test('partialUpgrade diffs on code points', () => {
  assert.equal(partialUpgrade('same', 'same'), null);
  assert.deepEqual(partialUpgrade('12:00 晴れ', '12:01 晴れ'), { contentOffset: 4, contentLength: 1, content: '1' });
  assert.deepEqual(partialUpgrade('a😀b', 'a😀😀b'), { contentOffset: 2, contentLength: 0, content: '😀' });
  assert.deepEqual(partialUpgrade('abc', ''), { contentOffset: 0, contentLength: 3, content: '' });
  assert.deepEqual(upgradeTextCommand({ containerID: 2, containerName: 'clock' }, '12:01', '12:00'), {
    method: 'textContainerUpgrade',
    args: [{ containerID: 2, containerName: 'clock', contentOffset: 4, contentLength: 1, content: '1' }],
  });
  assert.deepEqual(upgradeTextCommand({ containerID: 2, containerName: 'clock', textColor: 4 }, 'hi'), {
    method: 'textContainerUpgrade',
    args: [{ containerID: 2, containerName: 'clock', content: 'hi', textColor: 4 }],
  });
});
