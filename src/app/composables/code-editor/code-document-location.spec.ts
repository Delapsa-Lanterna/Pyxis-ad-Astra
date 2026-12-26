import { expect, it, vi } from 'vitest';
import { inspectBrowserDraft } from '@/test/browser/inspection';
import { readTextContent } from '@/shared/runtime/text-content';
import { queryEntityRecords } from '@/services/entity-query.service';
import { MISC_CONFIG_DEFINITIONS } from '@/domain/misc-config';
import type { CodeEditorSources, EntityRecord } from '@/shared/types';
import { codeCsvFields } from './code-csv-fields';
import { codeJsonFields } from './code-json-fields';
import { codeDocumentLocation, structuredEditorLabel } from './code-document-location';

vi.mock('@/services/entity-query.service', () => ({ queryEntityRecords: vi.fn() }));
const query = vi.mocked(queryEntityRecords);
const table = 'data/hullmods/hull_mods.csv';
function doc(relative: string, text: string, sessionId: string | null = 'own') {
  const local = { modRoot: 'M:/own', sessionId: 'own', readOnly: false, label: 'Project' };
  const root = sessionId === 'own' ? local : { modRoot: 'M:/source', sessionId, readOnly: true, label: 'Source' };
  const sources: CodeEditorSources = {
    tables: [['hullmods', table]],
    coreRoot: 'M:/source',
    fileRoots: root === local ? [local] : [local, root],
    compositionRoots: [],
    analysisRoots: [],
    sources: [],
    revision: 1,
  };
  const format = relative.endsWith('.csv') ? ('csv' as const) : ('json' as const);
  const parsed = inspectBrowserDraft(format, text);
  if (parsed.kind === 'problem') throw new Error(parsed.diagnostic.message);
  const fields =
    parsed.kind === 'csv' ? codeCsvFields(parsed, text, relative, sources.tables) : codeJsonFields(parsed.file, text, relative);
  return {
    file: root.modRoot + '/' + relative,
    readOnly: root.readOnly,
    root,
    sources,
    format,
    relative,
    text,
    content: readTextContent(text),
    fields,
  };
}
it('addresses exact source files without leaking schema wrappers or splitting literal dictionary keys', async () => {
  const input = '{"plugins":{"a.b":"hello"}}';
  for (const item of MISC_CONFIG_DEFINITIONS) {
    const location = codeDocumentLocation(doc(item.path, input), input.indexOf('plugins'));
    expect(await location.resolve()).toEqual({ kind: 'miscConfig', file: item.kind });
  }
  const settings = codeDocumentLocation(doc('data/config/settings.json', input), input.indexOf('hello'));
  expect(settings.field).toBe('file.plugins["a.b"]');
  const strings = '{"Group.A":{"line.1":"text"}}';
  expect(codeDocumentLocation(doc('data/strings/strings.json', strings), strings.indexOf('text')).field).toBe('file["Group.A"]["line.1"]');
  const mod = codeDocumentLocation(doc('mod_info.json', '{"modPlugin":"a"}'), 3);
  expect(mod.field).toBe('file.modPlugin');
  expect(await mod.resolve()).toEqual({ kind: 'modInfo' });
  const mission = codeDocumentLocation(doc('data/missions/sample/descriptor.json', '{"title":"a"}'), 3);
  expect(mission.field).toBe('descriptor.title');
  expect(await mission.resolve()).toEqual({ kind: 'mission', id: 'sample' });
  for (const file of ['sample.json', 'sample.skill', 'other.csv', 'test/data/config/settings.json'])
    expect(structuredEditorLabel(doc(file, file.endsWith('.csv') ? 'id\na' : '{}'))).toBeUndefined();
});
it.each(['own', 'ref', null])('resolves the same physical spec under source %s', async (source) => {
  const relPath = 'data/weapons/alpha.wpn';
  const item = { kind: 'file', id: 'a', entityKind: 'weapon', relPath, name: 'x', data: {} } as const;
  const text = '{"id":"a","beamEffect":"effect"}';
  const config = doc('data\\weapons\\ALPHA.wpn', text, source);
  const position = codeDocumentLocation(config, text.indexOf('effect'));
  expect(position.field).toBe('beamEffect');
  query.mockResolvedValueOnce([{ ...item, relPath: 'other.wpn' }, item]);
  expect(await position.resolve()).toEqual({ kind: 'file', entityKind: 'weapon', relPath, id: 'a' });
  expect(query).toHaveBeenLastCalledWith(source ?? 'own', { id: 'a', core: source === null, tables: {}, files: { weapon: [] } });
  query.mockResolvedValueOnce([{ ...item, relPath: 'elsewhere.wpn' }]);
  await expect(position.resolve()).rejects.toThrow('路径');
});
it('chooses duplicate IDs in physical business row order, rejects changes and excludes shadowed columns', async () => {
  const text = 'id,script,script\r\nx,a,old\r\n#x,b,ignored\r\ny,a,b\r\nx,c,"second\r\nline"';
  const config = doc(table, text, null);
  const row = (rowKey: string, script: string): EntityRecord => ({
    kind: 'table',
    id: 'x',
    name: '',
    table: 'hullmods',
    rowKey,
    data: { script },
  });
  const first = row('one', 'old'),
    second = row('two', 'second\nline');
  const target = codeDocumentLocation(config, text.indexOf('line'));
  expect(target.field).toBe('script');
  query.mockResolvedValueOnce([first, second]);
  expect(await target.resolve()).toEqual({ kind: 'table', table: 'hullmods', rowKey: 'two', id: 'x' });
  expect(query).toHaveBeenLastCalledWith('own', { id: 'x', core: true, tables: { hullmods: ['script'] }, files: {} });
  for (const entries of [[first], [first, row('other', 'later')], [second, first]]) {
    query.mockResolvedValueOnce(entries);
    await expect(target.resolve()).rejects.toThrow('已变化');
  }
  expect(() => codeDocumentLocation(config, text.indexOf('c,"second'))).toThrow('同名列');
  for (const entry of ['script', 'ignored']) expect(() => codeDocumentLocation(config, text.indexOf(entry))).toThrow('数据行');
});
