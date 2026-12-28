<template>
  <FieldRow v-if="field" :path="path" :field-key="field.key" :label="field.label">
    <SchemaScalarInput
      :key="field.key"
      :field="field"
      :value="undefined"
      :input-key="field.key"
      @update="$event.kind === 'set' && $emit('update', field.key, $event.value as number)"
    />
    <template #hint
      ><span class="ui-text-muted ui-text-small">最后一个点的 X 为 {{ field.x }}</span></template
    >
  </FieldRow>
</template>
<script setup lang="ts">
import { computed } from 'vue';
import FieldRow from '@/shared/ui/FieldRow.vue';
import SchemaScalarInput from '@/app/components/field-editor/SchemaScalarInput.vue';

const props = defineProps<{ path: string; values: unknown }>();
defineEmits<{ update: [path: string, value: number] }>();
const field = computed(() => {
  const values = props.values;
  if (!Array.isArray(values) || values.length % 2 === 0) return null;
  return { label: '补齐 Y 坐标', key: props.path + '[' + values.length + ']', type: 'float' as const, required: true, x: values.at(-1) };
});
</script>
