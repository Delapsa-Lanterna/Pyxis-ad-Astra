import { computed, ref, shallowReactive, shallowRef, watch, type Ref, type ShallowRef } from 'vue';
import { defineStore } from 'pinia';
import { stableStringify } from '@/shared/lib/stable-compare';
import type { FieldInputs } from '@/shared/runtime/field-inputs';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';
import type { CloseScope, EditWriteTarget } from '@/shared/types';
import { editTargetsOverlap } from '@/domain/edit-session';
import { logIdentity } from '@/shared/lib/log-fields';
import { beginDebug } from '@/shared/runtime/app-log-queue';
import { useProjectSyncStore } from '@/stores/project-sync.store';
import { normalizeFsPath } from '@/shared/lib/paths';

type SaveHandler = () => void | Promise<void>;

export interface SaveParticipant {
  targetKey: Readonly<Ref<string | null>>;
  modRoot: Readonly<Ref<string | null>>;
  saving: Readonly<Ref<boolean>>;
  waitForSave: () => Promise<boolean>;
  editing?: EditParticipant;
}

export interface SaveGroup {
  revision: number;
  members: readonly SaveParticipant[];
}

export interface EditParticipant {
  saveGroup?: () => SaveGroup | undefined;
  reveal?: () => void | Promise<void>;
  targets: Readonly<Ref<EditWriteTarget[]>>;
  label: string;
  dirty: Readonly<Ref<boolean>>;
  draftSession: { draftValue: Readonly<Ref<unknown>>; inputs: FieldInputs; prepareClose?: () => () => Promise<void> };
  save: () => Promise<DocumentSaveResult>;
  hold?: (requestId: string) => () => void;
  captureContent?: () => () => boolean;
}

export const useSaveCommandStore = defineStore('save-command', () => {
  const activeHandler = ref<SaveHandler | null>(null);
  const participants = shallowReactive(new Map<number, SaveParticipant>());
  let participantSequence = 0;
  const editTargets = computed(() => [...participants.values()].flatMap((participant) => participant.editing?.targets.value ?? []));
  // Reactive collection keys would retain queried editors after their registration is released.
  const requests = new WeakMap<SaveParticipant, ShallowRef<Promise<DocumentSaveResult> | null>>();
  function requestSlot(participant: SaveParticipant) {
    let slot = requests.get(participant);
    if (!slot) {
      slot = shallowRef<Promise<DocumentSaveResult> | null>(null);
      requests.set(participant, slot);
    }
    return slot;
  }
  let transitionSequence = 0;
  const closePrepared = ref(false);
  // A cached array of callbacks would keep released editors alive until another close.
  function closePreparations() {
    return [...participants.values()].flatMap((participant) =>
      participant.editing?.draftSession.prepareClose ? [participant.editing.draftSession.prepareClose] : [],
    );
  }
  const closeActions = new Set<Promise<unknown>>();
  function trackCloseAction<T>(action: Promise<T>): Promise<T> {
    closeActions.add(action);
    void action.finally(() => closeActions.delete(action)).catch(() => {});
    return action;
  }
  async function settleCloseActions() {
    while (closeActions.size) await Promise.all([...closeActions]);
  }

  function registerSaveParticipant(participant: SaveParticipant) {
    const id = ++participantSequence;
    participants.set(id, participant);
    return () => {
      participants.delete(id);
    };
  }
  function belongsToSession(participant: SaveParticipant, sessionId: string, modRoot: string) {
    return participant.editing?.targets.value.some(
      (target) => target.sessionId === sessionId && normalizeFsPath(target.modRoot) === normalizeFsPath(modRoot),
    );
  }
  function participantForSession(sessionId: string, modRoot: string, id: number) {
    const participant = participants.get(id);
    return participant && belongsToSession(participant, sessionId, modRoot) ? participant : undefined;
  }
  function matchingParticipants(matches: (participant: SaveParticipant) => boolean) {
    return [...participants]
      .filter(([, participant]) => matches(participant))
      .map(([id, participant]) => ({ id, participant }))
      .sort((left, right) => String(left.participant.targetKey.value).localeCompare(String(right.participant.targetKey.value)));
  }
  function participantsForClose(scope: CloseScope) {
    return matchingParticipants(
      (participant) =>
        !!participant.editing &&
        (scope.kind !== 'sessions' || participant.editing.targets.value.some((target) => scope.sessionIds.includes(target.sessionId))),
    ).sort(
      (a, b) =>
        Number(b.participant.editing!.draftSession.inputs.dirty.value) - Number(a.participant.editing!.draftSession.inputs.dirty.value),
    );
  }
  function registered(id: number, participant: SaveParticipant) {
    return participants.get(id) === participant;
  }
  function participantsForSession(sessionId: string, modRoot: string) {
    return matchingParticipants((participant) => !!belongsToSession(participant, sessionId, modRoot));
  }
  function participantsForTargets(targets: readonly EditWriteTarget[]) {
    return [...participants.values()]
      .filter((participant) => participant.editing?.targets.value.some((own) => targets.some((target) => editTargetsOverlap(own, target))))
      .sort((left, right) => JSON.stringify(left.editing!.targets.value).localeCompare(JSON.stringify(right.editing!.targets.value)));
  }
  function requestSave(participant: SaveParticipant, run = participant.editing!.save): Promise<DocumentSaveResult> {
    const slot = requestSlot(participant);
    if (slot.value) return slot.value;
    if (useProjectSyncStore().isWaiting(participant.modRoot.value)) return Promise.resolve({ status: 'cancelled' });
    const finish = beginDebug('save', () => ({
      target: participant.targetKey.value ?? '',
      modRoot: participant.modRoot.value ?? '',
      ...logIdentity(participant.editing?.targets.value),
    }));
    const result = run()
      .then(
        (value) => {
          finish?.(
            value.status === 'cancelled' ? 'cancelled' : 'completed',
            value.status === 'saved' ? { status: value.status, requestId: value.receipt.requestId } : value,
          );
          return value;
        },
        (error) => {
          finish?.('failed', undefined, error);
          throw error;
        },
      )
      .finally(() => {
        slot.value = null;
      });
    slot.value = result;
    return result;
  }
  function isSaveQueued(participant: SaveParticipant) {
    return requestSlot(participant).value !== null;
  }
  function waitForParticipant(participant: SaveParticipant) {
    const sync = useProjectSyncStore();
    const blocked = () => sync.blocked.some((work) => normalizeFsPath(work.modRoot) === normalizeFsPath(participant.modRoot.value!));
    if (blocked()) return Promise.resolve(false);
    const request = requestSlot(participant).value;
    const waiting = request
      ? request.then(
          (result) => result.status !== 'cancelled',
          () => false,
        )
      : participant.waitForSave().catch(() => false);
    return new Promise<boolean>((resolve) => {
      const stop = watch(blocked, (value) => {
        if (value) finish(false);
      });
      function finish(accepted: boolean) {
        stop();
        resolve(accepted);
      }
      void waiting.then(finish);
    });
  }
  function hasPendingSave(modRoot?: string | null) {
    return [...participants.values()].some(
      (participant) =>
        (isSaveQueued(participant) || participant.saving.value) && (modRoot == null || participant.modRoot.value === modRoot),
    );
  }
  function waitForSaves(modRoot?: string | null, targetKey?: string | null): Promise<boolean> | undefined {
    const pending = [...participants.values()].filter(
      (participant) =>
        (isSaveQueued(participant) || participant.saving.value) &&
        (modRoot == null || participant.modRoot.value === modRoot) &&
        (targetKey == null || participant.targetKey.value === targetKey),
    );
    if (pending.length === 0) return;
    return Promise.all(pending.map(waitForParticipant)).then(
      (outcomes) => outcomes.every(Boolean) && (waitForSaves(modRoot, targetKey) ?? true),
    );
  }
  function captureCloseState() {
    const capture = (participant: SaveParticipant) => {
      const value = participant.editing?.captureContent ? undefined : participant.editing?.draftSession.draftValue.value;
      return [
        participant.targetKey.value,
        typeof value,
        typeof value === 'string' ? value : stableStringify(value),
        participant.editing?.dirty.value,
      ];
    };
    const capturedParticipants = [...participants].map(([id, participant]) => ({
      id,
      participant,
      snapshot: capture(participant),
      content: participant.editing?.captureContent?.(),
    }));
    const accepts = [...participants.values()].flatMap((participant) =>
      participant.editing ? [participant.editing.draftSession.inputs.captureContext()] : [],
    );
    return () =>
      capturedParticipants.length === participants.size &&
      capturedParticipants.every(
        ({ id, participant, snapshot, content }) =>
          participants.get(id) === participant &&
          capture(participant).every((value, index) => value === snapshot[index]) &&
          (!content || content()),
      ) &&
      accepts.every((accept) => accept());
  }
  function beginTransition() {
    return ++transitionSequence;
  }
  function isTransitionCurrent(sequence: number) {
    return sequence === transitionSequence;
  }

  function registerActiveSaveHandler(handler: SaveHandler): void {
    activeHandler.value = handler;
  }

  function unregisterActiveSaveHandler(handler: SaveHandler): void {
    if (activeHandler.value === handler) {
      activeHandler.value = null;
    }
  }

  function dispatchSaveCommand(): boolean {
    if (!activeHandler.value) return false;
    void activeHandler.value();
    return true;
  }

  return {
    requestSave,
    isSaveQueued,
    waitForParticipant,
    closePreparations,
    closePrepared,
    trackCloseAction,
    settleCloseActions,
    captureCloseState,
    editTargets,
    participantsForTargets,
    participantForSession,
    participantsForSession,
    participantsForClose,
    registered,
    registerActiveSaveHandler,
    unregisterActiveSaveHandler,
    dispatchSaveCommand,
    registerSaveParticipant,
    hasPendingSave,
    waitForSaves,
    beginTransition,
    isTransitionCurrent,
  };
});
