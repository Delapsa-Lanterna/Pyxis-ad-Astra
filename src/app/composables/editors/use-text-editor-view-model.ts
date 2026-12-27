import { useProjectSyncStore } from '@/stores/project-sync.store';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
import {
  refreshProjectSourcePaths,
  listenSavedIdentity,
  listenSavedContent,
  sessionContentUpdate,
} from '@/orchestrators/project-sync.orchestrator';
import { computed, ref, watch } from 'vue';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { loadTextFile } from '@/services/text-file-editing.service';
import { followTextIdentity } from '@/services/text-editor.service';
import { committedFileText, committedTextVersions, deletedTextFile } from '@/domain/project-sync/committed-text';
import { isAbsoluteFsPath, joinRootRelativePath, normalizeFsPath, pathBelongsToRoot, renamedPath } from '@/shared/lib/paths';
import { useTextFileState, type TextFileState } from '@/app/composables/text-file-editing/use-text-file-state';
import { readTextContent, writeTextContent } from '@/shared/runtime/text-document';
import { useFieldInputActions } from '@/app/composables/use-field-input-actions';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { retargetTextEditorWindow } from '@/orchestrators/window-identity.orchestrator';

import type { CommittedWriteEvent, TextWindowLocation } from '@/shared/types';
import type { EntityIdentityChange } from '@/shared/types';
import { formatError, errorDiagnosticOf, errorCodeOf, AppError } from '@/shared/lib/errors';

export interface TextEditorViewModelParams {
  mode: 'session' | 'recovery';
  filePath: string | null;
  modRoot: string | null;
  sessionId: string | null;
  title: string;
  line: number | null;
  column: number | null;
}

interface TextEditorTarget {
  path: string;
  mode: 'session' | 'recovery';
  modRoot: string;
  sessionId: string | null;
}

export function useTextEditorViewModel(params: TextEditorViewModelParams) {
  const feedback = useAppFeedback();
  const currentPath = ref(params.filePath);
  let pendingIdentity: {
    change?: EntityIdentityChange;
    nextPath: string;
    target: TextEditorTarget;
    preserve: boolean;
  } | null = null;
  const identityNotice = ref('');
  let identitySequence = 0;

  const title = ref(params.title);
  const contextLabel = ref('错误');
  const contextSeverity = ref('error');
  const contextMessage = ref('');
  const missing = ref(false);
  function clearReadProblem() {
    missing.value = false;
    contextMessage.value = '';
  }
  const targetLine = ref(normalizeEventLine(params.line));
  const targetColumn = ref(normalizeEventLine(params.column));
  const fileState: TextFileState<TextEditorTarget> = useTextFileState<TextEditorTarget>(
    {
      readCompleted: clearReadProblem,
      readFailed: (error) => {
        missing.value = errorCodeOf(error) === 'text.missing';
        contextMessage.value =
          errorCodeOf(error) === 'text.invalid_utf8'
            ? '无法读取文件：请选择文件当前使用的编码，将其转换为 UTF-8 后重试。'
            : formatError(error);
        feedback.error(error, '读取文件失败');
      },
      acceptSaved: async (snapshot) => {
        const target = snapshot.target;
        if (target.sessionId && snapshot.meta.entity)
          await retargetTextEditorWindow(target.sessionId, target.modRoot, target.path, title.value);
      },

      targetKey: (target) => textEditorTargetKey(target),
    },
    () => currentPath.value ?? '',
    () => {
      if (pendingIdentity) void followPendingIdentity();
    },
  );
  const { session: draftSession, document } = fileState;
  watch(
    draftSession.baselineSnapshot,
    (snapshot) => {
      if (snapshot) {
        currentPath.value = snapshot.target.path;
        clearReadProblem();
      }
    },
    { flush: 'sync' },
  );
  const unregisterSave = useSaveCommandStore().registerSaveParticipant({
    targetKey: draftSession.currentTargetKey,
    modRoot: computed(() => params.modRoot),
    saving: draftSession.saving,
    waitForSave: draftSession.waitForSave,
    editing: {
      targets: computed(() => {
        const snapshot = draftSession.baselineSnapshot.value;
        return snapshot?.target.sessionId
          ? snapshot.baseVersions.map((version) => ({
              sessionId: snapshot.target.sessionId!,
              modRoot: snapshot.target.modRoot,
              path: version.path,
            }))
          : [];
      }),
      label: '文本编辑器',
      dirty: draftSession.dirty,
      draftSession: draftSession,
      captureContent: document.captureContent,
      save: async () => {
        const snapshot = await draftSession.saveDraft();
        return snapshot ? { status: 'saved', receipt: snapshot.meta.receipt! } : { status: 'cancelled' };
      },
    },
  });
  const { confirmDiscard } = useFieldInputActions(draftSession.inputs);
  let unlistenChanges: Awaited<ReturnType<typeof listenSavedContent>> | null = null;
  let unlistenIdentity: Awaited<ReturnType<typeof listenSavedIdentity>> | null = null;
  let disposed = false;

  const text = computed(() => writeTextContent(draftSession.draftValue.value));
  const dirty = draftSession.dirty;
  const canUndo = document.canUndo;
  const canRedo = document.canRedo;
  const isErrorContext = computed(() => contextSeverity.value === 'error' && contextMessage.value !== '');
  const isWarningContext = computed(() => contextSeverity.value === 'warning');
  const hasPendingExternalText = computed(() => draftSession.hasPendingExternalValue.value || identityNotice.value !== '');
  const externalTextNotice = computed(
    () => identityNotice.value || (draftSession.hasPendingExternalValue.value ? '外部文本已更新，当前未保存草稿已保留。' : ''),
  );

  let setup: Promise<void> | null = null;
  async function initialize() {
    await (setup ??= setupFile());
    if (draftSession.saving.value) await draftSession.waitForSave();
    if (!disposed) await loadFile();
  }
  async function setupFile() {
    unlistenIdentity = await listenSavedIdentity(handleIdentityApplied);
    if (disposed) {
      unlistenIdentity();
      unlistenIdentity = null;
      return;
    }
    unlistenChanges = await listenSavedContent(handleCommittedWriteEvent, (sessionId) => {
      if (sessionId === draftSession.currentTarget.value?.sessionId) draftSession.cancelRead();
    });
    if (disposed) unlistenChanges();
  }

  function dispose() {
    disposed = true;
    document.dispose();
    unregisterSave();
    unlistenIdentity?.();
    identitySequence++;
    pendingIdentity = null;
    draftSession.dispose();
    unlistenChanges?.();
    unlistenChanges = null;
  }

  async function loadFile() {
    const target = textEditorTarget();
    if (!target) throw new AppError('文件目标不可用', { action: 'accept-window' });
    if (draftSession.ready.value) await draftSession.refreshTarget(target);
    else await draftSession.loadTarget(target);
  }

  async function saveFile() {
    if (useProjectSyncStore().isWaiting(params.modRoot)) return;
    const target = textEditorTarget();
    if (!target) return;
    if (draftSession.saving.value) {
      await draftSession.waitForSave();
      return;
    }
    try {
      if (pendingIdentity) {
        await followPendingIdentity();
        if (pendingIdentity) {
          if (pendingIdentity.change)
            await followTextIdentity(pendingIdentity.change.after.kind, text.value, pendingIdentity.change.after.id);
          return;
        }
      }
      const saved = await draftSession.saveDraft();
      if (!saved || disposed) return;
      feedback.success('文件已保存', { paths: [target.path] });
    } catch (error) {
      const location = errorDiagnosticOf(error).location;
      if (location?.line) {
        targetLine.value = location.line;
        targetColumn.value = location.column ?? undefined;
        contextMessage.value = formatError(error);
        contextSeverity.value = 'error';
      }
      feedback.error(error, '保存文件失败');
    }
  }

  function cancelChanges() {
    if (draftSession.saving.value)
      void draftSession.waitForSave().then((saved) => {
        if (saved && !disposed) draftSession.resetDraft();
      });
    else draftSession.resetDraft();
  }

  useContextMenuScope({
    identity: () => draftSession.currentTargetKey.value ?? '',
    canRefresh: () => Boolean(currentPath.value),
    refresh: async (current) => {
      const target = textEditorTarget()!;
      if (target.sessionId) await refreshProjectSourcePaths(target.sessionId, target.modRoot, [target.path]);
      if (current()) await draftSession.refreshTarget(target);
    },
  });
  function loadPendingExternalText() {
    if (pendingIdentity) {
      void followPendingIdentity();
      return;
    }
    const key = draftSession.currentTargetKey.value;
    const adopt = () => {
      if (disposed || key !== draftSession.currentTargetKey.value) return;
      confirmDiscard(
        () => {
          draftSession.loadPendingExternal();
        },
        draftSession.dirty.value,
        () => draftSession.currentTargetKey.value,
        [draftSession.currentTarget.value!.path],
      );
    };
    if (draftSession.saving.value)
      void draftSession.waitForSave().then((saved) => {
        if (saved) adopt();
      });
    else adopt();
  }

  const updateText = document.replaceSource;

  async function handleIdentityApplied(event: CommittedWriteEvent) {
    const target = textEditorTarget();
    if (
      !target ||
      (target.sessionId !== event.sessionId && !sessionContentUpdate(event, target.sessionId)) ||
      normalizeFsPath(target.modRoot) !== normalizeFsPath(event.modRoot)
    )
      return;
    const reference = pendingIdentity?.nextPath ?? target.path;
    const change = event.result.identityChanges.find(
      (change) =>
        normalizeFsPath(change.before.write.path) === normalizeFsPath(reference) &&
        (change.before.write.path !== change.after.write.path || change.before.id !== change.after.id),
    );
    if (!change) return;
    if (disposed || textEditorTargetKey(target) !== draftSession.currentTargetKey.value) return;
    const preserve = draftSession.dirty.value;
    if (preserve && !pendingIdentity) {
      const choice = await feedback.choose({
        title: change.before.write.path === change.after.write.path ? '跟随文件中的 ID 修改？' : '跟随文件改名？',
        content:
          (change.before.write.path === change.after.write.path
            ? '这份文件中的实体 ID 已由 ' + change.before.id + ' 改为 ' + change.after.id + '。\n\n' + change.after.write.path
            : '当前文件已被重命名。\n\n原路径：\n' + change.before.write.path + '\n\n新路径：\n' + change.after.write.path) +
          '\n\n跟随后保留当前文本，按新的文件身份继续编辑。',
        choices: [{ label: '保留文本并跟随', value: 'follow', type: 'primary' }],
        cancelText: '稍后处理',
      });
      if (disposed || textEditorTargetKey(target) !== draftSession.currentTargetKey.value) return;
      if (choice !== 'follow')
        throw new AppError('文件身份交接尚未确认', { code: 'write.identity_pending', action: 'follow-saved-identity' });
    }
    pendingIdentity = { change, nextPath: change.after.write.path, target, preserve };
    await followPendingIdentity(true);
  }

  async function followPendingIdentity(required = false) {
    const pending = pendingIdentity;
    if (!pending) return;
    const sequence = ++identitySequence;
    const raw = text.value;
    try {
      const followed = pending.preserve
        ? pending.change
          ? await followTextIdentity(pending.change.after.kind, raw, pending.change.after.id)
          : raw
        : null;
      const loaded = await loadTextFile(pending.target.sessionId, pending.target.modRoot, pending.nextPath);
      if (disposed || sequence !== identitySequence || pending !== pendingIdentity || raw !== text.value) return;
      const target = { ...pending.target, path: pending.nextPath };
      await retargetTextEditorWindow(target.sessionId!, target.modRoot, target.path, title.value);
      if (disposed || sequence !== identitySequence || pending !== pendingIdentity || raw !== text.value) return;
      draftSession.adoptIdentity(
        pending.target,
        {
          target,
          value: readTextContent(loaded.text),
          baseVersions: loaded.baseVersions,
          meta: { entity: loaded.entity, receipt: null },
        },
        () => readTextContent(followed ?? loaded.text),
        pending.change ? 'external' : 'identity',
      );
      pendingIdentity = null;
      identityNotice.value = '';
    } catch (error) {
      if (disposed || sequence !== identitySequence || pending !== pendingIdentity) return;
      identityNotice.value = '实体已重命名，当前文本已保留；修正文本后接纳新身份。';
      contextMessage.value = formatError(error);
      contextSeverity.value = 'error';
      const position = errorDiagnosticOf(error).location;
      if (position?.line) {
        targetLine.value = position.line;
        targetColumn.value = position.column ?? undefined;
      }
      if (required) throw error;
    }
  }

  const undoEdit = document.undo;
  const redoEdit = document.redo;

  function handleCommittedWriteEvent(change: CommittedWriteEvent) {
    const target = draftSession.currentTarget.value;
    const update = sessionContentUpdate(change, target?.sessionId);
    if (!update) return undefined;
    if (!target || disposed || pendingIdentity || update.manifest.sessionId !== target.sessionId) return undefined;

    if (normalizeFsPath(update.manifest.modRoot) !== normalizeFsPath(target.modRoot)) return undefined;
    const nextPath = renamedPath(target.path, update.invalidation.renames);
    if (nextPath)
      return [
        async () => {
          const preserve = draftSession.dirty.value;
          if (preserve) {
            const choice = await feedback.choose({
              title: '跟随文件改名？',
              content: `原文件：\n${target.path}\n\n新文件：\n${nextPath}\n\n跟随后保留当前文本。`,
              choices: [{ label: '保留文本并跟随', value: 'follow', type: 'primary' }],
              cancelText: '稍后处理',
            });
            if (disposed || textEditorTargetKey(target) !== draftSession.currentTargetKey.value) return;
            if (choice !== 'follow') throw new AppError('文件身份交接尚未确认', { code: 'write.identity_pending' });
          }
          pendingIdentity = { nextPath, target, preserve };
          await followPendingIdentity(true);
        },
      ];
    const receipt = change.reason === 'refresh' ? null : change.result;
    if (receipt && !draftSession.acceptsSaveDelivery(target, receipt.requestId)) return undefined;
    // A nested Mod owns its entity identities. The parent editor receives file changes only.
    const identities = normalizeFsPath(change.modRoot) === normalizeFsPath(target.modRoot) ? receipt?.identityChanges : undefined;
    if (
      identities?.some(
        (identity) =>
          normalizeFsPath(identity.after.write.path) === normalizeFsPath(target.path) &&
          (identity.before.id !== identity.after.id ||
            normalizeFsPath(identity.before.write.path) !== normalizeFsPath(identity.after.write.path)),
      )
    )
      return undefined;
    const baseline = draftSession.baselineSnapshot.value;
    const entity = baseline?.meta.entity ?? null;
    const identity = identities?.find((entry) => normalizeFsPath(entry.after.write.path) === normalizeFsPath(target.path));
    const content = receipt ? committedFileText(receipt, target.path) : undefined;
    if (content === null) {
      draftSession.cancelRead();
      missing.value = true;
      contextMessage.value = deletedTextFile(target.path).message;
      contextSeverity.value = 'error';
      return undefined;
    }
    const versions =
      receipt && content !== undefined ? committedTextVersions(receipt, target.path, baseline?.baseVersions ?? []) : undefined;
    if (receipt && content !== undefined && (!entity || identity) && versions) {
      if (missing.value) clearReadProblem();
      draftSession.applyExternalForTarget(
        {
          target,
          value: readTextContent(content),
          baseVersions: versions,
          requestId: receipt.requestId,
          meta: { entity: identity ? { target: identity.after, baseVersions: versions } : null, receipt: null },
        },
        true,
      );
      return undefined;
    }
    const affected = update.invalidation.paths.some((path) =>
      pathBelongsToRoot(target.path, isAbsoluteFsPath(path) ? path : joinRootRelativePath(target.modRoot, path)),
    );
    if (affected || update.invalidation.session) return draftSession.refreshTarget(target, true).then(() => {});
    return undefined;
  }

  function applyLocation(location: TextWindowLocation) {
    targetLine.value = normalizeEventLine(location.line);
    targetColumn.value = normalizeEventLine(location.column);
  }
  return {
    document,
    inputs: draftSession.inputs,
    contentReady: draftSession.ready,
    filePath: currentPath,
    title,
    contextLabel,
    contextSeverity,
    contextMessage,
    missing,
    targetLine,
    targetColumn,
    text,
    loading: draftSession.loading,
    saving: draftSession.savingStatus,
    waitForSave: draftSession.waitForSave,
    dirty,
    handoffLocked: computed(() => false),
    canSave: computed(
      () => !useProjectSyncStore().isWaiting(params.modRoot) && draftSession.ready.value && (dirty.value || draftSession.saving.value),
    ),
    hasPendingExternalText,
    externalTextNotice,
    canUndo,
    canRedo,
    isErrorContext,
    isWarningContext,
    initialize,
    retry: () =>
      initialize().then(
        () => true,
        () => false,
      ),
    dispose,
    saveFile,
    cancelChanges,
    loadPendingExternalText,
    updateText,
    applyLocation,
    undoEdit,
    redoEdit,
  };

  function textEditorTarget(): TextEditorTarget | null {
    if (!currentPath.value) {
      feedback.error('缺少文件路径');
      return null;
    }
    if (!params.modRoot) {
      feedback.error('缺少文件读取根目录');
      return null;
    }
    if (params.mode === 'session' && !params.sessionId) {
      feedback.error('缺少文本编辑器 session');
      return null;
    }
    return { path: currentPath.value, mode: params.mode, modRoot: params.modRoot, sessionId: params.sessionId };
  }
}

function textEditorTargetKey(target: TextEditorTarget): string {
  return `${target.mode}\n${target.sessionId ?? ''}\n${normalizeFsPath(target.modRoot)}\n${normalizeFsPath(target.path)}`;
}

function normalizeEventLine(value: number | null): number | undefined {
  return value !== null && Number.isFinite(value) && value > 0 ? value : undefined;
}
