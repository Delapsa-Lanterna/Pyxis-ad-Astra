<template>
  <div
    class="csv-grid-row csv-grid-record"
    role="row"
    :data-row-key="row.rowKey"
    :class="{ selected: selected || rowSelected }"
    :style="{ top: (activity.index + 1) * 24 + 'px', display: activity.hidden ? 'none' : undefined }"
    :aria-rowindex="activity.index + 2"
    @mousedown.left.prevent
    @click.left="handleClick"
    @dblclick.left="handleClick"
  >
    <div
      class="csv-grid-cell csv-row-handle-cell"
      role="rowheader"
      :title="grid.reorderDisabledReason || '拖动调整行序，Ctrl+左键拖动复制整行'"
    >
      <button
        class="csv-row-handle ui-control-reset"
        tabindex="-1"
        type="button"
        aria-label="拖动调整行序，Ctrl+左键拖动复制整行"
        @pointerdown.left.prevent.stop="$emit('start-row-drag', row.rowKey, $event)"
        @click.stop
      >
        <svg class="csv-row-handle-icon" viewBox="0 0 12 12" aria-hidden="true">
          <path
            d="M3.2 2a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m4 0a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m-4 4a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m4 0a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m-4 4a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0m4 0a.8.8 0 1 0 1.6 0 .8.8 0 1 0-1.6 0"
          />
        </svg>
      </button>
    </div>
    <div
      v-for="({ column, gridColumn, pinned, offsetPx }, index) in grid.columns"
      :key="column.key"
      class="csv-grid-cell"
      role="gridcell"
      :class="[
        column.className,
        {
          dirty: grid.isDirty(row.rowKey, column.key),
          'csv-column-pinned': pinned,
          'csv-cell-selected': selected && grid.selectedColumn === column.key,
          'csv-cell-in-range': inRange(gridColumn - 2),
        },
      ]"
      :aria-selected="inRange(gridColumn - 2) || (selected && grid.selectedColumn === column.key)"
      :data-column-key="column.key"
      :style="{ gridColumn, left: pinned ? offsetPx + 'px' : undefined }"
      :aria-colindex="gridColumn"
    >
      <div
        class="csv-cell-frame ui-text-body ui-text-normal ui-layout-row ui-layout-center ui-layout-clip ui-layout-stretch ui-content-surface-muted"
        :class="[
          {
            'csv-cell-frame-simple': mode === 'plain' || cells[index]!.simple,
            'csv-cell-frame-select': mode === 'smart' && cells[index]!.caret,
          },
        ]"
      >
        <span v-if="mode === 'plain' || cells[index]!.simple" class="csv-cell-value">{{
          mode === 'plain' ? cell(row.data[column.key]) : cells[index]!.display
        }}</span>
        <template v-else-if="cells[index]!.list">
          <span
            v-for="tag in cells[index]!.tags"
            :key="tag.value"
            class="csv-cell-tag ui-text-truncate ui-text-note ui-text-normal ui-control-border"
            :title="tag.description"
            >{{ tag.value }}</span
          >
        </template>
        <template v-else>
          <ResourceThumbnail
            v-if="cells[index]!.resource"
            class="csv-cell-thumb"
            :session-id="context.target.sessionId"
            :resource="cells[index]!.resource!"
            :url="media.url(cells[index]!.resource!) ?? ''"
            :active="activity.active"
            :label="cells[index]!.display"
            :width="16"
            :height="16"
          />
          <span class="csv-cell-value ui-text-truncate ui-layout-shrink">{{ cells[index]!.display }}</span>
        </template>
        <button
          v-if="mode === 'smart' && cells[index]!.caret"
          data-csv-picker
          type="button"
          tabindex="-1"
          class="csv-cell-caret ui-control-reset ui-layout-row ui-layout-center"
          aria-label="打开候选列表"
        >
          <svg class="ui-control-icon ui-text-muted" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
        </button>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { debugLog } from '@/shared/runtime/app-log-queue';
import type { CsvRowRecord } from '@/shared/types';
import type { CsvGridRowContext, CsvGridRowEvents } from '@/app/composables/csv-editor/csv-editor-context';
import type { RetainedListItem } from '@/shared/runtime/retained-list';
import { sourceValue } from '@/domain/field-editor/csv-source-options';
import { csvColumnControl, csvControlUsesPicker } from '@/domain/csv-editor/csv-column-schema';
import { csvListValues, isCsvListControl } from '@/domain/schema/csv-value-validation';
import { cell } from '@/shared/lib/starsector';
import { useCsvTableInputs } from '@/app/composables/csv-editor/use-csv-table-inputs';
import { useCsvGridMedia } from '@/app/composables/csv-editor/use-csv-grid-media';
import { useFieldEditMode } from '@/app/composables/field-editor/use-field-edit-mode';
import ResourceThumbnail from '@/app/components/media/ResourceThumbnail.vue';
const props = defineProps<{
  activity: Readonly<RetainedListItem<CsvRowRecord>>;
  grid: Readonly<CsvGridRowContext>;
}>();
const emit = defineEmits<CsvGridRowEvents>();
const row = computed(() => props.activity.item);
const selected = computed(() => props.grid.selectedRowKey === row.value.rowKey);
const rowSelected = computed(() => props.grid.selectedRows.has(row.value.rowKey));
const rangeColumns = computed(() => props.grid.rangeForRow?.(props.activity.index));
const range = computed(() => (rangeColumns.value ? rangeColumns.value.split(':').map(Number) : null));
function inRange(index: number) {
  const bounds = range.value;
  return bounds !== null && index >= bounds[0]! && index <= bounds[1]!;
}
function handleClick(event: MouseEvent) {
  const cell = (event.target as Element).closest<HTMLElement>('[data-column-key]');
  if (cell) emit('activate-cell', row.value, props.grid.columns.find((view) => view.column.key === cell.dataset.columnKey)!.column, event);
  else emit('select-row', row.value.rowKey);
}
const context = useCsvTableInputs(),
  media = useCsvGridMedia(),
  mode = useFieldEditMode();
onMounted(() =>
  debugLog('list.item_mounted', () => ({
    kind: 'csv',
    rowKey: row.value.rowKey,
    table: context.target.table,
    sessionId: context.target.sessionId,
  })),
);
const cells = computed(() => {
  const { columns, sourceIndex } = props.grid,
    item = row.value;
  return columns.map(({ column }) => {
    const raw = cell(item.data[column.key]);
    const control = csvColumnControl(column.schema);
    const match = column.schema?.source ? sourceValue(sourceIndex, column.schema.source, raw) : undefined;
    const list = isCsvListControl(control);
    const caret = csvControlUsesPicker(control) || control === 'path-image';
    return {
      list,
      simple: !list && !caret && !match?.option.resourceRef,
      display: match?.option.label ?? raw,
      resource: control === 'path-image' ? media.image(item, column) : match?.option.resourceRef,
      caret,
      tags: list
        ? csvListValues(raw).map((value) => ({
            value,
            description: sourceValue(sourceIndex, column.schema?.source, value)?.option.description ?? undefined,
          }))
        : undefined,
    };
  });
});
</script>
