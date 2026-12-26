import { onScopeDispose, watch } from 'vue';
import type { SaveGroup } from '@/stores/save-command.store';
import type { TextFile } from './use-text-file';
import type { TextFiles } from './text-files';
import type { TextFileEdits, FileVersion } from '@/shared/types';
import { beginSavedWrite, settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { saveTextBatch } from '@/services/text-file-editing.service';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import {
  textSourceTransaction,
  readTextContent,
  sameTextContent,
  textHistoryPosition,
  writeTextContent,
} from '@/shared/runtime/text-document';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
import { AppError } from '@/shared/lib/errors';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';
import { useSettingsStore } from '@/stores/settings.store';

// Native writes can finish together while their ordered deliveries are still queued in this window.
export async function textFilesAccepted(files: TextFile[], root: string) {
  if (files.some((file) => file.session.savingStatus.value)) await settleSavedContent(root);
  return files.every((file) => !file.session.savingStatus.value);
}

export function useTextFileBatch(host: TextFiles, owner: { sessionId: string; modRoot: string }) {
  const settings = useSettingsStore();
  const closedUndo = new WeakSet<object>(),
    closedRedo = new WeakSet<object>();
  type Snapshot = Map<TextFile, { position: object; path: string }>;
  const undoStack: { before: Snapshot; after: Snapshot }[] = [],
    redoStack: typeof undoStack = [];
  let revision = 0;
  const groups = new Map<TextFile, SaveGroup & { files: Set<TextFile> }>();
  let pending: Promise<DocumentSaveResult> | undefined;
  let saving = new Set<TextFile>();
  const error = (message: string) => new AppError(message, { action: 'text-file-batch' });
  const capture = (files: Iterable<TextFile>): Snapshot =>
    new Map([...files].map((file) => [file, { position: textHistoryPosition(file.document.state.value), path: file.path.value }]));
  function related(file: TextFile) {
    return new Set([file, ...(groups.get(file)?.files ?? [])]);
  }
  function associate(files: Iterable<TextFile>) {
    const merged = new Set(files);
    // Overlapping edits form one save group. Visit each existing group only once.
    const previous = new Set([...merged].map((file) => groups.get(file)));
    for (const group of previous) if (group) for (const member of group.files) merged.add(member);
    const next = { revision: ++revision, files: merged, members: [...merged].map((file) => file.participant) };
    for (const file of merged) groups.set(file, next);
  }
  function separate(files: Iterable<TextFile>) {
    for (const file of files) groups.delete(file);
  }
  function history(file: TextFile, backwards: boolean) {
    const available = (member: TextFile) => (backwards ? member.document.canUndo.value : member.document.canRedo.value);
    if (!available(file)) return false;
    if ((backwards ? closedUndo : closedRedo).has(textHistoryPosition(file.document.state.value)))
      throw error('整批操作的关联文件已关闭，请重新打开文件后生成修改');
    const stack = backwards ? undoStack : redoStack;
    const index = stack.findLastIndex((entry) => entry.before.has(file)),
      entry = stack[index];
    if (!entry) return false;
    const expected = backwards ? entry.after : entry.before;
    if (expected.get(file)!.position !== textHistoryPosition(file.document.state.value)) return false;
    if (
      pending ||
      [...expected].some(
        ([member, saved]) =>
          !host.documents.includes(member) || !available(member) || saved.position !== textHistoryPosition(member.document.state.value),
      )
    )
      throw error('关联文件已继续编辑，请先撤销后续修改再撤销整批操作');
    stack.splice(index, 1);
    const destination = backwards ? entry.before : entry.after;
    for (const [member, saved] of destination) {
      if (backwards) member.document.undo();
      else member.document.redo();
      member.pendingPath.value = saved.path === member.session.currentTarget.value?.path ? null : saved.path;
    }
    associate(destination.keys());
    (backwards ? redoStack : undoStack).push(entry);
    return true;
  }
  function removeHistory(files: Set<TextFile>) {
    for (const stack of [undoStack, redoStack])
      for (let index = stack.length - 1; index >= 0; index--)
        if ([...stack[index]!.before.keys()].some((file) => files.has(file))) stack.splice(index, 1);
  }
  function discard(file: TextFile) {
    const files = related(file);
    for (const member of files) {
      member.session.resetDraft();
      member.pendingPath.value = null;
      member.group.value = null;
    }
    separate(files);
    removeHistory(files);
  }
  function save(file: TextFile): Promise<DocumentSaveResult> {
    if (pending) return saving.has(file) ? pending : pending.then(() => save(file));
    saving = related(file);
    pending = submit(saving).finally(() => {
      pending = undefined;
      saving = new Set();
    });
    return pending;
  }
  async function submit(files: Set<TextFile>): Promise<DocumentSaveResult> {
    for (const file of files) if ((await file.session.inputs.commit()) === false) return { status: 'cancelled' };
    const captured = [...files].map((document) => ({
      document,
      path: document.path.value,
      source: document.session.currentTarget.value!.path,
      content: document.document.content.value,
      baseline: document.session.baselineSnapshot.value!,
    }));
    if (!captured.some(({ document }) => document.dirty.value)) {
      separate(files);
      return { status: 'noop' };
    }
    const submitted = new Map([...files].map((file) => [file, groups.get(file)]));
    return withFileTargets(
      captured.flatMap(({ source, path }) => [source, path].map((path) => ({ ...owner, path }))),
      async () => {
        try {
          for (const { document } of captured) {
            document.document.separateHistory();
            document.session.saving.value = true;
          }
          const operation = beginSavedWrite(
            (request) =>
              saveTextBatch(
                {
                  ...owner,
                  baseVersions: captured.flatMap(({ baseline }) => baseline.baseVersions),
                  files: captured.map(({ source, path, content }) => ({
                    path: source,
                    target: path === source ? null : path,
                    text: writeTextContent(content),
                  })),
                },
                request,
              ),
            (result) => [
              () => {
                for (const { document, source, path, content, baseline } of captured) {
                  const value = result.changes.find((change) => normalizeFsPath(change.beforePath) === normalizeFsPath(source))?.afterText;
                  document.session.adoptIdentity(
                    baseline.target,
                    {
                      target: { ...owner, path },
                      value: value === undefined || value === null ? content : readTextContent(value),
                      baseVersions: result.baseVersions.filter((version) => normalizeFsPath(version.path) === normalizeFsPath(path)),
                      requestId: result.requestId,
                      meta: { ...baseline.meta, receipt: result },
                    },
                    (draft) => draft,
                    'save',
                  );
                  if (document.pendingPath.value === path) document.pendingPath.value = null;
                }
              },
            ],
          );
          const receipt = await operation.result;
          await settleSavedContent(owner.modRoot);
          for (const [file, group] of submitted) if (groups.get(file) === group) groups.delete(file);
          // Later input remains associated until all files of the captured operation are saved.
          if (captured.some(({ document }) => document.dirty.value)) associate(files);
          return { status: 'saved', receipt };
        } finally {
          for (const { document } of captured) document.session.saving.value = false;
        }
      },
    );
  }
  async function apply(plan: TextFileEdits, validate: () => Promise<unknown>) {
    const selected: {
      document: TextFile;
      change: TextFileEdits['files'][number];
      targetKey: string | null;
      path: string;
      baseVersions: readonly FileVersion[];
    }[] = [];
    for (const change of plan.files) {
      if (!pathBelongsToRoot(change.file, owner.modRoot) || (change.target && !pathBelongsToRoot(change.target, owner.modRoot)))
        throw error('修改包含只读引用来源');
      let document = host.documents.find((file) => normalizeFsPath(file.path.value) === normalizeFsPath(change.file));
      if (!document) {
        const results = await host.openFiles([{ path: change.file }]);
        if (results[0]?.diagnostic) throw new AppError(results[0].diagnostic.message, { cause: results[0].diagnostic });
        document = host.documents.find((file) => normalizeFsPath(file.path.value) === normalizeFsPath(change.file))!;
      }
      await document.document.waitForInput();
      if (
        document.readOnly ||
        document.session.hasPendingExternalValue.value ||
        !sameTextContent(document.document.content.value, readTextContent(change.source))
      )
        throw error('草稿已变化，请重新生成修改');
      selected.push({
        document,
        change,
        targetKey: document.session.currentTargetKey.value,
        path: document.path.value,
        baseVersions: document.session.baselineSnapshot.value!.baseVersions,
      });
    }
    if (pending) await pending;
    await validate();
    for (const { document, change, targetKey, path, baseVersions } of selected)
      if (
        !host.documents.includes(document) ||
        document.session.currentTargetKey.value !== targetKey ||
        document.path.value !== path ||
        !stableDeepEqual(document.session.baselineSnapshot.value?.baseVersions, baseVersions) ||
        document.session.hasPendingExternalValue.value ||
        !sameTextContent(document.document.content.value, readTextContent(change.source))
      )
        throw error('草稿已变化，请重新生成修改');
    if (selected.some(({ change }) => change.target)) {
      const occupied = new Map<string, TextFile>();
      for (const file of host.documents) {
        occupied.set(normalizeFsPath(file.path.value), file);
        const source = file.session.currentTarget.value?.path;
        if (source) occupied.set(normalizeFsPath(source), file);
      }
      for (const { document, change } of selected)
        if (change.target) {
          const key = normalizeFsPath(change.target);
          if (occupied.has(key) && occupied.get(key) !== document) throw error('目标路径已被其他文件占用 ' + change.target);
          occupied.set(key, document);
        }
    }
    const files = new Set(selected.map(({ document }) => document)),
      before = capture(files);
    const prepared = selected.map(({ document, change }) => textSourceTransaction(document.document.state.value, change.edits));
    for (const [index, { document, change }] of selected.entries()) {
      document.document.dispatch(prepared[index]!);
      if (change.target) document.pendingPath.value = change.target;
    }
    associate(files);
    undoStack.push({ before, after: capture(files) });
    undoStack.splice(0, Math.max(0, undoStack.length - settings.editHistoryLimit));
    redoStack.length = 0;
    for (const file of files)
      file.group.value = {
        saveGroup: () => groups.get(file),
        dirty: () => [...related(file)].some((member) => member.dirty.value),
        paths: () =>
          [...related(file)].map((member) =>
            member.pendingPath.value ? member.session.currentTarget.value!.path + ' → ' + member.pendingPath.value : member.path.value,
          ),
        release() {
          for (const [stack, positions, boundary] of [
            [undoStack, 'after', closedUndo],
            [redoStack, 'before', closedRedo],
          ] as const)
            for (const entry of stack)
              if (entry.before.has(file)) for (const [member, saved] of entry[positions]) if (member !== file) boundary.add(saved.position);
          removeHistory(new Set([file]));
          separate(related(file));
          file.group.value = null;
        },
        capture() {
          const snapshot = capture(related(file));
          return () =>
            [...snapshot].every(
              ([member, saved]) =>
                host.documents.includes(member) &&
                saved.path === member.path.value &&
                saved.position === textHistoryPosition(member.document.state.value),
            );
        },
        save: () => save(file),
        wait: () =>
          pending
            ? pending.then(
                () => true,
                () => false,
              )
            : Promise.resolve(true),
        undo: () => history(file, true),
        redo: () => history(file, false),
        discard: () => discard(file),
      };
  }
  watch(
    () => settings.editHistoryLimit,
    (limit) => {
      for (const stack of [undoStack, redoStack]) stack.splice(0, Math.max(0, stack.length - limit));
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => {
    groups.clear();
    undoStack.length = 0;
    redoStack.length = 0;
  });
  return { apply };
}
