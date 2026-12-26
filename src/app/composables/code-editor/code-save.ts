import { settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { requestWindowSave } from '@/services/window.service';
import { AppError } from '@/shared/lib/errors';
import type { ModSaveTarget, WindowSavePreparation } from '@/shared/types';

export async function pendingCodePaths(target: ModSaveTarget) {
  const reply = await requestWindowSave('main', { target, action: { kind: 'pendingPaths' } });
  if (reply.kind !== 'paths') throw new AppError('文件操作收到无效的路径清单');
  return reply.paths;
}

/** Return only after the initiating window has accepted any saved content. */
export async function prepareCodeSave(target: ModSaveTarget, preparation: WindowSavePreparation) {
  const reply = await requestWindowSave('main', { target, action: { kind: 'prepare', preparation } });
  if (reply.kind !== 'results') throw new AppError('保存回执类型错误', { action: 'save-mod' });
  const failed = reply.items.find((item) => item.status === 'failed');
  if (failed) throw new AppError(failed.diagnostic?.message ?? '操作前保存失败', { cause: failed.diagnostic });
  if (reply.items.some((item) => item.status === 'cancelled')) return false;
  await settleSavedContent(target.modRoot);
  return true;
}
