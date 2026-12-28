import { dialogBody, dialogFiles, dialogGroup } from '@/shared/ui/dialog-content';
import { ref, watch } from 'vue';
import { isExternalSource } from '@/shared/lib/resource-ref';
import type { RowData } from '@/shared/types';
import type { ImmersiveEditorRuntime } from '../use-immersive-editor-runtime';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { deepClone } from '@/shared/lib/starsector';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { AppError } from '@/shared/lib/errors';
import { isRowData } from '@/shared/lib/row-data';
import { jointEffectiveObject, transformJointRecord } from '@/domain/joint-edit';
import { variantOrder } from '@/domain/joint-variant';
import {
  variantBranchKeys,
  stripVariant,
  equipVariantWeapon,
  variantWeaponSlots,
  weaponEquipIncompatibility,
} from '@/domain/immersive/variant/variant-actions';
import { queryJointVariantCatalog } from '@/services/joint-edit.service';
import { readModuleCandidateIssue } from './use-variant-candidate';
import { variantModuleEntries } from '@/shared/lib/starsector/variant-modules';

export function useImmersiveVariantEditor(runtime: ImmersiveEditorRuntime) {
  const { joint, snapshot, displaySnapshot, history, reads, createOverrides, dismissStat } = runtime;
  const feedback = useAppFeedback();
  const variantActionPending = ref(false);
  async function commitVariantInputs(): Promise<boolean> {
    const target = joint.currentTarget.value,
      admitted = joint.inputs.captureContext();
    try {
      return (await joint.inputs.commit()) !== false && runtime.isActive() && admitted() && joint.currentTarget.value === target;
    } catch (error) {
      feedback.error(error, '无法应用输入的装配数值');
      return false;
    }
  }

  async function updateVariant(key: string, transform: (data: Readonly<RowData>) => RowData): Promise<boolean> {
    return updateVariants([{ key, transform }]);
  }

  async function updateVariants(changes: readonly { key: string; transform: (data: Readonly<RowData>) => RowData }[]): Promise<boolean> {
    const target = joint.currentTarget.value;
    const admitted = joint.inputs.captureContext();
    try {
      if (!(await commitVariantInputs()) || !runtime.isActive() || !admitted() || joint.currentTarget.value !== target) return false;
      const core = changes.filter((change) =>
        isExternalSource(snapshot.value!.records.find((record) => record.key === change.key)!.source?.source),
      );
      if (core.length) {
        await createOverrides(core.map((change) => change.key));
        return false;
      }
      applyVariantActions(changes);
      return true;
    } catch (error) {
      feedback.error(error, '修改装配失败');
      return false;
    }
  }

  function applyVariantAction(key: string, transform: (data: Readonly<RowData>) => RowData) {
    applyVariantActions([{ key, transform }]);
  }

  function applyVariantActions(changes: readonly { key: string; transform: (data: Readonly<RowData>) => RowData }[]) {
    const before = deepClone(joint.draftValue.value);
    const after = { ...before };
    for (const { key, transform } of changes) {
      const edit = transformJointRecord(snapshot.value!, before, key, transform);
      if (edit.notice) feedback.info(edit.notice);
      after[key] = edit.value;
    }
    joint.setDraft(after);
    history.push(before, after);
  }

  function cancelVariantAction() {
    reads.revoke('consumer', 'variant-action');
    variantActionPending.value = false;
  }

  async function installVariantWeapon(key: string, slotId: string, id: string, inputCommitted = false): Promise<boolean> {
    if (variantActionPending.value) return false;
    const target = joint.currentTarget.value!;
    variantActionPending.value = true;
    let applied = false;
    await reads.consume(
      'variant-action',
      { target, key, slotId, id },
      async (signal) => {
        if (
          (!inputCommitted && (!(await joint.waitForSave()) || !(await commitVariantInputs()))) ||
          signal.aborted ||
          !runtime.isActive() ||
          joint.currentTarget.value !== target
        )
          return null;
        const captured = snapshot.value!,
          graph = displaySnapshot.value!;
        const hull = graph.variants[key]!;
        if (Object.hasOwn(hull.builtInWeapons, slotId)) return null;
        const record = captured.records.find((record) => record.key === key)!;
        if (isExternalSource(record.source?.source)) {
          if (inputCommitted && joint.saving.value) return null;
          await createOverrides([key]);
          return null;
        }
        const slot = variantWeaponSlots(hull).get(slotId)!;
        const before = deepClone(joint.draftValue.value),
          admitted = joint.inputs.captureContext();
        const current = () =>
          !signal.aborted &&
          runtime.isActive() &&
          admitted() &&
          joint.currentTarget.value === target &&
          snapshot.value === captured &&
          !joint.inputs.dirty.value &&
          stableDeepEqual(before, joint.draftValue.value) &&
          !Object.hasOwn(displaySnapshot.value!.variants[key]!.builtInWeapons, slotId);
        if (id) {
          const catalog = await queryJointVariantCatalog(target, 'weapons', signal);
          if (!current()) return null;
          const entry = catalog.catalog.entries.find((entry) => entry.id === id);
          const spec = entry && isRowData(entry.spec) ? entry.spec : null;
          const reason = !entry
            ? `武器表中找不到 ${id}。`
            : !spec
              ? `找不到武器 ${id} 的规格文件。`
              : weaponEquipIncompatibility(slot, isRowData(entry.data) ? entry.data : {}, spec);
          if (reason) {
            const choice = await feedback.choose({
              title: '仍然安装此武器？',
              content: () =>
                dialogBody(
                  `装配 ${jointEffectiveObject(captured, before, key).variantId} 的槽位 ${slotId}：${hull.weapons[slotId] || '空槽位'} → ${entry?.label && entry.label !== id ? entry.label + ' (' + id + ')' : id}。`,
                  '槽位：' + String(slot.size) + '，' + String(slot.type) + '。',
                  ...reason.split('；'),
                  ...(entry ? ['文件：', dialogFiles([entry.specSource?.path ?? entry.source.path])] : []),
                ),
              choices: [{ label: '仍然安装', value: 'install', type: 'warning' }],
              cancelText: '返回选择',
            });
            if (choice !== 'install' || !current()) return null;
            const latest = await queryJointVariantCatalog(target, 'weapons', signal);
            if (
              !current() ||
              !stableDeepEqual(
                entry,
                latest.catalog.entries.find((entry) => entry.id === id),
              )
            )
              return null;
          }
        }
        return current() ? [{ key, transform: (data: Readonly<RowData>) => equipVariantWeapon(data, slotId, id) }] : null;
      },
      {
        ready: (changes) => {
          if (changes) {
            applyVariantActions(changes);
            applied = true;
          }
        },
        error: (error) => feedback.error(error, '安装武器失败'),
        settled: () => {
          variantActionPending.value = false;
        },
      },
    );
    return applied;
  }

  async function installVariantModule(key: string, slotId: string, id: string, manual = false): Promise<boolean> {
    if (variantActionPending.value || runtime.referenceChanging.value) return false;
    variantActionPending.value = true;
    let accepted = false;
    const target = joint.currentTarget.value!;
    const targetKey = joint.currentTargetKey.value;
    await reads.consume(
      'variant-action',
      { target, key, slotId, id },
      async (signal) => {
        if ((!manual && (!(await joint.waitForSave()) || !(await commitVariantInputs()))) || signal.aborted || !runtime.isActive())
          return false;
        const before = deepClone(joint.draftValue.value),
          captured = snapshot.value,
          admitted = joint.inputs.captureContext();
        const current = () =>
          !signal.aborted &&
          runtime.isActive() &&
          admitted() &&
          joint.currentTarget.value === target &&
          snapshot.value === captured &&
          stableDeepEqual(before, joint.draftValue.value) &&
          !joint.inputs.dirty.value;
        const currentVariant = jointEffectiveObject(captured!, before, key);
        const moduleOrder = variantOrder(
          captured!.records.find((r) => r.key === key),
          'modules',
          currentVariant.modules,
        );
        if (manual && id) {
          const candidate = await readModuleCandidateIssue(target, id, signal);
          if (!current()) return false;
          if (candidate.reason) {
            const currentId = variantModuleEntries(currentVariant.modules, moduleOrder).find(([slot]) => slot === slotId)?.[1];
            const choice = await feedback.choose({
              title: '仍然采用此模块？',
              content: () =>
                dialogBody(
                  `将装配 ${currentVariant.variantId} 的模块槽位 ${slotId} 从 ${currentId || '空槽位'} 换为 ${id}。`,
                  candidate.reason!,
                  ...(candidate.source ? ['文件：', dialogFiles([candidate.source])] : []),
                ),
              choices: [{ label: '仍然采用', value: 'install', type: 'warning' }],
              cancelText: '返回选择',
            });
            if (choice !== 'install' || !current()) return false;
          }
        }
        if (!current() || Object.hasOwn(displaySnapshot.value!.variants[key]!.builtInWeapons, slotId)) return false;
        const switched = await runtime.switchReference(
          [
            {
              field: {
                id: key + '/module/' + slotId,
                recordKey: key,
                moduleSlot: slotId,
                moduleOrder,
                handoff: true,
                schema: { key: 'modules', label: '模块装配', type: 'string' },
              },
              update: { kind: 'set', value: id },
            },
          ],
          manual,
        );
        return (
          switched === true &&
          runtime.isActive() &&
          joint.currentTargetKey.value === targetKey &&
          (variantModuleEntries(jointEffectiveObject(snapshot.value!, joint.draftValue.value, key).modules, moduleOrder).find(
            ([slot]) => slot === slotId,
          )?.[1] ?? '') === id
        );
      },
      {
        ready: (value) => {
          accepted = value;
        },
        error: (error) => feedback.error(error, '切换模块装配失败'),
        settled: () => {
          variantActionPending.value = false;
        },
      },
    );
    return accepted;
  }

  async function stripVariantBranch(key: string, editSystemSlots = false): Promise<boolean> {
    if (variantActionPending.value) return false;
    const target = joint.currentTargetKey.value;
    variantActionPending.value = true;
    let applied = false;
    await reads.consume(
      'variant-action',
      { target, key },
      async (signal) => {
        if (
          !(await joint.waitForSave()) ||
          !(await commitVariantInputs()) ||
          signal.aborted ||
          !runtime.isActive() ||
          joint.currentTargetKey.value !== target
        )
          return null;
        let graph = displaySnapshot.value!;
        let keys = variantBranchKeys(graph, joint.draftValue.value, key);
        const core = keys.filter((key) => isExternalSource(graph.records.find((record) => record.key === key)!.source?.source));
        if (core.length) {
          if (!(await joint.createOverrides(core)) || signal.aborted || !runtime.isActive() || joint.currentTargetKey.value !== target)
            return null;
          graph = snapshot.value!;
          keys = variantBranchKeys(graph, joint.draftValue.value, key);
        }
        const before = deepClone(joint.draftValue.value),
          admitted = joint.inputs.captureContext(),
          captured = snapshot.value;
        const missing = keys.find((key) => !graph.variants[key]);
        if (missing) throw new AppError('找不到这份装配使用的船体：' + missing, { action: 'strip-variant' });
        const choice = await feedback.choose({
          title: keys.length === 1 ? '清空这个装配？' : '清空这 ' + keys.length + ' 个装配？',
          content: () =>
            dialogBody(
              '清空以下装配的可编辑武器、战机联队、普通／永久／S 插件及幅能分配：',
              ...(!editSystemSlots ? ['保留 SYSTEM 槽位上的武器和分组。'] : []),
              ...keys.map((key) => {
                const record = graph.records.find((record) => record.key === key)!;
                return dialogGroup(
                  String(jointEffectiveObject(graph, before, key).variantId),
                  dialogFiles([record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path]),
                  ...(record.referencedBy.length > 1 ? ['以下内容也使用了这份装配：', dialogFiles(record.referencedBy)] : []),
                );
              }),
              '撤销一次即可恢复这次清空的全部内容。保存后才会写入文件。',
            ),
          choices: [{ label: keys.length === 1 ? '清空装配' : '清空这些装配', value: 'strip', type: 'warning' }],
          cancelText: '返回编辑',
        });
        if (
          signal.aborted ||
          choice !== 'strip' ||
          !runtime.isActive() ||
          !admitted() ||
          joint.currentTargetKey.value !== target ||
          snapshot.value !== captured ||
          !stableDeepEqual(before, joint.draftValue.value) ||
          joint.inputs.dirty.value
        )
          return null;
        return keys.map((key) => ({
          key,
          transform: (data: Readonly<RowData>) => stripVariant(data, graph.variants[key]!, editSystemSlots),
        }));
      },
      {
        ready: (changes) => {
          if (changes) {
            applyVariantActions(changes);
            dismissStat();
            applied = true;
          }
        },
        error: (error) => feedback.error(error, '清空装配失败'),
        settled: () => {
          variantActionPending.value = false;
        },
      },
    );
    return applied;
  }
  watch(joint.currentTargetKey, cancelVariantAction);
  return {
    ...runtime,
    variantActionPending,
    commitVariantInputs,
    updateVariant,
    updateVariants,
    applyVariantAction,
    applyVariantActions,
    cancelVariantAction,
    installVariantWeapon,
    installVariantModule,
    stripVariantBranch,
  };
}
