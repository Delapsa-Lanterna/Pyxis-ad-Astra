<template>
  <div class="code-review">
    <div class="action-group">
      <strong>{{ actions.title.value }}</strong>
      <span v-if="plan.purpose === 'implement'" class="ui-text-muted">生成方法骨架，请按插件逻辑填写方法体</span>
      <span>{{ plan.files.length }} 个文件 · {{ items.length }} 处修改</span>
      <span v-if="actions.stale.value" class="ui-notice" role="status">来源已变化，请重新生成预览</span>
    </div>
    <p v-if="!plan.files.length && !plan.choices.length && !actions.conflicts.value.length" class="ui-text-muted">没有需要修改的内容</p>
    <p v-for="(conflict, index) of actions.conflicts.value" :key="index" role="status">{{ conflict }}</p>
    <label v-for="choice in plan.choices" :key="choice.name" class="ui-text-path">
      {{ choice.name }}
      <n-select
        v-if="choice.candidates.length"
        filterable
        :disabled="actions.stale.value"
        :value="actions.choices.value[choice.name]"
        @update:value="(value: string) => actions.chooseImport(choice.name, value)"
        :options="choice.candidates.map((value) => ({ label: value, value }))"
      />
      <span v-else role="status">当前工程没有可导入的匹配类型</span>
    </label>
    <n-button
      v-if="plan.choices.length"
      :disabled="actions.stale.value || !actions.complete.value"
      :loading="actions.preparing.value"
      @click="run(actions.confirmImports)"
      >接纳导入选择</n-button
    >
    <div v-if="items.length > size" class="action-group">
      <n-button size="tiny" :disabled="!page" @click="page--">上一页</n-button>
      <span>{{ page + 1 }} / {{ Math.ceil(items.length / size) }}</span>
      <n-button size="tiny" :disabled="(page + 1) * size >= items.length" @click="page++">下一页</n-button>
    </div>
    <template v-for="(row, index) of rows" :key="index">
      <template v-if="rows[index - 1]?.file !== row.file">
        <h3 class="code-result-file ui-text-path ui-text-wrap">{{ row.file.file }}</h3>
        <p v-if="row.file.target" class="ui-text-path ui-text-wrap">目标路径：{{ row.file.target }}</p>
      </template>
      <div class="code-java-edit">
        <n-button
          size="tiny"
          :disabled="actions.stale.value"
          @click="run(() => analysis.visit({ file: row.file.file, range: { start: row.edit.from, end: row.edit.to } }))"
          >行 {{ row.line }}，列 {{ row.column }}</n-button
        >
        <pre class="code-review-before ui-text-path" aria-label="原文">{{row.prefix}}<strong>{{row.original}}</strong>{{row.suffix}}</pre>
        <pre class="code-review-after ui-text-path" aria-label="修改后">{{row.prefix}}<strong>{{row.edit.text}}</strong>{{row.suffix}}</pre>
      </div>
    </template>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { readTextContent, displayOffset, type TextContent } from '@/shared/runtime/text-document';
import type { JavaAssistance } from '@/shared/types';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import type { useJavaActions } from '@/app/composables/java-analysis/use-java-actions';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
const { plan, actions, analysis } = defineProps<{
  plan: JavaAssistance;
  actions: ReturnType<typeof useJavaActions>;
  analysis: ReturnType<typeof useJavaEditor>;
}>();
const feedback = useAppFeedback();
const page = ref(0),
  size = 40;
watch(
  () => plan,
  () => {
    page.value = 0;
  },
);
const items = computed(() => plan.files.flatMap((file) => file.edits.map((edit) => ({ file, edit }))));
const rows = computed(() => {
  const documents = new Map<string, TextContent>();
  return items.value.slice(page.value * size, (page.value + 1) * size).map(({ file, edit }) => {
    let content = documents.get(file.file);
    if (!content) documents.set(file.file, (content = readTextContent(file.source)));
    const from = displayOffset(content, edit.from),
      to = displayOffset(content, edit.to);
    const line = content.text.lineAt(from),
      last = content.text.lineAt(to);
    return {
      file,
      edit,
      line: line.number,
      column: from - line.from + 1,
      original: file.source.slice(edit.from, edit.to),
      prefix: content.text.sliceString(Math.max(line.from, from - 120), from),
      suffix: content.text.sliceString(to, Math.min(last.to, to + 120)),
    };
  });
});
function run(action: () => Promise<unknown>) {
  void action().catch((error) => feedback.error(error, 'Java 修改预览失败'));
}
</script>
