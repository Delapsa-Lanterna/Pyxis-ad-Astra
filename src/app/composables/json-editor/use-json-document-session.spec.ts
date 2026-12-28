import { defineComponent } from 'vue';
import { releaseNativeWindowTargets } from '@/services/window.service';
import type * as JsonSaveOrchestratorModule from '@/orchestrators/json-save.orchestrator';
import type * as JsonFileServiceModule from '@/services/json-file.service';
import type * as JsonRecoveryServiceModule from '@/services/json-recovery.service';
import type * as JsonEntityServiceModule from '@/services/json-entity.service';
import { projectChangeFixture, projectChangeListeners, savedContentWorks } from '@/test/unit/project-changes';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { h, ref } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import SchemaFieldRenderer from '@/app/components/field-editor/SchemaFieldRenderer.vue';
import { editorUiStubs, nSelect } from '@/test/unit/ui-stubs';
import { provideFieldInputs } from '@/shared/runtime/field-inputs';
import { provideAppFeedback } from '@/app/composables/use-app-feedback';
import { useJsonDocumentSession } from './use-json-document-session';
import { useJsonEditorStore } from '@/stores/json-editor.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useProjectStore } from '@/stores/project.store';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { jsonEntityFixture } from '@/test/fixtures/json-editor';
import { jsonFileFixture } from '@/test/fixtures/json-file';
import { composeJson } from '@/domain/json-composition';
import { projectJsonValue } from '@/domain/json-document';
import type { JsonFileSave } from '@/shared/types';
import type { ModInfoSave } from '@/shared/types';
import { createDefaultFaction } from '@/domain/json-editor/json-config-entities';
import { savedWriteFixture, sessionUpdateFixture } from '@/test/fixtures/write-result';
import {
  JSON_DOCUMENT_DEFINITIONS,
  jsonDocumentRecord,
  jsonDocumentId,
  jsonDocumentContent,
  type JsonDocumentDefinition,
  type JsonDocumentRecord,
} from '@/domain/json-editor/json-document-definitions';

import { getSchema } from '@/domain/schema/config-schema-registry';
import { deepClone } from '@/shared/lib/starsector';
import type {
  WindowFeedback,
  EntityData,
  RowData,
  JsonRecoveryRequest,
  JsonRecoveryPlan,
  WriteResult,
  IndexedConfigSave,
  SourceOptionGroup,
} from '@/shared/types';
import type { CommittedWriteEvent } from '@/shared/types';
import type * as EntityQueryServiceModule from '@/services/entity-query.service';
import type * as MiscConfigServiceModule from '@/services/misc-config.service';

vi.mock('@/services/window.service', () => ({ releaseNativeWindowTargets: vi.fn(async () => {}) }));
const mocks = vi.hoisted(() => ({
  read: vi.fn<typeof EntityQueryServiceModule.querySessionEntity>(),
  list: vi.fn<typeof EntityQueryServiceModule.querySessionEntityList>(),
  saveFile: vi.fn(),
  saveIndexed: vi.fn<typeof JsonSaveOrchestratorModule.saveIndexedEntityAction>(),
  saveMod: vi.fn<typeof JsonEntityServiceModule.saveModInfo>(),
  prepare: vi.fn<typeof JsonRecoveryServiceModule.prepareJsonSourceRecovery>(),
  recreate: vi.fn<typeof JsonRecoveryServiceModule.recreateJsonSources>(),
  complete: vi.fn(),
  readMisc: vi.fn<typeof MiscConfigServiceModule.queryMiscConfigFile>(),
  saveMisc: vi.fn<typeof MiscConfigServiceModule.saveMiscConfig>(),
  listeners: new Set<(event: CommittedWriteEvent) => Promise<void>>(),
}));
vi.mock('@/services/entity-query.service', async (original) => ({
  ...(await original<typeof EntityQueryServiceModule>()),
  querySessionEntity: mocks.read,
  querySessionEntityList: mocks.list,
}));
vi.mock('@/app/composables/use-core-schema', () => ({ useCoreSchema: () => ({ getMergedSchema: getSchema }) }));
vi.mock('@/services/json-file.service', async (original) => ({
  ...(await original<typeof JsonFileServiceModule>()),
  readJsonDocument: async () => null,
}));
vi.mock('@/services/json-recovery.service', () => ({ prepareJsonSourceRecovery: mocks.prepare, recreateJsonSources: mocks.recreate }));
vi.mock('@/services/json-entity.service', async (original) => ({
  ...(await original<typeof JsonEntityServiceModule>()),
  saveModInfo: mocks.saveMod,
}));
vi.mock('@/services/misc-config.service', async (original) => ({
  ...(await original<typeof MiscConfigServiceModule>()),
  queryMiscConfigFile: mocks.readMisc,
  saveMiscConfig: mocks.saveMisc,
}));
vi.mock('@/orchestrators/json-save.orchestrator', () => ({
  saveJsonFileAction: (_kind: string, ...args: unknown[]) => mocks.saveFile(...args),
  saveIndexedEntityAction: mocks.saveIndexed,
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  beginSavedWrite: (await import('@/test/unit/project-changes')).withSavedCompletion(() => mocks.complete()),
  listenSavedIdentity: async (handler: (event: CommittedWriteEvent) => Promise<void>) => {
    mocks.listeners.add(handler);
    return () => mocks.listeners.delete(handler);
  },
}));
let feedback: WindowFeedback;
let entities: Map<string, EntityData>;
let commit: number;
enableAutoUnmount(afterEach);
const definitions = Object.values(JSON_DOCUMENT_DEFINITIONS).filter(
  (definition): definition is JsonDocumentDefinition & { kind: Exclude<JsonDocumentDefinition['kind'], 'misc-config'> } =>
    definition.kind !== 'misc-config',
);
function record(definition: JsonDocumentDefinition, id = 'a', sessionId = 's1', modRoot = 'M:/one'): JsonDocumentRecord {
  if (definition.kind === 'misc-config')
    return {
      target: { sessionId, modRoot, kind: definition.kind, id: 'strings', entity: null },
      value: { file: {} },
      document: jsonFileFixture({}),
      baseVersions: [{ path: modRoot + '/data/strings/strings.json', fingerprint: 'v1' }],
      resources: {},
    };
  if (definition.kind === 'mod-info')
    return {
      target: { sessionId, modRoot, kind: definition.kind, id: 'mod-info', entity: null },
      value: { file: { id: 'mod', name: 'Saved', version: '1.0', gameVersion: '0.98a' } },
      document: jsonFileFixture({ id: 'mod', name: 'Saved', version: '1.0', gameVersion: '0.98a' }),
      baseVersions: [{ path: modRoot + '/mod_info.json', fingerprint: 'v1' }],
      resources: {},
    };
  const entity = jsonEntityFixture(definition.kind, id, 'Saved', modRoot);
  if (definition.kind === 'variant') (entity.data as RowData).weaponGroups = [];
  if (definition.kind === 'faction')
    entity.data = {
      ...createDefaultFaction(id),
      crest: 'graphics/factions/neutral_traders.png',
      factionDoctrine: {
        warships: 5,
        carriers: 2,
        phaseShips: 0,
        officerQuality: 3,
        shipQuality: 3,
        numShips: 3,
        shipSize: 3,
        aggression: 3,
      },
      ...(entity.data as RowData),
    };
  entities.set(sessionId + ':' + definition.kind + ':' + id, entity);
  return jsonDocumentRecord(sessionId, modRoot, entity);
}
function document(definition = JSON_DOCUMENT_DEFINITIONS.variants, id = 'a', sessionId = 's1', modRoot = 'M:/one') {
  return useJsonDocumentSession(definition, record(definition, id, sessionId, modRoot), feedback);
}
function edit(doc: ReturnType<typeof document>, definition: JsonDocumentDefinition, name: string, id?: string) {
  const value = deepClone(doc.draftValue.value);
  const data = jsonDocumentContent(definition.kind, value);
  data[
    definition.kind === 'mission'
      ? 'title'
      : definition.kind === 'skin'
        ? 'hullName'
        : definition.kind === 'mod-info'
          ? 'name'
          : 'displayName'
  ] = name;
  if (id) (definition.kind === 'mission' ? (value.list as RowData) : data)[definition.idField] = id;
  doc.draftValue.value = value;
}
function receipt(before: EntityData | null, after: EntityData | null): WriteResult {
  const result = savedWriteFixture();
  commit++;

  result.baseVersions = (after?.baseVersions ?? [{ path: 'M:/one/mod_info.json' }]).map((version) => ({
    ...version,
    fingerprint: 'v' + commit,
  }));
  if (before && after) result.identityChanges = [{ before: before.target, after: after.target }];
  return result;
}
async function prepare(request: JsonRecoveryRequest): Promise<JsonRecoveryPlan> {
  const { origin, sessionId, modRoot } = request;
  if (origin.kind === 'entity') {
    const entity = entities.get(sessionId + ':' + origin.target.kind + ':' + origin.target.id)!;
    const data = entity.data as RowData;
    return {
      request,
      missingPaths: [],
      documents: { [entity.kind === 'mission' ? 'descriptor' : 'file']: entity.document! },
      baseVersions: entity.baseVersions,
      currentSources:
        entity.kind === 'mission'
          ? { descriptor: data.descriptor!, text: data.text!, index: { rows: [{ isComment: false, data: data.list! }] } }
          : { file: data },
      composition: entity.composition,
      resourceRefs: entity.resourceRefs,
    };
  }
  const manifest = useProjectStore().getManifest(modRoot)!;
  return {
    request,
    missingPaths: [],
    documents: { file: jsonFileFixture(origin.kind === 'modInfo' ? manifest.modInfo! : {}) },
    baseVersions: manifest.baseVersions,
    currentSources: { file: origin.kind === 'modInfo' ? manifest.modInfo! : {} },
    composition: null,
    resourceRefs: {},
  };
}
beforeEach(() => {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ editHistoryLimit: 2 }));
  vi.clearAllMocks();
  mocks.listeners.clear();
  entities = new Map();
  commit = 1;
  for (const [session, root] of [
    ['s1', 'M:/one'],
    ['s2', 'M:/two'],
  ]) {
    const manifest = sessionUpdateFixture(session!, root!).content.manifest;
    manifest.modInfo = { id: 'mod', name: 'Saved', version: '1.0', gameVersion: '0.98a' };
    useProjectStore().registerProjectManifest(manifest);
  }
  feedback = {
    fileActions: vi.fn(() => []),
    choose: vi.fn(async () => 'recreate'),
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    confirmWarning: vi.fn((options) => options.onConfirm()),
    confirmDanger: vi.fn(),
  };
  mocks.complete.mockResolvedValue(undefined);
  mocks.readMisc.mockResolvedValue({
    kind: 'strings',
    path: 'M:/one/data/strings/strings.json',
    relPath: 'data/strings/strings.json',
    data: {},
    document: jsonFileFixture({}),
    composition: { layers: [], excluded: [], replace: false },
    baseVersions: [{ path: 'M:/one/data/strings/strings.json', fingerprint: 'v1' }],
  });
  mocks.saveMisc.mockImplementation(async (payload) => ({
    ...receipt(null, null),
    content: { target: { kind: 'json', origin: { kind: 'modInfo' } }, value: jsonFileFixture(projectJsonValue(payload.document.content)) },
    baseVersions: payload.baseVersions.map((v: { path: string }) => ({ ...v, fingerprint: 'saved' })),
  }));
  mocks.read.mockImplementation(async (session: string, kind: string, id: string) => entities.get(session + ':' + kind + ':' + id) ?? null);
  mocks.list.mockImplementation(async (sessionId, kind) =>
    [...entities.entries()].filter(([name]) => name.startsWith(sessionId + ':' + kind + ':')).map(([, entry]) => entry),
  );
  mocks.prepare.mockImplementation(prepare);
  mocks.saveFile.mockImplementation(async (write: JsonFileSave) => {
    const { sessionId: session, modRoot: root, nextId: id, previousId: previous, relPath } = write;
    const data = projectJsonValue(write.document.content) as RowData;
    const kind = relPath!.endsWith('.skin') ? 'skin' : 'variant';
    const before = entities.get(session + ':' + kind + ':' + (previous ?? id))!;
    const after = jsonEntityFixture(kind, id, '', root);
    after.data = deepClone(data);
    entities.delete(session + ':' + kind + ':' + before.id);
    entities.set(session + ':' + kind + ':' + id, after);
    const result = receipt(before, after);
    after.baseVersions = result.baseVersions;
    return {
      ...result,
      content: {
        target: { kind: 'json', origin: { kind: 'entity', target: { kind, id, relPath: after.target.write.relPath } } },
        value: { data, document: jsonFileFixture(data) },
      },
    };
  });
  mocks.saveIndexed.mockImplementation(async (write: IndexedConfigSave) => {
    const before = entities.get(write.sessionId + ':' + write.kind + ':' + write.previousId)!;
    const after = jsonEntityFixture(write.kind, write.nextId, '', write.modRoot);
    const file = projectJsonValue(write.document.content) as RowData;
    const entityData: RowData = write.kind === 'faction' ? { file } : { descriptor: file, text: write.text };
    after.data = write.kind === 'faction' ? file : { ...entityData, list: write.indexRow };
    entities.delete(write.sessionId + ':' + write.kind + ':' + before.id);
    entities.set(write.sessionId + ':' + write.kind + ':' + write.nextId, after);
    const result = receipt(before, after);
    after.baseVersions = result.baseVersions;
    return {
      ...result,
      content: {
        target: {
          kind: 'json',
          origin: { kind: 'entity', target: { kind: write.kind, id: write.nextId, relPath: after.target.write.relPath } },
        },
        value: {
          entityId: write.nextId,
          entityData,
          document: jsonFileFixture(file),
          indexRows: [{ data: write.indexRow, isComment: false }],
          indexPath: '',
          indexHeader: [],
        },
      },
    };
  });
  mocks.saveMod.mockImplementation(async (write) => ({
    ...receipt(null, null),
    baseVersions: [{ path: write.modRoot + '/mod_info.json', fingerprint: 'v2' }],
    content: { target: { kind: 'json', origin: { kind: 'modInfo' } }, value: jsonFileFixture(projectJsonValue(write.document.content)) },
  }));
});
afterEach(() => {
  useJsonEditorStore().releaseSession('s1');
  useJsonEditorStore().releaseSession('s2');
});
function inheritedVariant(...names: string[]): NonNullable<EntityData['composition']> {
  return {
    replace: false,
    excluded: [],
    layers: names.map((name) => {
      const root = 'M:/source-' + name,
        relPath = 'data/variants/a.variant',
        path = root + '/' + relPath;
      return {
        data: { displayName: name },
        version: { path, fingerprint: name },
        replace: false,
        source: { source: 'reference', root, relPath, path, reference: { sessionId: 'ref-' + name, modRoot: root } },
      };
    }),
  };
}
function sparseVariant() {
  const entity = jsonEntityFixture('variant');
  entity.data = { variantId: 'a', hullId: 'hull', weaponGroups: [] };
  entity.composition = inheritedVariant('old');
  entities.set('s1:variant:a', entity);
  const bind = () => useJsonDocumentSession(JSON_DOCUMENT_DEFINITIONS.variants, jsonDocumentRecord('s1', 'M:/one', entity), feedback);
  const doc = bind();
  const effective = () => composeJson(doc.draftValue.value, doc.composition.value);
  return { entity, doc, bind, effective };
}
describe('complete JSON document runtime', () => {
  it('limits idle sessions across Mods and releases both listeners and save registrations', async () => {
    const store = useJsonEditorStore(),
      commands = useSaveCommandStore(),
      definition = JSON_DOCUMENT_DEFINITIONS.variants;
    const open = (id: string) => document(definition, id);
    const first = open('first'),
      oldest = open('oldest');
    for (let i = 0; i < 62; i++) open('idle' + i);
    expect(open('first')).toBe(first);
    const other = document(definition, 'first', 's2', 'M:/two');
    await flushPromises();
    expect(store.documentStates('s1')).toHaveLength(63);
    expect(store.documentStates('s1')).toContain(first);
    expect(store.documentStates('s1')).not.toContain(oldest);
    expect(store.documentStates('s2')).toEqual([other]);
    for (let i = 0; i < 100; i++) open('extra' + i);
    await flushPromises();
    expect(store.documentStates('s1')).toHaveLength(64);
    expect(store.documentStates('s2')).toEqual([]);
    expect(mocks.listeners.size).toBe(64);
    expect(projectChangeListeners.size).toBe(64);
    expect(commands.participantsForSession('s1', 'M:/one')).toHaveLength(64);
    expect(open('oldest')).not.toBe(oldest);
    store.releaseSession('s1');
    await flushPromises();
    expect(mocks.listeners.size).toBe(0);
    expect(projectChangeListeners.size).toBe(0);
    expect(commands.editTargets).toEqual([]);
    expect(commands.closePreparations()).toEqual([]);
  });
  it('keeps an inactive target while its identity read is pending and reclaims the new key later', async () => {
    const store = useJsonEditorStore(),
      definition = JSON_DOCUMENT_DEFINITIONS.variants;
    const original = document();
    const before = entities.get('s1:variant:a')!,
      after = jsonEntityFixture('variant', 'renamed', 'New name');
    entities.set('s1:variant:renamed', after);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.read.mockImplementationOnce(async () => {
      await gate;
      return after;
    });
    const result = receipt(before, after);
    const adopting = Promise.all(
      [...mocks.listeners].map((listener) =>
        listener({ originWindowLabel: 'other', reason: 'save', sessionId: 's1', modRoot: 'M:/one', result }),
      ),
    );
    await flushPromises();
    expect(original.reclaimable.value).toBe(false);
    for (let i = 0; i < 70; i++) document(definition, 'pending' + i);
    expect(store.documentStates('s1')).toContain(original);
    finish();
    await adopting;
    expect(original.target.value?.id).toBe('renamed');
    expect(original.reclaimable.value).toBe(true);
    expect(useJsonDocumentSession(definition, jsonDocumentRecord('s1', 'M:/one', after), feedback)).toBe(original);
    for (let i = 0; i < 70; i++) document(definition, 'done' + i);
    expect(store.documentStates('s1')).not.toContain(original);
    expect(store.documentStates('s1')).toHaveLength(64);
  });
  it('protects active, dirty, raw, undo, redo, missing, queued and close-prepared sessions independently', async () => {
    const store = useJsonEditorStore(),
      commands = useSaveCommandStore(),
      definition = JSON_DOCUMENT_DEFINITIONS.variants;
    const open = (id: string) => document(definition, id);
    const active = open('active'),
      dirty = open('dirty'),
      raw = open('raw'),
      undo = open('undo'),
      redo = open('redo'),
      missing = open('missing'),
      queued = open('queued'),
      prepared = open('prepared');
    active.setActive(true, true);
    edit(dirty, definition, 'Local');
    const input = ref(true);
    raw.inputs.register({ key: 'name', label: 'Name', dirty: input, focus: vi.fn(), cancel: vi.fn(), commit: () => null });
    edit(undo, definition, 'Persisted');
    expect((await undo.save()).status).toBe('saved');
    await savedContentWorks.at(-1)!.content;
    expect(undo.dirty.value).toBe(false);
    edit(redo, definition, 'Future');
    await redo.undo();
    expect(redo.dirty.value).toBe(false);
    missing.sourceMissing.value = true;
    const participant = (owner: ReturnType<typeof document>) =>
      commands.participantsForSession('s1', 'M:/one').find(({ participant }) => participant.targetKey.value === owner.targetKey.value)!
        .participant;
    const resume = participant(prepared).editing!.draftSession.prepareClose!();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const pending = commands.requestSave(participant(queued), async () => {
      await gate;
      return { status: 'noop' };
    });
    for (let i = 0; i < 90; i++) open('other' + i);
    const kept = store.documentStates('s1');
    for (const owner of [active, dirty, raw, undo, redo, missing, queued, prepared]) {
      expect(kept).toContain(owner);
      expect(owner.reclaimable.value).toBe(false);
    }
    expect(kept).toHaveLength(72);
    expect(dirty.draftValue.value.displayName).toBe('Local');
    expect(raw.inputs.dirty.value).toBe(true);
    expect(await undo.undo()).toBe(true);
    expect(undo.draftValue.value.displayName).toBe('Saved');
    expect(await redo.redo()).toBe(true);
    expect(redo.draftValue.value.displayName).toBe('Future');
    input.value = false;
    missing.sourceMissing.value = false;
    active.setActive(false);
    finish();
    await pending;
    await resume();
    for (let i = 0; i < 90; i++) open('next' + i);
    for (const owner of [active, raw, missing, queued, prepared]) expect(store.documentStates('s1')).not.toContain(owner);
    expect(store.documentStates('s1')).toHaveLength(67);
  });
  it.each([true, false].flatMap((active) => [true, false].map((dirty) => ({ active, dirty }))))(
    'updates inherited values, order and removal with active=$active and dirty=$dirty',
    async ({ active, dirty }) => {
      const { entity, doc, bind, effective } = sparseVariant();
      doc.setActive(true, true);
      if (dirty) doc.draftValue.value = { ...doc.draftValue.value, fluxVents: 7 };
      if (!active) doc.setActive(false);
      const draft = doc.draftValue.value,
        version = doc.record.value.baseVersions,
        local = doc.record.value.document;
      const cancel = vi.fn(),
        commit = vi.fn(() => null);
      const release = doc.inputs.register({ key: 'raw', label: 'raw', dirty: ref(dirty), focus: vi.fn(), cancel, commit });
      expect(effective().displayName).toBe('old');
      for (const names of [['new'], ['first', 'second'], ['second', 'first'], [], ['again']]) {
        entity.composition = names.length ? inheritedVariant(...names) : null;
        entity.resourceRefs = names.length
          ? { icon: { ownerKind: 'variant', ownerId: 'a', key: 'icon', source: 'core', relPath: names[0] + '.png' } }
          : {};
        await projectChangeFixture('s1', { ...savedWriteFixture().invalidation, session: true });
        expect(effective().displayName).toBe(names.at(-1));
        expect(doc.composition.value).toEqual(entity.composition ?? undefined);
        expect(doc.record.value.resources).toEqual(entity.resourceRefs);
        expect(doc.record.value.document).toBe(local);
        expect(doc.record.value.baseVersions).toBe(version);
        expect(doc.draftValue.value).toBe(draft);
        expect(doc.dirty.value).toBe(dirty);
        expect(doc.externalUpdateNotice.value).toBe('');
      }
      expect(mocks.prepare).toHaveBeenCalledTimes(active ? 5 : 0);
      expect(mocks.list).toHaveBeenCalledTimes(active ? 0 : 5);
      entity.composition = inheritedVariant('rebound');
      expect(bind()).toBe(doc);
      expect(effective().displayName).toBe('rebound');
      expect(doc.draftValue.value.displayName).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      release();
      if (dirty) {
        expect(effective().fluxVents).toBe(7);
        expect(await doc.undo()).toBe(true);
        expect(effective().fluxVents).toBeUndefined();
        expect(effective().displayName).toBe('rebound');
      }
    },
  );
  it('keeps pending external files distinct from local input and invalidates an older layer read', async () => {
    const { entity, doc, effective } = sparseVariant();
    let finish!: (plan: JsonRecoveryPlan) => void;
    mocks.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    doc.setActive(true);
    const late = await prepare(mocks.prepare.mock.lastCall![0]);
    doc.draftValue.value = { ...doc.draftValue.value, fluxVents: 7 };
    entity.composition = inheritedVariant('new');
    const previous = entity.baseVersions;
    entity.baseVersions = previous.map((item) => ({ ...item, fingerprint: 'other' }));
    const change = () => projectChangeFixture('s1', { ...savedWriteFixture().invalidation, session: true });
    await change();
    finish(late);
    await flushPromises();
    expect(effective()).toMatchObject({ displayName: 'new', fluxVents: 7 });
    expect(doc.externalUpdateNotice.value).toContain('外部版本');
    expect(doc.externalUpdateNotice.value).toContain('未保存的修改');
    expect(doc.record.value.baseVersions).toEqual(previous);
    entity.baseVersions = previous;
    await change();
    expect(doc.externalUpdateNotice.value).toBe('');
    expect(doc.dirty.value).toBe(true);
  });
  it('applies a queued layer refresh after save without consuming a later edit or the history', async () => {
    const { doc, effective } = sparseVariant();
    doc.setActive(true, true);
    doc.draftValue.value = { ...doc.draftValue.value, fluxVents: 4 };
    const writer = mocks.saveFile.getMockImplementation()!;
    mocks.saveFile.mockImplementationOnce(async (...args: unknown[]) => {
      await projectChangeFixture('s1', { ...savedWriteFixture().invalidation, session: true });
      doc.draftValue.value = { ...doc.draftValue.value, fluxVents: 7 };
      const result = await writer(...args);
      entities.get('s1:variant:a')!.composition = inheritedVariant('after');
      return result;
    });
    expect((await doc.save()).status).toBe('saved');
    await savedContentWorks.at(-1)!.content;
    expect(mocks.saveFile).toHaveBeenCalledOnce();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(doc.externalUpdateNotice.value).toBe('');
    expect(effective()).toMatchObject({ displayName: 'after', fluxVents: 7 });
    expect(await doc.undo()).toBe(true);
    expect(effective()).toMatchObject({ displayName: 'after', fluxVents: 4 });
    expect(doc.dirty.value).toBe(false);
  });
  it('aggregates unmounted field errors, rejects the captured draft and preserves undo through correction', async () => {
    const doc = document();
    const original = deepClone(doc.draftValue.value);
    doc.draftValue.value = { ...original, hullId: [], weaponGroups: [{ mode: 'LINKED', autofire: 'invalid', weapons: {} }] };
    expect(doc.problems.issues.value.map((issue) => issue.path)).toEqual(['hullId', 'weaponGroups[0]["autofire"]']);
    await expect(doc.save()).rejects.toMatchObject({ action: 'json-validation' });
    expect(mocks.saveFile).not.toHaveBeenCalled();
    expect(doc.dirty.value).toBe(true);
    expect(doc.problems.issues.value).toHaveLength(2);
    expect(await doc.undo()).toBe(true);
    expect(doc.draftValue.value).toEqual(original);
    expect(doc.problems.issues.value).toEqual([]);
    expect(await doc.redo()).toBe(true);
    doc.draftValue.value = { ...original, displayName: 'Corrected' };
    expect((await doc.save()).status).toBe('saved');
    expect(mocks.saveFile).toHaveBeenCalledOnce();
    expect(doc.problems.issues.value).toEqual([]);
  });
  it('checks inherited effective fields and keeps a sparse local faction draft unchanged', () => {
    const initial = record(JSON_DOCUMENT_DEFINITIONS.factions);
    const file = initial.value.file as RowData;
    initial.value = { file: { displayName: 'Local' } };
    initial.document = jsonFileFixture({ displayName: 'Local' });
    initial.composition = {
      replace: false,
      excluded: [],
      layers: [
        {
          data: { ...file, color: [0, 0, 0, 300] },
          replace: false,
          version: { path: 'C:/game/data/world/factions/a.faction', fingerprint: 'core-v1' },
          source: {
            source: 'core',
            root: 'C:/game',
            path: 'C:/game/data/world/factions/a.faction',
            relPath: 'data/world/factions/a.faction',
          },
        },
      ],
    };
    const doc = useJsonDocumentSession(JSON_DOCUMENT_DEFINITIONS.factions, initial, feedback);
    expect(doc.problems.issues.value.map((issue) => issue.path)).toEqual(['file.color']);
    expect(doc.draftValue.value).toEqual({ file: { displayName: 'Local' } });
    expect(doc.dirty.value).toBe(false);
  });
  it('adds a slot only after selection and transfers the weapon with one undo', async () => {
    const doc = document();
    doc.draftValue.value = { ...doc.draftValue.value, weaponGroups: [{ weapons: { A: 'gun' } }, { weapons: { B: 'other' } }] };
    const before = deepClone(doc.draftValue.value);
    const selectStub = defineComponent({ extends: nSelect, methods: { focusInput: vi.fn() } });
    const field = getSchema('variant')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'weaponGroups')!;
    const view = mount(
      {
        setup() {
          provideFieldInputs(doc.inputs);
          provideAppFeedback(feedback);
          return () =>
            h(SchemaFieldRenderer, {
              field,
              value: doc.draftValue.value.weaponGroups,
              runtimeContext: {
                sessionId: 's1',
                modRoot: 'M:/one',
                querySourceOptions: async (): Promise<SourceOptionGroup[]> => [
                  {
                    origin: 'mod',
                    options: ['A', 'B'].map((value) => ({ value, label: value, origin: 'mod', resourceRef: null, description: null })),
                  },
                ],
              },
              onUpdate: (update) => {
                if (update.kind === 'set') doc.draftValue.value = { ...doc.draftValue.value, weaponGroups: update.value as RowData[] };
              },
            });
        },
      },
      { global: { stubs: { ...editorUiStubs, 'n-select': selectStub } } },
    );
    await flushPromises();
    const destination = view.get('[data-field-path=\'weaponGroups[1]["weapons"]\']');
    await destination.findAll('button').at(-1)!.trigger('click');
    expect(doc.draftValue.value).toEqual(before);
    await destination.findAll('select').at(-1)!.trigger('keydown', { key: 'Escape' });
    expect(doc.draftValue.value).toEqual(before);
    await destination.findAll('button').at(-1)!.trigger('click');
    const picker = view
      .findAllComponents(selectStub)
      .filter((select) => destination.element.contains(select.get('select').element))
      .at(-1)!;
    picker.vm.$emit('update:show', false);
    picker.vm.$emit('update:value', 'A');
    await flushPromises();
    expect(doc.draftValue.value.weaponGroups).toEqual([{ weapons: {} }, { weapons: { B: 'other', A: 'gun' } }]);
    expect(await doc.undo()).toBe(true);
    expect(doc.draftValue.value).toEqual(before);
  });
  it('accepts a freshly read file without another request and refreshes once on return', async () => {
    const doc = document(JSON_DOCUMENT_DEFINITIONS['misc-config']);
    doc.setActive(true, true);
    await flushPromises();
    expect(mocks.readMisc).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    doc.setActive(false);
    doc.setActive(true);
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.readMisc).not.toHaveBeenCalled();
  });
  it('rejects a late refresh after page departure and accepts the next lifetime', async () => {
    const doc = document();
    let complete!: (plan: JsonRecoveryPlan) => void;
    mocks.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    doc.setActive(true);
    doc.setActive(false);
    const request: JsonRecoveryRequest = { sessionId: 's1', modRoot: 'M:/one', origin: { kind: 'modInfo' } };
    complete({ request, baseVersions: [], missingPaths: ['late'], currentSources: {}, documents: {}, composition: null, resourceRefs: {} });
    await flushPromises();
    expect(doc.sourceMissing.value).toBe(false);
    expect(doc.draftValue.value.displayName).toBe('Saved');
    doc.setActive(true);
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(feedback.error).not.toHaveBeenCalled();
  });
  it('revokes an earlier source snapshot when a local edit commits', async () => {
    const doc = document();
    let complete!: (plan: JsonRecoveryPlan) => void;
    mocks.prepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    doc.setActive(true);
    const request = mocks.prepare.mock.lastCall![0] as JsonRecoveryRequest;
    const snapshot = await prepare(request);
    edit(doc, JSON_DOCUMENT_DEFINITIONS.variants, 'Local');
    complete({ ...snapshot, baseVersions: snapshot.baseVersions.map((version) => ({ ...version, fingerprint: 'late' })) });
    await flushPromises();
    expect(doc.draftValue.value.displayName).toBe('Local');
    expect(doc.externalUpdateNotice.value).toBe('');
    expect(doc.record.value.baseVersions[0]!.fingerprint).toBe('v1');
  });
  it('retains numeric strings, draft history and newer edits across a misc config save', async () => {
    const doc = document(JSON_DOCUMENT_DEFINITIONS['misc-config']);
    expect(doc.schema.value.id).toBe('strings');
    doc.draftValue.value = { file: { 'group.一': { line: '001' } } };
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const original = mocks.saveMisc.getMockImplementation()!;
    mocks.saveMisc.mockImplementationOnce(async (payload, edits, request) => {
      await gate;
      return original(payload, edits, request);
    });
    const saving = doc.save();
    await flushPromises();
    doc.draftValue.value = { file: { 'group.一': { line: ' 123\n$token ' } } };
    finish();
    expect((await saving).status).toBe('saved');
    expect(mocks.saveMisc.mock.lastCall![0].kind).toBe('strings');
    expect(projectJsonValue(mocks.saveMisc.mock.lastCall![0].document.content)).toEqual({ 'group.一': { line: '001' } });
    expect(doc.dirty.value).toBe(true);
    expect(doc.draftValue.value.file).toEqual({ 'group.一': { line: ' 123\n$token ' } });
    expect(await doc.undo()).toBe(true);
    expect(doc.dirty.value).toBe(false);
    expect(await doc.redo()).toBe(true);
    expect(doc.dirty.value).toBe(true);
    expect(document(JSON_DOCUMENT_DEFINITIONS['misc-config'])).toBe(doc);
    useJsonEditorStore().releaseSession('s1');
    expect(useSaveCommandStore().editTargets).toHaveLength(0);
  });
  it('retains misc config edits on write failure and reports a missing source through recovery', async () => {
    const doc = document(JSON_DOCUMENT_DEFINITIONS['misc-config']);
    doc.draftValue.value = { file: { dialogue: { line: 'local' } } };
    mocks.saveMisc.mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(doc.save()).rejects.toThrow();
    expect(doc.dirty.value).toBe(true);
    mocks.prepare.mockImplementation(async (request) => ({
      request,
      baseVersions: [],
      missingPaths: ['data/strings/strings.json'],
      currentSources: {},
      documents: {},
      composition: null,
      resourceRefs: {},
    }));
    doc.setActive(true);
    await flushPromises();
    expect(mocks.prepare.mock.lastCall![0].origin).toEqual({ kind: 'miscConfig', file: 'strings' });
    expect(doc.sourceMissing.value).toBe(true);
    expect(doc.draftValue.value.file).toEqual({ dialogue: { line: 'local' } });
    expect(await doc.undo()).toBe(true);
  });
  it.each(definitions)(
    '$kind retains its formal target and saves its complete content and credentials through one participant',
    async (definition) => {
      const doc = document(definition);
      edit(doc, definition, 'Submitted');
      const initial = deepClone(doc.record.value!);
      const handles = useSaveCommandStore().participantsForTargets(
        initial.baseVersions.map((version) => ({ sessionId: 's1', modRoot: 'M:/one', path: version.path })),
      );
      expect(handles).toHaveLength(1);
      expect(doc.target.value).toEqual(initial.target);
      const result = await useSaveCommandStore().requestSave(handles[0]!);
      expect(result.status).toBe('saved');
      expect(doc.dirty.value).toBe(false);
      expect(doc.record.value!.baseVersions.every((version) => version.fingerprint !== 'v1')).toBe(true);
      const call = definition.file
        ? mocks.saveFile.mock.lastCall!
        : definition.kind === 'mod-info'
          ? mocks.saveMod.mock.lastCall!
          : mocks.saveIndexed.mock.lastCall!;
      const write = call[0] as JsonFileSave | IndexedConfigSave | ModInfoSave;
      expect(write).toMatchObject({ sessionId: 's1', modRoot: 'M:/one', baseVersions: initial.baseVersions });
      if (definition.file)
        expect(projectJsonValue(write.document.content)).toEqual(
          initial.target.kind === 'variant'
            ? { variantId: 'a', hullId: 'hull', displayName: 'Submitted', weaponGroups: [] }
            : { skinHullId: 'a', baseHullId: 'hull', hullName: 'Submitted' },
        );
      else if (definition.kind === 'mod-info') expect(projectJsonValue(write.document.content)).toMatchObject({ name: 'Submitted' });
      else
        expect(call[0]).toMatchObject({
          previousId: 'a',
          baseVersions: initial.baseVersions,
          indexRow: definition.kind === 'mission' ? { mission: 'a' } : { faction: 'data/world/factions/a.faction' },
        });
      expect(await doc.undo()).toBe(true);
      expect(doc.dirty.value).toBe(true);
      expect(await doc.redo()).toBe(true);
      expect(doc.dirty.value).toBe(false);
      expect(feedback.success).toHaveBeenCalledOnce();
    },
  );
  it.each(definitions)('$kind isolates document lifetime, input, baseline and bounded history by session', async (definition) => {
    const a = document(definition);
    edit(a, definition, 'One');
    edit(a, definition, 'Two');
    edit(a, definition, 'Three');
    a.setActive(false);
    const same = document(definition);
    expect(same).toBe(a);
    const other = document(definition, 'a', 's2', 'M:/two');
    expect(other.draftValue.value).toEqual(other.record.value!.value);
    expect(await a.undo()).toBe(true);
    expect(await a.undo()).toBe(true);
    expect(await a.undo()).toBeNull();
    useJsonEditorStore().releaseSession('s1');
    expect(useSaveCommandStore().editTargets.filter((target) => target.sessionId === 's1')).toEqual([]);
    expect(other.target.value!.sessionId).toBe('s2');
    expect(mocks.listeners.size).toBe(definition.kind === 'mod-info' ? 0 : 1);
  });
  it('trims existing active and inactive histories immediately without dropping redo', async () => {
    const settings = useSettingsStore();
    settings.setEditHistoryLimit(3);
    const definition = JSON_DOCUMENT_DEFINITIONS.variants;
    const docs = [document(definition, 'one'), document(definition, 'two')];
    for (const doc of docs) {
      doc.setActive(true, true);
      for (const name of ['First', 'Second', 'Third']) edit(doc, definition, name);
      expect(await doc.undo()).toBe(true);
      doc.setActive(false);
    }
    docs[0]!.setActive(true, true);
    settings.setEditHistoryLimit(1);
    for (const doc of docs) {
      expect(doc.canRedo.value).toBe(true);
      expect(await doc.undo()).toBe(true);
      expect(doc.draftValue.value.displayName).toBe('First');
      expect(doc.canUndo.value).toBe(false);
      expect(await doc.undo()).toBeNull();
      expect(await doc.redo()).toBe(true);
      expect(await doc.redo()).toBe(true);
      expect(doc.draftValue.value.displayName).toBe('Third');
      expect(await doc.undo()).toBe(true);
      expect(await doc.undo()).toBeNull();
    }
    settings.setEditHistoryLimit(2);
    for (const doc of docs) {
      edit(doc, definition, 'Fourth');
      edit(doc, definition, 'Fifth');
      expect(await doc.undo()).toBe(true);
      expect(await doc.undo()).toBe(true);
      expect(doc.draftValue.value.displayName).toBe('Second');
    }
  });
  it.each(definitions)('$kind retains newer edits and undo while accepting the actual written baseline', async (definition) => {
    const doc = document(definition);
    edit(doc, definition, 'Submitted');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const writer = definition.file ? mocks.saveFile : definition.kind === 'mod-info' ? mocks.saveMod : mocks.saveIndexed;
    const original = writer.getMockImplementation()!;
    writer.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return original(...args);
    });
    const saving = doc.save();
    const repeated = doc.save();
    await flushPromises();
    edit(doc, definition, 'Later');
    await doc.undo();
    await doc.undo();
    finish();
    expect(await repeated).toEqual(await saving);
    expect(doc.dirty.value).toBe(true);
    expect(doc.record.value!.value).not.toEqual(doc.draftValue.value);
    expect(await doc.redo()).toBe(true);
    expect(doc.dirty.value).toBe(false);
    expect(writer).toHaveBeenCalledOnce();
  });
  it('rejects raw input without consuming history or queueing a disk write', async () => {
    const doc = document();
    edit(doc, JSON_DOCUMENT_DEFINITIONS.variants, 'Draft');
    const dirty = ref(true),
      focus = vi.fn();
    doc.inputs.register({ key: 'name', label: 'Name', dirty, focus, cancel: vi.fn(), commit: () => 'Invalid' });
    await expect(doc.save()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    await expect(doc.undo()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(focus).toHaveBeenCalledTimes(2);
    expect(mocks.saveFile).not.toHaveBeenCalled();
    dirty.value = false;
    expect(await doc.undo()).toBe(true);
  });
  it.each(
    definitions
      .filter((definition) => definition.kind !== 'mod-info')
      .flatMap((definition) => [false, true].flatMap((dirty) => [false, true].map((active) => ({ definition, dirty, active })))),
  )(
    '$definition.kind accepts a rename with dirty=$dirty and active=$active, preserving mapped history',
    async ({ definition, dirty, active }) => {
      const doc = document(definition);
      doc.setActive(active);
      await flushPromises();
      if (dirty) edit(doc, definition, 'Local');
      vi.mocked(feedback.choose).mockResolvedValueOnce('follow');
      const before = entities.get('s1:' + definition.kind + ':a')!,
        after = jsonEntityFixture(definition.kind as 'faction' | 'mission' | 'variant' | 'skin', 'next', 'External');
      const file = definition.kind === 'mission' ? ((after.data as RowData).descriptor as RowData) : (after.data as RowData);
      file.peer = { value: 73, list: [9, 8] };
      entities.set('s1:' + definition.kind + ':next', after);
      const result = receipt(before, after);
      await Promise.all(
        [...mocks.listeners].map((listener) =>
          listener({ originWindowLabel: 'peer', reason: 'save', sessionId: 's1', modRoot: 'M:/one', result }),
        ),
      );
      if (dirty) {
        expect(doc.target.value!.id).toBe('next');
        doc.setActive(true);
        await flushPromises();

        expect(doc.dirty.value).toBe(true);
        if (active) {
          expect(feedback.choose).toHaveBeenCalledOnce();
          const confirmation = vi.mocked(feedback.choose).mock.lastCall![0];
          expect(confirmation.content).toContain('next');
          expect(confirmation.content).toContain('撤销');
          expect(confirmation.choices[0]!.label).toBe('保留修改并继续');
        } else expect(feedback.choose).not.toHaveBeenCalled();
        const local = deepClone(doc.draftValue.value);
        expect(jsonDocumentContent(definition.kind, local).peer).toEqual(file.peer);
        const field = definition.kind === 'mission' ? 'title' : definition.kind === 'skin' ? 'hullName' : 'displayName';
        expect(jsonDocumentContent(definition.kind, local)[field]).toBe('Local');
        expect(await doc.undo()).toBe(true);
        expect(jsonDocumentId(definition, doc.draftValue.value)).toBe('next');
        expect(jsonDocumentContent(definition.kind, doc.draftValue.value)).toEqual(file);
        expect(doc.dirty.value).toBe(false);
        expect(await doc.redo()).toBe(true);
        expect(doc.draftValue.value).toEqual(local);
      }
      expect(doc.target.value!.entity).toEqual(after.target);
      expect(doc.target.value!.id).toBe('next');
    },
  );
  it('retries synchronization through the saved receipt with one identity acceptance and no repeated write', async () => {
    const doc = document();
    edit(doc, JSON_DOCUMENT_DEFINITIONS.variants, 'Draft', 'next');
    mocks.complete.mockRejectedValueOnce(new Error('broadcast'));
    await doc.save();
    await expect(savedContentWorks.at(-1)!.content).rejects.toThrow('broadcast');
    const target = doc.target.value;
    edit(doc, JSON_DOCUMENT_DEFINITIONS.variants, 'Later');
    expect(useSaveCommandStore().waitForSaves()).toBeUndefined();
    await savedContentWorks.at(-1)!.retryContent();
    expect(doc.target.value).toBe(target);
    expect(mocks.saveFile).toHaveBeenCalledOnce();
    expect(doc.dirty.value).toBe(true);
    expect(feedback.success).toHaveBeenCalledOnce();
  });
  it.each([true, false])('distinguishes a missing mission row from a missing list file (exists=%s)', async (exists) => {
    const doc = document(JSON_DOCUMENT_DEFINITIONS.mission);
    const path = 'data/missions/mission_list.csv';
    const current = await prepare({
      sessionId: 's1',
      modRoot: 'M:/one',
      origin: {
        kind: 'entity',
        target: {
          kind: 'mission',
          id: 'a',
          relPath: doc.record.value.target.entity!.write.relPath,
        },
      },
    });
    mocks.prepare.mockResolvedValueOnce({ ...current, missingPaths: [path], currentSources: exists ? { index: { rows: [] } } : {} });
    vi.mocked(feedback.choose).mockResolvedValueOnce(null);
    expect(await doc.recreateSources()).toBe(false);
    const content = vi.mocked(feedback.choose).mock.lastCall![0].content;
    expect(content).toContain(path);
    expect(content).toContain(exists ? '补回列表中的记录' : '重新创建列表文件');
    expect(content).not.toContain(exists ? '重新创建列表文件' : '补回列表中的记录');
    expect(mocks.recreate).not.toHaveBeenCalled();
  });
  it.each(definitions)('$kind recreates the original baseline and path while retaining draft identity and history', async (definition) => {
    const doc = document(definition);
    const baseline = deepClone(doc.record.value!);
    edit(doc, definition, 'Local', 'unsaved');
    const origin =
      definition.kind === 'mod-info'
        ? { kind: 'modInfo' as const }
        : {
            kind: 'entity' as const,
            target: { sessionId: 's1', modRoot: 'M:/one', kind: definition.kind, id: 'a', relPath: baseline.target.entity!.write.relPath },
          };
    const plan: JsonRecoveryPlan = {
      request: { sessionId: 's1', modRoot: 'M:/one', origin },
      baseVersions: baseline.baseVersions.map((version) => ({ ...version, fingerprint: null })),
      missingPaths: baseline.baseVersions.map((version) => version.path.slice('M:/one/'.length)),
      documents: {},
      currentSources: {},
      composition: null,
      resourceRefs: {},
    };
    mocks.prepare.mockResolvedValue(plan);
    const result: WriteResult<JsonRecoveryPlan> = {
      ...receipt(null, null),
      baseVersions: baseline.baseVersions.map((version) => ({ ...version, fingerprint: 'restored' })),
      content: {
        target: { kind: 'json', origin: { kind: 'modInfo' } },
        value: {
          ...plan,
          documents: { [definition.kind === 'mission' ? 'descriptor' : 'file']: baseline.document! },
          missingPaths: [],
          currentSources: definition.file
            ? { file: baseline.value }
            : definition.kind === 'mission'
              ? {
                  descriptor: baseline.value.descriptor!,
                  text: 'Body',
                  index: { rows: [{ isComment: false, data: baseline.value.list! }] },
                }
              : { file: baseline.value.file! },
        },
      },
    };
    mocks.recreate.mockResolvedValue(result);
    expect(await doc.recreateSources()).toBe(true);
    expect(mocks.recreate.mock.lastCall![0]).toMatchObject({ plan, baseline: baseline.value });
    const confirmation = vi.mocked(feedback.choose).mock.lastCall![0];
    for (const path of plan.missingPaths) expect(confirmation.content).toContain(path);
    expect(confirmation.content).toContain('未保存的修改');
    const message = vi.mocked(feedback.success).mock.lastCall![0];
    expect(message).toContain('已补回');
    expect(message).not.toContain('已保存');
    expect(doc.target.value).toEqual(baseline.target);
    expect(doc.dirty.value).toBe(true);
    expect(doc.record.value!.value).toEqual(baseline.value);
    expect(doc.sourceMissing.value).toBe(false);
    expect(await doc.undo()).toBe(true);
  });
  it.each(definitions)(
    '$kind records missing sources while preserving draft and history until explicit external acceptance',
    async (definition) => {
      const doc = document(definition),
        baseline = deepClone(doc.record.value);
      edit(doc, definition, 'Local');
      mocks.prepare.mockImplementation(async (request) => ({
        request,
        baseVersions: baseline.baseVersions,
        missingPaths: ['missing.json'],
        currentSources: {},
        documents: {},
        composition: null,
        resourceRefs: {},
      }));
      doc.setActive(true);
      await flushPromises();
      expect(doc.sourceMissing.value).toBe(true);
      expect(doc.dirty.value).toBe(true);
      mocks.prepare.mockImplementation(prepare);
      if (definition.kind === 'mod-info') {
        const manifest = useProjectStore().getManifest('M:/one')!;
        manifest.modInfo = { id: 'mod', name: 'External' };
        manifest.baseVersions = [{ path: 'M:/one/mod_info.json', fingerprint: 'external' }];
      } else {
        const entity = jsonEntityFixture(definition.kind, 'a', 'External');
        entity.baseVersions = entity.baseVersions.map((v) => ({ ...v, fingerprint: 'external' }));
        entities.set('s1:' + definition.kind + ':a', entity);
      }
      void projectChangeFixture('s1', {
        ...savedWriteFixture().invalidation,
        queryScopes: [
          {
            kind: 'entity-detail',
            entity: { kind: definition.kind === 'mod-info' ? 'variant' : definition.kind, id: 'a' },
            table: null,
            source: null,
            resource: null,
          },
        ],
      });
      await flushPromises();
      expect(doc.sourceMissing.value).toBe(false);
      expect(doc.externalUpdateNotice.value).toContain('外部版本');
      expect(doc.externalUpdateNotice.value).toContain('未保存的修改');
      expect(doc.record.value).toEqual(baseline);
      await doc.loadPendingExternal();
      expect(doc.dirty.value).toBe(false);
      expect(doc.record.value.baseVersions.every((v) => v.fingerprint === 'external')).toBe(true);
      expect(await doc.undo()).toBeNull();
    },
  );
  it.each(['cancel', 'conflict', 'reappeared', 'synchronization'] as const)(
    'finishes source recovery correctly after %s',
    async (outcome) => {
      const doc = document(),
        baseline = deepClone(doc.record.value);
      edit(doc, JSON_DOCUMENT_DEFINITIONS.variants, 'Local', 'unsaved');
      const plan = {
        request: {
          sessionId: 's1',
          modRoot: 'M:/one',
          origin: {
            kind: 'entity' as const,
            target: {
              sessionId: 's1',
              modRoot: 'M:/one',
              kind: 'variant' as const,
              id: 'a',
              relPath: baseline.target.entity!.write.relPath,
            },
          },
        },
        baseVersions: baseline.baseVersions.map((version) => ({ ...version, fingerprint: null })),
        missingPaths: [baseline.target.entity!.write.relPath],
        documents: {},
        currentSources: {},
        composition: null,
        resourceRefs: {},
      };
      mocks.prepare.mockResolvedValue({ ...plan, missingPaths: outcome === 'reappeared' ? [] : plan.missingPaths });
      if (outcome === 'cancel') vi.mocked(feedback.choose).mockResolvedValueOnce(null);
      if (outcome === 'conflict') mocks.recreate.mockRejectedValueOnce(new Error('version conflict'));
      if (outcome === 'synchronization') {
        mocks.recreate.mockResolvedValueOnce({
          ...receipt(null, null),
          baseVersions: baseline.baseVersions,
          content: {
            target: { kind: 'json', origin: { kind: 'modInfo' } },
            value: { ...plan, missingPaths: [], documents: { file: baseline.document! }, currentSources: { file: baseline.value } },
          },
        });
        mocks.complete.mockRejectedValueOnce(new Error('broadcast'));
      }
      expect(await doc.recreateSources()).toBe(outcome === 'synchronization');
      if (outcome === 'synchronization') {
        await expect(savedContentWorks.at(-1)!.content).rejects.toThrow('broadcast');
        expect(await doc.waitForSave()).toBe(true);
        await savedContentWorks.at(-1)!.retryContent();
      }
      expect(doc.target.value).toEqual(baseline.target);
      expect(doc.dirty.value).toBe(true);
      expect(jsonDocumentId(JSON_DOCUMENT_DEFINITIONS.variants, doc.draftValue.value)).toBe('unsaved');
      expect(mocks.recreate).toHaveBeenCalledTimes(outcome === 'conflict' || outcome === 'synchronization' ? 1 : 0);
      expect(feedback.success).toHaveBeenCalledTimes(outcome === 'synchronization' ? 1 : 0);
    },
  );
  it('preserves independently captured contents and later raw inputs', async () => {
    const a = document(),
      b = document(JSON_DOCUMENT_DEFINITIONS.variants, 'b');
    edit(a, JSON_DOCUMENT_DEFINITIONS.variants, 'A');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const original = mocks.saveFile.getMockImplementation()!;
    mocks.saveFile.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return original(...args);
    });
    const savingA = a.save(),
      savingB = b.save();
    const external = entities.get('s1:variant:b')!;
    external.baseVersions = external.baseVersions.map((v) => ({ ...v, fingerprint: 'latest' }));
    b.setActive(true);
    await flushPromises();
    const raw = ref(true);
    b.inputs.register({
      key: 'name',
      label: 'Name',
      dirty: raw,
      focus: vi.fn(),
      cancel: vi.fn(),
      commit: () => {
        edit(b, JSON_DOCUMENT_DEFINITIONS.variants, 'Queued latest');
        raw.value = false;
        return null;
      },
    });

    finish();
    await savingA;
    await savingB;
    expect(mocks.saveFile.mock.calls.find((call) => call[2] === 'b')).toBeUndefined();
    expect(raw.value).toBe(true);
    expect(a.dirty.value).toBe(false);
    expect(b.dirty.value).toBe(true);
  });
  it.each([JSON_DOCUMENT_DEFINITIONS.factions, JSON_DOCUMENT_DEFINITIONS.variants])(
    '$kind retries only the failed composition read after a committed rename',
    async (definition) => {
      const doc = document(definition);
      edit(doc, definition, 'Submitted', 'next');
      const failure = new Error('composition unavailable');
      mocks.read.mockRejectedValueOnce(failure);
      const written = await doc.save();
      expect(written.status).toBe('saved');
      expect(feedback.success).toHaveBeenCalledOnce();
      const handoff = savedContentWorks.at(-1)!;
      await expect(handoff.content).rejects.toBe(failure);
      expect(doc.saving.value).toBe(false);
      const target = entities.get('s1:' + definition.kind + ':next')!;
      target.composition = { layers: [], excluded: ['actual'], replace: false };
      edit(doc, definition, 'Later');
      await handoff.retryContent();
      expect(mocks.read.mock.calls.map(([sessionId, kind, id]) => [sessionId, kind, id])).toEqual([
        ['s1', definition.kind, 'next'],
        ['s1', definition.kind, 'next'],
      ]);
      expect(doc.target.value!.id).toBe('next');
      expect(doc.composition.value?.excluded).toEqual(['actual']);
      expect(jsonDocumentContent(definition.kind, doc.draftValue.value).displayName).toBe('Later');
      expect(doc.dirty.value).toBe(true);
      await doc.undo();
      expect(jsonDocumentContent(definition.kind, doc.draftValue.value).displayName).toBe('Submitted');
      expect(doc.dirty.value).toBe(false);
      expect(mocks.saveIndexed.mock.calls.length + mocks.saveFile.mock.calls.length).toBe(1);
      expect(releaseNativeWindowTargets).toHaveBeenCalledExactlyOnceWith('fixture-save');
      expect(feedback.success).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])('adopts the actual composition after saving with path change=%s', async (renamed) => {
    const definition = JSON_DOCUMENT_DEFINITIONS.factions;
    const initial = record(definition);
    initial.composition = { layers: [], excluded: ['retained'], replace: false };
    const doc = useJsonDocumentSession(definition, initial, feedback);
    const writer = mocks.saveIndexed.getMockImplementation()!;
    mocks.saveIndexed.mockImplementationOnce(async (write: IndexedConfigSave) => {
      const saved = (await writer(write, []))!;
      entities.get(write.sessionId + ':faction:' + write.nextId)!.composition = { layers: [], excluded: [], replace: false };
      if (!renamed) {
        saved.identityChanges[0]!.after.write = { ...initial.target.entity!.write };
      }
      return saved;
    });
    edit(doc, definition, 'Saved', 'next');
    expect((await doc.save()).status).toBe('saved');
    expect(mocks.read).toHaveBeenCalledTimes(Number(renamed));
    expect(doc.composition.value?.excluded).toEqual(renamed ? [] : ['retained']);
  });

  it.each([undefined, 'new_mod'])('retains the fixed mod_info session when saving a name and authored id %s', async (newId) => {
    const definition = JSON_DOCUMENT_DEFINITIONS['mod-info'];
    const doc = document(definition),
      key = doc.targetKey.value;
    edit(doc, definition, 'Edited', newId);
    expect((await doc.save()).status).toBe('saved');
    expect(doc.targetKey.value).toBe(key);
    expect(doc.record.value.target.id).toBe('mod-info');
    expect(doc.record.value.value.file).toMatchObject({ id: newId ?? 'mod', name: 'Edited' });
    expect(document(definition)).toBe(doc);
    expect(useJsonEditorStore().documentStates('s1')).toHaveLength(1);
  });
  it.each([JSON_DOCUMENT_DEFINITIONS['mod-info'], JSON_DOCUMENT_DEFINITIONS.variants])(
    '$kind saves a name change without interpreting authored keys as a replacement',
    async (definition) => {
      const initial = record(definition);
      const file = jsonDocumentContent(definition.kind, initial.value);
      file.__replaceBase = { custom: 23 };
      file.extension = { __replaceBase: false };
      initial.document = jsonFileFixture(file);
      const doc = useJsonDocumentSession(definition, initial, feedback);
      edit(doc, definition, 'Updated');
      const name = definition.kind === 'mod-info' ? 'name' : 'displayName';
      expect(doc.problems.issues.value).toEqual([]);
      expect(doc.document.capture('preserveStructure').edits.map((edit) => edit.path)).toEqual([[name]]);
      expect((await doc.save()).status).toBe('saved');
      const write = definition.kind === 'mod-info' ? mocks.saveMod.mock.lastCall![0] : (mocks.saveFile.mock.lastCall![0] as JsonFileSave);
      expect(write.jsonWrite?.replacePaths).toEqual([]);
      const expected = { ...file, [name]: 'Updated' };
      expect(projectJsonValue(write.document.content)).toEqual(expected);
      expect(jsonDocumentContent(definition.kind, doc.draftValue.value)).toEqual(expected);
      expect(doc.dirty.value).toBe(false);
    },
  );
  it.each([JSON_DOCUMENT_DEFINITIONS.factions, JSON_DOCUMENT_DEFINITIONS.variants])(
    '$kind keeps authored extension fields across replacement and history',
    async (definition) => {
      const { composeJson, editComposedJson } = await import('@/domain/json-composition');
      const initial = record(definition),
        root = definition.kind === 'faction' ? ['file'] : [];
      const array = definition.kind === 'faction' ? 'illegalCommodities' : 'hullMods';
      const data: RowData = {
        ...jsonDocumentContent(definition.kind, initial.value),
        [array]: ['inherited'],
        __replaceBase: { custom: 23 },
        extension: { __replaceBase: false },
      };
      initial.composition = {
        replace: false,
        excluded: [],
        layers: [
          {
            source: { source: 'core', root: 'M:/base', path: 'M:/base/source.json', relPath: 'source.json' },
            version: { path: 'M:/base/source.json', fingerprint: 'base' },
            data,
            replace: false,
          },
        ],
      };
      const doc = useJsonDocumentSession(definition, initial, feedback);
      const composition =
        definition.kind === 'faction'
          ? { ...initial.composition, layers: initial.composition.layers.map((layer) => ({ ...layer, data: { file: layer.data } })) }
          : initial.composition;
      const before = composeJson(doc.draftValue.value, composition),
        after = deepClone(before);
      jsonDocumentContent(definition.kind, after)[array] = [];
      const edit = editComposedJson(doc.draftValue.value, before, after, composition, { root });
      doc.setDraft(edit.value, edit.replacement);
      expect(doc.composition.value?.replace).toBe(true);
      expect(doc.record.value.composition?.replace).toBe(false);
      expect(jsonDocumentContent(definition.kind, doc.draftValue.value).__replaceBase).toEqual({ custom: 23 });
      const captured = doc.document.capture('preserveStructure');
      expect((await doc.save()).status).toBe('saved');
      const call = definition.kind === 'faction' ? mocks.saveIndexed.mock.lastCall! : mocks.saveFile.mock.lastCall!;
      const write = call[0] as IndexedConfigSave | JsonFileSave;
      const written = projectJsonValue(write.document.content) as RowData;
      expect(written.__replaceBase).toEqual({ custom: 23 });
      expect(written.extension).toEqual({ __replaceBase: false });
      expect(written[array]).toEqual([]);
      expect(write.jsonWrite?.replacePaths).toEqual([initial.target.entity!.write.relPath]);
      expect(call[1]).toEqual(captured.edits);
      expect(write.document.content.kind).toBe('object');
      expect(write.document.content).toEqual(captured.request.content);
      expect(doc.document.root.replacement).toBeUndefined();
      expect(doc.composition.value?.replace).toBe(true);
      expect(doc.dirty.value).toBe(false);
    },
  );
});
