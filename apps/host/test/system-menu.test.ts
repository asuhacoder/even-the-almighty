import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_MENU_IDS, composePage, composeSystemMenu } from '@almighty/stdlib';

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ itemName: `item ${i}`, itemID: i + 1 }));
const ids = (menu: { menuItems?: { itemID?: number }[] } | undefined) => (menu?.menuItems ?? []).map((m) => m.itemID);

test('auto appends Talk to AI, Undo and Exit App in order', () => {
  const menu = composeSystemMenu(undefined, { systemMenu: 'auto', safeMode: false });
  assert.deepEqual(ids(menu), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
  assert.deepEqual(menu?.menuItems?.map((m) => m.itemName), ['Talk to AI', 'Undo', 'Exit App']);
});

test('auto fills only the free tail slots up to 10', () => {
  assert.deepEqual(ids(composeSystemMenu({ menuItems: items(8) }, { systemMenu: 'auto', safeMode: false })), [1, 2, 3, 4, 5, 6, 7, 8, SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo]);
  assert.deepEqual(ids(composeSystemMenu({ menuItems: items(10) }, { systemMenu: 'auto', safeMode: false })), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('manual leaves the menu alone unless Safe Mode forces the rescue items', () => {
  const user = { menuItems: items(10) };
  assert.equal(composeSystemMenu(user, { systemMenu: 'manual', safeMode: false }), user);
  assert.equal(composeSystemMenu(undefined, { systemMenu: 'manual', safeMode: false }), undefined);
  const forced = ids(composeSystemMenu(user, { systemMenu: 'manual', safeMode: true }));
  assert.equal(forced.length, 10);
  assert.deepEqual(forced.slice(-3), [SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
});

test('reserved IDs from Userland are replaced, not duplicated', () => {
  const menu = composeSystemMenu({ menuItems: [{ itemName: 'fake', itemID: SYSTEM_MENU_IDS.undo }, ...items(1)] }, { systemMenu: 'auto', safeMode: false });
  assert.deepEqual(ids(menu), [1, SYSTEM_MENU_IDS.talk, SYSTEM_MENU_IDS.undo, SYSTEM_MENU_IDS.exit]);
});

test('composePage keeps the containers and adds the menu', () => {
  const page = composePage({ textObject: [{ containerID: 1, content: 'x', isEventCapture: 1 }] }, { systemMenu: 'auto', safeMode: false });
  assert.equal(page.textObject?.[0]?.content, 'x');
  assert.equal(page.menuObject?.menuItems?.length, 3);
});
