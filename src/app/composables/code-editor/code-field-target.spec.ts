import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';
import { CompletionContext } from '@codemirror/autocomplete';
import { fieldLink } from './code-field-extensions';
import { fieldOptions } from './code-field-completion';
import { it, expect, vi } from 'vitest';
import { readTextContent } from '@/shared/runtime/text-content';
import { inspectBrowserDraft } from '@/test/browser/inspection';
import { codeJsonFields } from './code-json-fields';
import { codeCsvFields } from './code-csv-fields';
import { fieldTarget } from './code-field-target';
import type { FieldDocument } from './use-code-language';

vi.mock('@/services/code-editor.service', () => ({
  inspectCodeDocument: async (format: string, text: string) => inspectBrowserDraft(format, text),
}));
async function target(source: string, relative = 'sample.wpn') {
  const text = source.replace('|', '');
  const pos = readTextContent(source).text.toString().indexOf('|');
  const content = readTextContent(text);
  const format = relative.endsWith('.csv') ? 'csv' : 'json';
  const result = inspectBrowserDraft(format, text);
  const fields =
    result.kind === 'csv'
      ? codeCsvFields(result, text, relative, [['hullmods', 'hull.csv']])
      : result.kind === 'json'
        ? codeJsonFields(result.file, text, relative)
        : undefined;
  const doc = { relative, text, content, fields, format } as FieldDocument;
  const match = await fieldTarget(doc, pos);
  function accept(value: string) {
    const { from, to, encode, fields } = match!;
    const { insert, anchor, head } = encode(
      value,
      fields?.find((field) => field.key === value),
    );
    const rendered = content.text.sliceString(0, from) + insert + content.text.sliceString(to);
    return { rendered, selection: insert.slice(anchor, head ?? anchor), cursor: from + anchor };
  }
  return { match, accept };
}
it.each(['{"spe|"}', '{spe|}', '{  | }', '{"spe|}'])('inserts a missing key with an editable default in %s', async (source) => {
  const { match, accept } = await target(source);
  expect(match?.fields?.map((f) => f.key)).toContain('specClass');
  const { rendered, cursor } = accept('specClass');
  expect(JSON.parse(rendered)).toEqual({ specClass: '' });
  expect(rendered.slice(cursor - 1, cursor + 1)).toBe('""');
});
it('inserts missing separators on either side of the cursor and never inside a property', async () => {
  for (const source of ['{ | "id":"枪"}', '{"id":"枪" | }', '{"id":"枪", | "size":"LARGE"}', '{"id":"枪" | ,"size":"LARGE"}']) {
    const { match, accept } = await target(source);
    expect(match?.omit?.has('id')).toBe(true);
    const { rendered } = accept('specClass');
    expect(JSON.parse(rendered)).toMatchObject({ id: '枪', specClass: '' });
  }
  expect((await target('{"id" : | "ship"}')).match).toBeUndefined();
  expect((await target('{"id":"枪",\n# "abc|":1\n"size":"LARGE"}')).match).toBeUndefined();
});
it('changes the whole key or value preserving neighboring fields, escapes, mixed endings and UTF-16 positions', async () => {
  const name = await target('\ufeff{\r\n"id":"星🪐",\n"ty|pe": "BEAM"\r}');
  expect(name.match?.prefix).toBe('ty');
  expect(JSON.parse(name.accept('size').rendered.slice(1))).toEqual({ id: '星🪐', size: 'BEAM' });
  const value = await target('{"id":"星🪐",\r\n"size":"L|ARGE"}');
  expect(value.match).toMatchObject({ prefix: 'L', field: { key: 'size' } });
  expect(value.accept('SMALL').rendered).toBe('{"id":"星🪐",\n"size":"SMALL"}');
  const changed = await target('{"turretSprite":"graphics/a|b"}');
  const result = changed.accept('graphics/a"星.png');
  expect(JSON.parse(result.rendered)).toEqual({ turretSprite: 'graphics/a"星.png' });
  expect(result.rendered[result.cursor]).toBe('"');
});
it('recovers a missing value via the same configuration parser, without publishing the temporary marker', async () => {
  for (const source of ['{"goalVariant":|}', '{"goalVariant":fa|}', '{"goalVariant":"f|"}']) {
    const { match, accept } = await target(source, 'sample.variant');
    expect(match?.field?.type).toBe('boolean');
    expect(accept('false').rendered).toBe('{"goalVariant":false}');
  }
});
it('completes dictionary keys, nested entries and array values while keeping physical assignments distinct', async () => {
  const slot = await target('{"weaponGroups":[{"weapons":{"A":"gun", "B|"}}]}', 'sample.variant');
  expect(slot.match?.field?.source).toBe('hull:weaponSlots');
  expect(slot.match?.omit).toEqual(new Set(['A']));
  expect(JSON.parse(slot.accept('B').rendered)).toEqual({ weaponGroups: [{ weapons: { A: 'gun', B: '' } }] });
  const module = await target('{"modules":[{ | }]}', 'sample.variant');
  expect(module.match?.field?.source).toBe('hull:moduleSlots');
  const wing = await target('{"wings":["one" | ]}', 'sample.variant');
  expect(wing.match?.field?.source).toBe('csv:wings.id');
  expect(JSON.parse(wing.accept('two').rendered)).toEqual({ wings: ['one', 'two'] });
});
it('uses game quoting for a full CSV value and skips comments, duplicate and unknown columns', async () => {
  const csv = await target('id,script\r\na,"demo.Cl|ass"', 'hull.csv');
  expect(csv.match).toMatchObject({ prefix: 'demo.Cl', field: { script: true } });
  expect(csv.accept('demo.A,"B"').rendered).toBe('id,script\na,"demo.A,""B"""');
  expect((await target('id,sc|\na,', 'hull.csv')).match?.fields?.some((c) => c.key === 'script')).toBe(true);
  for (const text of ['id,script\n#comment,demo|', 'id,script,script\na,b|,c'])
    expect((await target(text, 'hull.csv')).match).toBeUndefined();
  expect((await target('id,script\na,b|', 'other.csv')).match).toBeUndefined();
});

it('edits only the tag under the cursor and preserves commas, quotes, order, spaces and suffixes', async () => {
  const tags = await target('id,tags\r\nship,"no_drop,   dam|ageold ,  dmod"', 'hull.csv');
  expect(tags.match?.prefix).toBe('dam');
  expect(tags.match?.omit).toEqual(new Set(['no_drop', 'dmod']));
  const result = tags.accept('damage');
  expect(result.rendered).toBe('id,tags\nship,"no_drop,   damage ,  dmod"');
  expect(result.rendered.slice(result.cursor)).toBe(' ,  dmod"');
  const empty = await target('id,tags\na,"one, |, two"', 'hull.csv');
  expect(empty.accept('three').rendered).toBe('id,tags\na,"one, three, two"');
});
// Keep the fixed bilingual names in completion details. The raw key is what belongs on disk.
it.each([
  ['ta', 'tags', 'Tags 标签 · 多选'],
  ['addHi', 'addHints', '添加 Hints 提示 · 文字列表'],
  ['removeHi', 'removeHints', '移除 Hints 提示 · 文字列表'],
])('shows the exact name for skin field %s without renaming the key', async (start, key, label) => {
  const source = '{"' + start + '|"}';
  const { match, accept } = await target(source, 'sample.skin');
  const context = new CompletionContext(EditorState.create({ doc: source.replace('|', '') }), source.indexOf('|'), true);
  const option = fieldOptions(context, match!, false, () => true)!.options.find((item) => item.label === key)!;
  expect(option.detail).toBe(label);
  expect(option.info).toEqual(expect.stringContaining(label));
  expect(Object.keys(JSON.parse(accept(key).rendered))).toEqual([key]);
});
it('ranks schema keys by typed prefix and inserts the value placeholder in one undoable transaction', async () => {
  const source = '{"id":"a", "spe|"}';
  const { match } = await target(source);
  const state = EditorState.create({ doc: source.replace('|', ''), extensions: [history()] });
  const view = new EditorView({ state });
  try {
    const context = new CompletionContext(state, source.indexOf('|'), true);
    let live = false;
    const result = fieldOptions(context, match!, false, () => live)!;
    const selected = result.options[0]!;
    expect(selected).toMatchObject({ label: 'specClass', type: 'property', detail: '规格类型 · 选项 · 必填' });
    if (typeof selected.apply !== 'function') throw Error('missing completion');
    selected.apply(view, selected, result.from, result.to!);
    expect(view.state.doc).toBe(state.doc);
    live = true;
    selected.apply(view, selected, result.from, result.to!);
    expect(view.state.doc.toString()).toBe('{"id":"a", "specClass": ""}');
    expect(view.state.selection.main.head).toBe(view.state.doc.length - 2);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source.replace('|', ''));
  } finally {
    view.destroy();
  }
});
it('joins localized fixed choices, dynamic values and slot lists without suggesting repeated keys', async () => {
  const context = new CompletionContext(EditorState.create(), 0, true);
  const options = async (source: string, path?: string) => {
    const { match } = await target(source, path);
    return fieldOptions(
      context,
      match!,
      path === 'hull.csv',
      () => true,
      {
        weapons: [
          { value: 'A', label: '左' },
          { value: 'B', label: '右' },
        ],
        all: [],
        modules: [],
        builtIn: [],
      },
      [
        { value: 'test', label: 'Test' },
        { value: 'test', label: 'Overridden' },
      ],
    )?.options;
  };
  const fixed = await options('{"size":"SM|"}');
  expect(fixed?.[0]?.label).toBe('SMALL');
  expect(fixed?.[0]?.detail).toContain('小');
  const boolean = await options('id,hidden\na,|', 'hull.csv');
  expect(boolean?.map((x) => x.label)).toEqual(['TRUE', 'FALSE']);
  const slots = await options('{"weaponGroups":[{"weapons":{"A":"gun", "B|"}}]}', 'sample.variant');
  expect(slots?.map((x) => x.label)).toEqual(['B']);
  const list = await options('id,tags\na,"damage, tes|"', 'hull.csv');
  expect(list?.map((x) => x.label)).toEqual(['test']);
});

it('navigates only script and game values, leaving headers, ordinary keys and shadowed physical cells alone', () => {
  const text = '{"everyFrameEffect":"demo.Lamp","turretSprite":"graphics/a.png"}';
  const result = inspectBrowserDraft('json', text);
  if (result.kind !== 'json') throw Error('expected JSON');
  const fields = codeJsonFields(result.file, text, 'sample.wpn');
  expect(fieldLink(fields.locate(text.indexOf('every')))).toBeUndefined();
  expect(fieldLink(fields.locate(text.indexOf('Lamp')))).toEqual({ target: 'java', value: 'demo.Lamp' });
  expect(fieldLink(fields.locate(text.indexOf('a.png')))).toEqual({ target: 'texture', value: 'graphics/a.png' });
  const cells = 'id,script,script\r\na,demo.First,demo.Last';
  const data = inspectBrowserDraft('csv', cells);
  if (data.kind !== 'csv') throw Error('expected CSV');
  const parsed = codeCsvFields(data, cells, 'h.csv', [['hullmods', 'h.csv']]);
  for (const name of ['script', 'First']) expect(fieldLink(parsed.locate(cells.indexOf(name)))).toBeUndefined();
  expect(fieldLink(parsed.locate(cells.indexOf('Last')))).toEqual({ target: 'java', value: 'demo.Last' });
});
