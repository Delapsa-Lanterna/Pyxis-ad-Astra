import * as workspaceNavigation from '@/orchestrators/workspace-navigation.orchestrator';
import { entityPages, type WorkspaceSearchMatch } from '@/domain/workspace/entity-locations';
import { openSpecProjectileEditorWindow } from '@/windows/spec-editor.window';
import { useProjectStore } from '@/stores/project.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useJsonEditorStore } from '@/stores/json-editor.store';
import type { JsonEditorPageId, CsvTableKey } from '@/shared/types';
import { debugLog } from '@/shared/runtime/app-log-queue';
import { computed } from 'vue';
import { useCoreAssetsStore } from '@/stores/core-assets.store';
import { gameCoreDirectoryPath } from '@/shared/lib/paths';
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

  function locateEntity({ entry, sessionId, mod }: WorkspaceSearchMatch) {
    const modRoot = mod.modRoot;
    confirmNavigation(
      () => {
        const manifest = useProjectStore().getManifest(modRoot);
        if (manifest?.sessionId !== sessionId) {
          feedback.info('项目已切换，请重新查找。');
          return;
        }
        const identity = { sessionId, modRoot, id: entry.id };
        if (entry.kind === 'projectile') {
          void openSpecProjectileEditorWindow({ ...identity, starsectorRoot: manifest.starsectorRoot }).catch((error) =>
            feedback.error(error, '打开弹体编辑器失败'),
          );
          return;
        }
        if (entry.kind === 'table') {
          workspaceNavigation.navigateToModTable(modRoot, entry.table);
          workspace.entityLocation = { ...identity, kind: 'table', table: entry.table, rowKey: entry.rowKey };
        } else {
          workspaceNavigation.navigateToModJson(modRoot, entityPages[entry.kind]);
          workspace.entityLocation = { ...identity, kind: entry.kind };
        }
      },
      { modRoot, page: entry.kind, id: entry.id },
    );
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

  function confirmNavigation(action: () => void, destination: Record<string, string>) {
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

  function confirmIdleNavigation(action: () => void, sequence: number, fields: Record<string, string>) {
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
              action();
            }
          })
          .catch((error: unknown) => feedback.error(error));
        return;
      }
    }
    debugLog('navigation.accepted', () => fields);
    action();
  }

  return {
    coreModRoot,
    locateEntity,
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
