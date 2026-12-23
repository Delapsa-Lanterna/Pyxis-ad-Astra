import { computed, onScopeDispose } from 'vue';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { activeWorkspaceCsvTable, navigateToModTable, navigateToModJson } from '@/orchestrators/workspace-navigation.orchestrator';
import { dispatchWorkspaceHistoryCommand } from '@/orchestrators/workspace-history.orchestrator';
import type { CsvEditorHost } from './csv-editor/csv-editor-context';
import type { CsvTableTarget } from '@/shared/types';
export function useWorkspaceCsvEditorHost(getConfiguredGameRoot: () => string | null): CsvEditorHost {
  const workspace = useWorkspaceStore(),
    tables = useCsvEditorStore();
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });
  const table = computed(activeWorkspaceCsvTable);
  const manifest = computed(() => (table.value ? workspace.activeManifest : null));
  const target = computed<CsvTableTarget | null>(() => {
    const current = manifest.value;
    const state = current ? tables.getCsvModState(current.modRoot) : undefined;
    return current && state?.sessionId === current.sessionId
      ? { sessionId: current.sessionId, modRoot: current.modRoot, table: table.value! }
      : null;
  });
  const starsectorRoot = computed(
    () => manifest.value?.starsectorRoot ?? workspace.gameOverview?.starsectorRoot ?? getConfiguredGameRoot(),
  );
  const columnWidths = computed(() => (target.value ? (workspace.getColumnWidths(target.value.modRoot, target.value.table) ?? {}) : {}));
  const entityLocation = computed(() => workspace.entityLocation);
  const matches = (captured: CsvTableTarget) =>
    !disposed &&
    target.value?.sessionId === captured.sessionId &&
    target.value.modRoot === captured.modRoot &&
    target.value.table === captured.table;
  const setColumnWidth: CsvEditorHost['setColumnWidth'] = (captured, column, width) => {
    if (matches(captured))
      workspace.setColumnWidths(captured.modRoot, captured.table, {
        ...workspace.getColumnWidths(captured.modRoot, captured.table),
        [column]: width,
      });
  };
  const cancelEntityLocation: CsvEditorHost['cancelEntityLocation'] = (location) => {
    if (!disposed && workspace.entityLocation === location) workspace.entityLocation = null;
  };
  const completeEntityLocation: CsvEditorHost['completeEntityLocation'] = (location) => {
    if (location.kind === 'table' && matches(location)) cancelEntityLocation(location);
  };
  const locateWingReference: CsvEditorHost['locateWingReference'] = (origin, location) => {
    if (!matches({ ...origin, table: 'wings' }) || tables.getCsvModState(origin.modRoot)!.selectedRowKey !== origin.rowKey) return;
    if (location.kind === 'ship') navigateToModTable(origin.modRoot, 'ships');
    else navigateToModJson(origin.modRoot, location.kind === 'skin' ? 'skins' : 'variants');
    const identity = { sessionId: origin.sessionId, modRoot: origin.modRoot, id: location.id };
    workspace.entityLocation =
      location.kind === 'ship'
        ? { ...identity, kind: 'table', table: 'ships', rowKey: location.rowKey! }
        : { ...identity, kind: location.kind };
  };
  return {
    target,
    manifest,
    starsectorRoot,
    columnWidths,
    entityLocation,
    dispatchHistoryCommand: dispatchWorkspaceHistoryCommand,
    setColumnWidth,
    completeEntityLocation,
    cancelEntityLocation,
    locateWingReference,
  };
}
