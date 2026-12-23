import type { CsvDraftRow, CsvTableState } from '@/shared/types';
import { cell, csvIdentityColumn, rowDisplayId } from '@/shared/lib/starsector';
import { csvColumnSchemasForTable } from './csv-column-schema';

export interface CsvChange {
  rowKey: string;
  position: number;
  identity: string;
  kind: '新增' | '删除' | '修改' | '行序';
  column?: string;
  label: string;
  before: string;
  after: string;
}

export function csvChanges(state: CsvTableState) {
  const changes: CsvChange[] = [];
  const id = csvIdentityColumn(state.table);
  const label = (row: CsvDraftRow) => cell(row.data[id]) || rowDisplayId(row.data) || (row.isComment ? '注释行' : '空行');
  const columns = new Map(csvColumnSchemasForTable(state.table).map((column) => [column.key, column.label]));
  const original = new Map(state.baselineRowOrder.map((key, index) => [key, index + 1]));
  const current = new Set(state.rowOrder);
  // Compare surviving rows only. Inserting or deleting a record does not reorder its neighbours.
  const survivors = state.baselineRowOrder.filter((key) => current.has(key));
  const records = new Map(state.validationRows?.map((row) => [row.rowKey, row]));
  let rank = 0;
  for (const [index, rowKey] of state.rowOrder.entries()) {
    const position = index + 1;
    const previous = original.get(rowKey);
    if (previous === undefined) {
      const row = state.rows[rowKey]!;
      changes.push({ rowKey, position, identity: label(row), kind: '新增', label: '新增行', before: '', after: rowText(row) });
      continue;
    }
    if (survivors[rank++] !== rowKey && previous !== position) {
      const row = state.rows[rowKey] ?? records.get(rowKey);
      changes.push({
        rowKey,
        position,
        identity: row ? label(row) : '',
        kind: '行序',
        label: '行序',
        before: String(previous),
        after: String(position),
      });
    }
    const edit = state.dirty[rowKey];
    if (edit?.action !== 'upsert') continue;
    const row = state.rows[rowKey]!,
      baseline = state.baselineRows[rowKey]!;
    const display = (record: CsvDraftRow, column: string) => {
      const value = cell(record.data[column]);
      return column === state.header[0] && row.isComment !== baseline.isComment
        ? (record.isComment ? '注释行 · ' : '数据行 · ') + value
        : value;
    };
    for (const column of Object.keys(edit.cells)) {
      changes.push({
        rowKey,
        position,
        identity: label(row),
        kind: '修改',
        column,
        label: columns.get(column) ?? column,
        before: display(baseline, column),
        after: display(row, column),
      });
    }
  }
  for (const [rowKey, position] of original) {
    if (current.has(rowKey)) continue;
    const row = state.baselineRows[rowKey]!;
    changes.push({ rowKey, position, identity: label(row), kind: '删除', label: '删除行', before: rowText(row), after: '' });
  }
  return changes;
}

function rowText(row: CsvDraftRow) {
  const fields = Object.entries(row.data)
    .filter(([, value]) => cell(value) !== '')
    .map(([name, value]) => name + ' = ' + JSON.stringify(cell(value)));
  return [row.isComment ? '注释行' : '数据行', ...fields].join(' · ');
}
