import {
  HARDWARE_LIMITS,
  SDK_CONSTANTS,
  SDK_LISTENERS,
  SDK_METHODS,
  SDK_MODEL_FIELDS,
  SDK_VERSION,
  OsEventTypeList,
  EventSourceType,
} from './generated.ts';

const REFERENCE_MODELS = [
  'DeviceStatus',
  'DeviceInfo',
  'UserInfo',
  'AudioEvent',
  'AppLocation',
  'AppLocationOptions',
  'AppImageAsset',
  'CreateStartUpPageContainer',
  'RebuildPageContainer',
  'TextContainerProperty',
  'ListContainerProperty',
  'ListItemContainerProperty',
  'ImageContainerProperty',
  'ImageRawDataUpdate',
  'TextContainerUpgrade',
  'MenuContainerProperty',
  'MenuItemProperty',
  'EvenHubEvent',
  'List_ItemEvent',
  'Text_ItemEvent',
  'Sys_ItemEvent',
  'IMU_Report_Data',
  'MenuItemClickEvent',
] as const;

export function renderSdkReference(): string {
  const out: string[] = [];
  out.push(`## Even Hub SDK ${SDK_VERSION} reference`);
  out.push('');
  out.push('Generated from the SDK typings by `almighty sdk-sync`. Every method and field below reaches your code unchanged through `os.sdk`.');
  out.push('');
  out.push('Derived from `@evenrealities/even_hub_sdk` (MIT, Copyright (c) 2025 Yangshun Tay).');
  out.push('');
  out.push('### Hardware limits');
  out.push('');
  out.push('| Limit | Value |');
  out.push('|---|---|');
  for (const [k, v] of Object.entries(HARDWARE_LIMITS)) out.push(`| \`${k}\` | ${v} |`);
  out.push('');
  out.push('### Bridge methods');
  out.push('');
  out.push('Call any of these with `os.sdk.call(name, ...args)`. Unknown or future method names go through `callEvenApp` untouched.');
  out.push('');
  for (const m of SDK_METHODS) {
    const params = m.params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ');
    const alias = m.appMethod !== m.name ? ` (native \`${m.appMethod}\`)` : '';
    out.push(`- \`${m.name}(${params}): ${m.returns}\`${alias}`);
  }
  out.push('- `callEvenApp(method: string, params?: unknown): Promise<unknown>`');
  out.push('');
  out.push('### Events');
  out.push('');
  for (const l of SDK_LISTENERS) out.push(`- \`${l.name}\` (\`${l.bridgeEvent}\`) delivers \`${l.payload}\``);
  out.push('');
  out.push(`OsEventTypeList: ${Object.entries(OsEventTypeList).map(([k, v]) => `\`${k}=${v}\``).join(', ')}.`);
  out.push(`EventSourceType: ${Object.entries(EventSourceType).map(([k, v]) => `\`${k}=${v}\``).join(', ')}.`);
  out.push('A missing `eventType` means `CLICK_EVENT (0)` and a missing `currentSelectItemIndex` means `0`; the OS fills both in before your handler runs.');
  out.push('');
  out.push('### Models');
  out.push('');
  for (const name of REFERENCE_MODELS) {
    const fields = SDK_MODEL_FIELDS[name];
    if (!fields) continue;
    out.push(`- **${name}**: ${fields.map((f) => `\`${f.name}${f.optional ? '?' : ''}: ${f.type}\``).join(', ')}`);
  }
  out.push('');
  out.push(`Constants: ${Object.entries(SDK_CONSTANTS).map(([k, v]) => `\`${k}=${JSON.stringify(v)}\``).join(', ')}.`);
  out.push('');
  return out.join('\n');
}
