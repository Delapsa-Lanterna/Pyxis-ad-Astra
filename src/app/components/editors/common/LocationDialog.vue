<template>
  <n-modal
    :show="show !== false"
    preset="dialog"
    class="app-dialog"
    content-class="ui-content-column"
    :title="title"
    :show-icon="false"
    @update:show="!$event && emit('close')"
  >
    <div class="dialog-body ui-content-column">
      <n-input
        ref="input"
        v-model:value="search"
        autofocus
        clearable
        :placeholder="placeholder"
        :input-props="{
          role: 'combobox',
          'aria-expanded': 'true',
          'aria-autocomplete': 'list',
          'aria-label': label,
          'aria-controls': listId,
          'aria-activedescendant': shown.length ? listId + '-' + selected : undefined,
        }"
      />
      <slot name="filters" />
      <div class="ui-control-between ui-text-small ui-text-muted">
        <span role="status">{{ status }}</span>
        <slot name="action" :match="shown[selected]"><span>方向键选择，Enter 打开</span></slot>
      </div>
      <div ref="results" :id="listId" class="ui-content-scroll" role="listbox" aria-label="定位结果">
        <div class="dialog-group">
          <n-button
            v-for="(match, index) of shown"
            :id="listId + '-' + index"
            :key="matchKey(match)"
            tabindex="-1"
            :type="index === selected ? 'primary' : 'default'"
            :ghost="index !== selected"
            :aria-selected="index === selected"
            role="option"
            :title="matchTitle(match)"
            block
            @click="
              selected = index;
              emit('locate', match);
            "
          >
            <span class="ui-text-truncate"><slot :match="match" /></span>
          </n-button>
        </div>
      </div>
      <slot v-if="shown[selected]" name="details" :match="shown[selected]!" />
      <div v-if="matches.length > pageSize" class="ui-control-between">
        <n-button size="small" :disabled="page === 0" @click="turn(-1)">上一页</n-button>
        <span class="ui-text-muted ui-text-small">{{ page + 1 }} / {{ Math.ceil(matches.length / pageSize) }}</span>
        <n-button size="small" :disabled="(page + 1) * pageSize >= matches.length" @click="turn(1)">下一页</n-button>
      </div>
    </div>
  </n-modal>
</template>
<script setup lang="ts" generic="T">
import { computed, useId, toRef, ref, useTemplateRef, watch } from 'vue';
import { useWindowShortcuts } from '@/app/composables/use-window-shortcuts';

const props = withDefaults(
  defineProps<{
    show?: boolean | undefined;
    title: string;
    label: string;
    placeholder: string;
    status: string;
    matches: readonly T[];
    matchKey: (match: T) => string;
    matchTitle: (match: T) => string;
  }>(),
  { show: true },
);
const search = defineModel<string>('search', { required: true });
const matches = toRef(props, 'matches');
const emit = defineEmits<{ close: []; locate: [match: T] }>();
const listId = useId();
const input = useTemplateRef<{ inputElRef: HTMLInputElement | null }>('input');
const results = useTemplateRef<HTMLElement>('results');
const pageSize = 8;
const page = ref(0),
  selected = ref(0);
const shown = computed(() => matches.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
watch(
  [shown, selected],
  () => {
    results.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  },
  { flush: 'post' },
);
watch([matches, search], ([items, query], [previous, before]) => {
  const position = page.value * pageSize + selected.value;
  const current = previous[position];
  const key = query === before && current && position ? props.matchKey(current) : null;
  const next = key
    ? Math.max(
        0,
        items.findIndex((item) => props.matchKey(item) === key),
      )
    : 0;
  page.value = Math.floor(next / pageSize);
  selected.value = next % pageSize;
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
    else if (event.key === 'PageDown' || event.key === 'PageUp') {
      const direction = event.key === 'PageDown' ? 1 : -1;
      if (page.value + direction >= 0 && (page.value + direction) * pageSize < matches.value.length) turn(direction);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const position =
        (page.value * pageSize + selected.value + (event.key === 'ArrowDown' ? 1 : -1) + matches.value.length) % matches.value.length;
      page.value = Math.floor(position / pageSize);
      selected.value = position % pageSize;
    } else return false;
    return true;
  },
});
</script>
