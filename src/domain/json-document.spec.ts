import { describe, expect, it } from 'vitest';
import { jsonFileFixture } from '@/test/fixtures/json-file';
import { createJsonDocument, jsonSourceField, jsonSourcePositions } from './json-document';
import { generatedTarget, prepareValue } from '@/domain/schema/game-number';
import type { JsonFileContent, FileSpan, FileValue } from '@/shared/types';

function document(content: FileValue, source = '{}'): JsonFileContent {
  return {
    content,
    source,
    original: {
      root: 0,
      nodes: [{ span: { start: 0, end: new TextEncoder().encode(source).length }, kind: { kind: 'object', value: [] } }],
    },
  };
}
it.each(['\n', '\r\n', '\r'])('maps nested source bytes to the UTF-16 position after %j and non-ASCII keys', (breakText) => {
  const file = jsonFileFixture({ label: '星🚀', items: [{ 'A.B': '装配' }] });
  const start = file.source.indexOf('"装配"');
  const before = file.source;
  const offset = new TextEncoder().encode(breakText).length;
  file.source = breakText + file.source;
  for (const node of file.original.nodes) {
    node.span.start += offset;
    node.span.end += offset;
  }
  expect(jsonSourceField(file, ['items', '0', 'A.B'])).toEqual({ line: 2, column: start + 1, raw: '"装配"' });
  expect(jsonSourceField(file, ['items', '0'])?.raw).toBe('{"A.B":"装配"}');
  expect(jsonSourceField(file, ['items', '1'])).toBeNull();
  expect(jsonSourceField(file, ['label', 'child'])).toBeNull();
  expect(createJsonDocument(file).raw(['items', '0', 'A.B'])).toBe(before.slice(start, start + 4));
});

it.each(['literal', '前缀🙃', 'é\n'])('locates every scalar using one byte index after a plain text BOM and %j', (prefix) => {
  const file = jsonFileFixture({ prefix, 名: ['Å中🛸', 'last'] });
  const raw = '\ufeff' + file.source;
  const positions = jsonSourcePositions(file, 1);
  const span = positions.field(['名', '0'])!;
  expect(raw.slice(span.start, span.end)).toBe('"Å中🛸"');
  expect(positions.field(['名', '1'])?.start).toBe(raw.indexOf('"last"'));
  expect(positions.field(['missing'])).toBeUndefined();
  expect(positions.range(file.original.nodes[file.original.root]!.span)).toEqual({ start: 1, end: raw.length });
});
it('keeps whole-file intent outside the value across capture, concurrent edits and undo', () => {
  const sparse = { __replaceBase: { custom: 23 }, name: 'local' };
  const source = document(prepareValue(sparse).value);
  const owner = createJsonDocument(source);
  const before = { list: [1], ...sparse };
  const full = { ...before, list: [] };
  owner.update(full, prepareValue, sparse);
  const request = owner.capture('preserveStructure');
  expect(request.request.content).toEqual(prepareValue(full).value);
  expect(request.edits).toEqual([{ kind: 'replace', path: [], value: owner.prepared([]) }]);
  expect(owner.root.replacement).toEqual(sparse);
  owner.undo();
  expect(owner.dirty).toBe(false);
  expect(owner.root.replacement).toBeUndefined();
  owner.redo();
  owner.replace(['name'], prepareValue('later'));
  owner.accept(request, document(request.request.content), undefined, {}, (value) => ({ list: [1], ...value }));
  expect(owner.root.replacement).toBeUndefined();
  expect(owner.projection).toEqual({ ...full, name: 'later' });
  expect(owner.dirty).toBe(true);
  owner.undo();
  expect(owner.dirty).toBe(false);
  owner.undo();
  expect(owner.projection).toEqual(before);
  expect(owner.root.replacement).toBeUndefined();
  owner.redo();
  expect(owner.dirty).toBe(false);
  owner.redo();
  expect(owner.projection).toEqual({ ...full, name: 'later' });
});

it('keeps replacement intent when local bytes are identical and a previous edit is accepted', () => {
  const initial = { name: 'initial' };
  const owner = createJsonDocument(document(prepareValue(initial).value));
  const captured = owner.capture('expanded');
  owner.update(initial, prepareValue, initial);
  expect(owner.dirty).toBe(true);
  owner.accept(captured, document(captured.request.content));
  expect(owner.dirty).toBe(true);
  expect(owner.root.replacement).toEqual(initial);
  owner.update(initial, prepareValue, null);
  expect(owner.dirty).toBe(false);
});

const sample = (): FileValue => ({
  kind: 'object',
  value: [
    ['title', { kind: 'text', value: 'before' }],
    [
      'items',
      {
        kind: 'array',
        value: [
          { kind: 'float', value: '3ff0000000000000' },
          { kind: 'float', value: '3ff0000000000000' },
        ],
      },
    ],
  ],
});
it('indexes a wide JSON array and inserts it without using a variadic call', () => {
  const values = Array.from({ length: 150000 }, () => prepareValue(null));
  const owner = createJsonDocument(null, { value: { kind: 'array', value: values.map((item) => item.value) } });
  expect(owner.prepared(['149999']).value).toEqual({ kind: 'null' });
  const empty = createJsonDocument(null, { value: { kind: 'array', value: [] } });
  empty.spliceArray([], 0, 0, values);
  expect(empty.prepared(['149999']).value).toEqual({ kind: 'null' });
});
describe('exact file document ownership', () => {
  it('reads original fields from each file and keeps a later companion edit through save acceptance', () => {
    const primary = jsonFileFixture({ amount: 1 });
    const companion = jsonFileFixture({ amount: 2, exact: 0 });
    companion.content = {
      kind: 'object',
      value: [
        ['amount', prepareValue(2).value],
        ['exact', { kind: 'integer', value: '9007199254740993' }],
      ],
    };
    const values = { file: { amount: 1 }, nexerelin: { amount: 2, exact: 9007199254740992 } };
    const owner = createJsonDocument(primary, {
      filePath: ['file'],
      value: prepareValue(values).value,
      companions: { nexerelin: companion },
    });
    expect(owner.raw(['file', 'amount'])).toBe('1');
    expect(owner.raw(['nexerelin', 'amount'])).toBe('2');
    const captured = owner.capture('preserveStructure');
    owner.replace(['nexerelin', 'amount'], prepareValue(3));
    owner.accept(captured, primary, prepareValue(values).value, { nexerelin: companion });
    expect(owner.prepared(['nexerelin', 'exact']).value).toEqual({ kind: 'integer', value: '9007199254740993' });
    expect(owner.projection).toMatchObject({ nexerelin: { amount: 3 } });
    owner.undo();
    expect(owner.dirty).toBe(false);
  });
  it('retains a long UTF-16 key and its source through an unrelated edit and history acceptance', () => {
    const key = [...Array<number>(140000).fill(97), 0xd800];
    const content: FileValue = {
      kind: 'object',
      value: [
        [key, { kind: 'text', value: 'untouched' }],
        ['title', { kind: 'text', value: 'before' }],
      ],
    };
    const owner = createJsonDocument(document(content));
    const projected = owner.projection as Record<string, string>;
    owner.update({ ...projected, title: 'saved' }, prepareValue);
    const captured = owner.capture('preserveStructure');
    owner.replace(['title'], prepareValue('later'));
    owner.accept(captured, document(captured.request.content));
    expect(owner.node([key]).source).toEqual([key]);
    expect(owner.capture('expanded').request.content.kind === 'object').toBe(true);
    owner.undo();
    expect(owner.dirty).toBe(false);
    owner.redo();
    expect((owner.projection as Record<string, string>).title).toBe('later');
    expect(owner.node([key]).content).toEqual({ kind: 'text', value: 'untouched' });
  });
  it('rebases shared history while retaining edits after successive saves', () => {
    const owner = createJsonDocument(document(prepareValue({ a: 0, b: 0 }).value));
    owner.replace(['a'], prepareValue(1));
    const first = owner.capture('preserveStructure');
    owner.replace(['b'], prepareValue(2));
    owner.replace(['a'], prepareValue(3));
    owner.accept(first, document(first.request.content));
    owner.undo();
    expect(owner.projection).toEqual({ a: 1, b: 2 });
    owner.undo();
    expect(owner.dirty).toBe(false);
    owner.redo();
    const second = owner.capture('expanded');
    owner.accept(second, document(second.request.content));
    expect(owner.dirty).toBe(false);
    owner.redo();
    expect(owner.projection).toEqual({ a: 3, b: 2 });
  });
  it('keeps text keys distinct from UTF-16 unit keys when accepting reordered members', () => {
    const first: FileValue = { kind: 'text', value: 'first' },
      second: FileValue = { kind: 'text', value: 'second' };
    const owner = createJsonDocument(
      document({
        kind: 'object',
        value: [
          ['[55296]', first],
          [[0xd800], second],
        ],
      }),
    );
    const textId = owner.node(['[55296]']).id,
      unitsId = owner.node([[0xd800]]).id;
    owner.accept(
      owner.capture('preserveStructure'),
      document({
        kind: 'object',
        value: [
          [[0xd800], second],
          ['[55296]', first],
        ],
      }),
    );
    expect(owner.node(['[55296]']).id).toBe(textId);
    expect(owner.node([[0xd800]]).id).toBe(unitsId);
  });
  it('uses the accepted spelling only for a matching numeric node across late edits and undo', () => {
    const owner = createJsonDocument(jsonFileFixture({ width: 10 }));
    expect(owner.raw(['width'], 10)).toBe('10');
    expect(owner.raw(['width'], 10.5)).toBeNull();
    owner.replace(['width'], prepareValue(11));
    const capture = owner.capture('preserveStructure');
    owner.replace(['width'], prepareValue(12));
    owner.accept(capture, jsonFileFixture({ width: 11 }));
    expect(owner.raw(['width'], 12)).toBeNull();
    owner.undo();
    expect(owner.raw(['width'], 11)).toBe('11');
    owner.undo();
    expect(owner.raw(['width'], 10)).toBeNull();
    owner.redo();
    expect(owner.raw(['width'], 11)).toBe('11');
  });
  it('keeps UTF-8 spans for nested keys, escaped strings, values and separators', () => {
    const value = { 舰名: ['星🚀', 'A"\n月', [], 1.5], é星: false };
    const file = jsonFileFixture(value);
    const owner = createJsonDocument(file);
    expect(owner.raw([])).toBe(JSON.stringify(value));
    expect(owner.raw(['舰名'])).toBe(JSON.stringify(value.舰名));
    value.舰名.forEach((item, index) => expect(owner.raw(['舰名', String(index)])).toBe(JSON.stringify(item)));
    expect(owner.raw(['é星'])).toBe('false');
    const bytes = new TextEncoder().encode(file.source);
    const slice = ({ start, end }: FileSpan) => new TextDecoder().decode(bytes.subarray(start, end));
    const root = file.original.nodes[file.original.root]!.kind;
    if (root.kind !== 'object') throw Error('fixture creates an object');
    expect(root.value.map((field) => slice(field.key_span))).toEqual(['"舰名"', '"é星"']);
    expect(slice(root.value[0]!.separator!)).toBe(',');
    const array = file.original.nodes[root.value[0]!.value]!.kind;
    if (array.kind !== 'array') throw Error('fixture creates an array');
    expect(array.value.separators.map(slice)).toEqual([',', ',', ',']);
  });
  it('reads UTF-8 source spelling from each accepted and reloaded baseline', () => {
    const owner = createJsonDocument(document(prepareValue('星').value, "'星'"));
    expect(owner.raw([])).toBe("'星'");
    owner.replace([], prepareValue('月'));
    owner.accept(owner.capture('preserveStructure'), document(prepareValue('月').value, '"月"'));
    expect(owner.raw([])).toBe('"月"');
    owner.reload(document(prepareValue('银河').value, "'银河'"));
    expect(owner.raw([])).toBe("'银河'");
  });
  it('retains duplicate identities through explicit moves, value edits and deletion', () => {
    const owner = createJsonDocument(document(prepareValue([1, 1, 2]).value));
    const ids = [0, 1, 2].map((index) => owner.node([String(index)]).id);
    owner.reorder([], [0, 2, 1]);
    owner.replace(['0'], prepareValue(3));
    expect([0, 1, 2].map((index) => owner.node([String(index)]).id)).toEqual([ids[0], ids[2], ids[1]]);
    owner.spliceArray([], 1, 1, []);
    expect([0, 1].map((index) => owner.node([String(index)]).id)).toEqual([ids[0], ids[1]]);
  });
  it('keeps a map value and its source when renaming the entry', () => {
    const owner = createJsonDocument(document(prepareValue({ first: 1, second: 2 }).value));
    const id = owner.node(['first']).id;
    owner.spliceObject([], 0, 1, [['renamed', owner.prepared(['first'])]]);
    expect(owner.node(['renamed']).id).toBe(id);
    expect(owner.node(['renamed']).source).toEqual(['first']);
    expect(owner.capture('preserveStructure').edits).toEqual([
      {
        kind: 'objectSplice',
        path: [],
        index: 0,
        delete: 1,
        insert: [['renamed', { value: prepareValue(1).value, target: { source: ['first'], output: 'value', children: null } }]],
      },
    ]);
    owner.undo();
    expect(owner.node(['first']).id).toBe(id);
  });
  it('matches receipt objects by key while retaining later virtual-source edits', () => {
    const source = document(prepareValue({ title: 'before' }).value);
    const owner = createJsonDocument(source, {
      filePath: ['descriptor'],
      value: prepareValue({
        list: { mission: 'entry' },
        descriptor: {},
        text: { content: 'body' },
      }).value,
    });
    owner.replace(['descriptor', 'title'], prepareValue('saved'));
    const captured = owner.capture('preserveStructure');
    owner.replace(['list', 'mission'], prepareValue('later'));
    owner.accept(
      captured,
      document(captured.request.content),
      prepareValue({
        descriptor: { title: 'saved' },
        text: { content: 'body' },
        list: { mission: 'entry' },
      }).value,
    );
    expect(owner.projection).toEqual({ descriptor: { title: 'saved' }, text: { content: 'body' }, list: { mission: 'later' } });
  });
  it('prepares only changed business values while retaining exact untouched source values', () => {
    const input: FileValue = {
      kind: 'object',
      value: [
        ['count', { kind: 'integer', value: '9007199254740993' }],
        ['weight', { kind: 'float', value: '3ff0000000000000' }],
        ['caption', { kind: 'text', value: 'before' }],
      ],
    };
    const owner = createJsonDocument(document(input));
    const prepared: string[][] = [];
    owner.update({ ...(owner.projection as Record<string, string | number>), caption: 'after' }, (value, path) => {
      prepared.push(path);
      return prepareValue(value);
    });
    expect(prepared).toEqual([['caption']]);
    const result = owner.capture('expanded').request;
    expect(result.content.kind === 'object' && result.content.value.slice(0, 2)).toEqual(input.value.slice(0, 2));
    expect(result.target.children?.kind === 'object' && result.target.children.items[0]?.[1].source).toEqual(['count']);
  });
  it('carries nested requested formats into inserted objects', () => {
    const owner = createJsonDocument(document({ kind: 'array', value: [] }, '[]'));
    owner.spliceArray([], 0, 0, [
      {
        value: { kind: 'object', value: [['weight', { kind: 'float', value: '4000000000000000' }]] },
        target: { ...generatedTarget(), children: { kind: 'object', items: [['weight', generatedTarget('float')]] } },
      },
    ]);
    expect(owner.node(['0', 'weight']).output).toBe('float');
  });
  it('restores a baseline node when the edited value is restored', () => {
    const owner = createJsonDocument(document(sample()));
    owner.replace(['title'], prepareValue('after'));
    expect(owner.dirty).toBe(true);
    owner.replace(['title'], prepareValue('before'));
    expect(owner.dirty).toBe(false);
    expect(owner.root).toBe(owner.state.baseline);
  });
  it('keeps the surviving slot and its exact token when a preceding item is removed', () => {
    const value = {
      weaponSlots: [
        { id: 'A', custom: 9007199254740992 },
        { id: 'B', custom: 9007199254740992 },
      ],
    };
    const file = jsonFileFixture(value, '{"weaponSlots":[{"id":"A","custom":9007199254740992},{"id":"B","custom":9007199254740993}]}');
    file.content = {
      kind: 'object',
      value: [
        [
          'weaponSlots',
          {
            kind: 'array',
            value: ['A', 'B'].map((id, i): FileValue => ({
              kind: 'object',
              value: [
                ['id', { kind: 'text', value: id }],
                ['custom', { kind: 'integer', value: i ? '9007199254740993' : '9007199254740992' }],
              ],
            })),
          },
        ],
      ],
    };
    const doc = createJsonDocument(file);
    const survivor = doc.node(['weaponSlots', '1']);
    doc.update({ weaponSlots: value.weaponSlots.slice(1) }, prepareValue);
    expect(doc.prepared(['weaponSlots', '0', 'custom']).value).toEqual({ kind: 'integer', value: '9007199254740993' });
    expect(doc.raw(['weaponSlots', '0', 'custom'])).toBe('9007199254740993');
    expect(doc.node(['weaponSlots', '0'])).toBe(survivor);
    expect(doc.capture('preserveStructure').edits).toEqual([
      { kind: 'arraySplice', path: ['weaponSlots'], index: 0, delete: 1, insert: [] },
    ]);
    doc.update(value, prepareValue);
    expect(doc.node(['weaponSlots', '1'])).toBe(survivor);
    expect(doc.raw(['weaponSlots', '1', 'custom'])).toBe('9007199254740993');
  });
  it('retains disjoint survivors and user edits during a save, including exact array entries', () => {
    const base: { items: Record<string, number>[] } = { items: [{ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }, { e: 5 }] };
    const owner = createJsonDocument(jsonFileFixture(base));
    const items = base.items.filter((_, index) => index % 2 === 1);
    const left = owner.node(['items', '1']),
      right = owner.node(['items', '3']);
    owner.update({ items }, prepareValue);
    expect(owner.node(['items', '0'])).toBe(left);
    expect(owner.node(['items', '1'])).toBe(right);
    const submitted = owner.capture('preserveStructure');
    expect(submitted.edits).toEqual([4, 2, 0].map((index) => ({ kind: 'arraySplice', path: ['items'], index, delete: 1, insert: [] })));
    const expanded: typeof base = { items: [{ x: 6 }, ...items, { y: 7 }] };
    owner.update(expanded, prepareValue);
    owner.accept(submitted, jsonFileFixture({ items }));
    expect(owner.raw(['items', '1'])).toBe('{"b":2}');
    expect(owner.raw(['items', '2'])).toBe('{"d":4}');
    expect(owner.capture('preserveStructure').edits.map((edit) => edit.kind)).toEqual(['arraySplice', 'arraySplice']);
    owner.undo();
    expect(owner.dirty).toBe(false);
    owner.undo();
    expect(owner.projection).toEqual(base);
    owner.redo();
    expect(owner.dirty).toBe(false);
  });
  it('prepares the edited contents when a resized array is not a subsequence', () => {
    const doc = createJsonDocument(jsonFileFixture({ items: [{ a: 1 }, { a: 2 }] }));
    const desired = { items: [{ a: 3 }] };
    doc.update(desired, prepareValue);
    expect(doc.projection).toEqual(desired);
    doc.update({ items: [{ a: 4 }, { a: 5 }] }, prepareValue);
    expect(doc.projection).toEqual({ items: [{ a: 4 }, { a: 5 }] });
  });
  it('follows saved object membership and order through local additions, deletions and history', () => {
    const doc = createJsonDocument(jsonFileFixture({ data: { a: 10, b: 20, c: 30, d: 4 }, i: 0 }));
    const capture = doc.capture('preserveStructure');
    doc.update({ data: { a: 10, b: 21, c: 30, mine: 'new' }, i: 0 }, prepareValue);
    const file = { i: 1, data: { c: 35, incoming: 9, b: 22, d: 4 } };
    doc.accept(capture, jsonFileFixture(file));
    expect(doc.projection).toEqual({ i: 1, data: { c: 35, incoming: 9, b: 21, mine: 'new' } });
    expect(Object.keys(doc.projection as object)).toEqual(['i', 'data']);
    expect(Object.keys((doc.projection as { data: object }).data)).toEqual(['c', 'incoming', 'b', 'mine']);
    expect(doc.raw(['data', 'incoming'])).toBe('9');
    const later = doc.capture('preserveStructure');
    doc.undo();
    expect(doc.projection).toEqual(file);
    expect(doc.dirty).toBe(false);
    doc.redo();
    expect(doc.capture('preserveStructure')).toEqual(later);
  });
  it('keeps explicit order and locally restored fields when a peer removes them and adds a key', () => {
    const doc = createJsonDocument(jsonFileFixture({ a: 1, b: 2, c: 3 }));
    const capture = doc.capture('preserveStructure');
    doc.beginAction();
    doc.reorder([], [2, 1, 0]);
    doc.replace(['b'], prepareValue(7));
    doc.endAction();
    doc.accept(capture, jsonFileFixture({ a: 10, extra: 9, c: 30 }));
    expect(Object.entries(doc.projection as object)).toEqual([
      ['c', 30],
      ['b', 7],
      ['a', 10],
      ['extra', 9],
    ]);
    expect(doc.raw(['b'])).toBeNull();
    expect(doc.raw(['c'])).toBe('30');
    doc.undo();
    expect(doc.dirty).toBe(false);
    expect(doc.projection).toEqual({ a: 10, extra: 9, c: 30 });
  });
  it('does not create a second undo step for repeated projections while dirty', () => {
    const doc = createJsonDocument(jsonFileFixture({ name: 'base', slots: [1, 2] }));
    const edit = { name: 'local', slots: [2] };
    doc.update(edit, prepareValue);
    const head = doc.root;
    doc.update({ ...edit, slots: [...edit.slots] }, prepareValue);
    expect(doc.root).toBe(head);
    expect(doc.history.undoStack).toHaveLength(1);
    doc.undo();
    expect(doc.dirty).toBe(false);
    doc.redo();
    expect(doc.root).toBe(head);
  });
  it('groups in-progress exact edits across a saved receipt without trimming earlier actions', () => {
    const initial = jsonFileFixture({ name: 'A', slots: [1, 2, 3] });
    const doc = createJsonDocument(initial, { historyLimit: 2 });
    doc.update({ name: 'B', slots: [1, 2, 3] }, prepareValue);
    const captured = doc.capture('preserveStructure');
    doc.beginAction();
    doc.spliceArray(['slots'], 0, 1, []);
    doc.beginAction();
    for (const name of ['C', 'D', 'E']) doc.update({ name, slots: [2, 3] }, prepareValue);
    doc.accept(captured, jsonFileFixture({ name: 'B', slots: [1, 2, 3] }));
    doc.update({ name: 'F', slots: [2, 3] }, prepareValue);
    doc.endAction();
    expect(doc.history.undoStack).toHaveLength(2);
    doc.undo();
    expect(doc.dirty).toBe(false);
    expect(doc.capture('preserveStructure').edits).toEqual([]);
    doc.undo();
    expect(doc.projection).toEqual({ name: 'A', slots: [1, 2, 3] });
    doc.redo();
    doc.beginAction();
    doc.update({ name: 'temporary', slots: [1, 2, 3] }, prepareValue);
    doc.update({ name: 'B', slots: [1, 2, 3] }, prepareValue);
    doc.endAction();
    doc.redo();
    expect(doc.projection).toEqual({ name: 'F', slots: [2, 3] });
    doc.beginAction();
    doc.replace(['name'], prepareValue('discard'));
    doc.reload(initial);
    doc.endAction();
    expect(doc.history.undoStack).toHaveLength(0);
    expect(doc.history.redoStack).toHaveLength(0);
    expect(doc.dirty).toBe(false);
  });
  it('keeps distinct identities for equal array values', () => {
    const owner = createJsonDocument(document(sample()));
    const first = owner.node(['items', '0']).id,
      second = owner.node(['items', '1']).id;
    owner.reorder(['items'], [1, 0]);
    expect(owner.node(['items', '0']).id).toBe(second);
    expect(owner.node(['items', '1']).id).toBe(first);
    const capture = owner.capture('preserveStructure');
    expect(capture.edits).toEqual([{ kind: 'reorder', path: ['items'], order: [1, 0] }]);
    expect(capture.request.target.children?.kind).toBe('object');
    expect(owner.dirty).toBe(true);
    owner.undo();
    expect(owner.dirty).toBe(false);
    owner.redo();
    expect(owner.dirty).toBe(true);
  });
  it('applies edits made during saving to the actual result', () => {
    const owner = createJsonDocument(document(sample()));
    owner.replace(['title'], prepareValue('saved'));
    const captured = owner.capture('preserveStructure');
    owner.replace(['title'], prepareValue('later'));
    owner.accept(captured, document(captured.request.content, '{title:"saved",items:[1.0,1.0]}'));
    expect(owner.dirty).toBe(true);
    expect(owner.node(['title']).content).toEqual({ kind: 'text', value: 'later' });
    owner.undo();
    expect(owner.dirty).toBe(false);
  });
  it('retains exact integers and UTF-16 values across unrelated edits', () => {
    const input: FileValue = {
      kind: 'object',
      value: [
        ['large', { kind: 'integer', value: '9007199254740993' }],
        ['unit', { kind: 'text', value: [0xd800] }],
        ['title', { kind: 'text', value: 'before' }],
      ],
    };
    const owner = createJsonDocument(document(input));
    owner.replace(['title'], prepareValue('after'));
    const request = owner.capture('expanded').request;
    expect(request.content.kind === 'object' && request.content.value.slice(0, 2)).toEqual(input.value.slice(0, 2));
  });
  it('accepts explicit numeric formats independently of a plain number projection', () => {
    const owner = createJsonDocument(document(sample()));
    owner.replace(['title'], { value: { kind: 'float', value: '4000000000000000' }, target: generatedTarget('float') });
    expect(owner.node(['title']).output).toBe('float');
  });
  it('identifies the removed duplicate by its position', () => {
    const owner = createJsonDocument(document(sample()));
    owner.spliceArray(['items'], 1, 1, []);
    expect(owner.capture('preserveStructure').edits).toEqual([{ kind: 'arraySplice', path: ['items'], index: 1, delete: 1, insert: [] }]);
  });
  it('keeps virtual sidecars out of the file request and retains later sidecar edits', () => {
    const source = document(sample());
    const value = prepareValue({ descriptor: {}, text: { content: 'before' }, list: { mission: 'entry' } }).value;
    const owner = createJsonDocument(source, { value, filePath: ['descriptor'] });
    owner.replace(['descriptor', 'title'], prepareValue('saved'));
    const capture = owner.capture('preserveStructure');
    expect(capture.edits[0]?.path).toEqual(['title']);
    expect(capture.request.content.kind).toBe('object');
    owner.replace(['text', 'content'], prepareValue('later'));
    owner.accept(capture, document(capture.request.content));
    expect(owner.node(['text', 'content']).content).toEqual({ kind: 'text', value: 'later' });
    expect(owner.node(['list', 'mission']).content).toEqual({ kind: 'text', value: 'entry' });
    expect(owner.dirty).toBe(true);
  });
  it('records a multi-field edit as one undo step', () => {
    const owner = createJsonDocument(document(sample()));
    owner.applyAll([
      { kind: 'replace', path: ['title'], value: prepareValue('after') },
      { kind: 'arraySplice', path: ['items'], index: 1, delete: 1, insert: [] },
    ]);
    expect(owner.history.undoStack).toHaveLength(1);
    owner.undo();
    expect(owner.dirty).toBe(false);
  });
});
