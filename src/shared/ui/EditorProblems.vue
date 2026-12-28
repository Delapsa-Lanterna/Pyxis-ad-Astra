<template>
  <div v-if="groups.length" class="editor-problems ui-content-column ui-content-scroll ui-text-small">
    <section
      v-for="group in groups"
      :key="group.kind"
      class="editor-problem ui-content-column ui-content-contained"
      :class="group.kind"
      :role="group.kind === 'error' ? 'alert' : 'status'"
    >
      <button
        v-if="group.kind === 'source'"
        type="button"
        class="ui-button ui-control-button ui-control-between ui-control-reset ui-text-normal"
        :aria-expanded="expanded"
        :aria-controls="sourceList"
        @click="expanded = !expanded"
      >
        <strong>其他文件中的问题 ({{ group.items.length }})</strong>
        <span class="ui-text-muted">不影响本次保存 · {{ expanded ? '收起' : '展开' }}</span>
      </button>
      <strong v-else>{{ group.kind === 'error' ? '无法保存' : '当前文件提醒' }} ({{ group.items.length }})</strong>
      <ul
        v-show="group.kind !== 'source' || expanded"
        :id="group.kind === 'source' ? sourceList : undefined"
        class="editor-problem-list ui-content-scroll ui-text-reset ui-text-wrap"
      >
        <li
          v-for="issue in group.kind === 'source' && !expanded ? [] : group.items"
          :key="fieldProblemKey(issue)"
          role="button"
          tabindex="0"
          title="点击查看问题位置"
          class="ui-control-pointer"
          @click="$emit('locate', issue)"
          @keydown.enter="$emit('locate', issue)"
          @keydown.space.prevent="$emit('locate', issue)"
        >
          <b v-if="group.kind === 'source'">{{ issue.severity === 'error' ? '错误' : '提醒' }} ·</b>
          <b v-else-if="group.kind === 'warning' && isExisting">{{ warningOrigin(issue) }}</b>
          {{ issue.message }}
          <small v-if="issue.location?.path && !issue.message.includes(issue.location.path)" class="ui-text-path ui-text-muted">
            · {{ issue.location.path }}</small
          >
          <small v-if="issue.location?.line">
            · {{ fileReferenceLocationSuffix(issue.location.line, issue.location.column ?? undefined) }}</small
          >
        </li>
      </ul>
    </section>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from 'vue';
import { fileReferenceLocationSuffix } from '@/shared/lib/errors';
import type { FieldProblem } from '@/shared/types';
import { fieldProblemKey, type createEditorProblems } from '@/shared/runtime/editor-problems';
const props = defineProps<{
  focusRequest?: ReturnType<typeof createEditorProblems>['focusRequest'];
  issues: readonly FieldProblem[];
  ignoreWarnings?: boolean;
  isBlocking?: (issue: FieldProblem) => boolean;
  isExisting?: (issue: FieldProblem) => boolean | undefined;
}>();
const emit = defineEmits<{ locate: [issue: FieldProblem] }>();
const expanded = ref(false);
const sourceList = useId();
const groups = computed(() => {
  const items: Record<'error' | 'warning' | 'source', FieldProblem[]> = { error: [], warning: [], source: [] };
  for (const issue of props.issues) {
    if (props.ignoreWarnings && issue.severity === 'warning') continue;
    items[props.isBlocking && !props.isBlocking(issue) ? 'source' : issue.severity].push(issue);
  }
  return (['error', 'warning', 'source'] as const).filter((kind) => items[kind].length).map((kind) => ({ kind, items: items[kind] }));
});
function warningOrigin(issue: FieldProblem) {
  const existing = props.isExisting?.(issue);
  return existing === undefined ? '' : existing ? '已有 ·' : '本次修改 ·';
}
function locateFailure() {
  if (!props.focusRequest?.pending.value) return;
  props.focusRequest.accept();
  const issue = groups.value.find((group) => group.kind === 'error')?.items[0];
  if (issue) emit('locate', issue);
}
onMounted(locateFailure);
watch(() => props.focusRequest?.pending.value, locateFailure, { flush: 'post' });
</script>
