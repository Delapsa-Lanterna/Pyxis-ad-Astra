<template>
  <div class="code-review code-java-review">
    <div class="action-group">
      <strong>{{ actions.title.value }}</strong>
      <span>{{ plan.files.length }} 个文件 · {{ items.length }} 处修改</span>
      <span v-if="actions.canApply.value" class="ui-text-muted">应用后可一次撤销，保存时才写入文件</span>
      <span v-if="plan.affectedTypes?.length" class="ui-text-muted">本次只修改 Java 源码，配置和字符串中的类名需手动更新</span>
      <span v-if="plan.purpose === 'implement'" class="ui-text-muted">请按插件逻辑补全新方法的方法体</span>
      <span v-if="actions.stale.value" class="ui-notice" role="status">源码或工程已变化，请重新预览</span>
    </div>
    <slot v-if="plan.affectedTypes?.length" name="configuration" :type-name="plan.affectedTypes" />
    <template v-if="plan.parameters?.length">
      <span class="ui-text-muted">调整参数顺序后，请预览声明和调用处的改动。工程外的调用和未识别的引用需要手动核对。</span>
      <div v-for="(id, index) in actions.order.value" :key="id" class="action-group">
        <span class="ui-content-fill ui-text-path ui-text-wrap">{{ index + 1 }} · {{ plan.parameters[id] }}</span>
        <n-button
          size="tiny"
          :disabled="!index || actions.stale.value || actions.preparing.value"
          :aria-label="'上移 ' + plan.parameters[id]"
          @click="actions.moveParameter(index, -1)"
          >上移</n-button
        >
        <n-button
          size="tiny"
          :disabled="index + 1 === actions.order.value.length || actions.stale.value || actions.preparing.value"
          :aria-label="'下移 ' + plan.parameters[id]"
          @click="actions.moveParameter(index, 1)"
          >下移</n-button
        >
      </div>
      <n-button :disabled="!actions.canReorder.value" :loading="actions.preparing.value" @click="run(actions.reorder)"
        >预览参数和调用修改</n-button
      >
    </template>
    <p v-else-if="!plan.files.length && !plan.choices.length && !actions.conflicts.value.length" class="ui-text-muted">
      没有需要修改的内容
    </p>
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
      >预览导入修改</n-button
    >
    <div v-if="items.length > size" class="action-group">
      <n-button size="tiny" :disabled="!page" @click="page--">上一页</n-button>
      <span>{{ page + 1 }} / {{ Math.ceil(items.length / size) }}</span>
      <n-button size="tiny" :disabled="(page + 1) * size >= items.length" @click="page++">下一页</n-button>
    </div>
    <template v-for="(row, index) of rows" :key="index">
      <div class="code-java-edit">
        <div class="ui-control-row">
          <h3 v-if="rows[index - 1]?.file !== row.file" class="code-result-file ui-text-path ui-text-wrap">{{ row.file.file }}</h3>
          <n-button
            size="tiny"
            :disabled="actions.stale.value"
            @click="run(() => analysis.visit({ file: row.file.file, range: { start: row.edit.from, end: row.edit.to } }))"
            >行 {{ row.line }}，列 {{ row.column }}</n-button
          >
        </div>
        <p v-if="rows[index - 1]?.file !== row.file && row.file.target" class="ui-text-path ui-text-wrap">
          目标路径：{{ row.file.target }}
        </p>
        <div class="code-java-line code-review-before ui-layout-grid">
          <span class="ui-text-muted" aria-hidden="true">原文</span>
          <pre class="ui-text-path" aria-label="原文">{{row.prefix}}<strong>{{row.original}}</strong>{{row.suffix}}</pre>
        </div>
        <div class="code-java-line code-review-after ui-layout-grid">
          <span class="ui-text-muted" aria-hidden="true">修改后</span>
          <pre class="ui-text-path" aria-label="修改后">{{row.prefix}}<strong>{{row.edit.text}}</strong>{{row.suffix}}</pre>
        </div>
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
