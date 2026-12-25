import type {
  CsvDraftEdit,
  CsvTableHistoryEntry,
  CsvSingleEdit,
  CsvRowKeyMapping,
  CsvRowPatch,
  CsvTableIndex,
  CsvTableRowsRead,
  CsvTableState,
  CsvDraftRow,
  CsvRowOrderEntry,
  DeepReadonly,
} from '@/shared/types';
import { cell, deepClone, rowDisplayId } from '@/shared/lib/starsector';
import { createCsvDeletedRow, createCsvDirtyCells, csvDirtyCells, hasCsvDirtyCells } from '@/domain/csv-editor/csv-dirty';
import { createTableRowKey } from '@/domain/csv-editor/table-row-key';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';
import { csvValidationDefinitions } from '@/domain/csv-editor/csv-validation';
import { csvColumnSchemaFor } from './csv-column-schema';
import { retainLaterDraft } from '@/domain/edit-session';

export interface CsvDraftResult {
  changed: boolean;
  externalUpdateMarked?: boolean;
  historyLabel?: string;
  historyEdit?: CsvDraftEdit;
}
export function csvHistoryTitle(entry: CsvTableHistoryEntry | undefined, direction: 'undo' | 'redo') {
  const undo = direction === 'undo';
  const action = undo ? '撤销' : '重做';
  if (!entry) return action + '当前表格的编辑';
  const edit = entry.edit;
  if (edit.type !== 'cell-value-set') return action + entry.label;
  const format = (value: string) => (value ? (value.length > 64 ? value.slice(0, 64) + '…' : value) : '空白');
  const field = csvColumnSchemaFor(edit.tab, edit.col)?.label ?? edit.col;
  const from = undo ? edit.newValue : edit.previousValue,
    to = undo ? edit.previousValue : edit.newValue;
  return action + '修改 ' + field + ' (' + format(from) + ' → ' + format(to) + ')';
}

export interface CsvRowTarget {
  rowKey: string;
  rowIndex: number;
}
export function csvRowTargetOf(result: CsvDraftResult): CsvRowTarget | null {
  const edit = result.historyEdit;
  return edit && (edit.type === 'row-created' || edit.type === 'row-deleted') ? { rowKey: edit.rowKey, rowIndex: edit.rowIndex } : null;
}
function acceptsRows(state: CsvTableState, record: DeepReadonly<CsvTableRowsRead>, pending: boolean) {
  const known = new Map(state.baseVersions.map((version) => [version.path, version.fingerprint]));
  const sameVersions = record.baseVersions.every((version) => !known.has(version.path) || known.get(version.path) === version.fingerprint);
  const sameRows = record.rows.every((row) => {
    const original = state.baselineRows[row.rowKey];
    return !original || (original.isComment === row.isComment && stableDeepEqual(original.data, row.data));
  });
  if ((!sameVersions || !sameRows) && (pending || hasCsvTableDraftChanges(state))) {
    state.externalUpdatePending = true;
    return false;
  }
  return true;
}
export function applyCsvTableIndexDraft(
  state: CsvTableState,
  record: DeepReadonly<CsvTableIndex>,
  filtered = false,
  pending = false,
): CsvDraftResult {
  if (!acceptsRows(state, record, pending)) return { changed: false, externalUpdateMarked: true };
  if (record.validationRows === state.validationRows && !record.rows.length) {
    if (filtered) state.queryRowKeys = [...record.rowKeys];
    else delete state.queryRowKeys;
    updateCounts(state);
    return { changed: true };
  }
  const known = new Map(state.baseVersions.map((version) => [version.path, version.fingerprint]));
  const changedVersion = record.baseVersions.some((version) => known.has(version.path) && known.get(version.path) !== version.fingerprint);
  const order = filtered ? (changedVersion ? record.validationRows.map((row) => row.rowKey) : state.baselineRowOrder) : record.rowKeys;
  const changedOrder = !stableDeepEqual(state.baselineRowOrder, order);
  if (changedVersion || changedOrder) {
    if (pending || hasCsvTableDraftChanges(state)) {
      state.externalUpdatePending = true;
      return { changed: false, externalUpdateMarked: true };
    }
    const incoming = new Map(record.rows.map((row) => [row.rowKey, row]));
    for (const [key, before] of Object.entries(state.baselineRows)) {
      const after = incoming.get(key);
      if (!after || before.isComment !== after.isComment || !stableDeepEqual(before.data, after.data)) {
        delete state.rows[key];
        delete state.baselineRows[key];
      }
    }
    if (changedOrder) {
      state.baselineRowOrder = Object.freeze([...order]);
      state.rowOrder = state.baselineRowOrder;
    }
  }
  if (filtered) state.queryRowKeys = [...record.rowKeys];
  else delete state.queryRowKeys;
  if (!stableDeepEqual(state.header, record.header)) state.header = [...record.header];
  state.baseVersions = cloneQuerySnapshot<CsvTableIndex['baseVersions']>(record.baseVersions);
  acceptValidationRows(state, record.validationRows);
  acceptRows(state, record);
  updateCounts(state);
  return { changed: true };
}

function acceptValidationRows(state: CsvTableState, rows: DeepReadonly<CsvDraftRow[]>) {
  const previous = state.validationRows;
  if (previous === rows) return;
  let byKey: Map<string, CsvDraftRow> | undefined;
  const next = rows.map((row, index) => {
    let before = previous?.[index];
    if (previous && before?.rowKey !== row.rowKey) {
      byKey ??= new Map(previous.map((entry) => [entry.rowKey, entry]));
      before = byKey.get(row.rowKey);
    }
    return before && before.isComment === row.isComment && stableDeepEqual(before.data, row.data)
      ? before
      : cloneQuerySnapshot<CsvDraftRow>(row);
  });
  if (!previous || previous.length !== next.length || next.some((row, i) => row !== previous[i])) state.validationRows = next;
}

export function acceptSavedCsvTableIndex(state: CsvTableState, index: DeepReadonly<CsvTableIndex>, filtered = false, reloaded = false) {
  if (reloaded) {
    // The validation projection omits custom columns. Keep complete rows only when this read covers them.
    const refreshed = new Set(index.rows.map((row) => row.rowKey));
    for (const key of Object.keys(state.baselineRows)) {
      if (refreshed.has(key) || state.dirty[key]) continue;
      delete state.rows[key];
      delete state.baselineRows[key];
    }
  }
  for (const entry of index.rows) {
    const before = state.baselineRows[entry.rowKey];
    const current = state.rows[entry.rowKey];
    if (current && before) {
      if (before.isComment === entry.isComment && stableDeepEqual(before.data, entry.data)) continue;
      current.data = retainLaterDraft(current.data, before.data, cloneQuerySnapshot<CsvDraftRow['data']>(entry.data));
      current.isComment = retainLaterDraft(current.isComment, before.isComment, entry.isComment);
    } else if (!state.dirty[entry.rowKey]) state.rows[entry.rowKey] = cloneQuerySnapshot<CsvDraftRow>(entry);
    state.baselineRows[entry.rowKey] = cloneQuerySnapshot<CsvDraftRow>(entry);
  }
  if (filtered) state.queryRowKeys ??= [...index.rowKeys];
  const order = index.validationRows.map((row) => row.rowKey);
  if (!stableDeepEqual(state.baselineRowOrder, order)) {
    const formal = new Set(order);
    for (const key of Object.keys(state.baselineRows)) {
      if (formal.has(key)) continue;
      if (!state.dirty[key]) delete state.rows[key];
      delete state.baselineRows[key];
    }
    const clean = !hasCsvRowOrderChanges(state);
    state.baselineRowOrder = immutableOrder(order, state.rowOrder);
    if (clean) state.rowOrder = state.baselineRowOrder;
  }
  acceptValidationRows(state, index.validationRows);
  if (!stableDeepEqual(state.header, index.header)) state.header = [...index.header];
  state.baseVersions = cloneQuerySnapshot<CsvTableIndex['baseVersions']>(index.baseVersions);
  rebuildDirty(state);
  state.externalUpdatePending = false;
  updateCounts(state);
}
export function applyCsvTableRowsDraft(state: CsvTableState, record: DeepReadonly<CsvTableRowsRead>, pending = false): CsvDraftResult {
  if (!acceptsRows(state, record, pending)) return { changed: false, externalUpdateMarked: true };
  const versions = new Map(state.baseVersions.map((version) => [version.path, version.fingerprint]));
  if (record.baseVersions.some((version) => versions.get(version.path) !== version.fingerprint)) {
    state.externalUpdatePending = true;
    return { changed: false, externalUpdateMarked: true };
  }
  acceptRows(state, record);
  return { changed: true };
}
function acceptRows(state: CsvTableState, record: DeepReadonly<CsvTableRowsRead>) {
  for (const entry of record.rows) {
    const original = state.baselineRows[entry.rowKey];
    if (!original) state.baselineRows[entry.rowKey] = cloneQuerySnapshot<CsvDraftRow>(entry);
    if (!state.rows[entry.rowKey] && state.dirty[entry.rowKey]?.action !== 'delete')
      state.rows[entry.rowKey] = cloneQuerySnapshot<CsvDraftRow>(entry);
  }
}
export function hasCsvTableDraftChanges(state: CsvTableState): boolean {
  return Object.keys(state.dirty).length > 0 || hasCsvRowOrderChanges(state);
}
// Reuse a matching immutable sequence so clean checks do not traverse the whole table on each edit.
function immutableOrder(keys: string[], current: readonly string[]) {
  return stableDeepEqual(keys, current) ? current : Object.freeze(keys);
}
export function hasCsvRowOrderChanges(state: CsvTableState): boolean {
  return !stableDeepEqual(state.rowOrder, state.baselineRowOrder);
}
export function csvVisibleRowKeys(state: CsvTableState) {
  return state.queryRowKeys ?? state.rowOrder;
}
export function moveCsvRowDraft(state: CsvTableState, rowKey: string, nextIndex: number): CsvDraftResult {
  const tab = state.table;
  const order = state.rowOrder,
    previousIndex = order.indexOf(rowKey);
  if (previousIndex < 0 || previousIndex === nextIndex) return { changed: false };
  const historyEdit = { type: 'row-moved' as const, tab, rowKey, previousIndex, nextIndex };
  applyRowEdits(state, [historyEdit], 'redo');
  return {
    changed: true,
    historyLabel: '移动第 ' + (previousIndex + 1) + ' 行到第 ' + (nextIndex + 1) + ' 行',
    historyEdit,
  };
}
export function markCsvTableExternalUpdateDraft(state: CsvTableState): void {
  state.externalUpdatePending = true;
}
export function clearCsvTableExternalUpdateDraft(state: CsvTableState): void {
  state.externalUpdatePending = false;
}
export function setCsvCellValueDraft(state: CsvTableState, rowKey: string, col: string, value: string): CsvDraftResult {
  const row = state.rows[rowKey];
  if (!row) return { changed: false };
  const changes = editRowCells(state, row);
  const historyEdit = changes.set(col, value);
  changes.commit();
  return historyEdit ? { changed: true, historyLabel: col, historyEdit } : { changed: true };
}
export function createCsvRowDraft(state: CsvTableState, selectedRowKey: string | null, now: number): CsvDraftResult {
  const tab = state.table,
    visible = state.queryRowKeys;
  const selectedIndex = selectedRowKey === null ? -1 : state.rowOrder.indexOf(selectedRowKey);
  const rowIndex = selectedIndex < 0 ? state.rowOrder.length : selectedIndex + 1;
  const id = 'new_' + tab + '_' + now;
  const row: CsvDraftRow = {
    rowKey: createTableRowKey(state.table, state.nextRowKey++),
    data: Object.fromEntries(state.header.map((col) => [col, ''])),
    isComment: false,
  };
  if ('id' in row.data) row.data.id = id;
  if ('name' in row.data) row.data.name = id;
  state.rows[row.rowKey] = row;
  state.rowOrder = Object.freeze(state.rowOrder.toSpliced(rowIndex, 0, row.rowKey));
  if (visible) {
    const index = selectedRowKey ? visible.indexOf(selectedRowKey) : -1;
    state.queryRowKeys = visible.toSpliced(index < 0 ? visible.length : index + 1, 0, row.rowKey);
  }
  markRowDirty(state, row);
  updateCounts(state);
  return {
    changed: true,
    historyLabel: '新建第 ' + (rowIndex + 1) + ' 行',
    historyEdit: { type: 'row-created', tab, rowKey: row.rowKey, rowIndex, row: deepClone(row) },
  };
}
export function deleteCsvRowDraft(state: CsvTableState, rowKey: string): CsvDraftResult {
  const tab = state.table;
  const row = state.rows[rowKey],
    rowIndex = state.rowOrder.indexOf(rowKey);
  if (!row || rowIndex < 0) return { changed: false };
  const result = {
    changed: true,
    historyLabel: '删除 ' + (rowDisplayId(row.data) || '第 ' + (rowIndex + 1) + ' 行'),
    historyEdit: { type: 'row-deleted' as const, tab, rowKey, rowIndex, row: deepClone(row) },
  };
  applyRowEdits(state, [result.historyEdit], 'redo');
  return result;
}
function batchHistory(state: CsvTableState, rowKey: string, edits: CsvSingleEdit[]): CsvDraftEdit {
  const rows = new Set<string>();
  const summary = { rows: 0, cells: 0, created: 0, deleted: 0, moved: 0 };
  for (const edit of edits) {
    rows.add(edit.rowKey);
    switch (edit.type) {
      case 'cell-value-set':
        summary.cells++;
        break;
      case 'row-created':
        summary.created++;
        break;
      case 'row-deleted':
        summary.deleted++;
        break;
      case 'row-moved':
        summary.moved++;
        break;
    }
  }
  summary.rows = rows.size;
  return { type: 'batch', tab: state.table, rowKey, edits, summary };
}
export function writeCsvRangeDraft(state: CsvTableState, rowKeys: string[], columns: string[], values: string[][]): CsvDraftResult {
  const edits: CsvSingleEdit[] = [];
  const appended = Math.max(0, values.length - rowKeys.length);
  if (appended) {
    const blank = Object.fromEntries(state.header.map((key) => [key, '']));
    const added = values.slice(rowKeys.length).map(() => ({ data: blank, isComment: false }));
    for (const edit of insertRowEdits(state, added, state.rowOrder.length)) {
      rowKeys.push(edit.rowKey);
      edits.push(edit);
    }
  }
  const rows = state.rows;
  for (let index = 0; index < values.length; index++) {
    const row = rows[rowKeys[index]!];
    if (!row) continue;
    const changes = editRowCells(state, row);
    for (let col = 0; col < columns.length; col++) {
      const edit = changes.set(columns[col]!, values[index]![col]!);
      if (edit) edits.push(edit);
    }
    changes.commit();
  }
  return edits.length
    ? {
        changed: true,
        historyLabel: [
          appended ? '新增 ' + appended + ' 行' : '',
          edits.length > appended ? '修改 ' + (edits.length - appended) + ' 个单元格' : '',
        ]
          .filter(Boolean)
          .join('，'),
        historyEdit: batchHistory(state, rowKeys[0]!, edits),
      }
    : { changed: false };
}
function csvRowBatch(state: CsvTableState, edits: CsvSingleEdit[], label: string): CsvDraftResult {
  return edits.length
    ? {
        changed: true,
        historyLabel: label + ' ' + edits.length + ' 行',
        historyEdit: batchHistory(state, edits[0]!.rowKey, edits),
      }
    : { changed: false };
}
export function moveCsvRowsDraft(state: CsvTableState, keys: readonly string[], boundary: number): CsvDraftResult {
  const selected = new Set(keys);
  let position = 0;
  const edits: Extract<CsvSingleEdit, { type: 'row-moved' }>[] = [];
  state.rowOrder.forEach((rowKey, previousIndex) => {
    if (selected.has(rowKey)) edits.push({ type: 'row-moved', tab: state.table, rowKey, previousIndex, nextIndex: 0 });
    else if (previousIndex < boundary) position++;
  });
  let changed = false;
  for (const edit of edits) {
    edit.nextIndex = position++;
    if (edit.previousIndex !== edit.nextIndex) changed = true;
  }
  if (!changed) return { changed: false };
  applyRowEdits(state, edits, 'redo');
  return csvRowBatch(state, edits, '移动');
}
export function insertCsvRowsDraft(
  state: CsvTableState,
  rows: Pick<CsvDraftRow, 'data' | 'isComment'>[],
  boundary: number,
): { result: CsvDraftResult; keys: string[] } {
  const edits = insertRowEdits(state, rows, boundary);
  return { result: csvRowBatch(state, edits, '插入'), keys: edits.map((edit) => edit.rowKey) };
}
function insertRowEdits(state: CsvTableState, rows: Pick<CsvDraftRow, 'data' | 'isComment'>[], boundary: number) {
  const edits = rows.map((source, offset) => {
    const row = { rowKey: createTableRowKey(state.table, state.nextRowKey++), data: deepClone(source.data), isComment: source.isComment };
    return { type: 'row-created' as const, tab: state.table, rowKey: row.rowKey, rowIndex: boundary + offset, row };
  });
  applyRowEdits(state, edits, 'redo');
  return edits;
}
export function deleteCsvRowsDraft(state: CsvTableState, keys: readonly string[]): CsvDraftResult {
  const selected = new Set(keys);
  const edits: CsvRowEdit[] = [];
  state.rowOrder.forEach((rowKey, rowIndex) => {
    if (selected.has(rowKey)) edits.push({ type: 'row-deleted', tab: state.table, rowKey, rowIndex, row: deepClone(state.rows[rowKey]!) });
  });
  applyRowEdits(state, edits, 'redo');
  return csvRowBatch(state, edits, '删除');
}
type CsvRowEdit = Exclude<CsvSingleEdit, { type: 'cell-value-set' }>;

function applyRowEdits(state: CsvTableState, edits: CsvRowEdit[], direction: 'undo' | 'redo') {
  if (!edits.length) return;
  // Positions refer to the complete order on each side of the action. Publish only the final permutation.
  const removed = new Set<string>(),
    placed = new Map<number, string>(),
    visible = state.queryRowKeys && new Set(state.queryRowKeys);
  let baseline: Set<string> | undefined;
  for (const edit of edits) {
    const { rowKey } = edit;
    if (edit.type === 'row-moved') {
      removed.add(rowKey);
      placed.set(direction === 'undo' ? edit.previousIndex : edit.nextIndex, rowKey);
    } else if ((edit.type === 'row-created') === (direction === 'undo')) {
      removed.add(rowKey);
      delete state.rows[rowKey];
      baseline ??= new Set(state.baselineRowOrder);
      if (baseline.has(rowKey)) state.dirty[rowKey] = createCsvDeletedRow();
      else delete state.dirty[rowKey];
    } else {
      const row = deepClone(edit.row);
      state.rows[rowKey] = row;
      markRowDirty(state, row);
      placed.set(edit.rowIndex, rowKey);
      visible?.add(rowKey);
    }
  }
  const next: string[] = [];
  const place = () => {
    while (placed.has(next.length)) next.push(placed.get(next.length)!);
  };
  for (const key of state.rowOrder) {
    if (removed.has(key)) continue;
    place();
    next.push(key);
  }
  place();
  state.rowOrder = immutableOrder(next, state.baselineRowOrder);
  if (visible) state.queryRowKeys = next.filter((key) => visible.has(key));
  updateCounts(state);
}

export function applyCsvDraftEdit(state: CsvTableState, edit: CsvDraftEdit, direction: 'undo' | 'redo'): boolean {
  const edits = edit.type === 'batch' ? edit.edits : [edit];
  const rows = edits.filter((step) => step.type !== 'cell-value-set');
  // A paste can append rows. Restore their identities before replaying values and remove them after undoing values.
  if (direction === 'redo') applyRowEdits(state, rows, direction);
  const undo = direction === 'undo',
    records = state.rows;
  let changes: ReturnType<typeof editRowCells> | undefined;
  for (let index = 0; index < edits.length; index++) {
    const step = edits[undo ? edits.length - index - 1 : index]!;
    if (step.type !== 'cell-value-set') continue;
    if (changes?.rowKey !== step.rowKey) {
      changes?.commit();
      const row = records[step.rowKey];
      if (!row) return false;
      changes = editRowCells(state, row);
    }
    changes.restore(step.col, undo ? step.previousValue : step.newValue, undo ? step.previousIsComment : step.newIsComment);
  }
  changes?.commit();
  if (direction === 'undo') applyRowEdits(state, rows, direction);
  return true;
}
export function discardCsvTableWindowForReloadDraft(state: CsvTableState): void {
  state.rows = deepClone(state.baselineRows);
  state.rowOrder = state.baselineRowOrder;
  state.dirty = {};
  state.externalUpdatePending = false;
  updateCounts(state);
}
export function markCsvTableSavedDraft(state: CsvTableState): void {
  state.validationRows = state.rowOrder.map((key) => projectValidationRow(state.table, state.rows[key]!));
  state.baselineRows = deepClone(state.rows);
  state.baselineRowOrder = state.rowOrder;
  state.dirty = {};
  state.externalUpdatePending = false;
}
export function replaceCsvTableDraft(state: CsvTableState, rows: CsvDraftRow[]): void {
  state.rows = Object.fromEntries(rows.map((row) => [row.rowKey, deepClone(row)]));
  state.rowOrder = Object.freeze(rows.map((row) => row.rowKey));
  delete state.queryRowKeys;
  markCsvTableSavedDraft(state);
  updateCounts(state);
}
export function applySavedCsvRowKeyMapDraft(state: CsvTableState, keyMap: CsvRowKeyMapping[]): void {
  if (!keyMap.length) return;
  const mapped = new Map(keyMap.map((entry) => [entry.previousKey, entry.nextKey]));
  if (state.validationRows)
    state.validationRows = state.validationRows.map((row) => (mapped.has(row.rowKey) ? { ...row, rowKey: mapped.get(row.rowKey)! } : row));
  for (const rows of [state.rows, state.baselineRows]) {
    for (const { previousKey, nextKey } of keyMap) {
      const row = rows[previousKey];
      if (!row || previousKey === nextKey) continue;
      delete rows[previousKey];
      row.rowKey = nextKey;
      rows[nextKey] = row;
    }
  }
  for (const field of ['rowOrder', 'baselineRowOrder', 'queryRowKeys'] as const) {
    const order = state[field];
    if (order?.some((key) => mapped.has(key))) state[field] = Object.freeze(order.map((key) => mapped.get(key) ?? key));
  }
  for (const { previousKey, nextKey } of keyMap) {
    const dirty = state.dirty[previousKey];
    if (dirty && previousKey !== nextKey) {
      delete state.dirty[previousKey];
      state.dirty[nextKey] = dirty;
    }
  }
}
export function commitCsvTableSaveDraft(
  state: CsvTableState,
  patches: CsvRowPatch[],
  keyMap: CsvRowKeyMapping[],
  submittedOrder: CsvRowOrderEntry[] | null = null,
) {
  const projected = patches.length && state.validationRows ? new Map(state.validationRows.map((row) => [row.rowKey, row])) : null;
  let positions: Map<string, number> | undefined;
  // Only submitted rows change their baseline. Later edits to other rows already carry their own dirty cells.
  for (const patch of patches) {
    const key = patch.rowKey,
      current = state.rows[key];
    if (patch.action === 'delete') {
      delete state.baselineRows[key];
      projected?.delete(key);
      if (current) {
        // Undo during a deletion retains a new draft at its current position.
        positions ??= new Map(state.rowOrder.map((rowKey, index) => [rowKey, index]));
        keyMap.push({ previousKey: key, nextKey: createTableRowKey(state.table, state.nextRowKey++), rowIndex: positions.get(key)! });
      } else delete state.dirty[key];
    } else {
      const row = { rowKey: key, data: deepClone(patch.row), isComment: patch.isComment };
      state.baselineRows[key] = row;
      projected?.set(key, projectValidationRow(state.table, row));
      if (!current) state.dirty[key] = createCsvDeletedRow();
    }
    if (current) markRowDirty(state, current);
  }
  if (projected) state.validationRows = [...projected.values()];
  applySavedCsvRowKeyMapDraft(state, keyMap);
  if (submittedOrder) {
    const mapped = new Map(keyMap.map((entry) => [entry.previousKey, entry.nextKey]));
    const order = submittedOrder.map((key) => mapped.get(key) ?? key);
    state.baselineRowOrder = immutableOrder(order, state.rowOrder);
  }
  state.externalUpdatePending = false;
  updateCounts(state);
}
function projectValidationRow(table: CsvTableState['table'], row: DeepReadonly<CsvDraftRow>): CsvDraftRow {
  return {
    rowKey: row.rowKey,
    isComment: row.isComment,
    data: Object.fromEntries(
      csvValidationDefinitions[table].columns.filter((key) => Object.hasOwn(row.data, key)).map((key) => [key, cell(row.data[key])]),
    ),
  };
}
function updateCounts(state: CsvTableState) {
  state.totalRowCount = state.rowOrder.length;
  state.filteredRowCount = csvVisibleRowKeys(state).length;
}
function editRowCells(state: CsvTableState, row: CsvDraftRow, rebuild = false) {
  const { rowKey, data } = row,
    { table, dirty } = state,
    first = state.header[0],
    original = state.baselineRows[rowKey],
    baseline = original?.data,
    delta = createCsvDirtyCells(),
    cells = csvDirtyCells(delta)!;
  if (!rebuild) Object.assign(cells, csvDirtyCells(dirty[rowKey]));

  function compare(col: string, value: string) {
    if (value !== cell(baseline?.[col]) || (col === first && row.isComment !== original?.isComment)) cells[col] = value;
    else delete cells[col];
  }

  function set(col: string, value: string) {
    const previousValue = cell(data[col]),
      previousIsComment = row.isComment;
    data[col] = value;
    if (col === first && value !== previousValue) {
      row.isComment = original && value === cell(baseline?.[col]) ? original.isComment : value.startsWith('#');
    }
    compare(col, value);
    if (value === previousValue) return;
    return {
      type: 'cell-value-set' as const,
      tab: table,
      rowKey,
      col,
      previousValue,
      newValue: value,
      previousIsComment,
      newIsComment: row.isComment,
    };
  }

  function restore(col: string, value: string, isComment: boolean) {
    data[col] = value;
    if (col === first) row.isComment = isComment;
    compare(col, value);
  }

  function commit() {
    // Publish one complete snapshot per row. Later edits copy its cells before making changes.
    if (original && !hasCsvDirtyCells(delta)) delete dirty[rowKey];
    else dirty[rowKey] = Object.freeze(delta);
  }

  return { rowKey, set, restore, compare, commit };
}
function markRowDirty(state: CsvTableState, row: CsvDraftRow) {
  const changes = editRowCells(state, row, true);
  for (const key of Object.keys(row.data)) changes.compare(key, cell(row.data[key]));
  changes.commit();
}
function rebuildDirty(state: CsvTableState) {
  // Clean rows follow the saved baseline. Only pending edits can still differ after the merge.
  const pending = Object.keys(state.dirty);
  if (!pending.length && !hasCsvRowOrderChanges(state)) return;
  state.dirty = {};
  for (const key of pending) {
    const row = state.rows[key];
    if (row) markRowDirty(state, row);
  }
  if (!hasCsvRowOrderChanges(state)) return;
  const current = new Set(state.rowOrder);
  for (const rowKey of state.baselineRowOrder) if (!current.has(rowKey)) state.dirty[rowKey] = createCsvDeletedRow();
}
