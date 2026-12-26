import { csvIdentityColumn } from '@/shared/lib/starsector/tables';
import { cell, str } from '@/shared/lib/starsector/value';
import type { RowData, CsvTableKey, CsvRow } from '@/shared/types';

export function rowDisplayId(row: RowData): string {
  return str(row.id) || str(row.hullId) || str(row['variant id']) || str(row.name);
}

export function rowSpecId(row: RowData, tab?: CsvTableKey): string {
  if (tab === 'ships') return str(row.id) || str(row.hullId);
  if (tab === 'weapons' || tab === 'shipSystems' || tab === 'skills') return str(row.id);
  return str(row.id) || str(row.hullId);
}

export function isCsvBusinessRow(row: CsvRow, table: CsvTableKey): boolean {
  const id = cell(row.data[csvIdentityColumn(table)]);
  return !row.isComment && id !== '' && (table !== 'skills' || !id.startsWith('#'));
}

export function renderGameCsvCell(value: string, first: boolean, comment: boolean, quoted = false) {
  if (value.includes('\r')) throw Error('CSV 单元格无法保留回车字符');
  const prefix = first && comment ? '#' : '';
  const content = prefix ? value.replace(/^#/, '') : value;
  const escaped = content.replaceAll('"', '""');
  return (
    prefix +
    (!/^"*$/.test(content) && (quoted || /[",\n]/.test(content) || (first && !comment && content.startsWith('#')))
      ? '"' + escaped + '"'
      : escaped)
  );
}
