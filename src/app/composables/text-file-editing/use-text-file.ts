import { computed, effectScope, shallowRef, watch } from 'vue';
import { useTextFileState, type TextFileState } from './use-text-file-state';
import { readTextContent } from '@/shared/runtime/text-document';
import { useSaveCommandStore, type SaveGroup } from '@/stores/save-command.store';
import { normalizeFsPath } from '@/shared/lib/paths';
import type { FileTextTarget, ErrorDiagnostic } from '@/shared/types';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';

export interface TextFileGroup {
  saveGroup: () => SaveGroup | undefined;
  dirty: () => boolean;
  paths: () => string[];
  release: () => void;
  capture: () => () => boolean;
  save: () => Promise<DocumentSaveResult>;
  wait: () => Promise<boolean>;
  undo: () => boolean;
  redo: () => boolean;
  discard: () => void;
}

export function createTextFile(
  owner: Pick<FileTextTarget, 'sessionId' | 'modRoot'>,
  path: string,
  source?: string,
  activate?: (path: string) => void,
) {
  const readOnly = source !== undefined;
  const scope = effectScope();
  let released = false;
  const document = scope.run(() => {
    type Target = typeof owner & { path: string };
    const commands = useSaveCommandStore();
    const group = shallowRef<TextFileGroup | null>(null);
    const pendingPath = shallowRef<string | null>(null);
    const fileState: TextFileState<Target> = useTextFileState<Target>(
      {
        targetKey: (target) => `${target.sessionId}\n${normalizeFsPath(target.path)}`,
      },
      (target) => target?.path ?? path,
    );
    const { session, document } = fileState;
    const problem = shallowRef<ErrorDiagnostic | null>(null);
    // An accepted single or grouped save can recreate a deleted file before its delivery is skipped.
    watch(
      session.baselineSnapshot,
      (baseline) => {
        if (baseline) problem.value = null;
      },
      { flush: 'sync' },
    );
    const visiblePath = computed(() => pendingPath.value ?? session.currentTarget.value?.path ?? path);
    // Disk and pending renames both affect the Windows path key. Keep the display spelling separate.
    const pathKey = computed(() => normalizeFsPath(visiblePath.value));
    function acceptSnapshot(text: string) {
      session.loadBaseForTarget({
        target: { ...owner, path },
        value: readTextContent(text),
        baseVersions: [],
        meta: { entity: null, receipt: null },
      });
    }
    const participant = {
      targetKey: session.currentTargetKey,
      modRoot: computed(() => owner.modRoot),
      saving: session.saving,
      waitForSave: () => group.value?.wait() ?? session.waitForSave(),
      editing: {
        targets: computed(() => [
          ...(session.baselineSnapshot.value?.baseVersions.map((version) => ({ ...owner, path: version.path })) ?? []),
          ...(pendingPath.value ? [{ ...owner, path: pendingPath.value }] : []),
        ]),
        label: path,
        reveal: () => activate?.(visiblePath.value),
        dirty: computed(
          () =>
            session.dirty.value || (!!pendingPath.value && pathKey.value !== normalizeFsPath(session.currentTarget.value?.path ?? path)),
        ),
        draftSession: session,
        saveGroup: () => group.value?.saveGroup(),
        captureContent: document.captureContent,
        save: async () => {
          if (group.value) return group.value.save();
          if (!session.dirty.value) return { status: 'noop' as const };
          const saved = await session.saveDraft();
          return saved ? { status: 'saved' as const, receipt: saved.meta.receipt! } : { status: 'cancelled' as const };
        },
      },
    };
    const unregister = readOnly ? () => {} : commands.registerSaveParticipant(participant);
    return {
      session,
      readOnly,
      group,
      pendingPath,
      document,
      participant,
      dirty: participant.editing.dirty,
      problem,
      path: visiblePath,
      pathKey,
      acceptSnapshot,
      load: async () => {
        if (source !== undefined) acceptSnapshot(source);
        else await session.loadTarget({ ...owner, path });
      },
      save: () => (readOnly ? Promise.resolve({ status: 'noop' as const }) : commands.requestSave(participant)),
      setText: (text: string) => {
        if (!readOnly) document.replaceSource(text);
      },
      undo: () => !readOnly && (group.value ? group.value.undo() : document.undo()),
      redo: () => !readOnly && (group.value ? group.value.redo() : document.redo()),
      dispose() {
        if (released) return;
        released = true;
        unregister();
        document.dispose();
        session.dispose();
        scope.stop();
      },
    };
  })!;
  return document;
}
export type TextFile = ReturnType<typeof createTextFile>;
