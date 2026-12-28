<template>
  <div v-if="shown" class="code-palette-layer" @mousedown.self.prevent="close">
    <section class="code-palette ui-content-surface ui-control-border ui-content-column" role="dialog" aria-label="快速导航" @keydown="key">
      <n-input
        ref="input"
        v-model:value="value"
        :input-props="{
          'aria-label': label,
          role: 'combobox',
          'aria-controls': 'code-choices',
          'aria-expanded': true,
          'aria-activedescendant': items.length ? 'code-choice-' + cursor : undefined,
          spellcheck: false,
        }"
        :placeholder="placeholder"
      />
      <div class="code-palette-tools ui-control-row">
        <n-button
          v-for="mode in modes"
          :key="mode.prefix"
          size="tiny"
          quaternary
          :type="mode === current ? 'primary' : 'default'"
          :title="mode.shortcut"
          :disabled="mode.document && !file"
          @click="show(mode.prefix)"
          >{{ mode.name }}</n-button
        >
        <span class="ui-content-fill" />
        <span class="ui-text-muted ui-text-small" role="status">{{
          loading ? '读取中…' : matches.total ? cursor + 1 + ' / ' + matches.total : '0 项'
        }}</span>
      </div>
      <div
        v-if="projectMode || filesMode"
        class="code-palette-tools ui-control-row"
        role="group"
        :aria-label="projectMode ? '符号来源' : '文件来源'"
      >
        <n-button
          v-for="item in searchScopes"
          :key="item.value"
          size="tiny"
          quaternary
          :type="item.value === scope ? 'primary' : 'default'"
          :aria-pressed="item.value === scope"
          @click="
            scope = item.value;
            input?.focus();
          "
          >{{ item.label }}</n-button
        >
      </div>
      <p v-if="problem" class="ui-notice" role="alert">{{ problem }}</p>
      <CodeRows
        id="code-choices"
        ref="list"
        role="listbox"
        :aria-label="label"
        :items="items"
        :height="32"
        :anchor="cursor"
        v-slot="{ item, index: i }"
      >
        <button
          :aria-posinset="i + 1"
          :id="'code-choice-' + i"
          :aria-setsize="items.length"
          type="button"
          role="option"
          tabindex="-1"
          :aria-selected="i === cursor"
          :title="[item.name, item.detail, item.hint].filter(Boolean).join('\n')"
          class="code-palette-entry ui-control-row ui-control-button ui-button ui-text-normal"
          @mousedown.prevent
          @click="choose(item)"
        >
          <strong class="ui-text-truncate" :class="{ 'ui-text-path': current.prefix !== '>' }">{{ item.name }}</strong>
          <span class="ui-text-muted ui-text-truncate ui-content-fill ui-text-small" :class="{ 'ui-text-path': current.prefix !== '>' }">{{
            item.detail
          }}</span>
          <span v-if="item.hint" class="ui-text-truncate ui-text-soft ui-text-small">{{ item.hint }}</span>
        </button>
      </CodeRows>
      <p v-if="!items.length && !loading && !problem" class="ui-text-muted" role="status">{{ empty }}</p>
    </section>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue';
import CodeRows from './CodeRows.vue';
import type { InputInst } from 'naive-ui/es/input';
import { fileChoices, parseQuickPath, parseQuickLine, quickMatches, type CodeChoice } from '@/app/composables/code-editor/quick-open';
import type { useCodeEditorWindow } from '@/app/composables/code-editor/use-code-editor-window';
import type { CodeScope } from '@/app/composables/code-editor/use-code-catalog';
import { searchScopes } from '@/app/composables/code-editor/use-code-scan';
import { useCodeSymbols } from '@/app/composables/code-editor/use-code-symbols';
import { sourceSymbols } from '@/app/composables/code-editor/code-symbols';
import { displayOffset } from '@/shared/runtime/text-document';
import { useAppFeedback } from '@/app/composables/use-app-feedback';

const props = defineProps<{ host: ReturnType<typeof useCodeEditorWindow>; commands: CodeChoice[]; overview: boolean }>();
const emit = defineEmits<{ focus: [] }>();
const feedback = useAppFeedback();
const { active, analysis, project } = props.host;
const shown = ref(false),
  value = ref(''),
  cursor = ref(0);
const input = useTemplateRef<InputInst>('input'),
  list = useTemplateRef<{ reset: () => void; reveal: (index: number) => void }>('list');
const modes = [
  { prefix: '', name: '文件', shortcut: 'Ctrl+P', label: '快速打开文件', hint: '文件名、路径或 文件名:行:列' },
  { prefix: '>', name: '命令', shortcut: 'Ctrl+Shift+P', label: '执行命令', hint: '搜索命令' },
  { prefix: '@', name: '当前符号', shortcut: 'Ctrl+Shift+O', label: '查找当前文件符号', hint: '按名称查找', document: true },
  { prefix: '#', name: '项目符号', shortcut: 'Ctrl+T', label: '查找项目符号', hint: '类、方法、字段、表格列或配置项' },
  { prefix: ':', name: '行列', shortcut: 'Ctrl+G', label: '跳转到行列', hint: '行号或 行号:列号', document: true },
];
const current = computed(() => modes.find((mode) => mode.prefix && value.value.startsWith(mode.prefix)) ?? modes[0]!);
const context = shallowRef<CodeChoice[]>(),
  pending = ref(false);
const quick = computed(() => current.value.prefix === '>' && context.value !== undefined);
const label = computed(() => (quick.value ? '快速修复与生成' : current.value.label));
const query = computed(() => value.value.slice(current.value.prefix.length).trim());
const file = computed(() => (props.overview ? null : active.value));
const placeholder = computed(() => (quick.value ? '按当前位置筛选操作' : current.value.hint));
const filesMode = computed(() => shown.value && !current.value.prefix);
const projectMode = computed(() => shown.value && current.value.prefix === '#');
const listing = useCodeSymbols(props.host, projectMode);
const fileScope = ref<CodeScope>('all');
const scope = computed({
  get: () => (projectMode.value ? listing.scope.value : fileScope.value),
  set: (value: CodeScope) => {
    if (projectMode.value) listing.scope.value = value;
    else fileScope.value = value;
  },
});
const loading = computed(() =>
  quick.value ? pending.value : projectMode.value ? listing.busy.value : filesMode.value && project.catalog.loading(fileScope.value),
);
const problem = computed(() =>
  projectMode.value ? listing.problem.value : filesMode.value && (project.problem.value || project.catalog.problem(fileScope.value)),
);
watch([filesMode, fileScope, () => project?.catalog.generation.value], () => {
  if (filesMode.value) void project.catalog.load(fileScope.value);
});
const files = computed(() =>
  fileChoices(
    fileScope.value === 'all'
      ? project.catalog.files.value
      : project.catalog.files.value.filter((file) => project.catalog.inScope(file.source, fileScope.value)),
    [
      ...props.host.recent.value.map((item) => ({ path: item.path.value, readOnly: item.readOnly })),
      ...props.host.closed.slice().reverse(),
    ].filter((item) => project.catalog.recent(item.path, item.readOnly, fileScope.value)),
    (target) => analysis.visit({ file: target.path, line: target.line, column: target.column }),
    () => query.value,
  ),
);
function move(line: number, column: number) {
  const current = file.value;
  return current ? analysis.visit({ file: current.path.value, line, column }) : undefined;
}
const symbols = computed(() => {
  const target = file.value;
  if (!target || target.document.lightweight.value) return [];
  const content = target.document.content.value;
  const entries =
    (analysis.supports(target) ? analysis.current.value?.outline : null) ?? sourceSymbols(content, target.document.syntax.value);
  return entries.map((entry) => {
    // Filtering needs only names. Convert UTF-16 source offsets when a result is displayed or opened.
    const read = () => {
      const offset = displayOffset(content, entry.range.start);
      const line = content.text.lineAt(offset);
      return { line, column: offset - line.from + 1 };
    };
    let position: ReturnType<typeof read> | undefined;
    const locate = () => (position ??= read());
    return {
      name: entry.name,
      keywords: entry.name,
      get detail() {
        return locate().line.text.trim();
      },
      get hint() {
        return '第 ' + locate().line.number + ' 行';
      },
      run: () => {
        const { line, column } = locate();
        return move(line.number, column);
      },
    };
  });
});
const matches = computed(() => {
  const prefix = current.value.prefix;
  if (prefix === '>') return quickMatches(context.value ?? props.commands, query.value);
  if (prefix === '#') return quickMatches(listing.items.value, query.value);
  if (prefix === '@') return quickMatches(symbols.value, query.value);
  if (prefix === ':') {
    const point = parseQuickLine(query.value),
      doc = file.value?.document.state.value.doc;
    if (!point || !doc || point.line > doc.lines) return { items: [], total: 0 };
    const line = doc.line(point.line);
    const column = Math.min(point.column, line.length + 1);
    return {
      items: [{ name: '行 ' + point.line + '，列 ' + column, detail: line.text, run: () => move(point.line, column) }] as CodeChoice[],
      total: 1,
    };
  }
  return quickMatches(files.value, parseQuickPath(query.value).query);
});
const items = computed(() => matches.value.items);
const empty = computed(() => {
  if (current.value.document && !file.value) return '请先打开文件';
  if (current.value.prefix === ':') return '请输入 1 到 ' + file.value!.document.state.value.doc.lines + ' 之间的行号，可追加列号';
  if (current.value.prefix === '@' && file.value?.document.lightweight.value) return '文件中有超长行，已暂停显示大纲';
  if (quick.value && !query.value) return '当前位置没有可用修复或生成操作';
  return '没有匹配项';
});
watch([value, scope], () => {
  cursor.value = 0;
  list.value?.reset();
});
watch(
  () => (shown.value ? items.value.length : 0),
  (n) => {
    cursor.value = Math.max(0, Math.min(n - 1, cursor.value));
  },
);
let generation = 0;
async function suggest() {
  show('>');
  const token = generation;
  pending.value = true;
  context.value = [];
  try {
    const choices = await props.host.actions.suggestions();
    if (token === generation) context.value = choices;
  } finally {
    if (token === generation) pending.value = false;
  }
}
function show(prefix = '') {
  generation++;
  context.value = undefined;
  pending.value = false;
  value.value = prefix;
  cursor.value = 0;
  shown.value = true;
  void nextTick(() => input.value?.focus());
}
function close() {
  generation++;
  context.value = undefined;
  pending.value = false;
  shown.value = false;
  emit('focus');
}
async function choose(item: CodeChoice) {
  close();
  try {
    await item.run();
  } catch (error) {
    feedback.error(error, '快速导航失败');
  }
}
function key(event: KeyboardEvent) {
  if (event.isComposing) return;
  const name = event.key;
  if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp', 'PageUp', 'PageDown', 'Tab'].includes(name)) return;
  if (name === 'Enter' && (event.target as HTMLElement).closest('button')) return;
  event.preventDefault();
  event.stopPropagation();
  if (name === 'Escape') {
    close();
    return;
  }
  if (name === 'Enter') {
    const selected = items.value[cursor.value];
    if (selected) void choose(selected);
    return;
  }
  if (!matches.value.total) return;
  const step = name.startsWith('Page') ? 8 : 1;
  const next = cursor.value + (name.endsWith('Up') || (name === 'Tab' && event.shiftKey) ? -step : step);
  cursor.value = Math.min(items.value.length - 1, Math.max(0, next));
  list.value?.reveal(cursor.value);
}
defineExpose({ show, shown, close, suggest });
</script>
