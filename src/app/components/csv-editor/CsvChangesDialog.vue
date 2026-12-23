<template>
  <LocationDialog
    v-model:search="search"
    :title="MODULE_LABELS[state.table] + '表格修改'"
    label="查找表格修改"
    placeholder="输入 ID、字段名称、键、原值或新值"
    :matches="matches"
    :status="matches.length + ' / ' + changes.length + ' 项修改'"
    :match-key="(item) => JSON.stringify([item.kind, item.rowKey, item.column])"
    :match-title="description"
    @close="emit('close')"
    @locate="locate"
  >
    <template #filters>
      <div class="action-group">
        <n-button
          v-for="kind of filters"
          :key="kind"
          size="tiny"
          :aria-pressed="scope === kind"
          :type="scope === kind ? 'primary' : 'default'"
          @click="scope = kind"
          >{{ kind }}</n-button
        >
      </div>
    </template>
    <template #action="{ match }">
      <span v-if="match">{{ match.kind === '删除' ? '已删除，显示原行内容' : '方向键选择，Enter 定位到表格' }}</span>
    </template>
    <template #default="{ match }">
      {{ match.kind === '删除' ? '原' : '' }}第 {{ match.position }} 行 · {{ match.identity }} · {{ match.label }}
      <code v-if="match.kind === '修改' || match.kind === '行序'" class="ui-code">
        · {{ match.before || '空白' }} → {{ match.after || '空白' }}</code
      >
    </template>
    <template #details="{ match }">
      <div class="ui-content-scroll">
        <p class="ui-code dialog-text">{{ description(match) }}</p>
      </div>
    </template>
  </LocationDialog>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import LocationDialog from '@/app/components/editors/common/LocationDialog.vue';
import { csvChanges, type CsvChange } from '@/domain/csv-editor/csv-changes';
import { MODULE_LABELS } from '@/shared/lib/starsector';
import type { CsvTableState } from '@/shared/types';

const props = defineProps<{ state: CsvTableState }>();
const emit = defineEmits<{ close: []; locate: [rowKey: string, column?: string] }>();
const search = ref('');
const filters = ['全部', '修改', '新增', '删除', '行序'] as const;
const scope = ref<(typeof filters)[number]>('全部');
const changes = computed(() => csvChanges(props.state));
const matches = computed(() => {
  const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return changes.value.filter(
    (change) =>
      (scope.value === '全部' || scope.value === change.kind) &&
      terms.every((term) =>
        [change.identity, change.column, change.label, change.before, change.after].some((value) => value?.toLowerCase().includes(term)),
      ),
  );
});
function description(change: CsvChange) {
  if (change.kind === '删除') return change.before;
  if (change.kind === '新增') return change.after;
  if (change.kind === '行序') return '原第 ' + change.before + ' 行 → 现第 ' + change.after + ' 行';
  return [change.column, '原值  ' + JSON.stringify(change.before), '现值  ' + JSON.stringify(change.after)].join('\n');
}
function locate(change: CsvChange) {
  if (change.kind !== '删除') emit('locate', change.rowKey, change.column);
}
</script>
