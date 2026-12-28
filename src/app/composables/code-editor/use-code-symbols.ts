import { ref, watch, shallowRef, type Ref } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import type { useCodeEditorWindow } from './use-code-editor-window';
import type { CodeScope } from './use-code-catalog';
import { scanCodeFiles, scanProgress, scanInputs, workerQuery, defaultExclusions } from './use-code-scan';
import { codeFileFilter } from './code-file-filter';
import { textSyntax } from '@/shared/runtime/text-syntax';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import type { CodeChoice } from './quick-open';
import type { CodeSymbol } from './code-symbols';

type SymbolListing = (Pick<CodeSymbol, 'name' | 'range' | 'kind'> & { line: number })[];
const limit = 25000;

export function useCodeSymbols(host: ReturnType<typeof useCodeEditorWindow>, enabled: Readonly<Ref<boolean>>) {
  const owner = useQueryReadOwner();
  const scope = ref<CodeScope>('local'),
    busy = ref(false),
    problem = ref('');
  const items = shallowRef<CodeChoice[]>([]);
  const inputs = scanInputs(host);
  let cached: { sources: readonly unknown[]; scope: CodeScope } | undefined;
  const allowed = codeFileFilter('', defaultExclusions);
  const include = (path: string) => allowed(path) && (textSyntax(path) !== 'plain' || /\.md$/i.test(path));
  watch(
    () => (enabled.value ? { sources: inputs.value, scope: scope.value } : null),
    (request) => {
      owner.revoke();
      busy.value = false;
      if (!request || (cached?.sources === request.sources && cached.scope === request.scope)) return;
      cached = undefined;
      problem.value = '';
      items.value = [];
      busy.value = true;
      void owner.consume(
        'symbols',
        request,
        async (signal) => {
          const worker = new Worker(new URL('./code-symbols.worker.ts', import.meta.url), { type: 'module' });
          const entries: CodeChoice[] = [];
          const progress = scanProgress();
          let last = 0;
          try {
            await scanCodeFiles(host, request.scope, include, signal, progress, async (batch) => {
              const result = await workerQuery<(SymbolListing | null)[]>(
                worker,
                { files: batch.map(({ file, text }) => ({ name: file.name, text })), limit: limit + 1 - entries.length },
                signal,
              );
              signal.throwIfAborted();
              for (let i = 0; i < batch.length; i++) {
                const { file, draft } = batch[i]!;
                const symbols = result[i];
                if (!symbols) {
                  progress.large.push(file.path);
                  continue;
                }
                for (const symbol of symbols) {
                  if (entries.length === limit) return false;
                  const detail = file.source.label + ' / ' + file.relative;
                  entries.push({
                    name: symbol.name,
                    detail,
                    keywords: detail + ' ' + symbol.kind,
                    hint: (draft ? '未保存 · ' : file.source.readOnly ? '只读 · ' : '') + '第 ' + symbol.line + ' 行',
                    run: () => host.analysis.visit({ file: file.path, range: symbol.range }),
                  });
                }
              }
              const now = performance.now();
              if (!items.value.length || now - last >= 60) {
                items.value = entries.slice();
                last = now;
              }
              return true;
            });
            return { entries, progress };
          } finally {
            worker.terminate();
          }
        },
        {
          ready: ({ entries, progress }) => {
            items.value = entries;
            const messages: string[] = [];
            if (entries.length === limit) messages.push('已显示前 ' + limit + ' 项');
            if (progress.large.length) messages.push('已跳过 ' + progress.large.length + ' 个过大或含超长行的文件');
            const first = progress.problems[0];
            if (first) messages.push(progress.problems.length + ' 个文件读取失败：' + first.path + ' · ' + first.message);
            const catalogProblem = host.project.catalog.problem(request.scope);
            if (catalogProblem) messages.push(catalogProblem);
            problem.value = messages.join('，');
            if (!first && !catalogProblem) cached = request;
          },
          error: (error) => {
            problem.value = errorDiagnosticOf(error).message;
          },
          settled: () => {
            busy.value = false;
          },
        },
      );
    },
  );
  return { scope, busy, items, problem };
}
