import type { FileChangeReplayDirection, FileHistoryEntrySummary, WriteResult } from '@/shared/types';
import { useProjectStore } from '@/stores/project.store';
import { useFileHistoryStore } from '@/stores/file-history.store';
import { replayFileChangeSet, loadFileHistory } from '@/services/file-history.service';

import { AppError } from '@/shared/lib/errors';

type ProjectStore = ReturnType<typeof useProjectStore>;
export type FileHistoryReplayDirection = FileChangeReplayDirection;

export async function refreshLoadedFileHistory(accepts: () => boolean): Promise<void> {
  const project = useProjectStore();
  const fileHistory = useFileHistoryStore();
  const results = await Promise.allSettled(
    [...project.manifests.values()].map(async ({ sessionId, modRoot }) => {
      try {
        const snapshot = await loadFileHistory(sessionId, modRoot);
        if (accepts() && project.getSessionId(modRoot) === sessionId) fileHistory.applySnapshot(modRoot, snapshot);
      } catch (error) {
        if (accepts() && project.getSessionId(modRoot) === sessionId) throw error;
      }
    }),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

export interface FileHistoryReplayPlan {
  actionText: string;
  direction: FileHistoryReplayDirection;
  entry: FileHistoryEntrySummary;
  modRoot: string;
  sessionId: string;
  revision: number;
}

interface FileHistoryReplayBehavior {
  actionText: string;
  peekEntry: (modRoot: string) => FileHistoryEntrySummary | null;
}

export function createFileReplayPlan(
  project: ProjectStore,
  direction: FileHistoryReplayDirection,
  modRoot: string | null,
): FileHistoryReplayPlan | null {
  if (!modRoot) return null;
  const sessionId = project.getSessionId(modRoot);
  if (!sessionId) return null;
  const behavior = replayBehavior(direction);
  const entry = behavior.peekEntry(modRoot);
  if (!entry) return null;
  return {
    actionText: behavior.actionText,
    direction,
    entry,
    modRoot,
    sessionId,
    revision: useFileHistoryStore().getHistoryStacks(modRoot).revision,
  };
}

export async function executeFileReplayPlan(plan: FileHistoryReplayPlan, project: ProjectStore): Promise<WriteResult> {
  assertReplayPlanStillCurrent(plan, project);
  const result = await replayFileChangeSet(plan.sessionId, plan.modRoot, plan.direction, plan.entry.id, plan.revision);
  if (project.getSessionId(plan.modRoot) !== plan.sessionId) return result;
  return result;
}

function assertReplayPlanStillCurrent(plan: FileHistoryReplayPlan, project: ProjectStore): void {
  const behavior = replayBehavior(plan.direction);
  const currentEntry = behavior.peekEntry(plan.modRoot);
  if (currentEntry?.id !== plan.entry.id) {
    throw new AppError('文件历史已更新，请检查最新记录后再试', { action: 'execute-file-history-replay' });
  }
  const currentSessionId = project.getSessionId(plan.modRoot);
  if (currentSessionId !== plan.sessionId) {
    throw new AppError('项目已关闭或重新打开，请重新打开文件历史再试', { action: 'execute-file-history-replay' });
  }
}

function replayBehavior(direction: FileHistoryReplayDirection): FileHistoryReplayBehavior {
  const fileHistory = useFileHistoryStore();
  if (direction === 'undo') {
    return {
      actionText: '撤销',
      peekEntry: (modRoot) => fileHistory.peekSavedWriteUndo(modRoot),
    };
  }
  return {
    actionText: '重做',
    peekEntry: (modRoot) => fileHistory.peekSavedWriteRedo(modRoot),
  };
}
