<template>
  <aside :aria-label="heading" class="code-outline ui-content-scroll">
    <h2 class="code-region-title">
      {{ heading }} <span class="ui-text-muted">{{ entries.length }}</span>
    </h2>
    <n-input
      v-if="entries.length > 12"
      v-model:value="query"
      clearable
      size="small"
      placeholder="筛选大纲"
      :input-props="{ 'aria-label': '筛选大纲' }"
      @keydown.enter="first"
    />
    <p v-if="stale" class="ui-text-muted" role="status">上次大纲 · 待更新</p>
    <p v-else-if="!entries.length" class="ui-text-muted">{{ status }}</p>
    <p v-else-if="!visible.length" class="ui-text-muted">没有匹配项</p>
    <div v-for="entry in visible" :key="entry.range.start" class="ui-control-row code-outline-row">
      <button
        class="code-outline-entry ui-button ui-control-row ui-control-button"
        :class="{ active: current === entry }"
        :style="{ '--outline-depth': Math.min(entry.depth, 8) }"
        :disabled="stale"
        :title="entry.detail || entry.name"
        :aria-label="entry.name"
        :aria-current="current === entry ? 'location' : undefined"
        @click="emit('locate', entry.range)"
      >
        <svg class="ui-control-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path
            :d="entry.kind === 'MethodDeclaration' ? 'M3 5h10v6H3zM6 2v3m4-3v3m-4 6v3m4-3v3' : 'm8 2 6 3v6l-6 3-6-3V5zm-6 3 6 3 6-3M8 8v6'"
          />
        </svg>
        <span class="ui-text-truncate">{{ entry.name }}</span>
      </button>
      <button
        v-if="entry.references != null"
        class="ui-button ui-control-button ui-text-muted code-reference-count"
        :disabled="stale"
        :aria-label="'查看 ' + entry.name + ' 的 ' + entry.references + ' 处引用'"
        :title="(entry.detail || entry.name) + ' · ' + entry.references + ' 处引用'"
        @click="emit('references', entry.range)"
      >
        {{ entry.references }}
      </button>
    </div>
    <n-button v-if="visible.length < filtered.length" size="small" @click="limit += 200"
      >显示更多 ({{ filtered.length - visible.length }})</n-button
    >
  </aside>
</template>
<script setup lang="ts">
import type { CodeSymbol } from '@/app/composables/code-editor/code-symbols';
import { computed, ref, watch } from 'vue';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
const props = defineProps<{
  entries: CodeSymbol[];
  heading: string;
  offset: number;
  status: string;
  stale: boolean;
  file: string;
  refresh?: (current: () => boolean) => Promise<void>;
}>();
useContextMenuScope({ identity: () => props.file, canRefresh: () => !!props.refresh, refresh: (current) => props.refresh?.(current) });
const current = computed(() => !props.stale && props.entries.findLast((entry) => entry.range.start <= props.offset));
const emit = defineEmits<{ locate: [range: CodeSymbol['range']]; references: [range: CodeSymbol['range']] }>();
const query = ref(''),
  limit = ref(200);
watch(
  () => props.file,
  () => {
    query.value = '';
    limit.value = 200;
  },
);
const filtered = computed(() => {
  const term = props.entries.length > 12 && query.value.trim().toLowerCase();
  return term ? props.entries.filter((entry) => (entry.name + ' ' + (entry.detail ?? '')).toLowerCase().includes(term)) : props.entries;
});
const visible = computed(() => filtered.value.slice(0, limit.value));
function first(event: KeyboardEvent) {
  if (!event.isComposing && !props.stale && visible.value[0]) emit('locate', visible.value[0].range);
}
</script>
