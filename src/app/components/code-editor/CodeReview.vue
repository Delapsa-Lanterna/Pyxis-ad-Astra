<template>
  <n-modal
    :show="true"
    preset="dialog"
    title="预览项目替换"
    :show-icon="false"
    class="app-dialog"
    content-class="ui-content-column"
    :mask-closable="!applying"
    :closable="!applying"
    :close-on-esc="!applying"
    @update:show="!$event && !applying && (review = false)"
  >
    <div class="dialog-body ui-content-column">
      <p role="status">共 {{ total }} 处匹配 · 已选 {{ selected }} 处。替换后可一次撤销，保存时才写入文件。</p>
      <CodeSkippedFiles :progress="progress" />
      <div class="ui-content-scroll code-review" ref="list">
        <div v-for="{ group, hit } of pageItems" :key="group.file.key + ':' + hit.from">
          <n-checkbox :disabled="applying" :checked="!omitted.has(hit)" @update:checked="$event ? omitted.delete(hit) : omitted.add(hit)">
            <span class="ui-text-path ui-text-wrap">{{ group.file.relative }} · 行 {{ hit.line }}，列 {{ hit.column }}</span>
          </n-checkbox>
          <pre
            class="code-review-before ui-text-path"
          >− {{hit.prefix}}<strong>{{group.source!.slice(hit.from,hit.to)}}</strong>{{hit.suffix}}</pre>
          <pre class="code-review-after ui-text-path">+ {{hit.prefix}}<strong>{{hit.insert}}</strong>{{hit.suffix}}</pre>
        </div>
      </div>
      <div v-if="total > size" class="ui-control-between">
        <n-button size="small" :disabled="!page" @click="turn(-1)">上一页</n-button>
        <span>{{ page + 1 }} / {{ Math.ceil(total / size) }}</span>
        <n-button size="small" :disabled="(page + 1) * size >= total" @click="turn(1)">下一页</n-button>
      </div>
      <div class="action-group">
        <n-button size="small" :disabled="applying" @click="review = false">取消</n-button>
        <n-button size="small" type="primary" :disabled="!canReview" :loading="applying" @click="apply"
          >确认替换 {{ selected }} 处</n-button
        >
      </div>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue';
import type { useProjectSearch } from '@/app/composables/code-editor/use-project-search';
import CodeSkippedFiles from './CodeSkippedFiles.vue';
const props = defineProps<{ search: ReturnType<typeof useProjectSearch> }>();
const { changes, selected, omitted, progress, canReview, apply, applying, review } = props.search;
const candidates = computed(() => [...changes.value].flatMap(([group, hits]) => Array.from(hits, (hit) => ({ group, hit }))));
const total = computed(() => candidates.value.length);
const page = ref(0),
  size = 30;
const pageItems = computed(() => candidates.value.slice(page.value * size, (page.value + 1) * size));
const list = useTemplateRef<HTMLElement>('list');
function turn(delta: number) {
  page.value += delta;
  if (list.value) list.value.scrollTop = 0;
}
</script>
