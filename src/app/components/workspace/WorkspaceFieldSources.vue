<template>
  <n-modal :show="true" preset="dialog" title="数值与来源" :show-icon="false" class="app-dialog" @update:show="!$event && emit('close')">
    <div class="dialog-body ui-text-small">
      <div class="ui-control-between reference-actions">
        <strong class="ui-text-wrap">{{ subject.entry.name || MODULE_LABELS[table] }} · {{ subject.entry.id }}</strong>
        <n-button size="small" @click="emit('inspect', subject)">关联与使用位置</n-button>
      </div>
      <n-select v-model:value="column" filterable aria-label="查看字段来源" :options="options" />
      <div v-if="status" class="action-group" role="status">
        {{ status }}
        <n-button v-if="failed" size="small" @click="retry">重试</n-button>
      </div>
      <p v-else-if="!result" role="status">所选行或项目已变化，请重新选择。</p>
      <template v-else>
        <div class="reference-order ui-control-border ui-content-surface-muted dialog-group">
          <div class="ui-control-between reference-actions">
            <strong
              >{{ result.ambiguous ? '当前选择' : result.current.location.draft ? '当前草稿' : '当前生效' }} ·
              {{ result.current.location.project.name }}</strong
            >
            <n-button size="tiny" @click="open(result.current)">定位单元格</n-button>
          </div>
          <p class="ui-text-wrap">
            原文 <code class="ui-code">{{ rawText(result.current) }}</code>
          </p>
          <div v-if="result.current.reading" class="action-group">
            <span
              >原版读取 <strong>{{ readingText(result.current) }}</strong></span
            >
            <span v-if="result.current.reading.op !== undefined"
              >装配点数 <strong>{{ result.current.reading.op }}</strong></span
            >
          </div>
          <p v-if="result.current.reading" class="ui-text-soft">{{ result.current.reading.rule }}</p>
          <div v-if="result.context" class="action-group">
            <span>{{ result.context.location.project.name }} · {{ result.context.key }} = {{ result.context.value || '未提供' }}</span>
            <n-button size="tiny" @click="emit('locate', result.context.location, result.context.key)">查看规格</n-button>
          </div>
          <p>
            保存检查 · <strong v-if="result.current.error" role="alert">{{ result.current.error }}</strong><span
              v-else
              class="ui-text-soft"
              >{{ definition ? '通过' : '自定义列，保留原文' }}</span
            >
          </p>
          <p v-if="result.ambiguous" role="alert">当前 Mod 有多行使用相同的 ID。请先检查重复行。</p>
          <p v-if="document?.externalUpdatePending" role="alert">文件已在外部更新。这里仍显示更新前的内容。</p>
        </div>
        <div v-if="result.baseline" class="reference-item ui-control-between">
          <div class="ui-content-column ui-text-wrap">
            <strong>本地已保存 · {{ result.baseline.location.record.id }}</strong>
            <span>{{ summary(result.baseline) }}</span>
          </div>
          <n-button size="tiny" v-if="result.baseline.present" @click="open(result.baseline, true)">查看原文</n-button>
        </div>
        <p class="ui-text-soft">按下列顺序查找，整行以第一个匹配项为准。空白列也保留原样。引用的 Mod 只读取已保存的内容。</p>
        <section v-for="(group, index) in result.groups" :key="group.project.modRoot" class="dialog-group ui-text-wrap">
          <div class="reference-item ui-control-between">
            <strong>{{ index + 1 }}. {{ group.project.name }} · {{ groupLabel(index, group.rows) }}</strong>
            <span class="ui-text-path ui-text-muted">{{ tablePath(group.project) }}</span>
          </div>
          <div class="ui-control-between reference-actions" v-for="(value, i) in group.rows" :key="recordKey(value.location.record)">
            <div class="ui-content-column ui-text-wrap">
              <span v-if="group.rows.length > 1">匹配 {{ i + 1 }}{{ value === result.current ? ' · 已选中' : '' }}</span>
              <span>{{ summary(value) }}</span>
              <span v-if="value.error && value !== result.current" class="ui-text-soft">{{ value.error }}</span>
            </div>
            <div class="action-group">
              <n-button size="tiny" v-if="value !== result.current" @click="open(value)">定位单元格</n-button>
              <n-button size="tiny" v-if="!value.location.draft && value.present" @click="open(value, true)">查看原文</n-button>
            </div>
          </div>
        </section>
        <p v-if="result.lowerConflict" role="alert">排在下一位的来源有多条匹配记录，移除本地行后无法确定会用哪一条。</p>
        <template v-if="result.canRemove">
          <div class="reference-order ui-control-border ui-content-surface-muted dialog-group">
            <p>
              移除本地整行后将使用 <strong>{{ result.inherited!.location.project.name }}</strong> · {{ summary(result.inherited!) }}
            </p>
            <div v-if="removing === result" class="dialog-group">
              <p role="alert">
                将从表格草稿中移除 {{ subject.entry.id }}。整行都会改用
                {{ result.inherited!.location.project.name }} 的内容。保存前可以撤销。
              </p>
              <div class="action-group">
                <n-button size="small" type="error" :disabled="!removable" @click="remove">确认移除整行</n-button>
                <n-button size="small" @click="cancelRemoval">取消</n-button>
              </div>
            </div>
            <div v-else class="action-group">
              <n-button size="small" :disabled="!removable" @click="removing = result">移除本地整行…</n-button>
            </div>
          </div>
        </template>
        <p v-else-if="result.inherited && !result.ambiguous" class="ui-text-soft">
          这行的 ID 或类型已修改。请先保存或撤销修改，再移除本地整行。
        </p>
      </template>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useWorkspaceRecords } from '@/app/composables/use-workspace-entity-relations';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvFieldSources, fieldSelection, type FieldSourceValue, type FieldSourceResult } from '@/domain/workspace/csv-field-sources';
import { recordKey, type RecordProject, type RecordLocation } from '@/domain/workspace/entity-relations';
import { useProjectStore } from '@/stores/project.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { cell, csvIdentityColumn, MODULE_LABELS } from '@/shared/lib/starsector';
import { relativePathFromRoot, joinRootRelativePath, normalizeRelPath } from '@/shared/lib/paths';
import type { CsvFieldSubject, RelationSubject } from '@/shared/types';

const props = defineProps<{ subject: CsvFieldSubject }>();
const emit = defineEmits<{
  close: [];
  inspect: [subject: RelationSubject];
  locate: [record: RecordLocation, column: string, original?: boolean];
}>();
const { table, rowKey } = props.subject.entry;
const workspace = useWorkspaceStore();
const store = useProjectStore(),
  tables = useCsvEditorStore(),
  feedback = useAppFeedback();
const column = ref(props.subject.column);
const definitions = new Map(getCsvColumnSchemas(table).map((item) => [item.key, item]));
const options = props.subject.columns.map((value) => {
  const label = definitions.get(value)?.label;
  return { value, label: label && label !== value ? label + ' · ' + value : value };
});
const definition = computed(() => definitions.get(column.value));
const { projects, status, failed, retry } = useWorkspaceRecords(
  () => props.subject.sessionId,
  () => fieldSelection(props.subject, column.value),
);
const owner = computed(() => projects.value.find((project) => !project.openCore && project.sessionId === props.subject.sessionId));
const state = computed(() => owner.value && tables.getCsvModState(owner.value.modRoot));
const document = computed(() => state.value?.documents[table]);
const result = computed(() => {
  const saved = document.value?.baselineRows[rowKey];
  const previous = saved && {
    kind: 'table' as const,
    table,
    rowKey,
    id: cell(saved.data[csvIdentityColumn(table)]).trim(),
    name: cell(saved.data.name).trim(),
    data: saved.data,
  };
  return csvFieldSources(projects.value, props.subject, column.value, previous);
});
const removing = shallowRef<FieldSourceResult | null>(null);
const removable = computed(() => {
  const mod = state.value,
    doc = document.value,
    current = result.value?.current,
    root = owner.value?.modRoot;
  if (!root || !mod || !doc || !current || !result.value?.canRemove) return false;
  const data = doc.rows[rowKey]?.data;
  return (
    workspace.activeSessionId === props.subject.sessionId &&
    mod.sessionId === props.subject.sessionId &&
    workspace.currentView === 'table' &&
    mod.currentTab === table &&
    mod.selectedRowKey === rowKey &&
    !mod.editing &&
    !doc.saving &&
    !doc.externalUpdatePending &&
    !tables.isTableLocked(root, table) &&
    !!data &&
    cell(data[csvIdentityColumn(table)]).trim() === props.subject.entry.id &&
    cell(data[current.column]) === current.raw
  );
});
function cancelRemoval() {
  removing.value = null;
}
watch([result, removable], cancelRemoval);
// The confirmation covers the whole row, including edits made in place to a different column.
watch(() => document.value?.rows[rowKey]?.data, cancelRemoval, { deep: 1, flush: 'sync' });
function remove() {
  const root = owner.value?.modRoot;
  if (!removable.value || !root || removing.value !== result.value) return;
  try {
    const removed = tables.deleteSelectedRow({ sessionId: props.subject.sessionId, modRoot: root, table });
    if (removed) emit('close');
  } catch (error) {
    feedback.error(error, '移除本地整行失败');
  }
}
function open(item: FieldSourceValue, original = false) {
  emit('locate', item.location, item.column, original);
}
function tablePath(project: RecordProject) {
  const target = store.tableWriteTargets.find((item) => item.sessionId === project.sessionId && item.table === table)!;
  return normalizeRelPath(
    project.openCore ? joinRootRelativePath(project.modRoot, relativePathFromRoot(target.modRoot, target.path)) : target.path,
  );
}
function groupLabel(index: number, rows: FieldSourceValue[]) {
  if (!rows.length) return '未找到';
  if (rows.length > 1) return '同 ID 匹配 ' + rows.length + ' 行';
  if (index === 0) return rows[0]!.location.draft ? '本地草稿' : '已保存';
  return rows[0] === result.value?.inherited ? '移除后使用' : '被覆盖';
}
function rawText(item: FieldSourceValue) {
  return !item.present ? '没有这一列' : item.raw ? JSON.stringify(item.raw) : '空值';
}
function readingText(item: FieldSourceValue) {
  const reading = item.reading!;
  if (reading.value !== null)
    return (Object.is(reading.value, -0) ? '-0' : String(reading.value)) + (reading.status === 'default' ? ' (默认值)' : '');
  return { conditional: '取决于规格或设置', invalid: '无法读取', unused: '跳过', unknown: '规则未确认', default: '默认值', loaded: '' }[
    reading.status
  ];
}
function summary(item: FieldSourceValue) {
  const parts = [item.column === column.value ? '' : item.column, rawText(item)];
  if (item.reading) {
    parts.push('读取 ' + readingText(item));
    if (item.reading.op !== undefined) parts.push(item.reading.op + ' 点');
    const before = result.value?.current.reading?.value;
    if (item !== result.value?.current && before != null && item.reading.value !== null) {
      const diff = item.reading.value - before;
      if (Number.isFinite(diff)) parts.push(diff === 0 ? '读取值相同' : '比当前 ' + (diff > 0 ? '+' : '') + Number(diff.toPrecision(9)));
    }
  }
  return parts.filter(Boolean).join(' · ');
}
</script>
