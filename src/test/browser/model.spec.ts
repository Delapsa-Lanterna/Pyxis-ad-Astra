import { JOINT_EDIT_KINDS } from '@/shared/types';
import { describe, expect, it } from 'vitest';
import { createBrowserModel, sampleRoot } from './model';
import { installBrowserModel, invoke } from './runtime/commands';
import { listen, emitTo, eventListenerCount } from './runtime/events';
import { resourceImage } from '../fixtures/resources';
import { jointObject } from '@/domain/joint-edit';
import { createSettingsFixture } from '../fixtures/settings';
import { jsonWriteFixture } from '../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import type { JsonRecoveryPlan, JointVariantCatalogResult, RowData } from '@/shared/types';
import type { CsvTableIndex, CsvSave, SettingsSnapshot, PerformanceMonitorStatus } from '@/shared/types';

describe('browser sample service', () => {
  it('leaves the desktop executable unavailable for MCP setup', async () => {
    installBrowserModel(createBrowserModel('csv'));
    await expect(invoke('query_mcp_executable')).resolves.toBeNull();
  });
  it.each([false, true])('delivers complete miscellaneous recovery documents, present=%s', async (present) => {
    const model = createBrowserModel('csv');
    installBrowserModel(model);
    const data = { fixtureRecovery: true };
    if (present) await invoke('save_misc_config', { payload: { kind: 'settings', document: jsonWriteFixture(data) } });
    const plan = await invoke<JsonRecoveryPlan>('prepare_json_source_recovery', {
      payload: { sessionId: model.sessionId, modRoot: sampleRoot, origin: { kind: 'miscConfig', file: 'settings' } },
    });
    expect(plan.composition).toEqual(model.miscFiles.find((entry) => entry.kind === 'settings')?.composition ?? null);
    if (present) {
      expect(projectJsonValue(plan.documents.file!.content)).toEqual(data);
      expect(plan.currentSources.file).toEqual(data);
      expect(plan.missingPaths).toEqual([]);
    } else {
      expect(plan.documents).toEqual({});
      expect(plan.currentSources).toEqual({});
      expect(plan.missingPaths).toEqual(['data/config/settings.json']);
    }
  });
  it('routes targeted events and releases their listeners', async () => {
    const received: string[] = [];
    const first = await listen(
      'fixture-target',
      () => {
        received.push('A');
      },
      { target: 'A' },
    );
    const second = await listen(
      'fixture-target',
      () => {
        received.push('B');
      },
      { target: 'B' },
    );
    const before = eventListenerCount();
    await emitTo('A', 'fixture-target', null);
    expect(received).toEqual(['A']);
    first();
    second();
    expect(eventListenerCount()).toBe(before - 2);
  });
  it('generates independent deterministic resources at each pressure size', () => {
    for (const size of [32, 128, 512]) {
      const first = resourceImage(size, 'first');
      expect(first).toBe(resourceImage(size, 'first'));
      expect(first).not.toBe(resourceImage(size, 'second'));
      expect(decodeURIComponent(first)).toContain(`width="${size}" height="${size}"`);
      const model = createBrowserModel('weapons', 30, 'resources', size);
      const resources = model.catalog('weapons').map((entry) => entry.resourceRefs.sprite!.relPath);
      expect(new Set(resources).size).toBe(30);
    }
  });
  it.each([
    [0, 1],
    [128, 30],
  ])('preserves distinct fighter images at resource size %i', async (size, count) => {
    const model = createBrowserModel('wings', 30, 'resources', size);
    installBrowserModel(model);
    const { catalog } = await invoke<JointVariantCatalogResult>('query_joint_edit', {
      payload: { root: model.graph('variant').root, catalog: 'wings' },
    });
    expect(catalog.entries).toHaveLength(30);
    expect(catalog.entries.every((entry) => !Object.hasOwn(entry, 'preview'))).toBe(true);
    expect(Object.keys(catalog.wingPreviews)).toHaveLength(count);
    expect(new Set(Object.values(catalog.wingPreviews).map(({ hull }) => hull.sprite!.relPath)).size).toBe(count);
  });
  it('delivers monitor samples and maintains reset, export and detailed recording state', async () => {
    const model = createBrowserModel('csv');
    installBrowserModel(model);
    await invoke('performance_monitor_batch', { batch: { samples: [{}, {}] } });
    expect(model.monitor.records).toBe(2);
    expect(await invoke<PerformanceMonitorStatus>('performance_monitor_report', { action: 'traceStart', traceSeconds: 7 })).toMatchObject({
      traceState: 'recording',
      traceSeconds: 7,
    });
    expect(await invoke('performance_monitor_report', { action: 'traceStop' })).toMatchObject({ traceState: 'ready' });
    expect(await invoke('performance_monitor_report', { action: 'export' })).toMatchObject({
      path: 'M:/tool-data/performance-monitor/sample.json',
    });
    expect(await invoke('performance_monitor_report', { action: 'reset' })).toMatchObject({ records: 0, overwritten: 0 });
  });
  it('saves settings with revisions and a change event, and restores formal defaults', async () => {
    const model = createBrowserModel('csv');
    installBrowserModel(model);
    const revisions: number[] = [];
    const before = eventListenerCount();
    const stop = await listen('app-settings-changed', (event) => {
      revisions.push((event.payload as SettingsSnapshot).revision);
    });
    const settings = model.settings;
    settings.logLevel = 'debug';
    const saved = await invoke<SettingsSnapshot>('save_settings', { payload: { settings } });
    expect(saved.value.logLevel).toBe('debug');
    expect(revisions).toEqual([saved.revision]);
    expect(await invoke('read_settings')).toEqual(saved);
    const defaults = await invoke('read_default_settings');
    expect(defaults).toEqual(createSettingsFixture());
    await invoke('save_settings', { payload: { settings: defaults } });
    expect(model.settings.logLevel).toBe('info');
    stop();
    expect(eventListenerCount()).toBe(before);
  });

  it('searches the selected field and reads identities in requested order', async () => {
    installBrowserModel(createBrowserModel('csv', 50));
    const query = async (searchField: string, search: string) =>
      invoke<CsvTableIndex>('query_csv_table_index', {
        payload: { table: 'ships', searchField, search, initialCount: 2, validationColumns: ['id'] },
      });
    expect((await query('name', ' ship 12 ')).rowKeys).toEqual(['ships:row:12']);
    expect(
      await invoke('query_csv_table_index', {
        payload: { table: 'ships', searchField: 'name', search: 'ship 12', initialCount: 0, validationColumns: [] },
      }),
    ).toMatchObject({ rowKeys: ['ships:row:12'], rows: [], validationRows: [] });
    expect((await query('id', 'Sample')).rowKeys).toEqual([]);
    expect((await query('id-name', 'Sample')).rowKeys).toHaveLength(50);
    expect((await query('id-name', ' ')).rows).toHaveLength(2);
    expect(await invoke('query_csv_table_rows', { payload: { table: 'ships', rowKeys: ['ships:row:3', 'ships:row:1'] } })).toMatchObject({
      rows: [{ rowKey: 'ships:row:3' }, { rowKey: 'ships:row:1' }],
    });
  });

  it('saves mixed edits and complete row order, mapping new identities before reread', async () => {
    const model = createBrowserModel('csv', 4);
    installBrowserModel(model);
    const payload: CsvSave = {
      sessionId: model.sessionId,
      modRoot: sampleRoot,
      table: 'ships',
      baseVersions: [],
      associatedSpecs: [],
      rowOrder: ['ships:new:1', 'ships:row:3', 'ships:row:0', 'ships:row:1'],
      patches: [
        { action: 'delete', rowKey: 'ships:row:2', row: {}, columns: [], commentChanged: false, isComment: false },
        {
          action: 'upsert',
          rowKey: 'ships:row:1',
          row: { id: 'edited', name: 'Saved' },
          columns: ['id', 'name'],
          commentChanged: false,
          isComment: false,
        },
        { action: 'upsert', rowKey: 'ships:new:1', row: {}, columns: [], commentChanged: true, isComment: true },
      ],
    };
    const saved = model.saveCsv(payload);
    expect(saved.keyMap).toEqual([{ previousKey: 'ships:new:1', nextKey: 'ships:row:4', rowIndex: 0 }]);
    const reopened = await invoke<CsvTableIndex>('query_csv_table_index', {
      payload: { table: 'ships', searchField: 'id-name', search: '', initialCount: 240, validationColumns: ['id'] },
    });
    expect(reopened.rowKeys).toEqual(['ships:row:4', 'ships:row:3', 'ships:row:0', 'ships:row:1']);
    expect(reopened.rows[0]).toMatchObject({ data: {}, isComment: true });
    expect(reopened.rows[3]!.data.name).toBe('Saved');
    expect(saved.content).toEqual({
      target: { kind: 'csv', table: 'ships' },
      value: {
        table: 'ships',
        previousVersion: { path: model.manifest.tableSummaries.ships.path, fingerprint: '0' },
        rows: [reopened.rows[0], reopened.rows[3]],
        baseVersions: reopened.baseVersions,
      },
    });
    expect(reopened.baseVersions).toEqual(saved.baseVersions);
  });

  it.each(JOINT_EDIT_KINDS)('saves and reopens the %s scene with consistent versions', (kind) => {
    const model = createBrowserModel(kind);
    const snapshot = model.graph(kind);
    model.windowContext(kind);
    const key = snapshot.bindings[kind === 'wing' ? 'csv' : 'spec']!;
    const value = {
      state: 'present' as const,
      value: { ...jointObject(snapshot.records.find((r) => r.key === key)!.value), browserEdited: 7 },
    };
    const saved = model.saveJoint({
      snapshot,
      values: { [key]: value },
      documents: {},
      csvColumns: {},
      baseVersions: snapshot.baseVersions,
      jsonWrite: {},
      createOverrides: [],
    });
    model.windowContext(kind);
    const reopened = model.project(snapshot.root);
    expect(reopened.records.find((r) => r.key === key)!.value).toEqual(value);
    expect(reopened.baseVersions).toEqual(saved.baseVersions);
    expect(new Set(reopened.baseVersions.map((v) => v.path)).size).toBe(reopened.baseVersions.length);
  });

  it('keeps models independent, reports unsupported commands and retries an injected failure', async () => {
    const first = createBrowserModel('csv', 2);
    const second = createBrowserModel('csv', 2);
    first.rows[0]!.data.name = 'changed';
    expect(second.rows[0]!.data.name).toBe('Sample ship 0');
    installBrowserModel(first);
    first.failures.set('read_settings', 'sample read failed');
    await expect(invoke('read_settings')).rejects.toThrow('sample read failed');
    await expect(invoke('read_settings')).resolves.toEqual(first.settingsSnapshot());
    await expect(invoke('unsupported_sample_action')).rejects.toThrow('unsupported_sample_action');
    installBrowserModel(second);
    await expect(invoke('read_settings')).resolves.toEqual(second.settingsSnapshot());
  });

  it('keeps a failed save unchanged and synchronizes the original successful commit', async () => {
    const model = createBrowserModel('csv', 2);
    installBrowserModel(model);
    const payload: CsvSave = {
      sessionId: model.sessionId,
      modRoot: sampleRoot,
      table: 'ships',
      baseVersions: [],
      associatedSpecs: [],
      rowOrder: null,
      patches: [
        { action: 'upsert', rowKey: 'ships:row:1', row: { id: 'saved' }, columns: ['id'], commentChanged: false, isComment: false },
      ],
    };
    model.failures.set('save_csv_patch', 'save failed');
    await expect(invoke('save_csv_patch', { payload })).rejects.toThrow('save failed');
    expect(model.rows[1]!.data.id).toBe('ship_1');
    const result = model.saveCsv(payload);
    expect(result.sessionUpdates[0]?.content.manifest).toEqual(model.manifest);
    expect(result.content!.value.rows).toEqual([model.rows[1]]);
    expect(model.rows[1]!.data).toMatchObject({ id: 'saved', name: 'Sample ship 1', mass: '100' });
    expect(model.saveCount).toBe(1);
  });

  it('applies insert positions and rejects stale row keys or invalid order before committing', async () => {
    const model = createBrowserModel('csv', 3);
    installBrowserModel(model);
    const input: CsvSave = {
      sessionId: model.sessionId,
      modRoot: sampleRoot,
      table: 'ships',
      associatedSpecs: [],
      baseVersions: [],
      rowOrder: null,
      patches: [],
    };
    const original = structuredClone(model.rows);
    const drop = { action: 'delete' as const, rowKey: 'ships:row:2', row: {}, columns: [], isComment: false, commentChanged: false };
    const add = {
      action: 'upsert' as const,
      rowKey: 'ships:new:1',
      row: { id: 'third' },
      columns: ['id'],
      insertAt: 1,
      isComment: false,
      commentChanged: true,
    };
    expect(() => model.saveCsv({ ...input, patches: [drop, { ...drop, rowKey: 'ships:row:7' }] })).toThrow('删除的 CSV 行已经变化');
    expect(() => model.saveCsv({ ...input, patches: [{ ...add, rowKey: 'ships:row:7' }] })).toThrow('新增的 CSV 行标识无效');
    expect(() => model.saveCsv({ ...input, patches: [{ ...add, insertAt: 4 }] })).toThrow('CSV 插入位置超出当前表格');
    for (const rowOrder of [['ships:row:1'], ['ships:row:0', 'ships:row:0', 'ships:row:1'], ['ships:row:0', 'ships:row:1', 'ships:row:8']])
      expect(() => model.saveCsv({ ...input, rowOrder })).toThrow('CSV 行序与当前保存的记录不一致');
    expect(model.rows).toEqual(original);
    expect(model.saveCount).toBe(0);
    const saved = model.saveCsv({ ...input, patches: [drop, add, { ...add, rowKey: 'ships:new:2', insertAt: null }] });
    expect(saved.keyMap.map((entry) => entry.rowIndex)).toEqual([1, 3]);
    expect(model.rows.map((row) => row.rowKey)).toEqual(['ships:row:0', 'ships:row:3', 'ships:row:1', 'ships:row:4']);
    await expect(invoke('query_csv_table_rows', { payload: { table: 'ships', rowKeys: ['ships:row:2'] } })).rejects.toThrow('CSV 行已变化');
  });

  it('projects replacement paths separately from authored extension keys without mutating the base', async () => {
    const model = createBrowserModel('variant');
    installBrowserModel(model);
    const root = model.graph('variant').root;
    const base = model.graph('variant', root.id);
    const variant = base.records.find((record) => record.key === 'variant')!;
    variant.composition = {
      replace: false,
      excluded: [],
      layers: [{ source: variant.source!, version: variant.sourceVersion!, data: { modules: { MODULE: 'module_1' } }, replace: false }],
    };
    const values = {
      variant: { state: 'present' as const, value: { ...jointObject(variant.value), __replaceBase: { custom: 23 }, modules: {} } },
    };
    const preview = (replacePaths: string[]) => invoke<typeof base>('query_joint_edit', { payload: { root, values, replacePaths } });
    expect((await preview([])).hull!.modules).toHaveLength(1);
    const projected = await preview([variant.source!.relPath]);
    expect(projected.hull!.modules).toHaveLength(0);
    expect(projected.records.find((record) => record.key === 'variant')!.value).toEqual(values.variant);
    expect(variant.composition.replace).toBe(false);
  });
  it('replaces a sample module while accepting drafts belonging to the previous module', () => {
    const model = createBrowserModel('variant');
    const baseline = model.project(model.graph('variant').root);
    const values = Object.fromEntries(baseline.records.map((record) => [record.key, record.value]));
    values.variant = { state: 'present', value: { ...jointObject(values.variant), modules: { MODULE: 'module_2' } } };
    const next = model.project(baseline.root, values);
    expect(next.hull!.modules).toEqual([{ slotId: 'MODULE', variantKey: 'module:module_2:variant' }]);
    expect(next.records.some((record) => record.key === 'module:module_2:variant')).toBe(true);
  });
  it('shares module sources, fighter previews and projectile records across the sample graph', () => {
    const model = createBrowserModel('variant');
    const base = model.graph('variant');
    const variant = {
      ...jointObject(base.records.find((r) => r.key === 'variant')!.value),
      modules: { MODULE: 'module_0', EMPTY_MODULE: 'module_0' },
      wings: ['wing_1', 'wing_2'],
    };
    const withChild = model.project(base.root, { variant: { state: 'present', value: variant } });
    const key = withChild.hull!.modules[0]!.variantKey;
    expect(withChild.hull!.modules.map((m) => m.variantKey)).toEqual([key, key]);
    const child = jointObject(withChild.records.find((r) => r.key === key)!.value);
    const values = {
      variant: { state: 'present' as const, value: { ...variant, weaponGroups: [{ weapons: { WS2: 'weapon_1' } }] } },
      [key]: { state: 'present' as const, value: { ...child, weaponGroups: [{ weapons: { WS2: 'weapon_2' } }] } },
    };
    const preview = model.project(base.root, values);
    const part = preview.variants[key]!;
    expect(part.weapons.WS2).toBe('weapon_2');
    expect(preview.hull!.weapons.WS2).toBe('weapon_1');
    expect(part.hullKey).toBe(preview.hull!.hullKey);
    expect(part.displayBindings).toEqual(preview.hull!.displayBindings);
    expect(part.fields).toEqual(preview.hull!.fields);
    expect(Object.keys(preview.variants)).toHaveLength(3);
    expect(preview.records.filter((r) => r.target.kind === 'spec' && r.target.target.kind === 'projectile')).toHaveLength(1);
    const rows = preview.records.flatMap((r) => (r.target.kind === 'csv' && r.target.table === 'weapons' ? [r.target.rowKey] : []));
    expect(rows).toHaveLength(4);
    expect(new Set(rows).size).toBe(rows.length);
    expect(model.saveCount).toBe(0);
    expect(base.hull!.weapons.WS2).toBe('chaingun');
  });
  it('separates the visible mounts from referenced weapons and keeps the hull built-in', () => {
    const model = createBrowserModel('variant'),
      base = model.graph('variant');
    const variant: RowData = {
      ...jointObject(base.records.find((r) => r.key === 'variant')!.value),
      weaponGroups: [
        { mode: 'LINKED', weapons: { WS2: 'chaingun', WS1: 'weapon_3', ABSENT: 'weapon_2' } },
        { mode: 'ALTERNATING', weapons: { WS2: 'weapon_1' } },
      ],
    };
    const graph = model.project(base.root, { variant: { state: 'present', value: variant } });
    expect(graph.hull!.weapons).toEqual({ WS1: 'chaingun', WS2: 'weapon_1' });
    for (const id of ['chaingun', 'weapon_1', 'weapon_2', 'weapon_3'])
      expect(
        graph.records.filter((r) => r.target.kind === 'csv' && r.target.table === 'weapons' && r.target.identity.id === id),
      ).toHaveLength(1);
    expect(jointObject(graph.records.find((r) => r.key === 'variant')!.value)).toEqual(variant);
    expect(base.hull!.weapons).toEqual({ WS1: 'chaingun', WS2: 'chaingun' });
    expect(model.saveCount).toBe(0);
  });
  it('projects changed references and adds sources for all three equipment kinds', () => {
    const weapon = createBrowserModel('weapon'),
      snapshot = weapon.graph('weapon');
    const value = { state: 'present' as const, value: { ...jointObject(snapshot.records[0]!.value), projectileSpecId: 'sample_shot' } };
    const preview = weapon.project(snapshot.root, { spec: value });
    expect(preview.records.find((r) => r.key === 'projectile')!.target).toMatchObject({ target: { id: 'sample_shot' } });
    const model = createBrowserModel('variant'),
      base = model.graph('variant');
    const variant = {
      ...jointObject(base.records.find((r) => r.key === 'variant')!.value),
      hullId: 'sample_hull',
      weaponGroups: [{ mode: 'LINKED', weapons: { WS2: 'weapon_1' } }],
      wings: ['wing_1'],
      hullMods: ['hullmod_1'],
    };
    const graph = model.project(base.root, { variant: { state: 'present', value: variant } });
    for (const [table, id] of [
      ['weapons', 'weapon_1'],
      ['wings', 'wing_1'],
      ['hullmods', 'hullmod_1'],
    ])
      expect(graph.records.some((r) => r.target.kind === 'csv' && r.target.table === table && r.target.identity.id === id)).toBe(true);
    expect(graph.records.find((r) => r.key === graph.hull!.hullKey)!.target).toMatchObject({ target: { id: 'sample_hull' } });
    expect(Object.keys(graph.variants)).toContain('wings:wing_1:variant');
    model.windowContext('variant');
    model.saveJoint({
      snapshot: base,
      values: { variant: { state: 'present', value: variant } },
      documents: {},
      csvColumns: {},
      baseVersions: base.baseVersions,
      jsonWrite: {},
      createOverrides: [],
    });
    expect(model.project(base.root).variants.variant!.weapons.WS2).toBe('weapon_1');
  });
});
