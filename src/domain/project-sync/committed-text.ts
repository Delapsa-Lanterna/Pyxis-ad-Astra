import type { WriteResult } from '@/shared/types';
import { joinRootRelativePath, normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
export function committedFileText(result: WriteResult<unknown>, path: string): string | undefined {
  if (result.fileTextOmitted) return undefined;
  for (const change of result.changes) {
    if (change.kind === 'directory' && pathBelongsToRoot(path, change.afterPath)) {
      const matches = (file: { relPath: string }) =>
        normalizeFsPath(joinRootRelativePath(change.afterPath, file.relPath)) === normalizeFsPath(path);
      const after = change.afterFiles.find(matches);
      if (after?.binary) return undefined;
      if (after) return after.text ?? '';
      if (change.beforeFiles.some((relPath) => matches({ relPath }))) return '';
    } else if (
      normalizeFsPath(change.afterPath) === normalizeFsPath(path) &&
      !change.afterBinary &&
      (!change.beforeBinary || change.afterText !== null)
    )
      return change.afterText ?? '';
  }
  return undefined;
}
