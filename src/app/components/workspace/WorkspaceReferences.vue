<template>
  <n-modal :show="true" preset="dialog" title="引用信息" :show-icon="false" class="app-dialog" @update:show="!$event && $emit('close')">
    <div class="dialog-body ui-text-small">
      <div class="ui-control-between reference-actions">
        <b class="ui-text-wrap">{{ mod.displayName }}</b>
        <span v-if="workspace.referenceStatus === 'ready'" role="status" class="ui-text-soft">引用顺序已生效</span>
        <span v-else-if="workspace.referenceStatus === 'pending'" role="status">正在应用引用顺序</span>
        <div v-else class="action-group" role="alert">
          引用顺序更新失败
          <n-button size="small" @click="workspace.retryReferences()">重新应用</n-button>
        </div>
      </div>
      <div class="reference-order ui-control-border ui-content-surface-muted dialog-group">
        <p><b>依赖此 Mod 的项目</b><br />{{ dependents || '已加载的项目中暂无依赖方' }}</p>
        <template v-if="order">
          <p><b>字段查找顺序</b> · 使用第一个匹配项<br />{{ order.lookup.join(' → ') }}</p>
          <p><b>同路径 JSON 合并顺序</b> · 只叠加前序引用，按文件规则合并<br />{{ order.layers.join(' → ') }}</p>
        </template>
      </div>
    </div>
  </n-modal>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import type { ModEntry } from '@/shared/types';
import { useWorkspaceStore } from '@/stores/workspace.store';

const props = defineProps<{ mod: ModEntry }>();
defineEmits<{ close: [] }>();
const workspace = useWorkspaceStore();
const dependents = computed(() =>
  Array.from(workspace.referenceDependents.get(props.mod.modRoot) ?? [], (root) => workspace.mods.get(root)!.displayName).join('、'),
);
const order = computed(() => workspace.referenceStatus === 'ready' && workspace.referenceOrder(props.mod.modRoot));
</script>
