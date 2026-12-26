import { csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';
import { normalizeFsPath } from '@/shared/lib/paths';
import { csvFieldSchema } from '@/domain/schema/csv-value-validation';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import type { CodeInspection, CodeEditorSources, FileSpan, CsvTableKey } from '@/shared/types';
import type { CsvColumnControl, FieldSchema } from '@/domain/schema/schema.types';
import { csvCellRange } from './code-configuration';
import { precedingIndex } from './code-field-position';

type Table = Extract<CodeInspection, { kind: 'csv' }>;
export interface CsvPoint {
  role: 'header' | 'cell';
  table?: CsvTableKey;
  range: FileSpan;
  column: number;
  record: number;
  path: string;
  value: string;
  id?: string;
  field?: FieldSchema & { control: CsvColumnControl };
  shadowed: boolean;
}
export function codeCsvFields(parsed: Table, text: string, relative: string, tables: CodeEditorSources['tables']) {
  const at = normalizeFsPath(relative);
  const table = tables.find(([, file]) => normalizeFsPath(file) === at)?.[0];
  const { header, rows } = parsed;
  const fields = new Map(
    (table ? getCsvColumnSchemas(table) : []).map((column) => {
      const field = { ...csvFieldSchema(column), control: column.control };
      if (column.control === 'path-image') field.type = 'path-image';
      return [column.key, field] as const;
    }),
  );
  // The game parses the first line separately. Record boundaries, including quoted newlines, come from the parser.
  const first = text.indexOf('\n');
  const end = first < 0 ? text.length : first;
  const start = Number(text.startsWith('\uFEFF'));
  const line = text.slice(start, end).replace(/\r$/, '');
  let i = start;
  const ends = line.split(',').map((part) => {
    const stop = i + part.length;
    i = stop + 1;
    return stop;
  });
  const titles = { start, ends, values: header, comment: false };
  const idKey = table && csvIdentityColumn(table);
  function identity(index: number) {
    if (!table || !idKey) return;
    const row = rows[index]!;
    const id = row.values[header.lastIndexOf(idKey, row.values.length - 1)] ?? '';
    return isCsvBusinessRow({ isComment: row.comment, data: { [idKey]: id } }, table) ? id.trim() : undefined;
  }
  function indexCell([key, id]: string[]) {
    const index = rows.findIndex((row) => !row.comment && row.values[header.lastIndexOf(key!, row.values.length - 1)]?.trim() === id);
    if (index < 0) return;
    const row = rows[index]!;
    return csvCellRange(row, header.lastIndexOf(key!, row.values.length - 1));
  }
  function locate(offset: number): CsvPoint | undefined {
    const index = precedingIndex(rows.length, offset, (n) => rows[n]!.start);
    const row = index < 0 ? titles : rows[index]!;
    if (row.comment || offset < row.start) return;
    const column = precedingIndex(row.ends.length, offset, (n) => (n ? row.ends[n - 1]! + 1 : row.start));
    const range = csvCellRange(row, column);
    if (!range || range.end < offset) return;
    const path = header[column] ?? '';
    const value = row.values[column] ?? '';
    const shadowed = !!path && header.lastIndexOf(path, row.ends.length - 1) > column;
    const point: CsvPoint = {
      table,
      role: index < 0 ? 'header' : 'cell',
      range,
      column,
      record: index,
      path,
      value,
      field: fields.get(path),
      shadowed,
    };
    if (index >= 0) point.id = identity(index);
    return point;
  }
  return { kind: 'csv' as const, table, header, rows, identity, indexCell, locate };
}
export type CsvFields = ReturnType<typeof codeCsvFields>;
