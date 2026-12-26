import { expect, it } from 'vitest';
import { referenceKind } from '@/domain/schema/entity-uses';
import { catalogKey, gameSelection, gameKey, gameSource, projectGameCatalog, recordIdentity, textureFolder } from './code-game-catalog';
import type { CodeRecord } from './code-script-uses';
import type { CodeEditorSources, CodeFileRoot, JavaGameArgument, SourceOptionGroup } from '@/shared/types';

function root(id: string, readOnly = true): CodeFileRoot {
  return { sessionId: id, label: id, modRoot: 'M:/' + id, readOnly };
}
const local = root('mod', false),
  external = root('lib'),
  base = root('base');
const sources: CodeEditorSources = {
  revision: 1,
  analysisRoots: [],
  sources: [],
  tables: [],
  fileRoots: [local, external, base],
  compositionRoots: [base.modRoot, external.modRoot],
  coreRoot: base.modRoot,
};
function group(root: CodeFileRoot, id: string): SourceOptionGroup {
  const origin = root === local ? 'mod' : root === external ? 'reference' : 'core';
  return {
    origin,
    ...(origin === 'reference' ? { reference: { sessionId: root.sessionId!, modRoot: root.modRoot } } : {}),
    options: [{ origin, value: id, label: '武器 (' + id + ')', description: null, resourceRef: null }],
  };
}
function spec(source: CodeFileRoot): CodeRecord {
  return {
    source,
    name: '',
    data: { type: 'ENERGY', size: 'LARGE' },
    relative: 'shared.wpn',
    target: { kind: 'file', entityKind: 'weapon', id: 'shared', relPath: 'shared.wpn' },
  };
}

it('binds Java targets to the same candidate IDs used in configuration fields', () => {
  const targets: JavaGameArgument['target'][] = [
    'weapon',
    'ship',
    'skill',
    'faction',
    'variant',
    'projectile',
    'system',
    'commodities',
    'marketConditions',
    'industries',
    'specialItems',
    'abilities',
    'hullmods',
    'wings',
  ];
  for (const kind of targets) if (kind !== 'texture') expect(referenceKind(gameSource(kind)), kind).toBe(kind);
  expect(gameSelection('weapon', true)).toEqual({ core: true, tables: { weapons: [] }, files: { weapon: ['type', 'size'] } });
  expect(gameSelection('projectile', true).files).toEqual({ projectile: ['specClass'] });
  expect(gameSelection('ship', false).files).toHaveProperty('skin');
  expect(gameSelection('variant', false).files).toHaveProperty('variant');
  expect(gameSelection('wings', false)).toEqual({ core: false, tables: { wings: [] }, files: {} });
});
it('keeps row ownership, effective file, covered sources and Core session distinct', () => {
  const table: CodeRecord = {
    source: local,
    name: '武器',
    target: { kind: 'table', id: 'shared', table: 'weapons', rowKey: 'r' },
    data: {},
    relative: 'weapon_data.csv',
  };
  const catalogs = projectGameCatalog(
    sources,
    'weapon',
    [group(local, 'shared'), group(base, 'only'), group(external, 'other')],
    [table, spec(external), spec(base)],
    [],
  );
  expect(catalogs.complete).toBe(true);
  const entry = catalogs.choices.get('shared')!;
  expect(entry).toMatchObject({
    label: '武器',
    id: 'shared',
    owner: local,
    record: { source: external },
    summary: 'ENERGY · LARGE',
    covered: ['base'],
  });
  expect(recordIdentity(entry.record!)).toBe('id');
  expect(catalogs.choices.get('only')?.owner).toBe(base);
  expect(catalogs.choices.get('other')?.owner).toBe(external);
  expect(projectGameCatalog({ ...sources, coreRoot: null }, 'weapon', [], [], []).complete).toBe(false);
  expect(projectGameCatalog(sources, 'weapon', [], [], ['test']).complete).toBe(false);
});
it('shares each directory while keeping path spelling, source and texture identity', () => {
  expect(catalogKey('texture', 'graphics/fx/a')).toBe(catalogKey('texture', 'graphics\\fx\\b'));
  expect(textureFolder('graphics/')).toBe('graphics');
  expect(textureFolder('')).toBe('.');
  for (const value of ['../x', '/usr/file', 'D:/x', '\\\\share\\x', 'a/../b', 'c:img', '\0'])
    expect(catalogKey('texture', value)).toBeNull();
  const path = 'graphics/fx/icon.png';
  const item = group(external, path);
  const resource = {
    source: 'reference' as const,
    reference: item.reference,
    relPath: path,
    key: 'texture',
    ownerKind: 'texture' as const,
    ownerId: path,
  };
  item.options[0]!.resourceRef = resource;
  const index = projectGameCatalog(sources, 'texture', [item], [], []);
  expect(index.choices.get(gameKey('texture', 'graphics\\fx\\icon.png'))?.resource).toBe(resource);
  expect(index.choices.has('icon.png')).toBe(false);
});

it('distinguishes a physical-only record from a new unsaved ID', () => {
  const physical = spec(base);
  const draft = spec(local);
  if (draft.target.kind === 'file') draft.target.id = 'added';
  draft.draft = { file: 'M:/mod/added.wpn', range: () => ({ start: 0, end: 7 }) };
  const index = projectGameCatalog(sources, 'weapon', [], [draft, physical], []);
  expect(index.unlisted).toEqual(new Set(['shared']));
  expect(index.choices.get('added')?.record).toBe(draft);
});
