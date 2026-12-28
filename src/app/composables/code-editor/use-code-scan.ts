import { computed } from 'vue';
import { queryCodeDocuments } from '@/services/code-editor.service';
import { normalizeFsPath, pathBasename, relativePathFromRoot } from '@/shared/lib/paths';
import { AppError, formatError } from '@/shared/lib/errors';
import { writeTextContent } from '@/shared/runtime/text-content';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import type { useCodeProject } from './use-code-project';
import type { CodeFile, CodeScope } from './use-code-catalog';

export function gameRecordFile(file: string) {
  return /\.(?:ship|skin|variant|wpn|proj|skill|system|faction|csv)$/i.test(file);
}

export const searchScopes: { value: CodeScope; label: string }[] = [
  { value: 'local', label: '当前项目' },
  { value: 'reference', label: '引用' },
  { value: 'core', label: 'Core' },
  { value: 'all', label: '全部来源' },
];
export const defaultExclusions = '.git, .gradle, .idea, build, out, node_modules, target, dist';
export interface ScanHost {
  documents: ReturnType<typeof useTextFiles>['documents'];
  project: ReturnType<typeof useCodeProject>;
}
export interface ScanItem {
  file: CodeFile;
  text: string;
  draft: boolean;
}
export interface ScanProgress {
  processed: number;
  binary: string[];
  large: string[];
  problems: { path: string; message: string }[];
}
export function scanProgress(): ScanProgress {
  return { processed: 0, binary: [], large: [], problems: [] };
}

export function scanInputs(host: ScanHost, include?: (path: string) => boolean) {
  // Opening an unchanged result should not restart the query that led to it.
  return computed<readonly unknown[]>((previous) => {
    const inputs: unknown[] = [host.project.catalog.generation.value];
    for (const file of host.documents)
      if (!file.readOnly && file.dirty.value && (!include || include(file.path.value))) {
        inputs.push(file, file.path.value, file.document.content.value);
      }
    return previous?.length === inputs.length && inputs.every((value, i) => value === previous[i]) ? previous : inputs;
  });
}

// Match the native DOCUMENT_BYTES limit by counting UTF-8 bytes with the line endings that will be saved.
const documentBytes = 4 * 1024 * 1024;
const encoder = new TextEncoder();

export async function scanCodeFiles(
  host: ScanHost,
  scope: CodeScope,
  include: (relative: string) => boolean,
  signal: AbortSignal,
  progress: ScanProgress,
  consume: (batch: ScanItem[]) => Promise<boolean>,
) {
  const { catalog } = host.project;
  const shadowed = new Set<string>();
  const owner = catalog.roots.value.find((source) => !source.readOnly);
  if (owner && catalog.inScope(owner, scope)) {
    const ordered = [...host.documents].reverse();
    const batch: ScanItem[] = [];
    for (const document of ordered) {
      if (document.readOnly) continue;
      const original = document.session.currentTarget.value!.path;
      shadowed.add(normalizeFsPath(original));
      const path = document.path.value;
      const key = normalizeFsPath(path);
      shadowed.add(key);
      const relative = relativePathFromRoot(owner.modRoot, path);
      if (!include(relative)) continue;
      signal.throwIfAborted();
      progress.processed++;
      const content = document.document.content.value;
      if (content.text.length > documentBytes) {
        progress.large.push(path);
        continue;
      }
      const text = writeTextContent(content);
      const size = encoder.encode(text).length;
      if (size > documentBytes) {
        progress.large.push(path);
        continue;
      }
      const file = { source: owner, relative, path, key, name: pathBasename(path), size };
      batch.push({ file, text, draft: document.dirty.value });
      if (batch.length === 16 && !(await consume(batch.splice(0)))) return;
    }
    if (batch.length && !(await consume(batch))) return;
  }
  await catalog.load(scope);
  signal.throwIfAborted();
  const files = catalog.files.value.filter(
    (file) => catalog.inScope(file.source, scope) && !shadowed.has(file.key) && include(file.relative),
  );
  for (let i = 0; i < files.length;) {
    signal.throwIfAborted();
    const source = files[i]!.source;
    const paths: string[] = [];
    let size = 0;
    for (let j = i; j < files.length && paths.length < 32 && size < 512 * 1024; j++) {
      const file = files[j]!;
      if (file.source !== source) break;
      paths.push(file.relative);
      size += file.size;
    }
    const result = await queryCodeDocuments(source.sessionId, paths);
    signal.throwIfAborted();
    const batch: ScanItem[] = [];
    for (const doc of result) {
      const file = files[i++]!;
      progress.processed++;
      if (doc.kind === 'text') batch.push({ file, text: doc.text, draft: false });
      else if (doc.kind === 'problem') progress.problems.push({ path: file.path, message: formatError(doc.diagnostic) });
      else progress[doc.kind].push(file.path);
    }
    if (batch.length && !(await consume(batch))) return;
  }
}

export function workerQuery<T>(worker: Worker, input: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      worker.terminate();
      reject(signal.reason);
    };
    function clear() {
      signal.removeEventListener('abort', stop);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
    }
    worker.onmessage = ({ data }: { data: { result: T } | { error: string } }) => {
      clear();
      if ('error' in data) reject(new AppError(data.error));
      else resolve(data.result);
    };
    worker.onerror = (event) => {
      clear();
      reject(new AppError(event.message));
    };
    worker.onmessageerror = () => {
      clear();
      reject(new AppError('读取检索结果失败'));
    };
    signal.addEventListener('abort', stop, { once: true });
    worker.postMessage(input);
  });
}
