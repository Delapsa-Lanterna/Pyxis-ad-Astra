import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { TABLE_KEYS, type CsvTableKey } from '@/shared/types';
import { csvDraftRow, csvTableIndex } from '@/test/fixtures/csv-row';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { useCsvEditorStore } from '@/stores/csv-editor.store';
import { csvTableIssues as allTableIssues, csvValidationDefinitions, csvValidationSnapshot } from './csv-validation';
const csvTableIssues: typeof allTableIssues = (state) => allTableIssues(state).filter((issue) => issue.code === 'csv.identity_duplicate');
import {
  applyCsvDraftEdit,
  applySavedCsvRowKeyMapDraft,
  applyCsvTableIndexDraft,
  acceptSavedCsvTableIndex,
  commitCsvTableSaveDraft,
  deleteCsvRowDraft,
  insertCsvRowsDraft,
  moveCsvRowDraft,
  replaceCsvTableDraft,
  setCsvCellValueDraft,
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
