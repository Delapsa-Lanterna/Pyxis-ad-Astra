<template>
  <details v-if="total" class="ui-text-small ui-content-scroll">
    <summary>未搜索 {{ total }} 份文件</summary>
    <div class="ui-control-between" v-if="total > size">
      <n-button size="tiny" :disabled="!page" aria-label="未搜索文件上一页" @click="page--">上一页</n-button>
      <span>{{ page + 1 }} / {{ Math.ceil(total / size) }}</span>
      <n-button size="tiny" :disabled="(page + 1) * size >= total" aria-label="未搜索文件下一页" @click="page++">下一页</n-button>
    </div>
    <p v-for="path in large" :key="path" class="ui-text-path ui-text-wrap">{{ path }} · 超过 4 MiB</p>
    <p v-for="path in binary" :key="path" class="ui-text-path ui-text-wrap">{{ path }} · 二进制文件</p>
  </details>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ScanProgress } from '@/app/composables/code-editor/use-code-scan';

const props = defineProps<{ progress: ScanProgress }>();
const total = computed(() => props.progress.large.length + props.progress.binary.length);
const page = ref(0),
  size = 30;
watch(
  () => props.progress,
  () => {
    page.value = 0;
  },
);
const start = computed(() => page.value * size);
const large = computed(() => props.progress.large.slice(start.value, start.value + size));
const binary = computed(() => {
  const offset = Math.max(0, start.value - props.progress.large.length);
  return props.progress.binary.slice(offset, offset + size - large.value.length);
});
</script>
