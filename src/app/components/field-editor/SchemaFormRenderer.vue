<template>
  <SchemaValueInput
    v-if="schema.root"
    :field="schema.root"
    :data-field-path="schema.root.key"
    :value="getNestedValue(modelValue, schema.root.key)"
    :runtime-context="fieldRuntimeContext"
    @update="onFieldUpdate(schema.root!.key, $event)"
  />
  <EditorCollapse v-else :expanded-names="expandedNames" @update:expanded-names="updateExpandedNames">
    <p v-if="matches && !matches.counts.size" class="ui-text-muted ui-text-small ui-text-reset" role="status">匹配 0 个字段</p>
    <template v-for="section in sections" :key="section.id">
      <n-collapse-item v-show="!matches || matches.counts.has(section.id)" :name="section.id" :title="section.label" class="schema-section">
        <template #header-extra
          ><small class="section-header-meta ui-text-muted"
            >{{ matches?.counts.get(section.id) ?? section.fields.length }} 项</small
          ></template
        >
        <SchemaFieldRenderer
          v-for="field in section.fields"
          :key="field.key"
          v-show="!matches || matches.fields.has(field.key)"
          :field="field"
          :value="getNestedValue(modelValue, field.key)"
          :runtime-context="fieldRuntimeContext"
          @update="onFieldUpdate(field.key, $event)"
        />
      </n-collapse-item>
    </template>
    <n-collapse-item
      v-if="showExtraFields"
      v-show="!matches || matches.counts.has('__extra')"
      name="__extra"
      title="额外字段"
      class="schema-section"
    >
      <template #header-extra
        ><small class="section-header-meta ui-text-muted">{{ extraKeys.length }} 项</small></template
      >
      <SchemaValueInput
        :field="{ key: '__extra', label: '额外字段', type: 'object', allowExtraFields: true, reservedKeys: extraKnownKeys }"
        :value="Object.fromEntries(extraKeys.map((key) => [key, extraModelValue[key]]))"
        @update="onExtraUpdate($event.kind === 'set' ? ($event.value as RowData) : {})"
      />
    </n-collapse-item>
  </EditorCollapse>
</template>
<script setup lang="ts">
import { computed, reactive, watch, nextTick } from 'vue';
import { compositionPath } from '@/domain/json-composition';
import { waitForEditorCollapse } from '@/app/components/editors/common/editor-collapse';
import type { FieldProblem } from '@/shared/types';
import { composeJson, editComposedJson } from '@/domain/json-composition';
import EditorCollapse from '@/app/components/editors/common/EditorCollapse.vue';
import NCollapseItem from '@/app/components/editors/common/EditorCollapseItem.vue';
import { extraJsonFieldKeys } from '@/shared/lib/json-fields';
import type { RowData } from '@/shared/types';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { isRowData } from '@/shared/lib/row-data';
import { useControlReadiness } from '@/shared/runtime/async-control';
import { useFieldInputs } from '@/shared/runtime/field-inputs';
import type { FieldSchema, FileSchema, SectionSchema, SchemaFieldUpdate } from '@/domain/schema/schema.types';
import {
  getExtraFieldSource,
  getSchemaFieldKeys,
  getSchemaSections,
  isMultiSourceSchema,
  schemaSectionCollapseIdentity,
} from '@/domain/schema/schema-sections';
import { applySchemaFieldUpdate, getNestedValue, setNestedValue } from '@/domain/schema/schema-values';
import SchemaFieldRenderer from '@/app/components/field-editor/SchemaFieldRenderer.vue';
import SchemaValueInput from '@/app/components/field-editor/SchemaValueInput.vue';
import { useFieldEditMode } from '@/app/composables/field-editor/use-field-edit-mode';
import { useAppFeedback } from '@/app/composables/use-app-feedback';

const mode = useFieldEditMode();
const feedback = useAppFeedback();

const props = defineProps<{
  schema: FileSchema;
  search?: string;
  modifiedFrom?: RowData;
  runtimeContext?: FieldEditorContext | null;
}>();

const localValue = defineModel<RowData>({ required: true });
const modelValue = computed({
  get: () =>
    props.runtimeContext?.composition ? composeJson(localValue.value, props.runtimeContext.composition.sources()) : localValue.value,
  set: (next) => {
    const composition = props.runtimeContext?.composition;
    if (!composition) {
      localValue.value = next;
      return;
    }
    const edit = editComposedJson(localValue.value, modelValue.value, next, composition.sources(), {
      root: composition.root,
      replacement: props.runtimeContext?.document?.root.replacement,
    });
    if (edit.notice) feedback.info(edit.notice);
    if (!edit.rejected) composition.apply([], edit.value, edit.replacement ?? null);
  },
});

const fieldRuntimeContext = computed<FieldEditorContext | null>(() =>
  props.runtimeContext ? { ...props.runtimeContext, readValue: () => modelValue.value } : null,
);
const sections = computed<SectionSchema[]>(() => getSchemaSections(props.schema));

const schemaKeys = computed<string[]>(() => getSchemaFieldKeys(props.schema));

const extraSource = computed(() => getExtraFieldSource(props.schema));

const extraModelValue = computed<RowData>(() => {
  if (!isMultiSourceSchema(props.schema)) return modelValue.value;
  const sourceId = extraSource.value;
  if (!sourceId) return {};
  const sourceValue = modelValue.value[sourceId];
  return sourceValue && typeof sourceValue === 'object' && !Array.isArray(sourceValue) ? (sourceValue as RowData) : {};
});

const extraKnownKeys = computed<string[]>(() => {
  if (!isMultiSourceSchema(props.schema)) return schemaKeys.value;
  const sourceId = extraSource.value;
  if (!sourceId) return [];
  return schemaKeys.value.filter((key) => key.startsWith(`${sourceId}.`)).map((key) => key.slice(sourceId.length + 1));
});

const extraKeys = computed<string[]>(() => extraJsonFieldKeys(extraModelValue.value, extraKnownKeys.value));
const showExtraFields = computed(() => (mode.value === 'smart' ? props.schema.allowExtraFields === true : extraKeys.value.length > 0));

const inputs = useFieldInputs();
const controlsReady = useControlReadiness();
const query = computed(() => props.search?.trim().toLowerCase() ?? '');
const filterCollapsed = reactive(new Set<string>());
watch([query, () => Boolean(props.modifiedFrom)], () => filterCollapsed.clear(), { flush: 'sync' });
function matchesText(field: FieldSchema): boolean {
  return (
    [field.label, field.key, field.description].some((text) => text?.toLowerCase().includes(query.value)) ||
    Boolean(
      field.nested?.some(matchesText) ||
      field.variants?.some(matchesText) ||
      (field.item && matchesText(field.item)) ||
      (field.valueSchema && matchesText(field.valueSchema)),
    )
  );
}

const matches = computed(() => {
  const baseline = props.modifiedFrom;
  if (!query.value && !baseline) return null;
  const pending = baseline ? (inputs?.pending.value.map(({ path }) => compositionPath(path ?? '')) ?? []) : [];
  const changed = (key: string) => {
    if (!baseline || !stableDeepEqual(getNestedValue(localValue.value, key), getNestedValue(baseline, key))) return true;
    const path = compositionPath(key);
    return pending.some((parts) => path.every((part, i) => parts[i] === part));
  };
  const fields = new Set<string>();
  const counts = new Map<string, number>();
  for (const section of sections.value) {
    const whole = section.label.toLowerCase().includes(query.value);
    const selected = section.fields.filter((field) => (whole || matchesText(field)) && changed(field.key));
    if (selected.length) counts.set(section.id, selected.length);
    for (const field of selected) fields.add(field.key);
  }
  if (showExtraFields.value) {
    const source = extraSource.value;
    const previous = source ? baseline?.[source] : baseline;
    const keys = new Set([...extraKeys.value, ...extraJsonFieldKeys(isRowData(previous) ? previous : {}, extraKnownKeys.value)]);
    const extra = [...keys].filter(
      (key) => ('额外字段'.includes(query.value) || key.toLowerCase().includes(query.value)) && changed(source ? source + '.' + key : key),
    );
    if (extra.length) counts.set('__extra', extra.length);
  }
  return { fields, counts };
});
const collapsedSections = reactive(new Set<string>());

function syncCollapsedSections() {
  collapsedSections.clear();
  for (const section of sections.value) {
    if (section.collapsed) {
      collapsedSections.add(section.id);
    }
  }
}

watch(() => schemaSectionCollapseIdentity(props.schema), syncCollapsedSections, {
  immediate: true,
});

const visibleSections = computed(() =>
  matches.value ? [...matches.value.counts.keys()] : [...sections.value.map((section) => section.id), '__extra'],
);
const collapsed = computed(() => (matches.value ? filterCollapsed : collapsedSections));
const expandedNames = computed(() => visibleSections.value.filter((id) => !collapsed.value.has(id)));
function updateExpandedNames(names: (string | number)[]) {
  const open = new Set(names);
  collapsed.value.clear();
  for (const id of visibleSections.value) if (!open.has(id)) collapsed.value.add(id);
}

defineExpose({
  async locate(issue: Pick<FieldProblem, 'path'>, root: HTMLElement, current: () => boolean) {
    const path = compositionPath(issue.path);
    for (const section of sections.value)
      if (section.fields.some((field) => compositionPath(field.key).every((part, i) => path[i] === part)))
        collapsedSections.delete(section.id);
    await nextTick();
    for (;;) {
      if (!current()) return;
      const group = [...root.querySelectorAll<HTMLElement>('.n-collapse-item:not(.n-collapse-item--active)[data-field-path]')].find(
        (element) => compositionPath(element.dataset.fieldPath!).every((part, i) => path[i] === part),
      );
      if (!group) break;
      group.querySelector<HTMLElement>('.n-collapse-item__header-main')!.click();
      await nextTick();
    }
    await waitForEditorCollapse(root);
    await controlsReady();
    if (!current()) return;
    const targets = [...root.querySelectorAll<HTMLElement>('[data-field-path]')];
    const target = targets
      .filter((element) => {
        const parts = compositionPath(element.dataset.fieldPath!);
        return parts.length <= path.length && parts.every((part, i) => path[i] === part);
      })
      .sort((left, right) => compositionPath(right.dataset.fieldPath!).length - compositionPath(left.dataset.fieldPath!).length)[0];
    target?.scrollIntoView({ block: 'nearest' });
    // A dictionary key may itself be a picker. Focus the side that declares the reference.
    const control = target?.hasAttribute('data-reference-value') ? target.querySelector<HTMLElement>(':scope > .field-control') : target;
    const selector = 'input,textarea,select,button,[tabindex]';
    (control?.matches(selector) ? control : control?.querySelector<HTMLElement>(selector))?.focus();
  },
});

function onFieldUpdate(key: string, update: SchemaFieldUpdate) {
  if (update.fileEdit && props.runtimeContext?.applyDocumentEdit && !props.runtimeContext.composition) {
    props.runtimeContext.applyDocumentEdit(update.fileEdit);
    return;
  }
  const updated = applySchemaFieldUpdate(modelValue.value, key, update);
  modelValue.value = updated;
}

function onExtraUpdate(value: RowData) {
  value = {
    ...Object.fromEntries(
      extraKnownKeys.value.filter((key) => Object.hasOwn(extraModelValue.value, key)).map((key) => [key, extraModelValue.value[key]!]),
    ),
    ...value,
  };
  if (!isMultiSourceSchema(props.schema)) {
    modelValue.value = value;
    return;
  }
  const sourceId = extraSource.value;
  if (!sourceId) return;
  modelValue.value = setNestedValue(modelValue.value, sourceId, value);
}
</script>
