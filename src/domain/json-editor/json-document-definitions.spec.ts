import { describe, expect, it } from 'vitest';
import type { ResourceRef, RowData, JsonComposition } from '@/shared/types';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import {
  JSON_DOCUMENT_DEFINITIONS,
  jsonDocumentMedia,
  jsonFormSource,
  jsonDocumentRecord,
  jsonDocumentSummary,
  jsonDocumentIssues,
  jsonDocumentPartial,
} from './json-document-definitions';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { createDefaultFaction } from './json-config-entities';

const logo: ResourceRef = { source: 'mod', ownerKind: 'faction', ownerId: 'sample', relPath: 'graphics/logo.png', key: 'logo' };
const crest: ResourceRef = { ...logo, relPath: 'graphics/crest.png', key: 'crest' };

it('summarizes indexed missions before loading their document and uses the edited title after loading', () => {
  const record = jsonDocumentRecord('s1', 'M:/one', {
    kind: 'mission',
    document: null,
    composition: null,
    id: 'sample',
    target: entityTargetFixture('mission', 'sample'),
    baseVersions: [],
    resourceRefs: {},
    data: { list: { mission: 'sample' } },
  });
  expect(jsonDocumentSummary(JSON_DOCUMENT_DEFINITIONS.mission, record)).toMatchObject({ id: 'sample', title: 'sample' });
  expect(jsonDocumentMedia(record)).toBeNull();
  const icon: ResourceRef = {
    source: 'core',
    ownerKind: 'mission',
    ownerId: 'sample',
    relPath: 'data/missions/sample/icon.jpg',
    key: 'icon',
  };
  record.resources.icon = icon;
  expect(jsonDocumentMedia(record)).toEqual(icon);
  expect(
    jsonDocumentSummary(JSON_DOCUMENT_DEFINITIONS.mission, record, { ...record.value, descriptor: { title: 'Edited title' } }),
  ).toMatchObject({ id: 'sample', title: 'Edited title' });
});

describe('faction list icon', () => {
  it.each([
    [{ crest, logo }, crest],
    [{ crest }, crest],
    [{ logo }, logo],
    [{}, null],
  ] satisfies Array<[Record<string, ResourceRef>, ResourceRef | null]>)(
    'selects crest, then logo, then the color fallback',
    (resourceRefs, expected) => {
      const record = jsonDocumentRecord('s1', 'M:/one', {
        kind: 'faction',
        document: null,
        composition: null,
        id: 'sample',
        target: entityTargetFixture('faction', 'sample'),
        baseVersions: [],
        data: { id: 'sample', color: [85, 190, 220, 255] },
        resourceRefs,
      });
      expect(jsonDocumentMedia(record)).toEqual(expected);
      expect((record.value.file as RowData).color).toEqual([85, 190, 220, 255]);
    },
  );
});

describe('complete and composed deletion validation', () => {
  function sources(data: RowData, replace = false): JsonComposition {
    return {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/source.json', relPath: 'source.json' },
          version: { path: 'M:/base/source.json', fingerprint: 'base' },
          data,
          replace: false,
        },
      ],
      excluded: [],
      replace,
    };
  }
  it.each([false, true])('validates a sparse fallback after composition with local identity=%s', (identity) => {
    const base = { ...createDefaultFaction('base_faction'), shipRoles: { role: { fallback: { target: 1 } } } };
    const value = { file: { ...(identity ? { id: 'base_faction' } : {}), shipRoles: { role: { fallback: {} } } } };
    const composition = sources(base);
    expect(jsonDocumentPartial(JSON_DOCUMENT_DEFINITIONS.factions, value, composition)).toBe(!identity);
    expect(jsonDocumentIssues(JSON_DOCUMENT_DEFINITIONS.factions, getSchema('faction')!, value, composition)).toEqual([]);
    expect(
      jsonDocumentIssues(JSON_DOCUMENT_DEFINITIONS.factions, getSchema('faction')!, value, { ...composition, layers: [] }).length,
    ).toBeGreaterThan(0);
  });
  it('validates misc supplements against inherited content and enforces replacement completeness', () => {
    const definition = JSON_DOCUMENT_DEFINITIONS['misc-config'],
      schema = getSchema('sounds')!;
    const composition = sources({ music: { inherited: [{ source: 'sounds/music', file: 'base.ogg' }] } });
    expect(jsonDocumentIssues(definition, schema, { file: { music: {} } }, composition)).toEqual([]);
    expect(jsonDocumentIssues(definition, schema, { file: {} }, { ...composition, replace: true })).toHaveLength(1);
    expect(jsonDocumentIssues(definition, schema, { file: {} }, { layers: [], excluded: [], replace: false })).toEqual([]);
    expect(jsonDocumentIssues(definition, schema, { file: { sample: [{}] } }, composition)).toHaveLength(1);
  });
});

describe('form source addresses', () => {
  const owner = { sessionId: 's1', modRoot: 'M:/mod' };
  const base = { baseVersions: [], resources: {}, document: null, value: { file: {}, descriptor: {} } };
  it('distinguishes the three mission files and prepares their shared descriptor', () => {
    const target = { ...owner, kind: 'mission' as const, id: 'x', entity: entityTargetFixture('mission', 'x') };
    const file = (...keys: string[]) => jsonFormSource({ ...base, target }, keys);
    const savePath = 'M:/mod/data/missions/x/descriptor.json';
    expect(file('descriptor', 'title')).toMatchObject({ path: savePath, field: ['title'] });
    expect(file('list', 'mission')).toEqual({ savePath, path: 'M:/mod/data/missions/mission_list.csv', field: ['mission', 'x'] });
    expect(file('text', 'content')).toEqual({ savePath, path: 'M:/mod/data/missions/x/mission_text.txt', field: [] });
  });
  it('keeps real file keys and removes only the roots introduced by forms', () => {
    const fixed = { ...owner, entity: null, id: 'strings' };
    const address = (kind: 'mod-info' | 'misc-config') => jsonFormSource({ ...base, target: { ...fixed, kind } }, ['file', 'a.b', 'name']);
    expect(address('mod-info')).toMatchObject({ path: 'M:/mod/mod_info.json', field: ['a.b', 'name'] });
    expect(address('misc-config')).toMatchObject({ path: 'M:/mod/data/strings/strings.json', field: ['a.b', 'name'] });
    const source = (kind: 'variant' | 'skin' | 'faction', name: string) =>
      jsonFormSource({ ...base, target: { ...owner, kind, id: 'demo', entity: entityTargetFixture(kind, 'demo') } }, [name, 'entry']);
    expect(source('variant', 'file').field).toEqual(['file', 'entry']);
    expect(source('skin', 'file').field).toEqual(['file', 'entry']);
    expect(source('faction', 'file').field).toEqual(['entry']);
    expect(source('faction', 'nexerelin')).toEqual({
      path: 'M:/mod/data/config/exerelinFactionConfig/demo.json',
      savePath: 'M:/mod/data/world/factions/demo.faction',
      field: ['entry'],
    });
  });
});
