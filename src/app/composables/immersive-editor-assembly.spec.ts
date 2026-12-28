import { JOINT_EDIT_KINDS } from '@/shared/types';
import type * as JointEditServiceModule from '@/services/joint-edit.service';
import type * as ProjectSyncOrchestratorModule from '@/orchestrators/project-sync.orchestrator';
import type * as AppLogServiceModule from '@/services/app-log.service';
import type * as ImmersiveEditorOrchestratorModule from '@/orchestrators/immersive-editor.orchestrator';
import type * as SpecEditorWindowModule from '@/windows/spec-editor.window';
import type * as WeaponFirePreviewWindowModule from '@/windows/weapon-fire-preview.window';
import type * as ImmersiveEditorWindowModule from '@/windows/immersive-editor.window';
import { dialogText, selectDialogOption } from '@/test/unit/dialog-text';
import { projectChangeFixture, closeProjectChangeFixture, savedContentWorks } from '@/test/unit/project-changes';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { jointObject, jointEffectiveObject, takeJointReplaceBase } from '@/domain/joint-edit';
import { updateImmersiveField } from '@/domain/immersive/fields';
import { isRowData } from '@/shared/lib/row-data';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shipJointFixture } from '@/test/fixtures/joint-edit/ship-joint-edit';
import { weaponJointFixture } from '@/test/fixtures/joint-edit/weapon-joint-edit';
import { wingJointFixture } from '@/test/fixtures/joint-edit/wing-joint-edit';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { setVariantHullmod, equipVariantWing } from '@/domain/immersive/variant/variant-actions';
import type { AppFeedback, JointEditSnapshot, SessionContentUpdate, JsonValue } from '@/shared/types';
import type { queryJointEditPreview } from '@/services/joint-edit.service';
import type { validateJointFiles } from './joint-editor-validation';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { savedWriteFixture, sessionUpdateFixture } from '@/test/fixtures/write-result';
import type { CommittedWriteEvent } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  save: vi.fn(),
  preview: vi.fn<typeof queryJointEditPreview>(),
  validate: vi.fn<typeof validateJointFiles>(),
  catalog: vi.fn<typeof JointEditServiceModule.queryJointVariantCatalog>(),
  candidate: vi.fn<typeof JointEditServiceModule.queryJointCandidate>(),
  listen: vi.fn<typeof ProjectSyncOrchestratorModule.listenSavedIdentity>(),
  stop: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  log: vi.fn<typeof AppLogServiceModule.recordLogBestEffort>(),
  retarget: vi.fn<typeof ImmersiveEditorOrchestratorModule.retargetImmersiveWindow>(),
  media: vi.fn(),
  choose: vi.fn<AppFeedback['choose']>(),
  openProjectile: vi.fn<typeof SpecEditorWindowModule.openSpecProjectileEditorWindow>(),
  openPreview: vi.fn<typeof WeaponFirePreviewWindowModule.openWeaponFirePreviewWindow>(),
  openImmersive: vi.fn<typeof ImmersiveEditorWindowModule.openImmersiveEditorWindow>(),
  invalidations: [] as Array<(event: unknown) => void>,
  projectUpdates: [] as Array<(event: SessionContentUpdate) => Promise<void>>,
}));
vi.mock('@/services/joint-edit.service', () => ({
  queryJointEdit: mocks.query,
  queryJointEditRow: mocks.query,
  queryJointEditPreview: mocks.preview,
  queryJointVariantCatalog: mocks.catalog,
  queryJointCandidate: mocks.candidate,
}));
vi.mock('./joint-editor-validation', () => ({
  validateJointFiles: mocks.validate,
  createJointFileValidation: () => ({ validate: mocks.validate, affected: () => false }),
}));
vi.mock('@/app/composables/use-joint-edit-actions', () => ({ useJointEditActions: () => ({ open: mocks.query, save: mocks.save }) }));
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({ error: mocks.error, info: mocks.info, success: vi.fn(), choose: mocks.choose }),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  listenSavedIdentity: mocks.listen,
  listenProjectSessionInvalidated: async (listener: (event: SessionContentUpdate) => Promise<void>) => {
    mocks.projectUpdates.push(listener);
    return () => {
      mocks.projectUpdates.splice(mocks.projectUpdates.indexOf(listener), 1);
    };
  },
  completeSavedWrite: async () => {},
}));

vi.mock('@/orchestrators/immersive-editor.orchestrator', () => ({ retargetImmersiveWindow: mocks.retarget }));
vi.mock('@/windows/spec-editor.window', () => ({ openSpecProjectileEditorWindow: mocks.openProjectile }));
vi.mock('@/windows/weapon-fire-preview.window', () => ({ openWeaponFirePreviewWindow: mocks.openPreview }));
vi.mock('@/windows/immersive-editor.window', () => ({ openImmersiveEditorWindow: mocks.openImmersive }));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: mocks.log }));
vi.mock('@/services/source-catalog.service', () => ({ querySourceOptionCatalog: vi.fn(), hasSourceInvalidation: () => false }));
vi.mock('@/services/query-cache.service', async (importOriginal) => ({
  ...(await importOriginal<typeof QueryCacheServiceModule>()),
  subscribeQueryInvalidations: (listener: (event: unknown) => void) => {
    mocks.invalidations.push(listener);
    return () => {
      mocks.invalidations.splice(mocks.invalidations.indexOf(listener), 1);
    };
  },
}));
vi.mock('@/app/composables/use-resource-media-registry', () => ({
  useResourceMediaRegistry: () => ({ dataUrl: () => '', replaceCollection: mocks.media }),
}));
import { useImmersiveEditorViewModel } from './immersive-editor-assembly';
import { useVariantCatalog } from './immersive-editor/variant/use-variant-catalog';
import type * as QueryCacheServiceModule from '@/services/query-cache.service';

function editor(kind: 'ship' | 'weapon' | 'wing' | 'variant' = 'ship') {
  let vm!: ReturnType<typeof useImmersiveEditorViewModel>;
  const wrapper = mount({
    setup() {
      vm = useImmersiveEditorViewModel(
        kind === 'ship'
          ? { ...shipJointFixture().root, kind: 'ship' }
          : kind === 'weapon'
            ? { ...weaponJointFixture().root, kind: 'weapon' }
            : kind === 'wing'
              ? { ...wingJointFixture().root, kind: 'wing', rowKey: 'wing-row' }
              : { ...variantJointFixture().root, kind: 'variant' },
      );
      return () => null;
    },
  });
  return { vm, wrapper };
}
function shipPanel(vm: ReturnType<typeof useImmersiveEditorViewModel>) {
  const panel = vm.panel.value;
  if (panel?.kind !== 'ship') throw new Error('ship panel fixture');
  return panel;
}
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ theme: 'dark', editHistoryLimit: 20, logRotationSizeMiB: 10, logBackupCount: 5 }));
  vi.clearAllMocks();
  mocks.validate.mockResolvedValue([]);
  mocks.invalidations.length = 0;
  mocks.projectUpdates.length = 0;
  mocks.query.mockResolvedValue(shipJointFixture());
  mocks.listen.mockResolvedValue(mocks.stop);
  mocks.choose.mockResolvedValue('follow');
});

describe('variant joint actions', () => {
  it('reuses the catalog for equivalent targets and reloads its actual dependencies', async () => {
    const baseline = variantJointFixture();
    const target = ref(baseline.root);
    mocks.catalog.mockResolvedValue({
      root: baseline.root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: baseline.referenceSettings,
      catalog: { kind: 'weapons', entries: [] },
    });
    const wrapper = mount({
      setup() {
        useVariantCatalog(
          () => target.value,
          () => 'weapons',
        );
        return () => null;
      },
    });
    try {
      await flushPromises();
      expect(mocks.catalog).toHaveBeenCalledTimes(1);
      target.value = { ...baseline.root };
      await flushPromises();
      expect(mocks.catalog).toHaveBeenCalledTimes(1);
      const update = sessionUpdateFixture('s', 'M:/mod').content.invalidation;
      update.paths = ['M:/mod/data/variants/other.variant'];
      await projectChangeFixture('s', update);
      expect(mocks.catalog).toHaveBeenCalledTimes(1);
      update.paths = ['M:/mod/data/weapons/other.wpn'];
      await projectChangeFixture('s', update);
      expect(mocks.catalog).toHaveBeenCalledTimes(2);
    } finally {
      wrapper.unmount();
    }
  });
  it('releases the panel catalog before an absent target receives project updates', async () => {
    const baseline = variantJointFixture();
    const target = ref<typeof baseline.root | null>(baseline.root);
    mocks.catalog.mockResolvedValue({
      root: baseline.root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: baseline.referenceSettings,
      catalog: { kind: 'hullmods', entries: [] },
    });
    let catalog!: ReturnType<typeof useVariantCatalog>;
    const wrapper = mount({
      setup() {
        catalog = useVariantCatalog(
          () => target.value!,
          () => 'hullmods',
          () => Boolean(target.value),
        );
        return () => null;
      },
    });
    try {
      await flushPromises();
      expect(catalog.snapshot.value?.catalog.kind).toBe('hullmods');
      const change = sessionUpdateFixture('s', 'M:/mod').content.invalidation;
      change.tables = ['hullmods'];
      target.value = null;
      await projectChangeFixture('s', change);
      closeProjectChangeFixture('s');
      await flushPromises();
      expect(catalog.snapshot.value).toBeNull();
      expect(catalog.entries.value).toEqual([]);
      expect(mocks.catalog).toHaveBeenCalledOnce();
      target.value = { ...baseline.root };
      await flushPromises();
      expect(mocks.catalog).toHaveBeenCalledTimes(2);
      expect(catalog.snapshot.value?.catalog.kind).toBe('hullmods');
    } finally {
      wrapper.unmount();
    }
  });
  it('keeps mounted wing candidates for carrier saves and requests the changed fighter once', async () => {
    const { snapshot, entry } = weaponCatalog();
    const fighter = wingJointFixture();
    const specSource = fighter.records.find((record) => record.key === 'variant')!.source!;
    mocks.catalog.mockResolvedValue({
      root: snapshot.root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: snapshot.referenceSettings,
      catalog: { kind: 'wings', entries: [{ ...entry, id: 'wing', data: { variant: 'sarissa_Fighter' }, specSource }] },
    });
    const wrapper = mount({
      setup() {
        useVariantCatalog(
          () => snapshot.root,
          () => 'wings',
        );
        return () => null;
      },
    });
    try {
      await flushPromises();
      expect(mocks.catalog).toHaveBeenCalledOnce();
      const update = sessionUpdateFixture('s', 'M:/mod').content.invalidation;
      update.paths = ['M:/mod/data/variants/carrier.variant'];
      update.entities = [{ kind: 'variant', id: 'carrier' }];
      await projectChangeFixture('s', update);
      expect(mocks.catalog).toHaveBeenCalledOnce();
      update.paths = [specSource.path];
      update.entities = [{ kind: 'variant', id: 'sarissa_Fighter' }];
      await projectChangeFixture('s', update);
      expect(mocks.catalog).toHaveBeenCalledTimes(2);
    } finally {
      wrapper.unmount();
    }
  });
  it('keeps an accepted graph through delayed removal and accepts new equipment in one display update', async () => {
    const baseline = variantJointFixture();
    const graph = structuredClone(baseline);
    const row = structuredClone(graph.records.find((record) => record.key === 'mod')!);
    row.key = 'expanded';
    if (row.target.kind !== 'csv') throw new Error('Hullmod fixture');
    row.target.identity.id = 'expanded';
    row.value = { state: 'present', value: { id: 'expanded', name: 'Expanded Magazines', cost_cruiser: '7' } };
    row.resourceRefs.icon = { source: 'core', relPath: 'expanded.png', ownerKind: 'hullmods', ownerId: 'expanded', key: 'icon' };
    graph.records.push(row);
    mocks.query.mockResolvedValue(baseline);
    let finish!: (value: JointEditSnapshot) => void;
    mocks.preview.mockImplementation(
      () =>
        new Promise<JointEditSnapshot>((resolve) => {
          finish = resolve;
        }),
    );
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    await flushPromises();
    expect(mocks.preview).not.toHaveBeenCalled();
    const view = () => {
      if (vm.panel.value?.kind !== 'variant') throw new Error('Variant panel fixture');
      return vm.panel.value.variants[0]!;
    };
    await vm.variant!.updateVariant('variant', (data) => setVariantHullmod(data, 'expanded', 'normal'));
    await flushPromises();
    expect(jointObject(vm.joint.draftValue.value.variant).hullMods).toContain('expanded');
    expect(view().mods.map((mod) => mod.id)).toEqual(['rangefinder']);
    expect(view().opUsed).toBe(71);
    finish(graph);
    await flushPromises();
    expect(view().mods[1]).toMatchObject({ name: 'Expanded Magazines', cost: 7, icon: row.resourceRefs.icon });
    expect(view().opUsed).toBe(78);
    await vm.variant!.updateVariant('variant', (data) => setVariantHullmod(data, 'rangefinder', null));
    await flushPromises();
    expect(view().mods.map((mod) => mod.id)).toEqual(['rangefinder', 'expanded']);
    expect(view().mods[1]!.cost).toBe(7);
    finish(graph);
    await flushPromises();
    expect(view().mods.map((mod) => mod.id)).toEqual(['expanded']);
    expect(view().opUsed).toBe(33);
    const reads = mocks.preview.mock.calls.length;
    await vm.variant!.updateVariant('variant', (data) => setVariantHullmod(data, 'expanded', 's'));
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, fluxCapacitors: 5 }));
    await flushPromises();
    expect(view().mods[0]).toMatchObject({ category: 's', cost: 0 });
    expect(view().capacity).toBe(12000);
    expect(mocks.preview).toHaveBeenCalledTimes(reads);
    await vm.undo();
    expect(view().capacity).toBe(11800);
    wrapper.unmount();
  });
  it('rejects a late equipment graph after a newer draft and keeps the graph on read failure', async () => {
    const baseline = variantJointFixture();
    mocks.query.mockResolvedValue(baseline);
    let first!: (value: JointEditSnapshot) => void, second!: (value: JointEditSnapshot) => void;
    mocks.preview
      .mockImplementationOnce(
        () =>
          new Promise<JointEditSnapshot>((resolve) => {
            first = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<JointEditSnapshot>((resolve) => {
            second = resolve;
          }),
      );
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    await vm.variant!.updateVariant('variant', (data) => equipVariantWing(data, 0, 'first'));
    await flushPromises();
    await vm.variant!.updateVariant('variant', (data) => equipVariantWing(data, 0, 'second'));
    await flushPromises();
    const latest = structuredClone(baseline);
    const wing = latest.records.find((record) => record.key === 'wing')!;
    if (wing.target.kind !== 'csv') throw new Error('Wing fixture');
    wing.target.identity.id = 'second';
    second(latest);
    await flushPromises();
    expect(vm.panel.value?.kind === 'variant' && vm.panel.value.variants[0]!.wings[0]!.id).toBe('second');
    first(baseline);
    await flushPromises();
    expect(vm.displaySnapshot.value!.records.find((record) => record.key === 'wing')!.target).toEqual(wing.target);
    mocks.preview.mockRejectedValueOnce(new Error('Source unavailable'));
    await vm.variant!.updateVariant('variant', (data) => equipVariantWing(data, 0, 'third'));
    await flushPromises();
    expect(jointObject(vm.joint.draftValue.value.variant).wings).toEqual(['third']);
    expect(vm.panel.value?.kind === 'variant' && vm.panel.value.variants[0]!.wings[0]!.id).toBe('second');
    expect(mocks.error).toHaveBeenCalled();
    wrapper.unmount();
  });
  function weaponCatalog(spec = { type: 'ENERGY', size: 'LARGE' }) {
    const snapshot = variantJointFixture();
    const source = snapshot.records.find((record) => record.key === 'weapon-spec')!.source!;
    mocks.query.mockResolvedValue(snapshot);
    mocks.preview.mockImplementation(async (draft) => structuredClone(draft.baseline));
    const entry = {
      specVersion: null,
      resourceRefs: {},
      preview: null,
      projectile: null,
      primaryRole: null,
      id: 'test_weapon',
      label: 'Test Weapon',
      spec,
      data: {},
      source,
      specSource: source,
      sourceVersion: { path: source.path, fingerprint: 'v' },
    };
    mocks.catalog.mockResolvedValue({
      root: snapshot.root,
      coreRoot: null,
      referenceMods: [],
      referenceSettings: snapshot.referenceSettings,
      catalog: { kind: 'weapons', entries: [entry] },
    });
    return { snapshot, entry };
  }
  it('confirms an incompatible weapon then records one action for install, undo and redo', async () => {
    weaponCatalog();
    mocks.choose.mockResolvedValue('install');
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon')).toBe(true);
    expect(dialogText(mocks.choose.mock.calls[0]![0])).toContain('槽位：MEDIUM，BALLISTIC。');
    expect(dialogText(mocks.choose.mock.calls[0]![0])).toContain('武器尺寸超过槽位');
    expect(jointObject(vm.joint.draftValue.value.variant).weaponGroups).toMatchObject([{ weapons: { WS2: 'test_weapon' } }]);
    await vm.undo();
    expect(jointObject(vm.joint.draftValue.value.variant).weaponGroups).toMatchObject([{ weapons: { WS2: 'chaingun' } }]);
    expect(vm.history.canUndo.value).toBe(false);
    await vm.redo();
    expect(jointObject(vm.joint.draftValue.value.variant).weaponGroups).toMatchObject([{ weapons: { WS2: 'test_weapon' } }]);
    wrapper.unmount();
  });
  it.each([null, 'install'])('preserves the latest draft when confirmation returns %s after new editing', async (choice) => {
    weaponCatalog();
    let finish!: (value: string | null) => void;
    mocks.choose.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const action = vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon');
    await flushPromises();
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, displayName: 'Later' }));
    finish(choice);
    expect(await action).toBe(false);
    expect(jointObject(vm.joint.draftValue.value.variant)).toMatchObject({
      displayName: 'Later',
      weaponGroups: [{ weapons: { WS2: 'chaingun' } }],
    });
    wrapper.unmount();
  });
  it('installs a compatible candidate and unloads it without an incompatibility confirmation', async () => {
    weaponCatalog({ type: 'BALLISTIC', size: 'SMALL' });
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon')).toBe(true);
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(await vm.variant!.installVariantWeapon('variant', 'WS2', '')).toBe(true);
    expect(jointObject(vm.joint.draftValue.value.variant).weaponGroups).toMatchObject([{ weapons: {} }]);
    wrapper.unmount();
  });
  it('rejects newly typed input and releases unmounted confirmation requests', async () => {
    weaponCatalog();
    let finish!: (value: string) => void;
    mocks.choose.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const action = vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon');
    await flushPromises();
    const dirty = ref(true);
    vm.joint.inputs.register({ key: 'later', dirty, label: 'Later', commit: () => null, focus: vi.fn(), cancel: vi.fn() });
    finish('install');
    expect(await action).toBe(false);
    dirty.value = false;
    const closed = vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon');
    await flushPromises();
    wrapper.unmount();
    finish('install');
    expect(await closed).toBe(false);
    expect(vm.history.canUndo.value).toBe(false);
  });
  it('rejects a changed candidate source and late confirmation after picker cancellation', async () => {
    const { entry, snapshot } = weaponCatalog();
    mocks.choose.mockResolvedValue('install');
    mocks.catalog
      .mockResolvedValueOnce({
        root: snapshot.root,
        coreRoot: null,
        referenceMods: [],
        referenceSettings: snapshot.referenceSettings,
        catalog: { kind: 'weapons', entries: [entry] },
      })
      .mockResolvedValueOnce({
        root: snapshot.root,
        coreRoot: null,
        referenceMods: [],
        referenceSettings: snapshot.referenceSettings,
        catalog: { kind: 'weapons', entries: [{ ...entry, sourceVersion: { ...entry.sourceVersion, fingerprint: 'next' } }] },
      });
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon')).toBe(false);
    let finish!: (value: string) => void;
    mocks.choose.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const action = vm.variant!.installVariantWeapon('variant', 'WS2', 'test_weapon');
    await flushPromises();
    vm.variant!.cancelVariantAction();
    finish('install');
    expect(await action).toBe(false);
    expect(vm.history.canUndo.value).toBe(false);
    wrapper.unmount();
  });
  it('waits for manual missing-ID confirmation inside the active save input finalizer', async () => {
    const { snapshot } = weaponCatalog();
    mocks.choose.mockResolvedValue('install');
    mocks.save.mockImplementation(async () => null);
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    let pending = true;
    vm.joint.inputs.registerFinalizer(async () => {
      if (!pending) return;
      pending = false;
      return vm.variant!.installVariantWeapon('variant', 'WS2', 'missing_weapon', true);
    }, 'manual');
    await vm.joint.saveDraft();
    expect(dialogText(mocks.choose.mock.calls[0]![0])).toContain('武器表中找不到 missing_weapon。');
    expect(mocks.save.mock.calls[0]![0].values.variant.value.weaponGroups).toMatchObject([{ weapons: { WS2: 'missing_weapon' } }]);
    expect(snapshot.root.kind).toBe('variant');
    wrapper.unmount();
  });
  it.each(['replace', 'remove', 'cancel', 'failure'] as const)(
    'handles module reference %s through the existing save switch',
    async (mode) => {
      const baseline = sharedVariant();
      const { vm, wrapper } = editor('variant');
      await vm.initialize();
      const id = mode === 'remove' ? '' : 'replacement';
      mocks.save.mockImplementation(async (draft) => {
        if (mode === 'failure') throw new Error('save failed');
        const next = structuredClone(baseline);
        for (const record of next.records) if (draft.values[record.key]) record.value = structuredClone(draft.values[record.key]);
        mocks.query.mockResolvedValue(next);
        return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: next.root }, value: next } };
      });
      if (mode === 'cancel') {
        await vm.variant!.updateVariant('variant', (data) => ({ ...data, fluxVents: 12 }));
        mocks.choose.mockResolvedValue(null);
      }
      const accepted = await vm.variant!.installVariantModule('variant', 'M', id);
      expect(accepted).toBe(mode === 'replace' || mode === 'remove');
      const modules = jointObject(vm.joint.draftValue.value.variant).modules;
      expect(modules).toEqual(
        mode === 'replace' ? { M: id, N: 'module' } : mode === 'remove' ? { N: 'module' } : { M: 'module', N: 'module' },
      );
      expect(vm.referenceChanging.value).toBe(false);
      expect(vm.variantActionPending.value).toBe(false);
      wrapper.unmount();
    },
  );
  // "Hints 提示" is the fixed bilingual field name, including in warnings about module hulls.
  it('names the exact field when cancelling a module without the MODULE hint', async () => {
    sharedVariant();
    const { vm, wrapper } = editor('variant');
    try {
      await vm.initialize();
      const candidate = variantJointFixture();
      candidate.hull!.hints = [];
      mocks.candidate.mockResolvedValue(candidate);
      mocks.choose.mockResolvedValue(null);
      expect(await vm.variant!.installVariantModule('variant', 'M', 'candidate', true)).toBe(false);
      expect(dialogText(mocks.choose.mock.calls[0]![0])).toContain('Hints 提示中没有 MODULE');
      expect(mocks.save).not.toHaveBeenCalled();
      expect(vm.joint.dirty.value).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
  it.each(['install', null])('confirms a missing module ID and preserves cancellation %s', async (choice) => {
    sharedVariant();
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    mocks.candidate.mockResolvedValue({ ...variantJointFixture(), hull: null });
    mocks.choose.mockResolvedValue(choice);
    if (choice === null) {
      expect(await vm.variant!.installVariantModule('variant', 'M', 'missing', true)).toBe(false);
      expect(mocks.save).not.toHaveBeenCalled();
    } else {
      mocks.save.mockRejectedValueOnce(new Error('expected save failure'));
      expect(await vm.variant!.installVariantModule('variant', 'M', 'missing', true)).toBe(false);
    }
    expect(dialogText(mocks.choose.mock.calls[0]![0])).toMatch(/找不到.*装配.*船体/);
    expect(jointObject(vm.joint.draftValue.value.variant).modules).toEqual({ M: 'module', N: 'module' });
    wrapper.unmount();
  });
  it('commits a pending manual module reference inside the ongoing save once', async () => {
    const baseline = sharedVariant();
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    mocks.candidate.mockResolvedValue({ ...variantJointFixture(), hull: null });
    mocks.choose.mockResolvedValue('install');
    mocks.save.mockImplementation(async (draft) => {
      const next = structuredClone(baseline);
      for (const record of next.records) if (draft.values[record.key]) record.value = structuredClone(draft.values[record.key]);
      return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: next.root }, value: next } };
    });
    let pending = true;
    vm.joint.inputs.registerFinalizer(async () => {
      if (!pending) return;
      pending = false;
      return vm.variant!.installVariantModule('variant', 'M', 'manual_module', true);
    }, 'manual-module');
    await vm.joint.saveDraft();
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.save.mock.calls[0]![0].values.variant.value.modules.M).toBe('manual_module');
    wrapper.unmount();
  });
  function sharedVariant() {
    const snapshot = variantJointFixture(),
      root = snapshot.records.find((record) => record.key === 'variant')!;
    root.value = { state: 'present', value: { ...jointObject(root.value), modules: { M: 'module', N: 'module' } } };
    snapshot.variants.variant!.slots.push({ id: 'M', type: 'STATION_MODULE' }, { id: 'N', type: 'STATION_MODULE' });
    snapshot.variants.variant!.modules = [
      { slotId: 'M', variantKey: 'module' },
      { slotId: 'N', variantKey: 'module' },
    ];
    const target = entityTargetFixture('variant', 'module');
    snapshot.records.push({
      ...structuredClone(root),
      key: 'module',
      target: { kind: 'spec', target },
      source: target.write,
      value: {
        state: 'present',
        value: { variantId: 'module', hullId: 'aurora', fluxVents: 8, fluxCapacitors: 3, hullMods: ['rangefinder'], weaponGroups: [] },
      },
    });
    snapshot.variants.module = { ...structuredClone(snapshot.variants.variant!), variantKey: 'module', modules: [] };
    mocks.query.mockResolvedValue(snapshot);
    mocks.preview.mockImplementation(async (draft) => structuredClone(draft.baseline));
    return snapshot;
  }
  function inheritedVariant(array: boolean) {
    const base = sharedVariant(),
      record = base.records.find((item) => item.key === 'variant')!;
    const modules: JsonValue = array ? [{ M: 'module' }, { N: 'module' }] : { M: 'module', N: 'module' };
    record.composition = {
      excluded: [],
      replace: false,
      layers: [
        {
          source: { ...record.source!, source: 'core' },
          version: record.sourceVersion!,
          replace: false,
          data: { modules, other: { name: 'kept' }, hullMods: ['inherited'] },
        },
      ],
    };
    const local = { ...jointObject(record.value) };
    delete local.modules;
    record.value = { state: 'present', value: local };
    return { base, record, local, modules };
  }
  it.each([false, true])('uses one editable module and one clear history for inherited slots in array=%s', async (array) => {
    const { base, modules } = inheritedVariant(array);
    const { vm, wrapper } = editor('variant');
    try {
      await vm.initialize();
      expect(Object.keys(vm.joint.draftValue.value)).toEqual(['variant', 'module']);
      const panel = vm.panel.value;
      if (panel?.kind !== 'variant') throw Error('Expected a variant');
      expect(panel.variants.map((item) => item.role)).toEqual(['variant', 'variant/M']);
      expect(panel.variants[0]!.modules.map((item) => item.variant.key)).toEqual(['module', 'module']);
      expect(jointObject(vm.joint.draftValue.value.variant)).not.toHaveProperty('modules');
      mocks.choose.mockResolvedValue('strip');
      expect(await vm.variant!.stripVariantBranch('variant')).toBe(true);
      expect(mocks.choose.mock.calls[0]![0].title).toBe('清空这 2 个装配？');
      expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(0);
      const submitted = takeJointReplaceBase(base, vm.joint.draftValue.value);
      expect(submitted.replacePaths).toHaveLength(1);
      expect(jointObject(submitted.values.variant)).toMatchObject({ modules, hullMods: [], other: { name: 'kept' } });
      await vm.undo();
      expect(jointObject(vm.joint.draftValue.value.variant)).not.toHaveProperty('modules');
      expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
      await vm.redo();
      mocks.save.mockImplementationOnce(async () => {
        const next = structuredClone(base);
        for (const record of next.records) if (submitted.values[record.key]) record.value = structuredClone(submitted.values[record.key]!);
        next.records.find((record) => record.key === 'variant')!.composition!.replace = true;
        return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: next.root }, value: next } };
      });
      await vm.joint.saveDraft();
      expect(vm.joint.dirty.value).toBe(false);
      await vm.undo();
      expect(jointObject(vm.joint.draftValue.value.variant)).toMatchObject({
        modules,
        other: { name: 'kept' },
        hullMods: ['inherited', 'rangefinder'],
      });
      expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
      await vm.redo();
      expect(vm.joint.dirty.value).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
  it.each([false, true])('edits, removes and appends inherited module slots in their source shape: array=%s', (array) => {
    const { base, record, local } = inheritedVariant(array);
    const change = (slot: string, id: string) =>
      updateImmersiveField(
        { variant: record.value },
        record,
        { id: 'module', recordKey: 'variant', schema: { key: 'modules', label: 'Module', type: 'string' }, moduleSlot: slot },
        { kind: 'set', value: id },
      );
    const added = change('new', 'extra');
    expect(jointObject(added.variant)).toEqual({ ...local, modules: array ? [{ new: 'extra' }] : { new: 'extra' } });
    const replaced = change('M', 'replacement');
    expect(takeJointReplaceBase(base, replaced).replacePaths).toHaveLength(array ? 1 : 0);
    expect(jointEffectiveObject(base, replaced, 'variant').modules).toEqual(
      array ? [{ M: 'replacement' }, { N: 'module' }] : { M: 'replacement', N: 'module' },
    );
    const removed = change('M', '');
    expect(takeJointReplaceBase(base, removed).replacePaths).toHaveLength(1);
    expect(jointEffectiveObject(base, removed, 'variant')).toMatchObject({
      other: { name: 'kept' },
      modules: array ? [{ N: 'module' }] : { N: 'module' },
    });
    expect(jointObject(record.value)).toEqual(local);
  });
  it('shows the inherited slot before manual replacement and restores its value on cancellation', async () => {
    inheritedVariant(false);
    const { vm, wrapper } = editor('variant');
    try {
      await vm.initialize();
      mocks.candidate.mockResolvedValue({ ...variantJointFixture(), hull: null });
      mocks.choose.mockResolvedValue(null);
      expect(await vm.variant!.installVariantModule('variant', 'M', 'missing', true)).toBe(false);
      expect(dialogText(mocks.choose.mock.calls[0]![0])).toContain('从 module 换为 missing');
      expect(mocks.save).not.toHaveBeenCalled();
      expect(vm.joint.dirty.value).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
  it('confirms the shared branch and records one history action for all records', async () => {
    sharedVariant();
    mocks.choose.mockResolvedValue('strip');
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.stripVariantBranch('variant')).toBe(true);
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { fluxCapacitors: 0, fluxVents: 0 } });
    expect(vm.joint.draftValue.value.module).toMatchObject({ state: 'present', value: { fluxCapacitors: 0, fluxVents: 0, hullMods: [] } });
    const confirmation = mocks.choose.mock.calls[0]![0];
    expect(confirmation.title).toBe('清空这 2 个装配？');
    expect(dialogText(confirmation)).toMatch(/撤销一次.*保存后.*文件/);
    expect(mocks.save).not.toHaveBeenCalled();
    await vm.undo();
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
    expect(jointObject(vm.joint.draftValue.value.variant).fluxCapacitors).toBe(4);
    expect(vm.history.canUndo.value).toBe(false);
    await vm.redo();
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(0);
    wrapper.unmount();
  });
  it('preserves the draft when strip confirmation is cancelled', async () => {
    sharedVariant();
    mocks.choose.mockResolvedValue(null);
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.stripVariantBranch('variant')).toBe(false);
    expect(jointObject(vm.joint.draftValue.value.variant).fluxCapacitors).toBe(4);
    expect(vm.history.canUndo.value).toBe(false);
    wrapper.unmount();
  });
  it('creates explicit Core overrides before clearing and keeps one clearing history action', async () => {
    const snapshot = sharedVariant();
    const core = snapshot.records.find((record) => record.key === 'module')!;
    core.source = { ...core.source!, source: 'core' };
    mocks.choose.mockResolvedValue('strip');
    mocks.save.mockImplementationOnce(async () => {
      const after = structuredClone(snapshot);
      after.records.find((record) => record.key === 'module')!.source = { ...core.source!, source: 'mod' };
      return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: after.root }, value: after } };
    });
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.stripVariantBranch('variant')).toBe(true);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0]![1]).toEqual(['module']);
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(0);
    await vm.undo();
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
    wrapper.unmount();
  });
  it('keeps Core drafts when override creation is cancelled', async () => {
    const snapshot = sharedVariant();
    const core = snapshot.records.find((record) => record.key === 'module')!;
    core.source = { ...core.source!, source: 'core' };
    mocks.save.mockResolvedValueOnce(null);
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.stripVariantBranch('variant')).toBe(false);
    expect(mocks.choose).not.toHaveBeenCalled();
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
    wrapper.unmount();
  });
  it('clears a selected module branch and leaves its parent record intact', async () => {
    sharedVariant();
    mocks.choose.mockResolvedValue('strip');
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    expect(await vm.variant!.stripVariantBranch('module')).toBe(true);
    expect(jointObject(vm.joint.draftValue.value.variant).fluxCapacitors).toBe(4);
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(0);
    wrapper.unmount();
  });
  it('keeps newly typed raw input when confirmation finishes late', async () => {
    sharedVariant();
    let finish!: (value: string) => void;
    mocks.choose.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const action = vm.variant!.stripVariantBranch('variant');
    await flushPromises();
    const raw = ref(true);
    vm.joint.inputs.register({
      key: 'late-raw',
      label: '数值',
      dirty: raw,
      commit: () => null,
      cancel: () => {
        raw.value = false;
      },
      focus: () => {},
    });
    finish('strip');
    expect(await action).toBe(false);
    expect(raw.value).toBe(true);
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
    wrapper.unmount();
  });
  it('treats a second strip as an equal draft and preserves a single undo step', async () => {
    sharedVariant();
    mocks.choose.mockResolvedValue('strip');
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    await vm.variant!.stripVariantBranch('variant');
    await vm.variant!.stripVariantBranch('variant');
    await vm.undo();
    expect(jointObject(vm.joint.draftValue.value.module).fluxVents).toBe(8);
    expect(vm.history.canUndo.value).toBe(false);
    wrapper.unmount();
  });
  it('keeps edits made during confirmation and rejects the captured clearing action', async () => {
    sharedVariant();
    let finish!: (value: string) => void;
    mocks.choose.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const action = vm.variant!.stripVariantBranch('variant');
    await flushPromises();
    await vm.variant!.updateVariant('module', (data) => ({ ...data, displayName: 'Later' }));
    finish('strip');
    expect(await action).toBe(false);
    expect(jointObject(vm.joint.draftValue.value.module)).toMatchObject({ fluxVents: 8, displayName: 'Later' });
    wrapper.unmount();
  });
  it('releases an unmounted strip request and ignores its late confirmation', async () => {
    sharedVariant();
    let finish!: (value: string) => void;
    mocks.choose.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const action = vm.variant!.stripVariantBranch('variant');
    await flushPromises();
    wrapper.unmount();
    expect(await action).toBe(false);
    finish('strip');
    await flushPromises();
    expect(vm.joint.currentTarget.value).toBeNull();
    expect(vm.joint.draftValue.value).toEqual({});
  });
  it('follows module identity with stable fields, dirty data and draft history', async () => {
    const snapshot = variantJointFixture(),
      root = snapshot.records.find((record) => record.key === 'variant')!;
    root.value = { state: 'present', value: { ...jointObject(root.value), modules: [{ M: 'module' }] } };
    const target = entityTargetFixture('variant', 'module');
    snapshot.records.push({
      ...structuredClone(root),
      key: 'module',
      target: { kind: 'spec', target },
      source: target.write,
      value: { state: 'present', value: { variantId: 'module', hullId: 'aurora', displayName: 'Module', fluxVents: 0 } },
    });
    snapshot.variants.variant!.modules = [{ slotId: 'M', variantKey: 'module' }];
    snapshot.variants.module = { ...structuredClone(snapshot.variants.variant!), variantKey: 'module', modules: [] };
    mocks.query.mockResolvedValue(snapshot);
    mocks.preview.mockImplementation(async (draft) => structuredClone(draft.baseline));
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    await vm.variant!.updateVariant('module', (data) => ({ ...data, fluxVents: 7 }));
    const next = structuredClone(snapshot),
      record = next.records.find((item) => item.key === 'module')!;
    record.key = 'next-module';
    record.target = { kind: 'spec', target: entityTargetFixture('variant', 'module_new') };
    record.value = { state: 'present', value: { ...jointObject(record.value), variantId: 'module_new' } };
    next.records.find((item) => item.key === 'variant')!.value = {
      state: 'present',
      value: { ...jointObject(root.value), modules: [{ M: 'module_new' }] },
    };
    next.variants.variant!.modules = [{ slotId: 'M', variantKey: 'next-module' }];
    next.variants['next-module'] = { ...next.variants.module!, variantKey: 'next-module' };
    delete next.variants.module;
    mocks.query.mockResolvedValue(next);
    const receipt = { ...savedWriteFixture(), identityChanges: [{ before: target, after: entityTargetFixture('variant', 'module_new') }] };
    await mocks.listen.mock.calls[0]![0]({ originWindowLabel: 'peer', reason: 'save', sessionId: 's', modRoot: 'M:/mod', result: receipt });
    await flushPromises();
    const confirmation = mocks.choose.mock.lastCall![0];
    expect(confirmation.choices[0]!.label).toBe('保留修改并继续');
    expect(dialogText(confirmation)).toContain('module 改为 module_new');
    expect(dialogText(confirmation)).toContain('撤销记录');
    expect(vm.joint.draftValue.value['next-module']).toMatchObject({ state: 'present', value: { variantId: 'module_new', fluxVents: 7 } });
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { modules: [{ M: 'module_new' }] } });
    expect(vm.panel.value?.kind === 'variant' && vm.panel.value.variants.find((item) => item.key === 'next-module')?.fields[3]?.id).toBe(
      'variant/M/fluxVents',
    );
    await vm.undo();
    expect(vm.joint.draftValue.value['next-module']).toMatchObject({ state: 'present', value: { variantId: 'module_new', fluxVents: 0 } });
    wrapper.unmount();
  });
  function prepareVariant() {
    const snapshot = variantJointFixture();
    mocks.query.mockResolvedValue(snapshot);
    mocks.preview.mockImplementation(async (draft) => structuredClone(draft.baseline));
    return snapshot;
  }
  it('commits the active input before one variant action and preserves draft history', async () => {
    prepareVariant();
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    const inputDirty = ref(true);
    vm.joint.inputs.register({
      key: 'pending-variant',
      label: '名称',
      dirty: inputDirty,
      commit: () => {
        vm.variant!.applyVariantAction('variant', (data) => ({ ...data, displayName: 'Submitted' }));
        inputDirty.value = false;
        return null;
      },
      cancel: () => {},
      focus: () => {},
    });
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, fluxCapacitors: 5 }));
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { displayName: 'Submitted', fluxCapacitors: 5 } });
    await vm.undo();
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { displayName: 'Submitted', fluxCapacitors: 4 } });
    await vm.redo();
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { fluxCapacitors: 5 } });
    wrapper.unmount();
  });
  it('keeps invalid active raw input and its owner when an action is requested', async () => {
    prepareVariant();
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    vm.joint.inputs.register({
      key: 'invalid-variant',
      label: '幅能寄存器',
      dirty: ref(true),
      commit: () => '请输入完整整数',
      cancel: () => {},
      focus: () => {},
    });
    expect(await vm.variant!.updateVariant('variant', (data) => ({ ...data, fluxCapacitors: 9 }))).toBe(false);
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { fluxCapacitors: 4 } });
    expect(vm.joint.inputs.dirty.value).toBe(true);
    expect(mocks.error).toHaveBeenCalled();
    wrapper.unmount();
  });
  it('keeps concurrent post-submit variant fields while accepting the receipt', async () => {
    const snapshot = prepareVariant();
    const { vm, wrapper } = editor('variant');
    await vm.initialize();
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, fluxCapacitors: 5 }));
    let finish!: (value: unknown) => void;
    mocks.save.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const saving = vm.save();
    await flushPromises();
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, displayName: 'Later' }));
    const after = structuredClone(snapshot);
    after.records.find((record) => record.key === 'variant')!.value = {
      state: 'present',
      value: { ...jointObject(snapshot.records.find((record) => record.key === 'variant')!.value), fluxCapacitors: 5 },
    };
    finish({ ...savedWriteFixture(), content: { target: { kind: 'joint', root: after.root }, value: after } });
    await saving;
    expect(vm.joint.draftValue.value.variant).toMatchObject({ state: 'present', value: { displayName: 'Later', fluxCapacitors: 5 } });
    expect(vm.joint.dirty.value).toBe(true);
    wrapper.unmount();
  });
});

describe('wing joint source handoff', () => {
  it.each(['ship', 'variant'] as const)('opens the %s reference after committing active wing input', async (kind) => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    vm.joint.inputs.registerFinalizer(() => {
      const values = vm.joint.draftValue.value;
      vm.joint.setDraft({
        ...values,
        spec: { state: 'present', value: { ...jointObject(values.spec), hullId: 'next_hull' } },
        variant: { state: 'present', value: { ...jointObject(values.variant), hullId: 'fighter_skin' } },
        wing: { state: 'present', value: { ...jointObject(values.wing), variant: 'next_variant' } },
      });
    });
    await vm.wing!.openRelatedEditor(kind);
    expect(mocks.openImmersive).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's',
      modRoot: 'M:/mod',
      kind,
      id: kind === 'ship' ? 'sarissa' : 'next_variant',
    });
    wrapper.unmount();
  });
  it.each([
    ['ship', 'cancel'],
    ['ship', 'release'],
    ['ship', 'target'],
    ['variant', 'cancel'],
    ['variant', 'release'],
    ['variant', 'target'],
  ] as const)('ends a pending %s editor open after %s', async (kind, reason) => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    let finish!: () => void;
    vm.joint.inputs.registerFinalizer(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const opening = vm.wing!.openRelatedEditor(kind);
    await flushPromises();
    if (reason === 'cancel') vm.joint.inputs.cancel();
    else if (reason === 'release') wrapper.unmount();
    else vm.joint.clearTarget();
    finish();
    await opening;
    expect(mocks.openImmersive).not.toHaveBeenCalled();
    if (reason !== 'release') wrapper.unmount();
  });
  it.each(['ship', 'variant'] as const)('reports a %s editor window failure once', async (kind) => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const error = new Error('Window unavailable');
    mocks.openImmersive.mockRejectedValueOnce(error);
    await vm.wing!.openRelatedEditor(kind);
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(error, kind === 'ship' ? '打开舰船沉浸式编辑器失败' : '打开装配沉浸式编辑器失败');
    wrapper.unmount();
  });
  it('creates a missing fighter through the wing action and submits its captured source', async () => {
    const baseline = prepare();
    baseline.records.find((record) => record.key === 'spec')!.value = { state: 'missing' };
    mocks.choose.mockResolvedValueOnce('ship');
    mocks.save.mockResolvedValueOnce(null);
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    await vm.wing!.createMissingSource('spec');
    expect(vm.joint.draftValue.value.spec).toMatchObject({ state: 'present', value: { hullId: 'sarissa', hullSize: 'FIGHTER' } });
    expect(mocks.save.mock.calls[0]![0].values.spec).toEqual(vm.joint.draftValue.value.spec);
    await vm.undo();
    expect(vm.joint.draftValue.value.spec).toEqual({ state: 'missing' });
    wrapper.unmount();
  });
  it('hands a missing hull to a Skin graph using the authoritative wing row', async () => {
    const baseline = prepare();
    baseline.records.find((record) => record.key === 'spec')!.value = { state: 'missing' };
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    mocks.choose.mockImplementationOnce(async (options) => {
      await selectDialogOption(options, '创建方式', 'skin');
      return 'continue';
    });
    const skinGraph = structuredClone(baseline);
    skinGraph.newSources = [{ kind: 'skin', id: 'sarissa' }];
    mocks.query.mockResolvedValueOnce(skinGraph);
    await vm.wing!.createMissingSource('spec');
    expect(mocks.query).toHaveBeenLastCalledWith(baseline.root, 'wing-row', expect.any(AbortSignal), skinGraph.newSources);
    expect(vm.snapshot.value!.newSources).toEqual(skinGraph.newSources);
    expect(vm.selectedStatId.value).toBe('skin-base-reference');
    expect(vm.referenceChanging.value).toBe(false);
    wrapper.unmount();
  });
  it('continues Skin creation using the identity returned by its own dirty save', async () => {
    const baseline = prepare();
    baseline.records.find((record) => record.key === 'spec')!.value = { state: 'missing' };
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'wing') throw new Error('wing fixture');
    void vm.updateField(panel.technical.find((stat) => stat.id === 'num')!.fields[0]!, { kind: 'set', value: 4 });
    const saved = structuredClone(baseline);
    saved.root.id = 'next-wing';
    saved.records.find((record) => record.key === 'wing')!.value = {
      state: 'present',
      value: { id: 'next-wing', num: '4', variant: 'sarissa_Fighter' },
    };
    mocks.choose.mockImplementationOnce(async (options) => {
      await selectDialogOption(options, '创建方式', 'skin');
      return 'continue';
    });
    mocks.save.mockResolvedValueOnce({ ...savedWriteFixture(), content: { target: { kind: 'joint', root: saved.root }, value: saved } });
    const graph = { ...saved, newSources: [{ kind: 'skin' as const, id: 'sarissa' }] };
    mocks.query.mockResolvedValueOnce(graph);
    await vm.wing!.createMissingSource('spec');
    expect(mocks.query).toHaveBeenLastCalledWith(saved.root, 'wing-row', expect.any(AbortSignal), graph.newSources);
    expect(vm.snapshot.value!.newSources).toEqual(graph.newSources);
    expect(vm.selectedStatId.value).toBe('skin-base-reference');
    wrapper.unmount();
  });
  it.each(['external', 'unmount'] as const)('releases a missing-source choice after %s handoff', async (handoff) => {
    const baseline = prepare();
    baseline.records.find((record) => record.key === 'spec')!.value = { state: 'missing' };
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    let finish!: (value: string) => void;
    mocks.choose.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const creating = vm.wing!.createMissingSource('spec');
    await flushPromises();
    if (handoff === 'unmount') wrapper.unmount();
    else {
      mocks.query.mockResolvedValueOnce(wingJointFixture());
      await vm.joint.refreshTarget(vm.joint.currentTarget.value!);
    }
    finish('ship');
    await creating;
    expect(mocks.save).not.toHaveBeenCalled();
    expect(vm.history.canUndo.value).toBe(false);
    if (handoff === 'external') wrapper.unmount();
  });
  it('follows the persisted wing row while preserving dirty values, raw input and undo history', async () => {
    const baseline = prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'wing') throw new Error('wing fixture');
    void vm.updateField(panel.technical.find((stat) => stat.id === 'num')!.fields[0]!, { kind: 'set', value: 4 });
    let raw = '1e';
    const inputDirty = ref(true);
    vm.joint.inputs.register({
      key: 'raw-wing-input',
      label: '结构',
      dirty: inputDirty,
      commit: () => '请输入完整有效数字',
      focus: () => {},
      cancel: () => {
        raw = '';
        inputDirty.value = false;
      },
    });
    const next = structuredClone(baseline);
    next.root.id = 'renamed-wing';
    const row = next.records.find((record) => record.key === 'wing')!;
    row.key = 'next-wing';
    if (row.target.kind === 'csv') row.target.identity.id = 'renamed-wing';
    if (row.value.state === 'present')
      row.value = {
        state: 'present',
        value: { ...(row.value.value as Record<string, JsonValue>), id: 'renamed-wing' },
      };
    next.bindings.csv = 'next-wing';
    mocks.query.mockResolvedValue(next);
    const update = sessionUpdateFixture('s', 'M:/mod');
    update.content.invalidation.paths = ['data/hulls/wing_data.csv'];
    void projectChangeFixture('s', update.content.invalidation);
    await flushPromises();
    expect(vm.joint.currentTarget.value!.id).toBe('renamed-wing');
    expect(vm.joint.draftValue.value['next-wing']).toMatchObject({ state: 'present', value: { id: 'renamed-wing', num: '4' } });
    expect(raw).toBe('1e');
    expect(vm.history.canUndo.value).toBe(true);
    vm.joint.inputs.cancel('raw-wing-input');
    await vm.undo();
    expect(vm.joint.draftValue.value['next-wing']).toMatchObject({ state: 'present', value: { id: 'renamed-wing', num: '3' } });
    wrapper.unmount();
  });
  function prepare() {
    const snapshot = wingJointFixture();
    mocks.query.mockResolvedValue(snapshot);
    mocks.preview.mockImplementation(async (draft) => structuredClone(draft.baseline));
    return snapshot;
  }
  it('edits two title sources as one history action and keeps the wing isolated', async () => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const fields = vm.panel.value!.heading[0]!.fields;
    void vm.updateFields(
      fields.map((field, index) => ({ field, update: { kind: 'set' as const, value: index ? 'New variant' : 'New hull' } })),
    );
    expect(vm.panel.value!.heading[0]!.display).toBe('New hull New variant');
    expect(vm.joint.draftValue.value.wing).toMatchObject({ state: 'present', value: { id: 'sarissa_wing' } });
    await vm.undo();
    expect(vm.panel.value!.heading[0]!.display).toBe('Sarissa Support Fighter');
    expect(vm.history.canUndo.value).toBe(false);
    wrapper.unmount();
  });
  it('keeps the old reference and all source drafts when the save handoff is cancelled', async () => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'wing') throw new Error('wing fixture');
    void vm.updateField(panel.technical.find((stat) => stat.id === 'hitpoints')!.fields[0]!, { kind: 'set', value: 810 });
    mocks.choose.mockResolvedValue(null);
    const changed = vm.updateField(panel.sources[0]!.fields[0]!, { kind: 'set', value: 'other' });
    expect(changed).toBeInstanceOf(Promise);
    await changed;
    expect(vm.joint.draftValue.value.wing).toMatchObject({ state: 'present', value: { variant: 'sarissa_Fighter' } });
    expect(vm.joint.draftValue.value['hull-csv']).toMatchObject({ state: 'present', value: { hitpoints: '810' } });
    expect(vm.referenceChanging.value).toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it('saves the current draft before the reference and then reads the authoritative source graph', async () => {
    const baseline = prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'wing') throw new Error('wing fixture');
    void vm.updateField(panel.technical.find((stat) => stat.id === 'hitpoints')!.fields[0]!, { kind: 'set', value: 810 });
    mocks.choose.mockResolvedValue('save');
    let commit = 0;
    mocks.save.mockImplementation(async (draft) => {
      const actual = structuredClone(baseline);
      for (const record of actual.records) if (draft.values[record.key]) record.value = structuredClone(draft.values[record.key]);
      if (++commit === 1) mocks.query.mockResolvedValue(actual);
      return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: actual.root }, value: actual } };
    });
    await vm.updateFields([{ field: panel.sources[0]!.fields[0]!, update: { kind: 'set', value: 'other' } }]);
    expect(mocks.save).toHaveBeenCalledTimes(2);
    const notice = dialogText(mocks.choose.mock.calls[0]![0]);
    expect(notice).toContain('sarissa_Fighter 改为 other');
    expect(notice).toMatch(/先保存当前修改[\s\S]*再保存新引用/);
    expect(mocks.save.mock.calls[0]![0].values.wing.value.variant).toBe('sarissa_Fighter');
    expect(mocks.save.mock.calls[1]![0].values.wing.value.variant).toBe('other');
    expect(mocks.query).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'wing' }), 'wing-row', expect.any(AbortSignal), []);
    expect(vm.referenceChanging.value).toBe(false);
    wrapper.unmount();
  });
  it('restores the original reference on a pre-commit failure', async () => {
    prepare();
    const { vm, wrapper } = editor('wing');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'wing') throw new Error('wing fixture');
    mocks.save.mockRejectedValueOnce(new Error('version conflict'));
    await vm.updateFields([{ field: panel.sources[0]!.fields[0]!, update: { kind: 'set', value: 'other' } }]);
    expect(vm.joint.draftValue.value.wing).toMatchObject({ state: 'present', value: { variant: 'sarissa_Fighter' } });
    expect(mocks.error).toHaveBeenCalledOnce();
    wrapper.unmount();
  });
});
describe('immersive ship lifecycle and reference channels', () => {
  it.each(['before save', 'during save'] as const)('keeps independently merged fields through undo and redo %s', async (timing) => {
    const { vm, wrapper } = editor();
    try {
      await vm.initialize();
      const name = shipPanel(vm).heading[0]!.fields[0]!;
      const actual = shipJointFixture();
      const row = actual.records.find((record) => record.key === 'csv')!;
      row.value = { state: 'present', value: { ...jointObject(row.value), name: 'Submitted', 'armor rating': '425', extra: 'merged' } };
      const spec = actual.records.find((record) => record.key === 'spec')!;
      spec.value = { state: 'present', value: { ...jointObject(spec.value), other: 'retained' } };
      await vm.updateField(name, { kind: 'set', value: 'Submitted' });
      const editAgain = () => vm.updateField(name, { kind: 'set', value: 'Later' });
      if (timing === 'before save') {
        await editAgain();
        await vm.undo();
      }
      mocks.save.mockImplementationOnce(async () => {
        if (timing === 'during save') await editAgain();
        return { ...savedWriteFixture(), content: { target: { kind: 'joint', root: actual.root }, value: actual } };
      });
      await vm.save();
      await savedContentWorks.at(-1)!.content;
      const check = (expected: string) => {
        expect(jointObject(vm.joint.draftValue.value.csv)).toMatchObject({ name: expected, 'armor rating': '425', extra: 'merged' });
        expect(vm.joint.draftValue.value.spec).toEqual(spec.value);
        expect(vm.joint.dirty.value).toBe(expected !== 'Submitted');
      };
      if (timing === 'during save') {
        check('Later');
        await vm.undo();
      }
      check('Submitted');
      await vm.undo();
      check('Lasher');
      await vm.redo();
      check('Submitted');
      await vm.redo();
      check('Later');
    } finally {
      wrapper.unmount();
    }
  });
  it('retries initialization and refresh failures while preserving the current draft', async () => {
    mocks.query.mockRejectedValueOnce(new Error('Initial unavailable'));
    const { vm, wrapper } = editor();
    await vm.retry();
    expect(vm.errorText.value).toContain('Initial unavailable');
    expect(vm.joint.ready.value).toBe(false);
    await vm.retry();
    expect(vm.errorText.value).toBe('');
    expect(vm.joint.ready.value).toBe(true);
    vm.logSlowPreparation();
    expect(mocks.log).toHaveBeenCalledExactlyOnceWith({
      level: 'warning',
      code: 'immersive.preparation_slow',
      message: 'immersive editor preparation exceeded 12 seconds',
      path: null,
      line: null,
      fields: { sessionId: 's', modRoot: 'M:/mod', kind: 'ship', id: 'lasher', waitMs: '12000', phase: 'read' },
    });
    void vm.updateField(vm.panel.value!.heading[0]!.fields[0]!, { kind: 'set', value: 'Draft name' });
    mocks.query.mockRejectedValueOnce(new Error('Refresh unavailable'));
    await vm.retry();
    expect(vm.errorText.value).toContain('Refresh unavailable');
    expect(vm.panel.value!.heading[0]!.display).toBe('Draft name');
    const next = shipJointFixture();
    next.records[1]!.value = { state: 'present', value: { id: 'lasher', name: 'External name' } };
    mocks.query.mockResolvedValueOnce(next);
    await vm.retry();
    expect(vm.errorText.value).toBe('');
    expect(vm.panel.value!.heading[0]!.display).toBe('Draft name');
    expect(vm.joint.hasPendingExternalValue.value).toBe(true);
    expect(mocks.listen).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
  it('opens the effective weapon and its projectile while retaining the local override', async () => {
    const snapshot = weaponJointFixture();
    const spec = snapshot.records[0]!;
    const inherited = jointObject(spec.value);
    spec.composition = {
      replace: false,
      excluded: [],
      layers: [{ source: { ...spec.source!, source: 'core' }, version: spec.sourceVersion!, data: { ...inherited }, replace: false }],
    };
    spec.value = { state: 'present', value: { size: 'LARGE' } };
    const shot = snapshot.records[3]!;
    shot.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          source: { ...shot.source!, source: 'core' },
          version: shot.sourceVersion!,
          replace: false,
          data: { missileType: 'MIRV', behaviorSpec: { numShots: 2, damage: 22, emp: 0 } },
        },
      ],
    };
    mocks.query.mockResolvedValue(snapshot);
    const { vm, wrapper } = editor('weapon');
    try {
      await vm.initialize();
      const panel = vm.panel.value;
      if (panel?.kind !== 'weapon') throw Error('weapon panel');
      expect(panel.projectileId).toBe('chaingun_shot');
      expect(panel.primary.find((stat) => stat.id === 'damage')!.display).toBe('22 × 2');
      await vm.openPreview!();
      await vm.openProjectile!();
      expect(mocks.openPreview.mock.calls[0]![0].source).toEqual({ kind: 'draft', weapon: { ...inherited, size: 'LARGE' } });
      expect(mocks.openProjectile.mock.calls[0]![0].id).toBe('chaingun_shot');
      expect(vm.joint.draftValue.value.spec).toEqual(spec.value);
      expect(vm.joint.dirty.value).toBe(false);
      expect(mocks.save).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });
  it.each(['openProjectile', 'openPreview'] as const)('opens %s after committing the active weapon input', async (action) => {
    mocks.query.mockResolvedValue(weaponJointFixture());
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    const panel = vm.panel.value;
    if (panel?.kind !== 'weapon') throw new Error('weapon panel');
    const dirty = ref(true);
    vm.joint.inputs.register({
      key: 'projectile-reference',
      label: '弹体引用',
      dirty,
      commit: () => {
        void vm.updateField(panel.projectile!.fields[0]!, { kind: 'set', value: 'new_shot' });
        dirty.value = false;
        return null;
      },
      focus: vi.fn(),
      cancel: vi.fn(),
    });
    await vm[action]!();
    expect(mocks[action]).toHaveBeenCalledExactlyOnceWith(
      action === 'openProjectile'
        ? { sessionId: 's', modRoot: 'M:/mod', id: 'new_shot', starsectorRoot: null }
        : {
            sessionId: 's',
            modRoot: 'M:/mod',
            id: 'chaingun',
            source: { kind: 'draft', weapon: jointObject(vm.joint.draftValue.value.spec) },
          },
    );
    if (action === 'openPreview') {
      const source = mocks.openPreview.mock.calls[0]![0].source;
      if (source.kind !== 'draft' || !isRowData(source.weapon.unknown)) throw new Error('Expected a draft preview object');
      source.weapon.unknown.retained = false;
      expect(jointObject(vm.joint.draftValue.value.spec).unknown).toEqual({ retained: true });
    }
    expect(vm.history.canUndo.value).toBe(true);
    wrapper.unmount();
  });
  it.each([
    ['openProjectile', 'cancel'],
    ['openProjectile', 'release'],
    ['openPreview', 'cancel'],
    ['openPreview', 'release'],
  ] as const)('ends a pending %s after %s', async (action, reason) => {
    mocks.query.mockResolvedValue(weaponJointFixture());
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    let finish!: () => void;
    vm.joint.inputs.registerFinalizer(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const opening = vm[action]!();
    await flushPromises();
    if (reason === 'cancel') vm.joint.inputs.cancel();
    else wrapper.unmount();
    finish();
    await opening;
    expect(mocks[action]).not.toHaveBeenCalled();
    if (reason === 'cancel') wrapper.unmount();
  });
  it.each(['input', 'window'] as const)('reports a preview %s failure once', async (failure) => {
    mocks.query.mockResolvedValue(weaponJointFixture());
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    const error = new Error('Preview unavailable');
    if (failure === 'input') vi.spyOn(vm.joint.inputs, 'commit').mockRejectedValueOnce(error);
    else mocks.openPreview.mockRejectedValueOnce(error);
    await vm.openPreview!();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(error, '打开开火预览失败');
    wrapper.unmount();
  });
  it('keeps the Core pulse source unchanged when the merged override review is cancelled', async () => {
    const snapshot = weaponJointFixture();
    snapshot.records[0]!.source = { ...snapshot.records[0]!.source!, source: 'core' };
    if (snapshot.records[0]!.value.state === 'present')
      snapshot.records[0]!.value.value = { id: 'chaingun', specClass: 'pulse', custom: 'retained' };
    mocks.query.mockResolvedValue(snapshot);
    mocks.save.mockResolvedValueOnce(null);
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    await vm.createOverrides();
    expect(mocks.save.mock.lastCall![0].values.spec).toMatchObject({ value: { specClass: 'pulse' } });
    expect(vm.joint.draftValue.value.spec).toMatchObject({ state: 'present', value: { specClass: 'pulse', custom: 'retained' } });
    expect(vm.joint.dirty.value).toBe(false);
    wrapper.unmount();
  });
  it('submits the captured pulse source to the merged review and accepts its corrected baseline', async () => {
    const snapshot = weaponJointFixture();
    snapshot.records[0]!.source = { ...snapshot.records[0]!.source!, source: 'core' };
    if (snapshot.records[0]!.value.state === 'present')
      snapshot.records[0]!.value.value = { id: 'chaingun', specClass: 'pulse', custom: 'retained' };
    mocks.query.mockResolvedValue(snapshot);
    mocks.choose.mockResolvedValue('beam');
    const actual = weaponJointFixture();
    actual.records[0]!.value = {
      state: 'present',
      value: { id: 'chaingun', specClass: 'beam', custom: 'retained', textureType: 'SMOOTH' },
    };
    mocks.save.mockResolvedValue({ ...savedWriteFixture(), content: { target: { kind: 'joint', root: actual.root }, value: actual } });
    mocks.preview.mockResolvedValue(actual);
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    await vm.createOverrides();
    expect(mocks.save.mock.calls[0]![0].values.spec).toMatchObject({
      state: 'present',
      value: { specClass: 'pulse', custom: 'retained' },
    });
    expect(mocks.save.mock.calls[0]![1]).toEqual(['spec']);
    expect(vm.joint.draftValue.value.spec).toEqual(actual.records[0]!.value);
    expect(vm.joint.dirty.value).toBe(false);
    wrapper.unmount();
  });
  it('submits a weapon parameter batch as one history action and preserves branch fields', async () => {
    mocks.query.mockResolvedValue(weaponJointFixture());
    const { vm, wrapper } = editor('weapon');
    await vm.initialize();
    await flushPromises();
    const panel = vm.panel.value;
    if (panel?.kind !== 'weapon') throw new Error('weapon panel');
    const fields = panel.primary.find((stat) => stat.id === 'dps')!.fields;
    void vm.updateFields([
      { field: fields.find((field) => field.schema.key === 'damage/shot')!, update: { kind: 'set', value: 90 } },
      { field: fields.find((field) => field.schema.key === 'chargedown')!, update: { kind: 'set', value: 0.3 } },
    ]);
    expect(vm.joint.draftValue.value.csv).toMatchObject({ state: 'present', value: { 'damage/shot': '90', chargedown: '0.3' } });
    await vm.undo();
    expect(vm.joint.draftValue.value.csv).toMatchObject({ state: 'present', value: { 'damage/shot': '75', chargedown: '0.15' } });
    expect(vm.history.canUndo.value).toBe(false);
    void vm.updateField(panel.branch.fields[0]!, { kind: 'set', value: 'beam' });
    expect(vm.joint.draftValue.value.spec).toMatchObject({
      state: 'present',
      value: { specClass: 'beam', textureType: 'SMOOTH', unknown: { retained: true } },
    });
    await vm.undo();
    expect(vm.joint.draftValue.value.spec).toMatchObject({ state: 'present', value: { specClass: 'projectile' } });
    wrapper.unmount();
  });
  it('follows a rename during initial loading through the authoritative CSV row and ignores the old result', async () => {
    const { vm, wrapper } = editor();
    let finish!: (snapshot: JointEditSnapshot) => void;
    mocks.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const opening = vm.initialize();
    await flushPromises();
    expect(vm.snapshot.value).toBeNull();
    const before = shipJointFixture().records[0]!;
    if (before.target.kind !== 'spec') throw new Error('spec fixture');
    const after = {
      ...before.target.target,
      id: 'renamed',
      linkedRecord: { kind: 'csv' as const, table: 'ships' as const, rowKey: 'stable-row' },
    };
    const next = shipJointFixture();
    next.root.id = 'renamed';
    next.records[0]!.target = { kind: 'spec', target: after };
    next.records[0]!.value = { state: 'present', value: { hullId: 'renamed', hullSize: 'FRIGATE' } };
    mocks.query.mockResolvedValue(next);
    const handler = mocks.listen.mock.calls[0]![0] as (event: CommittedWriteEvent) => Promise<void>;
    await handler({
      originWindowLabel: 'peer',
      reason: 'save',
      sessionId: 's',
      modRoot: 'M:/mod',
      result: { ...savedWriteFixture(), identityChanges: [{ before: before.target.target, after }] },
    });
    await opening;
    expect(vm.joint.currentTarget.value!.id).toBe('renamed');
    expect(vm.joint.ready.value).toBe(true);
    finish(shipJointFixture());
    await flushPromises();
    expect(vm.joint.currentTarget.value!.id).toBe('renamed');
    wrapper.unmount();
  });
  it('rereads associations once when actual saved references differ from the accepted draft projection', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    const preview = shipJointFixture();
    preview.records.find((record) => record.key === 'system-csv')!.value = {
      state: 'present',
      value: { id: 'ammofeed', name: 'Selected system' },
    };
    mocks.preview.mockResolvedValue(preview);
    void vm.updateField(shipPanel(vm).system.fields[0]!, { kind: 'set', value: 'next' });
    await flushPromises();
    expect(shipPanel(vm).system.display).toBe('Selected system');
    const actual = shipJointFixture();
    actual.records[1]!.value = { state: 'present', value: { 'system id': 'next', id: 'lasher', name: 'Lasher' } };
    mocks.save.mockResolvedValue({ ...savedWriteFixture(), content: { target: { kind: 'joint', root: actual.root }, value: actual } });
    let finish!: (snapshot: JointEditSnapshot) => void;
    mocks.preview.mockImplementationOnce(
      () =>
        new Promise<JointEditSnapshot>((resolve) => {
          finish = resolve;
        }),
    );
    let settled = false;
    const saving = vm.save().then(() => {
      settled = true;
    });
    await flushPromises();
    expect(settled).toBe(true);
    finish(preview);
    await saving;
    await savedContentWorks.at(-1)!.content;
    await flushPromises();
    expect(mocks.preview).toHaveBeenCalledTimes(2);
    expect(shipPanel(vm).system.display).toBe('Selected system');
    expect(mocks.error).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it('accepts a complete save with unchanged references without another projection read', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    const actual = shipJointFixture();
    mocks.save.mockResolvedValue({ ...savedWriteFixture(), content: { target: { kind: 'joint', root: actual.root }, value: actual } });
    mocks.preview.mockClear();
    await vm.save();
    await flushPromises();
    expect(mocks.preview).toHaveBeenCalledTimes(0);
    wrapper.unmount();
  });
  it('keeps the old identity when native retarget fails and follows on retry with the draft history intact', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    void vm.updateField(vm.panel.value!.heading[0]!.fields[0]!, { kind: 'set', value: 'My name' });
    const before = shipJointFixture().records[0]!;
    if (before.target.kind !== 'spec') throw new Error('spec fixture');
    const after = { ...before.target.target, id: 'renamed' };
    const next = shipJointFixture();
    next.root.id = 'renamed';
    next.records[0]!.target = { kind: 'spec', target: after };
    next.records[0]!.value = { state: 'present', value: { hullId: 'renamed', hullSize: 'FRIGATE' } };
    const event: CommittedWriteEvent = {
      originWindowLabel: 'peer',
      reason: 'save',
      sessionId: 's',
      modRoot: 'M:/mod',
      result: { ...savedWriteFixture(), identityChanges: [{ before: before.target.target, after }] },
    };
    const handler = mocks.listen.mock.calls[0]![0] as (event: CommittedWriteEvent) => Promise<void>;
    mocks.query.mockResolvedValue(next);
    mocks.retarget.mockRejectedValueOnce(new Error('native retarget'));
    await expect(handler(event)).rejects.toThrow('native retarget');
    const notice = dialogText(mocks.choose.mock.lastCall![0]);
    expect(notice).toContain('lasher 改为 renamed');
    expect(notice.split(after.write.path)).toHaveLength(2);
    expect(vm.joint.currentTarget.value!.id).toBe('lasher');
    await handler(event);
    expect(vm.joint.currentTarget.value!.id).toBe('renamed');
    expect(vm.panel.value!.heading[0]!.display).toBe('My name');
    expect(vm.history.canUndo.value).toBe(true);
    await vm.undo();
    expect(vm.panel.value!.heading[0]!.display).toBe('Lasher');
    expect(vm.joint.draftValue.value.spec).toMatchObject({ state: 'present', value: { hullId: 'renamed' } });
    wrapper.unmount();
  });
  it('keeps the initialized listener and releases it on unmount', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await vm.initialize();
    expect(mocks.stop).toHaveBeenCalledTimes(0);
    wrapper.unmount();
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.invalidations).toHaveLength(0);
  });
  it('keeps associated sources readonly and records numeric field history without rereading references', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    expect(Object.keys(vm.joint.draftValue.value)).toEqual(['spec', 'csv', 'description']);
    const field = shipPanel(vm).combat.find((stat) => stat.id === 'hitpoints')!.fields[0]!;
    void vm.updateField(field, { kind: 'set', value: 1800 });
    await flushPromises();
    expect(shipPanel(vm).combat.find((stat) => stat.id === 'hitpoints')!.display).toBe('1800');
    expect(vm.history.canUndo.value).toBe(true);
    expect(mocks.preview).not.toHaveBeenCalled();
    await vm.undo();
    expect(shipPanel(vm).combat.find((stat) => stat.id === 'hitpoints')!.display).toBe('1750');
    wrapper.unmount();
  });
  it('revokes the old reference read and admits only the latest system projection', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    let finish!: (value: JointEditSnapshot) => void;
    mocks.preview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const field = shipPanel(vm).system.fields[0]!;
    void vm.updateField(field, { kind: 'set', value: 'first' });
    await flushPromises();
    const firstSignal = mocks.preview.mock.calls[0]![1] as AbortSignal;
    const latest = shipJointFixture();
    latest.records.find((record) => record.key === 'system-csv')!.value = {
      state: 'present',
      value: { id: 'ammofeed', name: 'Latest system' },
    };
    mocks.preview.mockResolvedValueOnce(latest);
    void vm.updateField(field, { kind: 'set', value: 'second' });
    await flushPromises();
    expect(firstSignal.aborted).toBe(true);
    expect(shipPanel(vm).system.display).toBe('Latest system');
    finish(shipJointFixture());
    await flushPromises();
    expect(shipPanel(vm).system.display).toBe('Latest system');
    expect(mocks.error).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it('clears the session and refuses a late association after session release', async () => {
    const { vm, wrapper } = editor();
    await vm.initialize();
    await flushPromises();
    let finish!: (value: JointEditSnapshot) => void;
    mocks.preview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    void vm.updateField(shipPanel(vm).system.fields[0]!, { kind: 'set', value: 'next' });
    await flushPromises();
    closeProjectChangeFixture('s');
    expect(vm.joint.currentTarget.value).toBeNull();
    expect(vm.panel.value).toBeNull();
    expect(vm.errorText.value).toBe('这个 Mod 已关闭，请在主窗口重新打开');
    finish(shipJointFixture());
    await flushPromises();
    expect(vm.panel.value).toBeNull();
    wrapper.unmount();
  });
});

describe('immersive problem presentation', () => {
  it.each(JOINT_EDIT_KINDS)('filters %s table rows without extra reads', async (kind) => {
    const snapshot =
      kind === 'weapon'
        ? weaponJointFixture()
        : kind === 'wing'
          ? wingJointFixture()
          : kind === 'variant'
            ? variantJointFixture()
            : shipJointFixture();
    snapshot.root.kind = kind;
    const row = snapshot.records.find((record) => record.target.kind === 'csv')!;
    const issue = {
      severity: 'warning' as const,
      code: 'fixture.warning',
      path: row.key,
      message: 'Used component',
      location: {
        path: row.source!.path,
        rowKey: row.target.kind === 'csv' ? row.target.rowKey : '',
        field: 'id',
        line: null,
        column: null,
      },
    };
    mocks.query.mockResolvedValue(snapshot);
    mocks.validate.mockResolvedValue([issue, { ...issue, message: 'Another row', location: { ...issue.location, rowKey: 'other-row' } }]);
    let vm!: ReturnType<typeof useImmersiveEditorViewModel>;
    const wrapper = mount({
      setup() {
        vm = useImmersiveEditorViewModel(snapshot.root);
        return () => null;
      },
    });
    try {
      await vm.initialize();
      await flushPromises();
      const reads = [mocks.query.mock.calls.length, mocks.preview.mock.calls.length, mocks.validate.mock.calls.length];
      expect(vm.visibleProblems.value).toEqual([issue]);
      const current = vm.visibleProblems.value;
      for (let i = 0; i < 10; i++) expect(vm.visibleProblems.value).toBe(current);
      expect([mocks.query.mock.calls.length, mocks.preview.mock.calls.length, mocks.validate.mock.calls.length]).toEqual(reads);
    } finally {
      wrapper.unmount();
    }
  });
  it('shows a complete save failure once and closes its owned problems', async () => {
    const { AppError } = await import('@/shared/lib/errors');
    const issue = {
      severity: 'error' as const,
      code: 'csv.value_invalid',
      path: 'other-row/OPs',
      message: 'Invalid cost',
      location: { path: 'M:/mod/data/hulls/ship_data.csv', rowKey: 'other-row', field: 'OPs', line: null, column: null },
    };
    const failure = new AppError('Save check', { action: 'joint-validation', issues: [issue] });
    mocks.save.mockRejectedValueOnce(failure);
    let close!: (value: string | null) => void;
    mocks.choose.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          close = resolve;
        }),
    );
    const { vm, wrapper } = editor();
    try {
      await vm.initialize();
      await vm.save();
      await flushPromises();
      expect(vm.joint.saveProblems.value).toEqual([issue]);
      const options = mocks.choose.mock.calls[0]![0];
      expect(options.title).toBe('保存检查');
      const text = dialogText(options);
      expect(text).toContain('other-row');
      expect(text).toContain('OPs');
      expect(text).toContain(issue.location.path);
      expect(mocks.choose).toHaveBeenCalledTimes(1);
      expect(mocks.error).not.toHaveBeenCalled();
      expect(mocks.log).toHaveBeenCalledTimes(1);
      close(null);
      await flushPromises();
      expect(vm.joint.saveProblems.value).toEqual([]);
    } finally {
      close?.(null);
      wrapper.unmount();
      await flushPromises();
    }
  });
});

it('admits problem membership with the accepted graph and restores it through undo and redo', async () => {
  const baseline = variantJointFixture(),
    changed = structuredClone(baseline);
  const oldRow = baseline.records.find((record) => record.key === 'mod')!;
  const nextRow = structuredClone(oldRow);
  nextRow.key = 'new-mod';
  if (nextRow.target.kind !== 'csv') throw new Error('Hullmod fixture');
  nextRow.target.identity.id = 'new-mod';
  nextRow.target.rowKey = 'new-mod-row';
  nextRow.value = { state: 'present', value: { id: 'new-mod', name: 'New module', cost_cruiser: '2' } };
  changed.records.push(nextRow);
  changed.records.find((record) => record.key === 'variant')!.value = {
    state: 'present',
    value: { ...jointObject(baseline.records.find((record) => record.key === 'variant')!.value), hullMods: ['new-mod'] },
  };
  const issues = [oldRow, nextRow].map((record) => ({
    severity: 'warning' as const,
    code: 'fixture.mod',
    path: record.key,
    message: record.key,
    location: {
      path: record.source!.path,
      rowKey: record.target.kind === 'csv' ? record.target.rowKey : '',
      field: 'id',
      line: null,
      column: null,
    },
  }));
  mocks.query.mockResolvedValue(baseline);
  mocks.validate.mockResolvedValue(issues);
  let finish!: (value: JointEditSnapshot) => void;
  mocks.preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { vm, wrapper } = editor('variant');
  try {
    await vm.initialize();
    await flushPromises();
    expect(vm.visibleProblems.value.map((issue) => issue.message)).toEqual(['mod']);
    await vm.variant!.updateVariant('variant', (data) => ({ ...data, hullMods: ['new-mod'] }));
    await flushPromises();
    expect(vm.visibleProblems.value.map((issue) => issue.message)).toEqual(['mod']);
    finish(changed);
    await flushPromises();
    expect(vm.visibleProblems.value.map((issue) => issue.message)).toEqual(['new-mod']);
    await vm.undo();
    await flushPromises();
    expect(vm.visibleProblems.value.map((issue) => issue.message)).toEqual(['mod']);
    mocks.preview.mockResolvedValueOnce(changed);
    await vm.redo();
    await flushPromises();
    expect(vm.visibleProblems.value.map((issue) => issue.message)).toEqual(['new-mod']);
    expect(mocks.preview).toHaveBeenCalledTimes(2);
  } finally {
    finish?.(changed);
    wrapper.unmount();
    await flushPromises();
  }
});
