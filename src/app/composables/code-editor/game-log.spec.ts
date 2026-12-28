import { describe, it, expect } from 'vitest';
import { acceptLogChunk, decodeLog, stackFrame, filterGameLog } from './game-log';
import type { GameLogChunk } from '@/shared/types';
const raw = [
  [
    'gb18030',
    'MSAgICBbbWFpbl0gRVJST1IgYWxwaGEuRW50cnkgIC0g0d3KvrnK1c8NCmphdmEubGFuZy5JbGxlZ2FsU3RhdGVFeGNlcHRpb246INHp1qS3osnkxvcNCglhdCBhbHBoYS5FbnRyeS5ydW4oRW50cnkuamF2YTo0KQ0KCWF0IGFscGhhLkVudHJ5Lm1haW4oRW50cnkuamF2YTo2KQ0K',
  ],
  [
    'utf-8',
    'MSAgICBbbWFpbl0gRVJST1IgYWxwaGEuRW50cnkgIC0g5ryU56S65pWF6ZqcDQpqYXZhLmxhbmcuSWxsZWdhbFN0YXRlRXhjZXB0aW9uOiDpqozor4Hlj5HlsITlmagNCglhdCBhbHBoYS5FbnRyeS5ydW4oRW50cnkuamF2YTo0KQ0KCWF0IGFscGhhLkVudHJ5Lm1haW4oRW50cnkuamF2YTo2KQ0K',
  ],
] as const;
const chunk = (offset: number, data: string, append = false, start = 0, clippedLine = false): GameLogChunk => ({
  path: 'starsector.log',
  cursor: { offset, fingerprint: String(offset) },
  bytesBase64: btoa(data),
  start,
  append,
  clippedLine,
});

describe('bounded game log', () => {
  it.each(raw)('keeps split characters in %s across every byte boundary', (encoding, bytes) => {
    const binary = atob(bytes);
    const expected =
      '1    [main] ERROR alpha.Entry  - 演示故障\r\njava.lang.IllegalStateException: 验证发射器\r\n\tat alpha.Entry.run(Entry.java:4)\r\n\tat alpha.Entry.main(Entry.java:6)\r\n';
    for (let at = 0; at <= binary.length; at++) {
      const first = acceptLogChunk(undefined, chunk(at, binary.slice(0, at)));
      expect(decodeLog(first, encoding).problem).toBe('');
      const next = acceptLogChunk(first, chunk(binary.length, binary.slice(at), true));
      expect(decodeLog(next, encoding)).toEqual({ text: expected, problem: '' });
    }
  });
  it('reuses unchanged tails, clips at a line boundary and replaces rotated files', () => {
    let state = acceptLogChunk(undefined, chunk(5, '12345'));
    expect(acceptLogChunk(state, chunk(5, '', true))).toBe(state);
    state = acceptLogChunk(state, chunk(10, '\nnew\n', true, 2, true));
    expect(state.bytes.length).toBe(8);
    expect(decodeLog(state, 'utf-8').text).toBe('new\n');
    state = acceptLogChunk(state, chunk(11, 'a', false, 10, true));
    const clipped = decodeLog(state, 'utf-8');
    expect(clipped.problem).toContain('长行');
    expect(clipped.problem).toContain('下一行');
    expect(clipped.text).toBe('');
    state = acceptLogChunk(state, chunk(15, '\nok\n', true, 10, true));
    expect(decodeLog(state, 'utf-8')).toEqual({ text: 'ok\n', problem: '' });
    state = acceptLogChunk(state, chunk(4, 'next'));
    expect(decodeLog(state, 'utf-8').text).toBe('next');
    state = acceptLogChunk(state, { ...chunk(0, ''), cursor: null });
    expect(state.cursor).toBeNull();
    expect(state.bytes).toHaveLength(0);
    const legacy = acceptLogChunk(undefined, chunk(159, atob(raw[0][1])));
    expect(decodeLog(legacy, 'utf-8').problem).toContain('切换日志编码');
    expect(decodeLog(legacy, 'gb18030').text).toContain('演示故障');
  });
  it('keeps complete error chains and distinguishes the same class basename in different packages', () => {
    const own = '200 [main] ERROR engine.Main  - fault\nCaused by: java.lang.Exception\n\tat p.sub.Outer$1.go(Outer.java:9)\n';
    const other = '215 [other] INFO q.Outer - ok\n';
    const sibling = '250 [worker [1]] WARN p.sub.Neighbor - sample\n';
    const plain = 'DEBUG p.sub.Outer - value\n';
    const extra = 'INFO sub.Outer - different\n';
    const all = other + own + sibling + plain + extra;
    const index = { longest: 11, types: new Set(['p.sub.Outer']), packages: new Set(['p.sub']) };
    expect(filterGameLog(all, '', 'type', index, false)).toBe(own + plain);
    expect(filterGameLog(all, '', 'package', index, false)).toBe(own + sibling + plain);
    expect(filterGameLog(all, 'OUTER.JAVA', 'all', index, true)).toBe(own);
    expect(filterGameLog(all, '', 'all', index, false)).toBe(all);
    expect(filterGameLog(other, '', 'all', index, true)).toBe('');
    expect(
      filterGameLog('ERROR x.Top$Name$2 - timeout', '', 'type', { longest: 11, types: new Set(['x.Top$Name']), packages: new Set() }, true),
    ).toContain('timeout');
  });
  it.each([
    ['\tat alpha.Entry.run(Entry.java:4)', 'alpha.Entry', 'Entry.java', 4],
    ['at app//test.Outer$Inner.call(Outer.java:28)', 'test.Outer', 'Outer.java', 28],
    ['at loader/mod@1.0/p.Top$Type$1.run(Top$Type.java:5)', 'p.Top$Type', 'Top$Type.java', 5],
    ['at 海图.脚本.<init>(脚本.java:14)', '海图.脚本', '脚本.java', 14],
    ['at Hidden.lambda$apply$0(Source.java:19)', 'Hidden', 'Source.java', 19],
  ] as const)('finds the navigable position in %s', (text, name, sourceName, line) => {
    const position = stackFrame(text)!;
    expect(position).toMatchObject({ name, sourceName, line });
    expect(text.slice(position.from, position.to)).toBe(text.split('at ')[1]);
  });
  it.each([
    'at p.C.m(Unknown Source)',
    'at p.C.m(Native Method)',
    'at p.C.m(../C.java:2)',
    'at p.C.m(C.java:0)',
    'at p.C.m(C.java:9999999999999999999999)',
    'at broken(C.java:2)',
    'cat p.C.m(C.java:3)',
  ])('ignores unverified stack text %s', (text) => expect(stackFrame(text)).toBeUndefined());
});
