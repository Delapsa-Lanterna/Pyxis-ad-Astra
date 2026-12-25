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
import { cell } from '@/shared/lib/starsector';
import { csvDirtyCells } from './csv-dirty';
import { getCsvColumnSchemas } from '@/domain/schema/csv-schema-registry';
import { csvRowProblems } from './csv-row-validation';
import { csvValidationRequest, isCsvBusinessRow } from './csv-rule-context';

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
  rows: CsvDraftRow[];
  request: CsvValidationRequest;
  key: string;
}
export function csvValidationSnapshot(state: CsvTableState, previous?: CsvValidationSnapshot | null): CsvValidationSnapshot | null {
  if (state.validationRows === null) return null;
  const rows = csvValidationRows(state);
  if (previous && stableDeepEqual(previous.rows, rows)) return previous;
  const request = csvValidationRequest(state.table, rows);
  return { rows, request, key: JSON.stringify(request) };
}
export function csvTableIssues(
  state: CsvTableState,
  snapshot = csvValidationSnapshot(state),
  context = state.validationContext,
): FieldProblem[] {
  if (!snapshot) return [];
  const { rows, key } = snapshot;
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
  return csvTableProblems(state.table, rows, state.header, state.validationKey === key ? context : null, deferred);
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
