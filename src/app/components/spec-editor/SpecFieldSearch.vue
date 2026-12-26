<template>
  <n-button title="查找字段 (Ctrl+F)" @click="open">查找字段</n-button>
  <n-button
    v-if="navigation.openCode"
    aria-label="在代码编辑器中打开"
    title="在代码编辑器中打开当前字段的原文"
    @pointerdown.left.prevent
    @click="navigation.openCode"
    >原文</n-button
  >
  <LocationDialog
    v-if="shown"
    v-model:search="search"
    title="查找字段"
    label="查找规格字段"
    placeholder="输入字段名称、键、分组或说明"
    :matches="matches"
    :match-key="(field) => field.section + '-' + field.path"
    :match-title="(field) => [field.title, field.label, field.path, field.description].filter(Boolean).join(' · ')"
    :status="matches.length + ' 项结果'"
    @close="shown = false"
    @locate="locate"
  >
    <template #filters>
      <div class="action-group">
        <n-button
          v-for="filter of filters"
          :key="filter.key"
          size="tiny"
          :aria-pressed="scope === filter.key"
          :type="scope === filter.key ? 'primary' : 'default'"
          @click="scope = filter.key"
          >{{ filter.title }}</n-button
        >
      </div>
    </template>
    <template #default="{ match }">
      {{ match.title }} · {{ match.label }} · <code class="ui-code">{{ match.path }}</code>
      <span v-if="match.modified" class="ui-text-note"> · 已修改</span>
      <span v-if="match.problem" class="ui-text-note"> · 有问题</span>
    </template>
  </LocationDialog>
</template>
<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import LocationDialog from '@/app/components/editors/common/LocationDialog.vue';
import { specFieldNavigationKey } from '@/app/composables/spec-editor/use-spec-problem-navigation';
import { specSchemaContext } from '@/app/composables/spec-editor/spec-schema-context';
import { specProblemsKey } from '@/app/composables/spec-editor/use-spec-problems';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { fieldLocationState, fieldPathParents, type SpecFieldLocation } from '@/domain/spec-editor/spec-fields';
import { isRowData } from '@/shared/lib/row-data';
import { useSettingsStore } from '@/stores/settings.store';

const navigation = inject(specFieldNavigationKey)!;
const schema = inject(specSchemaContext, null);
const problems = inject(specProblemsKey, null);
const settings = useSettingsStore();
const filters = [
  { key: 'all', title: '全部' },
  { key: 'modified', title: '已修改' },
  { key: 'problem', title: '有问题' },
  { key: 'defined', title: '本地定义' },
] as const;
const shown = ref(false),
  search = ref(''),
  scope = ref<(typeof filters)[number]['key']>('all');
const locations = computed(() => {
  const local = schema?.value?.document?.projection;
  const value = isRowData(local) ? local : {};
  const baseline = schema?.value?.baseline ?? value;
  const pending = fieldPathParents(problems?.inputs.pending.value.flatMap((item) => (item.path ? [item.path] : [])) ?? []);
  const issues = fieldPathParents(
    problems?.issues.value
      .filter((issue) => issue.severity === 'error' || !settings.ignoreEditorWarnings)
      .map((issue) => issue.location?.field ?? issue.path) ?? [],
  );
  return navigation.locations().map((field) => ({ ...field, ...fieldLocationState(field.path, value, baseline, pending, issues) }));
});
const matches = computed(() => {
  const query = search.value.trim().toLowerCase().split(/\s+/);
  return locations.value.filter(
    (item) =>
      (scope.value === 'all' || item[scope.value]) &&
      query.every((term) => [item.title, item.label, item.path, item.description].some((part) => part?.toLowerCase().includes(term))),
  );
});
function open() {
  search.value = '';
  scope.value = 'all';
  shown.value = true;
}
function locate(field: SpecFieldLocation) {
  shown.value = false;
  navigation.locate(field);
}
useWindowShortcuts({ commands: { find: open } });
</script>
