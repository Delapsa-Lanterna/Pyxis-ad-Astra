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
