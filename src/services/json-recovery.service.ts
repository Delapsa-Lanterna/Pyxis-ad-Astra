import { invokeCommand, invokeSaveCommand, type SaveCommandRequest } from '@/shared/runtime/command.runtime';
import type { JsonRecoveryPlan, JsonRecoveryRequest, JsonSourceRestore } from '@/shared/types';
import type { WriteResult } from '@/shared/types';
import { readLiveSessionQuery, type SessionQueryDefinition } from '@/services/query-cache.service';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';

const recovery = {
  queryKind: 'json-source-recovery',
  load: ({ sessionId, parameters }) =>
    invokeCommand<JsonRecoveryPlan>('prepare_json_source_recovery', { payload: { sessionId, ...parameters } }),
  // A recovery may include companions and several ordered roots. Only its in-flight read is shared.
  invalidates: () => true,
} satisfies SessionQueryDefinition<Omit<JsonRecoveryRequest, 'sessionId'>, JsonRecoveryPlan>;

export async function prepareJsonSourceRecovery(
  { sessionId, ...parameters }: JsonRecoveryRequest,
  signal?: AbortSignal,
): Promise<JsonRecoveryPlan> {
  return cloneQuerySnapshot<JsonRecoveryPlan>(await readLiveSessionQuery(recovery, sessionId, parameters, signal));
}
export function recreateJsonSources(payload: JsonSourceRestore, request?: SaveCommandRequest): Promise<WriteResult<JsonRecoveryPlan>> {
  return invokeSaveCommand('recreate_json_sources', { payload }, [], request);
}
