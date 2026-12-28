<template>
  <FieldRow v-if="build" readonly label="最近成功任务">
    <span class="ui-text-path ui-text-wrap"
      >{{ build.task }} · {{ build.milliseconds.toFixed(0) }} ms · {{ build.inputsChanged ? '需要重新构建' : '任务完成' }}</span
    >
    <template #hint><FieldHints v-if="project.buildWarning.value" :warning="project.buildWarning.value" /></template>
  </FieldRow>
  <p v-else-if="compact" class="ui-text-muted ui-text-reset">当前编译模式下还没有成功生成的产物。</p>
  <FieldRow v-if="targets.length" label="部署目标">
    <n-select
      size="small"
      v-model:value="target"
      :disabled="project.busy.value"
      :input-props="{ 'aria-label': '部署目标', role: 'combobox' }"
      :options="targets.map((value) => ({ label: value, value }))"
      :render-label="renderCodeLabel"
      placeholder="选择目标 JAR"
    />
    <template #actions
      ><n-button size="small" :loading="checking" :disabled="!target || checking || project.busy.value" @click="refresh"
        >重新核对</n-button
      ></template
    >
    <template #hint>
      <p v-if="checking && !state" role="status" class="ui-text-muted ui-text-reset">正在核对文件…</p>
      <FieldHints v-else-if="problem" :danger="problem" />
      <div v-else-if="state" class="ui-text-wrap">
        <FieldHints v-if="!state.declared" warning="当前主 JAR 未列入 mod_info.json 的 jars 数组。部署不会把它加到加载列表中。" />
        <p v-else class="ui-text-muted ui-text-reset">mod_info.json 已列出这个 JAR</p>
        <div class="ui-code">{{ state.target.path }}</div>
        <div v-if="state.target.fingerprint" class="ui-text-small ui-text-muted">
          目标文件 {{ state.bytes }} 字节 · {{ state.target.fingerprint }}
        </div>
        <p v-else class="ui-text-muted ui-text-reset">目标文件尚未创建</p>
      </div>
    </template>
  </FieldRow>
  <FieldHints
    v-else-if="build?.artifacts.some((artifact) => isJar(artifact.path))"
    warning="请在工程配置中指定主 JAR，或在 mod_info.json 中声明加载路径。"
  />
  <FieldRow v-for="artifact in build?.artifacts" :key="artifact.id" label="产物" readonly>
    <div class="ui-layout-shrink ui-text-path ui-text-wrap">
      <div>{{ artifact.path }}</div>
      <div class="ui-text-small ui-text-muted">{{ artifact.bytes }} 字节 · {{ artifact.fingerprint }}</div>
    </div>
    <template #actions>
      <n-button size="small" :disabled="project.busy.value" @click="project.locate(artifact.id)">定位文件</n-button>
      <n-button
        v-if="isJar(artifact.path)"
        size="small"
        :disabled="project.busy.value || checking || !state || state.changedArtifacts.includes(artifact.id)"
        @click="project.deploy(artifact.id, target!)"
        >部署</n-button
      >
    </template>
    <template #hint>
      <template v-if="state && isJar(artifact.path)">
        <FieldHints v-if="state.changedArtifacts.includes(artifact.id)" warning="构建产物已被修改或移除，请重新构建。" />
        <FieldHints
          v-else-if="normalizeFsPath(artifact.path) === normalizeFsPath(state.target.path)"
          description="构建结果已经写在这个位置。"
        />
        <FieldHints v-else-if="state.target.fingerprint === artifact.fingerprint" description="产物与目标文件内容一致。" />
        <FieldHints v-else-if="state.target.fingerprint" warning="产物与目标文件内容不同。" />
      </template>
    </template>
  </FieldRow>
  <FieldRow v-if="state?.history.length" readonly label="部署历史">
    <details class="ui-layout-shrink ui-text-wrap">
      <summary>
        本次打开项目后共 {{ state.history.length }} 条记录 · 最近 {{ new Date(state.history[0]!.timestamp).toLocaleString() }}
      </summary>
      <p v-for="entry in state.history" :key="entry.id" class="ui-text-muted ui-text-reset">
        #{{ entry.id }} · {{ new Date(entry.timestamp).toLocaleString() }} · {{ entry.label }}
      </p>
    </details>
    <template v-if="state.previous" #actions
      ><n-button size="small" :disabled="project.busy.value || checking" @click="project.deploy(state!.previous!, target!)"
        >恢复上一版</n-button
      ></template
    >
  </FieldRow>
</template>
<script setup lang="ts">
import { computed, h } from 'vue';
import FieldRow from '@/shared/ui/FieldRow.vue';
import FieldHints from '@/shared/ui/FieldHints.vue';
import { normalizeFsPath } from '@/shared/lib/paths';
import { useDeploymentCheck } from '@/app/composables/java-project/use-deployment-check';
import type { JavaProjectModel } from '@/app/composables/java-project/use-java-project';

const props = defineProps<{
  project: Pick<JavaProjectModel, 'runner' | 'snapshot' | 'busy' | 'locate' | 'deploy' | 'buildWarning'>;
  compact: boolean;
  visible: boolean;
}>();
const { target, targets } = props.project.runner;
const { state, checking, problem, refresh } = useDeploymentCheck(props.project, () => props.visible);
const build = computed(() => {
  const value = props.project.snapshot.value!;
  return value.build?.mode === value.settings.buildMode && value.build.artifacts.length ? value.build : null;
});
const renderCodeLabel = (option: { label?: string | number }) => h('span', { class: 'ui-code' }, option.label);
const isJar = (path: string) => /\.jar$/i.test(path);
</script>
