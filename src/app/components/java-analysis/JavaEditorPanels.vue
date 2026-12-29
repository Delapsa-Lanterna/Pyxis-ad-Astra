<template>
  <section v-if="panel" class="code-analysis-results ui-layout-row ui-layout-stack ui-layout-contained" aria-label="Java 分析结果">
    <header class="code-results-header ui-control-row ui-control-between">
      <div
        ref="strip"
        class="code-results-tabs ui-control-row ui-content-scroll"
        role="tablist"
        aria-label="分析结果分类"
        @wheel="wheel"
        @keydown="selectTab"
      >
        <n-button
          v-for="tab in tabs"
          :key="tab.key"
          size="small"
          role="tab"
          quaternary
          :aria-selected="selected === tab.key"
          :type="selected === tab.key ? 'primary' : 'default'"
          @click="selected = tab.key"
          >{{ tab.label }}</n-button
        >
      </div>
      <n-button size="small" quaternary circle aria-label="关闭结果面板" @click="emit('close')">
        <svg class="code-results-close ui-control-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
      </n-button>
    </header>
    <slot v-if="selected === 'diagnostics'" name="diagnostics" />
    <section
      ref="results"
      v-else-if="selected === 'references'"
      class="code-results-content ui-content-fill ui-content-scroll"
      aria-label="诊断与引用"
    >
      <h3 class="code-result-file ui-control-row">
        {{ analysis.navigationActions.find((action) => action.purpose === analysis.relation.value)?.label }}
        <span v-if="analysis.detail.value" class="ui-text-truncate ui-text-muted" :title="analysis.detail.value">{{
          analysis.detail.value.split('\n', 3).join(' · ')
        }}</span>
      </h3>
      <p v-if="analysis.referencesStale.value" class="ui-text-muted" role="status">源码已变化，请重新查找引用</p>
      <template v-else-if="analysis.referenceType.value">
        <slot name="configuration" :type-name="analysis.referenceType.value" />
        <h3 class="code-region-title">Java 引用 · {{ analysis.locations.value.length }}</h3>
      </template>
      <p v-else-if="!groupedResults.length" class="ui-text-muted">当前分析范围内没有匹配位置</p>
      <JavaReferenceRows :items="groupedResults" v-slot="{ item: entry, index }">
        <h3 v-if="entry.file !== groupedResults[index - 1]?.file" class="code-result-file ui-control-row ui-text-path" :title="entry.file">
          {{ pathBasename(entry.file) }} <span class="ui-text-truncate ui-text-muted">{{ entry.file }}</span>
        </h3>
        <button
          :title="entry.file"
          class="code-result-entry ui-button ui-control-row ui-control-button"
          :disabled="analysis.referencesStale.value"
          @click="run(() => analysis.locate(entry))"
        >
          <span class="code-location"
            ><span>{{ locationLabel(entry) }}</span
            ><span v-if="entry.sample" class="ui-text-muted">{{ entry.sample }}</span></span
          >
        </button>
      </JavaReferenceRows>
    </section>
    <section
      v-else-if="selected === 'changes'"
      class="code-results-content code-change-list ui-content-fill ui-content-scroll"
      aria-label="修改预览"
    >
      <div v-if="actions.prompt.value" class="code-review" data-java-refactor>
        <label class="ui-control-row"
          >{{ actions.prompt.value.label }}
          <n-input
            ref="identifier"
            :value="actions.input.value"
            @update:value="actions.updateInput"
            size="small"
            class="ui-content-fill"
            :placeholder="actions.prompt.value.hint"
            :input-props="{ 'aria-label': actions.prompt.value.hint }"
            :disabled="actions.stale.value || actions.preparing.value"
            @keydown.enter="
              (event: KeyboardEvent) => {
                if (!event.isComposing && actions.canSubmit.value) run(actions.submit);
              }
            "
          />
        </label>
        <p class="ui-notice" v-if="actions.stale.value">源码或工程已变化，请重新选择要修改的代码</p>
        <div class="action-group">
          <n-button size="small" :disabled="!actions.canSubmit.value" :loading="actions.preparing.value" @click="run(actions.submit)"
            >预览修改</n-button
          >
          <n-button size="small" @click="actions.cancel">取消</n-button>
        </div>
        <p v-for="item of actions.conflicts.value" :key="item" role="status">{{ item }}</p>
      </div>
      <p v-else-if="!actions.plan.value" class="ui-text-muted">选择 Java 修改操作后在此查看原文与改动</p>
      <JavaEditPreview v-else :analysis="analysis" :plan="actions.plan.value" :actions="actions">
        <template #configuration="{ typeName }"><slot name="configuration" :type-name="typeName" /></template>
      </JavaEditPreview>
      <footer v-if="actions.plan.value && !actions.prompt.value" class="code-results-actions action-group">
        <n-button
          v-if="!actions.plan.value.parameters?.length"
          type="primary"
          :disabled="!actions.canApply.value"
          :loading="actions.applying.value"
          @click="run(actions.apply)"
          >应用全部修改</n-button
        >
        <n-button :disabled="actions.applying.value" @click="actions.cancel">取消</n-button>
        <span v-if="actions.canApply.value" class="ui-text-muted">应用后可一次撤销，保存时才写入文件</span>
      </footer>
    </section>
    <slot v-else-if="selected === 'log'" name="log" />
    <section v-else :key="selected" class="code-results-content ui-content-fill ui-content-scroll">
      <slot name="project" :view="selected" />
    </section>
  </section>
</template>
<script setup lang="ts">
import { computed, watch, useTemplateRef } from 'vue';
import { useTabStrip } from '@/shared/runtime/use-tab-strip';
import type { CodePanel, JavaLocation } from '@/shared/types';
import JavaReferenceRows from './JavaReferenceRows.vue';
import type { InputInst } from 'naive-ui';
import JavaEditPreview from './JavaEditPreview.vue';
import { pathBasename } from '@/shared/lib/paths';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import type { useJavaActions } from '@/app/composables/java-analysis/use-java-actions';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useContextMenuScope } from '@/app/composables/use-context-menu';
const { analysis, actions, issueCount, refreshIssues, projectTools } = defineProps<{
  projectTools?: boolean;
  issueCount: number;
  refreshIssues: () => Promise<void>;
  panel: boolean;
  analysis: ReturnType<typeof useJavaEditor>;
  actions: ReturnType<typeof useJavaActions>;
}>();
const emit = defineEmits<{ close: []; open: [] }>();
const selected = defineModel<CodePanel>('selected', { default: 'diagnostics' });
const strip = useTemplateRef<HTMLElement>('strip');
const { wheel, reveal: revealSelected } = useTabStrip(strip, '[aria-selected=true]');
useContextMenuScope({
  identity: () => selected.value + ':' + (analysis.current.value?.file ?? ''),
  canRefresh: () => selected.value === 'diagnostics',
  refresh: refreshIssues,
});
const tabs = computed<{ key: CodePanel; label: string }[]>(() => [
  { key: 'diagnostics' as const, label: `诊断 (${issueCount})` },
  {
    key: 'references' as const,
    label: analysis.referenceType.value ? '引用' : `引用 (${analysis.locations.value.length})`,
  },
  { key: 'changes' as const, label: `修改预览 (${actions.plan.value?.files.length ?? 0})` },
  ...(projectTools
    ? ([
        { key: 'output', label: '构建输出' },
        { key: 'tasks', label: '任务' },
        { key: 'deploy', label: '部署' },
      ] as const)
    : []),
  { key: 'log' as const, label: '游戏日志' },
]);
watch([selected, tabs], revealSelected, { flush: 'post' });
function selectTab(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
  const items = tabs.value;
  const index = items.findIndex((tab) => tab.key === selected.value);
  const count = items.length;
  let target: number;
  switch (event.key) {
    case 'Home':
      target = 0;
      break;
    case 'End':
      target = count - 1;
      break;
    case 'ArrowRight':
      target = (index + 1) % count;
      break;
    case 'ArrowLeft':
      target = (index + count - 1) % count;
      break;
    default:
      return;
  }
  event.preventDefault();
  selected.value = items[target]!.key;
  strip.value!.querySelectorAll<HTMLElement>('[role=tab]')[target]!.focus();
}
defineExpose({ diagnostics: () => reveal('diagnostics'), reveal });
function reveal(tab: CodePanel) {
  selected.value = tab;
  emit('open');
}
const results = useTemplateRef<HTMLElement>('results');
watch(analysis.locations, () => reveal('references'));
watch(
  [analysis.locations, selected],
  () => {
    if (results.value) results.value.scrollTop = 0;
  },
  { flush: 'post' },
);
const identifier = useTemplateRef<InputInst>('identifier');
watch(identifier, (input) => input?.select(), { flush: 'post' });
watch([actions.plan, actions.prompt], ([plan, prompt]) => {
  if (plan || prompt) reveal('changes');
});
const feedback = useAppFeedback();
function run(action: () => Promise<unknown>) {
  void action().catch((error) => feedback.error(error, 'Java 操作失败'));
}
const roles: Record<string, string> = {
  declaration: '声明',
  import: '导入',
  call: '调用',
  read: '读取',
  write: '写入',
  update: '读写',
  type: '类型',
  subtype: '子类型',
  supertype: '父类型',
  implementation: '实现',
  overrides: '被覆写',
};
function locationLabel(entry: JavaLocation) {
  return [
    entry.line ? '行 ' + entry.line + '，列 ' + entry.column : '字符 ' + entry.range.start + '–' + entry.range.end,
    entry.role ? roles[entry.role] : '',
    entry.context,
    entry.origin,
  ]
    .filter(Boolean)
    .join(' · ');
}
const groupedResults = computed(() => {
  const groups = new Map<string, JavaLocation[]>();
  for (const entry of analysis.locations.value) {
    const group = groups.get(entry.file);
    if (group) group.push(entry);
    else groups.set(entry.file, [entry]);
  }
  return Array.from(groups.values()).flat();
});
</script>
