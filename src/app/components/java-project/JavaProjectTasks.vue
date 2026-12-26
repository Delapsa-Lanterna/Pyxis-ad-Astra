<template>
  <section
    v-if="snapshot?.taskId && snapshot.taskMode === snapshot.settings.buildMode"
    class="panel-card ui-layout-shrink ui-control-border ui-content-surface ui-layout-grid ui-layout-stretch"
    aria-label="任务结果"
  >
    <h3 class="panel-section-title">任务结果</h3>
    <FieldRow readonly label="最近任务"
      ><span class="ui-code">{{ snapshot.task }}</span></FieldRow
    >
    <FieldRow readonly label="执行状态"
      ><span role="status">
        {{ snapshot.active ? '正在执行工程任务' : phases[snapshot.phase] }} · {{ snapshot.milliseconds.toFixed(0) }} ms
        <template v-if="snapshot.exitCode !== null"> · 退出码 {{ snapshot.exitCode }}</template>
      </span></FieldRow
    >
    <div class="action-group">
      <n-button size="small" @click="project.toggleOutput">{{ project.outputShown.value ? '收起输出' : '查看输出' }}</n-button>
    </div>
    <FieldHints v-if="snapshot.error" :warning="snapshot.error.message" />
    <div v-if="project.outputShown.value" class="ui-layout-grid ui-layout-stretch">
      <p v-if="snapshot.locations.length >= 500" class="ui-text-muted ui-text-reset">显示前 500 个位置，完整输出见任务日志。</p>
      <section v-for="[path, group] in project.locations.value" :key="path" class="ui-layout-shrink">
        <h4 class="code-result-file ui-text-path" :title="group.entries[0]!.path">{{ group.label }} · {{ group.entries.length }}</h4>
        <button
          v-for="entry in group.entries"
          :key="entry.line + ':' + entry.column"
          type="button"
          class="code-result-entry ui-button ui-control-row ui-control-button"
          @click="project.open(entry.path, entry.line, entry.column)"
        >
          <span class="code-location"
            ><span
              >行 {{ entry.line }}<template v-if="entry.column">，列 {{ entry.column }}</template></span
            >
            <span v-if="entry.message" class="ui-code ui-text-wrap">{{ entry.message }}</span></span
          >
        </button>
      </section>
      <pre class="java-project-output ui-code">{{ snapshot.output || '当前没有操作输出' }}</pre>
      <span v-if="snapshot.logPath" class="ui-text-muted ui-text-small ui-text-path ui-text-wrap">任务日志 · {{ snapshot.logPath }}</span>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import FieldRow from '@/shared/ui/FieldRow.vue';
import FieldHints from '@/shared/ui/FieldHints.vue';
import type { JavaProjectModel } from '@/app/composables/java-project/use-java-project';
const props = defineProps<{ project: Pick<JavaProjectModel, 'snapshot' | 'outputShown' | 'locations' | 'toggleOutput' | 'open'> }>();
const snapshot = computed(() => props.project.snapshot.value);
const phases = {
  idle: '等待执行',
  running: '正在执行工程任务',
  succeeded: '操作完成',
  cancelled: '已取消',
  failed: '操作失败',
  offlineFailed: '缺少本机缓存',
};
</script>
