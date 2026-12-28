<template>
  <section class="code-game-log ui-layout-row ui-layout-stack ui-content-fill" aria-label="游戏日志" :title="tail?.path">
    <div class="code-log-tools ui-control-row">
      <n-input
        v-model:value="term"
        size="small"
        clearable
        class="ui-content-fill"
        placeholder="筛选日志"
        :input-props="{ 'aria-label': '筛选日志' }"
        @keydown.esc="clear"
      />
      <n-popover v-model:show="settings" trigger="click" placement="top-end" :show-arrow="false">
        <template #trigger>
          <n-button
            size="tiny"
            secondary
            :type="scope !== 'all' || errors ? 'primary' : 'default'"
            aria-label="日志范围与编码"
            :aria-expanded="settings"
          >
            {{ scopeLabel }}{{ errors ? ' · 异常' : '' }} ▾
          </n-button>
        </template>
        <section class="code-view-tools ui-layout-grid" aria-label="日志选项">
          <n-select v-model:value="scope" size="small" aria-label="日志范围" :options="scopes" />
          <n-checkbox v-model:checked="errors">仅错误和异常</n-checkbox>
          <n-checkbox v-model:checked="follow">跟随末尾</n-checkbox>
          <n-select v-model:value="encoding" aria-label="日志编码" size="small" :options="logEncodings" />
          <span class="ui-text-muted ui-text-small">只显示日志末尾的 128 KiB。点击堆栈中的链接可打开源码。</span>
          <span v-if="tail" class="ui-text-path ui-text-small">{{ tail.path }}</span>
        </section>
      </n-popover>
      <n-button v-if="problem" size="tiny" :loading="loading" @click="reload">重新读取</n-button>
      <n-button v-else size="tiny" :aria-pressed="paused" @click="paused = !paused">{{ paused ? '继续' : '暂停' }}</n-button>
    </div>
    <div
      v-if="status"
      role="status"
      class="ui-text-small ui-text-truncate"
      :class="warning ? 'code-warning' : 'ui-text-muted'"
      :title="status"
    >
      {{ status }}
    </div>
    <TextEditorSurface
      ref="surface"
      class="code-reading-pane ui-content-fill"
      :document="document"
      label="游戏日志内容"
      :extensions="links"
      disabled
    />
  </section>
</template>
<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch, useTemplateRef } from 'vue';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import type { useCodeEditorWindow } from '@/app/composables/code-editor/use-code-editor-window';
import { decodeLog, filterGameLog, logEncodings, type LogScope } from '@/app/composables/code-editor/game-log';
import { useGameLogFilter } from '@/app/composables/code-editor/use-game-log-filter';
import { useGameLog } from '@/app/composables/code-editor/use-game-log';
import { createTextDocument, readTextContent } from '@/shared/runtime/text-document';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import TextEditorSurface from '@/shared/ui/TextEditorSurface.vue';

const props = defineProps<{ host: ReturnType<typeof useCodeEditorWindow>; visible: boolean; links: Extension }>();
const { tail, paused, problem, loading, reload } = useGameLog(() => props.visible);
const scopes = [
  { value: 'all', label: '全部' },
  { value: 'type', label: '本 Mod 类' },
  { value: 'package', label: '本 Mod 包' },
];
const scope = ref<LogScope>('all'),
  errors = ref(false),
  follow = ref(true),
  settings = ref(false),
  encoding = ref('utf-8'),
  term = ref('');
const scopeLabel = computed(() => scopes.find((item) => item.value === scope.value)!.label);
const local = useGameLogFilter(props.host, () => props.visible && scope.value !== 'all');
const decoded = computed(() => tail.value && decodeLog(tail.value, encoding.value));
const result = computed(() => filterGameLog(decoded.value?.text ?? '', term.value, scope.value, local.index.value, errors.value));
const warning = computed(() => problem.value || decoded.value?.problem || (scope.value !== 'all' && local.problem.value));
const status = computed(() => {
  if (warning.value) return warning.value;
  if (!tail.value) return '正在读取游戏日志';
  if (!tail.value.cursor) return '等待游戏生成日志 · ' + tail.value.path;
  if (local.busy.value) return '正在读取项目的 Java 声明';
  if (!result.value) return decoded.value?.text ? '没有匹配的日志记录' : '等待游戏写入日志';
  return tail.value.start ? '仅显示最近 128 KiB 内的完整行' : '';
});
function clear(event: KeyboardEvent) {
  if (!term.value || event.isComposing) return;
  event.stopPropagation();
  term.value = '';
}
const surface = useTemplateRef<InstanceType<typeof TextEditorSurface>>('surface');
const content = shallowRef(readTextContent(''));
const document = createTextDocument(content, ref(null), ref(0), createFieldInputs(), undefined, ref('starsector.log'));
watch(result, (text) => {
  content.value = readTextContent(text);
});
watch(
  [result, follow, () => props.visible],
  () => {
    if (!props.visible || !follow.value) return;
    const view = surface.value?.editorView();
    if (view) view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length, { y: 'end', x: 'start' }) });
  },
  { flush: 'post' },
);
onUnmounted(document.dispose);
</script>
