import type { FieldSchema, FileSchema } from '@/domain/schema/schema.types';
import {
  convertSchemaScalarInput,
  getNestedValue,
  schemaFieldRequired,
  schemaFieldVisible,
  schemaFieldVariant,
  schemaKeyValueEntries,
} from '@/domain/schema/schema-values';
import type { FieldProblem, RowData } from '@/shared/types';
import { invalidNumberMessage } from '@/shared/lib/input-number';
import { isEntityId, entityIdInvalidMessage } from '@/domain/schema/schema-identity';

export function schemaFieldIssues(
  field: FieldSchema,
  value: unknown,
  path = field.key,
  partial = false,
  root: RowData = value as RowData,
): FieldProblem[] {
  if (value === undefined && !schemaFieldVisible(field.visibleWhen, root)) return [];
  const fail = (message: string, rule = 'field_invalid', at = path): FieldProblem[] => [
    {
      severity: 'error',
      code:
        rule === 'coordinate_invalid'
          ? 'spec.coordinate_invalid'
          : (field.issueCode ?? (field.coordinate && value !== undefined ? 'spec.coordinate_invalid' : `spec.${rule}`)),
      path: at,
      message: `${field.label || field.key} (${at}): ${rule === 'coordinate_invalid' ? message : (field.issueMessage ?? message)}`,
    },
  ];
  if (value === undefined) return field.required && !partial ? fail('必填字段未设置') : [];
  if (field.variants) {
    const variant = schemaFieldVariant(field, value);
    if (variant.type === 'json' && !field.variants.some((candidate) => candidate.type === 'json')) return fail('内容类型不符合字段定义');
    return schemaFieldIssues(variant, value, path, partial, root);
  }
  if (field.required && !field.allowEmptyString && !partial && typeof value === 'string' && !value.trim()) return fail('必填字段不能为空');
  if (field.type === 'json') return [];
  if (value === null) return fail('内容类型不符合字段定义');
  if (!field.required && value === '' && ['string', 'text', 'enum', 'path', 'path-image'].includes(field.type)) return [];
  const minimum = partial ? field.minEntries : (field.minEntriesWhenComplete ?? field.minEntries);
  const countIssues = (count: number, rule?: string) => {
    if (minimum !== undefined && count < minimum) return fail(`至少需要 ${minimum} 项，当前有 ${count} 项`, rule);
    if (field.maxEntries !== undefined && count > field.maxEntries)
      return fail(`最多允许 ${field.maxEntries} 项，当前有 ${count} 项`, rule);
    return [];
  };
  if (field.type === 'object') {
    if (typeof value !== 'object' || (Array.isArray(value) && field.format !== 'array-of-entries')) return fail('应为对象');
    if (Array.isArray(value)) {
      const item = { ...field, minEntries: undefined, minEntriesWhenComplete: undefined, maxEntries: undefined };
      const issues = value.flatMap((entry: unknown, index) => {
        const at = `${path}[${index}]`;
        return entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length === 1
          ? schemaFieldIssues(item, entry, at, partial, root)
          : fail('每一项只能填写一对名称和值', 'field_invalid', at);
      });
      return [...countIssues(value.length, 'entry_count'), ...issues];
    }
    const entries = schemaKeyValueEntries(value, field.format),
      content = Object.fromEntries(entries.map(({ key, val }) => [key, val]));
    const complete = !partial;
    const shape = [
      ...countIssues(entries.length, 'entry_count'),
      ...(complete && field.exclusiveKeys && field.exclusiveKeys.filter((key) => Object.hasOwn(content, key)).length !== 1
        ? fail(`请在 ${field.exclusiveKeys.join('、')} 中选择一项填写`, 'exclusive_keys')
        : []),
    ];
    const errors = (field.nested ?? []).flatMap((child) =>
      schemaFieldIssues(
        {
          ...child,
          required: schemaFieldRequired(child, (key) => content[key] ?? field.nested?.find((item) => item.key === key)?.default),
        },
        content[child.key],
        `${path}[${JSON.stringify(child.key)}]`,
        partial,
        root,
      ),
    );
    return [
      ...shape,
      ...errors,
      ...(field.allowExtraFields && field.valueSchema
        ? entries
            .filter(({ key }) => !field.nested?.some((child) => child.key === key))
            .flatMap(({ key, val }) => {
              const childPath = `${path}[${JSON.stringify(key)}]`;
              return [
                ...(field.reservedKeys?.includes(key) ? fail('名称为保留名称', 'reserved_key') : []),
                ...(field.keySchema ? schemaFieldIssues(field.keySchema, key, childPath, false, root) : []),
                ...schemaFieldIssues(field.valueSchema!, val, childPath, !complete, root),
              ];
            })
        : []),
    ];
  }
  if (['array', 'string-array', 'tag-select', 'color-rgb', 'color-rgba'].includes(field.type)) {
    if (!Array.isArray(value)) return fail('应为列表');
    if (field.coordinate === 'points' && value.length % 2)
      return fail(value.length === 1 ? '请补齐这个点的纵坐标' : '请补齐最后一个点的纵坐标，或删除多出的数值', 'coordinate_invalid');
    const count = countIssues(value.length);
    if (count.length) return count;
    if (
      field.type.startsWith('color-') &&
      (value.length !== (field.type === 'color-rgb' ? 3 : 4) ||
        value.some((v) => typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255))
    )
      return fail('颜色通道应为 0 至 255 的整数');
    if (['string-array', 'tag-select'].includes(field.type) && value.some((v) => typeof v !== 'string')) return fail('列表项应为字符串');
    if (
      ['string-array', 'tag-select'].includes(field.type) &&
      field.options?.length &&
      value.some((v) => !field.options!.includes(String(v)))
    )
      return fail('值不在允许范围内');
    return field.item ? value.flatMap((item, index) => schemaFieldIssues(field.item!, item, `${path}[${index}]`, partial, root)) : [];
  }
  if (field.type === 'float' || field.type === 'integer') {
    if (typeof value !== 'number' && typeof value !== 'string') return fail('应为数字');
    const result = convertSchemaScalarInput(String(value), field);
    return result.kind === 'set' ? [] : fail(result.kind === 'error' ? result.message : invalidNumberMessage(field.type === 'integer'));
  }
  if (field.type === 'boolean')
    return typeof value === 'boolean' || ['true', 'false'].includes(String(value).toLowerCase()) ? [] : fail('应为布尔值');
  if (typeof value !== 'string') return fail('应为字符串');
  if (field.identity && !isEntityId(value)) return fail(entityIdInvalidMessage(field.label));
  return field.type === 'enum' && field.options?.length && !field.options.includes(value) ? fail('值不在允许范围内') : [];
}
export function schemaDocumentIssues(schema: FileSchema, content: RowData, partial = false): FieldProblem[] {
  const fields = schema.root
    ? [schema.root]
    : (schema.sections ?? []).flatMap((section) =>
        section.fields.map((field) => ({
          ...field,
          required: schemaFieldVisible(section.visibleWhen, content) && field.required,
          requiredWhen: schemaFieldVisible(section.visibleWhen, content) ? field.requiredWhen : undefined,
        })),
      );
  return schemaFieldsIssues(fields, content, '', partial);
}

export function schemaFieldsIssues(fields: readonly FieldSchema[], content: RowData, prefix = '', partial = false): FieldProblem[] {
  const issues = fields.flatMap((field) => {
    const required = schemaFieldRequired(field, (key) => getNestedValue(content, key) ?? fields.find((item) => item.key === key)?.default);
    const resolved = { ...field, required };
    const axis = field.coordinate && field.type === 'float' && field.key.match(/^(.+)\[([01])\]$/);
    if (axis) {
      const key = axis[1]!,
        coordinates = getNestedValue(content, key);
      if (coordinates !== undefined) {
        const multiple = field.coordinate === 'points';
        const offset = Number(axis[2]);
        if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length % 2 || (!multiple && coordinates.length !== 2)) {
          if (offset !== 0) return [];
          const path = prefix + key;
          return [
            {
              severity: 'error' as const,
              code: 'spec.coordinate_invalid',
              path,
              message: `${path} 应${multiple ? '按横、纵坐标成对填写' : '填写一组横、纵坐标'}`,
            },
          ];
        }
        const problems: FieldProblem[] = [];
        for (let i = offset; i < coordinates.length; i += 2)
          for (const issue of schemaFieldIssues(resolved, coordinates[i], `${prefix}${key}[${i}]`, partial, content)) problems.push(issue);
        return problems;
      }
    }
    return schemaFieldIssues(resolved, getNestedValue(content, field.key), prefix + field.key, partial, content);
  });
  // Several visible sections can describe the same physical field.
  if (issues.length < 2) return issues;
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify([issue.path, issue.code, issue.message]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
