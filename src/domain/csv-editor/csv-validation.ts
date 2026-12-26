import type {
  CsvDraftRow,
  CsvTableKey,
  CsvTableState,
  CsvValidationContext,
  CsvValidationRequest,
  DeepReadonly,
  FieldProblem,
} from '@/shared/types';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { cell, csvIdentityColumn, isCsvBusinessRow } from '@/shared/lib/starsector';
import { csvDirtyCells } from './csv-dirty';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { checkCsvRows, csvRowProblems } from './csv-row-validation';
import { csvValidationRequest } from './csv-rule-context';

interface CsvValidationDefinition {
  columns: string[];
  validate: (rows: readonly CsvDraftRow[]) => FieldProblem[];
}
function uniqueIdentities(rows: readonly CsvDraftRow[], columns = ['id'], table: CsvTableKey = 'ships'): FieldProblem[] {
  const groups = new Map<string, number | number[]>();
  rows.forEach((row, index) => {
    if (!isCsvBusinessRow(row, table)) return;
    const key = columns.length === 1 ? cell(row.data[columns[0]!]) : JSON.stringify(columns.map((key) => cell(row.data[key])));
    const first = groups.get(key);
    if (first === undefined) groups.set(key, index + 1);
    else if (typeof first === 'number') groups.set(key, [first, index + 1]);
    else first.push(index + 1);
  });
  const issues: FieldProblem[] = [];
  for (const [key, positions] of groups) {
    if (typeof positions === 'number') continue;
    const identity = columns.length === 1 ? JSON.stringify([key]) : key;
    issues.push({
      severity: 'error',
      code: 'csv.identity_duplicate',
      path: `${rows[positions[0]! - 1]!.rowKey}/${columns[0]}`,
      message: `${columns.join(' + ')} ${identity} 重复，共 ${positions.length} 行，行号：${positions.join('、')}。`,
    });
  }
  return issues;
}
const uniqueId: CsvValidationDefinition = { columns: ['id'], validate: uniqueIdentities };
export const csvValidationDefinitions: Record<CsvTableKey, CsvValidationDefinition> = {
  ships: uniqueId,
  weapons: uniqueId,
  hullmods: uniqueId,
  shipSystems: uniqueId,
  industries: uniqueId,
  skills: { columns: ['id'], validate: (rows) => uniqueIdentities(rows, ['id'], 'skills') },
  abilities: uniqueId,
  commodities: uniqueId,
  specialItems: uniqueId,
  submarkets: uniqueId,
  marketConditions: uniqueId,
  descriptions: { columns: ['id', 'type'], validate: (rows) => uniqueIdentities(rows, ['id', 'type']) },
  corvusSpawnpoints: { columns: ['faction'], validate: (rows) => uniqueIdentities(rows, ['faction'], 'corvusSpawnpoints') },
  simOpponents: { columns: [], validate: () => [] },
  wings: {
    columns: ['id'],
    validate: (rows) => [
      ...uniqueIdentities(rows),
      ...rows.flatMap((row, index): FieldProblem[] => {
        const id = cell(row.data.id);
        return !row.isComment && id !== '' && !id.endsWith('_wing')
          ? [
              {
                severity: 'warning',
                code: 'csv.wing_suffix',
                path: row.rowKey,
                message: `第 ${index + 1} 行的 ID ${JSON.stringify(id)} 应以 _wing 结尾。`,
              },
            ]
          : [];
      }),
    ],
  },
};
for (const table of Object.keys(csvValidationDefinitions) as CsvTableKey[])
  csvValidationDefinitions[table] = { ...csvValidationDefinitions[table], columns: getCsvColumnSchemas(table).map((column) => column.key) };
export function csvValidationRows(state: CsvTableState): CsvDraftRow[] {
  const { rowOrder, validationRows, dirty, table } = state;
  const baseline = validationRows ?? [];
  const editsByKey = new Map(Object.entries(dirty));
  const aligned = baseline.length === rowOrder.length && baseline.every((row, index) => row.rowKey === rowOrder[index]);
  if (aligned && !editsByKey.size) return baseline.slice();
  const byKey = aligned ? null : new Map(baseline.map((row) => [row.rowKey, row]));
  return rowOrder.map((key, index) => {
    const original = byKey ? byKey.get(key) : baseline[index];
    const edits = csvDirtyCells(editsByKey.get(key));
    if (!edits) return original!;
    // Track column membership on the live edit map. Untouched cells always follow the formal row.
    const current = state.rows[key]!;
    const data = { ...original?.data };
    for (const column of csvValidationDefinitions[table].columns)
      if (original ? column in edits : column in current.data) data[column] = cell(current.data[column]);
    return {
      rowKey: key,
      isComment: original && !(state.header[0]! in edits) ? original.isComment : current.isComment,
      data,
    };
  });
}
interface CsvValidationSnapshot {
  table: CsvTableKey;
  rows: CsvDraftRow[];
  request: CsvValidationRequest;
  key: string;
}
export function csvValidationSnapshot(state: CsvTableState, previous?: CsvValidationSnapshot | null): CsvValidationSnapshot | null {
  if (state.validationRows === null) return null;
  const rows = csvValidationRows(state);
  const table = state.table;
  if (previous?.table === table && previous.rows.length === rows.length) {
    const before: CsvDraftRow[] = [],
      after: CsvDraftRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!,
        original = previous.rows[i]!;
      if (row === original) continue;
      if (stableDeepEqual(original, row)) rows[i] = original;
      else {
        before.push(original);
        after.push(row);
      }
    }
    if (!after.length) return previous;
    // Requests are unions of row requirements. Compare just the changed part when it is cheaper.
    if (after.length * 2 < rows.length && stableDeepEqual(csvValidationRequest(table, before), csvValidationRequest(table, after)))
      return { ...previous, rows };
  }
  const request = csvValidationRequest(table, rows);
  return { table, rows, request, key: JSON.stringify(request) };
}
export function csvTableIssues(
  state: CsvTableState,
  snapshot = csvValidationSnapshot(state),
  context = state.validationContext,
): FieldProblem[] {
  return csvDocumentChecks(state, snapshot, null, context)?.issues ?? [];
}
interface CsvDocumentChecks {
  checked: ReturnType<typeof checkCsvRows>;
  identities: FieldProblem[];
  issues: FieldProblem[];
}
export function csvDocumentChecks(
  state: CsvTableState,
  snapshot: CsvValidationSnapshot | null,
  previous?: CsvDocumentChecks | null,
  context = state.validationContext,
): CsvDocumentChecks | null {
  if (!snapshot) return null;
  const { rows, key, table } = snapshot;
  const deferred =
    state.table === 'skills'
      ? new Set(
          rows
            .filter(
              (row) => state.dirty[row.rowKey]?.action === 'upsert' && cell(row.data.id) !== cell(state.baselineRows[row.rowKey]?.data.id),
            )
            .map((row) => cell(row.data.id)),
        )
      : undefined;
  const checked = checkCsvRows(table, rows, state.header, state.validationKey === key ? context : null, deferred, previous?.checked);
  const identity = csvIdentityColumn(table);
  const stableIdentities =
    previous?.checked.table === table &&
    previous.checked.rows.length === rows.length &&
    rows.every((row, index) => {
      const before = previous.checked.rows[index]!;
      return (
        row === before ||
        (row.rowKey === before.rowKey &&
          row.isComment === before.isComment &&
          row.data[identity] === before.data[identity] &&
          (table !== 'descriptions' || row.data.type === before.data.type))
      );
    });
  const identities = stableIdentities ? previous.identities : csvValidationDefinitions[table].validate(rows);
  return { checked, identities, issues: identities.concat(checked.issues) };
}
interface CsvWarningBaseline {
  rows: readonly CsvDraftRow[];
  header: readonly string[];
  context: DeepReadonly<CsvValidationContext> | null;
  key: string;
  keys: Set<string>;
  complete: boolean;
}

// The display compares rule and physical cell, never the rendered row number.
export function csvWarningBaseline(
  state: CsvTableState,
  current: CsvDocumentChecks | null,
  previous?: CsvWarningBaseline | null,
): CsvWarningBaseline | null {
  const rows = state.validationRows;
  if (!rows || !current) return null;
  const { checked } = current;
  const { table, context, header } = checked;
  const key = context ? state.validationKey : '';
  if (previous?.rows === rows && previous.key === key && previous.context === context && stableDeepEqual(previous.header, header))
    return previous;
  const aligned = rows.length === checked.rows.length && rows.every((row, index) => row === checked.rows[index]);
  // Never validate removed references against a response requested for a different set of sources.
  const complete = aligned || !context || JSON.stringify(csvValidationRequest(table, rows)) === key;
  const issues = aligned
    ? current.issues
    : csvValidationDefinitions[table]
        .validate(rows)
        .concat(checkCsvRows(table, rows, header, complete ? context : null, undefined, checked).issues);
  const keys = new Set(issues.filter((issue) => issue.severity === 'warning').map((issue) => JSON.stringify([issue.path, issue.code])));
  return { rows, header, context, key, keys, complete };
}
export function csvWarningExisted(state: CsvTableState, issue: FieldProblem, baseline: CsvWarningBaseline | null) {
  if (!baseline) return;
  const rowKey = issue.path.split('/', 1)[0]!;
  const column = issue.path.slice(rowKey.length + 1) || 'id';
  const changed = csvDirtyCells(state.dirty[rowKey]);
  if (changed && (column in changed || !state.baselineRows[rowKey])) return false;
  if (baseline.keys.has(JSON.stringify([issue.path, issue.code]))) return true;
  return baseline.complete ? false : undefined;
}
export function csvTableProblems(
  table: CsvTableKey,
  rows: readonly CsvDraftRow[],
  header: readonly string[],
  context: DeepReadonly<CsvValidationContext> | null,
  deferred?: ReadonlySet<string>,
): FieldProblem[] {
  return [...csvValidationDefinitions[table].validate(rows), ...csvRowProblems(table, rows, header, context, deferred)];
}
