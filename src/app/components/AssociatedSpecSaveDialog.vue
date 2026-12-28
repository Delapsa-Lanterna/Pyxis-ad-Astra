<template>
  <div class="associated-save-dialog dialog-body">
    <p>勾选保存 CSV 时要一起处理的规格文件。</p>
    <div v-for="{ candidate, weaponCreate } in items" :key="candidate.key" class="associated-save-item dialog-body">
      <n-checkbox :checked="selectedKeys.has(candidate.key)" @update:checked="emit('select', candidate.key, $event)">{{
        candidate.label
      }}</n-checkbox>
      <template v-if="candidate.preparation">
        <template v-if="candidate.change.action === 'delete'">
          <p>
            <code class="ui-code">{{ candidate.preparation.target.write.path }}</code>
          </p>
        </template>
        <template v-else>
          <p>目标文件</p>
          <p>
            <code class="ui-code">{{ candidate.preparation.destination.location.path }}</code>
          </p>
          <p v-if="candidate.preparation.destination.version.fingerprint && candidate.preparation.destination.problem">
            {{ candidate.preparation.destination.problem }}
          </p>
          <p v-if="resolutionOptions(candidate).length > 1">处理方式</p>
          <n-select
            v-if="resolutionOptions(candidate).length > 1"
            :value="candidate.mode"
            :disabled="!selectedKeys.has(candidate.key)"
            :options="resolutionOptions(candidate)"
            aria-label="处理方式"
            @update:value="setMode(candidate.key, $event)"
          />
          <p
            v-if="
              candidate.mode !== 'read' && candidate.preparation.original?.version.fingerprint && !candidate.preparation.original.problem
            "
          >
            原文件<br /><code class="ui-code">{{ candidate.preparation.original.location.path }}</code>
          </p>
          <p v-if="candidate.preparation.original?.problem">
            <code class="ui-code">{{ candidate.preparation.original.location.path }}</code><br />{{
              candidate.preparation.original.problem
            }}
          </p>
          <p v-if="selectedKeys.has(candidate.key)">
            {{
              candidate.mode === 'read'
                ? '保留目标文件的现有内容。'
                : candidate.preparation.original?.version.fingerprint && !candidate.preparation.original.problem
                  ? '沿用原文件的内容，并更新 ID。'
                  : '用默认模板生成内容。'
            }}
          </p>
          <p v-if="selectedKeys.has(candidate.key) && candidate.mode !== 'read' && candidate.preparation.destination.version.fingerprint">
            这会覆盖目标文件的现有内容。
          </p>
          <p v-if="selectedKeys.has(candidate.key) && removesOriginal(candidate)">
            保存时会删除原文件<br /><code class="ui-code">{{ candidate.preparation.original!.location.path }}</code>
          </p>
        </template>
      </template>
      <template v-if="weaponCreate">
        <p>武器类型</p>
        <n-select
          :value="weaponCreate.specClass"
          :options="weaponOptions"
          aria-label="武器类型"
          :disabled="!selectedKeys.has(candidate.key)"
          @update:value="setWeaponClass(candidate.key, $event)"
        />
      </template>
    </div>
    <p v-if="selectedKeys.size">已选 {{ selectedKeys.size }} 项。保存后，这些修改可以和表格一起撤销。</p>
    <p v-else>只保存 CSV，保留现有规格文件。</p>
  </div>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import { WEAPON_SPEC_CLASSES } from '@/domain/entity-write/spec-construction';
import type { AssociatedSpecCandidate } from '@/domain/csv-editor/associated-spec-candidates';
import type { WeaponSpecClass } from '@/shared/types';
import { normalizeFsPath } from '@/shared/lib/paths';

const props = defineProps<{ candidates: AssociatedSpecCandidate[]; selectedKeys: Set<string> }>();
const emit = defineEmits<{ select: [key: string, checked: boolean]; 'update:candidates': [candidates: AssociatedSpecCandidate[]] }>();
const weaponOptions = WEAPON_SPEC_CLASSES.map((value) => ({ label: value === 'projectile' ? '弹体武器' : '光束武器', value }));
const items = computed(() =>
  props.candidates.map((candidate) => ({
    candidate,
    weaponCreate:
      candidate.change.action !== 'delete' &&
      candidate.change.create.kind === 'weapon' &&
      candidate.mode !== 'read' &&
      !(candidate.preparation?.original?.version.fingerprint && !candidate.preparation.original.problem)
        ? candidate.change.create
        : null,
  })),
);
function resolutionOptions(candidate: AssociatedSpecCandidate) {
  const prepared = candidate.preparation!;
  const options = [
    {
      label: prepared.original?.version.fingerprint && !prepared.original.problem ? '使用原文件的内容' : '使用默认模板',
      value: 'overwrite',
    },
  ];
  if (prepared.destination.version.fingerprint && !prepared.destination.problem)
    options.unshift({ label: '保留目标文件的内容', value: 'read' });
  return options;
}
function removesOriginal(candidate: AssociatedSpecCandidate) {
  const original = candidate.preparation!.original;
  return (
    candidate.change.action === 'rename' &&
    original?.location.source === 'mod' &&
    original.version.fingerprint &&
    normalizeFsPath(original.location.path) !== normalizeFsPath(candidate.preparation!.destination.location.path)
  );
}
function setMode(key: string, mode: 'read' | 'overwrite') {
  emit(
    'update:candidates',
    props.candidates.map((candidate) => (candidate.key === key ? { ...candidate, mode } : candidate)),
  );
}
function setWeaponClass(key: string, specClass: WeaponSpecClass) {
  emit(
    'update:candidates',
    props.candidates.map((candidate) =>
      candidate.key === key && candidate.change.action !== 'delete' && candidate.change.create.kind === 'weapon'
        ? { ...candidate, change: { ...candidate.change, create: { ...candidate.change.create, specClass } } }
        : candidate,
    ),
  );
}
</script>
