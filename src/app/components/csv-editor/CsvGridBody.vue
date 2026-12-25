<template>
  <div class="csv-grid-body" role="rowgroup">
    <CsvGridRow
      v-for="entry in items"
      :key="entry.key"
      v-memo="[entry]"
      :activity="entry"
      :grid="props"
      @start-row-drag="(key, event) => $emit('start-row-drag', key, event)"
      @activate-cell="(row, column, event) => $emit('activate-cell', row, column, event)"
      @select-row="(key) => $emit('select-row', key)"
    />
  </div>
</template>
<script setup lang="ts">
import { computed, type ComputedRef } from 'vue';
import type { CsvRowRecord } from '@/shared/types';
import type { CsvGridRowContext, CsvGridRowEvents } from '@/app/composables/csv-editor/csv-editor-context';
import type { RetainedListEntry } from '@/shared/runtime/retained-list';
import CsvGridRow from './CsvGridRow.vue';
// A row subscribes to its own reactive entry and the body props. The loop only tracks membership.
const props = defineProps<CsvGridRowContext & { entries: ComputedRef<RetainedListEntry<CsvRowRecord>[]> }>();
const items = computed(() => props.entries.value.filter((entry) => entry.kind === 'item'));
defineEmits<CsvGridRowEvents>();
</script>
