import { useJsonEditorStore } from '@/stores/json-editor.store';
import { navigateToModTable, navigateToModJson } from '@/orchestrators/workspace-navigation.orchestrator';
import { miscCsvFile } from '@/domain/misc-config';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { onMounted, onUnmounted, watch } from 'vue';
import { useWindowCloseRequest } from './use-window-close-state';
import type { AppFeedback, AssociatedSpecWrite } from '@/shared/types';
import type { AssociatedSpecCandidate } from '@/domain/csv-editor/associated-spec-candidates';
import { removeLoadedModRuntime } from '@/orchestrators/workspace-lifecycle.orchestrator';
import {
  restorePersistedWorkspace,
  watchWorkspacePersistence,
  type WorkspacePersistenceWatcher,
} from '@/orchestrators/workspace-persistence.orchestrator';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { recordLogBestEffort } from '@/services/app-log.service';
import { debugLog } from '@/shared/runtime/app-log-queue';
import { buildModOpeningFailure, modOpeningFailureNotice } from '@/domain/project/load-diagnostics';
import { AppError, formatError } from '@/shared/lib/errors';
import { useCsvSaveParticipants } from '@/app/composables/csv-editor/use-csv-save-participants';
import { publishReferenceSources } from '@/orchestrators/project-sync.orchestrator';

// Main-window-only bootstrap: startup restore, workspace-state persistence and
// window save events run once per application shell, never per page component.
export function useWorkspaceShellLifecycle(
  feedback: AppFeedback,
  selectAssociatedSpecs: (candidates: AssociatedSpecCandidate[]) => Promise<AssociatedSpecWrite[] | null>,
) {
  useCsvSaveParticipants(feedback, selectAssociatedSpecs, ({ modRoot, table, sessionId }) => {
    if (miscCsvFile(table)) {
      useJsonEditorStore().selection(sessionId, 'misc-config').value = table;
      navigateToModJson(modRoot, 'misc-config');
    } else navigateToModTable(modRoot, table);
  });
  const requestClose = useWindowCloseRequest();
  const workspace = useWorkspaceStore();
  let workspacePersistence: WorkspacePersistenceWatcher | null = null;
  let disposed = false;
  let publishing = Promise.resolve();
  let latest = 0;
  watch([() => workspace.referencePlan, () => workspace.referenceRetry], ([plan, retry], [previous, attempted]) => {
    const { sources, order } = plan;
    // Tab order only selects preceding layers while a reference source exists.
    if (retry === attempted && ((!sources.length && !previous.sources.length) || JSON.stringify(plan) === JSON.stringify(previous))) return;
    const request = ++latest;
    workspace.referenceStatus = 'pending';
    publishing = publishing.then(async () => {
      if (disposed) return;
      try {
        await publishReferenceSources(sources, order);
        if (!disposed && latest === request) workspace.referenceStatus = 'ready';
      } catch (error) {
        if (disposed) return;
        if (latest === request) workspace.referenceStatus = 'failed';
        feedback.error(error, '更新引用来源失败');
      }
    });
  });

  onMounted(async () => {
    recordLogBestEffort({
      level: 'info',
      code: 'app.started',
      message: 'app started',
      path: null,
      line: null,
      fields: { version: __APP_VERSION__, startup: 'workspace-restore' },
    });
    workspacePersistence = watchWorkspacePersistence();
    const persistence = workspacePersistence;
    let shouldPersistRestoredWorkspace = false;
    try {
      persistence.beginRestore();
      await useSaveCommandStore().trackCloseAction(
        restorePersistedWorkspace({
          isCurrent: () => !disposed,
          onModRestoreError: async (modRoot, displayName, error) => {
            if (disposed) return;
            const failure = buildModOpeningFailure(modRoot, error);
            await removeLoadedModRuntime(modRoot, requestClose, 'restore-error');
            if (disposed) return;
            workspace.setModOpeningFailure(failure);
            feedback.error(
              new AppError(formatError(error), {
                cause: error,
                fileTarget: modOpeningFailureNotice(failure).diagnostic.fileTarget,
              }),
              `恢复 ${displayName} 失败`,
            );
          },
          onModRestoreWarnings: (displayName, warnings) => {
            if (disposed) return;
            for (const warning of warnings) {
              feedback.warning({ ...warning, userMessage: `${displayName}：${warning.userMessage}` });
            }
          },
        })
          .then(() => {
            shouldPersistRestoredWorkspace = !disposed;
          })
          .finally(async () => {
            try {
              await persistence.finishRestore(shouldPersistRestoredWorkspace);
            } catch (error) {
              if (!disposed) feedback.error(error, '保存工作区状态失败');
            }
          }),
      );
    } catch (error) {
      if (!disposed) feedback.error(error, '恢复工作区状态失败');
    }
  });

  onUnmounted(() => {
    disposed = true;
    if (workspace.referenceStatus === 'pending') workspace.referenceStatus = 'failed';
    debugLog('window.shell_unmounted', () => ({
      version: __APP_VERSION__,
      modRoot: workspace.activeModRoot ?? '',
      sessionId: workspace.activeSessionId ?? '',
    }));
    workspacePersistence?.stop();
    workspacePersistence = null;
  });
  return async () => {
    await workspacePersistence?.flush();
  };
}
