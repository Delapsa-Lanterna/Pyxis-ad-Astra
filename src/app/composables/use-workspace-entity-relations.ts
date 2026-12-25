import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useQueryReadOwner } from './use-query-read-owner';
import { useAppFeedback } from './use-app-feedback';
import { queryEntityRecords } from '@/services/entity-query.service';
import { subscribeQueryInvalidations } from '@/services/query-cache.service';
import { useProjectStore } from '@/stores/project.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useJsonEditorStore } from '@/stores/json-editor.store';
import { entityContentIdField } from '@/domain/project/entity-definitions';
import { jsonDocumentContent } from '@/domain/json-editor/json-document-definitions';
import { isCsvBusinessRow } from '@/domain/csv-editor/csv-rule-context';
import { relationSelection, type PhysicalRecord } from '@/domain/workspace/entity-uses';
import { entityRelations, recordKey, type RecordProject } from '@/domain/workspace/entity-relations';
import { gameCoreDirectoryPath, normalizeFsPath } from '@/shared/lib/paths';
import { cell, csvIdentityColumn } from '@/shared/lib/starsector';
import type { EntityRecordSelection, RelationSubject } from '@/shared/types';

function projectDrafts(
  project: RecordProject,
  selection: EntityRecordSelection,
  csv: ReturnType<typeof useCsvEditorStore>,
  json: ReturnType<typeof useJsonEditorStore>,
) {
  const drafts = new Map<string, PhysicalRecord | null>();
  const state = csv.getCsvModState(project.modRoot);
  if (state?.sessionId === project.sessionId)
    for (const document of Object.values(state.documents)) {
      const table = document.table;
      if (!selection.tables[table]) continue;
      for (const rowKey of Object.keys(document.dirty)) {
        const row = document.rows[rowKey];
        const data = row?.data;
        const entry = { kind: 'table' as const, table, rowKey, id: cell(data?.[csvIdentityColumn(table)]).trim(), name: cell(data?.name) };
        if (
          selection.id &&
          entry.id !== selection.id &&
          cell(document.baselineRows[rowKey]?.data[csvIdentityColumn(table)]).trim() !== selection.id
        )
          continue;
        drafts.set(recordKey(entry), row && entry.id && isCsvBusinessRow(row, table) ? { ...entry, data: row.data } : null);
      }
    }
  for (const document of json.documentStates(project.sessionId)) {
    if (!document.dirty.value) continue;
    const target = document.target.value;
    if (!target?.entity || (target.kind !== 'variant' && target.kind !== 'skin' && target.kind !== 'faction')) continue;
    if (!selection.files[target.kind]) continue;
    const data = jsonDocumentContent(target.kind, document.draftValue.value);
    const id = cell(data[entityContentIdField(target.kind)]).trim() || target.id;
    const name = cell(target.kind === 'skin' ? data.hullName : data.displayName);
    const item = { kind: 'file' as const, entityKind: target.kind, id: target.id, name, data, relPath: target.entity.write.relPath };
    drafts.set(recordKey(item), { ...item, id });
  }
  return drafts;
}

export function useWorkspaceRecords(getSession: () => string, select: () => EntityRecordSelection) {
  const workspace = useWorkspaceStore(),
    store = useProjectStore(),
    csv = useCsvEditorStore(),
    json = useJsonEditorStore();
  const feedback = useAppFeedback(),
    reads = useQueryReadOwner();
  const accepted = shallowRef<RecordProject[]>([]);
  const pending = ref(false),
    failed = ref(false),
    revision = ref(0);
  const selection = computed(select);
  const sources = computed(() => {
    const requested = getSession();
    const loaded = workspace.loadedModList.flatMap((mod) => {
      const manifest = store.getManifest(mod.modRoot);
      return mod.status === 'ready' && manifest ? [{ mod, manifest }] : [];
    });
    const selected = loaded.find(({ manifest }) => manifest.sessionId === requested);
    if (!selected || workspace.referenceStatus !== 'ready') return [];
    const { manifest } = selected;
    const game = manifest.coreAvailable ? manifest.starsectorRoot : null;
    const core = game ? gameCoreDirectoryPath(game) : null;
    const existing = core && loaded.find((item) => normalizeFsPath(item.mod.modRoot) === normalizeFsPath(core));
    const fallback = existing ? existing.mod.modRoot : core;
    const registered = workspace.referencePlan.sources.map(({ modRoot }) => modRoot);
    const result: Omit<RecordProject, 'records'>[] = loaded
      .filter(
        ({ mod }) =>
          !selection.value.id ||
          mod.modRoot === manifest.modRoot ||
          mod.modRoot === (existing && existing.mod.modRoot) ||
          registered.includes(mod.modRoot),
      )
      .map(({ mod, manifest }) => {
        const lookup = [mod.modRoot, ...registered.filter((root) => root !== mod.modRoot)];
        if (fallback && manifest.coreAvailable && manifest.starsectorRoot === game && !lookup.includes(fallback)) lookup.push(fallback);
        return { modRoot: mod.modRoot, name: mod.displayName, sessionId: manifest.sessionId, lookup };
      });
    if (core && game && !existing)
      result.push({ modRoot: core, sessionId: manifest.sessionId, name: '原版', openCore: game, lookup: [core] });
    return result;
  });
  function refresh() {
    revision.value++;
  }
  onScopeDispose(
    subscribeQueryInvalidations((event) => {
      if (!sources.value.some((source) => source.sessionId === event.sessionId)) return;
      if (event.scope === 'session') {
        // Release precedes removal of the manifest. Never reload a closing session.
        reads.revoke('session');
        accepted.value = [];
        pending.value = false;
      } else if (event.queries.some((query) => query.queryKind === 'entity-list')) refresh();
    }),
  );
  watch(
    [sources, selection, revision],
    ([targets, fields]) => {
      reads.revoke();
      accepted.value = [];
      pending.value = targets.length > 0;
      failed.value = false;
      if (!targets.length) return;
      reads.schedule('records', () => {
        void reads.consume(
          'records',
          { sessionId: getSession() },
          (signal) =>
            Promise.all(
              targets.map(async (target) => ({
                ...target,
                records: await queryEntityRecords(target.sessionId, { ...fields, core: !!target.openCore }, signal),
              })),
            ),
          {
            ready: (values) => {
              accepted.value = values;
            },
            error: (error) => {
              failed.value = true;
              feedback.error(error, '读取实体字段失败');
            },
            settled: () => {
              pending.value = false;
            },
          },
        );
      });
    },
    { immediate: true },
  );
  const projects = computed(() =>
    accepted.value.map((project) =>
      project.openCore || (selection.value.id && project.sessionId !== getSession())
        ? project
        : { ...project, drafts: projectDrafts(project, selection.value, csv, json) },
    ),
  );
  const status = computed(() =>
    workspace.referenceStatus === 'failed'
      ? '引用顺序更新失败'
      : workspace.referenceStatus === 'pending'
        ? '正在应用引用顺序'
        : pending.value
          ? '正在读取实体字段'
          : failed.value
            ? '读取实体字段失败'
            : '',
  );
  return {
    projects,
    status,
    failed: computed(() => failed.value || workspace.referenceStatus === 'failed'),
    retry: () => (workspace.referenceStatus === 'failed' ? workspace.retryReferences() : refresh()),
  };
}

export function useWorkspaceEntityRelations(subject: () => RelationSubject) {
  const source = useWorkspaceRecords(
    () => subject().sessionId,
    () => relationSelection(false),
  );
  const result = computed(() => entityRelations(source.projects.value, subject()));
  return { ...source, result };
}
