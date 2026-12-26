<template>
  <section class="csv-editor-page ui-content-fill ui-content-contained ui-layout-grid ui-layout-stretch">
    <header ref="toolbar" tabindex="-1" aria-label="表格工具栏" class="topbar page-header ui-content-surface">
      <div class="view-heading page-identity">
        <h1 class="view-title page-title ui-text-truncate">{{ MODULE_LABELS[view.currentTab] }}</h1>
        <div class="view-meta page-description">{{ view.tableInfo }}</div>
      </div>
      <div class="top-actions action-group">
        <slot name="file-actions" />
        <div class="top-action-group action-group">
          <n-input
            :value="view.searchText"
            :input-props="{ 'aria-label': '搜索表格', 'aria-keyshortcuts': 'F6 Shift+F6' }"
            :disabled="searchDisabled"
            class="top-search-input"
            clearable
            :placeholder="csvSearchPlaceholder(view.searchField)"
            @update:value="csvTable.setSearchText"
          >
            <template #suffix>
              <n-dropdown
                :key="csvTable.targetKey.value"
                trigger="click"
                :disabled="searchDisabled"
                :value="view.searchField"
                :options="searchOptions"
                :render-icon="searchIcon"
                @select="csvTable.setSearchField"
              >
                <n-button
                  text
                  size="tiny"
                  :disabled="searchDisabled"
                  :title="csvSearchPlaceholder(view.searchField)"
                  aria-label="选择搜索项"
                >
                  <svg class="ui-control-icon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
                </n-button>
              </n-dropdown>
            </template>
          </n-input>
        </div>
        <div class="top-action-group action-group">
          <n-button
            :disabled="view.currentTableLocked || !subject"
            aria-label="关联与使用位置"
            title="关联与使用位置"
            @pointerdown.left.prevent
            @click="inspect"
            >关联</n-button
          >
          <n-button :disabled="view.currentTableLocked || !model.state.value" @click="actions.addNewRow">新建</n-button>
          <n-button type="error" ghost :disabled="view.currentTableLocked || !view.selectedRowKey" @click="deleteRows">删除</n-button>
        </div>
        <div class="top-action-group action-group">
          <n-button
            :disabled="view.currentTableLocked || view.saving || !model.document.value?.dirty.value"
            @pointerdown.left.prevent
            @click="reviewChanges"
            >查看修改</n-button
          >
          <n-button
            :disabled="view.currentTableLocked || !model.document.value?.canUndo.value"
            :title="model.document.value?.undoTitle.value"
            @click="actions.undoCurrentTableEdit"
            >撤销</n-button
          >
          <n-button
            :disabled="view.currentTableLocked || !model.document.value?.canRedo.value"
            :title="model.document.value?.redoTitle.value"
            @click="actions.redoCurrentTableEdit"
            >重做</n-button
          >
          <n-button
            type="primary"
            :title="'保存当前' + MODULE_LABELS[view.currentTab] + '表格 (Ctrl+S)，保存整个 Mod (Ctrl+Shift+S)'"
            :loading="view.saving"
            :disabled="view.currentTableLocked || !view.canSaveCurrentTable"
            @pointerdown.left.prevent
            @click="actions.save()"
          >
            保存
          </n-button>
        </div>
      </div>
    </header>
    <CsvChangesDialog
      v-if="review && model.state.value"
      :state="model.state.value.documents[view.currentTab]"
      @close="review = false"
      @locate="locateChange"
    />
    <section
      class="content-grid ui-content-contained ui-layout-grid ui-layout-stretch"
      :class="{ 'csv-details-collapsed': !detailPaneExpanded }"
    >
      <div ref="gridPanel" class="table-content ui-content-column ui-content-contained">
        <CsvTableEditor
          ref="tableEditor"
          :key="csvTable.targetKey.value"
          :csv-table="csvTable"
          :can-explain="canExplain"
          @explain="explain"
          @open-code="actions.openCode"
          @leave-grid="leaveGrid"
          @undo="host.dispatchHistoryCommand('undo', feedback)"
          @redo="host.dispatchHistoryCommand('redo', feedback)"
        />
      </div>
      <button
        ref="detailsToggle"
        class="csv-details-toggle ui-panel-toggle ui-button ui-control-button ui-control-reset"
        type="button"
        :title="(detailPaneExpanded ? '收起详情栏' : '展开详情栏') + '，F6 切换区域'"
        :aria-label="detailPaneExpanded ? '收起详情栏' : '展开详情栏'"
        :aria-expanded="detailPaneExpanded"
        aria-controls="csv-detail-panel"
        @click="detailPaneExpanded = !detailPaneExpanded"
      />
      <Transition name="editor-collapse"
        ><aside
          id="csv-detail-panel"
          ref="details"
          tabindex="-1"
          aria-label="详情栏，F6 切换区域"
          v-show="detailPaneExpanded"
          class="csv-detail-panel ui-content-column ui-content-contained ui-content-surface-muted"
        >
          <EditorProblems
            :focus-request="problems.focusRequest"
            :ignore-warnings="settings.ignoreEditorWarnings"
            :issues="problems.issues.value"
            :is-existing="problems.isExisting"
            @locate="locateProblem"
          />
          <CsvRowDetails
            :model="model"
            :starsector-root="host.starsectorRoot.value"
            :query-row-preview="csvTable.querySelectedRowPreview"
            :source-index="csvTable.sourceIndex.value"
            @detail-action="actions.handleDetailAction"
            :can-explain="canExplain"
            @explain="explain()"
            @open-code="actions.openCode(tableEditor?.selectedColumn() ?? csvIdentityColumn(target.table))"
          /></aside
      ></Transition>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, h, ref, useTemplateRef, watch } from 'vue';
import CsvChangesDialog from './CsvChangesDialog.vue';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { useFieldInputActions } from '@/app/composables/use-field-input-actions';
import { NDropdown } from 'naive-ui/es/dropdown';
import CsvTableEditor from '@/app/components/csv-editor/CsvTableEditor.vue';
import EditorProblems from '@/shared/ui/EditorProblems.vue';
import { useSettingsStore } from '@/stores/settings.store';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import CsvRowDetails from '@/app/components/csv-editor/CsvRowDetails.vue';
import { useCsvTableViewModel } from '@/app/composables/csv-editor/use-csv-table-view-model';
import { useCsvEditorActions } from '@/app/composables/csv-editor/use-csv-editor-actions';
import { useCsvEditorModel } from '@/app/composables/csv-editor/use-csv-editor-model';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import type { CsvEditorHost } from '@/app/composables/csv-editor/csv-editor-context';
import type { FieldProblem, CsvTableTarget, RelationSubject, CsvFieldSubject } from '@/shared/types';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { MODULE_LABELS, cell, csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';
import { csvSearchOptions, csvSearchPlaceholder } from '@/domain/csv-editor/csv-search';

const settings = useSettingsStore();
const props = defineProps<{ target: CsvTableTarget; host: CsvEditorHost }>();
const host = props.host;
const model = useCsvEditorModel(computed(() => props.target));
const view = model.view;
const emit = defineEmits<{ inspect: [subject: RelationSubject]; explain: [subject: CsvFieldSubject] }>();
const subject = computed<RelationSubject | null>(() => {
  const row = view.selectedRowRecord;
  const { sessionId, table } = props.target;
  if (!row || !isCsvBusinessRow(row, table)) return null;
  return {
    sessionId,
    entry: { kind: 'table', table, rowKey: row.rowKey, id: cell(row.data[csvIdentityColumn(table)]), name: cell(row.data.name) },
  };
});
const canExplain = computed(() => !view.currentTableLocked && !!subject.value?.entry.id.trim() && view.visibleColumns.length > 0);
function explain(column?: string) {
  const rowKey = view.selectedRowKey;
  return commitBefore(() => {
    const entry = subject.value?.entry;
    if (!canExplain.value || entry?.kind !== 'table' || entry.rowKey !== rowKey) return;
    const columns = [...view.visibleColumns];
    const selected = column ?? tableEditor.value?.selectedColumn();
    const first = getCsvColumnSchemas(entry.table).find((item) => item.control === 'number' && columns.includes(item.key));
    emit('explain', {
      sessionId: props.target.sessionId,
      entry: { ...entry, id: entry.id.trim() },
      columns,
      column: selected && columns.includes(selected) ? selected : (first?.key ?? columns[0]!),
    });
  });
}
function inspect() {
  return commitBefore(() => {
    if (subject.value) emit('inspect', subject.value);
  });
}
const problems = useCsvEditorStore().getTableProblems(props.target);
const feedback = useAppFeedback(() => ({
  paths: [props.target.modRoot, ...(model.state.value?.documents[props.target.table].baseVersions.map((version) => version.path) ?? [])],
}));
const actions = useCsvEditorActions(model, host, feedback);
const detailPaneExpanded = defineModel<boolean>('detailPaneExpanded', { default: true });
watch(problems.revealRevision, () => {
  detailPaneExpanded.value = true;
});
const tableEditor = useTemplateRef<InstanceType<typeof CsvTableEditor>>('tableEditor');
async function deleteRows() {
  if (!(await tableEditor.value!.deleteRows())) await actions.deleteSelectedRow();
}
const csvTable = useCsvTableViewModel(model, host, (rowKey, column) =>
  tableEditor.value!.locate(rowKey, column ?? csvIdentityColumn(props.target.table)),
);

const review = ref(false);
const { commitBefore } = useFieldInputActions(problems.inputs, feedback);
const toolbar = useTemplateRef<HTMLElement>('toolbar');
const gridPanel = useTemplateRef<HTMLElement>('gridPanel');
const details = useTemplateRef<HTMLElement>('details');
const detailsToggle = useTemplateRef<HTMLButtonElement>('detailsToggle');

function focusToolbar() {
  const header = toolbar.value;
  (header?.querySelector<HTMLInputElement>('input:not(:disabled)') ?? header)?.focus();
}
function leaveGrid(reverse: boolean) {
  if (reverse) focusToolbar();
  else detailsToggle.value?.focus();
}
function focusDetails() {
  (detailPaneExpanded.value ? details.value : detailsToggle.value)?.focus();
}
useWindowShortcuts({
  cycleRegion(reverse) {
    const active = document.activeElement;
    const inGrid = gridPanel.value?.contains(active);
    const inDetails = details.value?.contains(active) || active === detailsToggle.value;
    void commitBefore(() => {
      if (!tableEditor.value) return;
      if (inGrid) {
        tableEditor.value.clearActiveCell();
        if (reverse) focusToolbar();
        else focusDetails();
        return;
      }
      const visitGrid = inDetails ? reverse : !reverse;
      if (visitGrid && tableEditor.value.focusGrid()) return;
      if (inDetails) focusToolbar();
      else focusDetails();
    });
  },
});
function reviewChanges() {
  return commitBefore(() => {
    review.value = true;
  });
}
async function locateChange(rowKey: string, column?: string) {
  review.value = false;
  const target = await csvTable.locateCell(rowKey, column);
  if (target) tableEditor.value!.locate(target.rowKey, target.column);
}
async function locateProblem(issue: FieldProblem) {
  detailPaneExpanded.value = true;
  if (issue.code === 'field.input_invalid') return await problems.inputs.focus(issue.path);
  const target = await csvTable.locateProblem(issue);
  if (target) tableEditor.value!.locate(target.rowKey, target.column);
}
const searchDisabled = computed(() => view.currentTableLocked || csvTable.searchPending.value);
const searchOptions = computed(() =>
  csvSearchOptions(view.currentTab, view.currentHeader).map((option) => ({
    ...option,
    key: option.value,
    disabled: searchDisabled.value,
  })),
);
const searchIcon = (option: { key?: string | number }) =>
  option.key === view.searchField
    ? h(
        'svg',
        { class: 'ui-control-icon', width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': true },
        h('path', { d: 'm5 12 4 4L19 6' }),
      )
    : null;
</script>
