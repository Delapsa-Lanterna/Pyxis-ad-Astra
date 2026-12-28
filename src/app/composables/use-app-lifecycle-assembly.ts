import { requestClose, readyNativeClose, replyNativeClose } from '@/services/app-lifecycle.service';
import { onUnmounted, onScopeDispose, watch, type Ref } from 'vue';
import { useSettingsStore } from '@/stores/settings.store';
import type { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import type { ContextMenuHost } from '@/app/composables/use-context-menu';
import { refreshLoadedFileHistory } from '@/orchestrators/file-history-replay.orchestrator';
import { pauseProjectDisplay, startProjectSync } from '@/orchestrators/project-sync.orchestrator';
import { recordWindowEventHandlerError } from '@/orchestrators/window-event-errors.orchestrator';
import { flushSettings, startSettingsPersistence, startSettingsMirror } from '@/orchestrators/settings-persistence.orchestrator';
import { provideWindowCloseState } from './use-window-close-state';
import { provideAppCloseActions, useAppCloseParticipant } from './use-app-close-participant';
import { flushPerformanceMonitor, retainPerformanceMonitorError } from '@/app/performance-monitor';
import { flushApplicationLogs } from '@/services/app-log.service';
import { managedWindowContext } from '@/windows/window-context.window';
import { logIdentity } from '@/shared/lib/log-fields';
import { debugLog } from '@/shared/runtime/app-log-queue';
import type { AppFeedback, WindowFeedback } from '@/shared/types';
import { createModSaveCoordinator } from '@/orchestrators/mod-save.orchestrator';
import { useWindowShortcuts } from './use-window-shortcuts';

async function flushPerformance() {
  await flushPerformanceMonitor()?.catch(retainPerformanceMonitorError);
}

export function useAppLifecycleAssembly(feedback: WindowFeedback) {
  let disposed = false;
  let stopSync: (() => void) | null = null;
  void startProjectSync(feedback)
    .then((stop) => {
      if (disposed) stop();
      else stopSync = stop;
    })
    .catch((error) => recordWindowEventHandlerError(error, 'save-registration'));
  onScopeDispose(() => {
    disposed = true;
    stopSync?.();
  });
  provideAppCloseActions({
    readyClose: readyNativeClose,
    replyClose: replyNativeClose,
    prepareDisplay: pauseProjectDisplay,
    flushPerformance,
    flushSettings: async () => {
      await flushSettings();
      debugLog('window.close_prepared', () => logIdentity(managedWindowContext.value));
      await flushApplicationLogs();
      await flushPerformance();
    },
  });
  const closing = provideWindowCloseState({ requestClose, createParticipant: useAppCloseParticipant });
  const modSave = createModSaveCoordinator(feedback, () => closing.value);
  void modSave.ready.catch((error) => feedback.error(error, '无法启用整个 Mod 的保存功能'));
  useWindowShortcuts({ commands: { saveMod: () => void modSave.saveCurrentMod() } });
  onScopeDispose(modSave.dispose);
  return closing;
}

export function useCsvHistoryLimit(tables: ReturnType<typeof useCsvEditorStore>) {
  const settings = useSettingsStore();
  watch(() => settings.editHistoryLimit, tables.setHistoryLimit, { immediate: true, flush: 'sync' });
}

export function useAppSettings(mode: 'main' | 'child') {
  onUnmounted(mode === 'main' ? startSettingsPersistence(refreshLoadedFileHistory) : startSettingsMirror());
}

export function useWindowMenuHost(feedback: AppFeedback, closing: Readonly<Ref<boolean>>): ContextMenuHost {
  const commands = useSaveCommandStore();
  return {
    closing,
    feedback,
    waitForSaves: () => commands.waitForSaves(),
    bindPriorityKeys: (priority) => useWindowShortcuts({ priority }),
  };
}
