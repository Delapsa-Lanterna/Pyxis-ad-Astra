import * as workspaceNavigation from '@/orchestrators/workspace-navigation.orchestrator';
import { entityPages, type WorkspaceSearchMatch } from '@/domain/workspace/entity-locations';
import { openSpecEditorWindow, openSpecProjectileEditorWindow } from '@/windows/spec-editor.window';
import { useProjectStore } from '@/stores/project.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useJsonEditorStore } from '@/stores/json-editor.store';
import type { RecordLocation } from '@/domain/workspace/entity-relations';
import { queryEntityRecords, querySessionEntity } from '@/services/entity-query.service';
import { isReadInvalidated } from '@/shared/runtime/read-request';
import { jsonSourceField } from '@/domain/json-document';
import { compositionPath } from '@/domain/json-composition';
import { openTextEditorWindow } from '@/windows/text-editor.window';
import type { EntityLocationEntry, JsonEditorPageId, CsvTableKey } from '@/shared/types';
import { debugLog } from '@/shared/runtime/app-log-queue';
import { computed, nextTick, watch } from 'vue';
import { useCoreAssetsStore } from '@/stores/core-assets.store';
import { gameCoreDirectoryPath, joinRootRelativePath, normalizeFsPath } from '@/shared/lib/paths';
import { openWorkspaceMod } from '@/orchestrators/workspace-opening.orchestrator';
import { openCodeEditor } from '@/services/code-editor.service';

export function useWorkspaceNavigationActions() {
  const workspace = useWorkspaceStore();
  const tables = useCsvEditorStore();
  const feedback = useAppFeedback();
  const core = useCoreAssetsStore();
  const coreModRoot = computed(() => {
    if (!core.root) return null;
    const manifest = workspace.activeManifest;
    const available =
      manifest?.starsectorRoot === core.root
        ? manifest.coreAvailable
        : workspace.gameOverview?.starsectorRoot === core.root
          ? workspace.gameOverview.coreAvailable
          : true;
    return available ? gameCoreDirectoryPath(core.root) : null;
  });

  function openCore(): void {
    const modRoot = coreModRoot.value!;
    const starsectorRoot = core.root;
    confirmNavigation(
      () => {
        if (workspace.mods.get(modRoot)?.status === 'ready') workspaceNavigation.activateModTab(modRoot);
        else
          void openWorkspaceMod(modRoot, starsectorRoot)
            .then((outcome) => {
              if (outcome.type === 'mod-loaded') for (const warning of outcome.warnings) feedback.warning(warning);
            })
            .catch((error: unknown) => feedback.error(error, '打开原版失败'));
      },
      { modRoot, page: 'core' },
    );
  }

  function showEntity(sessionId: string, modRoot: string, entry: EntityLocationEntry, field?: string) {
    const manifest = useProjectStore().getManifest(modRoot);
    if (manifest?.sessionId !== sessionId) {
      feedback.info('项目已切换，请重新查找。');
      return;
    }
    const identity = { sessionId, modRoot, id: entry.id, ...(field ? { field } : {}) };
    if (entry.kind === 'projectile') {
      void openSpecProjectileEditorWindow({ ...identity, starsectorRoot: manifest.starsectorRoot }).catch((error) =>
        feedback.error(error, '打开弹体编辑器失败'),
      );
      return;
    }
    if (entry.kind === 'table') {
      if (entry.table === 'corvusSpawnpoints') {
        useJsonEditorStore().selection(sessionId, 'misc-config').value = entry.table;
        workspaceNavigation.navigateToModJson(modRoot, 'misc-config');
      } else workspaceNavigation.navigateToModTable(modRoot, entry.table);
      workspace.entityLocation = { ...identity, kind: 'table', table: entry.table, rowKey: entry.rowKey };
    } else {
      workspaceNavigation.navigateToModJson(modRoot, entityPages[entry.kind]);
      workspace.entityLocation = { ...identity, kind: entry.kind };
    }
  }

  function locateEntity({ entry, sessionId, mod }: WorkspaceSearchMatch) {
    confirmNavigation(() => showEntity(sessionId, mod.modRoot, entry), { modRoot: mod.modRoot, page: entry.kind, id: entry.id });
  }

  function locateRecord(location: RecordLocation, field?: string, original = false) {
    const { project, record } = location;
    confirmNavigation(
      (sequence) => {
        void revealRecord(location, field, sequence, original).catch((error) => {
          if (!isReadInvalidated(error)) feedback.error(error, '定位使用位置失败');
        });
      },
      { modRoot: project.modRoot, page: record.kind, id: record.id },
    );
  }

  async function revealRecord(
    { project, record, originalId }: RecordLocation,
    field: string | undefined,
    sequence: number,
    original: boolean,
  ) {
    const store = useProjectStore();
    const modRoot = project.modRoot;
    const commands = useSaveCommandStore();
    if (project.openCore) {
      const result = await openWorkspaceMod(modRoot, project.openCore);
      if (result.type === 'cancelled' || !commands.isTransitionCurrent(sequence)) return;
      if (result.type === 'mod-loaded') for (const warning of result.warnings) feedback.warning(warning);
      // The newly opened Core tab changes the published session order before a first row key can be resolved.
      await nextTick();
      if (workspace.referenceStatus === 'pending')
        await new Promise<void>((resolve) => {
          const stop = watch(
            () => workspace.referenceStatus,
            (status) => {
              if (status === 'pending') return;
              stop();
              resolve();
            },
          );
        });
      if (!commands.isTransitionCurrent(sequence) || workspace.referenceStatus !== 'ready') return;
    }
    const manifest = store.getManifest(modRoot);
    if (!manifest || (!project.openCore && manifest.sessionId !== project.sessionId)) {
      feedback.info('项目已切换，请重新查找。');
      return;
    }
    const sessionId = manifest.sessionId;
    const current = () => commands.isTransitionCurrent(sequence) && store.getManifest(modRoot) === manifest;
    if (record.kind === 'table') {
      const { table, id } = record;
      let rowKey = record.rowKey;
      const fields = field ? [field] : [];
      if (table === 'descriptions' && field !== 'type' && Object.hasOwn(record.data, 'type')) fields.push('type');
      const selection = { core: false, id, tables: { [table]: fields }, files: {} };
      const matches = (row: typeof record) =>
        row.id === id && row.table === table && row.name === record.name && fields.every((key) => row.data[key] === record.data[key]);
      if (project.openCore) {
        // Source ordinals are not session row keys. Rebind the occurrence before requesting a physical cell.
        const rows = await queryEntityRecords(sessionId, selection);
        if (!current()) return;
        const group = project.records.filter((item) => item.kind === 'table' && item.table === table && item.id === id);
        const row = rows[group.findIndex((item) => item.kind === 'table' && item.rowKey === record.rowKey)];
        if (!row || row.kind !== 'table' || group.length !== rows.length || !matches(row)) {
          feedback.info('原版表格内容已变化，请重新查找。');
          return;
        }
        rowKey = row.rowKey;
      }
      if (!original || !field) return showEntity(sessionId, modRoot, { ...record, rowKey }, field);
      const rows = await queryEntityRecords(sessionId, { ...selection, locate: { rowKey, column: field } });
      if (!current()) return;
      const row = rows.find((item) => item.kind === 'table' && item.rowKey === rowKey);
      if (!row || row.kind !== 'table' || !matches(row)) {
        feedback.info('表格内容已变化，请重新查看来源。');
        return;
      }
      if (!row.cell) {
        feedback.info('保存的文件里没有这一格的原文。');
        return;
      }
      const { path } = store.tableWriteTargets.find((item) => item.sessionId === sessionId && item.table === table)!;
      await openTextEditorWindow({
        sessionId,
        modRoot,
        path,
        line: row.cell.line,
        column: row.cell.column,
        contextLabel: field,
        message: id + ' · ' + field,
      });
      return;
    }
    const kind = record.entityKind;
    if (kind === 'variant' || kind === 'skin' || kind === 'faction')
      return showEntity(sessionId, modRoot, { kind, id: originalId, name: record.name }, field);
    if (!field && kind !== 'skill') {
      await openSpecEditorWindow({ sessionId, modRoot, kind, id: originalId, starsectorRoot: manifest.starsectorRoot });
      return;
    }
    const source = await querySessionEntity(sessionId, kind, originalId);
    if (!current()) return;
    const path = source?.target.source?.path;
    if (!path || normalizeFsPath(path) !== normalizeFsPath(joinRootRelativePath(modRoot, record.relPath))) {
      feedback.info('规格来源已变化，请重新查找。');
      return;
    }
    const position = field && source?.document ? jsonSourceField(source.document, compositionPath(field)) : null;
    if (field && !position) {
      feedback.info('字段位置已变化，请重新查找。');
      return;
    }
    await openTextEditorWindow({
      sessionId,
      modRoot,
      path,
      line: position?.line,
      column: position?.column,
      contextLabel: field,
      message: field ? originalId + ' · ' + field : undefined,
    });
  }

  function navigateToModOverview(modRoot: string): void {
    confirmNavigation(() => workspaceNavigation.navigateToModOverview(modRoot), { modRoot, page: 'mod-overview' });
  }

  function openProjectCodeEditor(modRoot: string): void {
    const manifest = workspace.activeManifest!;
    const input = { sessionId: manifest.sessionId, modRoot, files: [] };
    confirmNavigation(
      () => {
        void openCodeEditor(input).catch((error) => feedback.error(error, '打开代码编辑器失败'));
      },
      { modRoot, page: 'code-editor' },
    );
  }

  function navigateToModTable(modRoot: string, table: CsvTableKey): void {
    confirmNavigation(() => workspaceNavigation.navigateToModTable(modRoot, table), { modRoot, table, page: 'table' });
  }

  function navigateToFileBrowser(modRoot: string): void {
    if (workspace.activeModRoot === modRoot && workspace.currentView === 'file-browser') return;
    confirmNavigation(() => workspaceNavigation.navigateToFileBrowser(modRoot), { modRoot, page: 'file-browser' });
  }

  function navigateToModFileHistory(modRoot: string): void {
    if (workspace.activeModRoot === modRoot && workspace.currentView === 'file-history') return;
    confirmNavigation(() => workspaceNavigation.navigateToModFileHistory(modRoot), { modRoot, page: 'file-history' });
  }

  function navigateToModJson(modRoot: string, page: JsonEditorPageId): void {
    if (workspace.activeModRoot === modRoot && workspace.currentView === 'json-editor' && workspace.jsonPage === page) return;
    confirmNavigation(() => workspaceNavigation.navigateToModJson(modRoot, page), { modRoot, page });
  }

  function activateModTab(modRoot: string): void {
    if (workspace.activeModRoot === modRoot && workspace.isModView) return;
    confirmNavigation(() => workspaceNavigation.activateModTab(modRoot), { modRoot, page: 'activate-mod' });
  }

  function showOverview(): void {
    confirmNavigation(() => workspace.showOverview(), { page: 'overview' });
  }

  function showSettings(): void {
    confirmNavigation(() => workspace.showSettings(), { page: 'settings' });
  }

  function showAbout(): void {
    confirmNavigation(() => workspace.showAbout(), { page: 'about' });
  }

  function confirmNavigation(action: (sequence: number) => void, destination: Record<string, string>) {
    const commands = useSaveCommandStore();
    const sequence = commands.beginTransition();
    const fields = {
      request: String(sequence),
      fromPage: workspace.currentView,
      fromModRoot: workspace.activeModRoot ?? '',
      ...destination,
    };
    debugLog('navigation.requested', () => fields);
    const waiting = commands.waitForSaves();
    if (waiting) {
      void waiting.then((saved) => {
        debugLog('navigation.save_settled', () => ({ ...fields, saved: String(saved) }));
        if (saved && commands.isTransitionCurrent(sequence)) confirmIdleNavigation(action, sequence, fields);
      });
      return;
    }
    confirmIdleNavigation(action, sequence, fields);
  }

  function confirmIdleNavigation(action: (sequence: number) => void, sequence: number, fields: Record<string, string>) {
    const modRoot = workspace.activeModRoot;
    const target =
      modRoot && workspace.currentView === 'table'
        ? { sessionId: workspace.activeSessionId!, modRoot, table: tables.getCsvModState(modRoot)!.currentTab }
        : null;
    const inputs = target ? tables.getTableEditor(target).inputs : useJsonEditorStore().active?.inputs;
    if (inputs) {
      const pending = inputs.commit();
      if (pending) {
        void pending
          .then((accepted) => {
            if (
              accepted &&
              workspace.activeModRoot === modRoot &&
              (!target ||
                (workspace.activeSessionId === target.sessionId && tables.getCsvModState(target.modRoot)?.currentTab === target.table)) &&
              useSaveCommandStore().isTransitionCurrent(sequence)
            ) {
              debugLog('navigation.accepted', () => fields);
              action(sequence);
            }
          })
          .catch((error: unknown) => feedback.error(error));
        return;
      }
    }
    debugLog('navigation.accepted', () => fields);
    action(sequence);
  }

  return {
    coreModRoot,
    locateEntity,
    locateRecord,
    openCore,
    openProjectCodeEditor,
    activateModTab,
    navigateToModFileHistory,
    navigateToModJson,
    navigateToFileBrowser,
    navigateToModOverview,
    navigateToModTable,
    showAbout,
    showOverview,
    showSettings,
  };
}
