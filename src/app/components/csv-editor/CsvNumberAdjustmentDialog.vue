<template>
  <div class="dialog-body">
    <p>先乘以倍数，再增减和取整，最后应用上下限。空白单元格和注释行保持原样。</p>
    <div v-for="field in fields" :key="field.key" class="dialog-group">
      <span class="ui-text-small ui-text-muted">{{ field.label }}</span>
      <n-input
        size="small"
        :value="input[field.key]"
        :input-props="{ 'aria-label': field.label }"
        :placeholder="field.placeholder"
        @update:value="emit('update:input', { ...input, [field.key]: $event })"
      />
    </div>
    <p v-if="preview.error" role="alert">{{ preview.error }}</p>
    <template v-else-if="preview.count">
      <p>
        选中 {{ preview.count }} 个数值，合计 {{ format(preview.sum) }}，平均 {{ format(preview.sum / preview.count) }}，范围
        {{ format(preview.min) }} 至 {{ format(preview.max) }}。
      </p>
      <div v-if="preview.changed" class="dialog-group">
        <strong>修改预览{{ preview.changed > 5 ? ' (前 5 项)' : '' }}</strong>
        <code v-for="(line, index) in preview.examples" :key="index" class="ui-code ui-text-wrap">{{ line }}</code>
      </div>
      <p v-else>调整参数后可预览修改。</p>
    </template>
  </div>
</template>
<script setup lang="ts">
import type { adjustCsvNumbers, CsvNumberAdjustment } from '@/domain/csv-editor/csv-number-adjustment';

defineProps<{ input: CsvNumberAdjustment; preview: ReturnType<typeof adjustCsvNumbers> }>();
const emit = defineEmits<{ 'update:input': [value: CsvNumberAdjustment] }>();
const fields = [
  { key: 'factor', label: '倍数', placeholder: '1' },
  { key: 'offset', label: '增减值', placeholder: '0' },
  { key: 'multiple', label: '取整间隔', placeholder: '留空保留小数，填 25 取最接近的 25 的倍数' },
  { key: 'minimum', label: '下限', placeholder: '不限' },
  { key: 'maximum', label: '上限', placeholder: '不限' },
] as const;
const format = (value: number) => String(Number(value.toPrecision(10)));
</script>
