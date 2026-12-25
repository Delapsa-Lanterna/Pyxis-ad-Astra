import { publishWindowContext } from '@/windows/window-context.window';
import { querySpecEditorIdentityIntent } from '@/services/spec-editor.service';
import { retargetNativeWindow } from '@/services/window.service';
import { reserveFileIdentityIntent } from './window-identity.orchestrator';
import { focusEntityIdentityConflict } from '@/orchestrators/window-target-focus.orchestrator';
import { chooseEntityFilename } from '@/orchestrators/entity-write.orchestrator';
import { specEditorWindowTitle } from '@/domain/spec-editor/spec-editor-definitions';
import type { AppFeedback, EntityEditTarget, SpecEditorKind, RowData, WindowIdentity, JsonComposition } from '@/shared/types';

export async function retargetEntityWindow(sessionId: string, modRoot: string, kind: SpecEditorKind, id: string) {
  const identity: WindowIdentity = { type: 'spec', sessionId, modRoot, kind, id };
  publishWindowContext(await retargetNativeWindow(identity, specEditorWindowTitle(kind, id)));
}

/**
 * Captures the identity intent of a spec save, settles the file name and reserves the renamed windows.
 * Returns null when the save is cancelled; `intent` is null when the file keeps its current name.
 */
export async function reserveEntityIntent(
  sessionId: string,
  modRoot: string,
  source: EntityEditTarget,
  draft: RowData,
  feedback: AppFeedback | undefined,
  original?: RowData,
  composition?: JsonComposition,
) {
  const intent = await querySpecEditorIdentityIntent(sessionId, source, draft).catch(async (error) => {
    await focusEntityIdentityConflict(sessionId, modRoot, error);
    throw error;
  });
  const keepFilename = await chooseEntityFilename(
    feedback,
    source,
    intent,
    original ? { before: original, after: draft, composition } : undefined,
  );
  if (keepFilename === null) return null;
  const reservationId = await reserveFileIdentityIntent(sessionId, modRoot, keepFilename ? { ...intent, nextWrite: source.write } : intent);
  return { keepFilename, intent: keepFilename ? null : intent, reservationId };
}
