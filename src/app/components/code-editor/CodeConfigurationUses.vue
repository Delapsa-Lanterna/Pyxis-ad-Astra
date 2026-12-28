<template>
  <section aria-label="配置引用">
    <div class="ui-control-between">
      <h3 class="code-region-title" :title="names.join(', ')">配置引用 · {{ pending ? '读取中' : index ? count : '未就绪' }}</h3>
      <div class="action-group">
        <n-button
          v-if="Array.isArray(name) && count"
          size="tiny"
          :aria-expanded="expanded"
          :aria-label="expanded ? '收起配置引用' : '展开配置引用'"
          @click="expanded = !expanded"
          >{{ expanded ? '收起' : '展开' }}</n-button
        >
        <n-button size="tiny" quaternary :disabled="pending" aria-label="刷新配置引用" @click="catalog.refresh">刷新</n-button>
      </div>
    </div>
    <details v-if="problems.length" class="ui-text-wrap code-warning">
      <summary>有 {{ problems.length }} 处配置无法读取或解析，结果可能不完整</summary>
      <p v-for="(message, i) in problems" :key="i">{{ message }}</p>
    </details>
    <JavaReferenceRows v-if="!Array.isArray(name) || expanded" :items="matches" v-slot="{ item }">
      <button class="code-result-entry ui-button ui-control-button" :title="item.record.relative + ' · ' + item.field" @click="open(item)">
        <span class="code-location">
          <span
            ><strong>{{ label(item) }}</strong> · {{ item.field }}<template v-if="names.length > 1"> · {{ item.type }}</template></span
          >
          <span class="ui-text-muted"
            >{{ item.record.source.label }} · {{ item.record.draft ? '本窗口未保存的修改 · ' : '' }}{{ states[item.state] }}</span
          >
          <span class="ui-text-path ui-text-muted"
            ><template v-for="(part, position) in item.record.relative.split(/(?<=[/\\])/)" :key="position"
              ><wbr v-if="position" />{{ part }}</template
            ></span
          >
        </span>
      </button>
    </JavaReferenceRows>
  </section>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue';
import JavaReferenceRows from '@/app/components/java-analysis/JavaReferenceRows.vue';
import type { useCodeConfiguration } from '@/app/composables/code-editor/use-code-configuration';
import type { ScriptUse } from '@/app/composables/code-editor/code-script-uses';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { locateConfiguration } from '@/app/composables/code-editor/use-code-configuration';

const { catalog, name, analysis } = defineProps<{
  catalog: ReturnType<typeof useCodeConfiguration>;
  name: string | string[];
  analysis: ReturnType<typeof useJavaEditor>;
}>();
const { index, problems, pending } = catalog;
onScopeDispose(catalog.retain());
const feedback = useAppFeedback();
const names = computed(() => (typeof name === 'string' ? [name] : name));
const expanded = ref(false);
const count = computed(() => names.value.reduce((total, type) => total + (index.value?.get(type)?.length ?? 0), 0));
const matches = computed(() => names.value.flatMap((type) => (index.value?.get(type) ?? []).map((item) => ({ ...item, type }))));
const states = {
  active: '生效',
  hidden: '已覆盖',
  external: '不参与当前项目的合并',
  duplicate: '同一张表中有重复 ID',
  unknown: '合并失败，无法判断是否生效',
};
function label({ record }: ScriptUse) {
  const target = record.target;
  return 'id' in target ? [...new Set([record.name, target.id].filter(Boolean))].join(' · ') : record.name;
}
async function open({ record, field }: ScriptUse) {
  try {
    await locateConfiguration(record, field, analysis.visit);
  } catch (error) {
    feedback.error(error, '定位配置字段失败');
  }
}
</script>
