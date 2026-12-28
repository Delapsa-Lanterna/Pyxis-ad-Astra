import { computed, onScopeDispose, ref, shallowReactive, shallowRef, watch } from 'vue';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { createCsvTableFile } from '@/orchestrators/csv-save.orchestrator';
import { deleteMiscConfig, queryMiscConfigFiles, queryMiscConfigFile, hasMiscConfigInvalidation } from '@/services/misc-config.service';
import { MISC_CONFIG_FILES, miscConfigDefinition, miscCsvFile } from '@/domain/misc-config';
import { miscConfigDocumentValue } from '@/domain/json-editor/json-document-definitions';
import type { JsonEditorContext } from './json-editor-context';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
import { useJsonDocumentSession, type JsonDocumentSession } from './use-json-document-session';
import { useJsonListSelection } from './use-json-list-selection';
import { createJsonDocument, deleteJsonDocument, loadJsonDocument } from './json-document-capabilities';
import { useJsonEditorStore, type JsonDocumentState, type JsonSearchField } from '@/stores/json-editor.store';
import { useSettingsStore } from '@/stores/settings.store';
import {
  hasJsonListEntry,
  jsonDocumentRecord,
  jsonDocumentMedia,
  jsonDocumentSummary,
  jsonDocumentValue,
  type JsonDocumentDefinition,
  type JsonDocumentRecord,
} from '@/domain/json-editor/json-document-definitions';
import { querySessionEntityList, hasEntityInvalidation } from '@/services/entity-query.service';
import type { JsonFileContent } from '@/shared/types';
import { queryHullReferenceOptions, querySessionHullReferences } from '@/services/hull-reference.service';

import { refreshProjectSourcePaths, observeSavedContent, sessionContentUpdate } from '@/orchestrators/project-sync.orchestrator';
import { focusExistingEntityWindow } from '@/orchestrators/window-target-focus.orchestrator';
import { formatError, warningNotice } from '@/shared/lib/errors';
import { startPerformance } from '@/shared/runtime/performance';
import type { SelectOption } from '@/domain/field-editor/field-options';
import type { DeepReadonly, JsonValue, MiscConfigEntry, JsonComposition } from '@/shared/types';
import { waitForRead } from '@/shared/runtime/read-request';

export function useJsonEditorViewModel(definition: JsonDocumentDefinition, context: JsonEditorContext) {
  const feedback = useAppFeedback(() => ({
    paths: [context.modRoot.value!, ...(current.value?.record.value.baseVersions.map((version) => version.path) ?? [])],
  }));
  const tables = useCsvEditorStore();
  const editors = useJsonEditorStore();
  const settings = useSettingsStore();
  const reads = useQueryReadOwner();
  const { kind } = definition;
  const { modRoot, sessionId, active } = context;
  const search = editors.search(sessionId.value!, kind);
  let disposed = false;
  async function setSearch(text: string, field: JsonSearchField) {
    try {
      if (await selection.prepare()) Object.assign(search, { text, field });
    } catch (error) {
      if (!disposed && active.value) feedback.error(error, '筛选' + definition.label + '失败');
    }
  }
  // A catalog entry follows an editor across a rename without owning its lifetime.
  const formal = shallowRef<Array<{ record: JsonDocumentRecord; binding: symbol | null }>>([]);
  const hullNames = ref<Record<string, string>>({});
  const hullOptions = shallowRef<SelectOption[]>([]);
  const listLoadStartedAt = ref(0);
  const current = shallowRef<JsonDocumentSession | null>(null);
  const listError = shallowRef<unknown>(null);
  const listFailed = computed(() => listError.value !== null);
  const listReads = shallowReactive(new Set<Promise<unknown>>());
  const directory = shallowRef<DeepReadonly<MiscConfigEntry[]>>([]);
  const fileError = shallowRef<unknown>(null);
  const fileLoading = ref(false);
  const selectedId = editors.selection(sessionId.value!, kind);
  const csvTarget = computed(() => {
    const csv = kind === 'misc-config' && miscCsvFile(selectedId.value);
    return csv ? { sessionId: sessionId.value!, modRoot: modRoot.value!, table: csv.kind } : null;
  });
  watch(
    csvTarget,
    (target) => {
      if (target && tables.getCsvModState(target.modRoot)) tables.switchTab(target.modRoot, target.table);
    },
    { immediate: true },
  );
  const selection = useJsonListSelection({
    commitInputs: () =>
      csvTarget.value && tables.getCsvModState(csvTarget.value.modRoot)
        ? tables.getTableInputs(csvTarget.value.modRoot, csvTarget.value.table).commit()
        : editors.active?.inputs.commit(),
    selectedId,
    modRoot,
    sessionId,
    label: definition.label,
    discard: async (id) => {
      if (!(await load()) || selectedId.value !== id) return false;
      activateRecord();
      selectedId.value = null;
      editors.releaseEntity(sessionId.value!, kind, id);
      selection.reconcile(items.value.map((item) => item.key));
      return true;
    },
  });
  const documents = computed(() => editors.documentStates(sessionId.value!).filter((document) => document.target.value?.kind === kind));
  const documentIndex = computed(() => {
    const source = new Map<string, JsonDocumentState>(),
      target = new Map<string, JsonDocumentState>();
    for (const document of documents.value) {
      if (!source.has(document.sourceTarget.value.id)) source.set(document.sourceTarget.value.id, document);
      if (!target.has(document.target.value!.id)) target.set(document.target.value!.id, document);
    }
    return { source, target, bound: new Map(documents.value.map((document) => [document.binding, document])) };
  });
  function bindRecord(record: JsonDocumentRecord) {
    return { record, binding: documentIndex.value.source.get(record.target.id)?.binding ?? null };
  }
  function boundDocument(entry: (typeof formal.value)[number]) {
    const index = documentIndex.value;
    return (entry.binding && index.bound.get(entry.binding)) ?? index.source.get(entry.record.target.id);
  }
  const records = computed(() => {
    const bound = new Set<JsonDocumentState>();
    const result = formal.value.map((entry) => {
      const document = boundDocument(entry);
      if (document) bound.add(document);
      return document?.record.value ?? entry.record;
    });
    return [...result, ...documents.value.filter((document) => !bound.has(document)).map((document) => document.record.value)];
  });
  type Item = ReturnType<typeof jsonDocumentSummary> & {
    key: string;
    filename: string;
    state: string;
    dirty: boolean;
    missing: string;
    resource: ReturnType<typeof jsonDocumentMedia>;
  };
  const items = computed<Item[]>((previous) => {
    const before = new Map(previous?.map((item) => [item.key, item]));
    function retain(item: Item) {
      const old = before.get(item.key);
      return old && stableDeepEqual(old, item) ? old : item;
    }
    const rows = records.value.map((record) => {
      const document = documentIndex.value.target.get(record.target.id);
      return retain({
        key: record.target.id,
        filename: '',
        state: '',
        ...jsonDocumentSummary(definition, record, document?.draftValue.value, hullNames.value),
        dirty: document?.dirty.value ?? false,
        missing: document?.sourceMissing.value ? (hasJsonListEntry(record.target) ? '缺少文件或记录' : '缺少文件') : '',
        resource: jsonDocumentMedia(record),
      });
    });
    if (kind === 'misc-config')
      return MISC_CONFIG_FILES.map((file) => {
        const row = rows.find((row) => row.key === file.kind);
        const entry = directory.value.find((entry) => entry.kind === file.kind);
        return retain({
          key: file.kind,
          id: file.kind,
          title: file.label,
          filename: file.filename,
          color: '',
          resource: null,
          dirty:
            file.kind === 'corvusSpawnpoints'
              ? tables.hasTableDirtyChanges({ sessionId: sessionId.value!, modRoot: modRoot.value!, table: file.kind })
              : (row?.dirty ?? false),
          missing: row?.missing ?? '',
          state: fileError.value && selectedId.value === file.kind ? 'error' : (entry?.state ?? ''),
          companion: '',
        });
      });
    return kind === 'mission' || kind === 'mod-info'
      ? rows
      : rows.sort((a, b) => a.companion.localeCompare(b.companion) || a.key.localeCompare(b.key));
  });
  const requested = computed(() => {
    const location = context.entityLocation.value;
    return active.value &&
      location &&
      location.sessionId === sessionId.value &&
      location.modRoot === modRoot.value &&
      location.kind === kind &&
      items.value.some((item) => item.key === location.id)
      ? location
      : null;
  });
  watch(
    requested,
    async (location) => {
      if (!location) return;
      search.text = '';
      const accepts = () => !disposed && requested.value === location;
      await selection.select(location.id, accepts);
      if (!location.field && accepts() && selectedId.value === location.id) context.completeEntityLocation(location);
    },
    { immediate: true },
  );
  // A selected summary may still be waiting for the full document and its form.
  watch(
    [requested, current, selectedId],
    async ([location, document, id]) => {
      if (!location?.field || location.id !== id || document?.target.value?.id !== id) return;
      const accepts = () => !disposed && requested.value === location && selectedId.value === id && current.value === document;
      await context.locateField?.(location.field, accepts);
      if (accepts()) context.completeEntityLocation(location);
    },
    { flush: 'post' },
  );
  function trackListRead<T>(work: Promise<T>, signal: AbortSignal) {
    const waiting = waitForRead(work, { sessionId: sessionId.value, kind }, signal);
    listReads.add(waiting);
    return waiting.finally(() => listReads.delete(waiting));
  }
  function reconcileRecords() {
    selection.reconcile(
      items.value.map((item) => item.key),
      Boolean(selectedId.value && documents.value.some((document) => document.target.value!.id === selectedId.value)),
    );
  }
  async function load(required = false) {
    listLoadStartedAt.value = startPerformance();
    if (kind === 'misc-config') {
      const scope = { sessionId: sessionId.value!, modRoot: modRoot.value! };
      const accepted = await reads.consume(
        'list',
        scope,
        (signal) => trackListRead(queryMiscConfigFiles(scope.sessionId, scope.modRoot, signal), signal),
        {
          ready: (files) => {
            directory.value = [...files];
            listError.value = null;
            reconcileRecords();
          },
          error: (error) => {
            listError.value = error;
            fileError.value = error;
            feedback.error(error, '读取杂项配置目录失败');

            if (required) throw error;
          },
        },
      );
      if (!accepted) return false;
    } else if (kind === 'mod-info') {
      const manifest = context.manifest.value!;
      formal.value = [
        bindRecord({
          target: { sessionId: manifest.sessionId, modRoot: manifest.modRoot, kind, id: 'mod-info', entity: null },
          value: jsonDocumentValue(kind, manifest.modInfo ?? {}),
          document: null,
          baseVersions: manifest.baseVersions,
          resources: {},
        }),
      ];
      reconcileRecords();
    } else {
      const accepted = await reads.consume(
        'list',
        { sessionId: sessionId.value!, kind },
        (signal) =>
          trackListRead(
            querySessionEntityList(sessionId.value!, kind, signal).then(async (entities) => {
              const records = entities.map((entity) => jsonDocumentRecord(sessionId.value!, modRoot.value!, entity));
              const hullIds = [...records, ...documents.value.map((document) => document.record.value)].map(
                (record) =>
                  jsonDocumentSummary(definition, record, documentIndex.value.target.get(record.target.id)?.draftValue.value).companion,
              );
              const names = definition.file?.usesHullNames ? await querySessionHullReferences(sessionId.value!, hullIds, signal) : null;
              return { records, names };
            }),
            signal,
          ),
        {
          ready: ({ records, names }) => {
            listError.value = null;
            if (names) hullNames.value = names.hullNames;
            formal.value = records.map(bindRecord);
            reconcileRecords();
          },
          error: (error) => {
            listError.value = error;
            feedback.error(error, '加载' + definition.label + '失败');

            if (required) throw error;
          },
        },
      );
      if (!accepted) return false;
    }
    return true;
  }
  async function loadSelectedFile() {
    reads.revoke('consumer', 'file');
    fileError.value = null;
    fileLoading.value = false;
    const id = selectedId.value;
    if (!active.value || !id || records.value.some((record) => record.target.id === id)) return;
    const entry = directory.value.find((entry) => entry.kind === id);
    if (!entry || entry.state === 'missing') return;
    if (entry.error) {
      fileError.value = entry.error;
      return;
    }
    if (miscCsvFile(id)) return;
    const scope = { sessionId: sessionId.value!, modRoot: modRoot.value!, kind: miscConfigDefinition(id).kind };
    fileLoading.value = true;
    await reads.consume('file', scope, (signal) => queryMiscConfigFile(scope.sessionId, scope.modRoot, scope.kind, signal), {
      ready: (file) => {
        if (file) {
          const record: JsonDocumentRecord = {
            target: { ...scope, kind: 'misc-config', id, entity: null },
            value: miscConfigDocumentValue(cloneQuerySnapshot<JsonValue>(file.data)),
            document: cloneQuerySnapshot<JsonFileContent>(file.document),
            baseVersions: [...file.baseVersions],
            resources: {},
            composition: file.composition ? cloneQuerySnapshot<JsonComposition>(file.composition) : undefined,
          };
          formal.value = [...formal.value, bindRecord(record)];
          activateRecord(record, true);
        } else directory.value = directory.value.map((item) => (item.kind === id ? { ...item, state: 'missing', error: null } : item));
      },
      error: (error) => {
        fileError.value = error;
      },
      settled: () => {
        fileLoading.value = false;
      },
    });
  }
  if (kind === 'misc-config') {
    selection.reconcile(items.value.map((item) => item.key));
    watch([selectedId, directory, active], () => {
      void loadSelectedFile();
    });
  }
  async function loadHullOptions() {
    if (!definition.file || settings.isPlainEditMode) return;
    await reads.consume('options', { sessionId: sessionId.value! }, (signal) => queryHullReferenceOptions(sessionId.value!, [], signal), {
      ready: (options) => {
        hullOptions.value = options;
      },
      error: (error) => feedback.error(error, '读取船体引用失败'),
    });
  }
  async function create(id: string, companion: string) {
    if (kind !== 'misc-config' && items.value.some((item) => item.key === id)) {
      await focusExistingEntityWindow(sessionId.value!, modRoot.value!, kind as 'faction' | 'mission' | 'variant' | 'skin', id);
      feedback.warning(warningNotice(definition.label + ' "' + id + '" 已存在', 'config.entity_exists', 'JSON entity ID exists: ' + id));
      return false;
    }
    const target = { sessionId: sessionId.value!, modRoot: modRoot.value!, kind, id, entity: null };
    return selection.mutate({
      sessionId: target.sessionId,
      modRoot: target.modRoot,
      changesTarget: true,
      action: '创建' + definition.label,
      result: definition.label + ' "' + id + '" 已创建',
      write: async (request) => {
        const csv = kind === 'misc-config' && miscCsvFile(id);
        if (!csv) return createJsonDocument(definition, target, id, companion, request);
        return createCsvTableFile(target.sessionId, target.modRoot, csv.kind, csv.path, request);
      },
      accept: async () => {
        if (!(await load())) return false;
        selectedId.value = id;
        return true;
      },
    });
  }
  async function deleteCsvFile() {
    const target = csvTarget.value!;
    const file = miscCsvFile(target.table)!;
    const versions = [...tables.getCsvModState(target.modRoot)!.documents[target.table].baseVersions];
    const choice = await feedback.choose({
      title: '删除配置文件？',
      content: file.path + ' 将被删除。表格中未保存的修改也会丢失。',
      choices: [{ label: '删除文件', value: 'delete', type: 'warning' }],
      cancelText: '取消',
    });
    if (choice !== 'delete' || csvTarget.value !== target) return;
    await selection.mutate({
      ...target,
      changesTarget: true,
      action: '删除 ' + file.filename,
      result: file.filename + ' 已删除',
      write: (request) =>
        deleteMiscConfig({ sessionId: target.sessionId, modRoot: target.modRoot, kind: file.kind, baseVersions: versions }, request),
      accept: async () => {
        tables.discardTableDraftForReload(target);
        return load();
      },
    });
  }
  async function remove(record: JsonDocumentRecord, deleteSource: boolean) {
    if (
      (kind === 'variant' || kind === 'skin') &&
      current.value?.sourceMissing.value &&
      current.value.target.value?.id === record.target.id
    )
      return selection.discardMissing(record.target.id);
    const listOnly = !deleteSource && hasJsonListEntry(record.target);
    const name = definition.label + ' "' + record.target.id + '"';
    return selection.mutate({
      sessionId: record.target.sessionId,
      modRoot: record.target.modRoot,
      changesTarget: selectedId.value === record.target.id,
      action: listOnly ? '从列表移除' + definition.label : '删除' + definition.label,
      result: listOnly ? '已从列表移除' + name + (kind === 'mission' ? '，战役目录已保留' : '，势力文件已保留') : name + ' 已删除',
      write: (request) => deleteJsonDocument(record.target, record.baseVersions, deleteSource, request),
      accept: async () => {
        if (current.value?.target.value?.id === record.target.id) {
          current.value.setActive(false);
          current.value = null;
        }
        editors.releaseEntity(record.target.sessionId, kind, record.target.id);
        formal.value = formal.value.filter((item) => item.record.target.id !== record.target.id);
        if (kind !== 'misc-config' && selectedId.value === record.target.id) selectedId.value = null;
        return Boolean(await load());
      },
    });
  }
  useContextMenuScope({
    identity: () => JSON.stringify([sessionId.value, kind]),
    canRefresh: () => active.value,
    refresh: () =>
      refreshProjectSourcePaths(
        sessionId.value!,
        modRoot.value!,
        [
          modRoot.value! + '/' + definition.directory,
          ...records.value.flatMap((record) => record.baseVersions.map((version) => version.path)),
        ],
        records.value.flatMap((record) => Object.values(record.resources)),
      ),
  });
  function activateRecord(record?: JsonDocumentRecord, fresh = false) {
    const next = record ? useJsonDocumentSession(definition, record, feedback, context.revealDocument) : null;
    if (next && formal.value.some((entry) => entry.binding !== next.binding && entry.record.target.id === record!.target.id)) {
      formal.value = formal.value.map((entry) =>
        entry.record.target.id === record!.target.id ? { ...entry, binding: next.binding } : entry,
      );
    }
    if (current.value !== next) {
      if (current.value) current.value.setActive(false);
      current.value = next;
    }
    if (next) next.setActive(active.value, fresh);
  }
  watch(
    () => [active.value, selectedId.value, ...records.value.map((record) => record.target.id)],
    () => {
      reads.revoke('consumer', 'selected');
      if (!active.value) {
        activateRecord();
        return;
      }
      const record = records.value.find((record) => record.target.id === selectedId.value);
      if (record && !record.document && !documents.value.some((document) => document.target.value!.id === record.target.id)) {
        activateRecord();
        const target = record.target;
        void reads.consume('selected', target, (signal) => loadJsonDocument(target, signal), {
          ready: (snapshot) => {
            activateRecord(
              {
                target: snapshot.target,
                value: snapshot.value,
                document: snapshot.meta.document,
                nexerelin: snapshot.meta.nexerelin,
                baseVersions: snapshot.baseVersions,
                resources: snapshot.meta.resources ?? {},
                composition: snapshot.meta.composition,
              },
              true,
            );
          },
          error: (error) => feedback.error(error, '读取' + definition.label + '失败'),
        });
      } else activateRecord(record);
    },
    { immediate: true },
  );
  watch(
    () => context.manifest.value,
    () => {
      if (kind === 'mod-info') void load();
    },
  );
  watch(
    active,
    (enabled) => {
      if (enabled) void load();
      else reads.revoke();
    },
    { immediate: true },
  );
  watch(
    () => settings.isPlainEditMode,
    (plain) => {
      if (plain) {
        reads.revoke('consumer', 'options');
        hullOptions.value = [];
      }
    },
  );
  onScopeDispose(
    observeSavedContent((event) => {
      if (selection.isOwnSave(event.result.requestId)) return undefined;
      const update = sessionContentUpdate(event, sessionId.value);
      if (!update) return undefined;
      if (
        update.manifest.sessionId === sessionId.value &&
        (kind === 'mod-info' ||
          (kind === 'misc-config'
            ? hasMiscConfigInvalidation(update.invalidation, modRoot.value!)
            : hasEntityInvalidation(update.invalidation, 'entity-list', kind)))
      )
        return load(true);
      return undefined;
    }),
  );
  onScopeDispose(() => {
    disposed = true;
    activateRecord();
  });
  return {
    search,
    setSearch,
    current,
    csvTarget,
    deleteCsvFile,
    showCsv: computed(
      () =>
        csvTarget.value &&
        !fileError.value &&
        (directory.value.some((entry) => entry.kind === csvTarget.value!.table && entry.state === 'present') ||
          tables.hasTableDirtyChanges(csvTarget.value)),
    ),
    selectedFile: computed(() =>
      kind === 'misc-config' && selectedId.value ? (miscCsvFile(selectedId.value) ?? miscConfigDefinition(selectedId.value)) : null,
    ),
    fileError,
    fileLoading: computed(() => fileLoading.value || (!directory.value.length && !listFailed.value)),
    retryFile: load,
    retryList: load,
    listLoading: computed(() => listReads.size > 0),
    listErrorText: computed(() => (listError.value === null ? '' : formatError(listError.value))),
    repairFile: () => feedback.error(fileError.value, '读取杂项配置失败'),
    listFailed,
    items,
    selectedId,
    selectingId: selection.selectingId,
    select: selection.select,
    actionsLocked: selection.locked,
    actionRunning: selection.writing,
    deletedTarget: selection.deletedTarget,
    discardDeletedTarget: selection.discardDeleted,
    hullOptions,
    loadHullOptions,
    listLoadStartedAt,
    create,
    remove,
  };
}
