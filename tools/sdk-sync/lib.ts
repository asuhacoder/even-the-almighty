import ts from 'typescript';

export interface FieldSpec {
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;
}

export interface ParamSpec extends FieldSpec {}

export interface MethodSpec {
  readonly name: string;
  readonly appMethod: string;
  readonly params: readonly ParamSpec[];
  readonly returns: string;
}

export interface ListenerSpec {
  readonly name: string;
  readonly bridgeEvent: string;
  readonly payload: string;
}

export interface SdkModel {
  readonly version: string;
  readonly enums: Record<string, Record<string, string | number>>;
  readonly unions: Record<string, readonly string[]>;
  readonly aliases: Record<string, string>;
  readonly models: Record<string, readonly FieldSpec[]>;
  readonly methods: readonly MethodSpec[];
  readonly listeners: readonly ListenerSpec[];
  readonly constants: Record<string, number | string>;
}

const METHOD_ALIASES: Record<string, string> = { getDeviceInfo: 'GetGlassesInfo' };
const LISTENER_EVENTS: Record<string, string> = {
  onLaunchSource: 'LaunchSource',
  onDeviceStatusChanged: 'DeviceStatusChanged',
  onEvenHubEvent: 'EvenHubEvent',
  onAppLocationChanged: 'AppLocationChanged',
};

export function extractSdkModel(dtsPath: string, version: string): SdkModel {
  const program = ts.createProgram([dtsPath], { noEmit: true, skipLibCheck: true });
  const source = program.getSourceFile(dtsPath);
  if (!source) throw new Error(`cannot read ${dtsPath}`);

  const enums: Record<string, Record<string, string | number>> = {};
  const unions: Record<string, string[]> = {};
  const aliases: Record<string, string> = {};
  const models: Record<string, FieldSpec[]> = {};
  const constants: Record<string, number | string> = {};
  const rawMethods: { name: string; params: ParamSpec[]; returns: string }[] = [];
  const rawListeners: { name: string; payload: string }[] = [];

  const text = (node: ts.Node) => node.getText(source).replace(/\s+/g, ' ').trim();

  for (const stmt of source.statements) {
    if (ts.isEnumDeclaration(stmt)) {
      const members: Record<string, string | number> = {};
      for (const m of stmt.members) {
        const key = m.name.getText(source);
        const init = m.initializer;
        if (!init) throw new Error(`enum ${stmt.name.text}.${key} has no initializer`);
        if (ts.isStringLiteral(init)) members[key] = init.text;
        else if (ts.isNumericLiteral(init)) members[key] = Number(init.text);
        else throw new Error(`enum ${stmt.name.text}.${key} has unsupported initializer`);
      }
      enums[stmt.name.text] = members;
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const t = stmt.type;
      if (ts.isUnionTypeNode(t) && t.types.every((u) => ts.isLiteralTypeNode(u) && ts.isStringLiteral(u.literal))) {
        unions[stmt.name.text] = t.types.map((u) => ((u as ts.LiteralTypeNode).literal as ts.StringLiteral).text);
      } else if (ts.isTypeLiteralNode(t)) {
        models[stmt.name.text] = t.members.filter(ts.isPropertySignature).map((p) => ({
          name: p.name.getText(source),
          type: p.type ? text(p.type) : 'unknown',
          optional: Boolean(p.questionToken),
        }));
      } else {
        aliases[stmt.name.text] = text(t);
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      models[stmt.name.text] = stmt.members.filter(ts.isPropertySignature).map((p) => ({
        name: p.name.getText(source),
        type: p.type ? text(p.type) : 'unknown',
        optional: Boolean(p.questionToken),
      }));
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const className = stmt.name.text;
      if (className === 'EvenAppBridge') {
        for (const m of stmt.members) {
          if (!ts.isMethodDeclaration(m) || !m.name || !ts.isIdentifier(m.name)) continue;
          const isPrivate = m.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.StaticKeyword);
          if (isPrivate) continue;
          const params = m.parameters.map((p) => ({
            name: p.name.getText(source),
            type: p.type ? text(p.type) : 'unknown',
            optional: Boolean(p.questionToken),
          }));
          const name = m.name.text;
          if (/^on[A-Z]/.test(name)) {
            const cb = m.parameters[0]?.type;
            const payload = cb && ts.isFunctionTypeNode(cb) ? text(cb.parameters[0]?.type ?? cb) : 'unknown';
            rawListeners.push({ name, payload });
          } else {
            rawMethods.push({ name, params, returns: m.type ? text(m.type) : 'unknown' });
          }
        }
        continue;
      }
      const fields: FieldSpec[] = [];
      for (const m of stmt.members) {
        if (!ts.isPropertyDeclaration(m) || !m.name || !ts.isIdentifier(m.name)) continue;
        if (m.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.StaticKeyword)) continue;
        if (m.name.text.startsWith('_')) continue;
        fields.push({ name: m.name.text, type: m.type ? text(m.type) : 'unknown', optional: Boolean(m.questionToken) });
      }
      models[className] = fields;
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const name = d.name.getText(source);
        if (d.initializer && ts.isNumericLiteral(d.initializer)) constants[name] = Number(d.initializer.text);
        else if (d.initializer && ts.isStringLiteral(d.initializer)) constants[name] = d.initializer.text;
        else if (d.type && ts.isLiteralTypeNode(d.type) && ts.isNumericLiteral(d.type.literal)) constants[name] = Number(d.type.literal.text);
      }
    }
  }

  const appMethods = enums['EvenAppMethod'];
  if (!appMethods) throw new Error('EvenAppMethod enum missing from SDK typings');
  const bridgeEvents = enums['BridgeEvent'] ?? {};
  const claimed = new Set<string>();
  const methods: MethodSpec[] = [];
  for (const m of rawMethods) {
    if (m.name === 'callEvenApp') continue;
    const key = METHOD_ALIASES[m.name] ?? m.name[0]!.toUpperCase() + m.name.slice(1);
    const appMethod = appMethods[key];
    if (typeof appMethod !== 'string') throw new Error(`bridge method ${m.name} has no EvenAppMethod entry (looked for ${key})`);
    claimed.add(key);
    methods.push({ ...m, appMethod });
  }
  const unclaimed = Object.keys(appMethods).filter((k) => !claimed.has(k));
  if (unclaimed.length > 0) throw new Error(`EvenAppMethod entries without a bridge method: ${unclaimed.join(', ')}`);
  if (!rawMethods.some((m) => m.name === 'callEvenApp')) throw new Error('callEvenApp passthrough missing from SDK typings');

  const listeners: ListenerSpec[] = rawListeners.map((l) => {
    const key = LISTENER_EVENTS[l.name];
    const bridgeEvent = key ? bridgeEvents[key] : undefined;
    if (typeof bridgeEvent !== 'string') throw new Error(`listener ${l.name} has no BridgeEvent mapping`);
    return { name: l.name, bridgeEvent, payload: l.payload };
  });

  return { version, enums, unions, aliases, models, methods, listeners, constants };
}

export const HARDWARE_LIMITS: Readonly<Record<string, number>> = {
  displayWidth: 576,
  displayHeight: 288,
  startupTextBytes: 999,
  upgradeTextBytes: 1999,
  containersMax: 12,
  textContainersMax: 8,
  imageContainersMax: 4,
  listItemsMax: 20,
  listItemBytes: 63,
  containerNameChars: 16,
  menuItemsMax: 10,
  menuItemNameBytes: 32,
  textColorMin: 0,
  textColorMax: 4,
  imageMinWidth: 20,
  imageMinHeight: 20,
  imageMaxWidth: 288,
  imageMaxHeight: 144,
  lineHeight: 27,
  grayLevels: 16,
};

const CLASS_TO_JSON = (name: string, models: Record<string, unknown>) => (name in models ? `${name}Json` : name);

function mapType(type: string, model: SdkModel): string {
  return type
    .replace(/Record<string, any>/g, 'Record<string, unknown>')
    .replace(/\bany\b/g, 'unknown')
    .replace(/\b[A-Z][A-Za-z0-9_]*\b/g, (id) => {
      if (id === 'Record' || id === 'Promise' || id === 'Uint8Array' || id === 'ArrayBuffer' || id === 'Array') return id;
      if (id in model.enums || id in model.unions || id in model.aliases) return id;
      return CLASS_TO_JSON(id, model.models);
    });
}

const q = (v: string | number) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

export function renderGenerated(model: SdkModel): string {
  const out: string[] = [];
  out.push('// Generated by tools/sdk-sync from @evenrealities/even_hub_sdk/dist/index.d.ts. Do not edit.');
  out.push('// Derived from @evenrealities/even_hub_sdk (MIT, Copyright (c) 2025 Yangshun Tay). See THIRD_PARTY_NOTICES.md.');
  out.push('');
  out.push(`export const SDK_VERSION = ${q(model.version)};`);
  out.push('');
  for (const [name, members] of Object.entries(model.enums)) {
    out.push(`export const ${name} = {`);
    for (const [k, v] of Object.entries(members)) out.push(`  ${k}: ${q(v)},`);
    out.push('} as const;');
    out.push(`export type ${name} = (typeof ${name})[keyof typeof ${name}];`);
    out.push('');
  }
  for (const [name, values] of Object.entries(model.unions)) {
    const constName = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase() + 'S';
    out.push(`export const ${constName} = [${values.map(q).join(', ')}] as const;`);
    out.push(`export type ${name} = (typeof ${constName})[number];`);
    out.push('');
  }
  for (const [name, type] of Object.entries(model.aliases)) {
    out.push(`export type ${name} = ${mapType(type, model)};`);
    out.push('');
  }
  for (const [name, fields] of Object.entries(model.models)) {
    if (name === 'EvenAppBridge') continue;
    out.push(`export interface ${name}Json {`);
    for (const f of fields) out.push(`  ${f.name}${f.optional ? '?' : ''}: ${mapType(f.type, model)};`);
    out.push('  [key: string]: unknown;');
    out.push('}');
    out.push('');
  }
  out.push('export interface FieldSpec {');
  out.push('  readonly name: string;');
  out.push('  readonly type: string;');
  out.push('  readonly optional: boolean;');
  out.push('}');
  out.push('');
  out.push('export const SDK_MODEL_FIELDS: Readonly<Record<string, readonly FieldSpec[]>> = {');
  for (const [name, fields] of Object.entries(model.models)) {
    out.push(`  ${name}: [`);
    for (const f of fields) out.push(`    { name: ${q(f.name)}, type: ${q(f.type)}, optional: ${f.optional} },`);
    out.push('  ],');
  }
  out.push('};');
  out.push('');
  out.push('export interface MethodSpec {');
  out.push('  readonly name: string;');
  out.push('  readonly appMethod: string;');
  out.push('  readonly params: readonly FieldSpec[];');
  out.push('  readonly returns: string;');
  out.push('}');
  out.push('');
  out.push('export const SDK_METHODS = [');
  for (const m of model.methods) {
    const params = m.params.map((p) => `{ name: ${q(p.name)}, type: ${q(p.type)}, optional: ${p.optional} }`).join(', ');
    out.push(`  { name: ${q(m.name)}, appMethod: ${q(m.appMethod)}, params: [${params}], returns: ${q(m.returns)} },`);
  }
  out.push('] as const satisfies readonly MethodSpec[];');
  out.push('export type SdkMethodName = (typeof SDK_METHODS)[number]["name"];');
  out.push('');
  out.push('export const SDK_LISTENERS = [');
  for (const l of model.listeners) out.push(`  { name: ${q(l.name)}, bridgeEvent: ${q(l.bridgeEvent)}, payload: ${q(l.payload)} },`);
  out.push('] as const;');
  out.push('');
  out.push('export const SDK_CONSTANTS = {');
  for (const [k, v] of Object.entries(model.constants)) out.push(`  ${k}: ${q(v)},`);
  out.push('} as const;');
  out.push('');
  out.push('export const HARDWARE_LIMITS = {');
  for (const [k, v] of Object.entries(HARDWARE_LIMITS)) out.push(`  ${k}: ${q(v)},`);
  out.push('} as const;');
  out.push('');
  return out.join('\n');
}

export interface SpecDiff {
  readonly addedMethods: string[];
  readonly removedMethods: string[];
  readonly addedFields: string[];
  readonly removedFields: string[];
}

export function diffSpec(
  previous: { methods: readonly { name: string }[]; fields: Readonly<Record<string, readonly { name: string }[]>> },
  next: SdkModel,
): SpecDiff {
  const prevMethods = new Set(previous.methods.map((m) => m.name));
  const nextMethods = new Set(next.methods.map((m) => m.name));
  const flat = (fields: Readonly<Record<string, readonly { name: string }[]>>) =>
    new Set(Object.entries(fields).flatMap(([model, fs]) => fs.map((f) => `${model}.${f.name}`)));
  const prevFields = flat(previous.fields);
  const nextFields = flat(next.models);
  return {
    addedMethods: [...nextMethods].filter((m) => !prevMethods.has(m)),
    removedMethods: [...prevMethods].filter((m) => !nextMethods.has(m)),
    addedFields: [...nextFields].filter((f) => !prevFields.has(f)),
    removedFields: [...prevFields].filter((f) => !nextFields.has(f)),
  };
}
