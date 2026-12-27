import { validateSchemaSources } from '@/domain/schema/schema-sources';
import { isConfigFieldSource } from '@/domain/schema/schema-source-definitions';
import {
  CSV_COLUMN_CONTROL_SET,
  FIELD_TYPE_SET,
  SCHEMA_SOURCE_TYPE_SET,
  type CsvColumnSchema,
  type FieldSchema,
  type FileSchema,
  type SchemaSourceType,
  type SectionSchema,
  type ValueCatalog,
  type ValueCatalogEntry,
} from '@/domain/schema/schema.types';

const FIELD_SCHEMA_VERSION = 'pyxis-ad-astra/field-schema/v1';
const CSV_COLUMNS_VERSION = 'pyxis-ad-astra/csv-columns/v1';

// Runtime shape validation: schema assets become typed output only through this entry.

export function parseFileSchema(id: string, raw: unknown): FileSchema {
  const asset = asRecord(raw, `schema ${id}`);
  if (asset.$schema !== FIELD_SCHEMA_VERSION) {
    throw new Error(`schema ${id}: $schema 必须是 ${FIELD_SCHEMA_VERSION}`);
  }
  if (typeof asset.id !== 'string' || asset.id !== id) {
    throw new Error(`schema ${id}: id 必须是 ${id}`);
  }
  const sections = asset.sections === undefined ? undefined : parseSections(id, asset.sections);
  const schema: FileSchema = {
    $schema: FIELD_SCHEMA_VERSION,
    id: asset.id,
    ...(sections ? { sections } : {}),
  };
  if (asset.root !== undefined) schema.root = parseField(id, 'root', asset.root);
  if (asset.definitions !== undefined)
    schema.definitions = Object.fromEntries(
      Object.entries(asRecord(asset.definitions, `schema ${id} definitions`)).map(([key, value]) => [
        key,
        parseField(id, `definitions.${key}`, value),
      ]),
    );
  if (isBoolean(asset.allowExtraFields)) schema.allowExtraFields = asset.allowExtraFields;
  if (isString(asset.fileType)) schema.fileType = asset.fileType;
  if (isString(asset.displayName)) schema.displayName = asset.displayName;
  if (isString(asset.description)) schema.description = asset.description;
  if (isString(asset.targetFile)) schema.targetFile = asset.targetFile;
  if (isString(asset.gameVersion)) schema.gameVersion = asset.gameVersion;
  if (asset.sources !== undefined) schema.sources = parseSources(id, asset.sources);
  validateSchemaSources(schema);
  return schema;
}

function parseSections(id: string, raw: unknown): SectionSchema[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`schema ${id}: sections 必须是非空数组`);
  }
  return raw.map((section, index) => {
    const record = asRecord(section, `schema ${id} sections[${index}]`);
    if (typeof record.id !== 'string' || typeof record.label !== 'string') {
      throw new Error(`schema ${id} sections[${index}]: 缺少 id/label`);
    }
    const collapsed = record.collapsed === true ? { collapsed: true } : {};
    return {
      id: record.id,
      label: record.label,
      ...collapsed,
      ...(record.visibleWhen !== undefined ? { visibleWhen: parseVisibility(record.visibleWhen) } : {}),
      fields: parseFields(id, `sections[${index}].fields`, record.fields),
    };
  });
}

function parseFields(id: string, path: string, raw: unknown): FieldSchema[] {
  if (!Array.isArray(raw)) {
    throw new Error(`schema ${id}: ${path} 必须是数组`);
  }
  return raw.map((field, index) => parseField(id, `${path}[${index}]`, field));
}

function parseField(id: string, path: string, raw: unknown): FieldSchema {
  const record = asRecord(raw, `schema ${id} ${path}`);
  if (typeof record.key !== 'string' || typeof record.label !== 'string') {
    throw new Error(`schema ${id} ${path}: 缺少 key/label`);
  }
  if (typeof record.type !== 'string' || !FIELD_TYPE_SET.has(record.type)) {
    throw new Error(`schema ${id} ${path}: 非法字段类型 ${String(record.type)}`);
  }
  const field: FieldSchema = {
    key: record.key,
    type: record.type as FieldSchema['type'],
    label: record.label,
  };
  if (isString(record.ref)) field.ref = record.ref;
  if (isString(record.issueCode)) field.issueCode = record.issueCode;
  if (isString(record.issueMessage)) field.issueMessage = record.issueMessage;
  if (isBoolean(record.identity)) field.identity = record.identity;
  if (record.script !== undefined) {
    if (!isBoolean(record.script) || field.type !== 'string') throw new Error(`schema ${id} ${path}: 脚本标记必须用于字符串字段且为布尔值`);
    field.script = record.script;
  }
  if (record.visibleWhen !== undefined) field.visibleWhen = parseVisibility(record.visibleWhen);
  if (isString(record.description)) field.description = record.description;
  if (isBoolean(record.required)) field.required = record.required;
  if (isBoolean(record.allowEmptyString)) field.allowEmptyString = record.allowEmptyString;
  if (isBoolean(record.editable)) field.editable = record.editable;
  if (isBoolean(record.allowExtraFields)) field.allowExtraFields = record.allowExtraFields;
  if (isBoolean(record.partial)) field.partial = record.partial;
  if (record.default !== undefined) field.default = record.default;
  if (isString(record.warning)) field.warning = record.warning;
  if (isString(record.danger)) field.danger = record.danger;
  if (isString(record.source)) field.source = record.source;
  if (record.imageDirectories !== undefined) field.imageDirectories = parseImageDirectories(record.imageDirectories);
  if (record.pathBase !== undefined) {
    if (record.pathBase !== 'mod' && record.pathBase !== 'mission') throw new Error(`schema ${id}: ${path} 路径基准无效`);
    field.pathBase = record.pathBase;
  }
  if (isNumber(record.min)) field.min = record.min;
  if (isNumber(record.max)) field.max = record.max;
  if (isNumber(record.minEntries)) field.minEntries = record.minEntries;
  if (isNumber(record.minEntriesWhenComplete)) field.minEntriesWhenComplete = record.minEntriesWhenComplete;
  if (record.coordinate !== undefined) {
    const indexed = field.type === 'float' && /\[[01]\]$/.test(field.key);
    if (record.coordinate === 'axis' && field.type === 'float') field.coordinate = 'axis';
    else if (record.coordinate === 'point' && indexed) field.coordinate = 'point';
    else if (record.coordinate === 'points' && (indexed || field.type === 'array')) field.coordinate = 'points';
    else throw new Error(`schema ${id} ${path}: 坐标字段类型或下标无效`);
  }
  if (isBoolean(record.preserveIndices)) field.preserveIndices = record.preserveIndices;
  if (isBoolean(record.replaceInheritedObject)) field.replaceInheritedObject = record.replaceInheritedObject;
  if (isNumber(record.maxEntries)) field.maxEntries = record.maxEntries;
  if (isStringArray(record.exclusiveKeys)) field.exclusiveKeys = record.exclusiveKeys;
  if (record.requiredWhen !== undefined) {
    const condition = asRecord(record.requiredWhen, `schema ${id} ${path}.requiredWhen`);
    if (
      !Object.values(condition).every(
        (value) => isString(value) || isNumber(asRecord(value, 'requiredWhen').min) || asRecord(value, 'requiredWhen').missing === true,
      )
    )
      throw new Error(`schema ${id} ${path}: 非法 requiredWhen`);
    field.requiredWhen = condition as FieldSchema['requiredWhen'];
  }
  if (isNumber(record.step)) field.step = record.step;
  if (isStringArray(record.options)) field.options = record.options;
  if (isString(record.optionCatalog)) field.optionCatalog = record.optionCatalog;
  if (isStringArray(record.suggestions)) field.suggestions = record.suggestions;
  if (isStringArray(record.optionPatterns)) field.optionPatterns = record.optionPatterns;
  if (isStringArray(record.reservedKeys)) field.reservedKeys = record.reservedKeys;
  if (record.presentation !== undefined) {
    if (record.presentation !== 'groups') throw new Error(`schema ${id} ${path}: 非法 presentation`);
    field.presentation = 'groups';
  }
  if (record.operations !== undefined) {
    const operations = asRecord(record.operations, `schema ${id} ${path}.operations`);
    field.operations = {};
    for (const action of ['add', 'remove', 'rename'] as const) {
      if (operations[action] !== undefined) {
        if (!isBoolean(operations[action])) throw new Error(`schema ${id} ${path}: 非法 ${action}`);
        field.operations[action] = operations[action];
      }
    }
  }
  if (isString(record.format)) {
    if (record.format !== 'array-of-entries') {
      throw new Error(`schema ${id} ${path}: 非法 format ${record.format}`);
    }
    field.format = 'array-of-entries';
  }
  if (record.nested !== undefined && record.nested !== null) {
    field.nested = parseFields(id, `${path}.nested`, record.nested);
  }
  if (record.item !== undefined && record.item !== null) {
    field.item = parseField(id, `${path}.item`, record.item);
  }
  if (record.valueSchema !== undefined && record.valueSchema !== null) {
    field.valueSchema = parseField(id, `${path}.valueSchema`, record.valueSchema);
  }
  if (record.keySchema !== undefined) field.keySchema = parseField(id, `${path}.keySchema`, record.keySchema);
  if (record.variants !== undefined) {
    if (!Array.isArray(record.variants)) throw new Error(`schema ${id} ${path}: variants 必须是数组`);
    field.variants = record.variants.map((variant, index) =>
      parseField(id, `${path}.variants[${index}]`, { key: field.key, label: field.label, ...asRecord(variant, path) }),
    );
  }
  return field;
}

function parseSources(id: string, raw: unknown): FileSchema['sources'] {
  if (!Array.isArray(raw)) {
    throw new Error(`schema ${id}: sources 必须是数组`);
  }
  return raw.map((source, index) => {
    const record = asRecord(source, `schema ${id} sources[${index}]`);
    if (typeof record.id !== 'string' || typeof record.type !== 'string' || typeof record.path !== 'string') {
      throw new Error(`schema ${id} sources[${index}]: 缺少 id/type/path`);
    }
    if (!SCHEMA_SOURCE_TYPE_SET.has(record.type)) {
      throw new Error(`schema ${id} sources[${index}]: 非法 source 类型 ${record.type}`);
    }
    const extra = record.extraFields === true ? { extraFields: true } : {};
    const keyField = isString(record.keyField) ? { keyField: record.keyField } : {};
    return {
      id: record.id,
      type: record.type as SchemaSourceType,
      path: record.path,
      ...keyField,
      ...extra,
    };
  });
}

export function parseCsvColumnSchemas(table: string, raw: unknown): CsvColumnSchema[] {
  const asset = asRecord(raw, `csv column schema ${table}`);
  if (asset.$schema !== CSV_COLUMNS_VERSION) {
    throw new Error(`csv column schema ${table}: $schema 必须是 ${CSV_COLUMNS_VERSION}`);
  }
  if (asset.table !== table) {
    throw new Error(`csv column schema ${table}: table 必须是 ${table}`);
  }
  if (!Array.isArray(asset.columns)) {
    throw new Error(`csv column schema ${table}: columns 必须是数组`);
  }
  return asset.columns.map((column, index) => {
    const record = asRecord(column, `csv column schema ${table}[${index}]`);
    if (typeof record.key !== 'string') {
      throw new Error(`csv column schema ${table}[${index}]: 缺少 key`);
    }
    if (typeof record.control !== 'string' || !CSV_COLUMN_CONTROL_SET.has(record.control)) {
      throw new Error(`csv column schema ${table}[${index}]: 非法控件类型 ${String(record.control)}`);
    }
    const schema: CsvColumnSchema = { key: record.key, control: record.control as CsvColumnSchema['control'] };
    if (asset.validation !== undefined) {
      const rules = asRecord(asset.validation, 'CSV validation');
      if (schema.control === 'number')
        schema.valueType = isStringArray(rules.integer) && rules.integer.includes(schema.key) ? 'integer' : 'float';
      for (const key of ['required', 'requiredColumn', 'script'] as const) {
        const keys = rules[key];
        if (keys !== undefined && !isStringArray(keys)) throw new Error('CSV 校验列声明必须为字符串列表');
        if (isStringArray(keys) && keys.includes(schema.key)) schema[key] = true;
      }
      if (rules.integer !== undefined && !isStringArray(rules.integer)) throw new Error('CSV 整数列声明必须为字符串列表');
      for (const key of ['warningMin', 'warningMax'] as const)
        if (rules[key] !== undefined) {
          const bounds = asRecord(rules[key], key),
            value = bounds[schema.key];
          if (value !== undefined) {
            if (!isNumber(value)) throw new Error('CSV 数值提醒边界必须为数字');
            schema[key] = value;
          }
        }
    }
    if (record.imageDirectories !== undefined) schema.imageDirectories = parseImageDirectories(record.imageDirectories);
    if (isString(record.label)) schema.label = record.label;
    if (isString(record.description)) schema.description = record.description;
    if (isBoolean(record.summary)) schema.summary = record.summary;
    if (isString(record.source)) schema.source = record.source;
    if (schema.source?.startsWith('config:') && !isConfigFieldSource(schema.source)) {
      throw new Error(`csv column schema ${table}: 非法配置来源 ${schema.source}`);
    }
    if (isStringArray(record.options)) schema.options = record.options;
    if (isString(record.optionCatalog)) schema.optionCatalog = record.optionCatalog;
    if (isStringArray(record.suggestions)) schema.suggestions = record.suggestions;
    if (isStringArray(record.optionPatterns)) schema.optionPatterns = record.optionPatterns;
    if (isString(record.default)) schema.default = record.default;
    if (isBoolean(record.readonly)) schema.readonly = record.readonly;
    if (isNumber(record.min)) schema.min = record.min;
    if (isNumber(record.max)) schema.max = record.max;
    if (isNumber(record.step)) schema.step = record.step;
    if (isNumber(record.priority)) schema.priority = record.priority;
    return schema;
  });
}

export function parseValueCatalog(id: string, raw: unknown): ValueCatalog {
  const asset = asRecord(raw, `value catalog ${id}`);
  if (asset.$schema !== 'pyxis-ad-astra/value-catalog/v1' || asset.id !== id) throw new Error(`value catalog ${id}: 目录版本或 ID 无效`);
  const values = Object.fromEntries(Object.entries(asRecord(asset.values, id)).map(([value, entry]) => [value, parseValueLabel(entry)]));
  const patterns = asset.patterns ?? [];
  if (!Array.isArray(patterns)) throw new Error(`value catalog ${id}: 数字模板必须为数组`);
  return {
    id,
    values,
    patterns: patterns.map((raw) => {
      const entry = asRecord(raw, id);
      if (!isString(entry.prefix) || !entry.prefix || !isNumber(entry.max) || !Number.isInteger(entry.max) || entry.max < 0)
        throw new Error(`value catalog ${id}: 数字模板前缀或上限无效`);
      return { ...parseValueLabel(entry), prefix: entry.prefix, max: entry.max };
    }),
  };
}

function parseValueLabel(raw: unknown): ValueCatalogEntry {
  const entry = asRecord(raw, 'value label');
  if (!isString(entry.label) || !entry.label.trim() || !isString(entry.description) || !entry.description.trim())
    throw new Error('取值目录必须提供非空名称和说明');
  return { label: entry.label, description: entry.description };
}

function parseImageDirectories(value: unknown): string[] {
  if (
    !isStringArray(value) ||
    value.some(
      (directory) =>
        directory !== '.' &&
        (!directory || directory.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\p{Cc}]/u.test(part))),
    )
  )
    throw new Error('imageDirectories 必须是安全的相对目录数组');
  return value;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context}: 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function parseVisibility(raw: unknown): FieldSchema['visibleWhen'] {
  const branches = (Array.isArray(raw) ? raw : [raw]).map((branch) =>
    Object.fromEntries(
      Object.entries(asRecord(branch, 'visibleWhen')).map(([key, value]) => {
        if (!isStringArray(value) && !isNumber(asRecord(value, 'visibleWhen').gt)) throw new Error(`visibleWhen ${key}: 非法展示条件`);
        return [key, value];
      }),
    ),
  );
  return (Array.isArray(raw) ? branches : branches[0]) as FieldSchema['visibleWhen'];
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => isString(item));
}
