import type {
  CsvRowRecord,
  CsvSave,
  CsvTableIndexPayload,
  CsvTableIndex,
  CsvTableRowsPayload,
  CsvTableRowsRead,
  CsvSavedRows,
  CsvRowKeyMapping,
  FileVersion,
} from '@/shared/types';
import { cell, csvIdentityColumn } from '@/shared/lib/starsector';

export function gameCsvIndex(rows: CsvRowRecord[], header: string[], input: CsvTableIndexPayload, version: FileVersion): CsvTableIndex {
  const { table, searchField, validationColumns } = input;
  const id = csvIdentityColumn(table);
  const keys = searchField === 'id-name' ? [id, 'name'] : [searchField === 'id' ? id : searchField];
  const search = input.search?.trim().toLowerCase();
  const matching =
    search && !input.source ? rows.filter((row) => keys.some((key) => cell(row.data[key]).toLowerCase().includes(search))) : rows;
  const rowKeys = input.source ? rows.map((_, index) => table + ':source:' + index) : matching.map((row) => row.rowKey);
  return {
    table,
    header,
    totalRows: rows.length,
    rowKeys,
    rows: input.source ? [] : matching.slice(0, input.initialCount),
    validationRows:
      validationColumns.length || input.source
        ? rows.map((row, i) => ({
            rowKey: input.source ? rowKeys[i]! : row.rowKey,
            isComment: row.isComment,
            data: Object.fromEntries(validationColumns.filter((key) => Object.hasOwn(row.data, key)).map((key) => [key, row.data[key]!])),
          }))
        : [],
    baseVersions: [version],
  };
}

export function gameCsvRows(rows: CsvRowRecord[], input: CsvTableRowsPayload, version: FileVersion): CsvTableRowsRead {
  const byKey = new Map(rows.map((row) => [row.rowKey, row]));
  return {
    table: input.table,
    rows: input.rowKeys.map((key) => {
      const row = byKey.get(key);
      if (!row) throw Error('CSV 行已变化：' + key);
      return row;
    }),
    baseVersions: [version],
  };
}

export function applyGameCsvPatches(original: readonly CsvRowRecord[], input: CsvSave, nextRowKey: () => string) {
  const byKey = new Map(original.map((row) => [row.rowKey, row]));
  const added = new Set<string>();
  const saved = new Set<string>();
  let order: string[] | undefined;
  for (const patch of input.patches) {
    const { rowKey } = patch;
    if (patch.action === 'delete') {
      if (!byKey.delete(rowKey)) throw Error('删除的 CSV 行已经变化');
      if (order) order.splice(order.indexOf(rowKey), 1);
      continue;
    }
    const previous = byKey.get(rowKey);
    if (previous) {
      const data = { ...previous.data };
      for (const key of patch.columns) data[key] = patch.row[key] ?? '';
      byKey.set(rowKey, { rowKey, data, isComment: patch.commentChanged ? patch.isComment : previous.isComment });
    } else {
      const prefix = input.table + ':new:';
      if (!rowKey.startsWith(prefix) || !rowKey.slice(prefix.length) || rowKey.slice(prefix.length).includes(':'))
        throw Error('新增的 CSV 行标识无效');
      const index = patch.insertAt ?? byKey.size;
      if (index < 0 || index > byKey.size) throw Error('CSV 插入位置超出当前表格');
      if (!input.rowOrder && (order || index !== byKey.size)) {
        order ??= [...byKey.keys()];
        order.splice(index, 0, rowKey);
      }
      added.add(rowKey);
      byKey.set(rowKey, { rowKey, data: structuredClone(patch.row), isComment: patch.isComment });
    }
    saved.add(rowKey);
  }
  const keys = input.rowOrder ?? order;
  if (keys && (keys.length !== byKey.size || new Set(keys).size !== keys.length || keys.some((key) => !byKey.has(key))))
    throw Error('CSV 行序与当前保存的记录不一致');
  const rows = keys ? keys.map((key) => byKey.get(key)!) : [...byKey.values()];
  const keyMap: CsvRowKeyMapping[] = [];
  if (added.size) {
    const positions = new Map(rows.map((row, index) => [row.rowKey, index]));
    for (const previousKey of added) {
      const rowIndex = positions.get(previousKey)!;
      const nextKey = nextRowKey();
      rows[rowIndex]!.rowKey = nextKey;
      saved.delete(previousKey);
      saved.add(nextKey);
      keyMap.push({ previousKey, nextKey, rowIndex });
    }
  }
  return { rows, keyMap, saved };
}

export function savedGameCsv(
  input: CsvSave,
  rows: CsvRowRecord[],
  saved: Set<string>,
  previousVersion: FileVersion,
  version: FileVersion,
): CsvSavedRows {
  return {
    table: input.table,
    previousVersion,
    rows: structuredClone(rows.filter((row) => saved.has(row.rowKey))),
    baseVersions: [version],
  };
}
