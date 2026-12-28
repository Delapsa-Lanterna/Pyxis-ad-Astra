import { onScopeDispose } from 'vue';
import type { SaveGroup } from '@/stores/save-command.store';
import type { TextFile } from './use-text-file';
import type { TextFiles } from './text-files';
import type { TextFileEdits, FileVersion } from '@/shared/types';
import { beginSavedWrite, settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { saveTextBatch } from '@/services/text-file-editing.service';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import { textSourceTransaction, readTextContent, sameTextContent, writeTextContent } from '@/shared/runtime/text-document';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
import { AppError } from '@/shared/lib/errors';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';

// Native writes can finish together while their ordered deliveries are still queued in this window.
export async function textFilesAccepted(files: TextFile[], root: string) {
  if (files.some((file) => file.session.savingStatus.value)) await settleSavedContent(root);
  return files.every((file) => !file.session.savingStatus.value);
}

export function useTextFileBatch(host: TextFiles, owner: { sessionId: string; modRoot: string }) {
  // The native history owns each operation. Remaining tabs must never keep a closed file alive.
  const batches = new WeakMap<object, { file: WeakRef<TextFile>; before: string; after: string | null }[]>();
  let revision = 0;
  const groups = new Map<TextFile, SaveGroup & { files: Set<TextFile> }>();
  let pending: Promise<DocumentSaveResult> | undefined;
  let saving = new Set<TextFile>();
  const error = (message: string) => new AppError(message, { action: 'text-file-batch' });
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
  function checkTargets(selected: { document: TextFile; target: string | null }[]) {
    if (selected.some(({ target }) => target)) {
      const occupied = new Map<string, TextFile>();
      for (const file of host.documents) {
        occupied.set(file.pathKey.value, file);
        const source = file.session.currentTarget.value?.path;
        if (source) occupied.set(normalizeFsPath(source), file);
      }
      for (const { document, target } of selected)
        if (target) {
          const key = normalizeFsPath(target);
          if (occupied.has(key) && occupied.get(key) !== document) throw error('目标路径已被其他文件占用 ' + target);
          occupied.set(key, document);
        }
    }
  }
  function history(file: TextFile, backwards: boolean) {
    const step = file.document.prepareHistory(backwards);
    if (!step) return false;
    const { link } = step;
    if (!link) {
      file.document.dispatch(step.transaction);
      return true;
    }
    const members = batches.get(link);
    if (!members) throw error('关联文件已关闭，无法一起撤销或重做');
    const open = new Set(host.documents);
    const prepared = members.map(({ file: ref, before, after }) => {
      const document = ref.deref();
      if (!document || !open.has(document)) throw error('关联文件已关闭，无法一起撤销或重做');
      const next = document === file ? step : document.document.prepareHistory(backwards);
      if (pending) throw error('正在保存文件，请等保存完成后再试');
      if (next?.link !== link)
        throw error(
          (backwards ? '无法一起撤销，请先检查这个文件的后续修改：' : '无法一起重做，此文件的编辑记录已经变化：') + document.path.value,
        );
      return { document, transaction: next.transaction, target: backwards && after ? before : after };
    });
    checkTargets(prepared);
    for (const { document, transaction, target } of prepared) {
      document.document.dispatch(transaction);
      if (target) document.pendingPath.value = target === document.session.currentTarget.value?.path ? null : target;
    }
    associate(prepared.map(({ document }) => document));
    return true;
  }
  function discard(file: TextFile) {
    const files = related(file);
    for (const member of files) {
      member.session.resetDraft();
      member.pendingPath.value = null;
      member.group.value = null;
    }
    separate(files);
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
      if (!pathBelongsToRoot(change.file, owner.modRoot)) throw error('只能修改当前 Mod 内的文件：' + change.file);
      if (change.target && !pathBelongsToRoot(change.target, owner.modRoot)) throw error('文件只能移到当前 Mod 内：' + change.target);
      const key = normalizeFsPath(change.file);
      let document = host.documents.find((file) => file.pathKey.value === key);
      if (!document) {
        const results = await host.openFiles([{ path: change.file }]);
        if (results[0]?.diagnostic) throw new AppError(results[0].diagnostic.message, { cause: results[0].diagnostic });
        document = host.documents.find((file) => file.pathKey.value === key)!;
      }
      await document.document.waitForInput();
      if (document.readOnly) throw error('只读文件无法修改：' + change.file);
      if (
        document.session.hasPendingExternalValue.value ||
        !sameTextContent(document.document.content.value, readTextContent(change.source))
      )
        throw error('文件 ' + change.file + ' 已变化，请重新生成预览');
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
        throw error('文件 ' + change.file + ' 已变化，请重新生成预览');
    checkTargets(selected.map(({ document, change }) => ({ document, target: change.target })));
    const files = new Set(selected.map(({ document }) => document));
    const link = {};
    const prepared = selected.map(({ document, change }) => textSourceTransaction(document.document.state.value, change.edits, link));
    batches.set(
      link,
      selected.map(({ document, path, change }) => ({ file: new WeakRef(document), before: path, after: change.target })),
    );
    for (const [index, { document, change }] of selected.entries()) {
      document.document.dispatch(prepared[index]!);
      if (change.target) document.pendingPath.value = change.target;
    }
    associate(files);
    for (const file of files)
      file.group.value = {
        saveGroup: () => groups.get(file),
        dirty: () => [...related(file)].some((member) => member.dirty.value),
        paths: () =>
          [...related(file)].map((member) =>
            member.pendingPath.value ? member.session.currentTarget.value!.path + ' → ' + member.pendingPath.value : member.path.value,
          ),
        release() {
          separate(related(file));
          file.group.value = null;
        },
        capture() {
          const snapshot = [...related(file)].map((member) => ({
            member,
            path: member.path.value,
            draft: member.session.draftValue.value,
          }));
          return () =>
            snapshot.every(
              ({ member, path, draft }) =>
                host.documents.includes(member) && path === member.path.value && draft === member.session.draftValue.value,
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
  onScopeDispose(() => groups.clear());
  return { apply };
}
