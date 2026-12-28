<template>
  <div class="dialog-body">
    <p>处理方式</p>
    <n-select :value="checked ? 'delete' : 'keep'" :options="options" aria-label="处理方式" @update:value="checked = $event === 'delete'" />
    <p>从下面的列表中移除{{ label }} {{ id }}。这项操作会清除未保存的修改和撤销记录。</p>
    <p>
      <code class="ui-code">{{ indexPath }}</code>
    </p>
    <p v-if="label === '战役'">{{ checked ? '删除整个战役目录，包括其中的所有文件。' : '保留战役目录和其中的所有文件。' }}</p>
    <p v-else>{{ checked ? '删除势力文件。如果本 Mod 的势力争霸列表中有这个势力，也会将它移除。' : '保留势力文件和势力争霸配置。' }}</p>
    <p>
      <code class="ui-code">{{ path }}</code>
    </p>
    <template v-if="checked && companionPath">
      <p>同时删除势力争霸配置文件。</p>
      <p>
        <code class="ui-code">{{ companionPath }}</code>
      </p>
    </template>
  </div>
</template>
<script setup lang="ts">
import { computed } from 'vue';
const props = defineProps<{ id: string; label: string; path: string; indexPath: string; companionPath?: string }>();
const options = computed(() => [
  { label: '仅从列表移除', value: 'keep' },
  { label: '移除并删除' + (props.label === '战役' ? '战役目录' : '势力文件'), value: 'delete' },
]);
const checked = defineModel<boolean>('checked', { required: true });
</script>
