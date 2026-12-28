import { settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { requestWindowSave } from '@/services/window.service';
import { AppError } from '@/shared/lib/errors';
import type { ModSaveTarget, WindowSavePreparation } from '@/shared/types';

export async function pendingCodePaths(target: ModSaveTarget) {
  const reply = await requestWindowSave('main', { target, action: { kind: 'pendingPaths' } });
  if (reply.kind !== 'paths') throw new AppError('主窗口未返回待保存的文件列表');
  return reply.paths;
}

/** Return only after the initiating window has accepted any saved content. */
export async function prepareCodeSave(target: ModSaveTarget, preparation: WindowSavePreparation) {
  const reply = await requestWindowSave('main', { target, action: { kind: 'prepare', preparation } });
  if (reply.kind !== 'results') throw new AppError('主窗口未返回保存结果，请核对文件后再继续', { action: 'save-mod' });
  const failed = reply.items.find((item) => item.status === 'failed');
  if (failed) throw new AppError(failed.diagnostic?.message ?? '未能保存当前修改', { cause: failed.diagnostic });
  if (reply.items.some((item) => item.status === 'cancelled')) return false;
  await settleSavedContent(target.modRoot);
  return true;
}
