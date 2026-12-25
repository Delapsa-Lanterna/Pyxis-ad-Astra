<template>
  <n-modal :show="true" preset="dialog" title="引用顺序" :show-icon="false" class="app-dialog" @update:show="!$event && $emit('close')">
    <div class="dialog-body ui-text-small">
      <p class="ui-text-soft">开启后，其他项目可读取这个 Mod 已保存的内容。自动模式按已加载项目声明的依赖决定。</p>
      <div class="reference-order ui-control-border ui-content-surface-muted dialog-group">
        <div class="reference-actions ui-control-row">
          <strong>查看项目</strong>
          <n-select
            v-if="receiver"
            class="reference-receiver"
            size="small"
            aria-label="查看项目的引用顺序"
            :value="receiver"
            :options="options"
            @update:value="selected = $event"
          />
          <span v-else class="ui-text-muted">等待项目加载</span>
        </div>
        <p v-if="workspace.referenceStatus === 'pending'" role="status">正在应用引用顺序</p>
        <div v-else-if="workspace.referenceStatus === 'failed'" role="alert" class="ui-control-between">
          引用顺序更新失败
          <n-button size="small" @click="workspace.retryReferences()">重新应用</n-button>
        </div>
        <template v-else-if="order">
          <p><b>字段查找</b> · 优先使用第一个匹配项<br />{{ order.lookup.join(' → ') }}</p>
          <p><b>同路径 JSON</b> · 只叠加前序引用，按文件规则合并<br />{{ order.layers.join(' → ') }}</p>
        </template>
      </div>
      <p class="ui-text-muted">上移或下移会同时调整标签顺序。也可以直接拖动标签。</p>
      <section v-for="(mod, index) in mods" :key="mod.modRoot" class="reference-item ui-control-between" :aria-label="mod.displayName">
        <div class="ui-content-column ui-text-wrap">
          <strong>{{ index + 1 }}. {{ mod.displayName }}</strong>
          <span class="ui-text-path ui-text-muted">{{ mod.modRoot }}</span>
          <span class="ui-text-soft">{{ reason(mod) }}</span>
        </div>
        <div class="reference-actions ui-control-row">
          <n-button
            v-for="mode in modes"
            :key="mode.label"
            size="tiny"
            :aria-pressed="mod.referenceable === mode.value"
            :disabled="mod.status !== 'ready'"
            :type="mod.referenceable === mode.value ? 'primary' : 'default'"
            @click="workspace.setModReferenceable(mod.modRoot, mode.value)"
            >{{ mode.label }}</n-button
          >
          <n-button size="tiny" :disabled="index === 0" @click="workspace.moveMod(mod.modRoot, mods[index - 1]!.modRoot, false)"
            >上移</n-button
          >
          <n-button
            size="tiny"
            :disabled="index === mods.length - 1"
            @click="workspace.moveMod(mod.modRoot, mods[index + 1]!.modRoot, true)"
            >下移</n-button
          >
        </div>
      </section>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ModEntry } from '@/shared/types';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { modStatusLabel } from '@/domain/workspace/mod-status';

const props = defineProps<{ mods: readonly ModEntry[] }>();
defineEmits<{ close: [] }>();
const workspace = useWorkspaceStore();
const modes = [
  { label: '自动', value: undefined },
  { label: '开启', value: true },
  { label: '关闭', value: false },
];
const selected = ref(workspace.activeModRoot);
const options = computed(() =>
  props.mods.flatMap((mod, i) => (mod.status === 'ready' ? [{ label: `${i + 1}. ${mod.displayName}`, value: mod.modRoot }] : [])),
);
const receiver = computed(() => options.value.find(({ value }) => value === selected.value)?.value ?? options.value[0]?.value);
const order = computed(() => receiver.value && workspace.referenceOrder(receiver.value));
function reason(mod: ModEntry) {
  if (mod.status !== 'ready') return modStatusLabel(mod.status);
  if (mod.referenceable !== undefined) return mod.referenceable ? '手动开启' : '手动关闭';
  const dependents = workspace.referenceDependents.get(mod.modRoot);
  return dependents
    ? '自动开启，依赖方：' + [...dependents].map((root) => workspace.mods.get(root)!.displayName).join('、')
    : '自动关闭，暂无依赖方';
}
</script>
