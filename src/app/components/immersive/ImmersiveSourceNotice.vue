<template>
  <div v-if="records.length" class="immersive-source-notice ui-layout-grid">
    <strong><ImmersiveText text="数据来源" font="heading" /></strong>
    <div class="immersive-source-notice-content ui-layout-grid ui-text-wrap" v-for="record in records" :key="record.key">
      <span
        ><ImmersiveText
          :text="record.source?.source === 'core' ? '来自原版' : record.source?.source === 'reference' ? '来自引用的 Mod' : '缺少数据'"
      /></span>
      <small><ImmersiveText :text="record.source?.path ?? writePath(record)" block /></small>
      <small v-if="record.referencedBy.length > 1"><ImmersiveText :text="'关联：' + record.referencedBy.join('、')" block /></small>
      <n-button
        v-if="perRecord && isExternalSource(record.source?.source)"
        :disabled="saving"
        @click="$emit('create-overrides', [record.key])"
        >将这项保存到当前 Mod</n-button
      >
      <n-button
        v-if="perRecord && record.value.state === 'missing' && record.target.kind === 'spec'"
        :disabled="saving"
        @click="$emit('create-source', record.key)"
        >补全缺失内容</n-button
      >
    </div>
    <n-button
      v-if="!perRecord && records.some((record) => isExternalSource(record.source?.source))"
      :disabled="saving"
      @click="$emit('create-overrides')"
      >保存到当前 Mod</n-button
    >
    <span v-if="records.some((record) => record.value.state === 'missing')"
      ><ImmersiveText text="点击缺少内容的字段即可填写。" block
    /></span>
  </div>
</template>
<script setup lang="ts">
import type { JointEditRecord } from '@/shared/types';
import { isExternalSource } from '@/shared/lib/resource-ref';
import ImmersiveText from './ImmersiveText.vue';
withDefaults(defineProps<{ records: JointEditRecord[]; saving: boolean; perRecord?: boolean }>(), { perRecord: false });
defineEmits<{ 'create-overrides': [keys?: string[]]; 'create-source': [key: string] }>();
function writePath(record: JointEditRecord) {
  return record.target.kind === 'spec' ? record.target.target.write.path : record.target.write.path;
}
</script>
