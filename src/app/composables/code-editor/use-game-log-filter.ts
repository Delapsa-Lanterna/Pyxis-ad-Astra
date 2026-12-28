import { shallowRef, ref, watch } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { errorMessageOf } from '@/shared/lib/errors';
import { codeFileFilter } from './code-file-filter';
import { scanCodeFiles, scanInputs, scanProgress, workerQuery, defaultExclusions, type ScanHost } from './use-code-scan';
import type { LogClasses } from './game-log';
import type { javaDeclarations } from './java-templates';

function emptyClasses(): LogClasses {
  return { types: new Set(), packages: new Set(), longest: 0 };
}

async function collectClasses(host: ScanHost, signal: AbortSignal) {
  const result = emptyClasses();
  const worker = new Worker(new URL('./code-symbols.worker.ts', import.meta.url), { type: 'module' });
  const progress = scanProgress();
  const eligible = codeFileFilter('', defaultExclusions);
  try {
    await scanCodeFiles(
      host,
      'local',
      (path) => /\.java$/i.test(path) && eligible(path),
      signal,
      progress,
      async (batch) => {
        const declarations = await workerQuery<ReturnType<typeof javaDeclarations>[]>(
          worker,
          { sources: batch.map((item) => item.text) },
          signal,
        );
        signal.throwIfAborted();
        for (const { parts, names } of declarations) {
          if (parts.length) result.packages.add(parts.join('.'));
          for (const name of names) {
            const full = [...parts, name].join('.');
            result.types.add(full);
            result.longest = Math.max(result.longest, full.length);
          }
        }
        return true;
      },
    );
  } finally {
    worker.terminate();
  }
  const first = progress.problems[0];
  const warnings = [
    host.project.catalog.problem('local'),
    first && progress.problems.length + ' 个文件读取失败：' + first.path + ' · ' + first.message,
    progress.large.length && '已跳过 ' + progress.large.length + ' 个超过 4 MiB 的文件',
    progress.binary.length && '已跳过 ' + progress.binary.length + ' 个二进制文件',
  ].filter(Boolean);
  return { result, warning: warnings.join('，') };
}

export function useGameLogFilter(host: ScanHost, enabled: () => boolean) {
  const index = shallowRef(emptyClasses()),
    busy = ref(false),
    problem = ref('');
  const inputs = scanInputs(host, (path) => /\.java$/i.test(path));
  const owner = useQueryReadOwner();
  let cached: readonly unknown[] | undefined;
  watch(
    () => (enabled() ? inputs.value : null),
    (request, previous, cleanup) => {
      owner.revoke();
      busy.value = false;
      if (!request || request === cached) return;
      cached = undefined;
      busy.value = true;
      problem.value = '';
      index.value = emptyClasses();
      const start = () =>
        owner.schedule(
          'classes',
          () =>
            void owner.consume('classes', request, (signal) => collectClasses(host, signal), {
              ready({ result, warning }) {
                index.value = result;
                problem.value = warning;
                if (!warning) cached = request;
              },
              error(error) {
                problem.value = errorMessageOf(error);
              },
              settled() {
                busy.value = false;
              },
            }),
        );
      if (previous) {
        const timer = setTimeout(start, 250);
        cleanup(() => clearTimeout(timer));
      } else start();
    },
    { immediate: true },
  );
  return { index, busy, problem };
}
