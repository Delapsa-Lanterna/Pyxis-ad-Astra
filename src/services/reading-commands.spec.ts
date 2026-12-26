import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryTableIndex, querySessionCsvRowPreview, queryCsvRowResources } from './csv-table.service';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { querySourceOptionCatalog, queryImageSourceOptions, queryTextureDirectory } from './source-catalog.service';
import { querySessionHullReferences, queryHullSlotLayout } from './hull-reference.service';
import {
  queryEntityLocations,
  queryEntityRecords,
  querySessionEntity,
  querySessionEntityList,
  querySessionEntityEditTarget,
  querySessionEntityIdentityIntent,
} from './entity-query.service';
import { querySessionDraftResources, resolveModImageReference } from './resource-reference.service';
import { queryResourceDataUrls, invalidateResourceMediaForSession } from './resource-media.service';
import { invalidateQueryCacheForSession } from './query-cache.service';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { jsonDocumentRecord } from '@/domain/json-editor/json-document-definitions';
import type { EntityData, ResourceRef, DeepReadonly, CsvRowPreviewPayload, CsvTableKey } from '@/shared/types';
import { expectTypeOf } from 'vitest';
import { queryMiscConfigFiles, queryMiscConfigFile } from './misc-config.service';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const sessionId = 'read-protocols';
const target = entityTargetFixture('ship', 'demo');
const draft = { hullId: 'demo' };
const resource: ResourceRef = { source: 'mod', relPath: 'graphics/demo.png', ownerKind: 'ship', ownerId: 'demo', key: 'sprite' };
const cases: Array<[string, () => Promise<unknown>, object, unknown]> = [
  ['query_misc_config_files', () => queryMiscConfigFiles(sessionId, 'M:/mod'), { sessionId, modRoot: 'M:/mod' }, []],
  [
    'query_misc_config_file',
    () => queryMiscConfigFile(sessionId, 'M:/mod', 'strings'),
    { sessionId, modRoot: 'M:/mod', kind: 'strings' },
    null,
  ],
  [
    'query_csv_table_index',
    () => queryTableIndex(sessionId, 'ships', 240, null, 'id-name'),
    {
      sessionId,
      table: 'ships',
      initialCount: 240,
      search: null,
      searchField: 'id-name',
      validationColumns: getCsvColumnSchemas('ships').map((column) => column.key),
    },
    { rows: [] },
  ],
  [
    'query_csv_row_preview',
    () => querySessionCsvRowPreview(sessionId, 'ships', 'row'),
    { sessionId, table: 'ships', rowKey: 'row' },
    { resourceRef: null },
  ],
  [
    'query_csv_row_resources',
    () => queryCsvRowResources(sessionId, 'hullmods', ['row-a', 'row-b'], []),
    { sessionId, table: 'hullmods', rowKeys: ['row-a', 'row-b'], drafts: [] },
    { 'row-a': resource, 'row-b': null },
  ],
  ['query_csv_source_options', () => querySourceOptionCatalog(sessionId, 'csv:ships.name'), { sessionId, source: 'csv:ships.name' }, []],
  [
    'query_image_source_options',
    () => queryImageSourceOptions(sessionId, ['graphics/backgrounds'], null),
    { sessionId, directories: ['graphics/backgrounds'], missionId: null },
    [],
  ],
  [
    'query_image_source_options',
    () => queryTextureDirectory(sessionId, 'graphics/backgrounds'),
    { sessionId, directories: ['graphics/backgrounds'], missionId: null, children: true },
    [],
  ],
  [
    'query_hull_references',
    () => querySessionHullReferences(sessionId, ['b', 'a', 'b']),
    { sessionId, referenceIds: ['a', 'b'] },
    { groups: [], hullNames: {}, sprites: {}, builtInWeaponSlots: {} },
  ],
  ['query_entity', () => querySessionEntity(sessionId, 'ship', 'demo'), { sessionId, kind: 'ship', id: 'demo' }, null],
  [
    'query_entity_records',
    () => queryEntityRecords(sessionId, { core: false, id: 'demo', tables: { ships: ['armor rating'] }, files: {} }),
    { sessionId, core: false, id: 'demo', tables: { ships: ['armor rating'] }, files: {} },
    [],
  ],
  ['query_entity_locations', () => queryEntityLocations(sessionId), { sessionId }, []],
  ['query_entity_list', () => querySessionEntityList(sessionId, 'ship'), { sessionId, kind: 'ship' }, []],
  [
    'query_entity_edit_target',
    () => querySessionEntityEditTarget(sessionId, 'ship', 'demo'),
    { sessionId, kind: 'ship', id: 'demo' },
    { target, baseVersions: [] },
  ],
  [
    'query_entity_identity_intent',
    () => querySessionEntityIdentityIntent(sessionId, target, 'next'),
    { sessionId, source: target, nextId: 'next' },
    { destinationVersion: {} },
  ],
  [
    'query_draft_resources',
    () => querySessionDraftResources(sessionId, 'ship', 'demo', draft),
    { sessionId, kind: 'ship', id: 'demo', draft },
    {},
  ],
  [
    'query_resource_data_urls',
    () => queryResourceDataUrls(sessionId, [resource]),
    { sessionId, resources: [resource] },
    { entries: [{ ...resource, dataUrl: null }] },
  ],
  [
    'resolve_mod_relative_path',
    () => resolveModImageReference(sessionId, 'M:/mod', 'M:/mod/image.png'),
    { sessionId, modRoot: 'M:/mod', absolutePath: 'M:/mod/image.png' },
    'image.png',
  ],
];

beforeEach(() => invoke.mockReset());
afterEach(() => {
  invalidateQueryCacheForSession(sessionId);
  invalidateResourceMediaForSession(sessionId);
});

describe('formal reading protocols', () => {
  it('shares repeated and concurrent identity catalogs until the session releases them', async () => {
    const entry = { kind: 'table', table: 'ships', id: 'one', name: 'One', rowKey: 'one-row' };
    invoke.mockResolvedValue([entry]);
    const [first, second] = await Promise.all([queryEntityLocations(sessionId), queryEntityLocations(sessionId)]);
    expect(second).toBe(first);
    expect(await queryEntityLocations(sessionId)).toBe(first);
    expect(invoke).toHaveBeenCalledOnce();
    invalidateQueryCacheForSession(sessionId);
    expect(await queryEntityLocations(sessionId)).toEqual([entry]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('shares only search keys and uses the version of each validation baseline', async () => {
    const baseVersions = [{ path: 'ships.csv', fingerprint: 'same' }];
    const row = { rowKey: 'row', isComment: false, data: { id: 'match' } };
    const header = ['id'];
    const baseline = { baseVersions, header, validationRows: [row] };
    const index = { baseVersions, header, rowKeys: [row.rowKey], rows: [], validationRows: [] };
    invoke.mockResolvedValueOnce(index).mockResolvedValueOnce({ ...index, validationRows: [row] });
    const search = (origin: typeof baseline) => queryTableIndex(sessionId, 'ships', 0, 'match', 'id', undefined, origin);
    const [first, second] = await Promise.all([search(baseline), search(baseline)]);
    expect(first.validationRows).toBe(baseline.validationRows);
    expect(second.rowKeys).toEqual([row.rowKey]);
    expect(index.validationRows).toEqual([]);
    expect(invoke).toHaveBeenCalledOnce();
    const older = { baseVersions: [{ path: 'ships.csv', fingerprint: 'older' }], header, validationRows: [] };
    expect((await search(older)).validationRows).toEqual([row]);
    expect(invoke.mock.calls.map((call) => call[1].payload.validationColumns)).toEqual([
      [],
      getCsvColumnSchemas('ships').map((column) => column.key),
    ]);
    invalidateQueryCacheForSession(sessionId);
    invoke.mockResolvedValueOnce(index);
    expect((await search(baseline)).validationRows).toBe(baseline.validationRows);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it.each(['same', 'version', 'header', 'order', 'count'] as const)(
    'confirms the whole saved table before sharing validation rows: %s',
    async (change) => {
      const baseVersions = [{ path: 'ships.csv', fingerprint: 'same' }],
        header = ['id'];
      const rows = ['a', 'b'].map((id) => ({ rowKey: id, isComment: false, data: { id } }));
      const origin = { baseVersions, header, validationRows: rows };
      const authoritative = {
        table: 'ships',
        baseVersions: change === 'version' ? [{ path: 'ships.csv', fingerprint: 'later' }] : baseVersions,
        header: change === 'header' ? ['name', 'id'] : header,
        rowKeys: change === 'order' ? ['b', 'a'] : change === 'count' ? ['a'] : ['a', 'b'],
        rows: [rows[0]],
        validationRows: [],
      };
      const reread = authoritative.rowKeys.map((id) => ({ rowKey: id, isComment: false, data: { id: 'read-' + id } }));
      invoke.mockResolvedValueOnce(authoritative).mockResolvedValueOnce({ ...authoritative, validationRows: reread });
      const current = await queryTableIndex(sessionId, 'ships', 1, null, 'id-name', undefined, origin);
      expect(current.validationRows).toBe(change === 'same' ? rows : reread);
      expect(current.rowKeys).toEqual(authoritative.rowKeys);
      expect(authoritative.validationRows).toEqual([]);
      expect(invoke.mock.calls.map((call) => call[1].payload.validationColumns)).toEqual(
        change === 'same' ? [[]] : [[], getCsvColumnSchemas('ships').map((column) => column.key)],
      );
    },
  );
  it('isolates search fields in the cache and shares identical searches', async () => {
    invoke.mockResolvedValue({ rows: [] });
    for (const field of ['id-name', 'id', 'name', 'tags'] as const) {
      await queryTableIndex(sessionId, 'ships', 240, 'Alpha', field);
      await queryTableIndex(sessionId, 'ships', 240, 'Alpha', field);
    }
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(invoke.mock.calls.map((call) => call[1].payload.searchField)).toEqual(['id-name', 'id', 'name', 'tags']);
    await queryTableIndex(sessionId, 'ships', 240, 'Beta', 'id');
    expect(invoke).toHaveBeenCalledTimes(5);
  });
  it('captures live draft parameters once and sends that captured snapshot to the command', async () => {
    let reads = 0;
    const nested = { path: 'graphics/original.png' };
    const input = {
      hullId: 'demo',
      get sprite() {
        reads++;
        return nested;
      },
    };
    invoke.mockResolvedValue({});
    const pending = querySessionDraftResources(sessionId, 'ship', 'demo', input);
    nested.path = 'graphics/later.png';
    const args = invoke.mock.lastCall![1] as { payload: { draft: { sprite: { path: string } } } };
    expect(args.payload.draft.sprite.path).toBe('graphics/original.png');
    expect(reads).toBe(1);
    await pending;
  });
  it.each(['success', 'error'] as const)('ends draft resources on session release before a late %s', async (outcome) => {
    let resolve!: (value: object) => void;
    let reject!: (error: Error) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((done, fail) => {
          resolve = done;
          reject = fail;
        }),
    );
    const read = querySessionDraftResources(sessionId, 'projectile', 'demo', { sprite: 'graphics/old.png' });
    const ended = expect(read).rejects.toMatchObject({ code: 'query.invalidated', cause: { reason: 'session' } });
    invalidateQueryCacheForSession(sessionId);
    await ended;
    invoke.mockResolvedValueOnce({ sprite: resource });
    await expect(querySessionDraftResources(sessionId, 'projectile', 'demo', { sprite: 'graphics/new.png' })).resolves.toEqual({
      sprite: resource,
    });
    if (outcome === 'success') resolve({});
    else reject(new Error('late resource error'));
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['csv-table-window', 80],
    ['csv-source-options', 240],
    ['csv-row-preview', 400],
    ['hull-references', 128],
    ['entity-detail', 128],
    ['entity-list', 128],
  ] as const)('%s enforces its capacity and retains recently accessed results', async (kind, capacity) => {
    const read = (session: string) => {
      switch (kind) {
        case 'csv-table-window':
          return queryTableIndex(session, 'ships', 240, null, 'id-name');
        case 'csv-source-options':
          return querySourceOptionCatalog(session, 'csv:ships.id');
        case 'csv-row-preview':
          return querySessionCsvRowPreview(session, 'ships', 'row');
        case 'hull-references':
          return querySessionHullReferences(session, ['demo']);
        case 'entity-detail':
          return querySessionEntity(session, 'ship', 'demo');
        case 'entity-list':
          return querySessionEntityList(session, 'ship');
      }
    };
    invoke.mockResolvedValue(kind === 'entity-detail' ? null : []);
    const sessions = Array.from({ length: capacity + 1 }, (_, i) => `${kind}-capacity-${i}`);
    for (const session of sessions.slice(0, capacity)) await read(session);
    await read(sessions[0]!);
    await read(sessions[capacity]!);
    await read(sessions[1]!);
    await read(sessions[0]!);
    expect(invoke).toHaveBeenCalledTimes(capacity + 2);
    for (const session of sessions) invalidateQueryCacheForSession(session);
  });
  it.each(cases)('%s maps its protocol and returns its formal content', async (command, read, payload, value) => {
    invoke.mockResolvedValue(value);
    const actual = await read();
    expect(actual).toEqual(command === 'query_resource_data_urls' ? [null] : value);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(command, { payload });
  });

  it('shares equivalent Hull reference sets through the actual command', async () => {
    invoke.mockResolvedValue({ groups: [], hullNames: { a: 'A' }, sprites: {}, builtInWeaponSlots: {} });
    const first = await querySessionHullReferences(sessionId, ['b', 'a', 'a']);
    expect(await querySessionHullReferences(sessionId, ['a', 'b'])).toBe(first);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('isolates physical layouts from ordinary queries for the same hull and distinguishes missing and empty', async () => {
    const empty = { groups: [], hullNames: {}, sprites: {}, moduleSlots: {}, weaponSlots: {}, builtInWeaponSlots: {} };
    invoke
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, slotLayouts: { a: [{ id: 'Deck', type: 'LAUNCH_BAY', origin: 'mod' }] } })
      .mockResolvedValueOnce({ ...empty, slotLayouts: { b: [] } })
      .mockResolvedValueOnce({ ...empty, slotLayouts: {} });
    await querySessionHullReferences(sessionId, ['a']);
    const layout = await queryHullSlotLayout(sessionId, 'a');
    expect(layout?.all.map((x) => x.label)).toEqual(['Deck · 机库']);
    expect(layout?.weapons).toEqual([]);
    expect(await queryHullSlotLayout(sessionId, 'b')).toEqual({ all: [], weapons: [], modules: [], builtIn: [] });
    expect(await queryHullSlotLayout(sessionId, 'missing')).toBeUndefined();
    expect(invoke).toHaveBeenNthCalledWith(2, 'query_hull_references', { payload: { sessionId, referenceIds: ['a'], slotLayout: true } });
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('isolates editable records from shared cached entity content and versions', async () => {
    const entity: EntityData = {
      kind: 'ship',
      id: 'demo',
      target,
      baseVersions: [{ path: 'M:/mod/demo.ship', fingerprint: 'v1' }],
      data: { nested: { title: 'Original' } },
      document: null,
      composition: null,
      resourceRefs: {},
    };
    invoke.mockResolvedValue(entity);
    const shared = (await querySessionEntity(sessionId, 'ship', 'demo'))!;
    const editable = jsonDocumentRecord(sessionId, 'M:/mod', shared);
    editable.value.nested = { title: 'Edited' };
    editable.baseVersions[0]!.fingerprint = 'edited';
    const repeated = await querySessionEntity(sessionId, 'ship', 'demo');
    expect(repeated?.data).toEqual({ nested: { title: 'Original' } });
    expect(repeated?.baseVersions[0]?.fingerprint).toBe('v1');
    expect(invoke).toHaveBeenCalledOnce();
    expectTypeOf<ReturnType<typeof querySessionEntity>>().toEqualTypeOf<Promise<DeepReadonly<EntityData | null>>>();
    expectTypeOf<Omit<CsvRowPreviewPayload, 'sessionId'>>().toEqualTypeOf<{
      table: CsvTableKey;
      rowKey: string;
    }>();
  });
});
