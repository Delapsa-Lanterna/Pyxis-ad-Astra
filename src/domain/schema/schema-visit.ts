import { schemaFieldVariant } from './schema-values';
import type { FieldSchema } from './schema.types';

type Predicate = (field: FieldSchema) => boolean;

export function containsSchemaField(field: FieldSchema, matches: Predicate): boolean {
  const includes = (child: FieldSchema) => containsSchemaField(child, matches);
  return (
    matches(field) ||
    !!field.variants?.some(includes) ||
    !!field.nested?.some(includes) ||
    !!(field.item && includes(field.item)) ||
    !!(field.keySchema && includes(field.keySchema)) ||
    !!(field.valueSchema && includes(field.valueSchema))
  );
}

/** Walk authored values only. A consumer that owns a complete value returns true to stop at that field. */
export function visitSchemaValue(
  root: FieldSchema,
  data: unknown,
  base: string,
  visit: (field: FieldSchema, value: unknown, path: string) => boolean,
) {
  function inspect(field: FieldSchema, value: unknown, path: string) {
    if (value == null) return;
    if (field.variants) field = schemaFieldVariant(field, value);
    if (visit(field, value, path)) return;
    if (Array.isArray(value)) {
      if (field.item) value.forEach((entry, index) => inspect(field.item!, entry, path + '[' + index + ']'));
      else if (field.format === 'array-of-entries')
        value.forEach((entry, index) => {
          if (entry && !Array.isArray(entry)) inspect(field, entry, path + '[' + index + ']');
        });
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, entry] of Object.entries(value)) {
      const child = field.nested?.find((item) => item.key === key);
      const at = path + '[' + JSON.stringify(key) + ']';
      if (child) inspect(child, entry, at);
      else if (!field.reservedKeys?.includes(key)) {
        if (field.keySchema) inspect(field.keySchema, key, at);
        if (field.valueSchema) inspect(field.valueSchema, entry, at);
      }
    }
  }
  inspect(root, data, base);
}
