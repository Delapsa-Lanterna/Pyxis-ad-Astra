import { Channel, invoke } from '@tauri-apps/api/core';
import { AppError, errorMessageOf } from '@/shared/lib/errors';
import { beginPerformance, performanceMonitorEnabled } from './performance';
import { appLogQueue, beginDebug, shouldQueueLog, recordQueuedLog } from './app-log-queue';
import { logIdentity } from '@/shared/lib/log-fields';
import type { SaveAction, SaveEdit } from '@/shared/types';

export interface SaveCommandRequest {
  id: string;
  closeOperationId?: number;
}

export interface SaveTask<T> {
  id: string;
  result: Promise<T>;
  isAccepting: () => boolean;
}

let sequence = 0;
let instance = '';

export function commandChannel<T>(handler: (message: T) => void) {
  return new Channel<T>(handler);
}

export async function invokeSaveCommand<T>(
  command: SaveAction['kind'],
  args: { payload: SaveAction['input'] },
  edits: SaveEdit[] = [],
  request?: SaveCommandRequest,
): Promise<T> {
  const requestId = request?.id ?? crypto.randomUUID();
  const invoked = invokeCommand<T>('save_project', {
    request: { ...request, id: requestId, edits, action: { kind: command, input: args.payload } },
  });
  const result = await invoked;
  if (shouldQueueLog('info'))
    recordQueuedLog({
      level: 'info',
      code: 'save.committed',
      message: null,
      path: null,
      line: null,
      fields: {
        requestId,
        action: command,
        fields: JSON.stringify(edits.map((edit) => edit.path)),
        ...logIdentity(args.payload),
        ...logIdentity(result, 'result'),
      },
    });
  return Object.assign(result as object, { requestId }) as T;
}

export async function invokeCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const observable = !command.startsWith('performance_monitor_') && !command.includes('app_log');
  const request =
    (performanceMonitorEnabled || shouldQueueLog('debug')) && observable ? `${(instance ||= crypto.randomUUID())}:${++sequence}` : null;
  const finish = request && performanceMonitorEnabled ? beginPerformance('ipc', command, { request }) : null;
  const log = request ? beginDebug('command', () => ({ command, request, ...logIdentity(args) })) : undefined;
  try {
    const value = await (request && performanceMonitorEnabled
      ? invoke<T>(command, args, { headers: { 'x-performance-request': request } })
      : invoke<T>(command, args));
    finish?.();
    log?.('completed', value);
    if (command === 'ready_close' || command === 'reply_close') await appLogQueue.flush();
    return value;
  } catch (cause) {
    finish?.('error');
    log?.('failed', undefined, cause);
    throw new AppError(errorMessageOf(cause), { command, cause, logContext: logIdentity(args) });
  }
}
