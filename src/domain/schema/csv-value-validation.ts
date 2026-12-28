import type { CsvColumnControl, CsvColumnSchema, FieldSchema } from './schema.types';
import { convertSchemaScalarInput } from './schema-values';

export function isCsvListControl(control: CsvColumnControl): boolean {
  return control === 'tags' || control === 'multi';
}

export function csvListValues(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function formatCsvListValue(values: string[]): string {
  return values.join(', ');
}

export function csvBooleanOptions() {
  return [
    { label: 'TRUE', value: 'TRUE' },
    { label: 'FALSE', value: 'FALSE' },
  ];
}

export function csvFieldSchema(column: CsvColumnSchema): FieldSchema {
  return {
    ...column,
    label: column.label ?? column.key,
    type:
      column.control === 'number'
        ? (column.valueType ?? 'float')
        : column.control === 'boolean'
          ? 'boolean'
          : column.options || column.source
            ? 'enum'
            : 'string',
  };
}
export function parseCsvValue(column: CsvColumnSchema, raw: string) {
  return parseColumnValue(column, raw);
}
function parseColumnValue(
  column: CsvColumnSchema,
  raw: string,
  field?: FieldSchema,
): { kind: 'empty' } | { kind: 'value'; raw: string; value: string | number | boolean } | { kind: 'error'; message: string } {
  if (!raw) return column.required ? { kind: 'error', message: '必填字段不能为空' } : { kind: 'empty' };
  const parsed = convertSchemaScalarInput(raw, field ?? csvFieldSchema(column));
  if (parsed.kind === 'error') return parsed;
  if (parsed.kind === 'remove') return { kind: 'empty' };
  const value = parsed.value;
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean')
    throw new Error('CSV scalar schema produces a scalar');
  if (column.valueType === 'integer' && typeof value === 'number' && (value < -2147483648 || value > 2147483647))
    return { kind: 'error', message: '请填写 -2147483648 到 2147483647 之间的整数' };
  if (column.options && (column.control === 'tags' ? csvListValues(raw) : [raw]).some((v) => !column.options!.includes(v)))
    return { kind: 'error', message: '值不在允许范围内' };
  return { kind: 'value', raw, value };
}
export function createCsvColumnValidator(column: CsvColumnSchema) {
  const field = csvFieldSchema(column);
  return (raw: string) => {
    const result = parseColumnValue(column, raw, field);
    return result.kind === 'error' ? result.message : null;
  };
}
export function csvValueError(column: CsvColumnSchema, raw: string): string | null {
  return createCsvColumnValidator(column)(raw);
}
export function prepareCsvValue(column: CsvColumnSchema, raw: string): string {
  const parsed = parseCsvValue(column, raw);
  if (parsed.kind === 'error') throw new Error(parsed.message);
  if (parsed.kind === 'empty') return '';
  if (column.control === 'number') {
    const value = parsed.value as number;
    const text = String(value);
    return column.valueType === 'integer' || /[.eE]/.test(text) ? text : `${text}.0`;
  }
  return typeof parsed.value === 'boolean' ? String(parsed.value) : raw;
}
