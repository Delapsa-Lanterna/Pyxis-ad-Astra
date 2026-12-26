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
