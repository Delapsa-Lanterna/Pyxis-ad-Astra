import { computed, shallowRef, watch, type Ref } from 'vue';
import { inspectCodeDocument } from '@/services/code-editor.service';
import { querySourceOptionCatalog } from '@/services/source-catalog.service';
import { queryHullSlotLayout } from '@/services/hull-reference.service';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import { schemaForSource } from '@/domain/schema/config-schema-registry';
import { closestRootForPath, relativePathFromRoot } from '@/shared/lib/paths';
import { formatError } from '@/shared/lib/errors';
import { writeTextContent, sourceOffset, type TextContent } from '@/shared/runtime/text-content';
import type { CodeEditorSources, CodeFileRoot } from '@/shared/types';
import type { ScanHost } from './use-code-scan';
import { sourceIssue, type GameCheckSource } from './use-game-problems';
import type { CodeProblem } from './use-code-problems';
import { codeCsvFields, type CsvFields } from './code-csv-fields';
import { codeJsonFields, type JsonFields } from './code-json-fields';
import { codeSchemaIssues, codeSlotIssues, readCodeSlots, type SlotLayout } from './code-field-sources';

interface CodeInput {
  file: string;
  content: TextContent;
  format: 'csv' | 'json';
  root: CodeFileRoot;
  relative: string;
  sources: CodeEditorSources;
  readOnly: boolean;
}
export interface FieldDocument extends CodeInput {
  text: string;
  fields?: JsonFields | CsvFields;
}

export function useCodeLanguage(
  host: Pick<ScanHost, 'documents'> & {
    active: Readonly<Ref<TextFile | null>>;
    project: Pick<ScanHost['project'], 'sources'> & { catalog: Pick<ScanHost['project']['catalog'], 'generation'> };
  },
) {
  const refreshId = shallowRef(0);
  const input = computed<CodeInput | undefined>(() => {
    const active = host.active.value;
    if (!active) return;
    const { document } = active;
    const format = document.syntax.value;
    if ((format !== 'json' && format !== 'csv') || document.lightweight.value) return;
    const sources = host.project.sources.value;
    if (!sources) return;
    const file = active.path.value;
    const base = closestRootForPath(
      sources.fileRoots.map((root) => root.modRoot),
      file,
    );
    const root = sources.fileRoots.find((source) => source.modRoot === base);
    if (!root) return;
    return {
      format,
      file,
      content: document.content.value,
      root,
      relative: relativePathFromRoot(root.modRoot, file),
      sources,
      readOnly: active.readOnly,
    };
  });
  const snapshot = shallowRef<FieldDocument>();
  const checks = shallowRef<GameCheckSource>();
  const issues = shallowRef<CodeProblem[]>([]);
  const pending = shallowRef(false);
  const owner = useQueryReadOwner();
  const slotPending = shallowRef(false);
  const layout = shallowRef<SlotLayout>();
  const unsavedHulls = computed(() =>
    host.documents.some(
      (file) => file !== host.active.value && !file.readOnly && /\.(?:ship|skin)$/i.test(file.path.value) && file.dirty.value,
    ),
  );
  let version = 0;
  let load: (() => Promise<FieldDocument | undefined>) | undefined;
  let loadingSlots: Promise<boolean> | undefined;
  function read() {
    return load?.();
  }
  async function slots(doc: FieldDocument, recovered?: JsonFields) {
    if (recovered) {
      if (unsavedHulls.value && recovered.schema?.kind !== 'ship') return;
      let result: SlotLayout | undefined;
      await owner.consume('completion', doc, (signal) => readCodeSlots(recovered, doc.root.sessionId!, signal, queryHullSlotLayout), {
        ready: (value) => {
          result = value;
        },
      });
      return result;
    }
    await loadingSlots;
    return snapshot.value === doc ? layout.value : undefined;
  }
  async function options(doc: FieldDocument, source: string) {
    const choices: { value: string; label: string; description?: string | null }[] = [];
    await owner.consume('completion', doc, (signal) => querySourceOptionCatalog(doc.root.sessionId!, source, signal), {
      ready(groups) {
        for (const group of groups) for (const option of group.options) if (option.templateValue === undefined) choices.push(option);
      },
    });
    return choices;
  }
  watch(
    [input, refreshId, () => input.value && host.project.catalog.generation.value, () => input.value && unsavedHulls.value],
    ([next], previous, onCleanup) => {
      load = undefined;
      loadingSlots = undefined;
      owner.revoke();
      pending.value = !!next;
      slotPending.value = false;
      layout.value = undefined;
      snapshot.value = undefined;
      checks.value = undefined;
      issues.value = [];
      if (!next) return;
      const target = next;
      let alive = true;
      const source = { file: next.file, content: next.content, version: ++version };
      const current = () => alive && input.value === next;
      const point = { start: 0, end: 0 };
      function inspectLayout(fields: JsonFields) {
        const { games, slots: entries } = fields.references();
        checks.value = { ...source, references: games };
        const schema = codeSchemaIssues(fields).map((issue) => sourceIssue(source, issue.range, issue.severity, issue.message));
        const accept = (value?: SlotLayout, notice?: string) => {
          if (!current()) return;
          layout.value = value;
          issues.value = [
            ...schema,
            ...codeSlotIssues(entries, value).map((issue) => sourceIssue(source, issue.range, issue.severity, issue.message)),
          ];
          if (notice) issues.value.push(sourceIssue(source, entries[0]?.range ?? point, 'info', notice));
        };
        const kind = fields.schema?.kind;
        if (kind !== 'ship' && kind !== 'skin' && kind !== 'variant') return accept();
        if (kind !== 'ship' && unsavedHulls.value) return accept(undefined, '另一个船体或涂装有未保存的修改，保存后再核对槽位');
        slotPending.value = true;
        const session = target.root.sessionId!;
        owner.schedule('layout', () => {
          loadingSlots = owner.consume('layout', fields, (signal) => readCodeSlots(fields, session, signal, queryHullSlotLayout), {
            ready: accept,
            error: (error) => accept(undefined, '槽位检查失败 · ' + formatError(error)),
            settled() {
              if (current()) slotPending.value = false;
            },
          });
        });
      }
      async function inspect() {
        try {
          const text = writeTextContent(target.content);
          // Unregistered JSON can also hold a scalar or an array. The game's configuration parser requires an object.
          if (/\.json$/i.test(target.file) && !schemaForSource(target.relative) && !/^\s*(?:\{|#)/.test(text)) return;
          const parsed = await inspectCodeDocument(target.format, text);
          if (!current()) return;
          const doc: FieldDocument = { ...target, text };
          if (parsed.kind === 'problem') {
            const start = parsed.offset;
            const length = (text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1;
            const { diagnostic } = parsed;
            // The grammar uses one code for different missing delimiters. Keep the exact parser hint at this offset.
            const message =
              diagnostic.code === 'parse.json_syntax' ? formatError(diagnostic) + ' · ' + diagnostic.message : formatError(diagnostic);
            issues.value = [sourceIssue(source, { start, end: Math.min(text.length, start + length) }, 'error', message)];
          } else if (parsed.kind === 'csv') {
            doc.fields = codeCsvFields(parsed, text, doc.relative, doc.sources.tables);
          } else {
            doc.fields = codeJsonFields(parsed.file, text, doc.relative);
            if (!doc.readOnly) inspectLayout(doc.fields);
          }
          snapshot.value = doc;
          return doc;
        } catch (error) {
          if (current()) issues.value = [sourceIssue(source, point, 'info', '结构分析失败 · ' + formatError(error))];
          return undefined;
        } finally {
          if (current()) pending.value = false;
        }
      }
      let request: Promise<FieldDocument | undefined> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      load = () => {
        clearTimeout(timer);
        return (request ??= inspect());
      };
      if (previous[0]?.file === next.file && previous[0].content !== next.content) timer = setTimeout(read, 160);
      else void read();
      onCleanup(() => {
        alive = false;
        clearTimeout(timer);
      });
    },
    { immediate: true, flush: 'sync' },
  );
  const cursor = computed(() => {
    const doc = snapshot.value;
    if (doc?.fields) return doc.fields.locate(sourceOffset(doc.content, host.active.value!.document.state.value.selection.main.head));
    return undefined;
  });
  return {
    input,
    snapshot,
    read,
    layout,
    slots,
    options,
    cursor,
    checks,
    issues,
    pending: computed(() => pending.value || slotPending.value),
    async refresh() {
      refreshId.value++;
      await read();
      await loadingSlots;
    },
  };
}
