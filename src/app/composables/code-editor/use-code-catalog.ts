import { shallowRef, type ShallowRef } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { browserFiles } from '@/app/composables/file-browser/use-file-browser';
import { joinRootRelativePath, normalizeFsPath } from '@/shared/lib/paths';
import { errorDiagnosticOf } from '@/shared/lib/errors';
import type { CodeEditorSource, CodeEditorSources } from '@/shared/types';

export interface CodeFile {
  source: CodeEditorSource;
  path: string;
  relative: string;
  key: string;
  name: string;
  size: number;
}

export function useCodeCatalog(sources: ShallowRef<CodeEditorSources | null>) {
  const reads = useQueryReadOwner();
  const files = shallowRef<CodeFile[]>([]),
    problem = shallowRef(''),
    loading = shallowRef(false);
  const generation = shallowRef(0);
  let pending: Promise<void> | undefined;
  let loaded = false;

  function invalidate() {
    reads.revoke();
    pending = undefined;
    loaded = false;
    loading.value = false;
    files.value = [];
    problem.value = '';
    generation.value++;
  }
  function load() {
    if (loaded || pending || !sources.value) return pending ?? Promise.resolve();
    const current = sources.value;
    loading.value = true;
    problem.value = '';
    pending = reads
      .consume(
        'files',
        current,
        async (signal) => {
          const result: CodeFile[] = [];
          const seen = new Set<string>();
          for (const source of current.sources) {
            signal.throwIfAborted();
            const entries = await browserFiles(source.sessionId, source.directory);
            signal.throwIfAborted();
            for (const file of entries) {
              if (source.readOnly && !/\.java$/i.test(file.name)) continue;
              const path = joinRootRelativePath(source.modRoot, file.relPath).replaceAll('\\', '/');
              const key = normalizeFsPath(path);
              if (seen.has(key)) continue;
              seen.add(key);
              result.push({ source, path, relative: file.relPath, name: file.name, key, size: file.sizeBytes! });
            }
          }
          return result;
        },
        {
          ready(result) {
            files.value = result;
            loaded = true;
          },
          error(error) {
            problem.value = errorDiagnosticOf(error).message;
          },
          settled() {
            loading.value = false;
            pending = undefined;
          },
        },
      )
      .then(() => {});
    return pending;
  }
  return { files, problem, loading, generation, invalidate, load };
}
