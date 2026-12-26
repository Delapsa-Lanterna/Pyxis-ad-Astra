<template>
  <section ref="list" class="code-problem-list code-results-content ui-content-fill ui-content-scroll" aria-label="诊断列表">
    <div class="code-problem-tools action-group">
      <n-select
        size="tiny"
        class="code-problem-scope"
        aria-label="诊断范围"
        :value="scope"
        :options="[...problemScopes]"
        @update:value="changeScope"
      />
      <n-select
        size="tiny"
        class="code-problem-level"
        aria-label="严重程度"
        v-model:value="severity"
        :options="[{ label: '所有级别', value: '' }, ...levels]"
      />
      <n-input
        class="code-problem-query ui-content-fill"
        size="tiny"
        clearable
        v-model:value="query"
        placeholder="筛选消息或路径"
        :input-props="{ 'aria-label': '筛选消息或路径' }"
      />
      <div class="ui-control-row">
        <CodeToolButton label="上一条诊断 (Shift+F8)" path="m4 10 4-4 4 4" @click="emit('step', true)" />
        <CodeToolButton label="下一条诊断 (F8)" path="m4 6 4 4 4-4" @click="emit('step', false)" />
        <CodeToolButton
          :label="project || problems.scanDirectory.value ? '重新检查项目' : '刷新诊断'"
          path="M13 7a5 5 0 1 0-1 5M13 2v5H8"
          :disabled="analysis.scanning.value || (project && !analysis.scanAnchor.value)"
          @click="run(problems.refresh)"
        />
      </div>
    </div>
    <div class="ui-text-muted ui-text-small" role="status">
      <span v-if="status">{{ status }} · </span>
      <span v-if="scopeIssues.length">{{ matches.length }} / {{ scopeIssues.length }} 条诊断</span>
      <span v-else-if="!project || (analysis.projectReport.value && !analysis.projectStale.value)">{{ empty }}</span>
    </div>
    <n-button v-if="page" size="tiny" @click="page--">上一页诊断</n-button>
    <template v-for="{ file, items } of groups" :key="file">
      <h3 class="code-result-file ui-control-row ui-text-path" :title="file">
        {{ pathBasename(file) }} <span class="ui-text-truncate ui-text-muted">{{ file }}</span>
      </h3>
      <button
        v-for="(entry, index) in items"
        :key="index"
        class="code-result-entry ui-button ui-control-row ui-control-button"
        :aria-current="selected === entry"
        :disabled="problems.stale(entry)"
        @click="run(() => problems.locate(entry))"
      >
        <span :class="entry.severity === 'error' ? 'code-error' : entry.severity === 'warning' ? 'code-warning' : ''">{{
          problemLabel(entry)
        }}</span>
      </button>
    </template>
    <n-button v-if="matches.length > (page + 1) * batch" size="tiny" @click="page++">下一页诊断</n-button>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import {
  problemLabel,
  levels,
  problemScopes,
  type CodeProblem,
  type useCodeProblems,
} from '@/app/composables/code-editor/use-code-problems';
import { createFsPathNormalizer, pathBasename } from '@/shared/lib/paths';
import CodeToolButton from './CodeToolButton.vue';

const { problems, analysis } = defineProps<{ problems: ReturnType<typeof useCodeProblems>; analysis: ReturnType<typeof useJavaEditor> }>();
const emit = defineEmits<{ step: [backward: boolean] }>();
const { scope, project, status, selected, severity, query, matches, scopeIssues } = problems;
const list = useTemplateRef<HTMLElement>('list');
const feedback = useAppFeedback();
const batch = 150,
  page = ref(0);
const empty = problems.empty;
const groups = computed(() => {
  const normalize = createFsPathNormalizer();
  const files = new Map<string, { file: string; items: CodeProblem[] }>();
  for (const item of matches.value.slice(page.value * batch, (page.value + 1) * batch)) {
    const key = normalize(item.file);
    const group = files.get(key);
    if (group) group.items.push(item);
    else files.set(key, { file: item.file, items: [item] });
  }
  return [...files.values()];
});
watch(matches, () => {
  page.value = 0;
});
watch([matches, page], () => {
  if (list.value) list.value.scrollTop = 0;
});
watch(
  selected,
  async (issue) => {
    if (!issue) return;
    const index = matches.value.indexOf(issue);
    if (index < 0) return;
    page.value = Math.floor(index / batch);
    await nextTick();
    list.value?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  },
  { immediate: true },
);
function run(action: () => Promise<unknown>) {
  void action().catch((error) => feedback.error(error, '诊断操作失败'));
}
function changeScope(value: typeof scope.value) {
  run(async () => problems.setScope(value));
}
</script>
