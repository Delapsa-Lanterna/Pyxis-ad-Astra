import { describe, expect, it } from 'vitest';
import { inspectBrowserDraft } from './inspection';

describe('code draft inspection', () => {
  it('maps physical cells to raw editor offsets across quoted newlines and duplicate columns', () => {
    const text = '\ufeffid,p,p\r\n#hidden,x\r\n\r\n"#🚀","中文,\r\n行",end,more\r\nshort';
    const inspected = inspectBrowserDraft('csv', text);
    expect(inspected.kind).toBe('csv');
    if (inspected.kind !== 'csv') throw Error(inspected.kind);
    expect(inspected.header).toEqual(['id', 'p', 'p']);
    expect(inspected.rows.map((row) => row.values)).toEqual([['#hidden', 'x'], [], ['#🚀', '中文,\n行', 'end', 'more'], ['short']]);
    expect(inspected.rows.map((row) => row.comment)).toEqual([true, false, false, false]);
    const { start, ends } = inspected.rows[2]!;
    expect(text.slice(start, ends[0])).toBe('"#🚀"');
    expect(text.slice(ends[0]! + 1, ends[1])).toBe('"中文,\r\n行"');
    expect(inspectBrowserDraft('csv', 'id,p\r\n🚀,"bad')).toMatchObject({ kind: 'problem', offset: 9 });
  });
  it('keeps standard JSON sample spelling and marks the preview parser on unsupported syntax', () => {
    const source = '{\r\n "名":"🚀", "script": "a.B$Type" }';
    const result = inspectBrowserDraft('json', '\ufeff' + source);
    expect(result).toMatchObject({ kind: 'json', file: { source } });
    expect(inspectBrowserDraft('json', '{a:true}')).toMatchObject({ kind: 'problem', diagnostic: { code: 'preview.json' } });
  });
});
