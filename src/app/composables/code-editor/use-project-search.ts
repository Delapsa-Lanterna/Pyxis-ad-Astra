import { computed, reactive, shallowReactive, shallowRef, ref, watch, onScopeDispose } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import type { useCodeEditorWindow } from './use-code-editor-window';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import type { TextFileEdits } from '@/shared/types';
import { codeFileFilter } from './code-file-filter';
import { scanCodeFiles, scanInputs, scanProgress, workerQuery, defaultExclusions } from './use-code-scan';
import type { CodeScope, CodeFile } from './use-code-catalog';
import { searchExpression, type CodeHit, type SearchRequest, type SearchReply } from './code-search';

export interface HitGroup {
  file: CodeFile;
  source?: string;
  draft: boolean;
  hits: CodeHit[];
}
export function searchRows(groups: HitGroup[], collapsed: ReadonlySet<string>) {
  type Location = { group: HitGroup; hit: CodeHit; index: number; heading?: never };
  const rows: ({ group: HitGroup; hit: undefined; heading: boolean } | Location)[] = [];
  const targets: Location[] = [];
  for (const group of groups) {
    rows.push({ group, hit: undefined, heading: true }, { group, hit: undefined, heading: false });
    if (collapsed.has(group.file.key)) continue;
    for (const hit of group.hits) {
      const item = { group, hit, index: rows.length };
      rows.push(item);
      targets.push(item);
    }
  }
  return { rows, targets };
}

function changedHit(group: HitGroup, hit: CodeHit) {
  return (
    group.source !== undefined &&
    !group.file.source.readOnly &&
    hit.insert !== null &&
    group.source.slice(hit.from, hit.to).replace(/\r\n?/g, '\n') !== hit.insert.replace(/\r\n?/g, '\n')
  );
}
function selectedChanges(changes: ReadonlyMap<HitGroup, Set<CodeHit>>, omitted: ReadonlySet<CodeHit>): TextFileEdits {
  const files: TextFileEdits['files'] = [];
  for (const [group, hits] of changes) {
    if (!hits.size) continue;
    const newline = group.source?.match(/\r\n|[\r\n]/)?.[0] ?? '\n';
    const edits = [...hits]
      .filter((hit) => !omitted.has(hit))
      .map((hit) => ({ from: hit.from, to: hit.to, text: hit.insert!.replace(/\r\n|[\r\n]/g, newline) }));
    if (edits.length) files.push({ file: group.file.path, source: group.source!, target: null, edits });
  }
  return { files };
}

const limit = 2500;
export function useProjectSearch(host: Pick<ReturnType<typeof useCodeEditorWindow>, 'project' | 'documents' | 'batch'>) {
  const owner = useQueryReadOwner(),
    inputs = scanInputs(host);
  const options = reactive({
    term: '',
    sensitive: false,
    word: false,
    regex: false,
    replace: false,
    replacement: '',
    include: '',
    exclude: defaultExclusions,
    scope: 'local' as CodeScope,
  });
  const enabled = ref(false),
    busy = ref(false),
    done = ref(false),
    problem = ref(''),
    message = ref('');
  const progress = ref(scanProgress());
  const groups = shallowRef<HitGroup[]>([]);
  const omitted = shallowReactive(new Set<CodeHit>());
  const count = computed(() => groups.value.reduce((sum, group) => sum + group.hits.length, 0));
  // Selection and preview share the writable matches from each worker reply. Build the edit transaction on confirmation.
  const changes = computed(
    () => new Map(groups.value.map((group) => [group, new Set(group.hits.filter((hit) => changedHit(group, hit)))])),
  );
  const selection = computed(() => {
    const files = new Map<HitGroup, { checked: boolean; mixed: boolean }>();
    let total = 0,
      selected = 0;
    for (const [group, hits] of changes.value) {
      let count = 0;
      for (const hit of hits) if (!omitted.has(hit)) count++;
      files.set(group, { checked: count > 0 && count === hits.size, mixed: count > 0 && count < hits.size });
      total += hits.size;
      selected += count;
    }
    return { files, total, selected };
  });
  const plan = computed(() => selectedChanges(changes.value, omitted));
  const selected = computed(() => selection.value.selected);
  const review = ref(false),
    applying = ref(false);
  const canReview = computed(() => done.value && !busy.value && !problem.value && !progress.value.problems.length && selected.value > 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  function stop() {
    revision++;
    clearTimeout(timer);
    owner.revoke();
    busy.value = false;
    review.value = done.value = false;
  }
  function cancel() {
    stop();
    message.value = '搜索已取消';
  }
  function search(immediate = false) {
    stop();
    groups.value = [];
    omitted.clear();
    problem.value = '';
    progress.value = scanProgress();
    if (!enabled.value || !options.term) return;
    const request = { ...options },
      original = inputs.value;
    const pattern = {
      term: request.term,
      sensitive: request.sensitive,
      word: request.word,
      regex: request.regex,
      replacement: request.replace ? request.replacement : null,
    };
    try {
      searchExpression(pattern);
    } catch (error) {
      problem.value = '正则表达式无效，' + errorDiagnosticOf(error).message;
      return;
    }
    const filter = codeFileFilter(request.include, request.exclude);
    const active = revision;
    busy.value = true;
    const run = () =>
      owner.consume(
        'search',
        request,
        async (signal) => {
          const worker = new Worker(new URL('./code-search.worker.ts', import.meta.url), { type: 'module' });
          const result: HitGroup[] = [];
          const stats = reactive(scanProgress());
          progress.value = stats;
          let remaining = limit,
            limited = false,
            retained = 0;
          try {
            await scanCodeFiles(host, request.scope, filter, signal, stats, async (batch) => {
              const input: SearchRequest = { pattern, texts: batch.map((item) => item.text), limit: remaining };
              const data = await workerQuery<SearchReply>(worker, input, signal);
              signal.throwIfAborted();
              for (const [index, hits] of data.groups.entries()) {
                if (!hits.length) continue;
                const { file, text, draft } = batch[index]!;
                const source = request.replace && !file.source.readOnly ? text : undefined;
                retained += source?.length ?? 0;
                for (const hit of hits) retained += hit.insert?.length ?? 0;
                if (retained > 16 * 1024 * 1024) throw new AppError('替换预览过大，请缩小搜索范围');
                result.push({ file, source, draft, hits });
                remaining -= hits.length;
              }
              if (result.length !== groups.value.length) groups.value = result.slice();
              limited = data.limited;
              return !limited;
            });
            return limited;
          } finally {
            worker.terminate();
          }
        },
        {
          ready(limited) {
            const catalogProblem = host.project.catalog.problem(request.scope);
            if (limited) problem.value = '结果超过 ' + limit + ' 处，请缩小搜索范围';
            else if (catalogProblem) problem.value = catalogProblem;
            else if (original === inputs.value && revision === active) done.value = true;
          },
          error(error) {
            problem.value = errorDiagnosticOf(error).message;
          },
          settled() {
            busy.value = false;
          },
        },
      );
    if (immediate) void run();
    else
      timer = setTimeout(() => {
        void run();
      }, 160);
  }
  function refresh() {
    message.value = '';
    search(true);
  }
  watch(
    () => (enabled.value ? [{ ...options }, inputs.value] : null),
    () => {
      message.value = '';
      if (!applying.value) search();
    },
    { flush: 'sync' },
  );
  onScopeDispose(stop);

  async function apply() {
    if (!review.value || !canReview.value || applying.value) return;
    const request = plan.value,
      expected = revision,
      original = inputs.value,
      amount = selected.value;
    applying.value = true;
    try {
      await host.batch.apply(request, async () => {
        if (expected !== revision || original !== inputs.value || !review.value || plan.value !== request)
          throw new AppError('预览已变化，请重新搜索');
      });
      review.value = false;
      search(true);
      message.value = '已在 ' + request.files.length + ' 个文件中替换 ' + amount + ' 处，尚未保存。可一次撤销。';
    } catch (error) {
      review.value = false;
      problem.value = errorDiagnosticOf(error).message;
      done.value = false;
    } finally {
      applying.value = false;
    }
  }
  return {
    enabled,
    options,
    progress,
    groups,
    busy,
    done,
    problem,
    message,
    selected,
    changes,
    selection,
    omitted,
    count,
    review,
    canReview,
    applying,
    apply,
    cancel,
    refresh,
  };
}
