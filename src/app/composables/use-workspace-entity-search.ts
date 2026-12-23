import { computed, ref, shallowReactive, watch } from 'vue';
import { useQueryReadOwner } from './use-query-read-owner';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { queryEntityLocations } from '@/services/entity-query.service';
import { useAppFeedback } from './use-app-feedback';
import { workspaceSearchMatches } from '@/domain/workspace/entity-locations';
import { isCsvBusinessRow } from '@/domain/csv-editor/csv-rule-context';
import { cell, csvIdentityColumn } from '@/shared/lib/starsector';
import type { EntityLocationEntry } from '@/shared/types';

export function useWorkspaceEntitySearch() {
  const workspace = useWorkspaceStore(),
    project = useProjectStore(),
    tables = useCsvEditorStore();
  const reads = useQueryReadOwner(),
    feedback = useAppFeedback();
  const catalogs = shallowReactive(new Map<string, readonly EntityLocationEntry[]>());
  const pending = shallowReactive(new Set<string>());
  const failed = shallowReactive(new Set<string>());
  const search = ref('');
  const projects = computed(() =>
    workspace.loadedModList
      .flatMap((mod) => {
        const manifest = project.getManifest(mod.modRoot);
        return mod.status === 'ready' && manifest ? [{ mod, manifest }] : [];
      })
      .sort((left, right) => Number(right.mod.modRoot === workspace.activeModRoot) - Number(left.mod.modRoot === workspace.activeModRoot)),
  );
  function load(sessionId: string) {
    catalogs.delete(sessionId);
    pending.add(sessionId);
    failed.delete(sessionId);
    void reads.consume(sessionId, { sessionId }, (signal) => queryEntityLocations(sessionId, signal), {
      ready: (entries) => catalogs.set(sessionId, entries),
      error: (error) => {
        failed.add(sessionId);
        feedback.error(error, '读取实体目录失败');
      },
      settled: () => pending.delete(sessionId),
    });
  }
  watch(
    projects,
    (current, previous) => {
      const active = new Set(current.map(({ manifest }) => manifest.sessionId));
      for (const { manifest } of previous ?? [])
        if (!active.has(manifest.sessionId)) {
          reads.revoke('session', manifest.sessionId);
          pending.delete(manifest.sessionId);
          failed.delete(manifest.sessionId);
          catalogs.delete(manifest.sessionId);
        }
      const retained = new Set(previous?.map(({ manifest }) => manifest));
      for (const { manifest } of current) if (!retained.has(manifest)) load(manifest.sessionId);
    },
    { immediate: true },
  );
  const sources = computed(() =>
    projects.value.map(({ mod, manifest }) => {
      const sessionId = manifest.sessionId;
      const entries = catalogs.get(sessionId) ?? [];
      const documents = tables.getCsvModState(mod.modRoot)?.documents;
      if (!documents) return { mod, sessionId, entries };
      const result = entries.filter((entry) => entry.kind !== 'table' || !documents[entry.table].dirty[entry.rowKey]);
      for (const document of Object.values(documents)) {
        if (document.table === 'corvusSpawnpoints') continue;
        for (const key of Object.keys(document.dirty)) {
          const row = document.rows[key];
          if (!row || !isCsvBusinessRow(row, document.table)) continue;
          result.push({
            kind: 'table',
            table: document.table,
            rowKey: key,
            id: cell(row.data[csvIdentityColumn(document.table)]),
            name: cell(row.data.name),
          });
        }
      }
      return { mod, sessionId, entries: result };
    }),
  );
  const matches = computed(() => workspaceSearchMatches(sources.value, search.value));
  return {
    search,
    matches,
    pending,
    failed,
    projects,
    retry: () => {
      for (const id of [...failed]) load(id);
    },
  };
}
