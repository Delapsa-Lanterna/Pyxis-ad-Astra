<template>
  <label class="immersive-field-input ui-layout-grid ui-layout-shrink" :data-field-id="field.id">
    <span><ImmersiveText :text="field.schema.label" /></span>
    <n-select
      :virtual-scroll="false"
      :disabled="disabled"
      v-if="mode === 'smart' && (field.schema.options || field.schema.source)"
      ref="input"
      :value="raw"
      :options="selectOptions"
      :render-label="renderOption"
      :status="invalid ? 'error' : undefined"
      :clearable="!field.schema.required"
      :filterable="Boolean(field.schema.source)"
      :tag="isConfigFieldSource(field.schema.source)"
      @update:value="update($event ?? '')"
    />
    <n-input
      class="ui-field-autosize immersive-field-autosize"
      :disabled="disabled"
      :placeholder="inheritedValue !== undefined ? inputText(inheritedValue) : field.inheritOnEmpty ? '留空继承' : undefined"
      v-else
      ref="input"
      :value="raw"
      :type="field.schema.type === 'text' || jsonShape ? 'textarea' : 'text'"
      :autosize="field.schema.type === 'text' || jsonShape ? { minRows: 2, maxRows: 8 } : undefined"
      :status="invalid ? 'error' : undefined"
      @update:value="update"
    />
  </label>
</template>
<script setup lang="ts">
import { computed, h, ref, watch } from 'vue';
import type { ImmersiveField } from '@/domain/immersive/fields';
import { convertSchemaScalarInput, schemaStringValue } from '@/domain/schema/schema-values';
import { parseCsvValue } from '@/domain/schema/csv-value-validation';
import type { SchemaFieldUpdate } from '@/domain/schema/schema.types';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';
import { useFieldSourceOptions } from '@/app/composables/field-editor/use-field-source-options';
import { useRawFieldInput } from '@/shared/runtime/raw-field-input';
import {
  includeCurrentSelectOptions,
  schemaSelectOptions,
  selectOptionValues,
  type SelectOption,
} from '@/domain/field-editor/field-options';
import { useFieldEditMode } from '@/app/composables/field-editor/use-field-edit-mode';
import { isConfigFieldSource } from '@/domain/schema/schema-source-definitions';
import { parseJsonInput, formatJsonInput } from '@/shared/lib/json-input';
import ImmersiveText from './ImmersiveText.vue';
const props = defineProps<{
  field: ImmersiveField;
  value: unknown;
  inheritedValue?: unknown;
  inputKey: string;
  runtimeContext: FieldEditorContext;
  active: boolean;
  autofocus: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ update: [update: SchemaFieldUpdate] }>();
function inputText(value: unknown) {
  const exact = props.field.sourceInteger;
  return exact !== undefined && Number(exact) === value ? exact : schemaStringValue(value);
}
const input = ref<{ focus: () => void } | null>(null);
const mode = useFieldEditMode();
const jsonShape = computed(() => (props.field.schema.type === 'array' ? 'array' : props.field.schema.type === 'object' ? 'object' : null));
watch(input, (control) => {
  if (props.active && props.autofocus && !props.disabled) control?.focus();
});
const { raw, invalid, update } = useRawFieldInput<unknown>({
  key: props.inputKey,
  path: JSON.stringify([props.field.recordKey, props.field.schema.key]),
  label: props.field.schema.label,
  text: () => (jsonShape.value ? formatJsonInput(props.value, jsonShape.value) : inputText(props.value)),
  convert: (text) => {
    if ((props.field.inheritOnEmpty || props.inheritedValue !== undefined) && !text.trim()) return { kind: 'remove' };
    if (props.field.column) {
      const parsed = parseCsvValue(props.field.column, text);
      return parsed.kind === 'error' ? parsed : { kind: 'value', value: text };
    }
    const schema = props.field.schema;
    if (jsonShape.value) return parseJsonInput(text, jsonShape.value);
    if (schema.type === 'integer' || schema.type === 'float' || schema.type === 'boolean') {
      const converted = convertSchemaScalarInput(text, schema);
      return converted.kind === 'set' ? { kind: 'value', value: converted.value } : converted;
    }
    if (schema.required && !text.trim()) return { kind: 'error', message: '必填字段不能为空' };
    return { kind: 'value', value: text };
  },
  apply: (converted) => emit('update', converted.kind === 'value' ? { kind: 'set', value: converted.value } : converted),
  focus: () => input.value?.focus(),
});
const source = useFieldSourceOptions({
  field: () => props.field.schema,
  value: () => raw.value,
  runtimeContext: () => props.runtimeContext,
});
const sourceValues = computed(() => selectOptionValues(source.sourceOptions.value));
const selectOptions = computed(() =>
  props.field.schema.source
    ? includeCurrentSelectOptions(source.sourceOptions.value, [raw.value], sourceValues.value)
    : schemaSelectOptions(props.field.schema, []).map((option) => ({
        ...option,
        label: props.field.optionLabels?.[option.value] ?? option.label,
      })),
);
function renderOption(option: SelectOption) {
  return h('span', { title: option.description ?? undefined }, option.label);
}
</script>
