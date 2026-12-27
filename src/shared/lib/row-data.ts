import { AppError } from '@/shared/lib/errors';
import type { RowData, JsonValue } from '@/shared/types';

export function isIndexKey(key: string) {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key;
}

// Object.entries moves array-index keys to the front, even for ordinary JSON objects.
export function orderedEntries(value: Readonly<RowData>, prior?: readonly string[]): Array<[string, JsonValue]> {
  const keys = Object.keys(value);
  if (!prior?.length || !keys.some(isIndexKey)) return Object.entries(value);
  return [...new Set([...prior, ...keys])].filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]!]);
}

export function isRowData(value: unknown): value is RowData {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function requireRowData(value: unknown, message: string): RowData {
  if (isRowData(value)) return value;
  throw new AppError(message, { action: 'read-row-data' });
}
