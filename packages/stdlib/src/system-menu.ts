import { HARDWARE_LIMITS, type MenuContainerPropertyJson, type MenuItemPropertyJson } from '@almighty/sdk-spec';
import type { PageSpec } from './types.ts';

export const SYSTEM_MENU_IDS = { talk: 0x7a000001, undo: 0x7a000002, exit: 0x7a000003 } as const;

export type SystemMenuAction = keyof typeof SYSTEM_MENU_IDS;

export const SYSTEM_MENU_ITEMS: readonly MenuItemPropertyJson[] = [
  { itemName: 'Talk to AI', itemID: SYSTEM_MENU_IDS.talk },
  { itemName: 'Undo', itemID: SYSTEM_MENU_IDS.undo },
  { itemName: 'Exit App', itemID: SYSTEM_MENU_IDS.exit },
];

export type SystemMenuMode = 'auto' | 'manual';

export interface MenuOptions {
  readonly systemMenu: SystemMenuMode;
  readonly safeMode: boolean;
}

const ACTION_BY_ID = new Map<number, SystemMenuAction>(
  (Object.entries(SYSTEM_MENU_IDS) as [SystemMenuAction, number][]).map(([action, id]) => [id, action]),
);

export const systemMenuAction = (id: unknown): SystemMenuAction | undefined =>
  typeof id === 'number' ? ACTION_BY_ID.get(id) : undefined;

export const isSystemMenuId = (id: unknown): boolean => systemMenuAction(id) !== undefined;

export function composeSystemMenu(userMenu: MenuContainerPropertyJson | undefined, opts: MenuOptions): MenuContainerPropertyJson | undefined {
  if (opts.systemMenu === 'manual' && !opts.safeMode) return userMenu;
  const max = HARDWARE_LIMITS.menuItemsMax;
  const userItems = (userMenu?.menuItems ?? []).filter((item) => !isSystemMenuId(item.itemID));
  const kept = opts.safeMode ? userItems.slice(0, max - SYSTEM_MENU_ITEMS.length) : userItems.slice(0, max);
  const free = max - kept.length;
  return { ...userMenu, menuItems: [...kept, ...SYSTEM_MENU_ITEMS.slice(0, free).map((item) => ({ ...item }))] };
}

export function composePage(page: PageSpec, opts: MenuOptions): PageSpec {
  const menuObject = composeSystemMenu(page.menuObject, opts);
  const { menuObject: _drop, ...rest } = page;
  return menuObject ? { ...rest, menuObject } : rest;
}
