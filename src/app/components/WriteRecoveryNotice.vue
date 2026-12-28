<template>
  <div v-if="entry" class="ui-notice" role="status">
    <span v-if="entry.problem" class="ui-text-wrap">无法核对上次写入。{{ entry.problem }}</span>
    <span v-else
      >上次写入中断，已暂停写入。仍可查看文件。<template v-if="entry.total">共 {{ entry.total }} 项。</template></span
    >
    <n-select
      v-if="options.length > 1"
      class="recovery-mod"
      size="small"
      aria-label="选择待核对的 Mod"
      :value="entry.modRoot"
      :options="options"
      @update:value="selected = $event"
    />
    <code v-else class="recovery-mod ui-code ui-text-truncate" :title="entry.modRoot">{{ entry.modRoot }}</code>
    <n-button size="small" @click="store.open(entry.modRoot)">核对中断写入</n-button>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { normalizeFsPath } from '@/shared/lib/paths';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';

const props = defineProps<{ activeRoot?: string | null }>();
const store = useWriteRecoveryStore();
const selected = ref(props.activeRoot);
watch(
  () => props.activeRoot,
  (root) => {
    selected.value = root;
  },
);
const entries = computed(() => Array.from(store.notices.values()));
const options = computed(() => entries.value.map(({ modRoot }) => ({ label: modRoot, value: modRoot })));
const entry = computed(() => (selected.value ? store.notices.get(normalizeFsPath(selected.value)) : undefined) ?? entries.value[0]);
</script>
