import { describe, expect, it } from 'vitest';
import {
  applyJointConflictChoices,
  conflictValueText,
  jointWriteTargets,
  prepareJointRebase,
  rebaseJointDraft,
  jointCsvProblems,
  jointSnapshotAffected,
  jointCatalogAffected,
} from './joint-edit';
import { shipJointFixture } from '@/test/fixtures/joint-edit/ship-joint-edit';
import { jointFixtureValues, fixtureLocation } from '@/test/fixtures/joint-edit/joint-record';
import type { JointEditPrepared, JointValue, JointEditSnapshot, JsonValue } from '@/shared/types';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
const present = (value: JsonValue): JointValue => ({ state: 'present', value });
describe('joint edit field and physical target projection', () => {
  it('tracks loaded, missing and base-layer files while preserving independent roots', () => {
    const snapshot = shipJointFixture();
    const invalidation = sessionUpdateFixture('s', snapshot.root.modRoot).content.invalidation;
    invalidation.paths = ['M:/mod/data/variants/unrelated.variant'];
    expect(jointSnapshotAffected(snapshot, invalidation)).toBe(false);
    invalidation.paths = [snapshot.records[0]!.target.kind === 'spec' ? snapshot.records[0]!.target.target.write.path : ''];
    expect(jointSnapshotAffected(snapshot, invalidation)).toBe(true);
    snapshot.referenceSettings.versions.push({ path: 'G:/core/data/config/settings.json', fingerprint: 'v' });
    invalidation.paths = ['G:/core/data/config'];
    expect(jointSnapshotAffected(snapshot, invalidation)).toBe(true);
    invalidation.paths = [];
    invalidation.entities = [{ kind: 'ship', id: snapshot.root.id }];
    expect(jointSnapshotAffected(snapshot, invalidation)).toBe(true);
  });
  it('updates each catalog for its actual table, entity and configuration dependencies', () => {
    const invalidation = sessionUpdateFixture('s', 'M:/mod').content.invalidation;
    invalidation.paths = ['data/variants/edited.variant'];
    invalidation.entities = [{ kind: 'variant', id: 'edited' }];
    expect(jointCatalogAffected(invalidation, 'weapons')).toBe(false);
    expect(jointCatalogAffected(invalidation, 'hullmods')).toBe(false);
    expect(jointCatalogAffected(invalidation, 'variants')).toBe(true);
    expect(jointCatalogAffected(invalidation, 'wings')).toBe(true);
    invalidation.paths = ['M:/mod/mod_info.json'];
    invalidation.entities = [];
    for (const kind of ['weapons', 'wings', 'hullmods', 'variants'] as const) expect(jointCatalogAffected(invalidation, kind)).toBe(true);
  });
  it('matches accepted wing variants by exact ID and Windows source paths including unresolved files', () => {
    const invalidation = sessionUpdateFixture('s', 'M:/mod').content.invalidation;
    const entries = [
      { data: { variant: 'fighter' }, specSource: fixtureLocation('M:/mod', 'data/variants/fighters/resolved.variant') },
      { data: { variant: 'missing' }, specSource: null },
    ];
    invalidation.entities = [{ kind: 'variant', id: 'carrier' }];
    invalidation.paths = ['M:/mod/data/variants/carrier.variant'];
    invalidation.resources = [{ source: 'mod', relPath: 'data/variants/carrier.variant' }];
    const affected = (updates: Partial<typeof invalidation>) => jointCatalogAffected({ ...invalidation, ...updates }, 'wings', entries);
    expect(affected({})).toBe(false);
    expect(affected({ entities: [{ kind: 'variant', id: 'Fighter' }] })).toBe(false);
    for (const id of ['fighter', 'missing', null]) expect(affected({ entities: [{ kind: 'variant', id }] })).toBe(true);
    expect(affected({ paths: ['m:/MOD/data/variants/fighters/RESOLVED.variant'] })).toBe(true);
    expect(affected({ resources: [{ source: 'mod', relPath: 'data/variants/fighters/resolved.variant' }] })).toBe(true);
    expect(affected({ paths: ['M:/mod/data/variants/fighters'] })).toBe(true);
    expect(affected({ paths: [...invalidation.paths, 'M:/mod/data/config/settings.json'] })).toBe(true);
    expect(affected({ tables: ['wings'] })).toBe(true);
    expect(affected({ entities: [] })).toBe(true);
    expect(affected({ entities: [...invalidation.entities, { kind: 'weapon', id: 'shot' }] })).toBe(true);
    expect(affected({ resources: [{ source: 'reference', relPath: 'data/variants/carrier.variant' }] })).toBe(true);
    expect(affected({ renames: [['old', 'new']] })).toBe(true);
    expect(affected({ session: true })).toBe(true);
    expect(jointCatalogAffected(invalidation, 'wings')).toBe(true);
  });
  it('checks every submitted CSV record with its declared rule and keeps same-file rows distinct', () => {
    const snapshot = shipJointFixture();
    const first = snapshot.records.find((record) => record.key === 'csv')!;
    if (first.target.kind !== 'csv') throw new Error('CSV fixture');
    const second = { ...structuredClone(first), key: 'second-csv', target: { ...first.target, rowKey: 'second-row' } };
    snapshot.records.push(second);
    const values = jointFixtureValues(snapshot);
    values['second-csv'] = structuredClone(first.value);
    for (const key of ['csv', 'second-csv']) {
      const value = values[key]!;
      if (value.state !== 'present' || typeof value.value !== 'object' || Array.isArray(value.value) || value.value === null)
        throw new Error('CSV object');
      value.value.hitpoints = 'bad-value';
    }
    const before = JSON.stringify(values);
    const issues = jointCsvProblems(snapshot, values);
    expect(issues).toHaveLength(2);
    expect(issues.map((issue) => issue.location?.rowKey)).toEqual([first.target.rowKey, 'second-row']);
    expect(issues.every((issue) => issue.location?.field === 'hitpoints')).toBe(true);
    expect(new Set(issues.map((issue) => issue.path)).size).toBe(2);
    expect(JSON.stringify(values)).toBe(before);
    values.csv = {
      state: 'present',
      value: { ...(first.value.state === 'present' ? (first.value.value as Record<string, JsonValue>) : {}), hitpoints: '3e2' },
    };
    delete values['second-csv'];
    expect(jointCsvProblems(snapshot, values)).toEqual([]);
  });
  it('uses the authoritative root binding when a row read has advanced beyond the identity event', () => {
    const before = shipJointFixture();
    const after = structuredClone(before);
    const record = before.records[0]!;
    if (record.target.kind !== 'spec') throw new Error('spec fixture');
    after.root.id = 'latest';
    after.records[0]!.target = { kind: 'spec', target: { ...record.target.target, id: 'latest' } };
    after.records[0]!.value = present({ hullId: 'latest', hullSize: 'FRIGATE' });
    const result = rebaseJointDraft(
      jointFixtureValues(before),
      before,
      after,
      [{ before: record.target.target, after: { ...record.target.target, id: 'intermediate' } }],
      [],
    );
    expect(result.spec).toMatchObject({ state: 'present', value: { hullId: 'latest' } });
  });
  it('keeps only post-submit changes while accepting actual merged fields and constructed content', () => {
    const before = shipJointFixture();
    const submitted = jointFixtureValues(before);
    const later = structuredClone(submitted);
    const after = structuredClone(before);
    if (later.csv!.state !== 'present') throw new Error('csv fixture');
    const data = later.csv!.value as Record<string, JsonValue>;
    data.name = 'Later name';
    delete data.cargo;
    const record = after.records.find((record) => record.key === 'csv')!;
    record.value = present({ ...data, name: 'Submitted name', cargo: '40', hitpoints: '1900', newColumn: 'disk' });
    const result = rebaseJointDraft(later, before, after, [], [], submitted);
    expect(result.csv).toMatchObject({ state: 'present', value: { name: 'Later name', hitpoints: '1900', newColumn: 'disk' } });
    if (result.csv!.state === 'present') expect(result.csv!.value).not.toHaveProperty('cargo');
    expect(result.csv).not.toBe(record.value);
  });
  it('resolves renamed row fields once and keeps later local identity edits separate', () => {
    const before = shipJointFixture();
    const row = before.records.find((record) => record.key === 'description')!;
    row.value = present({ id: 'lasher', type: 'SHIP', text1: 'before' });
    const after = structuredClone(before);
    const saved = after.records.find((record) => record.key === 'description')!;
    if (saved.target.kind !== 'csv') throw new Error('CSV fixture');
    saved.value = present({ id: 'renamed', type: 'SHIP', text1: 'before', text2: 'disk' });
    let reads = 0;
    Object.defineProperty(saved.target, 'identity', {
      get() {
        reads++;
        return { id: 'renamed', type: 'SHIP' };
      },
    });
    const map = prepareJointRebase(before, after, [], []);
    const source = { id: 'lasher', type: 'SHIP', text1: 'later' };
    for (const id of ['lasher', 'draft', 'lasher']) {
      const local = { ...source, id };
      const result = map({ description: present(local) });
      expect(result.description).toEqual(present({ id: id === 'lasher' ? 'renamed' : id, type: 'SHIP', text1: 'later', text2: 'disk' }));
      expect(local).toEqual({ ...source, id });
    }
    expect(reads).toBe(1);
    expect(row.value).toEqual(present({ id: 'lasher', type: 'SHIP', text1: 'before' }));
    expect(saved.value).toEqual(present({ id: 'renamed', type: 'SHIP', text1: 'before', text2: 'disk' }));
  });
  it('changes the row identity without copying an unchanged nested field from the draft', () => {
    const before = shipJointFixture();
    const row = before.records.find((record) => record.key === 'csv')!;
    const after = structuredClone(before);
    const saved = after.records.find((record) => record.key === 'csv')!;
    if (saved.target.kind !== 'csv') throw new Error('CSV fixture');
    saved.target.identity = { id: 'new' };
    saved.value = present({ id: 'new', name: 'before', custom: { value: 2 } });
    let reads = 0;
    const custom = {
      get value() {
        reads++;
        return 1;
      },
    };
    row.value = present({ id: 'lasher', name: 'before', custom });
    const replay = prepareJointRebase(before, after, [], []);
    const local = { id: 'lasher', name: 'edited', custom };
    const next = replay({ csv: present(local) });
    expect(next.csv).toEqual(present({ id: 'new', name: 'edited', custom: { value: 2 } }));
    expect(local.id).toBe('lasher');
    expect(reads).toBe(0);
  });
  it('replays restored fields in baseline order after the accepted file drops them', () => {
    const before = shipJointFixture();
    before.records[0]!.value = present({ armor: 55, id: 'ship', name: 'unit' });
    const after = structuredClone(before);
    after.records[0]!.value = present({ external: true });
    const map = prepareJointRebase(before, after, [], []);
    const values = map({ spec: present({ name: 'edited', armor: null }) });
    expect(JSON.stringify(values.spec)).toBe(JSON.stringify(present({ external: true, armor: null, name: 'edited' })));
  });
  it('keeps nested history states independent of the accepted record and other replays', () => {
    const before = shipJointFixture();
    before.records[0]!.value = present({ nested: { keep: 1, edited: false, remove: 3 }, slots: [{ id: 'old' }] });
    const after = structuredClone(before);
    const disk = { nested: { keep: 5, edited: false, remove: 3 }, slots: [{ id: 'new' }] };
    after.records[0]!.value = present(disk);
    const map = prepareJointRebase(before, after, [], []);
    const draft = { spec: present({ nested: { keep: 1, edited: true, ['__proto__']: 'local' }, slots: [{ id: 'old' }] }) };
    const first = map(draft);
    const second = map(draft);
    const expected = { nested: { keep: 5, edited: true, ['__proto__']: 'local' }, slots: [{ id: 'new' }] };
    expect(first.spec).toEqual(present(expected));
    if (first.spec!.state !== 'present') throw new Error('spec fixture');
    const result = first.spec!.value as typeof expected;
    expect(Object.getPrototypeOf(result.nested)).toBeNull();
    result.nested.keep = 7;
    result.slots[0]!.id = 'later';
    expect(second.spec).toEqual(present(expected));
    expect(disk).toEqual({ nested: { keep: 5, edited: false, remove: 3 }, slots: [{ id: 'new' }] });
    expect(draft.spec).toEqual(present({ nested: { keep: 1, edited: true, ['__proto__']: 'local' }, slots: [{ id: 'old' }] }));
  });
  it('keeps replacement intent for field choices and drops it for an entire disk record', () => {
    const snapshot = shipJointFixture();
    const authored = { __replaceBase: false, name: 'draft' };
    const disk = present({ ...authored, name: 'disk' });
    const draft = { spec: { state: 'present' as const, value: authored, replacement: { name: 'sparse' } } };
    for (const path of [[], ['name']]) {
      const prepared: JointEditPrepared = {
        snapshot,
        values: { spec: present(authored) },
        conflicts: [
          {
            recordKey: 'spec',
            path,
            baseline: present({}),
            disk: path.length ? present('disk') : disk,
            draft: path.length ? present('draft') : present(authored),
          },
        ],
      };
      const choose = (choice: 'draft' | 'disk') => applyJointConflictChoices(prepared, [{ recordKey: 'spec', path, choice }], draft);
      expect(choose('draft')).toEqual(draft);
      expect(choose('disk').spec).toEqual(path.length ? { ...disk, replacement: { name: 'sparse' } } : disk);
    }
  });
  it('rebases post-submit sparse values when a saved file starts replacing its inherited content', () => {
    const before = shipJointFixture(),
      spec = before.records[0]!;
    const inherited = { hullId: 'a', weaponSlots: [{ id: 'slot' }], cost: 42 };
    spec.value = present({ name: 'initial' });
    spec.composition = {
      replace: false,
      excluded: [],
      layers: [{ source: { ...spec.source!, source: 'core' }, version: spec.sourceVersion!, data: inherited, replace: false }],
    };
    const submitted = {
      spec: { state: 'present' as const, value: { ...inherited, weaponSlots: [], name: 'initial' }, replacement: { name: 'initial' } },
    };
    const after = structuredClone(before);
    after.records[0]!.composition!.replace = true;
    after.records[0]!.value = present({ ...inherited, weaponSlots: [], name: 'initial', disk: true });
    const later = rebaseJointDraft({ spec: present({ name: 'edited' }) }, before, after, [], [], submitted);
    expect(later.spec).toEqual(present({ ...inherited, name: 'edited', disk: true }));
    expect(rebaseJointDraft(submitted, before, after, [], [], submitted).spec).toEqual(after.records[0]!.value);
  });
  it('adopts the authoritative fields for an unchanged identity-follow draft', () => {
    const before = shipJointFixture();
    const after = structuredClone(before);
    after.root.id = 'renamed';
    const original = before.records[0]!;
    if (original.target.kind !== 'spec') throw new Error('spec fixture');
    const target = { ...original.target.target, id: 'renamed' };
    after.records[0]!.target = { kind: 'spec', target };
    after.records[0]!.value = present({ hullId: 'renamed', hullSize: 'DESTROYER', external: 'current' });
    const result = rebaseJointDraft(jointFixtureValues(before), before, after, [{ before: original.target.target, after: target }], []);
    expect(result.spec).toEqual(after.records[0]!.value);
  });
  it('keeps post-submit edits and undo snapshots on the physical description when a reference selects another row', () => {
    const before = shipJointFixture();
    const previous = before.records.find((record) => record.key === 'description')!;
    const after = structuredClone(before);
    const accepted = after.records.find((record) => record.key === previous.key)!;
    const other = structuredClone(accepted);
    if (other.target.kind !== 'csv') throw new Error('CSV fixture');
    other.key = 'selected';
    other.target.rowKey = 'other-row';
    other.target.identity = { id: 'shared', type: 'SHIP' };
    other.value = present({ ...other.target.identity, text1: 'Other ship' });
    after.records.push(other);
    after.bindings.description = other.key;
    const submitted = jointFixtureValues(before);
    const acceptedValues = jointFixtureValues(after);
    const untouched = rebaseJointDraft(submitted, before, after, [], [], submitted, acceptedValues);
    expect(untouched).toEqual(acceptedValues);
    const local = present({ id: 'lasher', type: 'SHIP', text1: 'Edited while saving', text2: 'second' });
    const later = rebaseJointDraft({ ...submitted, description: local }, before, after, [], [], submitted, acceptedValues);
    expect(later).toEqual({ ...acceptedValues, description: local });
    expect(later.selected).not.toBe(other.value);
    expect(later.description).not.toBe(local);
    const replay = prepareJointRebase(before, after, [], []);
    const restored = replay({ description: local });
    expect(restored).toEqual({ description: local });
    expect(restored.description).not.toBe(later.description);
    expect(replay({ description: submitted.description! })).toEqual({ description: accepted.value });
    expect(other.value).toEqual(present({ id: 'shared', type: 'SHIP', text1: 'Other ship' }));
  });
  it('keeps the edited description distinct when both old and new rows occur in the previous graph', () => {
    const before = shipJointFixture();
    const selected = structuredClone(before.records.find((record) => record.key === 'description')!);
    if (selected.target.kind !== 'csv') throw new Error('CSV fixture');
    selected.key = 'already-loaded';
    selected.target.rowKey = 'separate-row';
    selected.target.identity = { id: 'other', type: 'SHIP' };
    selected.value = present({ ...selected.target.identity, text1: 'Other ship' });
    before.records.push(selected);
    const after = structuredClone(before);
    after.bindings.description = selected.key;
    const replay = prepareJointRebase(before, after, [], []);
    const edits = {
      description: present({ id: 'lasher', type: 'SHIP', text1: 'First' }),
      [selected.key]: present({ id: 'other', type: 'SHIP', text1: 'Second' }),
    };
    expect(replay(edits)).toEqual(edits);
    expect(replay(Object.fromEntries(Object.entries(edits).reverse()))).toEqual(edits);
  });
  it('maps a changed root description binding and preserves only its edited content', () => {
    const before = shipJointFixture();
    const after = structuredClone(before);
    const next = after.records.find((record) => record.key === 'description')!;
    next.key = 'new-description';
    after.bindings.description = next.key;
    if (next.target.kind !== 'csv') throw new Error('CSV fixture');
    next.target = { ...next.target, rowKey: 'new-row', identity: { id: 'renamed', type: 'SHIP' } };
    next.value = { state: 'missing' };
    const values = jointFixtureValues(before);
    const clean = rebaseJointDraft(values, before, after, [], []);
    expect(clean['new-description']).toEqual({ state: 'missing' });
    expect(clean).not.toHaveProperty('description');
    if (values.description!.state === 'present') values.description!.value = { id: 'lasher', type: 'SHIP', text1: 'My edited description' };
    const dirty = rebaseJointDraft(values, before, after, [], []);
    expect(dirty['new-description']).toEqual(present({ id: 'renamed', type: 'SHIP', text1: 'My edited description' }));
    expect(dirty).not.toHaveProperty('description');
  });
  it('applies independent field choices while preserving raw text, arrays, absent and null values', () => {
    const snapshot = {
      root: { sessionId: 's', modRoot: 'M:/mod', kind: 'ship', id: 'a' },
      bindings: {},
      referenceSettings: { values: {}, versions: [], resources: {} },
      records: [],
      baseVersions: [],
      hull: null,
      variants: {},
      catalog: null,
      newSources: [],
    } as JointEditSnapshot;
    const values = JSON.parse(
      '{"r":{"state":"present","value":{"nested":{"a":1},"__proto__":"disk","array":[2],"text":"disk","gone":null}}}',
    ) as Record<string, JointValue>;
    const conflicts = [
      { recordKey: 'r', path: ['nested', 'a'], baseline: present(0), disk: present(1), draft: present(3) },
      { recordKey: 'r', path: ['__proto__'], baseline: present('before'), disk: present('disk'), draft: present('draft') },
      { recordKey: 'r', path: ['array'], baseline: present([1]), disk: present([2]), draft: present([3, 4]) },
      { recordKey: 'r', path: ['text'], baseline: present('before'), disk: present('disk'), draft: present('{unfinished') },
      { recordKey: 'r', path: ['gone'], baseline: present(1), disk: present(null), draft: { state: 'missing' } as JointValue },
    ];
    const prepared: JointEditPrepared = { snapshot, values, conflicts };
    const merged = applyJointConflictChoices(
      prepared,
      conflicts.map((conflict) => ({ recordKey: conflict.recordKey, path: conflict.path, choice: 'draft' })),
    );
    expect(merged.r).toEqual(present(JSON.parse('{"nested":{"a":3},"__proto__":"draft","array":[3,4],"text":"{unfinished"}')));
    expect(values.r).toEqual(present(JSON.parse('{"nested":{"a":1},"__proto__":"disk","array":[2],"text":"disk","gone":null}')));
  });
  it('distinguishes missing, null and raw empty values in conflict presentation', () => {
    expect(conflictValueText({ state: 'missing' })).toBe('字段不存在');
    expect(conflictValueText(present(null))).toBe('null');
    expect(conflictValueText(present(''))).toBe('""');
  });
  it('deduplicates versions and records into complete write scopes', () => {
    const snapshot: JointEditSnapshot = {
      hull: null,
      variants: {},
      catalog: null,
      newSources: [],
      root: { sessionId: 's', modRoot: 'M:/mod', kind: 'wing', id: 'wing' },
      bindings: {},
      referenceSettings: { values: {}, versions: [], resources: {} },
      baseVersions: [{ path: 'M:/mod/wings.csv', fingerprint: 'v' }],
      records: [
        {
          key: 'row',
          target: {
            kind: 'csv',
            table: 'wings',
            rowKey: 'row',
            identity: { id: 'wing' },
            write: { source: 'mod', root: 'M:/mod', relPath: 'wings.csv', path: 'M:/mod/wings.csv' },
          },
          source: null,
          sourceVersion: null,
          document: null,
          value: present({ id: 'wing' }),
          baseVersions: [],
          resourceRefs: {},
          referencedBy: [],
        },
      ],
    };
    expect(jointWriteTargets(snapshot)).toEqual([{ sessionId: 's', modRoot: 'M:/mod', path: 'M:/mod/wings.csv' }]);
  });
});
