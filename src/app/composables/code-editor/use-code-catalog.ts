import { computed, shallowRef, type ShallowRef } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { browserFiles } from '@/app/composables/file-browser/use-file-browser';
import { queryCodeCoreFiles, queryCodeDocuments } from '@/services/code-editor.service';
import { joinRootRelativePath, normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import type { CodeFileRoot, CodeEditorSources } from '@/shared/types';

export interface CodeFile {
  source: CodeFileRoot;
  path: string;
  relative: string;
  key: string;
  name: string;
  size: number;
}

export type CodeScope = 'all' | 'local' | 'reference' | 'core';
export function fileInScope(source: CodeFileRoot, scope: CodeScope) {
  return scope === 'all' || scope === (!source.readOnly ? 'local' : source.sessionId === null ? 'core' : 'reference');
}

export function useCodeCatalog(sources: ShallowRef<CodeEditorSources | null>) {
  const reads = useQueryReadOwner();
  const files = shallowRef<CodeFile[]>([]),
    problem = shallowRef(''),
    loading = shallowRef(false);
  const generation = shallowRef(0);
  const roots = computed(() => sources.value?.fileRoots ?? []);
  const pending = new Map<CodeFileRoot, Promise<void>>();
  const loaded = new Map<CodeFileRoot, CodeFile[]>();
  const errors = new Map<CodeFileRoot, string>();

  function invalidate() {
    reads.revoke();
    pending.clear();
    loaded.clear();
    errors.clear();
    loading.value = false;
    files.value = [];
    problem.value = '';
    generation.value++;
  }
  function list(source: CodeFileRoot) {
    if (loaded.has(source)) return;
    const existing = pending.get(source);
    if (existing) return existing;
    loading.value = true;
    errors.delete(source);
    const request = reads
      .consume(
        source.modRoot,
        source,
        async (signal) => {
          const entries = source.sessionId === null ? await queryCodeCoreFiles() : await browserFiles(source.sessionId, null);
          signal.throwIfAborted();
          return entries.map((file) => {
            const path = joinRootRelativePath(source.modRoot, file.relPath).replaceAll('\\', '/');
            const key = normalizeFsPath(path);
            return { source, path, relative: file.relPath, name: file.name, key, size: file.sizeBytes! };
          });
        },
        {
          ready(result) {
            loaded.set(source, result);
            const seen = new Set<string>();
            files.value = roots.value
              .flatMap((root) => loaded.get(root) ?? [])
              .filter((file) => {
                if (seen.has(file.key)) return false;
                seen.add(file.key);
                return true;
              });
          },
          error(error) {
            errors.set(source, source.label + ' · ' + errorDiagnosticOf(error).message);
          },
          settled() {
            pending.delete(source);
            problem.value = [...errors.values()].join('，');
            loading.value = pending.size > 0;
          },
        },
      )
      .then((accepted) => {
        if (!accepted && pending.get(source) === request) {
          pending.delete(source);
          loading.value = pending.size > 0;
        }
      });
    pending.set(source, request);
    return request;
  }
  async function load(scope: CodeScope = 'all') {
    const expected = generation.value;
    for (const source of roots.value) {
      if (generation.value !== expected) break;
      if (fileInScope(source, scope)) await list(source);
    }
  }
  function reference(path: string) {
    return roots.value.find((source) => source.readOnly && pathBelongsToRoot(path, source.modRoot));
  }
  async function readSource(source: CodeFileRoot, path: string, optional: boolean) {
    const result = (await queryCodeDocuments(source.sessionId, [relativePathFromRoot(source.modRoot, path)]))[0]!;
    if (!roots.value.includes(source)) throw new AppError('引用已变化，请重新打开文件，' + path);
    if (result.kind === 'text') return result.text;
    if (result.kind === 'problem') {
      if (optional && result.diagnostic.code === 'text.missing') return null;
      throw new AppError(result.diagnostic.message, { cause: result.diagnostic });
    }
    throw new AppError((result.kind === 'binary' ? '该文件为二进制内容' : '引用正文超过 4 MiB') + '，' + path);
  }
  async function readReference(path: string) {
    const source = reference(path);
    if (!source) throw new AppError('文件已不在当前引用范围内，' + path);
    return (await readSource(source, path, false))!;
  }
  const scripts = {
    accepts(path: string) {
      return path.endsWith('.java') && roots.value.some((root) => pathBelongsToRoot(path, joinRootRelativePath(root.modRoot, 'data')));
    },
    async lookup(name: string, live: (path: string) => string | undefined) {
      if (!/^data(?:\.[$_\p{ID_Start}][$\p{ID_Continue}]*)+$/u.test(name)) return null;
      const relative = name.split('$', 1)[0]!.replaceAll('.', '/') + '.java';
      const epoch = generation.value;
      for (const root of roots.value) {
        const file = joinRootRelativePath(root.modRoot, relative).replaceAll('\\', '/');
        const source = live(file) ?? (await readSource(root, file, true));
        if (epoch !== generation.value) throw new AppError('来源已变化，请重新查找脚本，' + name);
        if (source !== null) return { file, source };
      }
      return null;
    },
  };
  return { files, problem, loading, generation, invalidate, load, roots, reference, readSource, readReference, scripts };
}
