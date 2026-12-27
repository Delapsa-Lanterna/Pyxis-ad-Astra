import { computed, onScopeDispose, shallowReactive, shallowRef, watch } from 'vue';
import { createTextFile, type TextFile } from '@/app/composables/text-file-editing/use-text-file';
import { textFilesAccepted } from './use-text-file-batch';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useFieldInputActions } from '@/app/composables/use-field-input-actions';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { committedFileText, committedTextVersions, deletedTextFile } from '@/domain/project-sync/committed-text';
import { listenSavedContent, refreshProjectSourcePaths, sessionContentUpdate } from '@/orchestrators/project-sync.orchestrator';
import { loadTextFile } from '@/services/text-file-editing.service';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import { isAbsoluteFsPath, joinRootRelativePath, normalizeFsPath, pathBelongsToRoot, renamedPath } from '@/shared/lib/paths';
import { readTextContent } from '@/shared/runtime/text-document';
import { fileTabLabels } from '@/domain/text-file-editing/file-tabs';
import type { TextFileOpen, TextFileOpenResult, FileTextTarget, CommittedWriteEvent } from '@/shared/types';

export function useTextFiles(owner: Pick<FileTextTarget, 'sessionId' | 'modRoot'>) {
  const feedback = useAppFeedback();
  const commands = useSaveCommandStore();
  const documents = shallowReactive<TextFile[]>([]);
  const active = shallowRef<TextFile | null>(null);
  const location = shallowRef<TextFileOpen | null>(null);
  const labels = computed(() =>
    fileTabLabels(
      documents.map((entry) => entry.path.value),
      owner.modRoot,
    ),
  );
  let disposed = false;
  const preview = shallowRef<TextFile | null>(null);
  const pinned = shallowReactive(new Set<TextFile>());
  const recent = shallowRef<TextFile[]>([]);
  const closed = shallowReactive<(TextFileOpen & { readOnly: boolean })[]>([]);
  watch(
    active,
    (file) => {
      if (file) recent.value = [file, ...recent.value.filter((item) => item !== file)];
    },
    { flush: 'sync' },
  );
  watch(
    () => {
      const file = preview.value;
      return file && (file.dirty.value || file.group.value || file.session.hasPendingExternalValue.value || file.problem.value);
    },
    (keep) => {
      if (keep) preview.value = null;
    },
    { flush: 'sync' },
  );
  function keep(file: TextFile) {
    if (preview.value === file) preview.value = null;
  }
  function pin(file: TextFile) {
    keep(file);
    if (pinned.has(file)) pinned.delete(file);
    else pinned.add(file);
  }
  function release(files: TextFile[], remember: boolean) {
    const removed = new Set(files);
    const current = active.value;
    const index = current ? documents.indexOf(current) : 0;
    recent.value = recent.value.filter((file) => !removed.has(file));
    const remaining = documents.filter((file) => !removed.has(file));
    if (current && removed.has(current)) active.value = recent.value[0] ?? remaining[Math.min(index, remaining.length - 1)] ?? null;
    documents.splice(0, documents.length, ...remaining);
    for (const file of files) {
      if (remember) {
        const state = file.document.state.value,
          offset = state.selection.main.head,
          line = state.doc.lineAt(offset);
        closed.push({
          path: file.session.currentTarget.value!.path,
          readOnly: file.readOnly,
          line: line.number,
          column: offset - line.from + 1,
        });
        if (closed.length > 50) closed.shift();
      }
      keep(file);
      pinned.delete(file);
      file.group.value?.release();
      file.dispose();
    }
  }
  async function select(file: TextFile, temporary: boolean, created: boolean) {
    if (!temporary) keep(file);
    else if (created) {
      const previous = preview.value;
      if (previous) {
        await previous.document.waitForInput();
        if (disposed) return;
        if (preview.value === previous && !previous.session.savingStatus.value) {
          active.value = file;
          release([previous], false);
        }
      }
      preview.value = file;
    }
    active.value = file;
    for (let i = closed.length - 1; i >= 0; i--) if (normalizeFsPath(closed[i]!.path) === file.pathKey.value) closed.splice(i, 1);
  }
  let queue: Promise<void> = Promise.resolve();
  const opening = new Set<TextFile>();
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = queue.then(operation);
    // The caller owns failure feedback; the queue continues with the next request.
    queue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
  function find(path: string) {
    const key = normalizeFsPath(path);
    return documents.find((file) => file.pathKey.value === key);
  }
  function activate(path: string, temporary = false) {
    const file = find(path)!;
    if (!temporary) keep(file);
    active.value = file;
    location.value = { path };
  }
  async function obtain(path: string, source?: string) {
    if (disposed) return null;
    const existing = find(path);
    if (existing) return { document: existing, created: false };
    const document = createTextFile(owner, path, source, source === undefined ? activate : undefined);
    opening.add(document);
    try {
      await document.load();
      if (disposed) {
        document.dispose();
        return null;
      }
      // A tab may have followed a rename during the read, or the resolved path may identify an already open file.
      const current = find(document.path.value);
      if (current) {
        document.dispose();
        return { document: current, created: false };
      }
      documents.push(document);
      return { document, created: true };
    } catch (error) {
      document.dispose();
      throw error;
    } finally {
      opening.delete(document);
    }
  }
  async function openFiles(files: TextFileOpen[], temporary: boolean) {
    const results: TextFileOpenResult[] = [];
    let selected: { document: TextFile; file: TextFileOpen; created: boolean } | null = null;
    for (const file of files) {
      try {
        const opened = await obtain(file.path);
        if (!opened) break;
        const { document, created } = opened;
        if (file.line !== undefined) document.document.locate(file.line, file.column);
        if (!temporary) keep(document);
        selected = { document, file, created };
        results.push({ path: document.path.value, diagnostic: null });
      } catch (error) {
        results.push({ path: file.path, diagnostic: errorDiagnosticOf(error) });
      }
    }
    if (selected && !disposed) {
      await select(selected.document, temporary, selected.created);
      if (disposed) return results;
      location.value = { ...selected.file };
    }
    return results;
  }
  async function save(document = active.value) {
    if (!document) return true;
    const result = await document.save();
    return result.status !== 'cancelled';
  }
  async function saveAll() {
    const results = await Promise.all([...documents].map((document) => save(document)));
    return results.every(Boolean);
  }
  const modified = (file: TextFile) => file.document.composing || file.dirty.value || !!file.group.value?.dirty();
  function closeFiles(requested: readonly TextFile[], remember = true) {
    return serialize(async () => {
      const open = new Set(documents);
      const files = [...new Set(requested)].filter((file) => open.has(file));
      if (!files.length) return false;
      // A discarded document releases its own input finalizer. Only a save waits for composition.
      for (const file of files) if (!(await commands.waitForParticipant(file.participant))) return false;
      if (!(await textFilesAccepted(files, owner.modRoot)) || disposed) return false;
      const dirty = files.filter(modified);
      if (dirty.length) {
        // Capture clean tabs too. A new edit while the summary is open must stop the whole close.
        const valid = files.map((file) => {
          const path = file.path.value,
            draft = file.session.draftValue.value,
            group = file.group.value?.saveGroup();
          const unchanged = file.group.value?.capture();
          return () =>
            path === file.path.value &&
            draft === file.session.draftValue.value &&
            group === file.group.value?.saveGroup() &&
            (!unchanged || unchanged());
        });
        const groups = new Map<object, TextFile>();
        for (const file of dirty) groups.set(file.group.value?.saveGroup() ?? file, file);
        const changes = [...groups.values()];
        const paths = changes.flatMap((file) => file.group.value?.paths() ?? [file.path.value]);
        const choice = await feedback.choose({
          title: files.length === 1 ? '关闭文件？' : '关闭 ' + files.length + ' 个文件？',
          content: paths.join('\n') + '\n保存或放弃操作将共同处理以上文件的全部未保存修改。',
          choices: [
            { label: '保存并关闭', value: 'save', type: 'primary' },
            { label: '放弃修改并关闭', value: 'discard', type: 'warning' },
          ],
          cancelText: '继续编辑',
        });
        if (!choice || disposed || !valid.every((check) => check())) return false;
        if (choice === 'save') {
          const saved = await Promise.all(changes.map((file) => save(file)));
          if (!saved.every(Boolean) || !(await textFilesAccepted(files, owner.modRoot)) || disposed || files.some(modified)) return false;
        } else for (const file of changes) file.group.value?.discard();
      }
      release(files, remember);
      return true;
    });
  }
  async function close(document: TextFile) {
    await closeFiles([document]);
  }
  function move(document: TextFile, target: TextFile, after: boolean) {
    if (document === target || !documents.includes(document) || !documents.includes(target)) return;
    keep(document);
    const next = documents.filter((file) => file !== document);
    next.splice(next.indexOf(target) + Number(after), 0, document);
    documents.splice(0, documents.length, ...next);
  }
  async function changed(event: CommittedWriteEvent) {
    const update = sessionContentUpdate(event, owner.sessionId);
    if (!update || disposed) return;
    const moves: [string, string][] = [...(update.invalidation.renames ?? [])];
    for (const { before, after } of event.result.identityChanges) {
      if (before.write.path !== after.write.path && pathBelongsToRoot(after.write.path, owner.modRoot))
        moves.push([before.write.path, after.write.path]);
    }
    for (const document of [...documents]) {
      if (document.readOnly) continue;
      try {
        const target = document.session.currentTarget.value!;
        const path = renamedPath(target.path, moves);
        if (path) {
          if (document.session.dirty.value) {
            const choice = await feedback.choose({
              title: '跟随文件改名？',
              content: `${target.path}\n${path}\n跟随后保留当前文本。`,
              choices: [{ label: '保留文本并跟随', value: 'follow', type: 'primary' }],
              cancelText: '稍后处理',
            });
            if (choice !== 'follow') continue;
          }
          const loaded = await loadTextFile(owner.sessionId, owner.modRoot, path);
          if (!disposed && documents.includes(document))
            document.session.adoptIdentity(
              target,
              {
                target: { ...target, path: loaded.path },
                value: readTextContent(loaded.text),
                baseVersions: loaded.baseVersions,
                meta: { entity: loaded.entity, receipt: null },
              },
              (draft) => (document.session.dirty.value ? draft : readTextContent(loaded.text)),
              'identity',
            );
          document.problem.value = null;
          continue;
        }
        if (event.reason !== 'refresh' && !document.session.acceptsSaveDelivery(target, event.result.requestId)) continue;
        const text = event.reason === 'refresh' ? undefined : committedFileText(event.result, target.path);
        if (text === null) {
          document.session.cancelRead();
          document.problem.value = deletedTextFile(target.path);
          continue;
        }
        const baseline = document.session.baselineSnapshot.value!;
        const versions = text === undefined ? undefined : committedTextVersions(event.result, target.path, baseline.baseVersions);
        if (text !== undefined && versions) {
          document.session.applyExternalForTarget(
            {
              target,
              value: readTextContent(text),
              baseVersions: versions,
              requestId: event.result.requestId,
              meta: { entity: baseline.meta.entity, receipt: null },
            },
            true,
          );
        } else if (
          update.invalidation.session ||
          update.invalidation.paths.some((path) =>
            pathBelongsToRoot(target.path, isAbsoluteFsPath(path) ? path : joinRootRelativePath(owner.modRoot, path)),
          )
        ) {
          await document.session.refreshTarget(target, true);
        } else continue;
        document.problem.value = null;
      } catch (error) {
        if (!disposed && documents.includes(document)) document.problem.value = errorDiagnosticOf(error);
      }
    }
  }
  let stop: (() => void) | undefined;
  const ready = listenSavedContent(
    (event) => [() => changed(event)],
    (session) => {
      if (session === owner.sessionId) for (const doc of documents) doc.session.cancelRead();
    },
  ).then(async (unlisten) => {
    if (disposed) {
      unlisten();
      return;
    }
    stop = unlisten;
  });
  const activeSave = () => save().then(() => {});
  commands.registerActiveSaveHandler(activeSave);
  onScopeDispose(() => {
    disposed = true;
    stop?.();
    commands.unregisterActiveSaveHandler(activeSave);
    active.value = preview.value = null;
    pinned.clear();
    closed.length = 0;
    recent.value = [];
    for (const document of [...documents.splice(0), ...opening]) document.dispose();
    opening.clear();
  });
  return {
    root: owner.modRoot,
    isDisposed: () => disposed,
    documents,
    active,
    recent,
    closed,
    pinned,
    preview,
    keep,
    pin,
    modified,
    closeFiles,
    activate,
    location,
    ready,
    settle: () => queue,
    openFiles: (files: TextFileOpen[], temporary = false) => serialize(() => openFiles(files, temporary)),
    preload: (path: string, source?: string) => serialize(() => obtain(path, source)),
    openSnapshot: (path: string, source: string, temporary = false) =>
      serialize(async () => {
        const opened = await obtain(path, source);
        if (!opened) return null;
        await select(opened.document, temporary, opened.created);
        return disposed ? null : opened.document;
      }),
    async closeSnapshot(path: string) {
      const file = documents.find((file) => file.readOnly && file.path.value === path);
      if (file) await closeFiles([file], false);
    },
    save,
    async refresh(current: () => boolean, document = active.value!) {
      await document.document.waitForInput();
      if (!current()) return;
      const target = document.session.currentTarget.value!;
      await refreshProjectSourcePaths(target.sessionId, target.modRoot, [target.path]);
      if (current()) await document.session.refreshTarget(target, true);
    },
    saveAll,
    close,
    move,
    dirty: computed(() => documents.some((document) => document.dirty.value)),
    label: (document: TextFile) => labels.value.get(document.path.value)!,
    loadExternal(document: TextFile) {
      useFieldInputActions(document.session.inputs, feedback).confirmDiscard(
        () => document.session.loadPendingExternal(),
        document.session.dirty.value,
        () => document.session.currentTargetKey.value,
        [document.path.value],
      );
    },
  };
}
