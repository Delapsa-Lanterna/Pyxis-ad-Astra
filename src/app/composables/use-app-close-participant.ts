import { dialogBody, dialogFiles, dialogGroup } from '@/shared/ui/dialog-content';
import { pauseQueryReads } from '@/app/composables/use-query-read-owner';
import { inject, provide, nextTick, watch, type InjectionKey } from 'vue';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { currentWindowLabel, listenCurrentWindowCloseRequest } from '@/windows/current.window';
import { listenAppEvent, type UnlistenFn } from '@/shared/runtime/event.runtime';
import { WINDOW_EVENTS } from '@/windows/window.events';
import { updateNativeWindowStatus } from '@/services/window.service';
import { useProjectStore } from '@/stores/project.store';
import { useProjectSyncStore } from '@/stores/project-sync.store';
import { normalizeFsPath } from '@/shared/lib/paths';
import { managedWindowContext, settleWindowRequests } from '@/windows/window-context.window';
import { recordWindowEventHandlerError } from '@/orchestrators/window-event-errors.orchestrator';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import { useWindowCloseState, useWindowCloseRequest, type WindowCloseParticipantOptions } from './use-window-close-state';
import type { CloseDecision, CloseDocument, ClosePhase, ChooseOptions, ErrorDiagnostic, WindowCloseIntent } from '@/shared/types';
import { runCloseSave, settleProjectSaves } from '@/orchestrators/project-sync.orchestrator';
import { useWindowShortcuts } from './use-window-shortcuts';
import { prepareCloseSave } from '@/orchestrators/mod-save.orchestrator';
interface AppCloseActions {
  replyClose: (
    operationId: number,
    phase: ClosePhase,
    accepted: boolean,
    diagnostic: ErrorDiagnostic | null,
    decision?: CloseDecision,
  ) => Promise<void>;
  readyClose: () => Promise<void>;
  prepareDisplay: () => () => Promise<void>;
  flushPerformance: () => Promise<void>;
  flushSettings: () => Promise<void>;
}
const appCloseActionsKey: InjectionKey<AppCloseActions> = Symbol('app-close-actions');

export function provideAppCloseActions(actions: AppCloseActions) {
  provide(appCloseActionsKey, actions);
}

function useExternalWriteGuard(options: WindowCloseParticipantOptions, unavailable: () => boolean, reply: AppCloseActions['replyClose']) {
  const commands = useSaveCommandStore(),
    project = useProjectStore(),
    sync = useProjectSyncStore();
  const lifetime = new AbortController();
  const pointerIds = new Set<number>();
  const observe = { capture: true, signal: lifetime.signal };
  let composing = false;
  // Independent projects share the main window. A late release belongs only to its own reservation.
  type Guard = { id: number; blocks?: () => boolean };
  const guards = new Map<string, Guard>();
  function blocking() {
    for (const guard of guards.values()) if (guard.blocks?.()) return true;
    return false;
  }
  useWindowShortcuts({
    priority: (event) => {
      if (!blocking()) return false;
      event.stopImmediatePropagation();
      return true;
    },
  });
  window.addEventListener(
    'compositionstart',
    () => {
      composing = true;
    },
    observe,
  );
  window.addEventListener(
    'compositionend',
    () => {
      composing = false;
    },
    observe,
  );
  window.addEventListener('pointerdown', (event) => pointerIds.add(event.pointerId), observe);
  for (const name of ['pointerup', 'pointercancel'] as const) {
    window.addEventListener(name, (event) => pointerIds.delete(event.pointerId), observe);
  }
  window.addEventListener('blur', () => pointerIds.clear(), { signal: lifetime.signal });
  // Keep focus, selection and receipt handling intact while a relevant editor is reserved.
  function block(event: Event) {
    if (!blocking()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  for (const event of [
    'beforeinput',
    'pointerdown',
    'mousedown',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'cut',
    'paste',
    'drop',
    'submit',
    'wheel',
  ])
    window.addEventListener(event, block, { ...observe, passive: false });

  function busy() {
    return new AppError('项目仍在处理编辑或保存，请稍后再试。', { code: 'bridge.busy' });
  }
  function check(scope: WindowCloseIntent['scope'], paths?: string[]) {
    if (scope.kind !== 'sessions' || !scope.sessionIds.length || unavailable()) throw busy();
    const sessions = new Set(scope.sessionIds);
    const participants = commands.participantsForClose(scope);
    function affected(path: string) {
      if (!paths?.length) return true;
      const key = normalizeFsPath(path);
      return paths.some((candidate) => candidate === key || key.startsWith(candidate + '/') || candidate.startsWith(key + '/'));
    }
    const affectedEditors = participants.flatMap(({ participant }) => {
      const editing = participant.editing!;
      if (!editing.targets.value.some((target) => sessions.has(target.sessionId) && affected(target.path))) return [];
      return editing.saveGroup?.()?.members ?? [participant];
    });
    const identity = managedWindowContext.value?.identity;
    const file = identity?.type === 'text-editor' || identity?.type === 'recovery' ? identity.path : undefined;
    const blocks = () => {
      if (options.activeSessionId && !sessions.has(options.activeSessionId() ?? '')) return false;
      const path = options.activePath?.() ?? file;
      return path ? affected(path) : !paths?.length || !participants.length || affectedEditors.length > 0;
    };
    // Recovery documents have no registered project session. Use their own path and draft.
    const checkAggregate = !paths?.length || (!participants.length && (!file || affected(file)));
    if (
      (checkAggregate && (options.dirtyForScope?.(scope) ?? options.dirty.value)) ||
      affectedEditors.some(({ editing }) => editing?.dirty.value || editing?.draftSession.inputs.dirty.value)
    ) {
      throw new AppError('桌面编辑器中有未保存的修改，请先处理后再写入。', { code: 'bridge.unsaved' });
    }
    if (
      (blocks() && (composing || pointerIds.size > 0)) ||
      affectedEditors.some((participant) => participant.saving.value || commands.isSaveQueued(participant))
    )
      throw busy();

    const roots = new Set<string>();
    if (identity?.modRoot) roots.add(identity.modRoot);
    for (const manifest of project.manifests.values()) {
      if (sessions.has(manifest.sessionId)) roots.add(manifest.modRoot);
    }
    for (const { participant } of participants) {
      if (participant.modRoot.value) roots.add(participant.modRoot.value);
    }
    for (const root of roots) {
      // The final file set arrives from the reviewed write already at the head of this queue.
      if (commands.hasPendingSave(root) || (!paths?.length && sync.isWaiting(root))) throw busy();
    }
    if (!options.dirtyForScope && commands.hasPendingSave()) throw busy();
    const rootKeys = new Set([...roots].map(normalizeFsPath));
    if (
      sync.pending.some(
        ({ event }) =>
          event &&
          ((event.sessionId && sessions.has(event.sessionId)) ||
            event.result.sessionUpdates.some((update) => sessions.has(update.sessionId)) ||
            rootKeys.has(normalizeFsPath(event.modRoot))),
      ) ||
      sync.blocked.some((work) => rootKeys.has(normalizeFsPath(work.modRoot)))
    )
      throw busy();
    return blocks;
  }
  async function handle({ phase, scope, operationId: id, writePaths }: WindowCloseIntent) {
    const key = scope.kind === 'sessions' ? (scope.sessionIds[0] ?? '') : '';
    const previous = guards.get(key);
    if (lifetime.signal.aborted || (previous && previous.id > id)) return;
    if (phase === 'releaseWrite') {
      guards.set(key, { id });
      return;
    }
    if (previous?.id === id) return;
    const guard: Guard = { id };
    guards.set(key, guard);
    const paths = writePaths?.map(normalizeFsPath);
    try {
      check(scope, paths);
      await settleWindowRequests();
      await options.settle?.();
      await commands.settleCloseActions();
      await nextTick();
      if (guards.get(key) !== guard) return;
      guard.blocks = check(scope, paths);
    } catch (error) {
      if (guards.get(key) !== guard) return;
      await reply(id, phase, false, errorDiagnosticOf(error));
      return;
    }
    try {
      await reply(id, phase, true, null, { kind: 'guarded' });
    } catch (error) {
      delete guard.blocks;
      throw error;
    }
  }
  function dispose() {
    lifetime.abort();
    guards.clear();
  }
  return { handle, dispose };
}

export function useAppCloseParticipant(options: WindowCloseParticipantOptions) {
  const feedback = useAppFeedback(),
    commands = useSaveCommandStore(),
    closing = useWindowCloseState()!;
  const actions = inject(appCloseActionsKey)!;
  const requestClose = useWindowCloseRequest();
  const unlisteners: UnlistenFn[] = [];
  let disposed = false;
  const operations: {
    id: number;
    focusedElement: Element | null;
    acceptsPreparedContent: () => boolean;
    documents: CloseDocument[];
    groups: ReturnType<typeof prepareCloseSave>;
    saving: boolean;
    reveal?: () => void | Promise<void>;
    resume: Array<() => Promise<void>>;
  }[] = [];
  async function releaseSources(operation: (typeof operations)[number], firstError?: unknown) {
    for (const release of operation.resume.splice(0)) {
      try {
        await release();
      } catch (error) {
        firstError ??= error;
      }
    }
    await nextTick();
    if (firstError) throw firstError;
  }
  let pendingStages = Promise.resolve();
  let pending: Promise<boolean> | null = null;
  const external = useExternalWriteGuard(options, () => disposed || closing.value || !!pending, actions.replyClose);
  async function handle(intent: WindowCloseIntent & { phase: Exclude<ClosePhase, 'guardWrite' | 'releaseWrite'> }) {
    if (intent.phase === 'hold') {
      operations.push({
        id: intent.operationId,
        focusedElement: document.activeElement,
        acceptsPreparedContent: () => true,
        resume: [],
        documents: [],
        groups: [],
        saving: false,
      });
      closing.value = true;
    }
    const operation = operations.at(-1);
    if (operation?.id !== intent.operationId) {
      await actions.replyClose(intent.operationId, intent.phase, true, null);
      return;
    }
    let accepted = true;
    let diagnostic = null;
    let decision: CloseDecision | undefined;
    const dirty = () => options.dirtyForScope?.(intent.scope) ?? options.dirty.value;
    const check = () => {
      if (!operation.acceptsPreparedContent()) throw new AppError('待关闭的内容已变化，请重新确认', { action: 'close-confirm' });
    };
    try {
      switch (intent.phase) {
        case 'hold':
          break;
        case 'settle':
          await settleWindowRequests();
          await options.settle?.();
          await commands.settleCloseActions();
          if (intent.scope.kind === 'window' || currentWindowLabel() === 'main') {
            await settleProjectSaves(intent.scope, feedback);
            while (commands.hasPendingSave()) {
              if (!(await commands.waitForSaves()) && commands.hasPendingSave())
                throw new AppError('保存尚未完成', { action: 'close-prepare' });
            }
          }
          break;
        case 'prepare':
          operation.resume.push(pauseQueryReads());
          operation.resume.push(actions.prepareDisplay());
          for (const prepare of commands.closePreparations()) operation.resume.push(prepare());
          commands.closePrepared = true;
          await nextTick();
          {
            const current = commands.captureCloseState(),
              hadChanges = dirty();
            operation.acceptsPreparedContent = () => current() && dirty() === hadChanges;
            operation.groups = prepareCloseSave(commands, intent.scope);
            operation.documents = operation.groups.map((group) => group.document);
            if (hadChanges && !operation.documents.length) operation.documents.push({ label: options.content, paths: [] });
            if (operation.documents.length) decision = { kind: 'changes', documents: operation.documents };
          }
          break;
        case 'confirm': {
          check();
          const documents = intent.documents ?? operation.documents;
          if (!documents.length) break;
          if (intent.onlyIfClean) {
            accepted = false;
            break;
          }
          const choices: ChooseOptions['choices'] = [];
          const canSave = documents.every((item) => item.paths.length > 0);
          if (canSave) choices.push({ label: '保存全部并关闭', value: 'save', type: 'primary' });
          choices.push({ label: '放弃修改并关闭', value: 'discard', type: 'warning' });
          const choice = await feedback.choose({
            choices,
            cancelText: '继续编辑',
            content: () =>
              dialogBody(
                canSave
                  ? '选择保存全部并关闭后，会依次保存以下内容。遇到错误时窗口会保持打开，已经保存的文件会保留。'
                  : '这里有修改无法直接保存。选择继续编辑可以返回处理，放弃修改会丢失下面列出的未保存内容。',
                ...documents.map((item) => dialogGroup(item.label, ...(item.paths.length ? [dialogFiles(item.paths)] : []))),
              ),
            title: canSave ? '关闭前保存修改？' : '放弃未保存的修改并关闭？',
          });
          check();
          if (choice === 'save' && canSave) decision = { kind: 'save' };
          else if (choice === 'discard') decision = { kind: 'discard' };
          else accepted = false;
          break;
        }
        case 'beginSave':
          check();
          operation.saving = true;
          await releaseSources(operation);
          break;
        case 'save':
          for (const group of operation.groups) {
            try {
              const status = await runCloseSave(intent.operationId, group.save);
              if (status === 'cancelled') {
                operation.reveal = () => group.reveal();
                accepted = false;
                break;
              }
            } catch (error) {
              operation.reveal = () => group.reveal(error);
              throw error;
            }
          }
          break;
        case 'verify': {
          if (!operation.saving) {
            check();
            break;
          }
          await settleProjectSaves(intent.scope);
          await nextTick();
          const remaining = prepareCloseSave(commands, intent.scope);
          if (remaining.length || dirty() || commands.hasPendingSave()) {
            operation.reveal = remaining[0]?.reveal;
            throw new AppError('仍有未保存的修改，请检查后再关闭', { action: 'close-save' });
          }
          break;
        }
        case 'flush':
          await options.flush?.();
          if (currentWindowLabel() === 'main') await actions.flushSettings();
          else await actions.flushPerformance();
          break;
        case 'resume': {
          operations.pop();
          let releaseError: unknown;
          try {
            options.acceptReleasedSessions?.(intent.releasedSessions);
          } catch (error) {
            releaseError = error;
          }
          await nextTick();
          commands.closePrepared = false;
          closing.value = operations.length > 0;
          await releaseSources(operation, releaseError);
          const { focusedElement } = operation;
          if (!closing.value && operation.reveal) await operation.reveal();
          else if (!closing.value && focusedElement instanceof HTMLElement && focusedElement.isConnected) focusedElement.focus();
          break;
        }
      }
    } catch (error) {
      accepted = false;
      diagnostic = errorDiagnosticOf(error);
    }
    if (!disposed) {
      if (decision) await actions.replyClose(intent.operationId, intent.phase, accepted, diagnostic, decision);
      else await actions.replyClose(intent.operationId, intent.phase, accepted, diagnostic);
    }
  }
  async function install() {
    const stop = await listenCurrentWindowCloseRequest((event) => {
      event.preventDefault();
      void requestWindowClose();
    });
    if (disposed) {
      stop();
      return;
    }
    unlisteners.push(stop);
    const unlisten = await listenAppEvent<WindowCloseIntent>(
      WINDOW_EVENTS.windowCloseIntent,
      (intent) => {
        const { phase } = intent;
        if (phase === 'guardWrite' || phase === 'releaseWrite') return external.handle(intent);
        pendingStages = pendingStages
          .then(() => handle({ ...intent, phase }))
          .catch((error) => recordWindowEventHandlerError(error, WINDOW_EVENTS.windowCloseIntent));
        return pendingStages;
      },
      recordWindowEventHandlerError,
      currentWindowLabel(),
    );
    if (disposed) {
      unlisten();
      return;
    }
    unlisteners.push(
      unlisten,
      watch(
        () => [options.dirty.value, commands.hasPendingSave()] as const,
        ([dirty, saving]) => {
          void updateNativeWindowStatus({ dirty, saving }).catch((error) => feedback.error(error));
        },
        { immediate: true, flush: 'sync' },
      ),
    );
    await actions.readyClose();
  }
  function requestWindowClose(): Promise<boolean> {
    if (pending) return pending;
    pending = requestClose({ kind: 'window' })
      .then((result) => {
        if (result.diagnostic) feedback.error(result.diagnostic, '关闭失败');
        return result.status === 'closed';
      })
      .catch((error) => {
        feedback.error(error, '关闭失败');
        return false;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }
  function dispose() {
    disposed = true;
    external.dispose();
    operations.length = 0;
    unlisteners.splice(0).forEach((stop) => stop());
  }
  return { install, requestClose: requestWindowClose, dispose };
}
