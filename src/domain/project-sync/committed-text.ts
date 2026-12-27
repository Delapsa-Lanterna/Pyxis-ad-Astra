import type { ErrorDiagnostic, FileVersion, WriteResult } from '@/shared/types';
import { joinRootRelativePath, normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';

export function deletedTextFile(path: string): ErrorDiagnostic {
  return { code: 'text.missing', message: '文件已删除，当前文本已保留。', location: { path, line: null, column: null } };
}

// A multi-file write may update many unrelated documents. Preserve only this file's dependencies.
export function committedTextVersions(result: WriteResult<unknown>, path: string, previous: readonly FileVersion[]) {
  const key = normalizeFsPath(path);
  const version = result.baseVersions.find((item) => normalizeFsPath(item.path) === key);
  if (!version) return;
  const related = previous.filter((item) => normalizeFsPath(item.path) !== key);
  return [
    version,
    ...related.map((item) => result.baseVersions.find((next) => normalizeFsPath(next.path) === normalizeFsPath(item.path)) ?? item),
  ];
}

// null means deletion. An empty string is a valid file, and undefined requires a read.
export function committedFileText(result: WriteResult<unknown>, path: string): string | null | undefined {
  if (result.fileTextOmitted) return undefined;
  for (const change of result.changes) {
    if (change.kind === 'directory' && pathBelongsToRoot(path, change.afterPath)) {
      const matches = (file: { relPath: string }) =>
        normalizeFsPath(joinRootRelativePath(change.afterPath, file.relPath)) === normalizeFsPath(path);
      const after = change.afterFiles.find(matches);
      if (after?.binary) return undefined;
      if (after) return after.text ?? '';
      if (change.beforeFiles.some((relPath) => matches({ relPath }))) return null;
    } else if (normalizeFsPath(change.afterPath) === normalizeFsPath(path)) {
      if (!change.afterExists) return null;
      if (!change.afterBinary && (!change.beforeBinary || change.afterText !== null)) return change.afterText ?? '';
    }
  }
  return undefined;
}
