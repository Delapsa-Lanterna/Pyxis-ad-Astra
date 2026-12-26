import type { CsvRowRecord, CsvTableKey } from '@/shared/types';
import { cell } from '@/shared/lib/starsector';
import { csvColumnSchemaFor } from '@/domain/csv-editor/csv-column-schema';
import { csvListValues } from '@/domain/schema/csv-value-validation';
import type { CsvColumnSchema } from '@/domain/schema/schema.types';
import { createCsvSourceIndex, sourceOptions, type CsvSourceIndex } from '@/domain/field-editor/csv-source-options';
import { flattenSelectOptions, schemaSelectOptions, type SelectOption } from '@/domain/field-editor/field-options';

export interface CsvGridColumn {
  className: string;
  enumOptions: SelectOption[];
  key: string;
  schema: CsvColumnSchema | null;
  widthPx: number;
}

export interface CsvRenderColumn {
  column: CsvGridColumn;
  gridColumn: number;
  offsetPx: number;
  pinned?: boolean;
}

export function csvColumnPins(columns: CsvGridColumn[], through: string | null, width: number) {
  const positions = new Map<string, number>();
  let edge = 16;
  const last = columns.findIndex((column) => column.key === through);
  // Retain room for the resizable scrolling columns when the window or a pinned column changes size.
  for (let index = 0; index <= last && index + 1 < columns.length; index++) {
    const column = columns[index]!;
    if (edge + column.widthPx + 80 > width) break;
    positions.set(column.key, edge);
    edge += column.widthPx;
  }
  return { positions, edge };
}

export function csvRenderColumns(
  columns: CsvGridColumn[],
  left: number,
  width: number,
  active: string | undefined,
  previous: CsvRenderColumn[] = [],
  pinnedEdge = 16,
): CsvRenderColumn[] {
  let offsetPx = 16;
  const positions = columns.map((column, index) => {
    const view = { column, gridColumn: index + 2, offsetPx, pinned: offsetPx < pinnedEdge };
    offsetPx += column.widthPx;
    return view;
  });
  const visible = positions.filter((view) => view.offsetPx + view.column.widthPx > left + pinnedEdge && view.offsetPx < left + width);
  const first = visible[0]?.gridColumn ?? Infinity;
  const last = visible.at(-1)?.gridColumn ?? -Infinity;
  // Retain the active column so horizontal clipping preserves its editor anchor.
  const next = positions.filter(
    (view) => (view.gridColumn >= first - 1 && view.gridColumn <= last + 1) || view.column.key === active || view.pinned,
  );
  // Reuse unchanged projections so pixel scrolling does not rerender every retained row.
  return next.length === previous.length &&
    next.every(
      (view, index) =>
        view.column === previous[index]!.column && view.offsetPx === previous[index]!.offsetPx && view.pinned === previous[index]!.pinned,
    )
    ? previous
    : next;
}

export interface CsvGridModel extends CsvGridColumns {
  rowKeys: readonly string[];
  rowsByKey: Record<string, CsvRowRecord>;
}

export interface CsvGridColumns {
  columns: CsvGridColumn[];
  sourceIndex: CsvSourceIndex;
  totalWidthPx: number;
}

export function createCsvGridColumns(
  table: CsvTableKey,
  visibleColumns: string[],
  loadedRows: CsvRowRecord[],
  loadedSourceOptions: Map<string, SelectOption[]> = new Map(),
): CsvGridColumns {
  const columns = visibleColumns.map((key) => createCsvGridColumn(table, key));
  const sourceIndex = createCsvSourceIndex(
    columns.map((column) => column.schema?.source),
    loadedSourceOptions,
  );
  for (const column of columns) {
    column.widthPx = columnWidthPx(column, loadedRows, sourceIndex);
  }
  const totalWidthPx = columns.reduce((sum, column) => sum + column.widthPx, 0);
  return { columns, sourceIndex, totalWidthPx };
}

function createCsvGridColumn(table: CsvTableKey, key: string): CsvGridColumn {
  const schema = csvColumnSchemaFor(table, key);
  return {
    className: `schema-col-${schema?.control ?? 'text'}`,
    enumOptions: schemaSelectOptions(schema ?? {}, []),
    key,
    schema,
    widthPx: 0,
  };
}

function columnWidthPx(column: CsvGridColumn, rows: CsvRowRecord[], sourceIndex: CsvSourceIndex): number {
  const headerText = column.schema?.label ?? column.key;
  const headerWidth = textWidthPx(headerText, 'header');
  const control = column.schema?.control ?? 'text';
  const contentWidth = maxColumnContentWidthPx(column.key, rows);

  if (control === 'number') return clamp(Math.max(headerWidth, contentWidth) + 24, 48, 140);
  if (control === 'boolean') return clamp(Math.max(headerWidth, contentWidth, textWidthPx('false', 'cell')) + 30, 72, 120);
  if (control === 'enum') return clamp(Math.max(headerWidth, contentWidth, enumOptionsWidthPx(column.enumOptions)) + 44, 88, 240);
  if (control === 'reference')
    return clamp(
      Math.max(headerWidth, contentWidth, referenceOptionsWidthPx(sourceOptions(sourceIndex, column.schema?.source))) + 46,
      120,
      260,
    );
  if (control === 'tags' || control === 'multi') return clamp(Math.max(headerWidth + 42, tagColumnWidthPx(column.key, rows)) + 8, 160, 560);
  if (control === 'path-image') return clamp(Math.max(headerWidth, contentWidth * 0.6) + 24, 120, 220);
  if (control === 'color') return clamp(Math.max(headerWidth, contentWidth) + 24, 120, 220);
  return clamp(Math.max(headerWidth, contentWidth) + 24, 64, textColumnMaxPx(column.key));
}

function maxColumnContentWidthPx(key: string, rows: CsvRowRecord[]): number {
  let maxWidth = 0;
  for (const row of rows) {
    maxWidth = Math.max(maxWidth, textWidthPx(cell(row.data[key]), 'cell'));
  }
  return maxWidth;
}

function textColumnMaxPx(key: string): number {
  const normalized = key.toLowerCase();
  if (normalized.includes('id')) return 320;
  if (normalized.includes('path') || normalized.includes('sprite') || normalized.includes('icon')) return 260;
  if (normalized.includes('name')) return 260;
  return 220;
}

function tagColumnWidthPx(key: string, rows: CsvRowRecord[]): number {
  const rowWidths = rows
    .map((row) => tagRowWidthPx(cell(row.data[key])))
    .filter((width) => width > 0)
    .sort((a, b) => a - b);
  if (rowWidths.length === 0) return 160;
  const index = Math.min(rowWidths.length - 1, Math.floor(rowWidths.length * 0.9));
  return (rowWidths[index] ?? 160) + 20;
}

function tagRowWidthPx(value: string): number {
  const tags = csvListValues(value).slice(0, 6);
  if (tags.length === 0) return 0;
  const chipWidths = tags.map((tag) => clamp(textWidthPx(tag, 'cell') + 14, 32, 128));
  return chipWidths.reduce((sum, width) => sum + width, 0) + Math.max(0, chipWidths.length - 1) * 4;
}

function enumOptionsWidthPx(options: SelectOption[]): number {
  return longestLabelWidthPx(flattenOptionLabels(options));
}

function referenceOptionsWidthPx(options: SelectOption[]): number {
  return longestLabelWidthPx(flattenOptionLabels(options));
}

function flattenOptionLabels(options: SelectOption[]): string[] {
  return flattenSelectOptions(options).map((option) => option.label);
}

function longestLabelWidthPx(labels: string[]): number {
  let maxWidth = 0;
  for (const label of labels) maxWidth = Math.max(maxWidth, textWidthPx(label, 'cell'));
  return maxWidth;
}

function textWidthPx(value: string, kind: 'cell' | 'header'): number {
  const base = kind === 'header' ? 8.2 : 7.2;
  let width = 0;
  for (const char of value) {
    if (/[\u4e00-\u9fff]/u.test(char)) width += 12;
    else if (char === '_' || char === '-' || char === '/') width += 6.5;
    else if (char === ' ') width += 4;
    else width += base;
  }
  return Math.ceil(width);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.ceil(value)));
}
