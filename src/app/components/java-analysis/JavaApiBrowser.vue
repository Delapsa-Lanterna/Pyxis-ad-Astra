<template>
  <aside v-show="visible" aria-label="游戏 API 浏览器" class="code-api ui-content-column" @keydown="keys">
    <header class="ui-control-between">
      <strong>游戏 API</strong>
      <div class="ui-control-row">
        <n-button v-if="selected" quaternary size="tiny" @click="back">返回</n-button>
        <n-button quaternary size="tiny" aria-label="刷新 API" @click="refresh">刷新</n-button>
        <n-button quaternary size="tiny" aria-label="关闭 API 浏览器" @click="emit('close')">关闭</n-button>
      </div>
    </header>
    <template v-if="!selected">
      <div class="action-group" aria-label="浏览分类">
        <n-button
          v-for="[key, label] of scopes"
          :key="key"
          size="tiny"
          secondary
          :type="key === scope ? 'primary' : 'default'"
          :aria-pressed="key === scope"
          @click="search(key, term, key === 'apiPackages' ? '' : folder)"
          >{{ label }}</n-button
        >
      </div>
      <button
        v-if="folder"
        :title="'清除包筛选 ' + folder.slice(0, -1)"
        class="ui-button ui-control-button code-result-entry code-doc-link"
        @click="search(scope, term, '')"
      >
        <JavaQualifiedName :name="folder.slice(0, -1)" /> ×
      </button>
      <n-input
        ref="input"
        size="small"
        :value="term"
        clearable
        placeholder="搜索包、类型或签名"
        :input-props="{ 'aria-label': '搜索游戏 API', spellcheck: false }"
        @update:value="(value) => search(scope, value)"
      />
    </template>
    <span v-if="pending" role="status" class="ui-text-muted ui-text-small">正在查询 API…</span>
    <span v-else-if="problem" class="ui-notice ui-text-wrap" role="alert">{{ problem }}</span>
    <section v-if="ready || retained" :inert="!ready" class="ui-content-fill ui-content-scroll ui-text-small">
      <template v-if="selected && details">
        <p v-if="!details.total">当前项目找不到 <JavaQualifiedName :name="selected.name" /> 的声明</p>
        <template v-else>
          <button v-if="selected.member" class="code-result-entry code-doc-link ui-button ui-control-button" @click="follow(selected.name)">
            <JavaQualifiedName :name="selected.name" />
          </button>
          <strong class="code-location"><JavaQualifiedName :name="selected.member?.signature ?? selected.name" /></strong>
          <div class="ui-text-muted ui-text-wrap" :title="details.entries[0]!.origin">
            {{ kinds[details.entries[0]!.kind] }} · {{ pathBasename(details.entries[0]!.origin) }}
          </div>
          <div class="action-group">
            <n-button size="tiny" type="primary" secondary :disabled="!details.declaration" @click="jump(details.declaration!)"
              >打开声明</n-button
            >
          </div>
          <p v-if="details.documentation" class="code-location">{{ details.documentation }}</p>
          <template v-if="!selected.member && details.parents.length">
            <h3 class="code-region-title">父类型</h3>
            <button
              v-for="parent in details.parents"
              :key="parent"
              class="code-result-entry code-doc-link ui-button ui-control-button"
              @click="follow(parent)"
            >
              <JavaQualifiedName :name="parent" />
            </button>
          </template>
          <slot v-if="visible && !selected.member && details.binaryName" name="configuration" :type-name="details.binaryName" />
          <h3 class="code-region-title">项目引用 · {{ details.locations.length }}</h3>
          <JavaReferenceRows :items="details.locations" v-slot="{ item: entry }">
            <button class="code-result-entry ui-button ui-control-button" :title="entry.file" @click="jump(entry)">
              <span class="code-location"
                >{{ pathBasename(entry.file) }} {{ entry.line }}:{{ entry.column }} {{ entry.context
                }}<span class="ui-text-muted">{{ entry.sample }}</span></span
              >
            </button>
          </JavaReferenceRows>
        </template>
      </template>
      <template v-if="page">
        <div class="ui-control-between">
          <span role="status" class="ui-text-muted">{{ selected ? '公开成员' : '结果' }} · {{ page.total }}</span>
          <div v-if="page.total > 80" class="ui-control-row">
            <n-button size="tiny" quaternary :disabled="!start" @click="turn(-80)">上一页</n-button>
            <span>{{ start / 80 + 1 }}</span>
            <n-button size="tiny" quaternary :disabled="start + 80 >= page.total" @click="turn(80)">下一页</n-button>
          </div>
        </div>
        <p v-if="!selected && !page.total" class="ui-text-muted">
          {{ term || folder ? '没有匹配项' : '当前类路径没有游戏 API，请检查游戏目录和工程依赖' }}
        </p>
        <button
          v-for="item of page.entries"
          :key="item.typeName + ':' + item.key"
          :title="item.signature + ' · ' + item.origin"
          class="code-result-entry ui-control-button ui-button"
          @click="choose(item)"
        >
          <span class="code-location">
            <JavaQualifiedName
              :name="item.kind === 'package' ? item.typeName : item.kind === 'method' || item.kind === 'field' ? item.signature : item.name"
            />
            <span v-if="!selected && item.kind !== 'package'" class="ui-text-muted"
              >{{ kinds[item.kind] }} ·
              <JavaQualifiedName :name="item.kind === 'method' ? item.typeName : item.typeName.slice(0, -item.name.length - 1)"
            /></span>
          </span>
        </button>
      </template>
    </section>
  </aside>
</template>
<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue';
import JavaReferenceRows from './JavaReferenceRows.vue';
import JavaQualifiedName from './JavaQualifiedName.vue';
import type { InputInst } from 'naive-ui';
import { useApiBrowser } from '@/app/composables/java-analysis/use-api-browser';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import type { JavaLocation } from '@/shared/types';
import { pathBasename } from '@/shared/lib/paths';
const { visible, analysis } = defineProps<{ visible: boolean; analysis: ReturnType<typeof useJavaEditor> }>();
const emit = defineEmits<{ close: []; focus: [] }>();
const {
  term,
  folder,
  scope,
  offset,
  selected,
  pending,
  ready,
  retained,
  details,
  page,
  problem,
  refresh,
  turn,
  search,
  choose,
  follow,
  back,
} = useApiBrowser(analysis, () => visible);
const feedback = useAppFeedback();
const scopes = [
  ['apiPackages', '包'],
  ['apiTypes', '类型'],
  ['apiMethods', '方法'],
] as const;
const kinds = {
  package: '包',
  class: '类',
  enum: '枚举',
  annotation: '注解',
  interface: '接口',
  field: '字段',
  record: '记录',
  method: '方法',
};
const start = computed(() => selected.value?.offset ?? offset.value);
const input = useTemplateRef<InputInst>('input');
watch(
  () => visible,
  (show) => {
    if (show) input.value?.select();
  },
  { flush: 'post' },
);
function jump(location: JavaLocation) {
  void analysis
    .locate(location)
    .then(() => emit('focus'))
    .catch((error) => feedback.error(error, '打开 Java 位置失败'));
}
function keys(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.stopPropagation();
    event.preventDefault();
    if (selected.value) back();
    else if (term.value) search(scope.value, '');
    else emit('close');
  } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && ready.value && page.value?.entries.length) {
    event.stopPropagation();
    event.preventDefault();
    choose(page.value.entries[0]!);
  }
}
</script>
