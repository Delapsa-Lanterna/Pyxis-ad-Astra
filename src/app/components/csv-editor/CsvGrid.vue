<template>
  <div ref="gridRef" class="csv-grid ui-content-fill ui-content-contained" @contextmenu.capture="prepareMenu">
    <div
      ref="panelRef"
      data-media-viewport
      class="table-panel ui-content-fill ui-content-scroll ui-content-surface"
      :class="{ 'csv-grid-dragging': drag.dragging.value }"
      @scroll="handleScroll"
      @pointerdown="range.start"
      @pointermove="
        drag.onMove($event);
        range.move($event);
      "
      @pointerup="
        drag.onUp($event);
        range.up($event);
      "
      @pointercancel="
        drag.cancel();
        range.cancel();
      "
      @lostpointercapture="
        drag.cancel();
        range.cancel();
      "
    >
      <div
        class="data-table ui-text-small"
        role="grid"
        aria-label="表格，F6 切换区域"
        aria-keyshortcuts="F6 Shift+F6"
        :aria-rowcount="model.rowKeys.length + 1"
        :aria-colcount="model.columns.length + 1"
        :style="tableStyle"
      >
        <CsvGridHeader
          :columns="model.columns"
          :pins="pins.positions"
          :pin-requested="pinThrough !== null"
          @pin="pinThrough = $event"
          @resize-column="forwardResizeColumn"
        />
        <CsvGridBody
          :tabindex="model.rowKeys.length && model.columns.length ? 0 : -1"
          @focus.self="focusGrid"
          :entries="viewport.entries"
          :columns="renderColumns"
          :is-dirty="isDirty"
          :selected-row-key="selectedRowKey"
          :selected-rows="range.selectedKeys.value"
          :selected-column="selectedColumn"
          :range-for-row="range.rowRange"
          :source-index="model.sourceIndex"
          :reorder-disabled-reason="reorderDisabledReason"
          @start-row-drag="drag.start"
          @activate-cell="activateCell"
          @select-row="forwardSelectRow"
        />
      </div>
    </div>
    <!-- Keep composition on one native input until confirmation before mounting the editor. -->
    <Teleport v-if="selectedRowKey && selectedColumn && (!editorTarget || !editorRow)" :to="selectionAnchor ?? panelRef!">
      <textarea
        ref="selectionInput"
        class="csv-cell-selection-input"
        tabindex="-1"
        :aria-label="selectionLabel"
        aria-description="F2 编辑，方向键移动，Esc 收起选区，F6 切换区域"
        aria-keyshortcuts="F2 Escape F6 Shift+F6"
        spellcheck="false"
        @compositionstart="composing = true"
        @compositionend="finishComposition"
        @input="typeIntoCell"
      />
    </Teleport>
    <CsvGridEditorHost
      ref="editorHost"
      :target="editorTarget"
      :row="editorRow"
      :column="editorColumn"
      :source-index="model.sourceIndex"
      :anchor-element="editorAnchor"
      :initial-anchor="editorInitialAnchor"
      :edit="cellEdit"
      @close="clearActiveCell"
    />
    <div ref="overlayRef" class="csv-grid-overlay">
      <div
        v-if="drag.insertion.value"
        class="csv-grid-insertion"
        :style="{ top: 24 + (drag.insertion.value.index + Number(drag.insertion.value.after)) * 24 - scrollTop + 'px' }"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { cell } from '@/shared/lib/starsector';
import { scrollToNearest } from '@/app/components/editors/common/editor-collapse';
import { useLayoutFrame } from '@/shared/runtime/use-layout-frame';
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { CsvCellTarget, CsvRowRecord, CsvModState } from '@/shared/types';
import {
  csvColumnPins,
  csvRenderColumns,
  type CsvGridColumn,
  type CsvGridModel,
  type CsvRenderColumn,
} from '@/domain/csv-editor/csv-grid-model';
import { useRetainedList } from '@/shared/runtime/retained-list';
import { provideCsvFloatingViewport, type CsvFloatingAnchor } from '@/app/composables/csv-editor/use-csv-floating-panel';
import CsvGridBody from '@/app/components/csv-editor/CsvGridBody.vue';
import CsvGridHeader from '@/app/components/csv-editor/CsvGridHeader.vue';
import CsvGridEditorHost from '@/app/components/csv-editor/CsvGridEditorHost.vue';
import { useCsvTableInputs } from '@/app/composables/csv-editor/use-csv-table-inputs';
import { useFieldInputActions } from '@/app/composables/use-field-input-actions';
import { useThumbnailPreload } from '@/app/composables/use-thumbnail-preload';
import { resourceThumbnailRequest } from '@/app/composables/use-resource-thumbnail';
import { sourceValue } from '@/domain/field-editor/csv-source-options';
import { useScriptLink } from '@/app/composables/field-editor/use-script-link';
import { rowScript } from '@/domain/csv-editor/table-detail-actions';
import { useFieldEditMode } from '@/app/composables/field-editor/use-field-edit-mode';
import { provideCsvGridMedia, useCsvGridImages } from '@/app/composables/csv-editor/use-csv-grid-media';
import { useCsvRowDrag } from '@/app/composables/csv-editor/use-csv-row-drag';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import type { CsvCellEdit } from '@/app/composables/csv-editor/csv-cell-edit';
import { shortcutCommandFromKeyEvent } from '@/shared/lib/keyboard-shortcuts';
import { useCsvRangeSelection } from '@/app/composables/csv-editor/use-csv-range-selection';
import { useCsvRangeActions } from '@/app/composables/csv-editor/use-csv-range-actions';
import { useContextMenuScope } from '@/app/composables/use-context-menu';

const props = defineProps<{
  canExplain?: boolean;
  reorderDisabledReason?: string;
  reorderContext?: string;
  editing: CsvModState['editing'];
  isDirty: (rowKey: string, column: string) => boolean;
  model: CsvGridModel;
  selectedRowKey: string | null;
}>();

const emit = defineEmits<{
  explain: [column: string];
  'open-code': [column: string];
  'request-window': [start: number, count: number];
  'resize-column': [key: string, width: number];
  'select-row': [rowKey: string | null];
  'leave-grid': [reverse: boolean];
  undo: [];
  redo: [];
}>();

const panelRef = useTemplateRef<HTMLDivElement>('panelRef');
const gridRef = useTemplateRef<HTMLDivElement>('gridRef');
const selectionInput = useTemplateRef<HTMLTextAreaElement>('selectionInput');
const editorHost = useTemplateRef<InstanceType<typeof CsvGridEditorHost>>('editorHost');
const selectedColumn = ref<string | null>(null);
const selectionAnchor = shallowRef<HTMLElement | null>(null);
const cellEdit = shallowRef<CsvCellEdit>({ kind: 'raw' });
let composing = false;
const context = useCsvTableInputs();
const { commitBefore } = useFieldInputActions(context.inputs);
const editorTarget = ref<CsvCellTarget | null>(props.editing ? { ...props.editing } : null);
const editorAnchor = ref<HTMLElement | null>(null);
const editorInitialAnchor = shallowRef<CsvFloatingAnchor | null>(null);
const rows = computed(() => props.model.rowKeys);
const pinThrough = ref<string | null>(null);
const pins = computed(() => csvColumnPins(props.model.columns, pinThrough.value, viewportWidth.value));
const range = useCsvRangeSelection({
  model: () => props.model,
  panel: panelRef,
  pinnedEdge: () => pins.value.edge,
  inputs: context.inputs,
  current: () => (props.selectedRowKey && selectedColumn.value ? { rowKey: props.selectedRowKey, column: selectedColumn.value } : null),
  activate: selectCell,
  context: () => context.range?.revision() ?? props.reorderContext ?? '',
  scrolled: syncViewportMetrics,
});
const bulk = useCsvRangeActions({ model: () => props.model, selection: range, close: clearActiveCell });
const tableStyle = computed(() => ({
  width: props.model.totalWidthPx + 16 + 'px',
  minWidth: props.model.totalWidthPx + 16 + 'px',
  height: (props.model.rowKeys.length + 1) * 24 + 'px',
  '--csv-columns': '16px ' + props.model.columns.map((column) => column.widthPx + 'px').join(' '),
}));
const viewport = useRetainedList(
  () => props.model.rowKeys,
  (key) => props.model.rowsByKey[key],
  (row) => row.rowKey,
  24,
  4,
  () => ({ ...context.target, kind: 'csv' }),
  () => {
    const key = editorTarget.value?.rowKey ?? (selectedColumn.value && props.selectedRowKey);
    return key ? [key] : [];
  },
);
const overlayRef = useTemplateRef<HTMLDivElement>('overlayRef');
const scrollTop = ref(0),
  scrollLeft = ref(0),
  viewportWidth = ref(0),
  viewportHeight = ref(0);
const renderColumns = computed<CsvRenderColumn[]>((previous) =>
  csvRenderColumns(
    props.model.columns,
    scrollLeft.value,
    viewportWidth.value,
    editorTarget.value?.column ?? selectedColumn.value ?? undefined,
    previous,
    pins.value.edge,
  ),
);
provideCsvFloatingViewport(panelRef, overlayRef);
const locationRevision = ref(0);
watch(
  () => [props.selectedRowKey, selectedColumn.value, props.model.rowKeys, locationRevision.value] as const,
  async () => {
    await nextTick();
    const index = props.model.rowKeys.indexOf(props.selectedRowKey!);
    const panel = panelRef.value;
    if (index < 0 || !panel) return;
    const top = (index + 1) * 24;
    let left = panel.scrollLeft;
    if (selectedColumn.value && !pins.value.positions.has(selectedColumn.value)) {
      const columns = props.model.columns;
      const column = columns.findIndex((entry) => entry.key === selectedColumn.value);
      const start = 16 + columns.slice(0, column).reduce((sum, entry) => sum + entry.widthPx, 0);
      const right = start + columns[column]!.widthPx;
      if (start < panel.scrollLeft + pins.value.edge) left = start - pins.value.edge;
      else if (right > panel.scrollLeft + panel.clientWidth) left = right - panel.clientWidth;
    }
    scrollToNearest(panel, top - 24, top + 24 - panel.clientHeight, left);
    syncViewportMetrics();
  },
  { immediate: true, flush: 'post' },
);

function targetKey(target: CsvCellTarget | null): string {
  return target ? JSON.stringify([target.sessionId, target.modRoot, target.table, target.rowKey, target.column]) : '';
}

const editorRow = computed(() => (editorTarget.value ? (props.model.rowsByKey[editorTarget.value.rowKey] ?? null) : null));
const editorColumn = computed(() =>
  editorTarget.value ? (props.model.columns.find((column) => column.key === editorTarget.value!.column) ?? null) : null,
);

function cellAnchor(rowKey: string, column: string) {
  return (
    panelRef.value?.querySelector<HTMLElement>(
      `[data-row-key="${CSS.escape(rowKey)}"] [data-column-key="${CSS.escape(column)}"] .csv-cell-frame`,
    ) ?? null
  );
}
const selectionLabel = computed(() => {
  const key = props.selectedRowKey,
    column = selectedColumn.value;
  if (!key || !column) return '';
  const { rowKeys, columns, rowsByKey } = props.model;
  const index = columns.findIndex((entry) => entry.key === column),
    label = columns[index]?.schema?.label;
  const field = label && label !== column ? label + ' (' + column + ')' : column;
  const row = rowsByKey[key];
  const value = row ? cell(row.data[column]) || '空白' : '正在读取';
  const status = props.isDirty(key, column) ? '已修改' : '未修改';
  return `第 ${rowKeys.indexOf(key) + 1} 行，第 ${index + 1} 列，${field}，${value}，${status}`;
});
const selectedRowMounted = computed(() =>
  Boolean(
    selectedColumn.value && viewport.entries.value.some((entry) => entry.kind === 'item' && entry.item.rowKey === props.selectedRowKey),
  ),
);
watch(
  [() => props.selectedRowKey, selectedColumn, selectedRowMounted, renderColumns],
  () => {
    const focused = selectionInput.value === document.activeElement;
    selectionAnchor.value = selectedRowMounted.value ? cellAnchor(props.selectedRowKey!, selectedColumn.value!) : null;
    if (focused) void focusSelection();
  },
  { flush: 'post' },
);

let anchorGeneration = 0;
function setEditorAnchor(anchor: HTMLElement | null) {
  if (anchor === editorAnchor.value) return;
  editorInitialAnchor.value = anchor?.getBoundingClientRect() ?? null;
  editorAnchor.value = anchor;
}
async function locateEditorAnchor() {
  const generation = ++anchorGeneration;
  const target = editorTarget.value;
  if (!target) {
    setEditorAnchor(null);
    return;
  }
  const findAnchor = () => cellAnchor(target.rowKey, target.column);
  let anchor = findAnchor();
  if (!anchor) {
    const index = props.model.rowKeys.indexOf(target.rowKey);
    if (index >= 0) {
      await viewport.ensure(index);
      await nextTick();
      if (generation !== anchorGeneration) return;
      anchor = findAnchor();
    }
  }
  if (generation === anchorGeneration) setEditorAnchor(anchor);
}

watch(
  () => targetKey(props.editing),
  () => {
    const nextTarget = props.editing ? { ...props.editing } : null;
    if (targetKey(editorTarget.value) !== targetKey(nextTarget)) {
      editorTarget.value = nextTarget;
    }
  },
  { immediate: true },
);
watch([editorRow, editorColumn], locateEditorAnchor, { flush: 'post', immediate: true });
const mode = useFieldEditMode(),
  preload = useThumbnailPreload('CSV 网格');
const mediaRange = computed(() => {
  const start = Math.floor(scrollTop.value / 24),
    count = Math.ceil(viewportHeight.value / 24);
  return {
    visible: rows.value.slice(start, start + count),
    near: rows.value.slice(Math.max(0, start - count), start + count * 2),
    columns: renderColumns.value.filter(
      (view) =>
        view.pinned ||
        (view.offsetPx + view.column.widthPx > scrollLeft.value + pins.value.edge &&
          view.offsetPx < scrollLeft.value + viewportWidth.value),
    ),
  };
});
const image = useCsvGridImages(
  context.target,
  () => mediaRange.value.near.flatMap((key) => (props.model.rowsByKey[key] ? [props.model.rowsByKey[key]!] : [])),
  () =>
    mode.value === 'smart' ? mediaRange.value.columns.find(({ column }) => column.schema?.control === 'path-image')?.column : undefined,
);
provideCsvGridMedia({ url: (resource) => preload.url(context.target.sessionId, resource), image });
// Keep media demand independent of row mounting; per-batch rescans consume the 4 ms mount budget.
const mediaRequests = computed(() => {
  // Plain columns cannot resolve media. Keep their cells out of the thumbnail subscription.
  const resources = (keys: string[], columns: CsvRenderColumn[]) => {
    const sources = columns.filter(({ column }) => column.schema?.control === 'path-image' || column.schema?.source);
    if (!sources.length) return [];
    return keys.flatMap((key) => {
      const row = props.model.rowsByKey[key];
      if (!row) return [];
      return sources.flatMap(({ column }) => {
        const resource =
          column.schema?.control === 'path-image'
            ? image(row, column)
            : sourceValue(props.model.sourceIndex, column.schema?.source, String(row.data[column.key] ?? ''))?.option.resourceRef;
        return resource ? [resourceThumbnailRequest(context.target.sessionId, resource, 16, 16)] : [];
      });
    });
  };
  if (mode.value !== 'smart') return { visible: [], near: [] };
  return {
    visible: resources(mediaRange.value.visible, mediaRange.value.columns),
    near: resources(mediaRange.value.near, renderColumns.value),
  };
});
watch(mediaRequests, ({ visible, near }) => preload.prepare(context.target.sessionId, visible, near), { immediate: true });
const drag = useCsvRowDrag({
  panel: panelRef,
  rowKeys: rows,
  inputs: context.inputs,
  disabled: (copy) => (context.range?.disabled() ? '数据准备中' : copy ? '' : (props.reorderDisabledReason ?? '')),
  context: () => props.reorderContext ?? JSON.stringify(context.target),
  select: (rowKey, gesture, ctrl, shift) => {
    if (gesture === 'click') range.selectRow(rowKey, ctrl, shift);
    return gesture === 'drag' ? range.dragRows(rowKey) : range.selectedRows.value;
  },
  move: (keys, index) => dropRows('move-rows', keys, index),
  copy: (keys, index) => dropRows('copy-rows', keys, index),
  scrolled: syncViewportMetrics,
});
function dropRows(kind: 'move-rows' | 'copy-rows', keys: string[], index: number) {
  const before = rows.value[index] ?? rows.value.at(-1)!;
  void bulk.run({ kind, keys, before, after: index === rows.value.length });
}
async function deleteRows() {
  if (!range.rowsMode.value) return false;
  await bulk.run({ kind: 'delete-rows' });
  return true;
}
function locate(rowKey: string, column?: string) {
  range.clear();
  clearActiveCell();
  selectedColumn.value = props.model.columns.some((entry) => entry.key === column) ? column! : null;
  emit('select-row', rowKey);
  locationRevision.value++;
  if (selectedColumn.value) void focusSelection(true);
}
function focusGrid() {
  const { rowKeys, columns } = props.model;
  if (!rowKeys.length || !columns.length || composing) return false;
  const key = props.selectedRowKey && rowKeys.includes(props.selectedRowKey) ? props.selectedRowKey : rowKeys[0]!;
  const column = selectedColumn.value ?? columns[0]!.key;
  if (!selectedColumn.value || key !== props.selectedRowKey) {
    range.select(key, column);
    selectedColumn.value = column;
    emit('select-row', key);
  }
  locationRevision.value++;
  void focusSelection(true);
  return true;
}
defineExpose({ deleteRows, locate, focusGrid, clearActiveCell, selectedColumn });

watch(
  () => [props.model.rowKeys, props.model.columns],
  () => {
    if (pinThrough.value && !props.model.columns.some((column) => column.key === pinThrough.value)) pinThrough.value = null;
    if (selectedColumn.value && !props.model.columns.some((column) => column.key === selectedColumn.value)) {
      selectedColumn.value = null;
      clearActiveCell();
    }
    void nextTick(syncViewportMetrics);
  },
);

const resizeObserver = new ResizeObserver(useLayoutFrame(syncViewportMetrics));
onMounted(() => {
  resizeObserver.observe(panelRef.value!);
  void nextTick(syncViewportMetrics);
});
onScopeDispose(() => resizeObserver.disconnect());

const handleScroll = () => viewport.scheduleViewport(() => syncViewportMetrics(false));

const scriptLink = useScriptLink();
function scriptAt(rowKey: string, column: string) {
  return rowScript(props.model.rowsByKey[rowKey], props.model.columns.find((entry) => entry.key === column)?.schema);
}
function openScript(rowKey: string, column: string) {
  void commitBefore(() => {
    const name = scriptAt(rowKey, column);
    if (name) scriptLink(context.target, name);
  });
}
function activateCell(row: CsvRowRecord, column: CsvGridColumn, event: MouseEvent) {
  if (range.consumeClick()) return;
  if (event.ctrlKey && !event.shiftKey && !event.altKey && rowScript(row, column.schema)) {
    if (event.type === 'click') openScript(row.rowKey, column.key);
    return;
  }
  const pickerOpen = editorTarget.value?.rowKey === row.rowKey && editorTarget.value.column === column.key;
  const bounds = range.bounds.value;
  const selected =
    !range.rowsMode.value &&
    bounds?.top === bounds?.bottom &&
    bounds?.left === bounds?.right &&
    props.selectedRowKey === row.rowKey &&
    selectedColumn.value === column.key &&
    !event.shiftKey &&
    !event.ctrlKey;
  const anchor = (event.target as Element).closest('[data-column-key]')?.querySelector<HTMLElement>('.csv-cell-frame') ?? null;
  void commitBefore(() => {
    range.select(row.rowKey, column.key, event.shiftKey, event.type === 'dblclick');
    clearActiveCell();
    if (props.selectedRowKey !== row.rowKey) emit('select-row', row.rowKey);
    selectedColumn.value = column.key;
    selectionAnchor.value = anchor;
    if ((event.target as Element).closest('[data-csv-picker]')) {
      if (!pickerOpen) openEditor(row.rowKey, column.key, { kind: 'picker' });
    } else if (event.type === 'dblclick' || selected) {
      const offsetX = anchor
        ? event.clientX - anchor.getBoundingClientRect().left - parseFloat(getComputedStyle(anchor).paddingLeft || '0')
        : 0;
      openEditor(row.rowKey, column.key, { kind: 'raw', offsetX });
    } else void focusSelection(true);
  });
}

function selectCell(rowKey: string | null, column: string | null) {
  clearActiveCell();
  selectedColumn.value = column;
  emit('select-row', rowKey);
  void focusSelection(true);
}

function prepareMenu(event: MouseEvent) {
  const target = event.target as HTMLElement;
  if (target.closest('.csv-cell-editor, .csv-cell-picker, .csv-cell-text-editor')) return;
  const rowElement = target.closest<HTMLElement>('[data-row-key]');
  if (rowElement && (range.rowsMode.value || target.closest('[role=rowheader]'))) {
    const key = rowElement.dataset.rowKey!;
    if (!range.selectedKeys.value.has(key)) range.selectRow(key);
    return;
  }
  const cell = target.closest<HTMLElement>('[data-column-key]');
  if (!cell) return;
  const rowKey = cell.closest<HTMLElement>('[data-row-key]')!.dataset.rowKey!,
    column = cell.dataset.columnKey!;
  const b = range.bounds.value,
    row = props.model.rowKeys.indexOf(rowKey),
    col = props.model.columns.findIndex((entry) => entry.key === column);
  if (!b || row < b.top || row > b.bottom || col < b.left || col > b.right) {
    range.select(rowKey, column);
    selectCell(rowKey, column);
  }
}

useContextMenuScope({
  identity: () => JSON.stringify([context.range?.revision(), props.selectedRowKey, selectedColumn.value, range.bounds.value]),
  actions: (target) => {
    if (target.closest('.csv-cell-editor, .csv-cell-picker, .csv-cell-text-editor')) return [];
    const header = target.closest<HTMLElement>('[data-header-key]');
    if (header) {
      const key = header.dataset.headerKey!;
      const actions = [];
      if (!pins.value.positions.has(key) || pinThrough.value !== key) {
        const possible = csvColumnPins(props.model.columns, key, viewportWidth.value).positions.has(key);
        actions.push({
          label: '固定到此列',
          disabled: !possible,
          run: () => {
            pinThrough.value = key;
          },
        });
      }
      if (pinThrough.value !== null)
        actions.push({
          label: '取消固定列',
          run: () => {
            pinThrough.value = null;
          },
        });
      return actions;
    }
    const row = target.closest<HTMLElement>('[data-row-key]');
    if (row && range.rowsMode.value) {
      const before = row.dataset.rowKey!;
      return (
        [
          ['复制所选行  Ctrl+C', 'copy'],
          ['粘贴  Ctrl+V', 'paste'],
          ['清空  Delete', 'clear'],
          ['批量调整数值  Ctrl+Shift+M', 'adjust'],
          ['插入复制的行', 'insert-rows'],
          ['删除所选行  Ctrl+-', 'delete-rows'],
        ] as const
      ).map(([label, kind]) => ({
        label,
        disabled: bulk.busy.value || context.range?.disabled(),
        run: () => bulk.run(kind === 'insert-rows' ? { kind, before } : { kind }),
      }));
    }
    const cell = target.closest<HTMLElement>('[data-column-key]');
    if (!cell) return [];
    const actions = (
      [
        ['复制  Ctrl+C', 'copy'],
        ['粘贴  Ctrl+V', 'paste'],
        ['清空  Delete', 'clear'],
        ['向下填充  Ctrl+D', 'down'],
        ['向右填充  Ctrl+R', 'right'],
        ['批量调整数值  Ctrl+Shift+M', 'adjust'],
      ] as const
    ).map(([label, action]) => ({
      label,
      disabled: bulk.busy.value || context.range?.disabled(),
      run: async () => {
        if (!range.bounds.value) return;
        await bulk.run({ kind: action });
      },
    }));
    const column = cell.dataset.columnKey!;
    const key = row?.dataset.rowKey;
    const items =
      key && scriptAt(key, column)
        ? [
            { label: '打开 Java 类  F12', disabled: bulk.busy.value || context.range?.disabled(), run: () => openScript(key, column) },
            ...actions,
          ]
        : actions;
    if (!props.canExplain || key !== props.selectedRowKey || column !== selectedColumn.value) return items;
    const disabled = bulk.busy.value || context.range?.disabled();
    return [
      ...items,
      { label: '数值与来源', disabled, run: () => emit('explain', column) },
      { label: '在代码编辑器中打开', disabled, run: () => emit('open-code', column) },
    ];
  },
});

async function focusSelection(force = false) {
  await nextTick();
  if (!editorTarget.value && (force || document.activeElement === document.body || gridRef.value?.contains(document.activeElement)))
    selectionInput.value?.focus({ preventScroll: true });
}

function openEditor(rowKey: string, column: string, edit: CsvCellEdit) {
  bulk.cancel();
  cellEdit.value = edit;
  editorTarget.value = { ...context.target, rowKey, column };
  setEditorAnchor(cellAnchor(rowKey, column));
  context.activate(editorTarget.value);
}

function typeIntoCell(event: Event) {
  if (composing || !props.selectedRowKey || !selectedColumn.value) return;
  const text = (event.target as HTMLTextAreaElement).value;
  if (text) {
    if (editorTarget.value) cellEdit.value = { kind: 'raw', text };
    else openEditor(props.selectedRowKey, selectedColumn.value, { kind: 'raw', text });
  }
}

function finishComposition(event: CompositionEvent) {
  composing = false;
  typeIntoCell(event);
}

function moveSelection(key: string, reverse: boolean, extend = false) {
  void commitBefore(() => {
    const columns = props.model.columns,
      rows = props.model.rowKeys;
    const row = rows.indexOf(props.selectedRowKey!),
      column = columns.findIndex((entry) => entry.key === selectedColumn.value);
    const direction = reverse ? -1 : 1;
    let nextRow = row,
      nextColumn = column;
    const b = range.bounds.value;
    if (b && (b.top !== b.bottom || b.left !== b.right) && (key === 'Tab' || key === 'Enter')) {
      const height = b.bottom - b.top + 1,
        width = b.right - b.left + 1;
      const position = key === 'Tab' ? (row - b.top) * width + column - b.left : (column - b.left) * height + row - b.top;
      const next = (position + direction + height * width) % (height * width);
      nextRow = b.top + (key === 'Tab' ? Math.floor(next / width) : next % height);
      nextColumn = b.left + (key === 'Tab' ? next % width : Math.floor(next / height));
    } else if (key === 'Tab') {
      const position = row * columns.length + column + direction;
      if (position < 0 || position >= rows.length * columns.length) {
        clearActiveCell();
        emit('leave-grid', reverse);
        return;
      }
      nextRow = Math.floor(position / columns.length);
      nextColumn = position % columns.length;
    } else if (key === 'Enter' || key === 'ArrowDown' || key === 'ArrowUp') {
      nextRow = Math.max(0, Math.min(rows.length - 1, row + (key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : direction)));
    } else nextColumn = Math.max(0, Math.min(columns.length - 1, column + (key === 'ArrowLeft' ? -1 : 1)));
    if (extend || key.startsWith('Arrow') || !b || (b.top === b.bottom && b.left === b.right))
      range.select(rows[nextRow]!, columns[nextColumn]!.key, extend);
    clearActiveCell();
    selectedColumn.value = columns[nextColumn]!.key;
    emit('select-row', rows[nextRow]!);
    void focusSelection();
  });
}

useWindowShortcuts({
  priority: (event) => {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !gridRef.value?.contains(target) ||
      !selectedColumn.value ||
      !props.selectedRowKey ||
      event.isComposing ||
      composing
    )
      return false;
    const selected = target === selectionInput.value;
    const editing = Boolean(target.closest('.csv-cell-editor, .csv-cell-text-editor, .csv-cell-picker'));
    const rawEditing = target.hasAttribute('data-csv-raw') || !target.closest('.csv-cell-picker');
    if (!selected && !editing) return false;
    const command = selected ? shortcutCommandFromKeyEvent(event, { undoRedoInEditable: true }) : null;
    if (command === 'undo' || command === 'redo') {
      if (command === 'undo') emit('undo');
      else emit('redo');
      return true;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (editing && key === 'enter' && rawEditing) {
        const draft = editorHost.value?.capture();
        if (draft) void bulk.run({ kind: 'fill', text: draft.text, accept: draft.accept, current: draft.current });
        return true;
      }
      if (selected && event.shiftKey && key === 'm') {
        void bulk.run({ kind: 'adjust' });
        return true;
      }
      if (selected && key === 'a') {
        range.all();
        return true;
      }
      if (selected && ['c', 'v', 'd', 'r'].includes(key)) {
        void bulk.run({ kind: key === 'c' ? 'copy' : key === 'v' ? 'paste' : key === 'd' ? 'down' : 'right' });
        return true;
      }
      if (selected && key === '-' && range.rowsMode.value) {
        void deleteRows();
        return true;
      }
    }
    if (selected && event.key === 'Delete') {
      void bulk.run({ kind: 'clear' });
      return true;
    }
    if (event.key === 'Escape' && editing) {
      context.inputs.cancel();
      clearActiveCell();
      void focusSelection();
      return true;
    }
    if (event.key === 'Escape' && selected) {
      range.cancel();
      range.select(props.selectedRowKey, selectedColumn.value);
      return true;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    if (selected && event.key === 'F12' && !event.shiftKey && scriptAt(props.selectedRowKey, selectedColumn.value)) {
      if (!event.repeat) openScript(props.selectedRowKey, selectedColumn.value);
      return true;
    }
    if (selected && event.key === 'F2') {
      openEditor(props.selectedRowKey, selectedColumn.value, { kind: 'raw' });
      return true;
    }
    if (
      event.key === 'Tab' ||
      (event.key === 'Enter' && rawEditing && !target.hasAttribute('data-csv-candidate')) ||
      (selected && event.key.startsWith('Arrow'))
    ) {
      moveSelection(event.key, event.shiftKey, selected && event.shiftKey && event.key.startsWith('Arrow'));
      return true;
    }
    return false;
  },
});

// Read viewport geometry at scroll/resize boundaries to keep layout work out of the mount loop.
function syncViewportMetrics(refresh = true) {
  const panel = panelRef.value;
  const start = viewport.startIndex.value,
    end = viewport.endIndex.value;
  scrollTop.value = panel?.scrollTop ?? 0;
  scrollLeft.value = panel?.scrollLeft ?? 0;
  viewportWidth.value = panel?.clientWidth ?? 0;
  viewportHeight.value = panel?.clientHeight ?? 0;
  viewport.setViewportMetrics({ clientHeight: viewportHeight.value, scrollTop: scrollTop.value });
  if (refresh || start !== viewport.startIndex.value || end !== viewport.endIndex.value)
    emit('request-window', viewport.startIndex.value, viewport.endIndex.value - viewport.startIndex.value);
}

function clearActiveCell() {
  anchorGeneration++;
  editorTarget.value = null;
  setEditorAnchor(null);
  context.activate(null);
  void focusSelection();
}

function forwardSelectRow(rowKey: string) {
  void commitBefore(() => {
    range.clear();
    clearActiveCell();
    selectedColumn.value = null;
    emit('select-row', rowKey);
  });
}

function forwardResizeColumn(key: string, width: number) {
  emit('resize-column', key, width);
}
</script>
