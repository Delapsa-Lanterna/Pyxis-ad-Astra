import { ref } from 'vue';
import { dialogBody, dialogFiles, dialogGroup, dialogSelect } from '@/shared/ui/dialog-content';
import type { WindowFeedback, FileReference, ChooseOptions } from '@/shared/types';
import type {
  CloseScope,
  ModSaveTarget,
  WindowSaveItem,
  WindowSaveMessage,
  WindowSavePreparation,
  WindowSaveParticipant,
  WindowSaveReply,
  WindowSaveRequest,
} from '@/shared/types';
import { useSaveCommandStore, type SaveParticipant } from '@/stores/save-command.store';
import { useProjectStore } from '@/stores/project.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { currentWindowLabel } from '@/windows/current.window';
import { managedWindowContext } from '@/windows/window-context.window';
import {
  queryEditTargetOwners,
  registerWindowSaveReceiver,
  unregisterWindowSaveReceiver,
  requestWindowSave,
  replyWindowSave,
} from '@/services/window.service';
import { AppError, appendFileReferenceLocation, errorDiagnosticOf, extractFileReferenceFromError, formatError } from '@/shared/lib/errors';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
import { stableStringify } from '@/shared/lib/stable-compare';

type BatchAction = Extract<WindowSaveRequest['action'], { kind: 'batch' | 'prepare' | 'retry' }>;

function saveTargetKey(participant: SaveParticipant) {
  const group = participant.editing!.saveGroup?.();
  return group ? JSON.stringify([participant.targetKey.value, group.revision]) : participant.targetKey.value;
}

function captureDocument(participant: SaveParticipant, pendingInput = false) {
  const editing = participant.editing!,
    captured = editing.captureContent?.();
  const value = captured ? undefined : stableStringify(editing.draftSession.draftValue.value);
  const content = captured ?? (() => stableStringify(editing.draftSession.draftValue.value) === value),
    input = editing.draftSession.inputs.captureContext();
  return () => content() && input() && (pendingInput || !editing.draftSession.inputs.dirty.value);
}

function savePaths(members: readonly SaveParticipant[]) {
  return members.flatMap((member) => member.editing!.targets.value.map((own) => own.path));
}

type Commands = ReturnType<typeof useSaveCommandStore>;
function saveGroups(members: { id: number; participant: SaveParticipant }[], paths: string[] | null = null) {
  const scope = paths && new Set(paths.map(normalizeFsPath));
  const included = new Set<SaveParticipant>();
  const result: { id: number; participant: SaveParticipant; members: readonly SaveParticipant[] }[] = [];
  for (const { id, participant } of members) {
    if (included.has(participant)) continue;
    const group = participant.editing!.saveGroup?.()?.members ?? [participant];
    for (const member of group) included.add(member);
    if (scope && !group.some((member) => member.editing!.targets.value.some((own) => scope.has(normalizeFsPath(own.path))))) continue;
    result.push({ id, participant, members: group });
  }
  return result;
}

function sameSavePaths(members: readonly SaveParticipant[], expected: string[]) {
  const paths = savePaths(members);
  return paths.length === expected.length && paths.every((path, index) => path === expected[index]);
}
async function saveGroup(
  commands: Commands,
  participant: SaveParticipant,
  members: readonly SaveParticipant[],
  paths: string[],
  accepts: () => boolean,
  confirmed?: () => boolean,
) {
  function checkTarget() {
    if (!accepts()) throw new AppError('要保存的文件有变化，请检查后再保存', { action: 'save-mod' });
  }
  checkTarget();
  if (!(await Promise.all(members.map((member) => commands.waitForParticipant(member)))).every(Boolean))
    throw new AppError('上一次保存未完成，请先检查保存结果', { action: 'save-mod' });
  checkTarget();
  if (!sameSavePaths(members, paths)) throw new AppError('需要保存的文件有变化，请重新确认', { action: 'save-mod' });
  if (confirmed && !confirmed()) throw new AppError('文件刚刚发生变化，请重新确认要保存的修改', { action: 'save-mod' });
  for (const member of members) {
    if ((await member.editing!.draftSession.inputs.commit()) === false) return 'cancelled';
    checkTarget();
  }
  if (!sameSavePaths(members, paths)) throw new AppError('需要保存的文件有变化，请重新确认', { action: 'save-mod' });
  return members.some((member) => member.editing!.dirty.value) ? (await commands.requestSave(participant)).status : 'noop';
}

export function prepareCloseSave(commands: Commands, scope: CloseScope) {
  return saveGroups(commands.participantsForClose(scope))
    .filter(({ members }) => members.some(({ editing }) => editing!.dirty.value || editing!.draftSession.inputs.dirty.value))
    .map(({ id, participant, members }) => {
      const target = saveTargetKey(participant),
        paths = savePaths(members);
      const document = { label: members.length > 1 ? '关联文件 (' + members.length + ')' : participant.editing!.label, paths };
      const accepts = () => commands.registered(id, participant) && target === saveTargetKey(participant);
      const captures = members.map((member) => captureDocument(member, true));
      return {
        document,
        reveal: (error?: unknown) => {
          const path = extractFileReferenceFromError(error)?.path;
          const selected =
            path &&
            members.find((member) => member.editing!.targets.value.some((own) => normalizeFsPath(own.path) === normalizeFsPath(path)));
          const editing = (selected || participant).editing!;
          return editing.reveal?.();
        },
        save: () => saveGroup(commands, participant, members, paths, accepts, () => captures.every((check) => check())),
      };
    });
}

function failedTargets(target: ModSaveTarget, items: WindowSaveItem[]) {
  const root = normalizeFsPath(target.modRoot);
  const files = new Map<string, FileReference>();
  const reviews = new Map<string, FileReference>();
  for (const item of items) {
    if (item.status !== 'failed') continue;
    const error = extractFileReferenceFromError(item.diagnostic);
    if (item.diagnostic?.code === 'recovery.pending') {
      if (error) reviews.set(normalizeFsPath(error.path), error);
      continue;
    }
    const paths = error ? [error.path] : item.retry ? item.paths : [];
    for (const path of paths) {
      if (!pathBelongsToRoot(path, target.modRoot) || normalizeFsPath(path) === root) continue;
      const source = error ?? { path, message: formatError(item.diagnostic) };
      const label = appendFileReferenceLocation(path, source);
      files.set(label, { ...source, target: { ...target, mode: 'session', path } });
    }
  }
  return { files, reviews };
}

export function createModSaveCoordinator(feedback: WindowFeedback, closing: () => boolean) {
  const saveCommands = useSaveCommandStore(),
    project = useProjectStore(),
    workspace = useWorkspaceStore();
  const label = currentWindowLabel(),
    pendingBatches = new Map<string, Promise<WindowSaveReply>>();
  let batchTail: Promise<unknown> = Promise.resolve(),
    disposed = false;
  const captures = new Map<string, () => boolean>();
  function participants(target: ModSaveTarget, paths: string[] | null = null) {
    return saveGroups(saveCommands.participantsForSession(target.sessionId, target.modRoot), paths);
  }
  const failed = (entry: Pick<WindowSaveItem, 'label' | 'paths'>, error: unknown): WindowSaveItem => ({
    label: entry.label,
    paths: entry.paths,
    status: 'failed',
    diagnostic: errorDiagnosticOf(error),
  });
  async function confirmSave(purpose: WindowSavePreparation['purpose'], paths: string[]) {
    const [title, label] = (
      {
        build: ['保存并构建？', '保存并构建'],
        sync: ['保存构建配置后同步？', '保存并同步'],
        navigate: ['保存修改并打开编辑器？', '保存并打开'],
      } as const
    )[purpose];
    const choice = await feedback.choose({
      title,
      waitForFocusReturn: purpose === 'navigate',
      content: paths.join('\n'),
      choices: [{ label, value: 'save', type: 'primary' }],
      cancelText: '继续编辑',
    });
    return choice === 'save';
  }
  async function handleLocalSaveRequest(
    target: ModSaveTarget,
    action: Exclude<WindowSaveRequest['action'], BatchAction>,
  ): Promise<WindowSaveReply> {
    if (action.kind === 'confirm') return { kind: 'decision', accepted: await confirmSave(action.purpose, action.paths) };
    const generation = await ready;
    if (action.kind !== 'save') {
      if (action.kind === 'finish') captures.clear();
      if (action.kind === 'capture') {
        captures.clear();
        for (const { members } of participants(target, action.paths)) {
          for (const member of members)
            if ((await member.editing!.draftSession.inputs.commit()) === false)
              throw new AppError('已取消输入，请检查当前编辑的内容后重试', { action: 'save-mod' });
        }
      }
      const pending = participants(target, action.kind === 'list' || action.kind === 'pendingPaths' ? null : action.paths).filter(
        ({ members }) =>
          members.some(
            (participant) =>
              participant.editing!.dirty.value ||
              participant.editing!.draftSession.inputs.dirty.value ||
              participant.saving.value ||
              saveCommands.isSaveQueued(participant),
          ),
      );
      if (action.kind === 'pendingPaths')
        return { kind: 'paths', paths: [...new Set(pending.flatMap(({ members }) => savePaths(members)))] };
      return {
        kind: 'participants',
        participants: pending.map(({ id, participant, members }) => {
          const captureKey = action.kind === 'capture' ? crypto.randomUUID() : undefined;
          if (captureKey) {
            const current = members.map((member) => captureDocument(member));
            captures.set(captureKey, () => current.every((check) => check()));
          }
          return {
            handle: { id, receiver: label, generation, targetKey: saveTargetKey(participant) },
            label: members.length > 1 ? '关联文件 (' + members.length + ')' : participant.editing!.label,
            paths: savePaths(members),
            captureKey,
          };
        }),
      };
    }
    const entry = action.participant,
      handle = entry.handle;
    const item: WindowSaveItem = { label: entry.label, paths: entry.paths, status: 'cancelled', diagnostic: null };
    const registered = () => saveCommands.participantForSession(target.sessionId, target.modRoot, handle.id);
    const participant = registered();
    if (!participant) return { kind: 'results', items: [failed(entry, new AppError('要保存的文档已关闭', { action: 'save-mod' }))] };
    const members = participant.editing!.saveGroup?.()?.members ?? [participant];
    const accepts = () =>
      !disposed &&
      !closing() &&
      handle.receiver === label &&
      handle.generation === generation &&
      saveTargetKey(participant) === handle.targetKey &&
      registered() === participant;
    try {
      const key = entry.captureKey;
      item.status = await saveGroup(
        saveCommands,
        participant,
        members,
        entry.paths,
        accepts,
        key
          ? () => {
              const current = captures.get(key);
              captures.delete(key);
              return !!current?.();
            }
          : undefined,
      );
    } catch (error) {
      const failure = failed(entry, error);
      if (!entry.captureKey && accepts() && sameSavePaths(members, entry.paths)) failure.retry = handle;
      return { kind: 'results', items: [failure] };
    }
    return { kind: 'results', items: [item] };
  }
  async function saveCaptured(target: ModSaveTarget, captured: WindowSaveParticipant[], items: WindowSaveItem[]) {
    for (const participant of captured) {
      try {
        if (disposed || closing() || project.getManifest(target.modRoot)?.sessionId !== target.sessionId)
          throw new AppError('要保存的项目已关闭或重新打开', { action: 'save-mod' });
        const receiver = participant.handle.receiver;
        const request = { target, action: { kind: 'save', participant } } satisfies WindowSaveRequest;
        const reply =
          receiver === label ? await handleLocalSaveRequest(target, request.action) : await requestWindowSave(receiver, request);
        if (reply.kind === 'results') for (const item of reply.items) items.push(item);
      } catch (error) {
        items.push(failed(participant, error));
      }
    }
  }
  async function saveParticipants(message: WindowSaveMessage, action: BatchAction): Promise<WindowSaveReply> {
    const { target } = message.request;
    const items: WindowSaveItem[] = [];
    if (action.kind === 'retry') {
      await saveCaptured(target, action.participants, items);
      return { kind: 'results', items };
    }
    const preparation = action.kind === 'prepare' ? action.preparation : undefined;
    const confirm = preparation !== undefined;
    const captured: WindowSaveParticipant[] = [];
    const receivers = await queryEditTargetOwners([{ ...target, path: target.modRoot }]);
    async function finishPreparation(check: boolean) {
      if (!confirm) return;
      const current = new Set(receivers);
      try {
        for (const receiver of await queryEditTargetOwners([{ ...target, path: target.modRoot }])) current.add(receiver);
      } catch (error) {
        items.push(failed({ label: '保存确认', paths: [target.modRoot] }, error));
      }
      for (const receiver of current) {
        try {
          const request = { target, action: { kind: 'finish', paths: preparation!.paths } } satisfies WindowSaveRequest;
          const reply =
            receiver === label ? await handleLocalSaveRequest(target, request.action) : await requestWindowSave(receiver, request);
          if (check && reply.kind === 'participants')
            for (const entry of reply.participants)
              items.push(failed(entry, new AppError('保存期间又有新修改，请重新确认', { action: 'save-mod' })));
        } catch (error) {
          items.push(failed({ label: receiver, paths: [target.modRoot] }, error));
        }
      }
    }
    receivers.sort((a, b) => Number(a === 'main') - Number(b === 'main') || a.localeCompare(b));
    for (const receiver of receivers) {
      try {
        const request = {
          target,
          action: preparation ? { kind: 'capture', paths: preparation.paths } : { kind: 'list' },
        } satisfies WindowSaveRequest;
        const reply =
          receiver === label ? await handleLocalSaveRequest(target, request.action) : await requestWindowSave(receiver, request);
        if (reply.kind === 'participants') for (const participant of reply.participants) captured.push(participant);
      } catch (error) {
        items.push(failed({ label: receiver, paths: [target.modRoot] }, error));
      }
    }
    if (confirm && items.length) {
      await finishPreparation(false);
      return { kind: 'results', items };
    }
    if (preparation && captured.length) {
      const paths = [...new Set(captured.flatMap((item) => item.paths))];
      let accepted: boolean;
      try {
        if (message.owner === label) accepted = await confirmSave(preparation.purpose, paths);
        else {
          const reply = await requestWindowSave(message.owner, {
            target,
            action: { kind: 'confirm', preparation: message.requestId, purpose: preparation.purpose, paths },
          });
          if (reply.kind !== 'decision') throw new AppError('无法识别保存确认结果', { action: 'save-mod' });
          accepted = reply.accepted;
        }
      } catch (error) {
        items.push(failed({ label: '保存确认', paths }, error));
        await finishPreparation(false);
        return { kind: 'results', items };
      }
      if (!accepted) {
        await finishPreparation(false);
        return { kind: 'results', items: captured.map(({ label, paths }) => ({ label, paths, status: 'cancelled', diagnostic: null })) };
      }
    }
    await saveCaptured(target, captured, items);
    await finishPreparation(items.every((item) => item.status === 'saved' || item.status === 'noop'));
    return { kind: 'results', items };
  }
  function enqueueBatch(message: WindowSaveMessage, action: BatchAction): Promise<WindowSaveReply> {
    const key = JSON.stringify([message.request.target, action, action.kind === 'prepare' ? message.owner : null]);
    const pending = pendingBatches.get(key);
    if (pending) return pending;
    const result = batchTail.then(() => saveParticipants(message, action)).finally(() => pendingBatches.delete(key));
    pendingBatches.set(key, result);
    batchTail = result.catch(() => undefined);
    return result;
  }
  async function handleSaveMessage(message: WindowSaveMessage) {
    let result: WindowSaveReply | null = null,
      diagnostic = null;
    try {
      if (disposed || closing()) throw new AppError('窗口正在关闭', { action: 'save-mod' });
      const { target, action } = message.request;
      result =
        action.kind === 'batch' || action.kind === 'prepare' || action.kind === 'retry'
          ? await enqueueBatch(message, action)
          : await handleLocalSaveRequest(target, action);
    } catch (error) {
      diagnostic = errorDiagnosticOf(error);
    }
    await replyWindowSave(message, result, diagnostic);
  }
  const ready = registerWindowSaveReceiver((message) => {
    void handleSaveMessage(message).catch((error) => {
      if (!disposed) feedback.error(error, '无法通知原窗口查看 Mod 保存结果');
    });
  });
  const pendingRequests = new Map<string, Promise<void>>();
  async function requestBatchSave(target: ModSaveTarget) {
    try {
      await ready;
      const reply = await requestWindowSave('main', { target, action: { kind: 'batch' } });
      if (reply.kind !== 'results') return;
      const items = [...reply.items];
      while (!disposed && !closing()) {
        const saved = items.filter((item) => item.status === 'saved').length;
        const cancelled = items.filter((item) => item.status === 'cancelled').length;
        const failed = items.filter((item) => item.status === 'failed');
        const unfinished = failed.filter((item) => item.diagnostic?.committedStage).length;
        if (!cancelled && !failed.length) {
          const context = { paths: [target.modRoot, ...items.flatMap((item) => item.paths)] };
          if (saved) feedback.success('已保存 ' + saved + ' 项。', context);
          else feedback.info('当前 Mod 没有需要保存的修改。', context);
          return;
        }
        const retry = items.flatMap(({ retry: handle, label, paths, diagnostic }, index) =>
          handle && diagnostic?.code !== 'recovery.pending' ? [{ index, participant: { handle, label, paths } }] : [],
        );
        const { files, reviews } = failedTargets(target, items);
        const roots = Array.from(reviews.values(), ({ path }) => ({ label: path, value: path }));
        const selectedRoot = ref(roots[0]?.value ?? '');
        const fileOptions = [...files.keys()].map((label) => ({ label, value: label }));
        const selected = ref(fileOptions[0]?.value ?? '');
        const choices: ChooseOptions['choices'] = [];
        if (reviews.size) choices.push({ label: '检查文件', value: 'review', type: 'warning' });
        if (files.size) choices.push({ label: '打开文件', value: 'open' });
        if (retry.length) {
          const label = retry.some(({ index }) => items[index]!.diagnostic?.committedStage) ? '重新保存' : '重试失败项';
          choices.push({ label: label + ' (' + retry.length + ')', value: 'retry', type: 'primary' });
        }
        const choice = await feedback.choose({
          title: 'Mod 保存结果',
          waitForFocusReturn: reviews.size > 0,
          type: 'warning',
          content: () =>
            dialogBody(
              `已保存 ${saved} 项，取消 ${cancelled} 项，失败 ${failed.length - unfinished} 项${unfinished ? `，后续处理未完成 ${unfinished} 项` : ''}。`,
              ...items
                .filter((item) => item.status === 'failed' || item.status === 'cancelled')
                .map((item) => {
                  const reference = extractFileReferenceFromError(item.diagnostic);
                  const paths =
                    reference && !item.paths.some((path) => normalizeFsPath(path) === normalizeFsPath(reference.path))
                      ? [...item.paths, reference.path]
                      : item.paths;
                  return dialogGroup(
                    (item.status === 'cancelled' ? '已取消：' : item.diagnostic?.committedStage ? '后续处理未完成：' : '失败：') +
                      item.label,
                    dialogFiles(paths),
                    item.diagnostic ? appendFileReferenceLocation(formatError(item.diagnostic), reference) : '保存已取消。',
                  );
                }),
              reviews.size > 1 ? dialogSelect('要检查的 Mod', selectedRoot, roots) : null,
              files.size > 1 ? dialogSelect('定位文件', selected, fileOptions) : null,
            ),
          choices,
          cancelText: '关闭',
        });
        if (!choice || disposed || closing()) return;
        if (choice === 'review') {
          const review = reviews.get(normalizeFsPath(selectedRoot.value))!;
          await feedback.fileActions(review, 'error', 'recovery.pending')[0]!.run();
          return;
        }
        if (choice === 'open') {
          await feedback.fileActions(files.get(selected.value)!, 'error', '')[0]!.run();
          return;
        }
        const result = await requestWindowSave('main', {
          target,
          action: { kind: 'retry', participants: retry.map(({ participant }) => participant) },
        });
        // The main queue returns one outcome per captured handle, in request order.
        if (result.kind === 'results') retry.forEach(({ index }, offset) => (items[index] = result.items[offset]!));
      }
    } catch (error) {
      if (!disposed) feedback.error(error, '保存当前 Mod 失败', { paths: [target.modRoot] });
    }
  }
  function saveCurrentMod(): Promise<void> {
    const identity = managedWindowContext.value?.identity;
    const manifest = label === 'main' ? workspace.activeManifest : null;
    const target = manifest
      ? { sessionId: manifest.sessionId, modRoot: manifest.modRoot }
      : identity && 'sessionId' in identity
        ? { sessionId: identity.sessionId, modRoot: identity.modRoot }
        : null;
    if (closing()) return Promise.resolve();
    if (!target) {
      feedback.info('请先选择或打开 Mod');
      return Promise.resolve();
    }
    const key = JSON.stringify(target),
      pending = pendingRequests.get(key);
    if (pending) return pending;
    const result = requestBatchSave(target).finally(() => pendingRequests.delete(key));
    pendingRequests.set(key, result);
    return result;
  }
  function dispose() {
    disposed = true;
    captures.clear();
    void ready.then(unregisterWindowSaveReceiver).catch((error) => feedback.error(error, '关闭窗口时未能停止接收 Mod 保存请求'));
  }
  return { saveCurrentMod, dispose, ready };
}
