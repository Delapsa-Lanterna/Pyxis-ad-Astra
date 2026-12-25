import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  queryJointEdit,
  queryJointEditRow,
  queryJointEditPreview,
  queryJointCandidate,
  queryJointVariantCatalog,
  prepareJointEdit,
  saveJointEdit,
} from './joint-edit.service';
import {
  invalidateQueryCacheForSession,
  invalidateQueryCacheByProject,
  hasQueryInvalidation,
  subscribeQueryInvalidations,
} from './query-cache.service';
import type { JointEditSnapshot, JointVariantCatalogResult } from '@/shared/types';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { wingJointFixture } from '@/test/fixtures/joint-edit/wing-joint-edit';
import { fixtureLocation } from '@/test/fixtures/joint-edit/joint-record';
const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const root = { sessionId: 'joint-service', modRoot: 'M:/mod', kind: 'ship' as const, id: 'a' };
const snapshot: JointEditSnapshot = {
  root,
  bindings: {},
  referenceSettings: { values: {}, versions: [], resources: {} },
  records: [],
  baseVersions: [],
  hull: null,
  variants: {},
  catalog: null,
  newSources: [],
};
function wingCatalog(): JointVariantCatalogResult {
  const hull = wingJointFixture().hull!;
  const source = fixtureLocation(root.modRoot, 'data/hulls/wing_data.csv');
  const specSource = fixtureLocation(root.modRoot, 'data/variants/fighters/sarissa.variant');
  return {
    root,
    coreRoot: null,
    referenceMods: [],
    referenceSettings: snapshot.referenceSettings,
    catalog: {
      kind: 'wings',
      entries: ['sarissa_Fighter', 'sarissa_Fighter', 'missing', 'constructor'].map((variant, index) => ({
        id: 'wing_' + index,
        label: variant,
        source,
        sourceVersion: { path: source.path, fingerprint: '1' },
        specSource: index < 2 ? specSource : null,
        specVersion: index < 2 ? { path: specSource.path, fingerprint: '1' } : null,
        data: { variant, num: String(index + 1) },
        spec: null,
        resourceRefs: {},
        projectile: null,
        primaryRole: null,
      })),
      wingPreviews: { sarissa_Fighter: { hull, spec: hull.spec, specs: [] } },
    },
  };
}
beforeEach(() => {
  invoke.mockReset();
  invalidateQueryCacheForSession(root.sessionId);
});
describe('joint edit capability protocols', () => {
  it('shares identical draft graphs between display and validation and rereads after invalidation', async () => {
    invoke.mockResolvedValue(snapshot);
    const draft = { baseline: snapshot, values: { spec: { state: 'present' as const, value: { hullId: 'next' } } } };
    await Promise.all([queryJointEditPreview(draft), queryJointEditPreview(draft)]);
    await queryJointEditPreview(draft);
    expect(invoke).toHaveBeenCalledTimes(1);
    invalidateQueryCacheForSession(root.sessionId);
    await queryJointEditPreview(draft);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('shares previews by exact variant ID while preserving row content and missing sources', async () => {
    const result = wingCatalog();
    invoke.mockResolvedValue(result);
    const { catalog } = await queryJointVariantCatalog(root, 'wings');
    expect(catalog.entries.map(({ data }) => data)).toEqual(result.catalog.entries.map(({ data }) => data));
    expect(catalog.entries[0]!.preview!.hull.spec.hullId).toBe('sarissa');
    expect(catalog.entries[0]!.preview).toBe(catalog.entries[1]!.preview);
    expect(catalog.entries[2]!.preview).toBeNull();
    expect(catalog.entries[3]!.preview).toBeNull();
    expect((await queryJointVariantCatalog(root, 'wings')).catalog).toBe(catalog);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('retains accepted wing catalogs across carrier saves and shares each dependency reload', async () => {
    const update = sessionUpdateFixture(root.sessionId, root.modRoot).content.invalidation;
    const requested = () => queryJointVariantCatalog(root, 'wings');
    const result = wingCatalog();
    invoke.mockResolvedValue(result);
    const accepted = await requested();
    update.paths = ['M:/mod/data/variants/carrier.variant'];
    update.entities = [{ kind: 'variant', id: 'carrier' }];
    invalidateQueryCacheByProject(root.sessionId, update);
    expect(await requested()).toBe(accepted);
    expect(invoke).toHaveBeenCalledOnce();
    for (const [index, id] of ['sarissa_Fighter', 'missing'].entries()) {
      update.entities = [{ kind: 'variant', id }];
      update.paths = ['M:/mod/data/variants/' + id + '.variant'];
      invalidateQueryCacheByProject(root.sessionId, update);
      const [first, second] = await Promise.all([requested(), requested()]);
      expect(first).toBe(second);
      expect(first).not.toBe(accepted);
      expect(invoke).toHaveBeenCalledTimes(index + 2);
    }
  });
  it('ends pending wing catalogs before the fighter dependencies are known', async () => {
    const update = sessionUpdateFixture(root.sessionId, root.modRoot).content.invalidation;
    update.entities = [{ kind: 'variant', id: 'carrier' }];
    let finish!: (value: JointVariantCatalogResult) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = queryJointVariantCatalog(root, 'wings');
    onTestFinished(async () => {
      finish(wingCatalog());
      await Promise.allSettled([pending]);
    });
    const ended = expect(pending).rejects.toMatchObject({ code: 'query.invalidated', cause: { reason: 'project' } });
    invalidateQueryCacheByProject(root.sessionId, update);
    await ended;
    invoke.mockResolvedValue(wingCatalog());
    const current = await queryJointVariantCatalog(root, 'wings');
    finish(wingCatalog());
    expect(await queryJointVariantCatalog(root, 'wings')).toBe(current);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('caches module catalogs independently by source', async () => {
    invoke.mockResolvedValue({
      root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: snapshot.referenceSettings,
      catalog: { kind: 'variants', entries: [], wingPreviews: {} },
    });
    await queryJointVariantCatalog(root, 'variants', undefined, 'mod');
    await queryJointVariantCatalog(root, 'variants', undefined, 'core');
    await queryJointVariantCatalog(root, 'variants', undefined, 'mod');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.map((call) => call[1].payload.catalogSource)).toEqual(['mod', 'core']);
  });
  it('reuses catalog reads and refreshes after project changes', async () => {
    const read = {
      root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: snapshot.referenceSettings,
      catalog: { kind: 'weapons', entries: [], wingPreviews: {} },
    };
    invoke.mockResolvedValue(read);
    await Promise.all([queryJointVariantCatalog(root, 'weapons'), queryJointVariantCatalog(root, 'weapons')]);
    await queryJointVariantCatalog(root, 'weapons');
    expect(invoke).toHaveBeenCalledTimes(1);
    let refreshed = false;
    const stop = subscribeQueryInvalidations((event) => {
      refreshed = hasQueryInvalidation(event, 'joint-edit-catalog');
    });
    invalidateQueryCacheByProject(root.sessionId, {
      paths: ['data/weapons/weapon_data.csv'],
      tables: [],
      entities: [],
      resources: [],
      queryScopes: [],
      session: false,
    });
    await queryJointVariantCatalog(root, 'weapons');
    expect(refreshed).toBe(true);
    stop();
    expect(invoke).toHaveBeenCalledTimes(2);
    invoke.mockResolvedValue(wingCatalog());
    await queryJointVariantCatalog(root, 'wings');
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('carries persisted row identity and independent draft projection inputs', async () => {
    invoke.mockResolvedValue(snapshot);
    await queryJointEditRow(root, 'ships:row:2');
    expect(invoke).toHaveBeenLastCalledWith('query_joint_edit', {
      payload: { root: { ...root, id: '' }, rowKey: 'ships:row:2', values: null, newSources: [], catalog: null },
    });
    const values = { csv: { state: 'present' as const, value: { 'system id': 'next' } } };
    await queryJointEditPreview({ baseline: snapshot, values });
    expect(invoke).toHaveBeenLastCalledWith('query_joint_edit', {
      payload: { root, rowKey: null, values, replacePaths: [], newSources: [], catalog: null },
    });
  });
  it('sends only authored content plus explicit paths and separates preview cache entries', async () => {
    const baseline = wingJointFixture();
    const spec = baseline.records.find((record) => record.target.kind === 'spec')!;
    const path = spec.source!.relPath;
    const value = { state: 'present' as const, value: { __replaceBase: { custom: 23 } } };
    const values = { [spec.key]: value };
    const draft = { baseline, values: { [spec.key]: { ...value, replacement: { sparseOnly: true } } } };
    invoke.mockResolvedValue(baseline);
    await queryJointEditPreview({ baseline, values });
    await queryJointEditPreview(draft);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('query_joint_edit', { payload: expect.objectContaining({ values, replacePaths: [path] }) });
    await prepareJointEdit(draft);
    expect(invoke).toHaveBeenLastCalledWith('prepare_joint_edit', { payload: { baseline, values, replacePaths: [path] } });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('sparseOnly');
  });
  it('maps query, preparation and submission to their formal payloads', async () => {
    invoke.mockResolvedValue(snapshot);
    await expect(queryJointEdit(root)).resolves.toEqual(snapshot);
    expect(invoke).toHaveBeenLastCalledWith('query_joint_edit', {
      payload: { root, rowKey: null, values: null, newSources: [], catalog: null },
    });
    const draft = { baseline: snapshot, values: {} };
    invoke.mockResolvedValue({ snapshot, values: {}, conflicts: [] });
    await prepareJointEdit(draft);
    expect(invoke).toHaveBeenLastCalledWith('prepare_joint_edit', { payload: { ...draft, replacePaths: [] } });
    const payload = {
      snapshot,
      documents: {},
      csvColumns: {},
      values: {},
      baseVersions: [],
      jsonWrite: { preserveStructure: false },
      createOverrides: [],
    };
    invoke.mockResolvedValue({ content: { target: { kind: 'joint', root: snapshot.root }, value: snapshot } });
    await saveJointEdit(payload, []);
    expect(invoke).toHaveBeenLastCalledWith('save_project', {
      request: { id: expect.any(String), edits: [], action: { kind: 'save_joint_edit', input: payload } },
    });
  });
  it('shares read-only candidate snapshots and invalidates them with the session', async () => {
    invoke.mockResolvedValue(snapshot);
    await Promise.all([queryJointCandidate(root), queryJointCandidate(root)]);
    await queryJointCandidate(root);
    expect(invoke).toHaveBeenCalledTimes(1);
    invalidateQueryCacheForSession(root.sessionId);
    await queryJointCandidate(root);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('immediately ends invalidated live reads and retains the command error cause', async () => {
    let finish!: (value: JointEditSnapshot) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const read = queryJointEdit(root);
    invalidateQueryCacheForSession(root.sessionId);
    await expect(read).rejects.toMatchObject({ code: 'query.invalidated' });
    finish(snapshot);
    const diagnostic = { code: 'joint.target_changed', message: 'source changed', location: null };
    invoke.mockRejectedValueOnce(diagnostic);
    await expect(queryJointEdit(root)).rejects.toMatchObject({ command: 'query_joint_edit', cause: diagnostic });
  });
});
