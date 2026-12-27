<template>
  <aside class="code-project-tree ui-content-column" aria-label="项目文件">
    <div class="code-project-tools ui-layout-grid" @keydown.capture="keepInputComposition">
      <n-input
        :value="project.searchText.value"
        clearable
        placeholder="搜索文件名"
        :input-props="{ 'aria-label': '搜索项目文件' }"
        @update:value="project.setSearch"
        @keydown.enter.prevent="run(project.search)"
      />
      <div class="ui-control-row">
        <template v-if="files">
          <CodeToolButton
            label="新建文件"
            :disabled="!files.owner.value"
            path="M9 2H3v12h10V6L9 2v4h4m-8 4h6m-3-3v6"
            @click="create('createFile')"
          />
          <CodeToolButton
            label="新建目录"
            :disabled="!files.owner.value"
            path="M1 4V2h5l2 2h7v10H1zM5 9h6M8 6v6"
            @click="create('createDirectory')"
          />
        </template>
        <CodeToolButton
          label="定位当前文件"
          path="M8 1v4m0 6v4M1 8h4m6 0h4M8 3a5 5 0 1 0 0 10 5 5 0 1 0 0-10"
          :disabled="!activePath || !project.sourceFor(activePath)"
          @click="run(() => reveal(true))"
        />
        <CodeToolButton
          label="跟随当前文件"
          path="M6 5H4a3 3 0 1 0 0 6h2m4 0h2a3 3 0 1 0 0-6h-2M5 8h6"
          :pressed="follow"
          @click="follow = !follow"
        />
        <CodeToolButton label="全部折叠" path="M3 2h10v12H3zM5 8h6" @click="project.collapseAll" />
        <CodeToolButton label="刷新项目" path="M13 7a5 5 0 1 0 0 3m0-8v5H8" @click="run(project.refresh)" />
      </div>
    </div>
    <div ref="tree" class="code-rows ui-content-scroll ui-content-fill" @scroll="recordScroll">
      <p v-if="project.problem.value" role="status">{{ project.problem.value }}</p>
      <section
        v-for="(entry, index) in project.branches"
        :key="entry.source.sessionId + ':' + entry.source.directory"
        :data-code-branch="index"
        @dragstart="dragStart($event, entry)"
        @dragend="dragEnd"
        @dragover="drag($event, entry)"
        @drop="drag($event, entry, true)"
        @dragleave="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) && (drop = null)"
      >
        <button
          class="code-project-heading ui-button ui-control-row ui-control-button ui-text-reset ui-text-soft ui-text-small"
          :class="{ 'code-drop': !entry.source.readOnly && drop === '' }"
          :aria-expanded="entry.opened"
          :aria-label="entry.source.label + (entry.source.readOnly ? ' (引用，只读)' : '')"
          :title="entry.source.modRoot"
          @click="run(() => toggle(entry))"
        >
          <svg class="code-project-chevron ui-control-icon" :class="{ opened: entry.opened }" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m6 4 4 4-4 4" />
          </svg>
          <span class="ui-text-truncate">{{ entry.source.label }}</span><span v-if="entry.source.readOnly" class="code-readonly"
            >引用，只读</span
          >
        </button>
        <div
          v-show="entry.opened"
          class="file-browser-tree"
          tabindex="0"
          :aria-label="entry.source.label + ' 文件'"
          @keydown.capture="navigate($event, entry)"
        >
          <p v-if="entry.browser.view.loading" role="status">正在搜索…</p>
          <p v-if="entry.browser.view.directories.get(entry.source.directory)?.loading" role="status">正在读取目录…</p>
          <p v-if="entry.browser.view.error" role="status">{{ entry.browser.view.error }}</p>
          <template v-for="[directory, state] in entry.browser.view.directories" :key="directory ?? ''">
            <n-button v-if="state.error" size="tiny" @click="run(() => entry.browser.actions.load(directory, true))"
              >{{ directory ?? '项目' }}：读取失败，重试</n-button
            >
          </template>
          <CodeProjectNodes
            v-if="entry.opened && entry.browser.view.rows.length"
            ref="nodes"
            :entry="entry"
            :project="project"
            :run="run"
            :draggable="!!files && !entry.source.readOnly"
            :dragging="dragging"
            :drop="drop"
            @expand="changeTree(entry, () => entry.browser.actions.setExpanded($event))"
          />
          <p
            v-if="
              !entry.browser.view.loading &&
              !entry.browser.view.directories.get(entry.source.directory)?.loading &&
              !entry.browser.view.nodes.length
            "
            class="ui-text-muted"
          >
            {{ project.searchText.value ? '未找到匹配项' : '空文件夹' }}
          </p>
        </div>
      </section>
    </div>
  </aside>
</template>
<script setup lang="ts">
import { keepInputComposition } from '@/shared/runtime/field-inputs';
import type { useCodeProject, CodeProjectBranch } from '@/app/composables/code-editor/use-code-project';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import CodeToolButton from './CodeToolButton.vue';
import { nextTick, onMounted, onScopeDispose, ref, useTemplateRef, watch } from 'vue';
import CodeProjectNodes from './CodeProjectNodes.vue';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
import { codeFileParent, type useCodeFileActions } from '@/app/composables/code-editor/use-code-file-actions';
import { pathBasename } from '@/shared/lib/paths';
const props = defineProps<{
  project: ReturnType<typeof useCodeProject>;
  files?: ReturnType<typeof useCodeFileActions>;
  activePath?: string;
}>();
useContextMenuScope({
  identity: () => JSON.stringify(props.project.sources.value),
  actions(target) {
    const node = fromElement(target);
    return node && props.files ? props.files.menu(node.entry.source, node.path, node.directory) : [];
  },
  refresh: () => props.project.refresh(),
  canRefresh: () => Boolean(props.project.sources.value),
});
const tree = useTemplateRef<HTMLElement>('tree');
const nodes = useTemplateRef<InstanceType<typeof CodeProjectNodes>[]>('nodes');
// At the bottom the first child may mount late. Follow a manual expansion only until the user scrolls again.
let opening: { entry: CodeProjectBranch; path?: string; top: number } | undefined;
function changeTree(entry: CodeProjectBranch, action: () => void) {
  props.project.cancelReveal();
  const { view } = entry.browser;
  const before = view.expanded;
  action();
  opening = undefined;
  if (view.expanded.length > before.length) {
    const previous = new Set(before);
    const path = view.expanded.find((value) => !previous.has(value));
    if (path) opening = { entry, path, top: tree.value!.scrollTop };
  }
}
async function toggle(entry: CodeProjectBranch) {
  props.project.cancelReveal();
  opening = entry.opened ? undefined : { entry, top: tree.value!.scrollTop };
  await props.project.toggle(entry);
  await nextTick();
  if (opening?.entry === entry && !opening.path && !entry.browser.view.rows.length) {
    if (tree.value?.scrollTop === opening.top) groupFor(entry)?.firstElementChild?.scrollIntoView({ block: 'nearest' });
    opening = undefined;
  }
}
function showFirstChild(box: HTMLElement, limit: number) {
  if (!opening) return;
  const { entry, path, top } = opening;
  if (
    !entry.opened ||
    top !== box.scrollTop ||
    !props.project.branches.includes(entry) ||
    (path && !entry.browser.view.expanded.includes(path))
  ) {
    opening = undefined;
    return;
  }
  const bottom = nodes.value?.find((node) => node.$props.entry === entry)?.firstChildBottom(path);
  if (bottom === undefined) return;
  opening = undefined;
  if (bottom <= limit) return;
  box.scrollTop += Math.ceil(bottom - limit);
  props.project.setScroll(box.scrollTop);
}
function measure() {
  const box = tree.value;
  if (!box) return;
  const bounds = box.getBoundingClientRect();
  if (!bounds.height) return;
  showFirstChild(box, bounds.bottom);
  for (const branch of nodes.value ?? []) branch.measure(bounds.top, bounds.bottom);
}
watch(
  () => props.project.searchText.value,
  () => {
    opening = undefined;
  },
);
const observer = new ResizeObserver(measure);
onMounted(() => {
  observer.observe(tree.value!);
  measure();
});
onScopeDispose(() => observer.disconnect());
watch(
  () => [
    props.project.scrollTop.value,
    Boolean(props.project.searchText.value.trim()),
    props.project.branches.map((entry) => entry.opened && entry.browser.view.rows),
  ],
  async () => {
    await nextTick();
    if (tree.value) tree.value.scrollTop = props.project.scrollTop.value;
    measure();
  },
);
function recordScroll(event: Event) {
  props.project.setScroll((event.currentTarget as HTMLElement).scrollTop);
  measure();
}
const feedback = useAppFeedback();
function run(action: () => Promise<unknown>) {
  void action().catch((error) => feedback.error(error, '读取项目文件失败'));
}
const follow = defineModel<boolean>('follow', { default: true });
function groupFor(entry: CodeProjectBranch) {
  return tree.value?.querySelectorAll('.file-browser-tree')[props.project.branches.indexOf(entry)];
}
function scrollToSelection(entry: CodeProjectBranch) {
  groupFor(entry)?.querySelector('.n-tree-node--selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  measure();
}
async function reveal(explicit = false) {
  if (!props.activePath || (!follow.value && !explicit)) return;
  opening = undefined;
  const selected = await props.project.reveal(props.activePath, explicit);
  if (!selected) return;
  await nextTick();
  if (selected.entry.browser.view.selected[0] === selected.path) scrollToSelection(selected.entry);
}
watch(
  [() => props.activePath, follow],
  () => {
    props.project.cancelReveal();
    run(() => reveal());
  },
  { immediate: true },
);
onScopeDispose(props.project.cancelReveal);
function fromElement(target: HTMLElement) {
  const index = target.closest<HTMLElement>('[data-code-branch]')?.dataset.codeBranch;
  if (index === undefined) return;
  const entry = props.project.branches[Number(index)];
  if (!entry) return;
  const node = target.closest<HTMLElement>('[data-code-path]');
  if (node?.dataset.codeKind === 'restricted' || node?.dataset.codeKind === 'status') return;
  return { entry, path: node?.dataset.codePath ?? entry.source.directory ?? '', directory: node?.dataset.codeKind !== 'file' };
}
function selection(entry: CodeProjectBranch) {
  const section = tree.value?.querySelectorAll<HTMLElement>('[data-code-branch]')[props.project.branches.indexOf(entry)];
  if (!section) return;
  const selected = section.querySelector<HTMLElement>('.n-tree-node--selected');
  return fromElement(selected ?? section);
}
function create(kind: 'createFile' | 'createDirectory') {
  const entry = props.project.branches.find((item) => !item.source.readOnly);
  if (!entry) return;
  const selected = entry.opened ? selection(entry) : undefined;
  props.files?.begin(kind, selected?.path, selected?.directory);
}
const dragging = ref('');
const drop = ref<string | null>(null);
function dragStart(event: DragEvent, entry: CodeProjectBranch) {
  const node = fromElement(event.target as HTMLElement);
  if (!node?.path || entry.source.readOnly || !props.files || !event.dataTransfer) return;
  dragging.value = node.path;
  event.dataTransfer.setData('application/x-code-file', node.path);
  event.dataTransfer.effectAllowed = 'copyMove';
}
function dragEnd() {
  dragging.value = '';
  drop.value = null;
}
function drag(event: DragEvent, entry: CodeProjectBranch, commit = false) {
  if (!dragging.value || entry.source.readOnly || !event.dataTransfer) return;
  const node = fromElement(event.target as HTMLElement);
  const from = dragging.value;
  if (
    !node?.directory ||
    node.path === from ||
    node.path.startsWith(from + '/') ||
    (node.path === codeFileParent(from) && !event.ctrlKey)
  ) {
    drop.value = null;
    return;
  }
  event.preventDefault();
  const copying = event.ctrlKey;
  event.dataTransfer.dropEffect = copying ? 'copy' : 'move';
  drop.value = node.path;
  if (commit) {
    dragEnd();
    props.files?.begin(copying ? 'copy' : 'move', from, false, (node.path ? node.path + '/' : '') + pathBasename(from));
  }
}
function navigate(event: KeyboardEvent, entry: CodeProjectBranch) {
  if (
    !event.isComposing &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    ['F2', 'Insert', 'Delete'].includes(event.key)
  ) {
    if (!props.files || entry.source.readOnly) return;
    const selected = selection(entry);
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || !selected) return;
    if (event.key === 'Insert') props.files.begin('createFile', selected.path, selected.directory);
    else if (selected.path) props.files.begin(event.key === 'Delete' ? 'delete' : 'move', selected.path, selected.directory);
    return;
  }
  if (
    event.isComposing ||
    !['Enter', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key) ||
    (event.target as HTMLElement).closest('button')
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  changeTree(entry, () => entry.browser.actions.navigate(event.key));
  void nextTick(() => scrollToSelection(entry));
}
</script>
