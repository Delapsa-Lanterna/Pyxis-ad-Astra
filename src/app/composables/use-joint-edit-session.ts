import { beginSavedWrite } from '@/orchestrators/project-sync.orchestrator';
import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { createEditorProblems } from '@/shared/runtime/editor-problems';
import { AppError, errorDiagnosticOf } from '@/shared/lib/errors';
import { useEditTargetDraftSession, type EditTargetDraftSession } from '@/app/composables/use-edit-target-draft-session';
import { useJointEditActions } from '@/app/composables/use-joint-edit-actions';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { observeSavedContent, sessionContentUpdate } from '@/orchestrators/project-sync.orchestrator';
import {
  jointWriteTargets,
  rebaseJointDraft,
  jointCsvProblems,
  createJointProblemFilter,
  jointSnapshotAffected,
  type JointIdentitySnapshot,
} from '@/domain/joint-edit';
import type {
  JointEditRoot,
  JointEditSnapshot,
  JointValue,
  JointEditWriteResult,
  WriteContent,
  DeepReadonly,
  FieldProblem,
  ProjectInvalidation,
} from '@/shared/types';
import { queryJointEdit } from '@/services/joint-edit.service';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';

import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';

import { createFsPathNormalizer, normalizeFsPath } from '@/shared/lib/paths';
import { stableDeepEqual } from '@/shared/lib/stable-compare';

export function useJointEditSession(
  options: {
    editableRecords?: (snapshot: JointEditSnapshot) => string[];
    afterBaseline?: (snapshot: JointEditSnapshot, receipt: JointEditWriteResult, previous: JointIdentitySnapshot) => Promise<void>;
    readSnapshot?: (root: JointEditRoot, signal?: AbortSignal) => Promise<DeepReadonly<JointEditSnapshot>>;
    onContentUpdate?: (root: JointEditRoot) => Promise<void>;
    validate?: Parameters<typeof useJointEditActions>[0];
    previewInputs?: Parameters<typeof useJointEditActions>[1];
    validationAffected?: (snapshot: JointEditSnapshot, invalidation: ProjectInvalidation) => boolean;
  } = {},
) {
  let finalCheck: { values: Record<string, JointValue>; issues: FieldProblem[] } | null = null;
  const saveProblems = shallowRef<readonly FieldProblem[]>([]);
  const dismissSaveProblems = () => {
    saveProblems.value = [];
  };
  const actions = useJointEditActions(
    options.validate &&
      (async (snapshot, values, signal, overrides, prepared) => {
        const issues = await options.validate!(snapshot, values, signal, overrides, prepared);
        finalCheck = { values: cloneQuerySnapshot(values), issues };
        return issues;
      }),
    options.previewInputs,
  );
  const commands = useSaveCommandStore();
  const reads = useQueryReadOwner();
  let overrideIntent: string[] = [];
  let overrideValues: Record<string, JointValue> | undefined;
  const editableKeys = (snapshot: JointEditSnapshot) => options.editableRecords?.(snapshot) ?? snapshot.records.map((record) => record.key);
  function valuesOf(snapshot: JointEditSnapshot) {
    const keys = new Set(editableKeys(snapshot));
    return Object.fromEntries(snapshot.records.filter((record) => keys.has(record.key)).map((record) => [record.key, record.value]));
  }
  type Meta = { snapshot: JointEditSnapshot; receipt: JointEditWriteResult | null; previous: JointIdentitySnapshot | null };
  const session: EditTargetDraftSession<Record<string, JointValue>, JointEditRoot, Meta> = useEditTargetDraftSession<
    Record<string, JointValue>,
    JointEditRoot,
    Meta
  >({
    emptyValue: {},
    beginSave: beginSavedWrite,
    savedContent: (snapshot) => ({ ...snapshot, meta: { ...snapshot.meta, receipt: null, previous: null } }),
    targetKey: (root) => JSON.stringify(root),
    load: async (root, signal) => {
      const snapshot = cloneQuerySnapshot<JointEditSnapshot>(await (options.readSnapshot ?? queryJointEdit)(root, signal));
      return {
        target: snapshot.root,
        value: valuesOf(snapshot),
        baseVersions: snapshot.baseVersions,
        meta: { snapshot, receipt: null, previous: null },
      };
    },
    mapSaveError: (error) => {
      if (!(error instanceof AppError && ['commit-field-inputs', 'joint-validation'].includes(error.action ?? '') && !error.issues)) {
        const pathKey = createFsPathNormalizer();
        const location = errorDiagnosticOf(error).location;
        const record = session.baselineSnapshot.value!.meta.snapshot.records.find(
          (record) =>
            record.target.kind === 'csv' &&
            record.target.rowKey === location?.rowKey &&
            pathKey(record.target.write.path) === pathKey(location?.path ?? ''),
        );
        const mapped =
          error instanceof AppError && error.issues
            ? error.issues.map((issue) => {
                const record = session.baselineSnapshot.value!.meta.snapshot.records.find(
                  (record) =>
                    pathKey(
                      record.source?.path ?? (record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path),
                    ) === pathKey(issue.location?.path ?? '') &&
                    (record.target.kind !== 'csv' || record.target.rowKey === issue.location?.rowKey),
                );
                return record && issue.location?.field ? { ...issue, path: JSON.stringify([record.key, issue.location.field]) } : issue;
              })
            : undefined;
        if (mapped) saveProblems.value = mapped;
        else problems.recordFailure(error, record && location?.field ? JSON.stringify([record.key, location.field]) : undefined);
      }
      return error;
    },
    confirmSave: (_root, submitted) => {
      if (!options.validate && jointCsvProblems(session.baselineSnapshot.value!.meta.snapshot, submitted).length)
        throw new AppError('请先修正关联文件中的字段错误', { action: 'joint-validation' });
      return true;
    },
    save: async (_root, values, _versions, _original, request) => {
      dismissSaveProblems();
      finalCheck = null;
      const baseline = session.baselineSnapshot.value!;
      const result = await actions.save(
        { baseline: baseline.meta.snapshot, values: overrideValues ? { ...values, ...overrideValues } : values },
        overrideIntent,
        request,
      );
      if (!result) return;
      const snapshot = result.content?.value;
      return {
        target: snapshot.root,
        value: valuesOf(snapshot),
        baseVersions: result.baseVersions,
        meta: {
          snapshot,
          receipt: result,
          previous: {
            bindings: baseline.meta.snapshot.bindings,
            // A description can leave the editable set while a prior undo entry still owns that row.
            records: baseline.meta.snapshot.records
              .filter(({ key, target }) => Object.hasOwn(values, key) || (target.kind === 'csv' && target.table === 'descriptions'))
              .map(({ key, target, composition, value }) => ({ key, target, composition, value: values[key] ?? value })),
          },
        },
        requestId: result.requestId,
      };
    },
    mapSavedDraft: (draft, before, after, submitted) =>
      rebaseJointDraft(
        draft,
        before.meta.snapshot,
        after.meta.snapshot,
        after.meta.receipt?.identityChanges ?? [],
        after.meta.receipt?.keyMap ?? [],
        submitted,
        after.value,
      ),
    acceptSaved: async (snapshot) => {
      if (finalCheck && stableDeepEqual(finalCheck.values, snapshot.value))
        checked.value = {
          snapshot: session.baselineSnapshot.value!.meta.snapshot,
          values: cloneQuerySnapshot(snapshot.value),
          issues: finalCheck.issues,
        };
      if (snapshot.meta.receipt && snapshot.meta.previous)
        await options.afterBaseline?.(snapshot.meta.snapshot, snapshot.meta.receipt, snapshot.meta.previous);
      checkProblems();
    },
  });
  const checked = shallowRef<{ snapshot: JointEditSnapshot; values: Record<string, JointValue>; issues: FieldProblem[] } | null>(null);
  const problems = createEditorProblems(
    session.inputs,
    () => {
      const snapshot = session.baselineSnapshot.value?.meta.snapshot;
      if (!snapshot) return [];
      return checked.value?.snapshot === snapshot && stableDeepEqual(checked.value.values, session.draftValue.value)
        ? checked.value.issues
        : jointCsvProblems(snapshot, session.draftValue.value);
    },
    Boolean(options.validate),
  );
  function refreshProblems() {
    dismissSaveProblems();
    problems.clearFailure();
    checkProblems();
  }
  function checkProblems() {
    reads.revoke('consumer', 'validation');
    const snapshot = session.baselineSnapshot.value?.meta.snapshot;
    if (!snapshot || !options.validate || session.savingStatus.value) return;
    if (checked.value?.snapshot === snapshot && stableDeepEqual(checked.value.values, session.draftValue.value)) return;
    const values = cloneQuerySnapshot(session.draftValue.value);
    reads.schedule('validation', () => {
      void reads.consume('validation', { root: snapshot.root, values }, (signal) => options.validate!(snapshot, values, signal), {
        ready: (issues) => {
          checked.value = { snapshot, values, issues };
        },
        error: (error) => problems.recordFailure(error),
      });
    });
  }
  watch([session.context, session.draftValue], refreshProblems);
  watch(session.savingStatus, checkProblems);
  const blocking = computed(() => {
    const snapshot = session.baselineSnapshot.value?.meta.snapshot;
    return snapshot && createJointProblemFilter(snapshot, session.draftValue.value);
  });
  const isBlocking = (issue: FieldProblem) => blocking.value?.(issue) ?? false;
  const unregister = commands.registerSaveParticipant({
    targetKey: session.currentTargetKey,
    modRoot: computed(() => session.currentTarget.value?.modRoot ?? null),
    saving: session.saving,
    waitForSave: session.waitForSave,
    editing: {
      label: '沉浸式编辑器',
      reveal: problems.requestFocus,
      targets: computed(() =>
        session.baselineSnapshot.value
          ? jointWriteTargets(session.baselineSnapshot.value.meta.snapshot, editableKeys(session.baselineSnapshot.value.meta.snapshot))
          : [],
      ),
      dirty: session.dirty,
      draftSession: session,
      save: async () => {
        const snapshot = await session.saveDraft();
        return snapshot ? { status: 'saved', receipt: snapshot.meta.receipt! } : { status: 'cancelled' };
      },
    },
  });
  const stopChanges = observeSavedContent(
    (change) => {
      const root = session.currentTarget.value;
      const update = sessionContentUpdate(change, root?.sessionId);
      if (!update) return undefined;
      if (!root || update.manifest.sessionId !== root.sessionId) return undefined;

      if (normalizeFsPath(update.manifest.modRoot) !== normalizeFsPath(root.modRoot)) return undefined;
      const receipt = change.reason === 'refresh' ? null : change.result;
      if (receipt && !session.acceptsSaveDelivery(root, receipt.requestId)) return undefined;
      const baseline = session.baselineSnapshot.value?.meta.snapshot;
      if (!baseline) return undefined;
      const contentAffected = jointSnapshotAffected(baseline, update.invalidation);
      if (!contentAffected && !options.validationAffected?.(baseline, update.invalidation)) return undefined;
      checked.value = null;
      refreshProblems();
      if (!contentAffected) return undefined;
      if (
        receipt?.identityChanges.some(
          (identity) => identity.after.kind === root.kind && identity.after.id === root.id && identity.before.id !== identity.after.id,
        )
      )
        return undefined;
      const content = receipt?.content as WriteContent<JointEditSnapshot> | null;
      if (content?.target.kind === 'joint' && stableDeepEqual(content.target.root, root)) {
        const snapshot = cloneQuerySnapshot(content.value);
        session.applyExternalForTarget(
          {
            target: snapshot.root,
            value: valuesOf(snapshot),
            baseVersions: receipt!.baseVersions,
            requestId: receipt!.requestId,
            meta: { snapshot, receipt: null, previous: null },
          },
          true,
        );
      } else if (update.invalidation.paths.length || update.invalidation.session) {
        return (options.onContentUpdate ? options.onContentUpdate(root) : session.refreshTarget(root, true)).then(() => {});
      }
      return undefined;
    },
    (sessionId) => {
      if (sessionId === session.currentTarget.value?.sessionId) session.clearTarget();
    },
  );
  async function open(root: JointEditRoot) {
    let opened = false;
    await reads.consume('open', root, (signal) => actions.open(root, signal), {
      ready: (snapshot) => {
        if (!snapshot) return;
        session.loadBaseForTarget({
          target: snapshot.root,
          value: valuesOf(snapshot),
          baseVersions: snapshot.baseVersions,
          meta: { snapshot, receipt: null, previous: null },
        });
        opened = true;
      },
    });
    return opened;
  }
  onScopeDispose(() => {
    stopChanges();
    unregister();
    dismissSaveProblems();
    session.dispose();
  });
  function createOverrides(keys: string[], values?: Record<string, JointValue>) {
    if (session.saving.value) return session.saveDraft();
    overrideIntent = [...keys];
    overrideValues = values;
    return session.saveDraft().finally(() => {
      overrideIntent = [];
      overrideValues = undefined;
    });
  }
  return {
    ...session,
    valuesOf,
    problems,
    saveProblems,
    dismissSaveProblems,
    isBlocking,
    open,
    createOverrides,
    handoffLocked: computed(() => false),
  };
}
