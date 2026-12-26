import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { getNestedValue } from '@/domain/schema/schema-values';
import type { FieldSchema } from '@/domain/schema/schema.types';
import type { RowData, JsonValue } from '@/shared/types';
export type SpecSection = { name: string; title: string; fields: FieldSchema[] };

export interface SpecFieldLocation {
  section: string;
  path: string;
  label: string;
  description?: string;
}

export function fieldLocations(section: string, fields: readonly FieldSchema[], prefix = '', owner = ''): SpecFieldLocation[] {
  return fields.map((field) => ({
    section,
    path: prefix + field.key,
    label: owner + (field.label ?? field.key),
    description: field.description,
  }));
}
export function engineFieldLocations(section: string, engines: RowData[], base: FieldSchema[], custom: FieldSchema[]) {
  return engines.flatMap((engine, index) =>
    fieldLocations(
      section,
      engine.style === 'CUSTOM' ? [...base, ...custom] : base,
      'engineSlots[' + index + '].',
      '引擎 ' + index + ' · ',
    ),
  );
}

export function specFieldLocations(sections: SpecSection[], custom: SpecFieldLocation[]) {
  const bySection = new Map<string, SpecFieldLocation[]>();
  for (const field of custom) {
    const group = bySection.get(field.section) ?? [];
    group.push(field);
    bySection.set(field.section, group);
  }
  return sections.flatMap(({ name, title, fields }) => {
    const items = [...fieldLocations(name, fields), ...(bySection.get(name) ?? [])];
    return items.map((field) => ({ ...field, title }));
  });
}

export function fieldLocationState(path: string, local: RowData, baseline: RowData, pending: Set<string>, issues: Set<string>) {
  const value = getNestedValue(local, path);
  return {
    defined: value !== undefined,
    modified: pending.has(path) || !stableDeepEqual(value, getNestedValue(baseline, path)),
    problem: issues.has(path),
  };
}

export function specFieldPath(path: string) {
  return path.replace(/\["([^"]+)"\]/g, '.$1');
}

export function fieldPathParents(paths: readonly string[]) {
  const result = new Set<string>();
  for (const path of paths) {
    const field = specFieldPath(path);
    result.add(field);
    for (const match of field.matchAll(/[.[]/g)) result.add(field.slice(0, match.index));
  }
  return result;
}

export function specFieldParent(content: RowData, path: string, create = false): { parent: RowData; key: string } {
  const keys = path.replaceAll('[', '.').replaceAll(']', '').split('.');
  const key = keys.pop()!;
  const parent = keys.reduce((value, part, index) => {
    const next = value[part] ?? (create && /^\d+$/.test(keys[index + 1] ?? key) ? [0, 0] : {});
    if (create) value[part] = next;
    return next as RowData;
  }, content);
  return { parent, key };
}

export function updateSpecField(content: RowData, path: string, value: JsonValue | undefined) {
  const { parent, key } = specFieldParent(content, path, value !== undefined);
  if (value === undefined) delete parent[key];
  else parent[key] = value;
}
