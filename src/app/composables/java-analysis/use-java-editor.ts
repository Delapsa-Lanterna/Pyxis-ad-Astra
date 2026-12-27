import type { EditorView } from '@codemirror/view';
import { nextTick, shallowReactive, computed, onScopeDispose, shallowRef, watch, type Ref } from 'vue';
import { ChangeSet } from '@codemirror/state';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { javaMethodLinks } from './java-method-links';
import { createJavaQueue } from './java-editor-queue';
import { javaEditorExtensions, javaNavigation } from './java-editor-extensions';
import { startJavaEditor, closeJavaEditor, syncJavaEditor, inspectJavaEditor, configureJavaEditor } from '@/services/java-analysis.service';
import { browseJavaEditor, assistJavaEditor, refreshJavaSources } from '@/services/java-analysis.service';
import {
  displayOffset,
  sourceOffset,
  sourceSlice,
  writeTextContent,
  sameTextContent,
  type TextContent,
} from '@/shared/runtime/text-document';
import { AppError, errorCodeOf, errorDiagnosticOf, formatError } from '@/shared/lib/errors';
import { normalizeFsPath, pathBelongsToRoot, pathBasename } from '@/shared/lib/paths';
import type { JavaBrowseRequest, JavaInspection, JavaLocation, JavaQueryPurpose, JavaAssistPurpose, JavaNavigation } from '@/shared/types';
import type { JavaEditorFile, JavaEditorFiles } from './java-editor-files';
import { debugLog, recordQueuedLog } from '@/shared/runtime/app-log-queue';

// The Java adapter strips the Windows long path prefix. Archive identifiers require an exact match.
function sameSource(path: string, source: string) {
  return path === source || (!path.startsWith('jar:') && normalizeFsPath(path) === normalizeFsPath(source));
}

const closedSessions = new Set(['java_analysis.not_started', 'java_analysis.session_closed', 'java_analysis.session_unknown']);

interface StackPosition {
  sourceName: string;
  line: number;
}

export function useJavaEditor(
  host: JavaEditorFiles,
  modRoot: string,
  roots?: Readonly<Ref<string[]>>,
  view?: () => EditorView | undefined,
  readReference?: (path: string) => Promise<string>,
  scripts?: {
    accepts: (path: string) => boolean;
    lookup: (name: string, live: (path: string) => string | undefined) => Promise<{ file: string; source: string } | null>;
  },
) {
  const status = shallowRef('打开 Java 文件后启动分析'),
    failure = shallowRef<{ cause: unknown; message: string }>(),
    problem = computed(() => failure.value?.message ?? ''),
    results = shallowReactive(new Map<JavaEditorFile, JavaInspection>()),
    verified = shallowReactive(new Set<JavaEditorFile>()),
    referencesStale = shallowRef(false);
  const referenceType = shallowRef<string>();
  const relation = shallowRef<JavaNavigation>('references');
  const locations = shallowRef<JavaLocation[]>([]),
    detail = shallowRef('');
  const archives = shallowReactive(new WeakMap<JavaEditorFile, { label: string; origin: string; decompiled: boolean }>());
  const tracked = new Map<JavaEditorFile, { source: TextContent; changes: ChangeSet; path: string; full: boolean; stop: () => void }>();
  const queue = createJavaQueue(),
    { serialize } = queue;
  const available = shallowRef(false);
  let changed = false,
    disposed = false,
    generation = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  let hover: { document: JavaEditorFile; offset: number; result: Promise<JavaInspection | null> } | undefined;
  function invalidate(local: boolean) {
    hover = undefined;
    verified.clear();
    sourceEpoch.value++;
    if (projectReport.value) projectStale.value = true;
    changed ||= local;
    if (locations.value.length || detail.value) referencesStale.value = true;
    if (available.value && !problem.value) status.value = '等待更新';
  }
  function accept(document: JavaEditorFile, result: JavaInspection) {
    const path = document.path.value;
    // Use the tab path for local diagnostics so they survive tab switches. Keep original paths for other files and reports.
    if (path !== result.file && sameSource(path, result.file)) {
      const diagnostics = result.diagnostics.map((issue) => (issue.file === result.file ? { ...issue, file: path } : issue));
      result = { ...result, file: path, diagnostics };
    }
    results.set(document, result);
    verified.add(document);
  }
  function fail(error: unknown) {
    if (!disposed) {
      const diagnostic = errorDiagnosticOf(error);
      status.value = 'Java 分析失败';
      if (available.value && closedSessions.has(diagnostic.code)) {
        available.value = false;
        clearTimeout(timer);
        generation++;
        invalidate(true);
      }
      failure.value = { cause: error, message: formatError(error) };
      recordQueuedLog({
        level: ['java_analysis.dependencies_missing', 'java_analysis.dependencies_mismatch'].includes(diagnostic.code)
          ? 'warning'
          : 'error',
        code: 'java_analysis.window_failed',
        message: diagnostic.message,
        path: diagnostic.location?.path ?? null,
        line: diagnostic.location?.line ?? null,
        fields: { modRoot, errorCode: diagnostic.code },
      });
    }
  }
  // Foreground queries report their own errors. Losing the session also
  // invalidates every caller's projections before another queued read runs.
  function sessionRequest<T>(request: () => Promise<T>, priority = 0) {
    return serialize(async () => {
      try {
        return await request();
      } catch (error) {
        if (closedSessions.has(errorCodeOf(error))) fail(error);
        throw error;
      }
    }, priority);
  }
  const javaPath = (path: string) =>
    path.endsWith('.java') && (path.startsWith('jar:') || !roots || roots.value.some((root) => pathBelongsToRoot(path, root)));
  const registered = (document: JavaEditorFile) => javaPath(document.path.value);
  const script = (document: JavaEditorFile) => !!scripts && !registered(document) && scripts.accepts(document.path.value);
  const java = (document: JavaEditorFile) => registered(document) || script(document);
  function inspectFile(document: JavaEditorFile, offset: number, purpose: JavaQueryPurpose) {
    return script(document)
      ? inspectJavaEditor(document.path.value, offset, purpose, writeTextContent(document.document.content.value))
      : inspectJavaEditor(document.path.value, offset, purpose);
  }
  function schedule() {
    const requested = ++generation;
    hover = undefined;
    clearTimeout(timer);
    if (available.value && !disposed)
      timer = setTimeout(() => {
        void serialize(async () => {
          if (requested === generation) await refresh();
        }).catch(fail);
      }, 300);
  }
  const projectReport = shallowRef<JavaInspection>(),
    projectStale = shallowRef(false),
    scanning = shallowRef(false);
  const scanAnchor = computed(() => host.documents.find((document) => java(document) && !document.readOnly) ?? host.documents.find(java));
  const sourceEpoch = shallowRef(0);
  async function scanProject() {
    if (scanning.value || disposed || !scanAnchor.value) return;
    scanning.value = true;
    try {
      if (!available.value) await start();
      await sessionRequest(async () => {
        if (!available.value || disposed) return;
        await flush();
        const anchor = scanAnchor.value;
        if (!anchor || disposed) return;
        const epoch = sourceEpoch.value,
          file = anchor.path.value;
        const report = await inspectFile(anchor, 0, 'diagnostics');
        if (
          disposed ||
          epoch !== sourceEpoch.value ||
          anchor.path.value !== file ||
          !host.documents.includes(anchor) ||
          [...tracked.values()].some((entry) => entry.full || !entry.changes.empty)
        ) {
          if (!disposed) projectStale.value = true;
          return;
        }
        projectReport.value = report;
        projectStale.value = false;
      });
    } finally {
      scanning.value = false;
    }
  }
  // Loose sources follow text/snapshot lifetime. The engine receives only the inspected text.
  const scriptListeners = new Map<JavaEditorFile, () => void>();
  const stopDocuments = watch(
    () => host.documents.filter(java),
    (documents) => {
      const open = new Set(documents);
      for (const file of results.keys()) {
        if (!open.has(file) || results.get(file)!.file !== file.path.value) {
          results.delete(file);
          verified.delete(file);
        }
      }
      for (const [document, stop] of scriptListeners) {
        if (open.has(document) && script(document)) continue;
        stop();
        scriptListeners.delete(document);
      }
      for (const document of documents) {
        if (script(document)) {
          if (!scriptListeners.has(document))
            scriptListeners.set(
              document,
              watch(
                document.document.content,
                () => {
                  verified.delete(document);
                  if (locations.value.length || detail.value) referencesStale.value = true;
                  schedule();
                },
                { flush: 'sync' },
              ),
            );
          continue;
        }
        if (document.readOnly) continue;
        const previous = tracked.get(document);
        if (previous) {
          if (previous.path !== document.path.value) invalidate(true);
          continue;
        }
        const entry = {
          source: document.document.content.value,
          changes: ChangeSet.empty(document.document.state.value.doc.length),
          path: document.path.value,
          full: true,
          stop: () => {},
        };
        entry.stop = watch(
          document.document.content,
          (_content, before) => {
            const transaction = document.document.transaction;
            if (!entry.full && transaction?.startState.doc.eq(before.text) && !transaction.changes.empty)
              entry.changes = entry.changes.compose(transaction.changes);
            else entry.full = true;
            invalidate(true);
            schedule();
          },
          { flush: 'sync' },
        );
        tracked.set(document, entry);
      }
      for (const [document, entry] of tracked)
        if (!open.has(document) || script(document)) {
          const baseline = document.session.pendingSnapshot.value ?? document.session.baselineSnapshot.value;
          entry.stop();
          tracked.delete(document);
          if (
            available.value &&
            baseline &&
            !host.isDisposed() &&
            (!sameTextContent(entry.source, baseline.value) || entry.path !== baseline.target.path)
          )
            void serialize(async () => {
              invalidate(true);
              await syncJavaEditor([
                {
                  file: baseline.target.path,
                  previousFile: entry.path === baseline.target.path ? undefined : entry.path,
                  version: 0,
                  source: writeTextContent(baseline.value),
                  edits: [],
                },
              ]);
            }).catch(fail);
        }
      schedule();
    },
    { flush: 'sync', immediate: true },
  );
  async function flush() {
    const batch = [];
    for (const [document, entry] of tracked) {
      await document.document.waitForInput();
      if (disposed || tracked.get(document) !== entry) continue;
      if (!entry.full && entry.changes.empty && entry.path === document.path.value) continue;
      const source = document.document.content.value,
        changes = entry.changes,
        full = entry.full || entry.path !== document.path.value;
      const edits: { from: number; to: number; text: string }[] = [];
      if (!full)
        changes.iterChanges((from, to, nextFrom, nextTo) =>
          edits.push({
            from: sourceOffset(entry.source, from),
            to: sourceOffset(entry.source, to),
            text: sourceSlice(source, nextFrom, nextTo),
          }),
        );
      batch.push({
        document,
        entry,
        source,
        request: {
          file: document.path.value,
          previousFile: entry.path !== document.path.value ? entry.path : undefined,
          version: 0,
          source: full ? writeTextContent(source) : null,
          edits,
        },
      });
      // New input starts a new change chain while this immutable submission is in flight.
      entry.source = source;
      entry.changes = ChangeSet.empty(source.text.length);
      entry.full = false;
      entry.path = document.path.value;
    }
    if (!batch.length) return;
    try {
      await syncJavaEditor(batch.map(({ request }) => request));
    } catch (error) {
      for (const { entry } of batch) entry.full = true;
      throw error;
    }
  }
  async function refresh() {
    if (!available.value || disposed) return;
    clearTimeout(timer);
    const requested = ++generation;
    const current = () => !disposed && requested === generation;
    status.value = '分析中';
    await flush();
    if (!current()) return;
    let revision: number | undefined;
    const documents = new Set(host.documents.filter(java)),
      order = documents.values();
    // The active tab can change while a background request is in flight. Pull it forward exactly once.
    while (documents.size) {
      await queue.yieldQueries();
      if (!current()) return;
      const active = host.active.value;
      const document = active && documents.has(active) ? active : order.next().value!;
      documents.delete(document);
      const entry = tracked.get(document);
      if (entry && (entry.full || !entry.changes.empty || entry.path !== document.path.value)) continue;
      if (
        !changed &&
        (!script(document) || verified.has(document)) &&
        revision !== undefined &&
        results.get(document)?.revision === revision
      ) {
        verified.add(document);
        continue;
      }
      const path = document.path.value,
        source = document.document.content.value;
      let result: JavaInspection;
      try {
        result = await inspectFile(document, 0, 'document');
      } catch (error) {
        if (!document.readOnly || errorCodeOf(error) !== 'engine.source_unavailable') throw error;
        if (current() && host.documents.includes(document)) await host.closeSnapshot(path);
        return;
      }
      revision = result.revision;
      if (!current() || source !== document.document.content.value || document.path.value !== path) {
        debugLog('java_analysis.projection_discarded', () => ({ path, revision: String(result.revision) }));
        return;
      }
      accept(document, result);
    }
    changed = false;
    status.value = 'Java 分析就绪';
    failure.value = undefined;
  }
  const preparing = shallowRef<Promise<void>>();
  function start() {
    if (preparing.value) return preparing.value;
    preparing.value = serialize(async () => {
      if (disposed) return;
      available.value = false;
      invalidate(true);
      status.value = '准备 Java 分析';
      await startJavaEditor();
      if (disposed) return;
      available.value = true;
      for (const entry of tracked.values()) {
        entry.full = true;
      }
      await refresh();
    })
      .catch(fail)
      .finally(() => {
        preparing.value = undefined;
      });
    return preparing.value;
  }
  function ensureStarted(retry = false) {
    if (preparing.value) return preparing.value;
    const needed = failure.value ? retry : !available.value;
    return needed ? start() : undefined;
  }
  const browseEpoch = computed(() => (available.value && !preparing.value && !failure.value ? sourceEpoch.value : null));
  async function browse(request: JavaBrowseRequest, current: () => boolean = () => true, retry = false) {
    if (disposed || !current()) return null;
    if (preparing.value || !available.value || failure.value) await ensureStarted(retry);
    if (disposed || !current()) return null;
    if (failure.value) throw failure.value.cause;
    return sessionRequest(async () => {
      if (!available.value || disposed || !current()) return null;
      await flush();
      if (disposed || !current()) return null;
      const epoch = sourceEpoch.value;
      const result = await browseJavaEditor(request);
      return current() &&
        !disposed &&
        epoch === sourceEpoch.value &&
        [...tracked.values()].every((entry) => !entry.full && entry.changes.empty)
        ? result
        : null;
    }, 2);
  }
  async function openType(name: string, current: () => boolean = () => true, stack?: StackPosition) {
    const match = await browse({ purpose: 'type', name }, current, true);
    if (!current()) return;
    if (!match) throw new AppError('工程已变化，请重新定位类型');
    if (match.declaration) return visit({ file: match.declaration.file, range: match.declaration.range, stack });
    const found = await scripts?.lookup(name, (path) => {
      const file = host.documents.find((item) => normalizeFsPath(path) === normalizeFsPath(item.path.value));
      return file ? writeTextContent(file.document.content.value) : undefined;
    });
    if (!current()) return;
    if (!found || javaPath(found.file)) throw new AppError('当前源码与类路径中找不到声明：' + name);
    const { file, source } = found;
    const result = await sessionRequest(() => inspectJavaEditor(file, 0, 'document', source), 2);
    if (!current()) return;
    const target = result.outline.find(
      (row) => row.kind.endsWith('Declaration') && row.kind !== 'MethodDeclaration' && row.detail === name,
    );
    if (!target) throw new AppError('脚本中找不到类型 ' + name + '，' + file);
    if (disposed || !scripts!.accepts(file)) throw new AppError('脚本来源已变化，请重新定位');
    await visit({ file, range: target.range, source, stack });
  }
  function inspect(purpose: JavaQueryPurpose, position?: number) {
    const document = host.active.value;
    if (!document || !java(document)) return Promise.resolve(null);
    const file = document.path.value;
    const captured = document.document.content.value;
    const selected = position ?? document.document.state.value.selection.main.from;
    if (purpose === 'hover' && hover?.document === document && hover.offset === selected) return hover.result;
    const result = serialize(
      async () => {
        if (
          !available.value ||
          disposed ||
          host.active.value !== document ||
          captured !== document.document.content.value ||
          document.path.value !== file
        )
          return null;
        await flush();
        if (document.path.value !== file) return null;
        const source = document.document.content.value;
        if (captured !== source || !host.documents.includes(document)) return null;
        const offset = sourceOffset(source, selected);
        const result = await inspectFile(document, offset, purpose);
        return !disposed &&
          host.active.value === document &&
          document.path.value === file &&
          source === document.document.content.value &&
          [...tracked.values()].every((pending) => !pending.full && pending.changes.empty)
          ? result
          : null;
      },
      purpose === 'hover' || purpose === 'occurrences' ? 1 : 2,
    ).catch((error) => {
      if (
        closedSessions.has(errorCodeOf(error)) ||
        (host.active.value === document && captured === document.document.content.value && file === document.path.value)
      )
        fail(error);
      return null;
    });
    if (purpose === 'hover') {
      hover = { document, offset: selected, result };
      void result.then((value) => {
        if (!value && hover?.result === result) hover = undefined;
      });
    }
    return result;
  }
  async function openLocation(location: { file: string; range?: JavaLocation['range']; source?: string }, temporary = false) {
    if (disposed) return;
    let document = host.documents.find((file) => normalizeFsPath(file.path.value) === normalizeFsPath(location.file));
    if (!document) {
      if (pathBelongsToRoot(location.file, modRoot)) {
        const opened = await host.openFiles([{ path: location.file }]);
        if (opened[0]?.diagnostic) throw new AppError(opened[0].diagnostic.message, { cause: opened[0].diagnostic });
        document = host.documents.find((file) => normalizeFsPath(file.path.value) === normalizeFsPath(location.file));
      } else if (readReference && !javaPath(location.file)) {
        const source = await readReference(location.file);
        if (disposed) return;
        document = (await host.openSnapshot(location.file, source, temporary)) ?? undefined;
      } else {
        if (!available.value) await start();
        if (!available.value || disposed) return;
        const result = await sessionRequest(() => inspectJavaEditor(location.file, 0, 'source'), 2);
        if (disposed) return;
        document = (await host.openSnapshot(location.file, result.source!, temporary)) ?? undefined;
        if (!document) return;
        if (result.archiveKind && result.origin)
          archives.set(document, {
            decompiled: result.archiveKind === 'decompiled',
            label: result.archiveKind === 'decompiled' ? '反编译，只读' : '附带源码，只读',
            origin: result.origin,
          });
        const projection = await sessionRequest(() => inspectJavaEditor(location.file, 0, 'document'), 2);
        if (!disposed && host.documents.includes(document)) accept(document, projection);
      }
    }
    if (document && host.documents.includes(document)) {
      if (location.source !== undefined && writeTextContent(document.document.content.value) !== location.source)
        throw new AppError('脚本内容已变化，请重新定位，' + location.file);
      host.activate(document.path.value, temporary);
      if (!location.range) return document;
      const offset = displayOffset(document.document.content.value, location.range.start),
        line = document.document.state.value.doc.lineAt(offset);
      document.document.locate(line.number, offset - line.from + 1);
      return document;
    }
    return undefined;
  }
  function capture(position?: number) {
    const document = host.active.value;
    if (!document) return null;
    const offset = sourceOffset(document.document.content.value, position ?? document.document.state.value.selection.main.head);
    return {
      location: { file: document.path.value, version: 1, range: { start: offset, end: offset } },
      scroll: view?.()?.scrollSnapshot(),
    };
  }
  type Place = NonNullable<ReturnType<typeof capture>>;
  const back = shallowRef<Place[]>([]),
    forward = shallowRef<Place[]>([]);
  let navigation = Promise.resolve();
  function queueNavigation(action: () => Promise<void>) {
    const pending = navigation.then(action);
    navigation = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
  function visit(
    location: { file: string; range?: JavaLocation['range']; line?: number; column?: number; source?: string; stack?: StackPosition },
    position?: number,
  ) {
    const from = capture(position);
    return queueNavigation(async () => {
      const target = await openLocation(location);
      if (target) {
        const stack = location.stack;
        if (stack) {
          // Stack lines refer to compiled sources. Keep the declaration for decompiled text, mismatched names or missing lines.
          if (archives.get(target)?.decompiled) feedback.info('已定位类型声明。反编译文本的行号与原始源码可能不同。');
          else if (pathBasename(location.file) !== stack.sourceName || stack.line > target.document.state.value.doc.lines)
            feedback.info('已定位类型声明。请核对构建时的源码版本，堆栈位置为 ' + stack.sourceName + ' 第 ' + stack.line + ' 行。');
          else target.document.locate(stack.line);
        } else if (location.line) target.document.locate(location.line, location.column);
        if (from) back.value = [...back.value.slice(-99), from];
        forward.value = [];
      }
    });
  }
  function locate(location: JavaLocation, position?: number) {
    return visit({ file: location.file, range: location.range }, position);
  }
  function travel(direction: 'back' | 'forward') {
    return queueNavigation(async () => {
      const [previous, next] = direction === 'back' ? [back, forward] : [forward, back];
      const target = previous.value.at(-1);
      const from = capture();
      if (!target || !from || !(await openLocation(target.location))) return;
      previous.value = previous.value.slice(0, -1);
      next.value = [...next.value, from];
      await nextTick();
      if (target.scroll && host.active.value && sameSource(host.active.value.path.value, target.location.file))
        view?.()?.dispatch({ effects: target.scroll });
    });
  }
  function navigate(purpose: JavaNavigation, position?: number) {
    return inspect(purpose, position).then(async (result) => {
      if (!result) return;
      if (purpose === 'declaration' && result.locations[0]) {
        await locate(result.locations[0], position);
        return;
      }
      referenceType.value = purpose === 'references' ? (result.binaryName ?? undefined) : undefined;
      relation.value = purpose;
      referencesStale.value = false;
      locations.value = result.locations;
      detail.value = signature(result);
    });
  }
  function signature(result: JavaInspection) {
    const binding = result.binding;
    if (!binding) return '';
    const name = (binding.owner ? binding.owner + '.' : '') + binding.name;
    const type = binding.type && binding.type !== name && !binding.type.endsWith('.' + name) ? binding.type + ' ' : '';
    const params = binding.parameters ? '(' + binding.parameters.join(', ') + ')' : '';
    const hierarchy = [binding.superclass, ...(binding.interfaces ?? [])].filter((item) => item && item !== 'java.lang.Object');
    return [
      type + name + params + (binding.constant != null ? ' = ' + String(binding.constant) : ''),
      hierarchy.join(' · '),
      result.origin,
      result.documentation,
    ]
      .filter(Boolean)
      .join('\n');
  }
  const displayed = computed(() => (host.active.value ? results.get(host.active.value) : undefined));
  const current = computed(() => (host.active.value && verified.has(host.active.value) ? displayed.value : undefined));
  const staleFiles = computed(() => new Set([...results].filter(([file]) => !verified.has(file)).map(([, result]) => result.file)));
  function assist(
    purpose: JavaAssistPurpose,
    position?: number,
    name: string | null = null,
    choices: Record<string, string> = {},
    revision = 0,
    current: () => boolean = () => true,
  ) {
    const document = host.active.value;
    if (!document || !registered(document)) return Promise.resolve(null);
    const file = document.path.value,
      captured = document.document.content.value,
      selected = position ?? document.document.state.value.selection.main.from;
    return sessionRequest(
      async () => {
        if (
          !available.value ||
          !current() ||
          disposed ||
          host.active.value !== document ||
          captured !== document.document.content.value ||
          file !== document.path.value
        )
          return null;
        if (purpose !== 'validate') await flush();
        if (
          !current() ||
          captured !== document.document.content.value ||
          file !== document.path.value ||
          !host.documents.includes(document)
        )
          return null;
        const submitted = document.document.content.value;
        const result = await assistJavaEditor(
          file,
          sourceOffset(document.document.content.value, selected),
          purpose,
          name,
          choices,
          revision,
        );
        return current() &&
          !disposed &&
          file === document.path.value &&
          submitted === document.document.content.value &&
          host.active.value === document &&
          (purpose === 'validate' || [...tracked.values()].every((entry) => !entry.full && entry.changes.empty))
          ? result
          : null;
      },
      purpose === 'complete' || purpose === 'signature' ? 3 : 2,
    );
  }
  const diagnostics = computed(() => [...results.values()].flatMap((result) => result.diagnostics));
  const feedback = useAppFeedback();
  const commands = javaEditorExtensions({
    active: () => host.active.value,
    inspect,
    navigate,
    signature,
    fail(error) {
      if (!disposed) feedback.error(error, 'Java 导航失败');
    },
  });
  const extensions = computed(() => {
    const file = host.active.value;
    const snapshot = displayed.value;
    if (
      !file ||
      !snapshot ||
      file.document.lightweight.value ||
      !snapshot.outline.some((entry) => entry.kind === 'MethodDeclaration' && entry.references != null)
    )
      return commands;
    const content = current.value ? file.document.content.value : undefined;
    const links = javaMethodLinks(snapshot.outline, content, (offset) => {
      if (host.active.value === file && current.value === snapshot && file.document.content.value === content && !disposed)
        void navigate('references', offset).catch((error) => feedback.error(error, 'Java 导航失败'));
    });
    return [commands, links];
  });
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    for (const stop of scriptListeners.values()) stop();
    scriptListeners.clear();
    stopDocuments();
    for (const entry of tracked.values()) entry.stop();
    tracked.clear();
    results.clear();
    verified.clear();
    hover = undefined;
    if (available.value || preparing.value) void serialize(closeJavaEditor).catch(fail);
  });
  return {
    status,
    problem,
    current,
    displayed,
    staleFiles,
    referencesStale,
    referenceType,
    relation,
    navigationActions: javaNavigation,
    diagnostics,
    projectReport,
    projectStale,
    sourceEpoch,
    scanning,
    scanAnchor,
    scanProject,
    archives,
    locations,
    detail,
    extensions,
    start,
    ensureStarted,
    browseEpoch,
    browse,
    openType,
    navigate,
    inspect,
    back,
    forward,
    travel,
    locate,
    visit,
    openSource: (file: string, temporary = false) =>
      queueNavigation(async () => {
        await openLocation({ file }, temporary);
      }),
    assist,
    supports: java,
    script,
    registered,
    canEdit: computed(() => !!host.active.value && !host.active.value.readOnly && registered(host.active.value)),
    // A path change drops the old outline. Explicit queries flush the new identity themselves.
    canQuery: computed(() => available.value && !problem.value && !!host.active.value && java(host.active.value)),
    isStarting: () => !!preparing.value,
    isStarted: () => available.value || !!preparing.value,
    isReady: () => available.value && !disposed,
    refresh: () => {
      hover = undefined;
      return sessionRequest(refresh);
    },
    refreshSources: (paths: string[], mode: 'files' | 'configure' | 'references') =>
      sessionRequest(async () => {
        if (!available.value || disposed) return;
        invalidate(false);
        if (mode === 'configure') await configureJavaEditor();
        if (paths.length) {
          const retained = new Set<string>();
          for (const [file, entry] of tracked) {
            retained.add(file.path.value);
            retained.add(entry.path);
            const baseline = file.session.baselineSnapshot.value;
            if (baseline) retained.add(baseline.target.path);
          }
          await refreshJavaSources(paths, [...retained]);
        }
        for (const file of host.documents.filter((file) => file.readOnly)) {
          if (disposed) return;
          if (!registered(file)) continue;
          if (mode === 'files' && !paths.some((path) => pathBelongsToRoot(file.path.value, path))) continue;
          try {
            const value = await inspectJavaEditor(file.path.value, 0, 'source');
            if (
              !disposed &&
              host.documents.includes(file) &&
              value.source !== null &&
              value.source !== writeTextContent(file.document.content.value)
            )
              file.acceptSnapshot(value.source);
          } catch (error) {
            if (errorCodeOf(error) !== 'engine.source_unavailable') throw error;
            if (!disposed && host.documents.includes(file)) await host.closeSnapshot(file.path.value);
          }
        }
        await refresh();
      }),
    settle: async () => {
      await navigation;
      await queue.settle();
    },
  };
}
