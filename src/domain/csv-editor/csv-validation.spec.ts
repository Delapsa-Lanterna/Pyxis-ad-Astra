import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { TABLE_KEYS, type CsvTableKey } from '@/shared/types';
import { csvIdentityColumn } from '@/shared/lib/starsector';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import validationCases from '@/test/fixtures/csv-validation.json';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import {
  csvDocumentChecks,
  csvTableIssues as allTableIssues,
  csvTableProblems,
  csvValidationDefinitions,
  csvValidationSnapshot,
} from './csv-validation';
const csvTableIssues: typeof allTableIssues = (state) => allTableIssues(state).filter((issue) => issue.code === 'csv.identity_duplicate');
import {
  applyCsvDraftEdit,
  applySavedCsvRowKeyMapDraft,
  applyCsvTableIndexDraft,
  acceptSavedCsvTableIndex,
  commitCsvTableSaveDraft,
  deleteCsvRowDraft,
  insertCsvRowsDraft,
  markCsvTableSavedDraft,
  moveCsvRowDraft,
  replaceCsvTableDraft,
  setCsvCellValueDraft,
  writeCsvRangeDraft,
} from './csv-table-draft';

beforeEach(() => setActivePinia(createPinia()));
const row = (id: string, index: number, isComment = false, type = '') => csvDraftRow({ id, type }, 'row-' + index, isComment);
function document(table: CsvTableKey = 'ships') {
  const manifest = sessionUpdateFixture('validation-session', 'M:/validation').content.manifest;
  const tables = useCsvEditorStore();
  tables.initializeModTables({ ...manifest, manifest });
  return tables.getCsvModState(manifest.modRoot)!.documents[table];
}

describe('CSV table-specific validation', () => {
  it.each(TABLE_KEYS)('matches the shared save validation cases for %s', (table) => {
    const { valid, invalid, fields } = validationCases[table];
    const check = (data: Record<string, string>) =>
      csvTableProblems(table, [csvDraftRow(data, 'row')], Object.keys(valid), null)
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.path);
    expect(check(valid)).toEqual([]);
    expect(check({ ...valid, ...invalid })).toEqual(fields.map((field) => 'row/' + field));
  });
  it('excludes disabled skill IDs from duplicate checks without changing other tables', () => {
    const rows = [row('#archived', 0), row('#archived', 1)];
    expect(csvValidationDefinitions.skills.validate(rows)).toEqual([]);
    expect(csvValidationDefinitions.weapons.validate(rows)).toHaveLength(1);
  });
  it('requires one spawn point per faction and preserves annotations and empty records', () => {
    const rows = [
      csvDraftRow({ faction: '# note', system: '', entityID: '' }, 'note', true),
      csvDraftRow({ faction: '', system: '', entityID: '' }, 'empty'),
      csvDraftRow({ faction: 'sample', system: 'First', entityID: 'a' }, 'a'),
      csvDraftRow({ faction: 'sample', system: 'Second', entityID: 'b' }, 'b'),
    ];
    expect(csvValidationDefinitions.corvusSpawnpoints.validate(rows)).toMatchObject([
      { code: 'csv.identity_duplicate', path: 'a/faction' },
    ]);
  });
  it.each(TABLE_KEYS.filter((table) => !['descriptions', 'simOpponents', 'corvusSpawnpoints'].includes(table)))(
    'checks exact IDs for %s',
    (table) => {
      const issues = csvValidationDefinitions[table].validate([
        row('sample_wing', 0),
        row('', 1),
        row('sample_wing', 2, true),
        row('Sample_wing', 3),
        row('sample_wing', 4),
        row('', 5),
      ]);
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ severity: 'error', code: 'csv.identity_duplicate', path: 'row-0/id' });
      expect(issues[0]!.message).toContain('2 行，行号：1、5');
    },
  );
  it('uses both description keys and preserves simulator repetitions', () => {
    const rows = [row('sample', 0, false, 'SHIP'), row('sample', 1, false, 'WEAPON'), row('sample', 2, false, 'SHIP')];
    expect(csvValidationDefinitions.descriptions.validate(rows)).toMatchObject([{ path: 'row-0/id' }]);
    expect(csvValidationDefinitions.simOpponents.validate(rows)).toEqual([]);
  });
  it('reports repeated IDs in first-seen order with the exact escaped value and all physical positions', () => {
    const id = 'a"b\\c';
    const issues = csvValidationDefinitions.ships.validate([
      row(id, 0),
      row('two', 1),
      row('two', 2),
      row(id, 3, true),
      row(id, 4),
      row('two', 5),
    ]);
    expect(issues.map(({ path, message }) => [path, message])).toEqual([
      ['row-0/id', `id ${JSON.stringify([id])} 重复，共 2 行，行号：1、5。`],
      ['row-1/id', 'id ["two"] 重复，共 3 行，行号：2、3、6。'],
    ]);
  });
  it('checks description identities alongside annotation rows', () => {
    const rows = [row('', 0, false, 'SHIP'), row('', 1, false, 'SHIP'), row('sample', 2, false, 'SHIP'), row('sample', 3, false, 'SHIP')];
    const issues = csvValidationDefinitions.descriptions.validate(rows);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: 'row-2/id' });
    expect(issues[0]!.message).toContain('2 行，行号：3、4');
  });
  it('rechecks the document when an annotation gains and loses its ID', () => {
    const state = document();
    state.header = ['id', 'name', 'mass', 'shield type'];
    replaceCsvTableDraft(state, [csvDraftRow({ id: '', name: 'Section', mass: '', 'shield type': '' }, 'section')]);
    expect(allTableIssues(state)).toEqual([]);
    setCsvCellValueDraft(state, 'section', 'id', 'sample');
    expect(allTableIssues(state)).toMatchObject([
      { severity: 'error', path: 'section/mass' },
      { severity: 'error', path: 'section/shield type' },
    ]);
    setCsvCellValueDraft(state, 'section', 'id', '');
    expect(allTableIssues(state)).toEqual([]);
  });
  it('checks the literal wing suffix for each nonempty business ID', () => {
    const rows = [row('sample_wing', 0), row('sample_WING', 1), row('other', 2), row('', 3), row('comment', 4, true)];
    expect(csvValidationDefinitions.wings.validate(rows)).toMatchObject([
      { severity: 'warning', path: 'row-1' },
      { severity: 'warning', path: 'row-2' },
    ]);
  });
  it('checks unloaded and search-hidden rows using their current document positions', () => {
    const state = document();
    const rows = Array.from({ length: 300 }, (_, i) => row(i === 299 ? 'id-0' : 'id-' + i, i));
    applyCsvTableIndexDraft(
      state,
      csvTableIndex(rows.slice(0, 240), { rowKeys: rows.map((r) => r.rowKey), validationRows: rows, totalRows: 300 }),
    );
    applyCsvTableIndexDraft(state, csvTableIndex([], { rowKeys: ['row-3'], validationRows: rows }), true);
    expect(Object.keys(state.rows)).toHaveLength(240);
    expect(csvTableIssues(state)[0]!.message).toContain('行号：1、300');
    setCsvCellValueDraft(state, 'row-0', 'id', 'changed');
    expect(csvTableIssues(state)).toEqual([]);
  });
  it('keeps the previous projection immutable when a row is assigned its saved identity', () => {
    const state = document();
    replaceCsvTableDraft(state, [row('one', 0), row('two', 1)]);
    const original = csvValidationSnapshot(state)!;
    applySavedCsvRowKeyMapDraft(state, [{ previousKey: 'row-1', nextKey: 'saved', rowIndex: 1 }]);
    const current = csvValidationSnapshot(state, original)!;
    expect(current.rows.map((r) => r.rowKey)).toEqual(['row-0', 'saved']);
    expect(original.rows.map((r) => r.rowKey)).toEqual(['row-0', 'row-1']);
    expect(current.rows[0]).toBe(original.rows[0]);
  });
  it('refreshes a deferred skill check once the same ID becomes the saved value', () => {
    const state = document('skills');
    state.header = ['id', 'name'];
    replaceCsvTableDraft(state, [row('old', 0)]);
    setCsvCellValueDraft(state, 'row-0', 'id', 'new');
    const snapshot = csvValidationSnapshot(state)!;
    state.validationKey = snapshot.key;
    state.validationContext = { complete: true, entities: {}, sources: {}, files: {}, classes: {} };
    const severity = () =>
      allTableIssues(state, csvValidationSnapshot(state, snapshot)).find((i) => i.code === 'csv.spec_missing')!.severity;
    expect(severity()).toBe('warning');
    commitCsvTableSaveDraft(
      state,
      [
        {
          rowKey: 'row-0',
          action: 'upsert',
          row: { ...state.rows['row-0']!.data },
          isComment: false,
          columns: ['id'],
          commentChanged: false,
        },
      ],
      [],
    );
    expect(csvValidationSnapshot(state, snapshot)).toBe(snapshot);
    expect(severity()).toBe('error');
  });
  it('only revalidates an edited row and refreshes a changed column set and source', () => {
    const state = document();
    state.header = ['id', 'name', 'mass', 'shield type'];
    const rows = Array.from({ length: 10 }, (_, index) =>
      csvDraftRow({ id: 's' + index, name: 'Demo', mass: '3', 'shield type': 'NONE' }, 'k' + index),
    );
    replaceCsvTableDraft(state, rows);
    let touched = 0;
    Object.defineProperty(state.validationRows![0]!.data, 'mass', {
      enumerable: true,
      get: () => {
        touched++;
        return 'bad';
      },
    });
    const first = csvValidationSnapshot(state)!;
    const initial = csvDocumentChecks(state, first)!;
    expect(touched).toBeGreaterThan(0);
    const reads = touched;
    setCsvCellValueDraft(state, 'k3', 'name', '');
    const second = csvValidationSnapshot(state, first)!;
    expect(second.request).toBe(first.request);
    const edited = csvDocumentChecks(state, second, initial)!;
    expect(edited.identities).toBe(initial.identities);
    expect(edited.issues[0]).toBe(initial.issues[0]);
    expect(edited.issues).toContainEqual(expect.objectContaining({ path: 'k3/name' }));
    expect(touched).toBe(reads);
    state.header.splice(1, 1);
    const newColumns = csvDocumentChecks(state, second, edited)!;
    expect(newColumns.issues.some((i) => i.path === 'k3/name')).toBe(false);
    expect(touched).toBeGreaterThan(reads);
    state.validationKey = second.key;
    state.validationContext = { complete: true, entities: {}, files: {}, sources: {}, classes: {} };
    const newSources = csvDocumentChecks(state, second, newColumns)!;
    expect(newSources.issues.filter((i) => i.code === 'csv.spec_missing')).toHaveLength(10);
    expect(newSources.issues).toEqual(allTableIssues(state));
  });
  it('rechecks untouched self-references when the target becomes a comment', () => {
    const state = document('industries');
    state.header = ['id', 'upgrade'];
    replaceCsvTableDraft(state, [csvDraftRow({ id: 'a', upgrade: 'b' }, 'a'), csvDraftRow({ id: 'b' }, 'b')]);
    const snapshot = csvValidationSnapshot(state)!;
    state.validationKey = snapshot.key;
    state.validationContext = { complete: true, entities: {}, classes: {}, files: {}, sources: { 'external:csv:industries.id': [] } };
    const initial = csvDocumentChecks(state, snapshot)!;
    expect(initial.issues.some((i) => i.code === 'csv.reference_missing')).toBe(false);
    const edit = setCsvCellValueDraft(state, 'b', 'id', '#b');
    const changed = csvValidationSnapshot(state, snapshot)!;
    expect(changed.key).toBe(snapshot.key);
    const checked = csvDocumentChecks(state, changed, initial)!;
    expect(checked.issues).toContainEqual(expect.objectContaining({ code: 'csv.reference_missing', path: 'a/upgrade' }));
    applyCsvDraftEdit(state, edit.historyEdit!, 'undo');
    expect(csvDocumentChecks(state, csvValidationSnapshot(state, changed), checked)!.issues).toEqual(initial.issues);
  });
  it.each(TABLE_KEYS)('matches complete validation and source queries throughout mixed edits to %s', (table) => {
    const state = document(table),
      identity = csvIdentityColumn(table);
    const columns = csvValidationDefinitions[table].columns;
    const field = table === 'descriptions' ? 'type' : (columns.find((c) => c !== identity) ?? 'note');
    state.header = [...new Set([identity, ...columns, field])];
    replaceCsvTableDraft(
      state,
      Array.from({ length: 7 }, (_, i) => csvDraftRow({ [identity]: 'a' + i, [field]: 'SHIP' }, 'original-' + i)),
    );
    let seed = 617;
    const pick = (length: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * length);
    };
    let snapshot = csvValidationSnapshot(state)!;
    let previous = csvDocumentChecks(state, snapshot);
    const compare = () => {
      snapshot = csvValidationSnapshot(state, snapshot)!;
      const full = csvValidationSnapshot(state)!;
      expect(snapshot.request).toEqual(full.request);
      expect(snapshot.key).toBe(full.key);
      expect(snapshot.rows).toEqual(full.rows);
      previous = csvDocumentChecks(state, snapshot, previous);
      expect(previous!.issues).toEqual(allTableIssues(state, full));
    };
    for (let step = 0; step < 40; step++) {
      const index = pick(state.rowOrder.length),
        key = state.rowOrder[index]!;
      const result = [
        () => setCsvCellValueDraft(state, key, identity, ['#note', 'a1', '', 'a' + step][pick(4)]!),
        () => setCsvCellValueDraft(state, key, field, step % 2 ? 'SHIP' : 'WEAPON'),
        () =>
          writeCsvRangeDraft(
            state,
            state.rowOrder.slice(index, index + 2),
            [identity, field],
            [
              ['a1', ''],
              ['a2', 'SHIP'],
            ],
          ),
        () => insertCsvRowsDraft(state, [state.rows[key]!], index).result,
        () => moveCsvRowDraft(state, key, pick(state.rowOrder.length)),
        () => deleteCsvRowDraft(state, key),
      ][step % 6]!();
      compare();
      if (result.historyEdit) {
        expect(applyCsvDraftEdit(state, result.historyEdit, 'undo')).toBe(true);
        compare();
        expect(applyCsvDraftEdit(state, result.historyEdit, 'redo')).toBe(true);
        compare();
      }
    }
  });
  it('distinguishes a changed cell and a new warning on an untouched field from a moved saved warning', () => {
    const state = document('ships');
    state.header = ['id', 'name', 'min crew', 'max crew'];
    replaceCsvTableDraft(state, [
      csvDraftRow({ id: 'a', name: '', 'min crew': '3', 'max crew': '6' }, 'a'),
      csvDraftRow({ id: 'b', name: 'B' }, 'b'),
    ]);
    const problems = useCsvEditorStore().getTableProblems({ sessionId: 'validation-session', modRoot: 'M:/validation', table: 'ships' });
    const origins = () =>
      problems.issues.value.filter((issue) => issue.severity === 'warning').map((issue) => [issue.code, problems.isExisting(issue)]);
    expect(origins()).toEqual([['csv.name_empty', true]]);
    moveCsvRowDraft(state, 'a', 1);
    expect(problems.issues.value.find((issue) => issue.code === 'csv.name_empty')!.message).toContain('第 2 行');
    expect(origins()).toEqual([['csv.name_empty', true]]);
    const edit = setCsvCellValueDraft(state, 'a', 'max crew', '2');
    expect(origins()).toEqual([
      ['csv.name_empty', true],
      ['csv.range_order', false],
    ]);
    applyCsvDraftEdit(state, edit.historyEdit!, 'undo');
    expect(origins()).toEqual([['csv.name_empty', true]]);
    applyCsvDraftEdit(state, edit.historyEdit!, 'redo');
    markCsvTableSavedDraft(state);
    expect(origins()).toEqual([
      ['csv.name_empty', true],
      ['csv.range_order', true],
    ]);
    setCsvCellValueDraft(state, 'a', 'min crew', '9');
    expect(origins()).toEqual([
      ['csv.name_empty', true],
      ['csv.range_order', false],
    ]);
  });
  it('retains wing warning identity on the bare row key, including insertions', () => {
    const state = document('wings');
    state.header = ['id'];
    replaceCsvTableDraft(state, [row('alpha', 0)]);
    const problems = useCsvEditorStore().getTableProblems({ sessionId: 'validation-session', modRoot: 'M:/validation', table: 'wings' });
    const origins = () => problems.issues.value.filter((issue) => issue.code === 'csv.wing_suffix').map(problems.isExisting);
    expect(origins()).toEqual([true]);
    insertCsvRowsDraft(state, [row('beta', 1)], 1);
    expect(origins()).toEqual([true, false]);
    setCsvCellValueDraft(state, 'row-0', 'id', 'beta2');
    expect(origins()).toEqual([false, false]);
  });
  it('does not infer a prior missing reference from an incomplete comparison or recheck unrelated rows', () => {
    const state = document();
    state.header = ['id', 'name', 'mass', 'shield type'];
    replaceCsvTableDraft(state, [
      csvDraftRow({ id: 'a', name: 'A', mass: '1', 'shield type': 'NONE' }, 'a'),
      csvDraftRow({ id: 'b', name: 'B', mass: '1', 'shield type': 'NONE' }, 'b'),
    ]);
    let reads = 0;
    Object.defineProperty(state.validationRows![0]!.data, 'mass', {
      enumerable: true,
      get: () => {
        reads++;
        return '1';
      },
    });
    const problems = useCsvEditorStore().getTableProblems({ sessionId: 'validation-session', modRoot: 'M:/validation', table: 'ships' });
    const origin = () =>
      problems.isExisting(problems.issues.value.find((issue) => issue.path === 'a/id' && issue.code === 'csv.spec_missing')!);
    state.validationKey = problems.validation.value!.key;
    state.validationContext = { complete: true, entities: {}, files: {}, classes: {}, sources: {} };
    expect(origin()).toBe(true);
    const checked = reads;
    setCsvCellValueDraft(state, 'b', 'name', '');
    expect(origin()).toBe(true);
    expect(reads).toBe(checked);
    setCsvCellValueDraft(state, 'b', 'id', 'second');
    state.validationKey = problems.validation.value!.key;
    expect(origin()).toBeUndefined();
    expect(problems.isExisting(problems.issues.value.find((issue) => issue.path === 'b/id')!)).toBe(false);
    setCsvCellValueDraft(state, 'b', 'id', 'b');
    state.validationKey = problems.validation.value!.key;
    expect(origin()).toBe(true);
  });
  it('tracks copy, movement, edits, deletion and history', () => {
    const state = document();
    replaceCsvTableDraft(state, [row('one', 0), row('two', 1)]);
    const { result, keys } = insertCsvRowsDraft(state, [row('one', 0)], 2);
    expect(csvTableIssues(state)[0]!.message).toContain('行号：1、3');
    moveCsvRowDraft(state, keys[0]!, 1);
    expect(csvTableIssues(state)[0]!.message).toContain('行号：1、2');
    setCsvCellValueDraft(state, keys[0]!, 'id', 'three');
    expect(csvTableIssues(state)).toEqual([]);
    const deleted = deleteCsvRowDraft(state, keys[0]!);
    applyCsvDraftEdit(state, deleted.historyEdit!, 'undo');
    expect(csvTableIssues(state)).toEqual([]);
    applyCsvDraftEdit(state, result.historyEdit!, 'undo');
    applyCsvDraftEdit(state, result.historyEdit!, 'redo');
    expect(csvTableIssues(state)).toHaveLength(1);
  });
  it('accepts a complete external identity baseline while a search is active', () => {
    const state = document();
    replaceCsvTableDraft(state, [row('one', 0), row('two', 1)]);
    acceptSavedCsvTableIndex(
      state,
      csvTableIndex([row('one', 0)], {
        rowKeys: ['row-0'],
        validationRows: [row('one', 0), row('one', 2)],
      }),
      true,
    );
    expect(state.rowOrder).toEqual(['row-0', 'row-2']);
    expect(csvTableIssues(state)[0]!.message).toContain('行号：1、2');
    expect(Object.keys(state.rows)).toEqual(['row-0']);
  });
  it('accepts external projections and saved row keys while retaining later edits', () => {
    const state = document();
    replaceCsvTableDraft(state, [row('one', 0), row('two', 1)]);
    acceptSavedCsvTableIndex(state, csvTableIndex([row('one', 0), row('one', 1)]));
    expect(csvTableIssues(state)).toHaveLength(1);
    const { keys } = insertCsvRowsDraft(state, [row('three', 2)], 2);
    const submitted = { ...state.rows[keys[0]!]!.data };
    setCsvCellValueDraft(state, keys[0]!, 'id', 'one');
    commitCsvTableSaveDraft(
      state,
      [{ rowKey: keys[0]!, action: 'upsert', row: submitted, columns: Object.keys(submitted), commentChanged: false, isComment: false }],
      [{ previousKey: keys[0]!, nextKey: 'saved', rowIndex: 2 }],
    );
    expect(state.rows.saved!.data.id).toBe('one');
    expect(state.validationRows!.find((r) => r.rowKey === 'saved')!.data.id).toBe('three');
    expect(csvTableIssues(state)[0]!.message).toContain('3 行');
  });
});
