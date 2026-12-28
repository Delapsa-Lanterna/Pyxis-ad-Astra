import { observeSavedContent, sessionContentUpdate } from '@/orchestrators/project-sync.orchestrator';
import { computed, shallowRef, ref, watch, onScopeDispose } from 'vue';
import type { JointEditRoot, JointEditSnapshot, ResourceRef } from '@/shared/types';
import { queryJointCandidate, hasJointEditInvalidation } from '@/services/joint-edit.service';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';
import { projectWeaponPanel } from '@/domain/immersive/weapon/weapon-panel';
import { projectWingPanel } from '@/domain/immersive/wing/wing-panel';
import { projectShipPanel } from '@/domain/immersive/ship/ship-panel';
import { projectVariantPanel } from '@/domain/immersive/variant/variant-panel';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { useResourceMediaRegistry } from '@/app/composables/use-resource-media-registry';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { formatError, warningNotice } from '@/shared/lib/errors';
import { immersiveDisplayValues } from '@/domain/immersive/source-records';
import { jointSnapshotAffected } from '@/domain/joint-edit';

export async function readModuleCandidateIssue(root: JointEditRoot, id: string, signal: AbortSignal) {
  const candidate = await queryJointCandidate({ ...root, kind: 'variant', id }, signal);
  const record = candidate.records.find(
    (record) => record.target.kind === 'spec' && record.target.target.kind === 'variant' && record.target.target.id === id,
  );
  return {
    reason: !candidate.hull
      ? '找不到这份装配或它使用的船体。'
      : candidate.hull.hints.includes('MODULE')
        ? ''
        : '该船体的 Hints 提示中没有 MODULE。',
    source: record?.source?.path,
  };
}
export function useVariantCandidate(root: () => JointEditRoot, kind: () => 'weapons' | 'wings' | 'variants', id: () => string) {
  const snapshot = shallowRef<JointEditSnapshot | null>(null),
    errorText = ref(''),
    reads = useQueryReadOwner(),
    feedback = useAppFeedback();
  const values = computed(() => (snapshot.value ? immersiveDisplayValues(snapshot.value) : {}));
  const panel = computed(() =>
    snapshot.value
      ? kind() === 'variants'
        ? snapshot.value.hull
          ? projectShipPanel(snapshot.value, values.value, snapshot.value, projectVariantPanel(snapshot.value, values.value).variants[0])
          : null
        : kind() === 'weapons'
          ? projectWeaponPanel(snapshot.value, values.value)
          : projectWingPanel(snapshot.value, values.value)
      : null,
  );
  const stats = computed(() =>
    panel.value?.kind === 'weapon'
      ? [...panel.value.primary, ...panel.value.ancillary]
      : panel.value?.kind === 'wing'
        ? panel.value.technical
        : (panel.value?.combat ?? []),
  );
  const media = useResourceMediaRegistry({
    onError: (error, context) => feedback.error(error, undefined, context),
    onFailures: (items, context) => {
      const missing = items.filter((resource) => resource.ownerId !== 'damage-type');
      if (missing.length)
        feedback.warning(
          warningNotice('有 ' + missing.length + ' 张预览图片无法读取', 'resource.not_found', JSON.stringify(missing)),
          context,
        );
    },
  });
  const mediaUrl = (resource: ResourceRef | null | undefined) => media.dataUrl(root().sessionId, resource) ?? '';
  function load(required = false) {
    snapshot.value = null;
    errorText.value = '';
    media.clear();
    if (!id()) {
      reads.revoke();
      return;
    }
    const target: JointEditRoot = { ...root(), kind: kind() === 'weapons' ? 'weapon' : kind() === 'wings' ? 'wing' : 'variant', id: id() };
    return reads.consume('detail', target, (signal) => queryJointCandidate(target, signal), {
      ready: (value) => {
        snapshot.value = cloneQuerySnapshot<JointEditSnapshot>(value);
      },
      error: (error) => {
        errorText.value = formatError(error);

        if (required) throw error;
      },
    });
  }
  watch(
    () => JSON.stringify([id(), kind(), root()]),
    () => {
      void load();
    },
    { immediate: true },
  );
  onScopeDispose(
    observeSavedContent(
      (event) => {
        const update = sessionContentUpdate(event, root().sessionId);
        if (!update) return undefined;
        if (
          update.manifest.sessionId !== root().sessionId ||
          (snapshot.value ? !jointSnapshotAffected(snapshot.value, update.invalidation) : !hasJointEditInvalidation(update.invalidation))
        )
          return undefined;
        if (id()) return load(true);
        return undefined;
      },
      (sessionId) => {
        if (sessionId !== root().sessionId) return;
        reads.revoke('session');
        snapshot.value = null;
        media.clear();
      },
    ),
  );
  watch(panel, (value) => {
    void media.replaceCollection(
      root().sessionId,
      'detail',
      value?.kind === 'weapon'
        ? [
            ...value.iconLayers.map((layer) => layer.resource),
            ...(value.loadedMissile ? [value.loadedMissile.resource] : []),
            ...(value.damageIcon ? [value.damageIcon] : []),
          ]
        : value?.sprite
          ? [value.sprite]
          : [],
    );
  });
  return { snapshot, errorText, values, panel, stats, mediaUrl };
}
