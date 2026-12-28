<template>
  <EditorCollapse v-model:expanded-names="expanded">
    <component
      v-for="row in rows"
      :is="row.group ? EditorCollapseItem : SchemaFieldRow"
      :key="row.id"
      v-memo="[row, runtimeContext]"
      v-bind="
        row.group
          ? { name: row.id, title: row.field.label, class: 'schema-section', 'data-field-path': row.path }
          : { field: row.field, path: row.path, 'data-reference-value': row.dynamic && !array && row.field.source ? '' : undefined }
      "
      :class="{ 'ui-retained-hidden': !row.visible }"
    >
      <template v-if="row.group || (row.dynamic && !array)" #[row.labelSlot]>
        <SchemaScalarInput
          v-if="row.dynamic && !array && row.origin === null && !keyPicker"
          class="field-map-key-editor"
          :field="keyField"
          :value="row.key"
          :input-key="`${inputKey}/${row.id}/key`"
          :validate="(value) => validateName(row, String(value))"
          @update="rename(row, $event)"
          @click.stop
        />
        <n-select
          v-else-if="row.dynamic && !array && row.origin === null"
          class="field-map-key-editor"
          :value="row.key"
          :options="renameOptions(row.key)"
          @keydown.capture="keepInputComposition"
          :render-label="renderSelectLabel"
          filterable
          tag
          size="small"
          @click.stop
          @update:value="rename(row, { kind: 'set', value: $event })"
        />
        <span v-else>{{ row.dynamic && !array ? row.key : row.field.label }}</span>
      </template>
      <template #[row.actionSlot]>
        <div class="ui-control-row" @click.stop>
          <n-button
            v-if="row.remove"
            class="compact-icon-button ui-control-reset"
            size="tiny"
            quaternary
            :title="field.preserveIndices ? '清空条目' : row.dynamic ? '删除条目' : '移除字段'"
            :aria-label="field.preserveIndices ? '清空条目' : row.dynamic ? '删除条目' : '移除字段'"
            @click="remove(row)"
          >
            <svg class="compact-icon-button-icon ui-control-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7m3 3v7m6-7v7" />
            </svg>
          </n-button>
        </div>
      </template>
      <slot :row="row" :origin="row.origin" :update="(update: SchemaFieldUpdate) => updateRow(row, update)" />
    </component>
    <div v-if="canAdd" class="ui-control-row">
      <n-select
        v-if="adding"
        ref="slotSelect"
        class="field-map-key-editor"
        :value="null"
        :options="availableSlots"
        :show="true"
        filterable
        tag
        size="small"
        :placeholder="keyField.label"
        :render-label="renderSelectLabel"
        @update:value="add(adding!, $event)"
        @update:show="!$event && closeSlotSelect()"
        @keydown.capture="keepInputComposition"
        @keydown.esc="adding = null"
      />
      <template v-else>
        <n-button
          v-for="choice in choices"
          :key="choice.label"
          size="tiny"
          :disabled="keyPicker && !availableSlots.length"
          @click="keyPicker ? (adding = choice) : add(choice)"
          >+ {{ choice.label }}</n-button
        >
      </template>
    </div>
  </EditorCollapse>
</template>
<script setup lang="ts">
import { computed, ref, watch, shallowRef, nextTick } from 'vue';
import type { SelectInst, SelectRenderLabel } from 'naive-ui/es/select';
import { useFieldSourceOptions } from '@/app/composables/field-editor/use-field-source-options';
import { flattenSelectOptions, schemaSelectOptions, type FlatSelectOption } from '@/domain/field-editor/field-options';
import EditorCollapse from '@/app/components/editors/common/EditorCollapse.vue';
import EditorCollapseItem from '@/app/components/editors/common/EditorCollapseItem.vue';
import SchemaFieldRow from './SchemaFieldRow.vue';
import SchemaScalarInput from './SchemaScalarInput.vue';
import { fieldCompositionOrigin, fieldDocumentPath, type FieldEditorContext } from '@/domain/field-editor/field-editor-context';
import { keepInputComposition, useFieldInputs } from '@/shared/runtime/field-inputs';
import { useFieldEditMode } from '@/app/composables/field-editor/use-field-edit-mode';
import {
  schemaCollection,
  schemaFieldRequired,
  schemaFieldVisible,
  schemaFieldVariant,
  schemaInitialValue,
  schemaKeyValueEntries,
  schemaKeyValueOutput,
} from '@/domain/schema/schema-values';
import { prepareSchemaValue, prepareValue } from '@/domain/schema/game-number';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import type { FieldSchema, SchemaFieldUpdate } from '@/domain/schema/schema.types';
import type { DocumentEdit, FilePath } from '@/shared/types';
import type { RowData } from '@/shared/types';
const props = defineProps<{
  field: FieldSchema;
  value: unknown;
  inputKey: string;
  fieldPath: string;
  runtimeContext?: FieldEditorContext | null;
}>();
const emit = defineEmits<{ update: [update: SchemaFieldUpdate] }>();
const renderSelectLabel: SelectRenderLabel = (option, selected) => String(selected ? option.value : option.label);
const inputs = useFieldInputs(),
  mode = useFieldEditMode();
const array = computed(() => props.field.type === 'array');
const format = computed(() => (Array.isArray(props.value) || props.value === undefined ? props.field.format : undefined));
const entries = computed(() =>
  array.value
    ? Array.isArray(props.value)
      ? props.value.map((val, index) => ({ key: String(index), val }))
      : []
    : schemaKeyValueEntries(props.value, format.value),
);
const definitions = computed(() => props.field.nested ?? []);
const item = computed<FieldSchema>(
  () => (array.value ? props.field.item : props.field.valueSchema) ?? { key: 'value', label: '内容', type: 'json' },
);
const keyField = computed<FieldSchema>(() => ({ key: 'name', label: '名称', type: 'string', required: true, ...props.field.keySchema }));
const { sourceOptions } = useFieldSourceOptions({
  field: () => keyField.value,
  value: () => undefined,
  runtimeContext: () => props.runtimeContext,
});
const names = computed(() => [...entries.value, ...definitions.value].map(({ key }) => key));
const usedNames = computed(() => new Set(names.value.concat(props.field.reservedKeys ?? [])));
const keyPicker = computed(() => Boolean(keyField.value.source || keyField.value.options?.length));
const keyOptions = computed(() => {
  const availableSlots: FlatSelectOption[] = [],
    selected = new Map<string, { index: number; option: FlatSelectOption }>();
  for (const option of flattenSelectOptions(schemaSelectOptions(keyField.value, sourceOptions.value))) {
    if (usedNames.value.has(option.value)) selected.set(option.value, { index: availableSlots.length, option });
    else availableSlots.push(option);
  }
  return { availableSlots, selected };
});
const availableSlots = computed(() => keyOptions.value.availableSlots);
function renameOptions(key: string) {
  const current = keyOptions.value.selected.get(key);
  return availableSlots.value.toSpliced(current?.index ?? availableSlots.value.length, 0, current?.option ?? { label: key, value: key });
}
const adding = shallowRef<FieldSchema | null>(null),
  slotSelect = ref<SelectInst | null>(null);
async function closeSlotSelect() {
  await nextTick();
  adding.value = null;
}
watch(slotSelect, (select) => select?.focusInput?.(), { flush: 'post' });
watch(
  () => [props.inputKey, props.fieldPath, props.runtimeContext?.sessionId, props.runtimeContext?.sourceContextKey, sourceOptions.value],
  () => {
    adding.value = null;
  },
);
const choices = computed(
  () => item.value.variants ?? [{ ...item.value, label: props.field.presentation === 'groups' ? '添加分组' : '添加项' }],
);
const canAdd = computed(
  () =>
    props.field.editable !== false &&
    props.field.operations?.add !== false &&
    entries.value.length < (props.field.maxEntries ?? Infinity) &&
    (array.value || mode.value === 'plain' || props.field.allowExtraFields === true) &&
    !rows.value.some((row) => row.id === '__extra'),
);
const groupStates = ref(new Map<string, boolean>());
interface Row {
  id: string;
  key: string;
  index: number;
  sourceIndex: number;
  value: unknown;
  field: FieldSchema;
  path: string;
  inputKey: string;
  dynamic: boolean;
  labelSlot: string;
  actionSlot: string;
  group: boolean;
  remove: boolean;
  origin: string | null;
  visible: boolean;
}
const filePath = computed<FilePath | null>(() => {
  void props.value;
  const context = props.runtimeContext;
  const path = context ? fieldDocumentPath(context, props.fieldPath) : null;
  return path && context?.document?.find(path) ? path : null;
});
function sourceLength() {
  const source = filePath.value ? props.runtimeContext!.document!.find(filePath.value) : undefined;
  return source?.content.kind === 'object' || source?.content.kind === 'array' ? source.content.value.length : entries.value.length;
}
const rows = computed<Row[]>((previous) => {
  const before = new Map(previous?.map((row) => [row.id, row]));
  const fixed = new Map(definitions.value.map((field) => [field.key, field]));
  const sourceNode = props.runtimeContext?.document && filePath.value ? props.runtimeContext.document.find(filePath.value) : null;
  const ids =
    sourceNode?.content.kind === 'array'
      ? sourceNode.content.value.map((node) => String(node.id))
      : sourceNode?.content.kind === 'object'
        ? sourceNode.content.value.map(([, node]) => String(node.id))
        : [];
  const ordered = array.value || format.value === 'array-of-entries';
  const indices = new Map(entries.value.map((entry, index) => [entry.key, index]));
  const sourceIndices =
    sourceNode?.content.kind === 'object' ? new Map(sourceNode.content.value.map(([key], index) => [key, index])) : null;
  const fieldValue = (key: string) => entries.value[indices.get(key) ?? -1]?.val;
  const content = props.runtimeContext?.readValue?.() ?? (props.value as RowData);
  const values = array.value
    ? entries.value
    : [
        ...definitions.value.map((field) => ({ key: field.key, val: fieldValue(field.key) })),
        ...entries.value.filter((entry) => !fixed.has(entry.key) && (mode.value === 'plain' || props.field.allowExtraFields === true)),
      ];
  const all = values
    .map((entry, displayIndex): Row => {
      // Ordered dictionaries can contain multiple assignments to the same slot.
      const index = ordered ? displayIndex : (indices.get(entry.key) ?? -1),
        definition = fixed.get(entry.key) ?? item.value;
      const selected = definition.variants ? schemaFieldVariant(definition, entry.val) : definition;
      const field: FieldSchema = {
        ...selected,
        required: schemaFieldRequired(selected, fieldValue),
        ...(array.value ? { key: '', label: `${selected.label} ${displayIndex + 1}` } : {}),
        ...(props.field.partial || props.runtimeContext?.partial ? { partial: true, required: false, requiredWhen: undefined } : {}),
      };
      const dynamic = array.value || !fixed.has(entry.key);
      const path =
        format.value === 'array-of-entries'
          ? `${props.fieldPath}[${index}][${JSON.stringify(entry.key)}]`
          : `${props.fieldPath}[${array.value ? entry.key : JSON.stringify(entry.key)}]`;
      const documentPath = props.runtimeContext ? fieldDocumentPath(props.runtimeContext, path) : null;
      const sourceIndex = sourceIndices
        ? (sourceIndices.get(entry.key) ?? -1)
        : sourceNode?.content.kind === 'array'
          ? documentPath
            ? Number(documentPath[filePath.value!.length])
            : -1
          : index;
      const group = props.field.presentation === 'groups' ? !dynamic || field.type === 'object' : dynamic && schemaCollection(field);
      const id = dynamic ? (ids[sourceIndex] ?? `${props.inputKey}:${ordered ? index : entry.key}`) : `field:${entry.key}`;
      const origin = fieldCompositionOrigin(props.runtimeContext, path);
      const current: Row = {
        id,
        key: entry.key,
        index,
        sourceIndex,
        value: entry.val,
        dynamic,
        labelSlot: group ? 'header' : 'label',
        actionSlot: group ? 'header-extra' : 'actions',
        path,
        inputKey: `${props.inputKey}/${id}`,
        field,
        origin,
        group,
        remove:
          origin === null &&
          props.field.editable !== false &&
          props.field.operations?.remove !== false &&
          index >= 0 &&
          (entries.value.length > (props.field.minEntries ?? 0) || (props.field.minEntries === 1 && !props.field.required)) &&
          (dynamic || (!field.required && props.field.presentation !== 'groups')),
        visible: schemaFieldVisible(field.visibleWhen, content),
      };
      const old = before.get(id);
      return old && stableDeepEqual(old, current, true) ? old : current;
    })
    .filter((row) => row.visible || before.has(row.id));
  const fixedRows = all.filter((row) => !row.dynamic),
    variableRows = all.filter((row) => row.dynamic);
  const grouped = props.field.presentation === 'groups';
  if (!grouped && (!fixedRows.length || props.field.allowExtraFields !== true)) return all;
  const groups = grouped ? variableRows.filter((row) => row.group) : [];
  const extra = grouped ? variableRows.filter((row) => !row.group) : variableRows;
  if (mode.value === 'smart' ? props.field.allowExtraFields !== true : !extra.length) return [...fixedRows, ...groups];
  const extraRow: Row = {
    id: '__extra',
    key: '__extra',
    index: -1,
    sourceIndex: -1,
    dynamic: false,
    group: true,
    value: schemaKeyValueOutput(
      extra.map((row) => ({ key: row.key, val: row.value })),
      undefined,
    ),
    field: {
      key: '__extra',
      label: '额外字段',
      type: 'object',
      allowExtraFields: true,
      keySchema: props.field.keySchema,
      valueSchema: item.value,
      operations: props.field.operations,
      reservedKeys: [...(props.field.reservedKeys ?? []), ...fixedRows.map((row) => row.key), ...groups.map((row) => row.key)],
    },
    path: props.fieldPath,
    inputKey: `${props.inputKey}/__extra`,
    labelSlot: 'header',
    actionSlot: 'header-extra',
    remove: false,
    origin: null,
    visible: true,
  };
  return [...fixedRows, ...groups, extraRow];
});
const expanded = computed({
  get: () => rows.value.filter((row) => row.group && (groupStates.value.get(row.id) ?? !row.dynamic)).map((row) => row.id),
  set: (names: (string | number)[]) => {
    groupStates.value = new Map(rows.value.filter((row) => row.group).map((row) => [row.id, names.includes(row.id)]));
  },
});
watch(
  () => rows.value.filter((row) => row.group).map((row) => row.id),
  (next, before) => {
    const known = new Set(before),
      retained = new Set(next);
    for (const key of groupStates.value.keys()) if (!retained.has(key)) groupStates.value.delete(key);
    for (const key of next) if (!known.has(key)) groupStates.value.set(key, true);
  },
);
function publish(next: { key: string; val: unknown }[], fileEdit?: DocumentEdit) {
  emit('update', {
    kind: 'set',
    value: array.value ? next.map((entry) => entry.val) : schemaKeyValueOutput(next, format.value),
    ...(fileEdit ? { fileEdit } : {}),
  });
}
function updateRow(row: Row, update: SchemaFieldUpdate) {
  row = rows.value.find((current) => current.id === row.id)!;
  if (update.kind === 'remove') return remove(row);
  if (row.id === '__extra') {
    const retained = new Set(rows.value.filter((row) => row.id !== '__extra').map((row) => row.key));
    publish(
      [...entries.value.filter((entry) => retained.has(entry.key)), ...schemaKeyValueEntries(update.value, undefined)],
      update.fileEdit,
    );
    return;
  }
  const exclusive = props.field.exclusiveKeys?.includes(row.key) ? props.field.exclusiveKeys : [];
  const removesExclusive = entries.value.some((entry) => entry.key !== row.key && exclusive.includes(entry.key));
  const next = entries.value.filter((entry) => entry.key === row.key || !exclusive.includes(entry.key));
  if (row.index < 0) {
    next.push({ key: row.key, val: update.value });
    const edit = filePath.value
      ? {
          kind: 'objectSplice' as const,
          path: filePath.value,
          index: sourceLength(),
          delete: 0,
          insert: [[row.key, prepareSchemaValue(update.value, row.field)] as [string, ReturnType<typeof prepareSchemaValue>]],
        }
      : undefined;
    publish(next, removesExclusive ? undefined : edit);
    return;
  }
  const index = removesExclusive ? next.findIndex((entry) => entry.key === row.key) : row.index;
  next[index] = { key: row.key, val: update.value };
  const edit =
    update.fileEdit ??
    (filePath.value
      ? {
          kind: 'replace' as const,
          path: [
            ...filePath.value,
            ...(format.value === 'array-of-entries' ? [String(row.sourceIndex)] : []),
            array.value ? String(row.sourceIndex) : row.key,
          ],
          value: prepareSchemaValue(update.value, row.field),
        }
      : undefined);
  publish(next, removesExclusive ? undefined : edit);
}
function remove(row: Row) {
  row = rows.value.find((current) => current.id === row.id)!;
  inputs?.cancel(row.inputKey);
  if (props.field.preserveIndices) {
    updateRow(row, { kind: 'set', value: schemaInitialValue(item.value) });
    return;
  }
  if (!props.field.required && props.field.minEntries === 1 && sourceLength() === 1) {
    emit('update', { kind: 'remove' });
    return;
  }
  const next = entries.value.filter((_, index) => index !== row.index);
  const edit = filePath.value
    ? array.value || format.value === 'array-of-entries'
      ? { kind: 'arraySplice' as const, path: filePath.value, index: row.sourceIndex, delete: 1, insert: [] }
      : { kind: 'objectSplice' as const, path: filePath.value, index: row.sourceIndex, delete: 1, insert: [] }
    : undefined;
  publish(next, edit);
}
function validateName(row: Row | null, name: string) {
  return name !== row?.key && usedNames.value.has(name) ? '此名称已被使用或属于保留名称，请换一个名称' : null;
}
function rename(row: Row, update: SchemaFieldUpdate) {
  row = rows.value.find((current) => current.id === row.id)!;
  if (update.kind !== 'set') return;
  const key = String(update.value);
  if (key === row.key || validateName(row, key)) return;
  const next = [...entries.value];
  next[row.index] = { key, val: row.value };
  const previous = filePath.value
    ? props.runtimeContext!.document!.prepared([
        ...filePath.value,
        ...(format.value === 'array-of-entries' ? [String(row.sourceIndex)] : []),
        row.key,
      ])
    : prepareSchemaValue(row.value, row.field);
  const edit = filePath.value
    ? {
        kind: 'objectSplice' as const,
        path: format.value === 'array-of-entries' ? [...filePath.value, String(row.sourceIndex)] : filePath.value,
        index: format.value === 'array-of-entries' ? 0 : row.sourceIndex,
        delete: 1,
        insert: [[key, previous] as [string, typeof previous]],
      }
    : undefined;
  publish(next, edit);
}
function add(choice: FieldSchema, selected?: string) {
  if (selected !== undefined && validateName(null, selected)) return;
  adding.value = null;
  const initial = selected ?? (props.field.keySchema ? schemaInitialValue(props.field.keySchema) : 'newField');
  let key = array.value ? String(entries.value.length) : String(initial);
  for (let sequence = 1; usedNames.value.has(key); sequence++)
    key = typeof initial === 'number' ? String(initial + sequence) : `${String(initial)}${sequence}`;
  const value = schemaInitialValue(choice),
    prepared = prepareSchemaValue(value, choice),
    index = sourceLength();
  const edit = filePath.value
    ? array.value || format.value === 'array-of-entries'
      ? {
          kind: 'arraySplice' as const,
          path: filePath.value,
          index,
          delete: 0,
          insert: [
            array.value
              ? prepared
              : {
                  value: { kind: 'object' as const, value: [[key, prepared.value]] as [string, typeof prepared.value][] },
                  target: {
                    ...prepareValue({}).target,
                    children: { kind: 'object' as const, items: [[key, prepared.target]] as [string, typeof prepared.target][] },
                  },
                },
          ],
        }
      : { kind: 'objectSplice' as const, path: filePath.value, index, delete: 0, insert: [[key, prepared] as [string, typeof prepared]] }
    : undefined;
  publish([...entries.value, { key, val: value }], edit);
}
</script>
