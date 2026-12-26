<template>
  <div ref="stage" class="code-project-nodes" :style="{ height: rows.length * height + 'px' }">
    <n-tree
      v-if="nodes.length"
      :data="nodes"
      :animated="false"
      :keyboard="false"
      block-line
      :indent="indent"
      :expanded-keys="entry.browser.view.expanded"
      :selected-keys="entry.browser.view.selected"
      :expand-on-click="true"
      :render-prefix="fileTreePrefix"
      :render-label="label"
      :node-props="rowProps"
      @update:expanded-keys="emit('expand', $event)"
      @update:selected-keys="
        (keys) => {
          project.cancelReveal();
          entry.browser.actions.select(keys);
        }
      "
    />
  </div>
</template>
<script setup lang="ts">
import { cloneVNode, computed, ref, useTemplateRef, watch } from 'vue';
import type { TreeProps } from 'naive-ui/es/tree';
import type { CodeProjectBranch, useCodeProject } from '@/app/composables/code-editor/use-code-project';
import { useCodeRows } from '@/app/composables/code-editor/use-code-rows';
import { fileTreePrefix, fileTreeLabel } from '@/app/components/file-browser/file-tree-renderers';
const props = defineProps<{
  entry: CodeProjectBranch;
  project: ReturnType<typeof useCodeProject>;
  draggable: boolean;
  dragging: string;
  drop: string | null;
  run: (action: () => Promise<unknown>) => void;
}>();
const emit = defineEmits<{ expand: [keys: (string | number)[]] }>();
const stage = useTemplateRef<HTMLElement>('stage');
// 所有来源共用项目树滚动条。只在本来源内换算 Naive UI 树行的位置，目录展开和键盘导航始终使用完整的浏览状态。
const height = 30,
  indent = 24;
const rows = computed(() => props.entry.browser.view.rows);
const positions = computed(() => new Map(rows.value.map((node, i) => [node.key, i])));
const selected = computed(() => positions.value.get(props.entry.browser.view.selected[0] ?? ''));
const focused = ref('');
const viewport = useCodeRows(
  () => rows.value.length,
  height,
  () => {
    const held = [selected.value, positions.value.get(focused.value), positions.value.get(props.dragging)];
    return held.filter((index) => index !== undefined).map(String);
  },
);
watch(
  selected,
  (index) => {
    if (index !== undefined) void viewport.ensure(index);
  },
  { immediate: true },
);
const nodes = computed(() => {
  const directory = props.entry.source.directory;
  const base = directory ? directory.split('/').length : 0;
  let previous = -1;
  return viewport.entries.value.flatMap((item) => {
    if (item.kind === 'gap') return [];
    const row = rows.value[item.index]!;
    const depth = row.key.split('/').length - 1 - base + Number(row.kind === 'status');
    const gap = (item.index - previous - 1) * height;
    previous = item.index;
    // 已展开的子项拥有自己的行，目录仅保留开关。选中、拖动或正在重试的节点滚出视口后仍保留原位置。
    return [{ ...row, children: row.children ? [] : undefined, depth, gap }];
  });
});
const label: NonNullable<TreeProps['renderLabel']> = ({ option }) => {
  const { view, actions } = props.entry.browser;
  const path = String(option.key);
  return cloneVNode(
    fileTreeLabel(option, view.searching ? undefined : view.directories.get(path), () => props.run(() => actions.load(path))),
    {
      draggable: props.draggable && (option.kind === 'file' || option.kind === 'directory'),
    },
  );
};
const rowProps: NonNullable<TreeProps['nodeProps']> = ({ option }) => {
  const path = String(option.key);
  const depth = Number(option.depth);
  return {
    title: path,
    'data-code-path': path,
    'data-code-kind': option.kind,
    class: props.draggable && props.drop === path ? 'code-drop' : undefined,
    'data-code-file': option.kind === 'file' ? path : undefined,
    style: { paddingInlineStart: depth * indent + 'px', marginTop: option.gap + 'px' },
    onFocusin: () => {
      focused.value = path;
    },
    onFocusout: () => {
      focused.value = '';
    },
    onClick: (event: MouseEvent) => {
      if (option.kind !== 'file' || event.detail > 1) return;
      (event.currentTarget as HTMLElement).closest<HTMLElement>('.file-browser-tree')?.focus({ preventScroll: true });
      props.run(() => props.project.preview(props.entry, path));
    },
    onDblclick: () => option.kind === 'file' && props.run(() => props.entry.browser.actions.activate(path)),
  };
};
function measure(top: number, bottom: number) {
  const bounds = stage.value!.getBoundingClientRect();
  const visible = Math.max(0, Math.min(bottom, bounds.bottom) - Math.max(top, bounds.top));
  viewport.setViewportMetrics({ scrollTop: Math.max(0, top - bounds.top), clientHeight: visible });
}
function firstChildBottom(path?: string) {
  let index = 0;
  if (path) {
    const parent = positions.value.get(path);
    if (parent === undefined || !rows.value[parent]!.children?.length) return;
    index = parent + 1;
  }
  const below = rows.value.length - index - 1;
  return stage.value!.getBoundingClientRect().bottom - below * height;
}
defineExpose({ measure, firstChildBottom });
</script>
