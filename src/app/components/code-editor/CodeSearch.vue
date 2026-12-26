<template>
  <aside v-show="visible" class="code-search code-project-tree ui-content-column" aria-label="项目搜索" @keydown.capture="keys">
    <div class="ui-control-between">
      <strong>项目搜索</strong>
      <div class="ui-control-row">
        <CodeToolButton
          label="切换替换 (Ctrl+Shift+H)"
          path="M2 5h10L9 2m5 9H4l3 3"
          :pressed="options.replace"
          @click="options.replace = !options.replace"
        />
        <CodeToolButton label="筛选文件" path="M2 3h12l-5 6v4H7V9z" :pressed="filters" @click="filters = !filters" />
        <CodeToolButton v-if="busy" label="停止搜索" path="M4 4h8v8H4z" @click="cancel" />
        <CodeToolButton v-else label="重新搜索" path="M13 7a5 5 0 1 0-1 5M13 2v5H8" :disabled="!options.term" @click="refresh" />
        <CodeToolButton label="返回项目文件" path="m4 4 8 8m0-8-8 8" @click="emit('close')" />
      </div>
    </div>
    <n-input
      ref="input"
      size="small"
      v-model:value="options.term"
      clearable
      placeholder="查找项目正文"
      :input-props="{ 'aria-label': '查找项目正文', spellcheck: false }"
    />
    <n-input
      v-if="options.replace"
      size="small"
      v-model:value="options.replacement"
      clearable
      :placeholder="options.regex ? '替换为，可用 $1、$&' : '替换为，留空即删除'"
      :input-props="{ 'aria-label': '项目替换为', spellcheck: false }"
    />
    <div class="code-palette-tools action-group">
      <n-button
        v-for="item of flags"
        :key="item.key"
        size="tiny"
        secondary
        :type="options[item.key] ? 'primary' : 'default'"
        :aria-pressed="options[item.key]"
        :aria-label="item.name"
        :title="item.name"
        @click="options[item.key] = !options[item.key]"
        >{{ item.text }}</n-button
      >
      <n-select
        size="tiny"
        class="code-search-scope ui-content-fill"
        aria-label="搜索来源"
        v-model:value="options.scope"
        :options="searchScopes"
      />
    </div>
    <template v-if="filters">
      <n-input
        v-model:value="options.include"
        size="small"
        clearable
        placeholder="包含，如 src/**, *.wpn"
        :input-props="{ 'aria-label': '包含文件' }"
      />
      <n-input
        v-model:value="options.exclude"
        size="small"
        clearable
        placeholder="排除，如 build, out"
        :input-props="{ 'aria-label': '排除文件' }"
      />
    </template>
    <span v-else-if="options.include || options.exclude" class="ui-text-small ui-text-muted ui-text-truncate" :title="conditions">{{
      conditions
    }}</span>
    <div v-if="options.replace" class="code-palette-tools action-group">
      <n-button size="tiny" :disabled="!canReview" type="primary" @click="review = true">预览替换 {{ selected }} 处</n-button>
      <n-button size="tiny" quaternary :disabled="!editable.length" @click="toggle(editable, Boolean(omitted.size))">{{
        omitted.size ? '全选' : '清空选择'
      }}</n-button>
    </div>
    <span class="ui-text-muted ui-text-small" role="status">{{ status }}</span>
    <span v-if="message" class="ui-text-small" role="status">{{ message }}</span>
    <span v-if="problem" class="ui-notice" role="alert">{{ problem }}</span>
    <details v-if="progress.problems.length" class="ui-text-small ui-content-scroll">
      <summary>{{ progress.problems.length }} 份读取失败</summary>
      <p v-for="issue in progress.problems" :key="issue.path" class="ui-text-wrap">{{ issue.path }} · {{ issue.message }}</p>
    </details>
    <div ref="list" class="ui-content-scroll ui-content-fill">
      <p v-if="!options.term" class="ui-text-muted">输入关键词，优先查找已打开的正文。引用和 Core 只读。</p>
      <section v-for="{ group, hits } in shown" :key="group.file.key" class="code-hit-group">
        <div class="code-hit-row ui-control-row">
          <n-checkbox
            v-if="options.replace && !group.file.source.readOnly"
            :checked="checked(group)"
            :indeterminate="mixed(group)"
            :disabled="!changes(group).length"
            :aria-label="'选择文件 ' + group.file.relative"
            @update:checked="toggle(changes(group), $event)"
          />
          <button
            class="code-hit-title ui-control-row ui-control-button ui-button ui-text-normal ui-content-fill"
            :aria-expanded="!collapsed.has(group.file.key)"
            :title="group.file.path"
            @click="fold(group.file.key)"
          >
            <span class="ui-text-truncate ui-content-fill">{{ group.file.name }}</span><span class="ui-text-small ui-text-muted">{{
              group.hits.length
            }}</span>
          </button>
        </div>
        <div class="ui-text-muted ui-text-small ui-text-path ui-text-truncate" :title="group.file.path">
          {{ group.draft ? '草稿 · ' : group.file.source.readOnly ? '只读 · ' : '' }}{{ group.file.source.label }} /
          {{ group.file.relative }}
        </div>
        <div v-for="hit in hits" :key="hit.from" class="code-hit-row ui-control-row">
          <n-checkbox
            v-if="options.replace && !group.file.source.readOnly"
            :aria-label="label(hit)"
            :disabled="!changedHit(group, hit)"
            :checked="changedHit(group, hit) && !omitted.has(hit)"
            @update:checked="toggle([hit], $event)"
          />
          <button
            class="code-hit ui-button ui-control-button ui-control-row ui-content-fill"
            :class="{ 'code-hit-current': current === hit }"
            :title="label(hit) + '\n' + hit.prefix + hit.value + hit.suffix"
            @click="jump(group, hit)"
          >
            <span class="ui-text-small ui-text-muted">{{ hit.line }}</span>
            <span class="ui-text-truncate ui-text-path"
              ><span class="ui-text-muted">{{ hit.prefix.slice(-14) }}</span
              ><mark>{{ hit.value || '∣' }}</mark
              >{{ hit.suffix }}</span
            >
          </button>
        </div>
      </section>
      <n-button v-if="showLimit < resultCount" size="tiny" @click="showLimit += 100">显示更多</n-button>
    </div>
    <CodeReview v-if="review" :search="search" />
  </aside>
</template>
<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import type { InputInst } from 'naive-ui/es/input';
import type { useCodeEditorWindow } from '@/app/composables/code-editor/use-code-editor-window';
import { changedHit, useProjectSearch, type HitGroup } from '@/app/composables/code-editor/use-project-search';
import { searchScopes } from '@/app/composables/code-editor/use-code-scan';
import type { CodeHit } from '@/app/composables/code-editor/code-search';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import CodeToolButton from './CodeToolButton.vue';
import CodeReview from './CodeReview.vue';

const props = defineProps<{ host: ReturnType<typeof useCodeEditorWindow>; visible: boolean }>();
const emit = defineEmits<{ close: []; focus: [] }>();
const feedback = useAppFeedback();
const search = useProjectSearch(props.host);
const { enabled, options, groups, count, progress, busy, problem, message, selected, omitted, canReview, review, cancel, refresh } = search;
const input = useTemplateRef<InputInst>('input'),
  list = useTemplateRef<HTMLElement>('list');
const flags = [
  { key: 'sensitive', name: '区分大小写', text: 'Aa' },
  { key: 'word', name: '全字匹配', text: 'ab' },
  { key: 'regex', name: '正则表达式', text: '.*' },
] as const;
const filters = ref(false);
const conditions = computed(() =>
  [options.include && '包含 ' + options.include, options.exclude && '排除 ' + options.exclude].filter(Boolean).join(' · '),
);
const status = computed(() => {
  const stats = progress.value;
  if (!options.term) return 'Ctrl+Shift+F 查找 · Ctrl+Shift+H 替换';
  return [
    busy.value ? '搜索中' : '',
    count.value + ' 处，' + groups.value.length + ' 份文件',
    '已查 ' + stats.processed,
    stats.binary ? '二进制 ' + stats.binary : '',
    stats.large ? '超限 ' + stats.large : '',
  ]
    .filter(Boolean)
    .join(' · ');
});
const changes = (group: HitGroup) => group.hits.filter((hit) => changedHit(group, hit));
const editable = computed(() => groups.value.flatMap(changes));
const checked = (group: HitGroup) => changes(group).length > 0 && changes(group).every((hit) => !omitted.has(hit));
const mixed = (group: HitGroup) => !checked(group) && changes(group).some((hit) => !omitted.has(hit));
const toggle = (hits: CodeHit[], selected: boolean) => {
  for (const hit of hits)
    if (selected) omitted.delete(hit);
    else omitted.add(hit);
};
const collapsed = ref(new Set<string>());
const showLimit = ref(100);
const current = shallowRef<CodeHit>();
const resultCount = computed(() => groups.value.reduce((sum, g) => sum + (collapsed.value.has(g.file.key) ? 1 : g.hits.length), 0));

const shown = computed(() => {
  const result: { group: HitGroup; hits: CodeHit[] }[] = [];
  let remaining = showLimit.value;
  for (const group of groups.value) {
    if (remaining <= 0) break;
    const hits = collapsed.value.has(group.file.key) ? [] : group.hits.slice(0, remaining);
    result.push({ group, hits });
    remaining -= Math.max(1, hits.length);
  }
  return result;
});
function fold(key: string) {
  if (collapsed.value.has(key)) collapsed.value.delete(key);
  else collapsed.value.add(key);
}
const label = (hit: CodeHit) => '第 ' + hit.line + ' 行，第 ' + hit.column + ' 列';
async function jump(group: HitGroup, hit: CodeHit) {
  current.value = hit;
  try {
    await props.host.analysis.visit({ file: group.file.path, range: { start: hit.from, end: hit.to } });
  } catch (error) {
    feedback.error(error, '定位搜索结果失败');
  }
}
function keys(event: KeyboardEvent) {
  if (event.isComposing) {
    event.stopPropagation();
    return;
  }
  if ((event.target as HTMLElement).closest('.n-select')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (busy.value) cancel();
    else emit('close');
    return;
  }
  const fromInput = (event.target as HTMLElement).closest('input[type="text"], input:not([type])');
  if (event.key === 'Enter' && fromInput && (busy.value || !groups.value.length)) {
    event.preventDefault();
    refresh();
    return;
  }
  if (!fromInput || !['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
  const range = shown.value.flatMap(({ group, hits }) => hits.map((hit) => ({ hit, group })));
  if (!range.length) return;
  event.preventDefault();
  event.stopPropagation();
  const index = range.findIndex((entry) => entry.hit === current.value);
  if (event.key === 'Enter') {
    const item = range[Math.max(0, index)]!;
    void jump(item.group, item.hit);
    return;
  }
  const next =
    index === -1
      ? event.key === 'ArrowDown'
        ? 0
        : range.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + range.length) % range.length;
  current.value = range[next]!.hit;
  void nextTick(() => list.value?.querySelector('.code-hit-current')?.scrollIntoView({ block: 'nearest' }));
}
watch(
  () => props.visible,
  (value) => {
    enabled.value = value;
  },
  { immediate: true },
);
watch(review, (shown) => {
  if (shown) return;
  void nextTick(() => {
    if (!props.visible) return;
    if (message.value && !problem.value) emit('focus');
    else input.value?.focus();
  });
});
watch(progress, () => {
  current.value = undefined;
  collapsed.value.clear();
  showLimit.value = 100;
  if (list.value) list.value.scrollTop = 0;
});
function open(replace: boolean, term?: string) {
  options.replace = replace;
  if (term) options.term = term;
  void nextTick(() => {
    input.value?.focus();
    input.value?.select();
  });
}
defineExpose({ open });
</script>
