<template>
  <n-popover v-model:show="show" placement="top-end" trigger="click" :show-arrow="false">
    <template #trigger>
      <n-button size="tiny" quaternary title="编辑器显示与缩进" aria-label="编辑器显示与缩进">{{ view.options.size }} px</n-button>
    </template>
    <section aria-label="编辑器显示" class="code-view-tools ui-layout-grid">
      <div class="code-view-actions ui-control-row">
        <span class="ui-content-fill">正文字号</span>
        <CodeToolButton label="缩小字号 (Ctrl+-)" path="M3 8h10" :disabled="view.options.size <= 9" @click="view.zoom(-1)" />
        <n-button size="tiny" title="重置字号 (Ctrl+0)" @click="view.zoom(0)">{{ view.options.size }} px</n-button>
        <CodeToolButton label="放大字号 (Ctrl++)" path="M3 8h10M8 3v10" :disabled="view.options.size >= 36" @click="view.zoom(1)" />
      </div>
      <div class="code-view-actions ui-control-row">
        <span>缩进</span>
        <n-select
          size="small"
          aria-label="缩进方式"
          class="ui-content-fill"
          :value="view.options.indent"
          :options="indents"
          @update:value="view.indent"
        />
      </div>
      <n-button
        v-for="item in toggles"
        :key="item.key"
        size="small"
        :type="view.options[item.key] ? 'primary' : 'default'"
        secondary
        :aria-pressed="view.options[item.key]"
        :disabled="lightweight && item.key !== 'wrap'"
        @click="view.toggle(item.key)"
        >{{ item.name }}</n-button
      >
      <span class="ui-text-muted ui-text-small">按住 Alt + Shift 拖动可框选多行</span>
    </section>
  </n-popover>
</template>
<script setup lang="ts">
import type { useCodeView } from '@/app/composables/code-editor/use-code-view';
import CodeToolButton from './CodeToolButton.vue';
defineProps<{ view: ReturnType<typeof useCodeView>; lightweight: boolean }>();
const show = defineModel<boolean>('show', { required: true });
const indents = [
  { label: '按文件识别', value: 0 },
  { label: 'Tab', value: -1 },
  ...[2, 4, 8].map((value) => ({ label: value + ' 空格', value })),
];
const toggles = [
  { name: '自动换行 (Alt+Z)', key: 'wrap' },
  { name: '显示空白字符', key: 'space' },
  { name: '显示缩进参考线', key: 'guides' },
] as const;
</script>
