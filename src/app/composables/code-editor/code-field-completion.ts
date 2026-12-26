import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { csvBooleanOptions } from '@/domain/schema/csv-value-validation';
import { schemaCatalogOptions } from '@/domain/schema/value-catalogs';
import { isConfigFieldSource, isCsvFieldSource } from '@/domain/schema/schema-source-definitions';
import { completionAction } from './code-game-completion';
import { slotOptions, type SlotLayout } from './code-field-sources';
import type { FieldTarget } from './code-field-target';
import type { FieldSchema } from '@/domain/schema/schema.types';

const labels = {
  string: '文字',
  text: '多行文字',
  integer: '整数',
  float: '数值',
  boolean: '布尔值',
  enum: '选项',
  'color-rgb': 'RGB 颜色',
  'color-rgba': 'RGBA 颜色',
  'path-image': '图片路径',
  path: '路径',
  'string-array': '文字列表',
  'tag-select': '标签',
  object: '对象',
  array: '数组',
  json: 'JSON',
};
export function fieldLabel(field: FieldSchema) {
  return [field.label, field.script ? 'Java 类' : labels[field.type], field.required ? '必填' : ''].filter(Boolean).join(' · ');
}
export function fieldHelp(field: FieldSchema) {
  const parts = [fieldLabel(field), field.description];
  if (field.min !== undefined || field.max !== undefined) parts.push('范围 ' + (field.min ?? '−∞') + ' 到 ' + (field.max ?? '+∞'));
  if (field.options?.length) parts.push(field.options.join('、'));
  if (field.default !== undefined && field.default !== '') parts.push('默认值 ' + JSON.stringify(field.default));
  return [...parts, field.warning, field.danger].filter(Boolean).join('\n');
}

type FieldOption = { value: string; label: string; description?: string | null; definition?: FieldSchema };
export function optionSource(field?: FieldSchema) {
  const source = field?.source;
  return !field?.options?.length && source && (isConfigFieldSource(source) || isCsvFieldSource(source)) ? source : undefined;
}
function valueChoices(field: FieldSchema, csv: boolean, slots: SlotLayout | undefined, external: FieldOption[]): FieldOption[] {
  if (field.type === 'boolean')
    return csv
      ? csvBooleanOptions()
      : [
          { value: 'true', label: '真' },
          { value: 'false', label: '假' },
        ];
  const suggestions = field.suggestions?.length ? schemaCatalogOptions({ ...field, options: field.suggestions }) : [];
  return [...schemaCatalogOptions(field), ...(slotOptions(field, slots) ?? []), ...suggestions, ...external];
}

export function fieldOptions(
  context: CompletionContext,
  target: FieldTarget,
  csv: boolean,
  current: () => boolean,
  slots?: SlotLayout,
  external: FieldOption[] = [],
): CompletionResult | null {
  const { from, to, field, fields, prefix, encode } = target;
  const entries: FieldOption[] = fields
    ? fields.map((definition) => ({
        value: definition.key,
        label: fieldLabel(definition),
        description: fieldHelp(definition),
        definition,
      }))
    : field
      ? valueChoices(field, csv, slots, external)
      : [];
  const needle = prefix.toLowerCase();
  const seen = new Set(target.omit);
  const ranked: Completion[][] = [[], [], [], []];
  for (const entry of entries) {
    const { value, label, description, definition } = entry;
    if (seen.has(value)) continue;
    seen.add(value);
    const key = value.toLowerCase();
    const rank =
      !needle || key === needle ? 0 : key.startsWith(needle) ? 1 : label.toLowerCase().includes(needle) ? 2 : key.includes(needle) ? 3 : -1;
    if (rank === -1) continue;
    ranked[rank]!.push({
      label: value,
      detail: label !== value ? label : undefined,
      type: definition ? 'property' : field?.script ? 'class' : 'constant',
      info: description || undefined,
      apply: completionAction(context, current, () => encode(value, definition)),
    });
  }
  const options = ranked.flat();
  return options.length ? { from, to, options, filter: false } : null;
}
