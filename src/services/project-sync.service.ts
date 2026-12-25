import type {
  CloseProjectSessionPayload,
  InvalidateProjectSessionPayload,
  ProjectSyncDelivery,
  SourceRefresh,
  FileChangeRecord,
  SessionContentUpdate,
  InvalidatedResourceScope,
  WriteResult,
} from '@/shared/types';
import { commandChannel, invokeCommand, invokeSaveCommand } from '@/shared/runtime/command.runtime';
import { performanceMonitorEnabled, recordPerformance, startPerformance } from '@/shared/runtime/performance';

const decoder = new TextDecoder('utf-8', { fatal: true });

// Native saves reuse a UTF-8 JSON frame across subscribers. The channel orders it with the other notifications.
function decodeSavedMessage(bytes: ArrayBuffer) {
  const started = startPerformance();
  const delivery = JSON.parse(decoder.decode(bytes)) as Extract<ProjectSyncDelivery, { kind: 'saved' }>;
  if (performanceMonitorEnabled)
    recordPerformance(
      'save.decode',
      performance.now() - started,
      {
        request: delivery.requestId,
        bytes: bytes.byteLength,
        changes: delivery.event.result.changes.length,
        fileTextOmitted: Number(delivery.event.result.fileTextOmitted === true),
      },
      started,
    );
  return delivery;
}

export function registerSaveWindow(receive: (delivery: ProjectSyncDelivery) => void) {
  let received!: () => void;
  const snapshot = new Promise<void>((resolve) => {
    received = resolve;
  });
  return invokeCommand<void>('register_save_window', {
    channel: commandChannel((message: ProjectSyncDelivery | ArrayBuffer) => {
      const delivery = message instanceof ArrayBuffer ? decodeSavedMessage(message) : message;
      receive(delivery);
      if (delivery.kind === 'references') received();
    }),
  }).then(() => snapshot);
}

export function setReferenceSources(sessionIds: string[], order: string[] = sessionIds) {
  return invokeCommand<number>('set_reference_sources', { sessionIds, order });
}

export function abandonProjectSaves(modRoots: string[]) {
  return invokeCommand<void>('abandon_project_saves', { modRoots });
}

export function resolveSaveSources(requestId: string, paths: string[], accepted: boolean) {
  return invokeCommand<void>('resolve_save_sources', { requestId, paths, accepted });
}

export function unregisterSaveWindow() {
  return invokeCommand<void>('unregister_save_window');
}

export function retryProjectSave(requestId: string) {
  return invokeCommand<void>('retry_project_save', { requestId });
}
export function retrySourceWatch(root: string) {
  return invokeCommand<void>('retry_source_watch', { root });
}

export function waitProjectSaves(modRoots: string[]) {
  return invokeCommand<void>('wait_project_saves', { modRoots });
}

export function requestProjectSessionRefresh(sessionId: string, changes: FileChangeRecord[]): Promise<SessionContentUpdate> {
  return invokeCommand('invalidate_project_session', { payload: { sessionId, changes } satisfies InvalidateProjectSessionPayload });
}

export function refreshProjectSources(sessionId: string, sources: readonly InvalidatedResourceScope[]): Promise<WriteResult<unknown>> {
  return invokeSaveCommand('refresh_project_sources', { payload: { sessionId, sources } satisfies SourceRefresh });
}

export function closeProjectSession(sessionId: string): Promise<void> {
  return invokeCommand('close_project_session', { payload: { sessionId } satisfies CloseProjectSessionPayload });
}
