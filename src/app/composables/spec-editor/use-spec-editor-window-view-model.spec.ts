import { SPEC_EDITOR_KINDS } from '@/shared/types';
import { jsonFileFixture } from '@/test/fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import { requireRowData } from '@/shared/lib/row-data';
import type { JsonFileContent } from '@/shared/types';
import SchemaReferenceInput from '@/app/components/field-editor/SchemaReferenceInput.vue';
import SchemaValueInput from '@/app/components/field-editor/SchemaValueInput.vue';
import type * as SpecEditorServiceModule from '@/services/spec-editor.service';
import type * as SpecEditorIdentityModule from '@/orchestrators/spec-editor-identity.orchestrator';
import { dialogText, selectDialogOption } from '@/test/unit/dialog-text';
import { retargetEntityWindow } from '@/orchestrators/spec-editor-identity.orchestrator';
import { releaseNativeWindowTargets, reserveNativeWindowTargets } from '@/services/window.service';
import { savedWriteFixture, sessionUpdateFixture } from '@/test/fixtures/write-result';
import { projectChangeFixture, savedContentWorks } from '@/test/unit/project-changes';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { h, computed, effectScope } from 'vue';
import { useSpecEditorDraftImages } from './use-spec-editor-draft-images';
import { useSpecWeaponEditorDependencies } from './weapon/use-spec-weapon-editor-dependencies';
import { specEditorDefinitions } from '../spec-editor-assembly';
import { createPinia, setActivePinia } from 'pinia';
import SpecShipEditor from '@/app/components/spec-editor/ship/SpecShipEditor.vue';
import SpecWeaponEditor from '@/app/components/spec-editor/weapon/SpecWeaponEditor.vue';
import SpecProjectileEditor from '@/app/components/spec-editor/projectile/SpecProjectileEditor.vue';
import SpecSystemEditor from '@/app/components/spec-editor/system/SpecSystemEditor.vue';
import { provideSpecEditorContext } from './spec-schema-context';
import { provideFieldInputs } from '@/shared/runtime/field-inputs';
import { installCanvas2DStub } from '@/test/unit/canvas-stub';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { editorUiStubs } from '@/test/unit/ui-stubs';

import type { SpecEditorData, SpecEditorKind, WriteResult, RowData, EntityEditTarget } from '@/shared/types/index';
import * as projectSync from '@/orchestrators/project-sync.orchestrator';
import * as sourceOptions from '@/services/source-catalog.service';
import { committedChangeFixture, dispatchProjectChangeFixture } from '@/test/unit/project-changes';

vi.mock('@/services/window.service', () => ({
  reserveNativeWindowTargets: vi.fn(async () => 'spec-operation'),
  releaseNativeWindowTargets: vi.fn(async () => {}),
}));
const mocks = vi.hoisted(() => ({
  identityHandler: null as null | ((event: CommittedWriteEvent) => Promise<void>),
  querySpecEditorData: vi.fn(),
  saveSpecEditorSpec: vi.fn<typeof SpecEditorServiceModule.saveSpecEditorSpec>(),
  loadSpecEditorImport: vi.fn<typeof SpecEditorServiceModule.loadSpecEditorImport>(),
  refreshBundleResources: vi.fn(),
  queryDraftEditorImages: vi.fn(),
  publishCommittedWrite: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  pickEditorSpecFile: vi.fn(async () => null as string | null),
  closeCurrentWindow: vi.fn(async () => {}),
  feedback: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    confirmDanger: vi.fn<AppFeedback['confirmDanger']>(),
    confirmWarning: vi.fn<AppFeedback['confirmWarning']>(),
    choose: vi.fn<AppFeedback['choose']>(async () => null),
  },
}));

vi.mock('@/services/spec-editor.service', () => ({
  loadSpecEditorImport: mocks.loadSpecEditorImport,
  saveSpecEditorSpec: mocks.saveSpecEditorSpec,
  querySpecEditorIdentityIntent: async (_session: string, source: EntityEditTarget, draft: RowData) => {
    const nextId = String(draft.hullId ?? draft.id ?? source.id);
    const nextWrite = nextId === source.id ? source.write : entityTargetFixture(source.kind, nextId).write;
    return {
      source,
      nextId,
      nextWrite,
      destinationVersion: { path: nextWrite.path, fingerprint: 'destination' },
      filenameTaken: nextId === 'occupied',
    };
  },
}));
vi.mock('@/services/engine-assets.service', () => ({
  queryEngineRenderAssets: async () => ({ styles: { LOW_TECH: {} }, versions: [], resources: {} }),
  hasEngineAssetsInvalidation: () => false,
}));
vi.mock('@/services/spec-ship-editor.service', () => ({
  querySpecShipEditorData: vi.fn(),
  querySpecShipEditorImages: (session: string, id: string, draft: RowData, signal: AbortSignal) =>
    mocks.queryDraftEditorImages(session, 'ship', id, draft, signal),
}));
vi.mock('@/services/spec-system-editor.service', () => ({ querySpecSystemEditorData: vi.fn() }));
vi.mock('@/services/spec-weapon-editor.service', () => ({
  querySpecWeaponEditorData: vi.fn(),
  querySpecWeaponEditorImages: (session: string, id: string, draft: RowData, signal: AbortSignal) =>
    mocks.queryDraftEditorImages(session, 'weapon', id, draft, signal),
}));
vi.mock('@/services/spec-projectile-editor.service', () => ({ querySpecProjectileEditorData: vi.fn() }));
vi.mock('@/orchestrators/spec-editor-identity.orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof SpecEditorIdentityModule>()),
  retargetEntityWindow: vi.fn(async () => {}),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  beginSavedWrite: (await import('@/test/unit/project-changes')).withSavedCompletion((value) => {
    return mocks.publishCommittedWrite('M:/mod', value, 's1');
  }),
  publishCommittedWrite: mocks.publishCommittedWrite,
  listenSavedIdentity: vi.fn(async (handler) => {
    mocks.identityHandler = handler;
    return () => {};
  }),
}));

vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => mocks.feedback,
}));

vi.mock('@/shared/runtime/dialog.runtime', () => ({
  pickEditorSpecFile: mocks.pickEditorSpecFile,
  pickImageFileDialog: vi.fn(async () => null),
  pickFileDialog: vi.fn(async () => null),
}));

vi.mock('@/windows/current.window', () => ({
  closeCurrentWindow: mocks.closeCurrentWindow,
}));

import { useSpecEditorWindowViewModel } from './use-spec-editor-window-view-model';
import { createShipSpec, createSystemSpec } from '@/domain/entity-write/spec-construction';
import { createWeaponSpec } from '@/domain/entity-write/spec-construction';
import { createProjectileSpec } from '@/domain/entity-write/spec-construction';
import { formatError } from '@/shared/lib/errors';
import { useSaveCommandStore } from '@/stores/save-command.store';
import type { AppFeedback, CommittedWriteEvent } from '@/shared/types/index';

type SpecFixture<K extends SpecEditorKind = SpecEditorKind> = Omit<SpecEditorData<K>, 'document'>;
function submittedSpec(): RowData {
  return requireRowData(projectJsonValue(mocks.saveSpecEditorSpec.mock.lastCall![0].document.content), 'spec fixture');
}
function shipBundleFixture(isNew = false): SpecFixture<'ship'> {
  return {
    baseVersions: [],
    target: entityTargetFixture('ship', 'XY', isNew ? 'create' : 'existing'),
    kind: 'ship',
    spec: { hullId: 'XY', hullName: 'Test Ship' },
    isNew,
  };
}

function writeResultFixture(refreshedEntity: RowData = { hullId: 'XY' }): WriteResult<JsonFileContent> {
  return {
    ...savedWriteFixture(),
    sessionUpdates: [sessionUpdateFixture('s1', 'M:/mod')],
    baseVersions: [{ path: 'M:/mod/data/hulls/XY.ship', fingerprint: 'saved' }],
    identityChanges: [{ before: entityTargetFixture('ship', 'XY'), after: entityTargetFixture('ship', 'XY') }],
    content: { target: { kind: 'spec', target: entityTargetFixture('ship', 'XY') }, value: jsonFileFixture(refreshedEntity) },
  };
}

function savedSpecChange(event: {
  kind: SpecEditorKind;
  sessionId: string;
  modRoot: string;
  id: string;
  spec: RowData;
  writeResult?: WriteResult<JsonFileContent>;
}) {
  const target = entityTargetFixture(event.kind, event.id, 'existing', event.modRoot);
  const result = {
    ...(event.writeResult ?? writeResultFixture()),
    content: { target: { kind: 'spec' as const, target }, value: jsonFileFixture(event.spec) },
    baseVersions: event.writeResult?.baseVersions.length
      ? event.writeResult.baseVersions
      : [{ path: target.write.path, fingerprint: 'saved' }],
  };
  return dispatchProjectChangeFixture(committedChangeFixture(result, event.sessionId, event.modRoot));
}
const releases: Array<() => void> = [];
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.queryDraftEditorImages.mockImplementation(async (_session: string, kind: string, _id: string, draft: RowData) => {
    const field = kind === 'ship' ? 'spriteName' : 'turretSprite';
    const path = draft[field];
    return {
      resourceRefs: path ? [{ source: 'mod', ownerKind: kind, ownerId: 'XY', key: kind === 'ship' ? 'sprite' : field, relPath: path }] : [],
      spriteData: kind === 'ship' ? (path ?? '') : path ? { [field]: path } : {},
    };
  });
});
afterEach(() => {
  releases.splice(0).forEach((dispose) => dispose());
});

function createViewModel(kind: SpecEditorKind = 'ship', validate = false) {
  const scope = effectScope();
  const result = scope.run(() => {
    const definition = specEditorDefinitions[kind];
    const vm = useSpecEditorWindowViewModel(
      { sessionId: 's1', modRoot: 'M:/mod', id: 'XY', kind },
      {
        ...definition,
        validate: validate ? definition.validate : undefined,
        read: async (session, id, signal) => {
          const data: SpecFixture = await mocks.querySpecEditorData(session, kind, id, signal);
          return { ...data, document: data.isNew ? null : jsonFileFixture(data.spec) };
        },
      },
    );
    const images =
      kind === 'ship'
        ? useSpecEditorDraftImages<string>({
            target: vm.currentTarget,
            draft: vm.draftValue,
            context: vm.editContext,
            fields: ['spriteName'],
            query: (session, id, draft, signal) => mocks.queryDraftEditorImages(session, kind, id, draft, signal),
          })
        : null;
    const weapon =
      kind === 'weapon'
        ? useSpecWeaponEditorDependencies({ target: vm.currentTarget, draft: vm.draftValue, context: vm.editContext })
        : null;
    return {
      ...vm,
      spriteData: computed<string | Record<string, string>>(() => images?.value.value?.spriteData ?? weapon?.spriteData.value ?? {}),
      imageRefs: computed(() => images?.value.value?.resourceRefs ?? []),
      disposeEditorWindow: () => {
        weapon?.dispose();
        images?.dispose();
        vm.disposeEditorWindow();
        scope.stop();
      },
    };
  })!;
  releases.push(result.disposeEditorWindow);
  return result;
}
async function initializedViewModel(kind: SpecEditorKind = 'ship', bundle: SpecFixture = shipBundleFixture()) {
  mocks.querySpecEditorData.mockResolvedValue(bundle);
  const viewModel = createViewModel(kind);
  await viewModel.initializeEditorWindow();
  await vi.waitFor(() => expect(viewModel.editorData.value).not.toBeNull());
  return viewModel;
}

function mountSpecEditor(kind: SpecEditorKind, vm: ReturnType<typeof createViewModel>) {
  const wrapper = mount(
    {
      setup() {
        provideFieldInputs(vm.inputs);
        provideSpecEditorContext(vm.schemaRuntimeContext, vm.actionHistory);
        return () => {
          const common = {
              modRoot: 'M:/mod',
              sessionId: 's1',
              editContext: vm.editContext.value,
              dirty: vm.draftDirty.value,
              canSave: vm.canSaveSpec.value,
              saving: vm.draftSaving.value,
              externalUpdateNotice: vm.externalUpdateNotice.value,
              onDraftChanged: vm.updateEditorDraft,
              onResetRequested: vm.resetDraft,
            },
            spec = vm.editorData.value!.spec;
          if (kind === 'ship') return h(SpecShipEditor, { ...common, hullId: 'XY', ship: spec });
          if (kind === 'weapon') return h(SpecWeaponEditor, { ...common, weaponId: 'XY', weapon: spec });
          if (kind === 'projectile') return h(SpecProjectileEditor, { ...common, projectileId: 'XY', projectile: spec });
          return h(SpecSystemEditor, { ...common, systemId: 'XY', system: spec });
        };
      },
    },
    { global: { stubs: editorUiStubs }, attachTo: document.body },
  );
  Object.assign(wrapper.get('.editor-scroll').element, { getAnimations: () => [], scrollTo: vi.fn() });
  return wrapper;
}

describe('specification action history', () => {
  it.each(['bounds', 'bay', 'slot', 'turret', 'hardpoint'] as const)(
    'completes only the trailing %s Y on commit and undoes it',
    async (field) => {
      vi.clearAllMocks();
      installCanvas2DStub();
      const sourceQuery = vi.spyOn(sourceOptions, 'querySourceOptionCatalog').mockResolvedValue([]);
      const weapon = field === 'turret' || field === 'hardpoint';
      const kind = weapon ? 'weapon' : 'ship';
      const key = weapon ? field + 'Offsets' : field === 'bounds' ? 'bounds' : 'weaponSlots[0].locations';
      const section = weapon ? field + 'Barrels' : field === 'bounds' ? 'bounds' : field === 'bay' ? 'launchBays' : 'weapons';
      const coords = [1, 2, 17.25];
      const spec: RowData = {
        ...(weapon ? createWeaponSpec('XY', 'projectile') : createShipSpec('XY')),
        spriteName: 'graphics/sample.png',
        moduleAnchor: [0, 0],
        turretSprite: 'sample.png',
        hardpointSprite: 'sample.png',
        ...(weapon || field === 'bounds'
          ? { [key]: coords }
          : {
              weaponSlots: [
                {
                  id: 'SHIP',
                  type: field === 'bay' ? 'LAUNCH_BAY' : 'BALLISTIC',
                  size: 'LARGE',
                  mount: 'HIDDEN',
                  angle: 0,
                  arc: 360,
                  locations: coords,
                },
              ],
            }),
      };
      const vm = await initializedViewModel(kind, { kind, target: entityTargetFixture(kind, 'XY'), spec, baseVersions: [], isNew: false });
      const wrapper = mountSpecEditor(kind, vm);
      try {
        const doc = vm.schemaRuntimeContext.value!.document!;
        const start = doc.root;
        const group = wrapper.get(`[data-name="${section}"]`);
        if (field === 'bay' || field === 'slot') {
          await group.get('.item-list-button').trigger('click');
          await flushPromises();
        }
        const place = `[data-field-path="${key}"]`;
        const row = group.get(place);
        expect(row.text()).toContain('17.25');
        const input = row.get('input');
        // setValue dispatches change too, which commits the field after each partial number.
        const type = async (text: string) => {
          input.element.value = text;
          await input.trigger('input');
          expect(doc.root).toBe(start);
        };
        await type('-');
        expect(vm.inputs.errors.value.length).toBeGreaterThan(0);
        await type('-12');
        await type('-12.75');
        if (field === 'bay') await input.trigger('change');
        else if (field === 'turret') await input.trigger('blur');
        else await vm.commitInputs();
        await flushPromises();
        const path = weapon || field === 'bounds' ? [key] : ['weaponSlots', '0', 'locations'];
        expect(doc.node([...path, '2']).source).toEqual([...path, '2']);
        expect(doc.node([...path, '3']).source).toBeNull();
        const data = vm.draftValue.value;
        expect(weapon || field === 'bounds' ? data[key] : (data.weaponSlots as RowData[])[0]!.locations).toEqual([...coords, -12.75]);
        expect(group.find(place).exists()).toBe(false);
        expect(mocks.feedback.error).not.toHaveBeenCalled();
        expect(vm.actionHistory.replay('undo')).toEqual(spec);
        expect(doc.root).toBe(start);
        expect(vm.draftDirty.value).toBe(false);
      } finally {
        wrapper.unmount();
        sourceQuery.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['engine', 'extended', 'inherited', 'clear', 'projectile', 'bound', 'bay', 'turret', 'hardpoint'] as const)(
    'deletes the selected member and keeps the exact other copy for %s',
    async (variant) => {
      vi.clearAllMocks();
      installCanvas2DStub();
      const sourceQuery = vi.spyOn(sourceOptions, 'querySourceOptionCatalog').mockResolvedValue([]);
      const weapon = variant === 'turret' || variant === 'hardpoint';
      const kind = weapon ? 'weapon' : variant === 'projectile' ? 'projectile' : 'ship';
      const target = entityTargetFixture(kind, 'XY');
      const section = weapon
        ? variant + 'Barrels'
        : variant === 'projectile'
          ? 'slots'
          : variant === 'bound'
            ? 'bounds'
            : variant === 'bay'
              ? 'launchBays'
              : 'engines';
      const engine = { location: [1, 0], angle: 180, width: 6, length: 10, style: 'LOW_TECH' };
      const inherited = ['extended', 'inherited', 'clear'].includes(variant);
      const spec: RowData = {
        ...(weapon
          ? createWeaponSpec('XY', 'projectile')
          : kind === 'projectile'
            ? createProjectileSpec('XY', 'missile')
            : createShipSpec('XY')),
        spriteName: 'sample.png',
        moduleAnchor: [0, 0],
        sprite: 'sample.png',
        turretSprite: 'sample.png',
        hardpointSprite: 'sample.png',
        ...(weapon
          ? { [variant + 'Offsets']: [12, 0, 12, 0], [variant + 'AngleOffsets']: [45, 45] }
          : variant === 'bound'
            ? { bounds: [12, 0, 12, 0, 34, 6] }
            : variant === 'bay'
              ? {
                  weaponSlots: [
                    { id: 'BAY', type: 'LAUNCH_BAY', size: 'LARGE', mount: 'HIDDEN', angle: 0, arc: 360, locations: [12, 0, 12, 0] },
                  ],
                }
              : { engineSlots: [...(variant === 'clear' ? ['core_clearArray'] : []), { ...engine }, { ...engine }] }),
      };
      const vm = await initializedViewModel(kind, {
        kind,
        target,
        spec,
        baseVersions: [],
        isNew: false,
        composition: {
          replace: false,
          excluded: [],
          layers: inherited
            ? [
                {
                  source: target.write,
                  version: { path: target.write.path, fingerprint: 'base' },
                  data: { engineSlots: [{ ...engine }] },
                  replace: false,
                },
              ]
            : [],
        },
      });
      const wrapper = mountSpecEditor(kind, vm);
      try {
        const doc = vm.schemaRuntimeContext.value!.document!;
        const before = doc.root;
        const group = wrapper.get(`[data-name="${section}"]`);
        const path = weapon
          ? [variant + 'Offsets']
          : variant === 'bound'
            ? ['bounds']
            : variant === 'bay'
              ? ['weaponSlots', '0', 'locations']
              : ['engineSlots'];
        const at = variant === 'clear' ? 1 : 0;
        const count = weapon || variant === 'bound' || variant === 'bay' ? 2 : 1;
        const other = doc.node([...path, String(at + count)]);
        const angle = weapon ? doc.node([variant + 'AngleOffsets', '1']) : null;
        if (kind !== 'projectile') {
          const rows = group.findAll(variant === 'bound' ? '.bounds-list-content' : '.item-list-button');
          await rows[variant === 'extended' ? 1 : 0]!.trigger('click');
          await flushPromises();
        }
        const list = variant === 'bay' ? group.get('.port-row') : group;
        await list
          .findAll('button')
          .find((button) => button.text() === '删除')!
          .trigger('click');
        await flushPromises();
        const captured = doc.capture('preserveStructure');
        if (variant === 'inherited') {
          expect(captured.root.replacement).toEqual(spec);
          expect(vm.editorData.value!.spec.engineSlots).toEqual([engine, engine]);
        } else {
          expect(doc.node([...path, String(at)])).toBe(other);
          for (let offset = 0; offset < count; offset++)
            expect(captured.edits).toContainEqual({ kind: 'arraySplice', path, index: at + offset, delete: 1, insert: [] });
          if (weapon) expect(doc.node([variant + 'AngleOffsets', '0'])).toBe(angle);
          expect(captured.root.replacement).toBeUndefined();
        }
        expect(vm.draftDirty.value).toBe(true);
        vm.actionHistory.replay('undo');
        expect(doc.root).toBe(before);
        expect(vm.draftDirty.value).toBe(false);
        vm.actionHistory.replay('redo');
        expect(doc.capture('preserveStructure')).toEqual(captured);
        expect(mocks.feedback.error).not.toHaveBeenCalled();
      } finally {
        wrapper.unmount();
        sourceQuery.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([false, true])('restores deleted slots, their weapons and the local file exactly (inherited: %s)', async (inherited) => {
    vi.clearAllMocks();
    installCanvas2DStub();
    const sourceQuery = vi.spyOn(sourceOptions, 'querySourceOptionCatalog').mockResolvedValue([]);
    const slot = (id: string, x: number) => ({
      id,
      type: 'BUILT_IN',
      size: 'SMALL',
      mount: 'TURRET',
      angle: 0,
      arc: 120,
      locations: [x, 1],
    });
    const base = {
      ...createShipSpec('XY'),
      spriteName: 'graphics/sample.png',
      moduleAnchor: [0, 0],
      weaponSlots: [slot('F', 10), slot('C', -20)],
      builtInWeapons: { B: 'missile', C: 'other', F: 'laser' },
      bounds: [0, 0, 2],
      unknown: { keep: 'retain 🌠' },
    };
    const target = entityTargetFixture('ship', 'XY');
    const local = inherited ? { hullId: 'XY', hullName: 'Local' } : base;
    const vm = await initializedViewModel('ship', {
      kind: 'ship',
      target,
      spec: local,
      baseVersions: [],
      isNew: false,
      composition: {
        replace: false,
        excluded: [],
        layers: inherited
          ? [{ source: target.write, version: { path: target.write.path, fingerprint: 'base' }, data: base, replace: false }]
          : [],
      },
    });
    const wrapper = mountSpecEditor('ship', vm);
    try {
      const doc = vm.schemaRuntimeContext.value!.document!;
      const start = doc.root;
      const replay = async (redo = false) => {
        wrapper
          .get('.editor-window')
          .element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: redo, bubbles: true }));
        await flushPromises();
      };
      const group = wrapper.get('[data-name="weapons"]');
      await group.get('.item-list-button').trigger('click');
      await flushPromises();
      await group
        .findAll('button')
        .find((button) => button.text() === '删除')!
        .trigger('click');
      await flushPromises();
      expect(vm.editorData.value!.spec.weaponSlots).toEqual([base.weaponSlots[1]]);
      expect(vm.editorData.value!.spec.builtInWeapons).toEqual({ B: 'missile', C: 'other' });
      const changed = doc.capture('preserveStructure');
      expect(vm.draftDirty.value).toBe(true);
      await replay();
      expect(vm.draftValue.value).toEqual(local);
      expect(vm.draftDirty.value).toBe(false);
      expect(doc.capture('preserveStructure').edits).toEqual([]);
      expect(doc.root).toBe(start);
      expect(group.findAll('.item-list-button').map((item) => item.text())).toEqual(['F BUILT_IN', 'C BUILT_IN']);
      await replay(true);
      expect(doc.capture('preserveStructure')).toEqual(changed);
      expect(vm.editorData.value!.spec.builtInWeapons).toEqual({ B: 'missile', C: 'other' });
      if (!inherited) expect(changed.edits).toContainEqual({ kind: 'arraySplice', path: ['weaponSlots'], index: 0, delete: 1, insert: [] });
      await replay();
      expect(vm.draftDirty.value).toBe(false);
      expect(mocks.saveSpecEditorSpec).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      sourceQuery.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe.each(SPEC_EDITOR_KINDS)('%s composed field editing', (kind) => {
  it.each([false, true])('keeps editor actions and local saves aligned with source layers: %s', async (layered) => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue('save');
    const sourceQuery = vi.spyOn(sourceOptions, 'querySourceOptionCatalog').mockResolvedValue([]);
    installCanvas2DStub();
    const base =
      kind === 'ship'
        ? createShipSpec('XY')
        : kind === 'weapon'
          ? createWeaponSpec('XY', 'projectile')
          : kind === 'projectile'
            ? createProjectileSpec('XY')
            : createSystemSpec('XY');
    Object.assign(base, {
      spriteName: 'graphics/sample.png',
      moduleAnchor: [0, 0],
      turretSprite: 'graphics/sample.png',
      hardpointSprite: 'graphics/sample.png',
      projectileSpecId: 'sample',
      sprite: 'graphics/sample.png',
    });
    const field = kind === 'ship' ? 'hullName' : kind === 'system' ? 'type' : 'specClass',
      next = kind === 'ship' ? 'Edited' : kind === 'system' ? 'ENGINE_MOD' : kind === 'weapon' ? 'beam' : 'missile',
      local = layered
        ? { [kind === 'ship' ? 'hullId' : 'id']: 'XY', [field]: base[field]!, extension: 'local' }
        : { ...base, extension: 'local' },
      target = entityTargetFixture(kind, 'XY');
    const vm = await initializedViewModel(kind, {
      kind,
      target,
      spec: local,
      baseVersions: [],
      isNew: false,
      composition: {
        layers: layered
          ? [
              {
                source: target.write,
                version: { path: target.write.path, fingerprint: 'base' },
                data: { ...base, inherited: 'source' },
                replace: false,
              },
            ]
          : [],
        excluded: [],
        replace: false,
      },
    });
    const wrapper = mountSpecEditor(kind, vm);
    try {
      const control = wrapper.get(`[data-field-path="${field}"]`).get(kind === 'ship' ? 'input' : 'select');
      await control.setValue(kind === 'ship' ? next : JSON.stringify(next));
      await vm.commitInputs();
      await flushPromises();
      expect(vm.draftValue.value[field]).toBe(next);
      expect(wrapper.get(`[data-field-path="${field}"]`).getComponent(SchemaValueInput).props('value')).toBe(next);
      expect(vm.editorData.value!.spec.extension).toBe('local');
      expect(vm.draftDirty.value).toBe(true);
      if (layered) {
        expect(vm.editorData.value!.spec.inherited).toBe('source');
        expect(vm.draftValue.value).not.toHaveProperty('inherited');
      }
      if (kind === 'weapon') expect(vm.draftValue.value).toHaveProperty('textureType', 'SMOOTH');
      if (kind === 'projectile') expect(vm.draftValue.value).toHaveProperty('engineSpec.acc');
      if (kind !== 'system') {
        wrapper.get('.editor-window').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
        await flushPromises();
        expect(vm.draftValue.value[field]).toBe(base[field]);
        expect(vm.draftDirty.value).toBe(false);
        expect(vm.schemaRuntimeContext.value!.document!.capture('preserveStructure').edits).toEqual([]);
        wrapper
          .get('.editor-window')
          .element.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
        await flushPromises();
        expect(vm.draftValue.value[field]).toBe(next);
      }
      mocks.saveSpecEditorSpec.mockImplementationOnce(async (write) => ({
        ...writeResultFixture(requireRowData(projectJsonValue(write.document.content), 'spec fixture')),
        identityChanges: [{ before: target, after: target }],
      }));
      await vm.saveEditorData();
      expect(submittedSpec()).toEqual(vm.draftValue.value);
      expect(submittedSpec()[field]).toBe(next);
      expect(mocks.feedback.error).not.toHaveBeenCalled();
      await flushPromises();
      const doc = vm.schemaRuntimeContext.value!.document!;
      const saved = doc.root;
      const updated = wrapper.get(`[data-field-path="${field}"]`).get(kind === 'ship' ? 'input' : 'select');
      await updated.setValue(kind === 'ship' ? 'Unsaved' : JSON.stringify(base[field]));
      await vm.commitInputs();
      await flushPromises();
      expect(vm.draftDirty.value).toBe(true);
      expect(vm.draftValue.value[field]).not.toBe(next);
      const reset = wrapper.findAll('button').find((button) => button.text() === '重置')!;
      await reset.trigger('click');
      await flushPromises();
      expect(vm.draftDirty.value).toBe(false);
      expect(vm.draftValue.value).toEqual(submittedSpec());
      expect(wrapper.get(`[data-field-path="${field}"]`).getComponent(SchemaValueInput).props('value')).toBe(next);
      expect(vm.editContext.value?.handoff).toBe('reset');
      expect(doc.root).toBe(saved);
      expect(doc.capture('preserveStructure').edits).toEqual([]);
      expect(doc.history.undoStack).toEqual([]);
      expect(doc.history.redoStack).toEqual([]);
      for (const direction of ['undo', 'redo'] as const) expect(vm.actionHistory.replay(direction)).toBeNull();
      expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
      sourceQuery.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('useSpecEditorWindowViewModel save gating', () => {
  it('passes replacement paths separately from exact specification content and clears intent on acceptance', async () => {
    const bundle = shipBundleFixture();
    const target = bundle.target;
    bundle.spec.__replaceBase = { custom: 23 };
    bundle.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          source: target.write,
          version: { path: target.write.path, fingerprint: 'base' },
          replace: false,
          data: { customList: [1, 2], inherited: true },
        },
      ],
    };
    const vm = await initializedViewModel('ship', bundle);
    expect(vm.previewValue.value.customList).toEqual([1, 2]);
    const next = { ...vm.previewValue.value, customList: [2] };
    vm.updateEditorDraft(next);
    expect(vm.previewValue.value).toEqual(next);
    mocks.saveSpecEditorSpec.mockImplementation(async (write) =>
      writeResultFixture(requireRowData(projectJsonValue(write.document.content), 'spec fixture')),
    );
    await vm.saveEditorData();
    expect(submittedSpec()).toEqual(next);
    expect(mocks.saveSpecEditorSpec.mock.lastCall![0].jsonWrite.replacePaths).toEqual([target.write.relPath]);
    expect(vm.draftDirty.value).toBe(false);
    vm.updateEditorDraft({ ...next, hullName: 'Later' });
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec.mock.lastCall![0].jsonWrite.replacePaths).toEqual([]);
    expect(submittedSpec()).toEqual({ ...next, hullName: 'Later' });
  });
  it('can retry the same identity receipt after a failed authoritative read', async () => {
    const vm = await initializedViewModel();
    const next = { ...shipBundleFixture(), target: entityTargetFixture('ship', 'next'), spec: { hullId: 'next', hullName: 'Renamed' } };
    const result = writeResultFixture();
    result.identityChanges = [{ before: entityTargetFixture('ship', 'XY'), after: next.target }];

    mocks.querySpecEditorData.mockRejectedValueOnce(new Error('read failed'));
    await expect(
      mocks.identityHandler!({ originWindowLabel: 'peer', reason: 'save', sessionId: 's1', modRoot: 'M:/mod', result }),
    ).rejects.toThrow('read failed');
    expect(vm.currentTarget.value?.id).toBe('XY');
    mocks.querySpecEditorData.mockResolvedValueOnce(next);
    await mocks.identityHandler!({ originWindowLabel: 'peer', reason: 'save', sessionId: 's1', modRoot: 'M:/mod', result });
    expect(vm.currentTarget.value?.id).toBe('next');
    expect(vm.editorData.value?.spec.hullId).toBe('next');
  });
  it('keeps an unconfirmed rename unfinished while retaining its draft', async () => {
    const vm = await initializedViewModel();
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Draft' });
    mocks.feedback.choose.mockResolvedValueOnce(null);
    const result = writeResultFixture();
    result.identityChanges = [{ before: entityTargetFixture('ship', 'XY'), after: entityTargetFixture('ship', 'next') }];
    await expect(mocks.identityHandler!(committedChangeFixture(result, 's1', 'M:/mod'))).rejects.toMatchObject({
      code: 'write.identity_pending',
    });
    expect(vm.draftValue.value).toEqual({ hullId: 'XY', hullName: 'Draft' });
  });

  it.each(['sparse', 'renaming', 'inherited', 'updated'])('keeps only authored changes on a %s identity handoff', async (scenario) => {
    const sparse = scenario === 'sparse';
    const original: RowData = sparse ? { width: 2 } : { id: 'XY', width: 2, height: 4 };
    const bundle: SpecFixture<'projectile'> = {
      kind: 'projectile',
      target: entityTargetFixture('projectile', 'XY'),
      baseVersions: [],
      isNew: false,
      spec: original,
      composition: { layers: [], excluded: [], replace: false },
    };
    const vm = await initializedViewModel('projectile', bundle);
    const edits: RowData = scenario === 'renaming' ? { id: 'later' } : { width: 7 };
    vm.updateEditorDraft({ ...original, ...edits });
    expect(vm.draftValue.value).toEqual({ ...original, ...edits });
    mocks.feedback.choose.mockResolvedValueOnce('follow');
    const next: RowData = sparse
      ? { width: 3 }
      : scenario === 'inherited'
        ? { width: 3, height: 8 }
        : { id: 'next', width: 3, height: 8, extra: 'peer' };
    const renamed = { ...bundle, target: entityTargetFixture('projectile', 'next'), spec: next };
    mocks.querySpecEditorData.mockResolvedValueOnce(renamed);
    const result = writeResultFixture();
    result.identityChanges = [{ before: bundle.target, after: renamed.target }];
    await mocks.identityHandler!(committedChangeFixture(result, 's1', 'M:/mod'));
    expect(vm.currentTarget.value?.id).toBe('next');
    const confirmation = mocks.feedback.choose.mock.lastCall![0];
    expect(confirmation.content).toContain(bundle.target.write.path);
    expect(confirmation.content).toContain(renamed.target.write.path);
    expect(confirmation.choices[0]!.label).toBe('保留修改并继续');
    expect(vm.draftValue.value).toEqual({ ...next, ...edits });
    expect(vm.actionHistory.replay('undo')).toEqual(next);
    expect(vm.draftDirty.value).toBe(false);
    expect(vm.actionHistory.replay('redo')).toEqual({ ...next, ...edits });
  });
  it('keeps the original exact edit until the window can follow the new file', async () => {
    const vm = await initializedViewModel();
    vm.actionHistory.begin();
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Unfinished' });
    const doc = vm.schemaRuntimeContext.value!.document!;
    const capture = doc.capture('preserveStructure');
    const context = vm.editContext.value;
    const next = { ...shipBundleFixture(), target: entityTargetFixture('ship', 'renamed'), spec: { hullId: 'renamed', hullName: 'File' } };
    const result = writeResultFixture();
    result.identityChanges = [{ before: entityTargetFixture('ship', 'XY'), after: next.target }];
    const event = committedChangeFixture(result, 's1', 'M:/mod');
    mocks.querySpecEditorData.mockResolvedValue(next);
    mocks.feedback.choose.mockResolvedValue('follow');
    vi.mocked(retargetEntityWindow).mockRejectedValueOnce(new Error('window busy'));
    await expect(mocks.identityHandler!(event)).rejects.toThrow('window busy');
    expect(vm.editContext.value).toBe(context);
    expect(vm.currentTarget.value?.id).toBe('XY');
    expect(doc.capture('preserveStructure')).toEqual(capture);
    await mocks.identityHandler!(event);
    expect(vm.currentTarget.value?.id).toBe('renamed');
    expect(vm.draftValue.value).toEqual({ hullId: 'renamed', hullName: 'Unfinished' });
    vm.actionHistory.begin();
    vm.updateEditorDraft({ ...vm.draftValue.value, hullName: 'Later' });
    vm.actionHistory.finish();
    expect(vm.actionHistory.replay('undo')).toEqual({ hullId: 'renamed', hullName: 'Unfinished' });
    expect(vm.actionHistory.replay('undo')).toEqual(next.spec);
    expect(vm.draftDirty.value).toBe(false);
  });
  it('preserves an unaccepted version on reset and drops the previous target on a confirmed rename', async () => {
    const vm = await initializedViewModel();
    const base = vm.draftValue.value;
    vm.updateEditorDraft({ ...base, hullName: 'Mine' });
    await savedSpecChange({ kind: 'ship', sessionId: 's1', modRoot: 'M:/mod', id: 'XY', spec: { ...base, hullName: 'Peer' } });
    expect(vm.externalUpdateNotice.value).not.toBe('');
    vm.resetDraft();
    expect(vm.draftValue.value).toEqual(base);
    expect(vm.externalUpdateNotice.value).not.toBe('');
    const next = { ...shipBundleFixture(), target: entityTargetFixture('ship', 'next'), spec: { hullId: 'next', hullName: 'Accepted' } };
    mocks.querySpecEditorData.mockResolvedValueOnce(next);
    const result = writeResultFixture();
    result.identityChanges = [{ before: entityTargetFixture('ship', 'XY'), after: next.target }];
    await mocks.identityHandler!(committedChangeFixture(result, 's1', 'M:/mod'));
    expect(vm.currentTarget.value?.id).toBe('next');
    expect(vm.externalUpdateNotice.value).toBe('');
    vm.loadPendingExternalSpec();
    expect(vm.currentTarget.value?.id).toBe('next');
    expect(vm.draftValue.value).toEqual(next.spec);
  });
  it('accepts a dirty identity handoff while preserving the draft and raw inputs', async () => {
    const vm = await initializedViewModel();
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Local' });
    mocks.feedback.choose.mockResolvedValueOnce('follow');
    const next = { ...shipBundleFixture(), target: entityTargetFixture('ship', 'next'), spec: { hullId: 'next', hullName: 'External' } };
    mocks.querySpecEditorData.mockResolvedValueOnce(next);
    const result = writeResultFixture();
    result.identityChanges = [{ before: entityTargetFixture('ship', 'XY'), after: next.target }];

    await mocks.identityHandler!({ originWindowLabel: 'peer', reason: 'save', sessionId: 's1', modRoot: 'm:/MOD/', result });
    expect(vm.currentTarget.value?.id).toBe('next');
    expect(vm.draftValue.value).toEqual({ hullId: 'next', hullName: 'Local' });
    expect(vm.editorData.value?.spec).toEqual({ hullId: 'next', hullName: 'Local' });
    expect(vm.draftDirty.value).toBe(true);
    expect(vm.editContext.value?.handoff).toBe('identity');
    expect(vm.actionHistory.replay('undo')).toEqual(next.spec);
    expect(vm.draftDirty.value).toBe(false);
    expect(vm.actionHistory.replay('redo')).toEqual({ hullId: 'next', hullName: 'Local' });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue(null);
  });

  it('applies a settings mirror change to the live document without replacing field state', async () => {
    const vm = await initializedViewModel();
    for (const hullName of ['One', 'Two', 'Three']) vm.updateEditorDraft({ ...vm.editorData.value!.spec, hullName });
    const owner = vm.schemaRuntimeContext.value!.document!;
    expect(owner.history.undoStack).toHaveLength(3);
    useSettingsStore().setEditHistoryLimit(1);
    expect(owner.history.undoStack).toHaveLength(1);
    expect(vm.schemaRuntimeContext.value!.document).toBe(owner);
    expect(vm.editorData.value!.spec.hullName).toBe('Three');
  });

  it('keeps save available for loaded specs so each click can check or retry', async () => {
    const viewModel = await initializedViewModel();
    expect(viewModel.editorData.value).not.toBeNull();
    expect(viewModel.canSaveSpec.value).toBe(true);

    viewModel.updateEditorDraft({ hullId: 'XY', hullName: 'Edited' });
    expect(viewModel.draftDirty.value).toBe(true);
    expect(viewModel.canSaveSpec.value).toBe(true);
  });

  it('enables the save for new specs even before edits', async () => {
    const viewModel = await initializedViewModel('ship', shipBundleFixture(true));
    expect(viewModel.canSaveSpec.value).toBe(true);
  });
});

describe('Spec common save checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue(null);
  });
  async function openChecked(kind: SpecEditorKind, saved: RowData = {}) {
    const spec =
      kind === 'ship'
        ? { ...createShipSpec('XY'), spriteName: 'graphics/sample.png', moduleAnchor: [0, 0] }
        : kind === 'weapon'
          ? {
              ...createWeaponSpec('XY', 'projectile'),
              turretSprite: 'graphics/sample.png',
              hardpointSprite: 'graphics/sample.png',
              projectileSpecId: 'sample',
            }
          : kind === 'projectile'
            ? createProjectileSpec('XY')
            : createSystemSpec('XY');
    const target = entityTargetFixture(kind, 'XY');
    mocks.querySpecEditorData.mockResolvedValue({
      kind,
      target,
      spec: { ...spec, ...saved },
      baseVersions: [{ path: target.write.path, fingerprint: 'loaded' }],
      isNew: false,
    });
    const vm = createViewModel(kind, true);
    await vm.initializeEditorWindow();
    mocks.saveSpecEditorSpec.mockImplementation(async (write) => ({
      ...writeResultFixture(requireRowData(projectJsonValue(write.document.content), 'spec fixture')),
      identityChanges: [{ before: target, after: target }],
    }));
    return vm;
  }
  it('reports a collision even when both the slot and the weapon map arrive together as one draft', async () => {
    const slot = { id: 'A', type: 'BUILT_IN', size: 'SMALL', mount: 'TURRET', arc: 110, angle: 0, locations: [0, 1] };
    const vm = await openChecked('ship', { weaponSlots: [slot], builtInWeapons: { A: 'laser', B: 'missile' } });
    const saved = vm.draftValue.value;
    expect(vm.problems.issues.value).toEqual([]);
    for (const weapon of ['laser', 'missile']) {
      vm.updateEditorDraft({ ...saved, weaponSlots: [{ ...slot, id: 'B' }], builtInWeapons: { B: weapon } });
      expect(vm.problems.issues.value).toMatchObject([{ path: 'builtInWeapons["B"]', code: 'spec.builtin_slot_conflict' }]);
      await vm.saveEditorData();
      expect(mocks.saveSpecEditorSpec).not.toHaveBeenCalled();
    }
    vm.updateEditorDraft({ ...saved, weaponSlots: [], builtInWeapons: { B: 'missile' } });
    expect(vm.problems.issues.value).toEqual([]);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ document: expect.anything() }),
      [
        { kind: 'arraySplice', path: ['weaponSlots'], index: 0, delete: 1, insert: [] },
        { kind: 'objectSplice', path: ['builtInWeapons'], index: 0, delete: 1, insert: [] },
      ],
      { id: 'fixture-save' },
    );
    expect(submittedSpec().builtInWeapons).toEqual({ B: 'missile' });
  });
  it('keeps old incomplete pairs during unrelated saves and blocks edits until the new point has both coordinates', async () => {
    const vm = await openChecked('ship', { bounds: [5, 6, 7], builtInWeapons: { old: 'orphan' } });
    const initial = vm.draftValue.value;
    vm.updateEditorDraft({ ...initial, hullName: 'New Name' });
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
    expect(submittedSpec()).toMatchObject({ hullName: 'New Name', bounds: [5, 6, 7], builtInWeapons: { old: 'orphan' } });
    vm.updateEditorDraft({ ...vm.draftValue.value, bounds: [5, 6, 8] });
    expect(vm.problems.issues.value.map((issue) => issue.path)).toEqual(['bounds']);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
    vm.updateEditorDraft({ ...vm.draftValue.value, bounds: [5, 6, 8, 9] });
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(2);
    expect(submittedSpec()).toMatchObject({ bounds: [5, 6, 8, 9] });
  });
  it.each(SPEC_EDITOR_KINDS)('shares all content errors before %s saving and clears them after correction', async (kind) => {
    useSettingsStore().setIgnoreEditorWarnings(true);
    const vm = await openChecked(kind);
    const original = vm.draftValue.value;
    const key = kind === 'ship' ? 'width' : kind === 'weapon' ? 'turretOffsets' : kind === 'projectile' ? 'width' : 'type';
    vm.updateEditorDraft({ ...original, [key]: kind === 'weapon' ? [] : 'invalid' });
    expect(vm.problems.issues.value.some((issue) => issue.path === key)).toBe(true);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).not.toHaveBeenCalled();
    expect(formatError(mocks.feedback.error.mock.calls.at(-1)![0])).toContain('修正标出的字段');
    vm.updateEditorDraft(original);
    expect(vm.problems.issues.value).toEqual([]);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('controls warnings for direct and coordinated saves: %s', async (ignore) => {
    useSettingsStore().setIgnoreEditorWarnings(ignore);
    const vm = await openChecked('system');
    const stop = vm.problems.register(() => [{ severity: 'warning', code: 'fixture.warning', path: 'range', message: '请确认范围' }]);
    const participant = useSaveCommandStore().participantsForTargets([
      { sessionId: 's1', modRoot: 'M:/mod', path: entityTargetFixture('system', 'XY').write.path },
    ])[0]!;
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(ignore ? 1 : 0);
    mocks.feedback.choose.mockResolvedValue('save');
    await vm.saveEditorData();
    await participant.editing!.save();
    expect(mocks.feedback.choose).toHaveBeenCalledTimes(ignore ? 0 : 3);
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(ignore ? 3 : 2);
    useSettingsStore().setIgnoreEditorWarnings(false);
    await participant.editing!.save();
    expect(mocks.feedback.choose).toHaveBeenCalledTimes(ignore ? 1 : 4);
    expect(participant).toBeDefined();
    stop();
  });
  it('keeps confirmed contents while later draft edits remain independent', async () => {
    const vm = await openChecked('system');
    vm.problems.register(() => [
      { severity: 'warning', code: 'fixture.warning', path: 'range', message: String(vm.draftValue.value.range) },
    ]);
    let confirm!: (value: string) => void;
    mocks.feedback.choose.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          confirm = resolve;
        }),
    );
    const saving = vm.saveEditorData();
    await flushPromises();
    useSettingsStore().setIgnoreEditorWarnings(true);
    await flushPromises();
    expect(mocks.saveSpecEditorSpec).not.toHaveBeenCalled();
    vm.updateEditorDraft({ ...vm.draftValue.value, range: 25 });
    mocks.feedback.choose.mockResolvedValue('save');
    confirm('save');
    await saving;
    expect(mocks.feedback.choose).toHaveBeenCalledOnce();
    expect(submittedSpec()).not.toHaveProperty('range', 25);
    expect(vm.draftValue.value.range).toBe(25);
  });
  it('keeps actual write errors at the top and retries them through save', async () => {
    const vm = await openChecked('system');
    mocks.saveSpecEditorSpec.mockRejectedValueOnce(new Error('write failed'));
    await vm.saveEditorData();
    expect(vm.problems.issues.value).toMatchObject([{ severity: 'error', message: 'write failed' }]);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(2);
    expect(vm.problems.issues.value).toEqual([]);
  });
  it('retries failed content processing independently of the next save', async () => {
    const vm = await openChecked('system');
    mocks.publishCommittedWrite.mockRejectedValueOnce(new Error('publish failed'));
    await vm.saveEditorData();
    await expect(savedContentWorks.at(-1)!.content).rejects.toThrow('publish failed');
    await savedContentWorks.at(-1)!.retryContent();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
    expect(vm.problems.issues.value).toEqual([]);
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(2);
  });
});

describe('useSpecEditorWindowViewModel saving', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue(null);
  });

  it.each(['ship', 'weapon'] as const)('refreshes %s draft images and discards an older response', async (kind) => {
    const resource = {
      source: 'mod' as const,
      relPath: 'graphics/old.png',
      ownerKind: kind,
      ownerId: 'XY',
      key: kind === 'ship' ? 'sprite' : 'turretSprite',
    };
    const bundle =
      kind === 'ship'
        ? {
            ...shipBundleFixture(),
            spec: { hullId: 'XY', spriteName: 'graphics/old.png' },
            resourceRefs: [resource],
            shipSpriteData: 'old',
          }
        : {
            kind,
            target: entityTargetFixture(kind, 'XY'),
            baseVersions: [],
            isNew: false,
            spec: { id: 'XY', turretSprite: 'graphics/old.png' },
            weaponCsvRow: {},
            projectileSpecs: {},
            resourceRefs: [resource],
            weaponSpriteData: { turretSprite: 'old' },
          };
    mocks.querySpecEditorData.mockResolvedValue(bundle);
    const vm = createViewModel(kind);
    await vm.initializeEditorWindow();
    await vi.waitFor(() => expect(vm.loading.value).toBe(false));
    const releases: Array<(images: unknown) => void> = [];
    mocks.queryDraftEditorImages.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(resolve);
        }),
    );
    const draft = (path: string): RowData => (kind === 'ship' ? { hullId: 'XY', spriteName: path } : { id: 'XY', turretSprite: path });
    vm.updateEditorDraft(draft('graphics/first.png'));
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    vm.updateEditorDraft(draft('graphics/latest.png'));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!({
      resourceRefs: [{ ...resource, relPath: 'graphics/latest.png' }],
      spriteData: kind === 'ship' ? 'latest' : { turretSprite: 'latest' },
    });
    await vi.waitFor(() =>
      expect(typeof vm.spriteData.value === 'string' ? vm.spriteData.value : vm.spriteData.value.turretSprite).toBe('latest'),
    );
    releases[0]!({
      resourceRefs: [{ ...resource, relPath: 'graphics/first.png' }],
      spriteData: kind === 'ship' ? 'first' : { turretSprite: 'first' },
    });
    await Promise.resolve();
    expect(typeof vm.spriteData.value === 'string' ? vm.spriteData.value : vm.spriteData.value.turretSprite).toBe('latest');
    vm.disposeEditorWindow();
  });

  it('writes the draft, broadcasts the saved event and commits the base', async () => {
    const result = writeResultFixture({ hullId: 'XY', hullName: 'Saved Name' });
    mocks.saveSpecEditorSpec.mockResolvedValue(result);
    const viewModel = await initializedViewModel();

    viewModel.updateEditorDraft({ hullId: 'XY', hullName: 'Saved Name' });
    await viewModel.saveEditorData();

    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        modRoot: 'M:/mod',
        target: entityTargetFixture('ship', 'XY', 'existing'),
        jsonWrite: { keepFilename: false, preserveStructure: true, replacePaths: [] },
        baseVersions: [{ path: 'M:/mod/data/hulls/XY.ship', fingerprint: 'destination' }],
      }),
      expect.any(Array),
      { id: 'fixture-save' },
    );
    await savedContentWorks.at(-1)!.content;
    expect(mocks.publishCommittedWrite).toHaveBeenCalledExactlyOnceWith('M:/mod', result, 's1');
    expect(reserveNativeWindowTargets).not.toHaveBeenCalled();
    expect(releaseNativeWindowTargets).not.toHaveBeenCalled();
    expect(retargetEntityWindow).not.toHaveBeenCalled();
    expect(mocks.feedback.success).toHaveBeenCalledWith('规格已保存', { paths: ['M:/mod/data/hulls/XY.ship'] });
    expect(viewModel.draftDirty.value).toBe(false);
    expect(viewModel.canSaveSpec.value).toBe(true);
  });

  it.each(['projectile', 'system'] as const)(
    'keeps %s edits made during saving and accepts its external baseline explicitly',
    async (kind) => {
      const target = entityTargetFixture(kind, 'XY');
      const original = { id: 'XY', custom: 'original' };
      const vm = await initializedViewModel(kind, { kind, target, spec: original, baseVersions: [], isNew: false });
      let release!: (result: WriteResult<JsonFileContent>) => void;
      mocks.saveSpecEditorSpec.mockImplementationOnce(
        () =>
          new Promise<WriteResult<JsonFileContent>>((resolve) => {
            release = resolve;
          }),
      );
      const submitted = { ...original, custom: 'submitted' };
      vm.updateEditorDraft(submitted);
      const saving = vm.saveEditorData();
      await flushPromises();
      vm.updateEditorDraft({ ...original, custom: 'later' });
      const result = { ...writeResultFixture(submitted), identityChanges: [{ before: target, after: target }] };
      release(result);
      await saving;
      expect(mocks.saveSpecEditorSpec.mock.lastCall?.[0]).toMatchObject({ sessionId: 's1', modRoot: 'M:/mod', target });
      expect(submittedSpec()).toEqual(submitted);
      expect(vm.draftValue.value.custom).toBe('later');
      expect(vm.editorData.value?.spec).toBe(vm.draftValue.value);
      expect(vm.draftDirty.value).toBe(true);
      const external = { ...original, custom: 'external' };
      void savedSpecChange({
        kind,
        sessionId: 's1',
        modRoot: 'M:/mod',
        id: 'XY',
        spec: external,
        writeResult: {
          ...result,

          content: { target: { kind: 'spec', target: entityTargetFixture(kind, 'XY') }, value: jsonFileFixture(external) },
        },
      });
      expect(vm.draftValue.value.custom).toBe('later');
      vm.loadPendingExternalSpec();
      await mocks.feedback.confirmWarning.mock.calls.at(-1)![0].onConfirm();
      expect(vm.draftValue.value).toEqual(external);
      expect(vm.editorData.value?.spec).toBe(vm.draftValue.value);
      expect(vm.draftDirty.value).toBe(false);
    },
  );

  it.each(['cancel', 'kept', 'renamed', 'denied', 'failed', 'disposed', 'release'] as const)(
    'owns the spec reservation when %s',
    async (step) => {
      const vm = await initializedViewModel();
      const keep = step === 'kept' || step === 'cancel';
      const id = keep ? 'occupied' : 'next';
      if (step === 'kept') mocks.feedback.choose.mockResolvedValueOnce('save');
      const target = entityTargetFixture('ship', 'XY'),
        next = entityTargetFixture('ship', id);
      if (keep) next.write = target.write;
      const value = { hullId: id, hullName: 'Draft' };
      vm.updateEditorDraft(value);
      const error = new Error('interrupted');
      if (step === 'denied') vi.mocked(reserveNativeWindowTargets).mockRejectedValueOnce(error);
      if (step === 'disposed')
        vi.mocked(reserveNativeWindowTargets).mockImplementationOnce(async () => {
          vm.disposeEditorWindow();
          return 'spec-operation';
        });
      if (step === 'failed') mocks.saveSpecEditorSpec.mockRejectedValueOnce(error);
      if (step === 'release') vi.mocked(releaseNativeWindowTargets).mockRejectedValueOnce(error);
      const saved = step === 'kept' || step === 'renamed' || step === 'release';
      if (saved)
        mocks.saveSpecEditorSpec.mockResolvedValueOnce({
          ...writeResultFixture(value),
          identityChanges: [{ before: target, after: next }],
        });
      await vm.saveEditorData();
      if (step === 'release') {
        await expect(savedContentWorks.at(-1)!.content).rejects.toBe(error);
        await savedContentWorks.at(-1)!.retryContent();
      } else if (saved) await savedContentWorks.at(-1)!.content;
      if (step === 'cancel') expect(reserveNativeWindowTargets).not.toHaveBeenCalled();
      else
        expect(vi.mocked(reserveNativeWindowTargets).mock.calls[0]![0]).toEqual([
          { type: 'text-editor', sessionId: 's1', modRoot: 'M:/mod', path: next.write.path },
          { type: 'spec', sessionId: 's1', modRoot: 'M:/mod', id, kind: 'ship' },
        ]);
      expect(vi.mocked(releaseNativeWindowTargets).mock.calls).toEqual(
        step === 'cancel' || step === 'denied' ? [] : step === 'release' ? [['spec-operation'], ['spec-operation']] : [['spec-operation']],
      );
      expect(retargetEntityWindow).toHaveBeenCalledTimes(Number(saved));
      expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(Number(saved || step === 'failed'));
      expect(vm.currentTarget.value?.id).toBe(saved ? id : 'XY');
      expect(vm.draftDirty.value).toBe(!saved);
    },
  );

  it('keeps both renamed targets through the native handoff after the write returns', async () => {
    const vm = await initializedViewModel();
    const next = entityTargetFixture('ship', 'renamed');
    const value = { hullId: next.id, hullName: 'New name' };
    const result = { ...writeResultFixture(value), identityChanges: [{ before: entityTargetFixture('ship', 'XY'), after: next }] };
    mocks.saveSpecEditorSpec.mockResolvedValueOnce(result);
    let finish!: () => void, enter!: () => void;
    const entering = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const handoff = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(retargetEntityWindow).mockImplementationOnce(() => {
      enter();
      return handoff;
    });
    vm.updateEditorDraft(value);
    await vm.saveEditorData();
    try {
      await entering;
      expect(mocks.feedback.success).toHaveBeenCalledOnce();
      expect(reserveNativeWindowTargets).toHaveBeenCalledOnce();
      expect(releaseNativeWindowTargets).not.toHaveBeenCalled();
      expect(mocks.publishCommittedWrite).not.toHaveBeenCalled();
    } finally {
      finish();
      await savedContentWorks.at(-1)!.content;
    }
    expect(releaseNativeWindowTargets).toHaveBeenCalledExactlyOnceWith('spec-operation');
    expect(mocks.publishCommittedWrite).toHaveBeenCalledExactlyOnceWith('M:/mod', result, 's1');
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledOnce();
  });

  it('reports save failures and keeps the draft editable', async () => {
    mocks.saveSpecEditorSpec.mockRejectedValue(new Error('write denied'));
    const viewModel = await initializedViewModel();
    viewModel.updateEditorDraft({ hullId: 'XY' });
    await viewModel.saveEditorData();
    expect(mocks.feedback.error).toHaveBeenCalledTimes(1);
    expect(viewModel.draftDirty.value).toBe(true);
  });

  it('keeps the loaded spec credential when preparation queries the same destination again', async () => {
    const bundle = shipBundleFixture();
    const baseVersions = [{ path: bundle.target.write.path, fingerprint: 'loaded-spec' }];
    mocks.saveSpecEditorSpec.mockResolvedValue(writeResultFixture({ hullId: 'XY', hullName: 'Saved' }));
    const vm = await initializedViewModel('ship', { ...bundle, baseVersions });
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Saved' });
    await vm.saveEditorData();
    expect(mocks.saveSpecEditorSpec.mock.lastCall?.[0].baseVersions).toEqual(baseVersions);
  });

  it('preserves the weapon draft when a projectile is saved and its catalogue refreshes', async () => {
    const weapon = { id: 'XY', projectileSpecId: 'A', turretSprite: 'image.png' };
    mocks.querySpecEditorData.mockResolvedValue({
      kind: 'weapon',
      target: entityTargetFixture('weapon', 'XY'),
      baseVersions: [],
      isNew: false,
      spec: weapon,
    });
    const vm = createViewModel('weapon');
    await vm.initializeEditorWindow();
    await flushPromises();
    vm.updateEditorDraft({ ...weapon, projectileSpecId: 'B' });
    void projectChangeFixture('s1', {
      paths: [],
      tables: [],
      entities: [],
      resources: [],
      session: false,
      queryScopes: [{ kind: 'entity-list', entity: { kind: 'projectile', id: null }, table: null, source: null, resource: null }],
    });
    await flushPromises();
    expect(vm.draftValue.value).toEqual({ ...weapon, projectileSpecId: 'B' });
    expect(vm.draftDirty.value).toBe(true);
    expect(vm.spriteData.value).toEqual({ turretSprite: 'image.png' });
  });

  it('releases a listener whose registration completes after disposal', async () => {
    let release!: (stop: () => void) => void;
    const stop = vi.fn();
    vi.spyOn(projectSync, 'listenSavedContent').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const vm = createViewModel();
    const initializing = vm.initializeEditorWindow();
    await flushPromises();
    vm.disposeEditorWindow();
    release(stop);
    await initializing;
    expect(stop).toHaveBeenCalledOnce();
    expect(mocks.querySpecEditorData).not.toHaveBeenCalled();
  });

  it('accepts canonical content before broadcast failure and recognizes its later echo', async () => {
    const vm = await initializedViewModel('ship', shipBundleFixture(true));
    const result = writeResultFixture({ hullId: 'XY', hullName: 'Canonical' });
    result.requestId = 'captured-save';
    mocks.saveSpecEditorSpec.mockResolvedValueOnce(result);
    mocks.publishCommittedWrite.mockRejectedValueOnce(new Error('broadcast failed'));
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Raw' });
    const writing = vm.saveEditorData();
    const waiting = vm.waitForSave();
    await writing;
    expect(await waiting).toBe(true);
    await expect(savedContentWorks.at(-1)!.content).rejects.toThrow('broadcast failed');
    expect(vm.draftValue.value).toEqual(projectJsonValue(result.content!.value.content));
    expect(vm.editorData.value?.isNew).toBe(false);
    expect(vm.draftDirty.value).toBe(false);
    await savedContentWorks.at(-1)!.retryContent();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledOnce();
    vm.updateEditorDraft({ hullId: 'XY', hullName: 'Later' });
    await savedSpecChange({
      kind: 'ship',
      sessionId: 's1',
      modRoot: 'M:/mod',
      id: 'XY',
      spec: requireRowData(projectJsonValue(result.content!.value.content), 'spec fixture'),
      writeResult: result,
    });
    expect(vm.draftValue.value.hullName).toBe('Later');
    expect(vm.externalUpdateNotice.value).toBe('');
  });

  it('ignores concurrent saves while one is in flight', async () => {
    let resolveSave: (value: WriteResult<JsonFileContent>) => void = () => {};
    mocks.saveSpecEditorSpec.mockImplementation(
      () =>
        new Promise<WriteResult<JsonFileContent>>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const viewModel = await initializedViewModel();
    viewModel.updateEditorDraft({ hullId: 'XY' });
    const first = viewModel.saveEditorData();
    const second = viewModel.saveEditorData();
    await flushPromises();
    resolveSave(writeResultFixture());
    await Promise.all([first, second]);
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledTimes(1);
  });
});

describe('useSpecEditorWindowViewModel missing specs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('closes the window when the user cancels the missing-spec prompt', async () => {
    mocks.querySpecEditorData.mockResolvedValue(shipBundleFixture(true));
    mocks.feedback.choose.mockResolvedValue(null);
    const viewModel = createViewModel();
    await viewModel.initializeEditorWindow();
    await vi.waitFor(() => expect(mocks.closeCurrentWindow).toHaveBeenCalledTimes(1));
    viewModel.disposeEditorWindow();
  });

  it('imports an existing file for a missing spec', async () => {
    mocks.querySpecEditorData.mockResolvedValue(shipBundleFixture(true));
    mocks.feedback.choose.mockImplementation(async (options) => {
      await selectDialogOption(options, '内容来源', 'import');
      const summary = dialogText(options);
      expect(summary).toContain('M:/mod/data/hulls/XY.ship');
      expect(summary).toContain('保存时才会创建');
      return 'continue';
    });
    mocks.pickEditorSpecFile.mockResolvedValue('C:/imports/XY.ship');
    mocks.loadSpecEditorImport.mockResolvedValue(jsonFileFixture({ hullId: 'XY', hullName: 'Imported' }));
    const viewModel = createViewModel();
    await viewModel.initializeEditorWindow();
    await vi.waitFor(() => expect(viewModel.editorData.value?.spec).toEqual({ hullId: 'XY', hullName: 'Imported' }));
    expect(viewModel.canSaveSpec.value).toBe(true);
    expect(viewModel.draftDirty.value).toBe(true);
    mocks.saveSpecEditorSpec.mockResolvedValue(writeResultFixture({ hullId: 'XY', hullName: 'Imported' }));
    await viewModel.saveEditorData();
    expect(mocks.saveSpecEditorSpec).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        modRoot: 'M:/mod',
        target: entityTargetFixture('ship', 'XY', 'create'),
        jsonWrite: { keepFilename: false, preserveStructure: true, replacePaths: [] },
        baseVersions: [{ path: 'M:/mod/data/hulls/XY.ship', fingerprint: 'destination' }],
      }),
      expect.any(Array),
      { id: 'fixture-save' },
    );
    expect(viewModel.draftDirty.value).toBe(false);
    expect(viewModel.editorData.value?.isNew).toBe(false);
    expect(mocks.closeCurrentWindow).not.toHaveBeenCalled();
    viewModel.disposeEditorWindow();
  });

  it('keeps the default spec when the user chooses to create', async () => {
    mocks.querySpecEditorData.mockResolvedValue(shipBundleFixture(true));
    mocks.feedback.choose.mockResolvedValue('create');
    const viewModel = createViewModel();
    await viewModel.initializeEditorWindow();
    await vi.waitFor(() => expect(viewModel.editorData.value?.isNew).toBe(true));
    expect(viewModel.canSaveSpec.value).toBe(true);
    expect(mocks.closeCurrentWindow).not.toHaveBeenCalled();
    viewModel.disposeEditorWindow();
  });
});

describe('useSpecEditorWindowViewModel external updates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue(null);
  });
  it.each(SPEC_EDITOR_KINDS)('accepts a complete %s receipt once with zero detail queries for clean and dirty drafts', async (kind) => {
    const idField = kind === 'ship' ? 'hullId' : 'id';
    const original = { [idField]: 'XY', name: 'Original' };
    const vm = await initializedViewModel(kind, {
      kind,
      target: entityTargetFixture(kind, 'XY'),
      spec: original,
      isNew: false,
      baseVersions: [],
    });
    mocks.querySpecEditorData.mockClear();
    await savedSpecChange({ kind, sessionId: 's1', modRoot: 'M:/mod', id: 'XY', spec: { ...original, name: 'Formal' } });
    expect(mocks.querySpecEditorData).toHaveBeenCalledTimes(0);
    expect(vm.draftValue.value).toEqual({ ...original, name: 'Formal' });
    vm.updateEditorDraft({ ...original, name: 'Draft' });
    await savedSpecChange({ kind, sessionId: 's1', modRoot: 'M:/mod', id: 'XY', spec: { ...original, name: 'Next' } });
    expect(mocks.querySpecEditorData).toHaveBeenCalledTimes(0);
    expect(vm.draftValue.value).toEqual({ ...original, name: 'Draft' });
    expect(vm.externalUpdateNotice.value).toContain('外部版本已更新');
  });

  it('stages a conflicting external save as a pending external version', async () => {
    const viewModel = await initializedViewModel();
    viewModel.updateEditorDraft({ hullId: 'XY', hullName: 'Local Edit' });

    await savedSpecChange({
      kind: 'ship',
      sessionId: 's1',
      modRoot: 'M:/mod',
      id: 'XY',
      spec: { hullId: 'XY', hullName: 'Other Window' },
      writeResult: writeResultFixture(),
    });

    expect(viewModel.draftDirty.value).toBe(true);
    expect(viewModel.draftValue.value).toEqual({ hullId: 'XY', hullName: 'Local Edit' });
    expect(viewModel.externalUpdateNotice.value).toContain('外部版本已更新');
  });

  it('adopts an external save directly when the draft is clean', async () => {
    const viewModel = await initializedViewModel();
    await savedSpecChange({
      kind: 'ship',
      sessionId: 's1',
      modRoot: 'M:/mod',
      id: 'XY',
      spec: { hullId: 'XY', hullName: 'External' },
      writeResult: writeResultFixture(),
    });
    expect(viewModel.draftValue.value).toEqual({ hullId: 'XY', hullName: 'External' });
    expect(viewModel.draftDirty.value).toBe(false);
    expect(viewModel.editorData.value?.spec).toEqual({ hullId: 'XY', hullName: 'External' });
  });

  it('ignores saved events for other mods or targets', async () => {
    const viewModel = await initializedViewModel();
    await savedSpecChange({ kind: 'ship', sessionId: 'other', modRoot: 'M:/mod', id: 'XY', spec: { hullId: 'XY' } });
    await savedSpecChange({ kind: 'ship', sessionId: 's1', modRoot: 'M:/mod', id: 'ZZ', spec: { hullId: 'ZZ' } });
    expect(viewModel.draftValue.value).toEqual({ hullId: 'XY', hullName: 'Test Ship' });
  });

  it('loads the staged external version on demand', async () => {
    const viewModel = await initializedViewModel();
    viewModel.updateEditorDraft({ hullId: 'XY', hullName: 'Local' });
    await savedSpecChange({
      kind: 'ship',
      sessionId: 's1',
      modRoot: 'M:/mod',
      id: 'XY',
      spec: { hullId: 'XY', hullName: 'Remote' },
      writeResult: writeResultFixture(),
    });

    viewModel.loadPendingExternalSpec();
    await mocks.feedback.confirmWarning.mock.calls.at(-1)![0].onConfirm();
    expect(viewModel.draftValue.value).toEqual({ hullId: 'XY', hullName: 'Remote' });
    expect(viewModel.draftDirty.value).toBe(false);
    expect(viewModel.externalUpdateNotice.value).toBe('');
  });
});

describe.each(['ship', 'weapon'] as const)('%s draft resource lifecycle', (kind) => {
  const field = kind === 'ship' ? 'spriteName' : 'turretSprite';
  const spec = (path: string): RowData => ({ hullId: 'XY', id: 'XY', [field]: path });
  const images = (path: string) => ({
    resourceRefs: [{ source: 'mod', ownerKind: kind, ownerId: 'XY', key: kind === 'ship' ? 'sprite' : field, relPath: path }],
    spriteData: kind === 'ship' ? path : { [field]: path },
  });
  const bundle = (path: string) =>
    kind === 'ship'
      ? { ...shipBundleFixture(), ...images(path), spec: spec(path) }
      : {
          kind,
          target: entityTargetFixture(kind, 'XY'),
          baseVersions: [],
          isNew: false,
          spec: spec(path),
          weaponCsvRow: {},
          projectileSpecs: {},
          ...images(path),
        };

  function invalidateDetail() {
    void projectChangeFixture('s1', {
      paths: [],
      tables: [],
      entities: [],
      resources: [],
      session: false,
      queryScopes: [{ kind: 'entity-detail', entity: { kind, id: 'XY' }, table: null, source: null, resource: null }],
    });
  }

  async function open() {
    mocks.querySpecEditorData.mockResolvedValue(bundle('old.png'));
    const vm = createViewModel(kind);
    await vm.initializeEditorWindow();
    await flushPromises();
    return vm;
  }

  function expectImage(vm: ReturnType<typeof createViewModel>, path: string) {
    expect(vm.draftValue.value[field]).toBe(path);

    expect(typeof vm.spriteData.value === 'string' ? vm.spriteData.value : vm.spriteData.value[field]).toBe(path);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue(null);
  });

  it('keeps draft resources after a real detail cache invalidation', async () => {
    const vm = await open();
    vm.updateEditorDraft(spec('new.png'));
    await flushPromises();
    expectImage(vm, 'new.png');
    invalidateDetail();
    await flushPromises();
    expectImage(vm, 'new.png');
    expect(vm.draftDirty.value).toBe(true);
    expect(vm.externalUpdateNotice.value).toBe('');
    expect(mocks.queryDraftEditorImages).toHaveBeenLastCalledWith('s1', kind, 'XY', spec('new.png'), expect.any(AbortSignal));
  });

  it('uses edits made during a detail query and ignores its older image response', async () => {
    const vm = await open();
    vm.updateEditorDraft(spec('new.png'));
    await flushPromises();
    let releaseDetail!: (value: unknown) => void;
    mocks.querySpecEditorData.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseDetail = resolve;
        }),
    );
    invalidateDetail();
    await flushPromises();
    vm.updateEditorDraft(spec('later.png'));
    await flushPromises();
    expectImage(vm, 'later.png');
    releaseDetail(bundle('old.png'));
    await flushPromises();
    expect(vm.draftValue.value[field]).toBe('later.png');
    expectImage(vm, 'later.png');
    vm.updateEditorDraft(spec('latest.png'));
    await flushPromises();
    expectImage(vm, 'latest.png');
    expectImage(vm, 'latest.png');
  });

  it('clears a failed resource projection and retries on resource invalidation', async () => {
    const vm = await open();
    mocks.queryDraftEditorImages.mockRejectedValueOnce(new Error('image failed'));
    vm.updateEditorDraft(spec('new.png'));
    await flushPromises();
    expect(vm.spriteData.value).toEqual(kind === 'ship' ? {} : {});
    expect(typeof vm.spriteData.value === 'string' ? vm.spriteData.value : (vm.spriteData.value[field] ?? '')).toBe('');
    expect(mocks.feedback.error).toHaveBeenCalledTimes(1);
    void projectChangeFixture('s1', {
      paths: [],
      tables: [],
      entities: [],
      queryScopes: [],
      resources: [{ source: 'mod', relPath: 'new.png' }],
      session: false,
    });
    await flushPromises();
    expectImage(vm, 'new.png');
  });

  it('loads resources for clean external saves and explicitly accepted pending data', async () => {
    const vm = await open();
    const external = (path: string) =>
      savedSpecChange({
        kind,
        sessionId: 's1',
        modRoot: 'M:/mod',
        id: 'XY',
        spec: spec(path),
        writeResult: { ...writeResultFixture() },
      });
    void external('external.png');
    await flushPromises();
    expectImage(vm, 'external.png');
    vm.updateEditorDraft(spec('local.png'));
    await flushPromises();
    void external('pending.png');
    await flushPromises();
    expectImage(vm, 'local.png');
    vm.loadPendingExternalSpec();
    await mocks.feedback.confirmWarning.mock.calls.at(-1)![0].onConfirm();
    await flushPromises();
    expectImage(vm, 'pending.png');
    expect(vm.draftDirty.value).toBe(false);
  });

  it('resolves imported image fields through the draft query', async () => {
    mocks.querySpecEditorData.mockResolvedValue({ ...bundle('old.png'), target: entityTargetFixture(kind, 'XY'), isNew: true });
    mocks.feedback.choose.mockImplementation(async (options) => {
      await selectDialogOption(options, '内容来源', 'import');
      return 'continue';
    });
    mocks.pickEditorSpecFile.mockResolvedValue('M:/imported.spec');
    mocks.loadSpecEditorImport.mockResolvedValue(jsonFileFixture(spec('imported.png')));
    const vm = createViewModel(kind);
    await vm.initializeEditorWindow();
    await flushPromises();
    expectImage(vm, 'imported.png');
    expect(vm.draftDirty.value).toBe(true);
  });

  it('keeps the actual canvas component on the draft image after refresh', async () => {
    setActivePinia(createPinia());
    installCanvas2DStub();
    const sources: string[] = [];
    vi.stubGlobal(
      'Image',
      class {
        width = 64;
        height = 32;
        naturalWidth = 64;
        naturalHeight = 32;
        complete = true;
        onload: (() => void) | null = null;
        current = '';
        get src() {
          return this.current;
        }
        set src(path: string) {
          this.current = path;
          sources.push(path);
          if (path) queueMicrotask(() => this.onload?.());
        }
      },
    );
    const vm = await open();
    const wrapper = mount(
      {
        setup() {
          return () => {
            const common = {
              modRoot: 'M:/mod',
              sessionId: 's1',
              editContext: vm.editContext.value,
              dirty: vm.draftDirty.value,
              canSave: vm.canSaveSpec.value,
              saving: vm.draftSaving.value,
              externalUpdateNotice: vm.externalUpdateNotice.value,
              onDraftChanged: (draft: RowData) => vm.updateEditorDraft(draft),
            };
            return kind === 'ship'
              ? h(SpecShipEditor, {
                  ...common,
                  hullId: 'XY',
                  ship: vm.editorData.value!.spec,
                  spriteData: typeof vm.spriteData.value === 'string' ? vm.spriteData.value : '',
                  spriteSourcePath: vm.imageRefs.value[0]?.relPath,
                })
              : h(SpecWeaponEditor, {
                  ...common,
                  weaponId: 'XY',
                  weapon: vm.editorData.value!.spec,
                  spriteData: typeof vm.spriteData.value === 'string' ? {} : vm.spriteData.value,
                });
          };
        },
      },
      { global: { stubs: editorUiStubs }, attachTo: document.body },
    );
    try {
      const pathInput = wrapper.get(`[data-field-path="${field}"]`).getComponent(SchemaReferenceInput);
      pathInput.vm.$emit('update', { kind: 'set', value: 'new.png' });
      await flushPromises();
      expect(sources).toContain('new.png');
      sources.length = 0;
      invalidateDetail();
      await flushPromises();
      expect(sources.filter(Boolean)).toEqual(['new.png']);
      expect(wrapper.find('canvas.editor-canvas').exists()).toBe(true);
      if (kind === 'ship') {
        const sync = wrapper.findAll('button').find((button) => button.text() === '按图片更新宽高');
        expect(sync).toBeDefined();
        await sync!.trigger('click');
        await flushPromises();
        expect(vm.draftValue.value).toMatchObject({ spriteName: 'new.png', width: 64, height: 32 });
      }
    } finally {
      wrapper.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('ignores detail and image completions after disposal', async () => {
    const vm = await open();
    let releaseImage!: (value: unknown) => void;
    let releaseDetail!: (value: unknown) => void;
    mocks.queryDraftEditorImages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseImage = resolve;
        }),
    );
    vm.updateEditorDraft(spec('new.png'));
    await flushPromises();
    mocks.querySpecEditorData.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseDetail = resolve;
        }),
    );
    invalidateDetail();
    await flushPromises();
    vm.disposeEditorWindow();
    const before = vm.editorData.value;
    releaseImage(images('new.png'));
    releaseDetail(bundle('old.png'));
    await flushPromises();
    expect(vm.editorData.value).toBe(before);
    expect(mocks.feedback.error).not.toHaveBeenCalled();
  });
});

describe('Spec local identity presence', () => {
  it.each([
    [false, false],
    [true, true],
    [false, true],
    [true, false],
  ])('saves local presence %s -> %s', async (beforeId, afterId) => {
    vi.clearAllMocks();
    mocks.feedback.choose.mockResolvedValue('save');
    const bundle: SpecFixture<'projectile'> = {
      kind: 'projectile',
      target: entityTargetFixture('projectile', 'XY'),
      baseVersions: [],
      isNew: false,
      spec: beforeId ? { id: 'XY', width: 2 } : { width: 2 },
      composition: { layers: [], excluded: [], replace: false },
    };
    const vm = await initializedViewModel('projectile', bundle);
    const after: RowData = afterId ? { id: 'XY', width: 3 } : { width: 3 };
    mocks.saveSpecEditorSpec.mockResolvedValue({
      ...savedWriteFixture(),
      identityChanges: [{ before: bundle.target, after: bundle.target }],
      content: { target: { kind: 'spec', target: bundle.target }, value: jsonFileFixture(after) },
    });
    vm.updateEditorDraft(after);
    expect(vm.schemaRuntimeContext.value!.partial).toBe(!afterId);
    await vm.saveEditorData();
    expect(mocks.feedback.choose).toHaveBeenCalledTimes(Number(beforeId !== afterId));
    expect(submittedSpec()).toEqual(after);
    await vm.saveEditorData();
    expect(mocks.feedback.choose).toHaveBeenCalledTimes(Number(beforeId !== afterId));
  });
  it('preserves later identity edits while confirming a captured removal', async () => {
    vi.clearAllMocks();
    const bundle: SpecFixture<'projectile'> = {
      kind: 'projectile',
      target: entityTargetFixture('projectile', 'XY'),
      baseVersions: [],
      isNew: false,
      spec: { id: 'XY', width: 2 },
      composition: { layers: [], excluded: [], replace: false },
    };
    const vm = await initializedViewModel('projectile', bundle);
    let answer!: (choice: string) => void;
    mocks.feedback.choose.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    mocks.saveSpecEditorSpec.mockResolvedValue({
      ...savedWriteFixture(),
      identityChanges: [{ before: bundle.target, after: bundle.target }],
      content: { target: { kind: 'spec', target: bundle.target }, value: jsonFileFixture({ width: 3 }) },
    });
    vm.updateEditorDraft({ width: 3 });
    const pending = vm.saveEditorData();
    await flushPromises();
    expect(mocks.feedback.choose).toHaveBeenCalledOnce();
    vm.updateEditorDraft({ id: 'Later', width: 4 });
    answer('save');
    await pending;
    expect(submittedSpec()).toEqual({ width: 3 });
    expect(vm.draftValue.value).toEqual({ id: 'Later', width: 4 });
    expect(vm.draftDirty.value).toBe(true);
  });
});
