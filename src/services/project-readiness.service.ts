import type { ReferenceSources } from '@/shared/types';
import { AppError } from '@/shared/lib/errors';
import { invalidatedRead } from '@/shared/runtime/read-request';

const pendingSessions = new Set<string>();
let referenceRevision = 0;
let retainedScope: ReferenceSources['retainedScope'];
let referenceReadiness: Promise<void> | undefined;
export const waitForReferenceSources = () => referenceReadiness;
export function setReferenceReadiness(ready: Promise<void>) {
  referenceReadiness = ready;
  const release = () => {
    if (referenceReadiness === ready) referenceReadiness = undefined;
  };
  void ready.then(release, release);
}
export const currentReferenceRevision = (sessionId?: string) =>
  retainedScope && retainedScope.sessionId === sessionId ? retainedScope.revision : referenceRevision;
export function acceptReferenceRevision(snapshot: ReferenceSources) {
  if (snapshot.revision <= referenceRevision) return null;
  const scope = snapshot.retainedScope;
  // A window that missed an intervening publication must still accept the full update.
  const unchangedSessionId = scope && currentReferenceRevision(scope.sessionId) === scope.revision ? scope.sessionId : undefined;
  referenceRevision = snapshot.revision;
  retainedScope = scope;
  return { unchangedSessionId };
}

export function markSessionPending(sessionId: string) {
  pendingSessions.add(sessionId);
}
export function markSessionReady(sessionId: string) {
  pendingSessions.delete(sessionId);
}
export function requireSessionReady(sessionId: string, revision = currentReferenceRevision(sessionId)) {
  if (revision !== currentReferenceRevision(sessionId)) throw invalidatedRead({ sessionId, revision }, 'project');
  if (pendingSessions.has(sessionId))
    throw new AppError('Session content pending', { action: 'query-session', code: 'session.content_pending' });
}
