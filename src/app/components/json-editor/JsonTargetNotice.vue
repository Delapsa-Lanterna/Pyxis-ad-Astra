<template>
  <div v-if="deletedTarget" class="ui-notice">
    <span>找不到{{ label }}{{ indexed ? '文件或列表记录' : '文件' }}。未保存的修改仍在这里。</span>
    <n-button size="small" @click="recreateSources">{{ indexed ? '补回缺失内容' : '补回缺失文件' }}</n-button>
    <n-button size="small" @click="discardDeletedTarget">放弃编辑并继续</n-button>
  </div>
  <div v-else-if="actionsLocked" class="ui-notice">正在更新{{ label }}列表…</div>
</template>

<script setup lang="ts">
defineProps<{
  indexed: boolean;
  label: string;
  recreateSources: () => unknown | Promise<unknown>;
  deletedTarget: boolean;
  actionsLocked: boolean;
  discardDeletedTarget: () => void | Promise<void>;
}>();
</script>
