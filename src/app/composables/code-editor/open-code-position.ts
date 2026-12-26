import { openCodeEditor } from '@/services/code-editor.service';
import type { ModSaveTarget } from '@/shared/types';
import { prepareCodeSave } from './code-save';

type Position = { line: number; column: number } | undefined;

/** Resolve physical coordinates only after every participating editor has accepted the saved versions. */
export async function openCodePosition(
  { sessionId, modRoot }: ModSaveTarget,
  path: string,
  current: () => boolean,
  locate: () => Position | Promise<Position>,
) {
  const owner = { sessionId, modRoot };
  if (!(await prepareCodeSave(owner, { purpose: 'navigate', paths: [path] })) || !current()) return;
  const at = await locate();
  if (!current()) return;
  const [result] = await openCodeEditor({ ...owner, files: [{ path, line: at?.line, column: at?.column }] });
  if (result?.diagnostic) throw result.diagnostic;
}
