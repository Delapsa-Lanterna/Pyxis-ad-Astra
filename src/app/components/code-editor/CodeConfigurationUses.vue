<template>
  <section aria-label="配置引用">
    <div class="ui-control-between">
      <h3 class="code-region-title" :title="name">配置引用 · {{ pending ? '读取中' : index ? matches.length : '未就绪' }}</h3>
      <n-button size="tiny" quaternary :disabled="pending" aria-label="刷新配置引用" @click="positions.refresh">刷新</n-button>
    </div>
    <details v-if="problems.length" class="ui-text-wrap code-warning">
      <summary>有 {{ problems.length }} 处未能解析，结果可能不完整</summary>
      <p v-for="(message, i) in problems" :key="i">{{ message }}</p>
    </details>
    <button
      v-for="(item, i) in matches.slice(0, limit)"
      :key="i"
      class="code-result-entry ui-button ui-control-button"
      :title="item.record.relative + ' · ' + item.field"
      @click="open(item)"
    >
      <span class="code-location">
        <span
          ><strong>{{ label(item) }}</strong> · {{ item.field }}</span
        >
        <span class="ui-text-muted"
          >{{ item.record.source.label }} · {{ item.record.relative }} · {{ item.record.draft ? '本窗草稿 · ' : ''
          }}{{ item.state ? states[item.state] : '原文' }}</span
        >
      </span>
    </button>
    <n-button v-if="limit < matches.length" size="tiny" @click="limit += 40">显示更多配置引用</n-button>
  </section>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import type { useCodeConfiguration } from '@/app/composables/code-editor/use-code-configuration';
import type { JavaGameArgument } from '@/shared/types';
import type { ConfigurationUse } from '@/app/composables/code-editor/use-code-configuration';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { locateConfiguration } from '@/app/composables/code-editor/use-code-configuration';

const {
  catalog,
  name,
  analysis,
  argument = null,
} = defineProps<{
  catalog: ReturnType<typeof useCodeConfiguration>;
  name: string;
  argument?: JavaGameArgument | null;
  analysis: ReturnType<typeof useJavaEditor>;
}>();
const positions = argument ? catalog.forGame(argument) : catalog;
const { index, problems, pending } = positions;
onScopeDispose(positions.retain());
const feedback = useAppFeedback();
const limit = ref(40);
const matches = computed<ConfigurationUse[]>(() => index.value?.get(name) ?? []);
watch(matches, () => (limit.value = 40));
const states = { active: '生效', hidden: '已覆盖', external: '后序引用', duplicate: '同层重号', unknown: '组合失败' };
function label({ record }: ConfigurationUse) {
  const target = record.target;
  return 'id' in target ? [...new Set([record.name, target.id].filter(Boolean))].join(' · ') : record.name;
}
async function open({ record, field }: ConfigurationUse) {
  try {
    await locateConfiguration(record, field, analysis.visit);
  } catch (error) {
    feedback.error(error, '定位配置字段失败');
  }
}
</script>
