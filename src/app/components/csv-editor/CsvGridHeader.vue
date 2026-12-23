<template>
  <div class="csv-grid-header csv-grid-row" role="row">
    <div class="csv-header-cell csv-row-handle-cell" role="columnheader" aria-label="行排序">
      <button
        v-if="columns.length > 1"
        type="button"
        class="ui-button ui-control-button ui-control-reset ui-control-center ui-layout-stretch ui-text-soft"
        :title="pinRequested ? '取消固定列' : '固定首列，右键列标题可固定到该列'"
        :aria-label="pinRequested ? '取消固定列' : '固定首列'"
        :aria-pressed="Boolean(pins?.size)"
        @mousedown.left.prevent
        @click="emit('pin', pinRequested ? null : columns[0]!.key)"
      >
        <svg class="ui-control-icon" width="14" height="20" viewBox="0 0 16 16" aria-hidden="true">
          <path v-if="pins?.size" d="M3 3h10v10H3zM7 3v10M4.8 4v8" stroke-width="1.5" />
          <path v-else d="M3 3h10v10H3zM7 3v10" />
        </svg>
      </button>
    </div>
    <div
      class="csv-header-cell"
      v-for="column in columns"
      :key="column.key"
      :class="[column.className, { 'csv-column-pinned': pins?.has(column.key) }]"
      :style="{ left: pins?.has(column.key) ? pins.get(column.key) + 'px' : undefined }"
      :data-header-key="column.key"
      :title="[column.key, column.schema?.description].filter(Boolean).join('\n')"
      role="columnheader"
    >
      <span class="csv-th-label ui-text-truncate">{{ column.schema?.label ?? column.key }}</span>
      <span class="csv-th-resize" @mousedown.left.prevent="startResize($event, column)" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onUnmounted } from 'vue';
import type { CsvGridColumn } from '@/domain/csv-editor/csv-grid-model';

defineProps<{
  columns: CsvGridColumn[];
  pins?: ReadonlyMap<string, number>;
  pinRequested?: boolean;
}>();

const emit = defineEmits<{
  'resize-column': [key: string, width: number];
  pin: [key: string | null];
}>();

let resizeState: { key: string; startX: number; startWidth: number } | null = null;

function startResize(event: MouseEvent, column: CsvGridColumn) {
  resizeState = { key: column.key, startX: event.clientX, startWidth: column.widthPx };
  document.addEventListener('mousemove', onResizeMove);
  document.addEventListener('mouseup', onResizeEnd);
  document.body.classList.add('csv-column-resizing');
}

function onResizeMove(event: MouseEvent) {
  if (!resizeState) return;
  const delta = event.clientX - resizeState.startX;
  emit('resize-column', resizeState.key, resizeState.startWidth + delta);
}

function onResizeEnd() {
  resizeState = null;
  document.removeEventListener('mousemove', onResizeMove);
  document.removeEventListener('mouseup', onResizeEnd);
  document.body.classList.remove('csv-column-resizing');
}

onUnmounted(() => {
  if (resizeState) onResizeEnd();
});
</script>
