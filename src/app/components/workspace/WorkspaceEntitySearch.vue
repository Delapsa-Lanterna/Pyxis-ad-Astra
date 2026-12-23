<template>
  <LocationDialog
    v-model:search="search"
    title="定位实体"
    label="查找实体"
    placeholder="输入名称、ID、类别或 Mod 名称"
    :status="status"
    :matches="matches"
    :match-key="matchKey"
    :match-title="matchTitle"
    @close="emit('close')"
    @locate="emit('locate', $event)"
  >
    <template v-if="failed.size" #action><n-button size="tiny" @click="retry">重试</n-button></template>
    <template #default="{ match }">
      {{ match.category }} · {{ match.entry.name || match.entry.id }}
      <code v-if="match.entry.name" class="ui-code"> · {{ match.entry.id }}</code>
      <span class="ui-text-note"> · {{ match.mod.displayName }}</span>
    </template>
  </LocationDialog>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import LocationDialog from '@/app/components/editors/common/LocationDialog.vue';
import { useWorkspaceEntitySearch } from '@/app/composables/use-workspace-entity-search';
import type { WorkspaceSearchMatch } from '@/domain/workspace/entity-locations';

const emit = defineEmits<{ close: []; locate: [match: WorkspaceSearchMatch] }>();
const { search, matches, pending, failed, projects, retry } = useWorkspaceEntitySearch();
const status = computed(() => {
  if (!projects.value.length) return '请先打开 Mod';
  const count = projects.value.length + ' 个项目，' + matches.value.length + ' 项结果';
  if (pending.size) return count + '，正在读取 ' + pending.size + ' 个项目';
  if (failed.size) return count + '，' + failed.size + ' 个项目读取失败';
  return count;
});
function matchKey({ sessionId, entry }: WorkspaceSearchMatch) {
  return JSON.stringify(entry.kind === 'table' ? [sessionId, entry.table, entry.rowKey] : [sessionId, entry.kind, entry.id]);
}
function matchTitle(match: WorkspaceSearchMatch) {
  return [match.mod.displayName, match.category, match.entry.name, match.entry.id].filter(Boolean).join(' · ');
}
</script>
