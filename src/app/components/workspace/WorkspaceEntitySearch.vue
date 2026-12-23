<template>
  <n-modal
    :show="true"
    preset="dialog"
    class="app-dialog"
    content-class="ui-content-column"
    title="定位实体"
    :show-icon="false"
    @update:show="!$event && emit('close')"
  >
    <div class="dialog-body ui-content-column">
      <n-input
        ref="input"
        v-model:value="search"
        autofocus
        clearable
        placeholder="输入名称、ID、类别或 Mod 名称"
        :input-props="{
          role: 'combobox',
          'aria-expanded': 'true',
          'aria-autocomplete': 'list',
          'aria-label': '查找实体',
          'aria-controls': 'workspace-results',
          'aria-activedescendant': shown.length ? 'workspace-entry-' + selected : undefined,
        }"
      />
      <div class="ui-control-between ui-text-small ui-text-muted">
        <span role="status">{{ status }}</span>
        <n-button v-if="failed.size" size="tiny" @click="retry">重试</n-button>
        <span v-else>方向键选择，Enter 打开</span>
      </div>
      <div ref="results" id="workspace-results" class="ui-content-scroll" role="listbox" aria-label="定位结果">
        <div class="dialog-group">
          <n-button
            v-for="(match, index) of shown"
            :id="'workspace-entry-' + index"
            :key="matchKey(match)"
            tabindex="-1"
            :type="index === selected ? 'primary' : 'default'"
            :ghost="index !== selected"
            :aria-selected="index === selected"
            role="option"
            :title="[match.mod.displayName, match.category, match.entry.name, match.entry.id].join(' · ')"
            block
            @click="emit('locate', match)"
          >
            <span class="ui-text-truncate"
              >{{ match.category }} · {{ match.entry.name || match.entry.id }}
              <code v-if="match.entry.name" class="ui-code"> · {{ match.entry.id }}</code>
              <span class="ui-text-note"> · {{ match.mod.displayName }}</span>
            </span>
          </n-button>
        </div>
      </div>
      <div v-if="matches.length > pageSize" class="ui-control-between">
        <n-button size="small" :disabled="page === 0" @click="turn(-1)">上一页</n-button>
        <span class="ui-text-muted ui-text-small">{{ page + 1 }} / {{ Math.ceil(matches.length / pageSize) }}</span>
        <n-button size="small" :disabled="(page + 1) * pageSize >= matches.length" @click="turn(1)">下一页</n-button>
      </div>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';
import { useWorkspaceEntitySearch } from '@/app/composables/use-workspace-entity-search';
import type { WorkspaceSearchMatch } from '@/domain/workspace/entity-locations';

const emit = defineEmits<{ close: []; locate: [match: WorkspaceSearchMatch] }>();
const { search, matches, pending, failed, projects, retry } = useWorkspaceEntitySearch();
const input = useTemplateRef<{ inputElRef: HTMLInputElement | null }>('input');
const results = useTemplateRef<HTMLElement>('results');
const pageSize = 8;
const page = ref(0),
  selected = ref(0);
const shown = computed(() => matches.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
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
watch(
  [shown, selected],
  () => {
    results.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  },
  { flush: 'post' },
);
watch(matches, () => {
  page.value = 0;
  selected.value = 0;
});
function turn(direction: number) {
  page.value += direction;
  selected.value = 0;
}
useWindowShortcuts({
  priority(event) {
    if (
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      !shown.value.length ||
      event.target !== input.value?.inputElRef
    )
      return false;
    if (event.key === 'Enter') emit('locate', shown.value[selected.value]!);
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const position =
        (page.value * pageSize + selected.value + (event.key === 'ArrowDown' ? 1 : -1) + matches.value.length) % matches.value.length;
      page.value = Math.floor(position / pageSize);
      selected.value = position % pageSize;
    } else return false;
    return true;
  },
});
</script>
