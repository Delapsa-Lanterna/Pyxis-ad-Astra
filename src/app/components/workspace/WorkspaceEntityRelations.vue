<template>
  <LocationDialog
    v-model:search="search"
    title="关联与使用位置"
    label="筛选关联与使用位置"
    placeholder="输入 ID、字段、槽位或 Mod 名称"
    :status="summary"
    :matches="matches"
    :match-key="key"
    :match-title="details"
    @close="emit('close')"
    @locate="open"
  >
    <template #filters>
      <div class="ui-text-small ui-text-wrap">
        <strong>{{ result?.current.record.name || subject.entry.name || '当前对象' }}</strong>
        <code class="ui-code"> · {{ result?.current.record.id || subject.entry.id }}</code>
        <span class="ui-text-muted" v-if="result"> · {{ result.current.project.name }}{{ result.current.draft ? ' · 草稿' : '' }}</span>
      </div>
      <div v-if="result" class="action-group">
        <n-button
          v-for="tab in tabs"
          :key="tab.value"
          size="tiny"
          :aria-pressed="filter === tab.value"
          :type="filter === tab.value ? 'primary' : 'default'"
          @click="filter = tab.value"
          >{{ tab.label }} {{ tab.count }}</n-button
        >
      </div>
    </template>
    <template #action>
      <n-button v-if="failed" size="tiny" @click="retry">重试</n-button>
      <n-button v-else-if="back" size="tiny" @click="emit('close')">返回搜索</n-button>
      <span v-else-if="matches.length">Enter 打开</span>
    </template>
    <template #default="{ match }">
      {{ direction(match) }} · {{ match.missing ? match.use!.id : match.location.record.name || match.location.record.id }}
      <span class="ui-text-note"> · {{ match.use?.path || category(match.location) }} · {{ match.location.project.name }}</span>
    </template>
    <template #details="{ match }">
      <div class="dialog-group ui-text-small ui-text-wrap">
        <div>{{ details(match) }}</div>
        <div class="ui-text-path ui-text-muted">{{ sourcePath(match) }}</div>
        <div class="action-group">
          <n-button size="small" type="primary" @click="open(match)">{{
            match.direction === 'usage' || match.missing ? '定位使用位置' : match.direction === 'pair' ? '打开配套记录' : '打开引用对象'
          }}</n-button>
          <n-button v-if="match.author && !match.missing" size="small" @click="emit('locate', match.author, match.use!.path)"
            >定位使用位置</n-button
          >
        </div>
      </div>
    </template>
  </LocationDialog>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import LocationDialog from '@/app/components/editors/common/LocationDialog.vue';
import { useWorkspaceEntityRelations } from '@/app/composables/use-workspace-entity-relations';
import { type EntityRelation, type RecordLocation, recordKey } from '@/domain/workspace/entity-relations';
import type { CsvTableKey, RelationSubject } from '@/shared/types';
import { relativePathFromRoot } from '@/shared/lib/paths';
import { MODULE_LABELS } from '@/shared/lib/starsector';
import { useProjectStore } from '@/stores/project.store';

const props = defineProps<{ subject: RelationSubject; back: boolean }>();
const emit = defineEmits<{ close: []; locate: [location: RecordLocation, field?: string] }>();
const projects = useProjectStore();
const { result, status, failed, retry } = useWorkspaceEntityRelations(() => props.subject);
const search = ref('');
const filter = ref<'all' | EntityRelation['direction']>('all');
const labels = { all: '全部', usage: '使用位置', reference: '引用对象', pair: '配套记录' };
const tabs = computed(() => {
  const links = result.value?.links ?? [];
  return (['all', 'usage', 'reference', 'pair'] as const).map((value) => ({
    value,
    label: labels[value],
    count: value === 'all' ? links.length : links.filter((item) => item.direction === value).length,
  }));
});
const matches = computed(() => {
  const query = search.value.trim().toLowerCase().split(/\s+/);
  return (result.value?.links ?? []).filter((item) => {
    if (filter.value !== 'all' && item.direction !== filter.value) return false;
    if (!search.value.trim()) return true;
    const text = (details(item) + ' ' + sourcePath(item)).toLowerCase();
    return query.every((term) => text.includes(term));
  });
});
const summary = computed(
  () =>
    status.value ||
    (!result.value
      ? '对象已变更，请重新查找'
      : !result.value.links.length
        ? '未找到配套记录或直接引用'
        : matches.value.length
          ? '已加载项目 · ' + matches.value.length + ' 项结果'
          : '没有匹配项'),
);
function category({ record }: RecordLocation) {
  return record.kind === 'table'
    ? MODULE_LABELS[record.table]
    : {
        ship: '船体规格',
        weapon: '武器规格',
        system: '系统规格',
        skill: '技能规格',
        variant: '装配',
        skin: '舰船皮肤',
        faction: '势力',
        projectile: '弹体',
      }[record.entityKind];
}
function direction(match: EntityRelation) {
  return match.missing ? '未找到' : match.previous ? '原 ID' : labels[match.direction];
}
function tablePath(sessionId: string, table: CsvTableKey) {
  const target = projects.tableWriteTargets.find((item) => item.sessionId === sessionId && item.table === table)!;
  return relativePathFromRoot(target.modRoot, target.path);
}
function sourcePath(match: EntityRelation) {
  const { project, record } = match.author ?? match.location;
  const path = record.kind === 'file' ? record.relPath : tablePath(project.sessionId, record.table);
  return [project.name, path, match.use?.path].filter(Boolean).join(' · ');
}
function details(match: EntityRelation) {
  const { record, project, draft } = match.location;
  return [
    direction(match),
    category(match.location),
    record.name === record.id ? null : record.name,
    record.id,
    project.name,
    draft ? '草稿' : '',
    match.use?.id === record.id ? null : match.use?.id,
    match.use?.ordinal ? '第 ' + match.use.ordinal + ' 项' : '',
    match.previous ? '仍指向改名前的 ID' : '',
    (match.duplicates ?? 0) > 1 ? '同 ID 有 ' + match.duplicates + ' 条记录' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
function key(match: EntityRelation) {
  const { record, project } = match.location;
  return JSON.stringify([
    match.direction,
    project.modRoot,
    recordKey(record),
    match.author && recordKey(match.author.record),
    match.use?.id,
    match.use?.path,
    match.use?.ordinal,
  ]);
}
function open(match: EntityRelation) {
  emit('locate', match.location, match.direction === 'usage' || match.missing ? match.use?.path : undefined);
}
</script>
