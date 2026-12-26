<template>
  <nav class="code-editor-tabs ui-control-row ui-content-surface-muted" aria-label="已打开文件">
    <slot name="leading" />
    <div ref="list" class="mod-tabs-list ui-layout-row" role="tablist" @wheel="wheel">
      <div
        v-for="{ document, name } in shown"
        :key="document.path.value"
        class="mod-tab ui-layout-row ui-layout-center"
        :class="{
          active: active === document,
          'code-tab-preview': tabs.preview.value === document,
          'drop-before': target === document && !dropAfter,
          'drop-after': target === document && dropAfter,
        }"
        :data-tab-path="document.path.value"
        :title="document.path.value + '\n' + description(document)"
        @auxclick.middle.prevent="emit('close', document)"
        @mousedown.middle.prevent
        @dblclick="tabs.keep(document)"
        @dragover.prevent="dragOver($event, document)"
        @drop.prevent="drop(document)"
      >
        <button
          class="mod-tab-activate ui-button ui-control-row ui-control-button ui-control-pointer ui-layout-row ui-layout-center"
          role="tab"
          :aria-selected="active === document"
          :aria-description="description(document)"
          draggable="true"
          @dragstart="dragged = document"
          @dragend="endDrag"
          @click="emit('activate', document)"
        >
          <svg v-if="tabs.pinned.has(document)" class="code-tab-pin ui-control-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m9 2 5 5-2 1-2 4-6-6 4-2zM7 9l-5 5" />
          </svg>
          <span class="mod-tab-name ui-text-truncate">{{ name }}</span>
          <span v-if="document.readOnly" class="code-readonly"><slot name="readonly" :file="document">引用，只读</slot></span>
          <span v-if="notice(document)" class="code-tab-notice ui-text-small">{{ notice(document) }}</span>
          <slot name="issues" :file="document" />
          <span :class="status(document).className" :title="status(document).label" aria-hidden="true" />
        </button>
        <button
          class="mod-tab-close ui-button ui-control-button ui-text-muted ui-layout-grid ui-control-reset ui-control-pointer"
          :aria-label="`关闭 ${name}`"
          @click="emit('close', document)"
        >
          <svg class="mod-tab-close-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
        </button>
      </div>
    </div>
  </nav>
</template>
<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
import { pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import { writeClipboardText } from '@/shared/runtime/clipboard.runtime';
import type { TextFile } from '@/app/composables/text-file-editing/use-text-file';
import { fileTabStatus } from '@/domain/text-file-editing/file-tabs';
const props = defineProps<{
  files: TextFile[];
  active: TextFile | null;
  label: (file: TextFile) => string;
  tabs: Pick<
    ReturnType<typeof useTextFiles>,
    'root' | 'pin' | 'pinned' | 'preview' | 'keep' | 'modified' | 'closeFiles' | 'refresh' | 'closed'
  >;
}>();
const emit = defineEmits<{
  activate: [file: TextFile];
  reopen: [];
  compare: [file: TextFile, vertical: boolean];
  close: [file: TextFile];
  move: [file: TextFile, target: TextFile, after: boolean];
}>();
function notice(file: TextFile) {
  if (file.problem.value) return file.problem.value.code === 'text.missing' ? '已删除' : '读取异常';
  if (file.session.hasPendingExternalValue.value) return '外部更新';
  if (file.pendingPath.value) return '待改名';
  if (file.group.value?.saveGroup()) return '关联修改';
  return '';
}
function description(file: TextFile) {
  return [
    props.tabs.preview.value === file ? '临时预览' : '',
    props.tabs.pinned.has(file) ? '已固定' : '',
    notice(file),
    status(file).label,
  ]
    .filter(Boolean)
    .join(' · ');
}
const capturedFile = (target: HTMLElement) => {
  const path = target.closest<HTMLElement>('[data-tab-path]')?.dataset.tabPath;
  return props.files.find((file) => file.path.value === path);
};
useContextMenuScope({
  identity: () => JSON.stringify(props.files.map((file) => [file.path.value, props.tabs.pinned.has(file)])),
  canRefresh: (target) => capturedFile(target)?.readOnly === false,
  refresh: (current, target) => props.tabs.refresh(current, capturedFile(target)!),
  actions(target) {
    const file = capturedFile(target);
    if (!file) return [];
    const tabs = props.tabs,
      path = file.path.value;
    const unpinned = props.files.filter((item) => !tabs.pinned.has(item));
    const close = (label: string, files: TextFile[]) => ({ label, disabled: !files.length, run: () => tabs.closeFiles(files) });
    return [
      { label: tabs.pinned.has(file) ? '取消固定' : '固定标签', run: () => tabs.pin(file) },
      ...(tabs.preview.value === file ? [{ label: '保持打开', run: () => tabs.keep(file) }] : []),
      { label: '在右侧对照', run: () => emit('compare', file, false) },
      { label: '在下方对照', run: () => emit('compare', file, true) },
      close('关闭', [file]),
      close(
        '关闭其他标签',
        unpinned.filter((item) => item !== file),
      ),
      close(
        '关闭右侧标签',
        props.files.slice(props.files.indexOf(file) + 1).filter((item) => !tabs.pinned.has(item)),
      ),
      close(
        '关闭已保存标签',
        unpinned.filter((item) => !tabs.modified(item)),
      ),
      close('关闭全部标签', [...props.files]),
      { label: '重新打开已关闭标签', disabled: !tabs.closed.length, run: () => emit('reopen') },
      { label: '复制路径', run: () => writeClipboardText(path) },
      ...(pathBelongsToRoot(path, tabs.root)
        ? [{ label: '复制相对路径', run: () => writeClipboardText(relativePathFromRoot(tabs.root, path)) }]
        : []),
    ];
  },
});
const dragged = shallowRef<TextFile | null>(null);
const target = shallowRef<TextFile | null>(null),
  dropAfter = ref(false),
  list = useTemplateRef<HTMLElement>('list');
let frame = 0,
  scroll = 0;
function status(file: TextFile) {
  return fileTabStatus(file.dirty.value, Boolean(file.problem.value), file.session.savingStatus.value, file.readOnly);
}
function revealTab() {
  const area = list.value;
  const selected = area?.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement;
  if (!area || !selected) return;
  const bounds = selected.getBoundingClientRect(),
    viewport = area.getBoundingClientRect();
  if (bounds.left < viewport.left || bounds.width > viewport.width) area.scrollLeft += bounds.left - viewport.left;
  else if (bounds.right > viewport.right) area.scrollLeft += bounds.right - viewport.right;
}
const observer = new ResizeObserver(revealTab);
onMounted(() => observer.observe(list.value!));
onScopeDispose(() => observer.disconnect());
// 文件仍逐一进入保存和同步集合。批量追加只合并标签名称和挂载，切换、改名与关闭立即交付。
const shown = shallowRef<{ document: TextFile; name: string }[]>([]);
let renderFrame = 0;
function publish() {
  cancelAnimationFrame(renderFrame);
  renderFrame = 0;
  shown.value = props.files.map((document) => ({ document, name: props.label(document) }));
}
const paths = computed(() => props.files.map((file) => file.path.value));
watch(
  [() => props.active, paths],
  ([active, order], [previous, before]) => {
    if (order === before && !renderFrame) return;
    if (!before || active !== previous || order.length <= before.length) publish();
    else if (!renderFrame) renderFrame = requestAnimationFrame(publish);
  },
  { immediate: true },
);
watch([shown, () => props.active], revealTab, { flush: 'post' });
onScopeDispose(() => cancelAnimationFrame(renderFrame));
function wheel(event: WheelEvent) {
  const area = list.value!;
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.deltaX || area.scrollWidth <= area.clientWidth) return;
  const left = area.scrollLeft;
  const unit =
    event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? area.clientWidth
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? area.clientHeight
        : 1;
  area.scrollLeft += event.deltaY * unit;
  if (area.scrollLeft !== left) event.preventDefault();
}
function dragOver(event: DragEvent, file: TextFile) {
  if (!dragged.value) return;
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  target.value = file;
  dropAfter.value = event.clientX > bounds.x + bounds.width / 2;
  const area = list.value!.getBoundingClientRect();
  scroll = event.clientX < area.left + 32 ? -12 : event.clientX > area.right - 32 ? 12 : 0;
  if (!frame) frame = requestAnimationFrame(scrollDrag);
}
function scrollDrag() {
  list.value!.scrollLeft += scroll;
  frame = scroll ? requestAnimationFrame(scrollDrag) : 0;
}
function endDrag() {
  dragged.value = target.value = null;
  cancelAnimationFrame(frame);
  frame = scroll = 0;
}
function drop(file: TextFile) {
  if (dragged.value) emit('move', dragged.value, file, dropAfter.value);
  endDrag();
}
onScopeDispose(endDrag);
</script>
