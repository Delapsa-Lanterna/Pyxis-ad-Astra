import { it, expect, vi } from 'vitest';
import { readTextContent } from '@/shared/runtime/text-document';
import { checkGameReferences, type GameCheck } from './use-game-problems';
import type { GameCatalog } from './code-game-catalog';

function input(...checks: Omit<GameCheck, 'range'>[]) {
  let raw = '// 星🪐';
  const references = checks.map((item) => {
    raw += '\r\n  "' + item.value + '"';
    return { ...item, range: { start: raw.length - item.value.length - 1, end: raw.length - 1 } };
  });
  return { file: 'M:/mod/data/variants/Test.variant', version: 2, content: readTextContent(raw), references };
}
const empty: GameCatalog = { choices: new Map(), problems: [], sessionId: 'mod', complete: true };
it('groups lookups by category and folder, reports exact ranges and skips empty or unsupported checks', async () => {
  const doc = input(
    { target: 'weapon', value: 'unknown' },
    { target: 'weapon', value: 'ok' },
    { target: 'variant', value: 'missing' },
    { target: 'texture', value: 'graphics/a.png' },
    { target: 'texture', value: 'graphics/b.jpg' },
    { target: 'texture', value: 'graphics/c.other' },
    { target: 'ship', value: '' },
    { target: 'texture', value: '../test.png' },
  );
  const read = vi.fn(async () => ({ ...empty, unlisted: new Set(['ok']) }));
  const issues = await checkGameReferences(doc, read, () => true);
  expect(read).toHaveBeenCalledTimes(3);
  expect(issues.map((i) => [i.line, i.column, i.severity])).toEqual([
    [2, 4, 'warning'],
    [4, 4, 'warning'],
    [5, 4, 'warning'],
    [6, 4, 'warning'],
  ]);
  expect(issues[0]).toMatchObject({ ...doc.references[0]!.range, message: '当前来源中找不到武器 · unknown' });
  expect(issues[1]!.message).toContain('找不到装配 · missing');
  expect(issues[2]!.message).toContain('graphics/a.png');
});
it('keeps unverified, incomplete, and failed lookups distinct from confirmed misses', async () => {
  const doc = input({ target: 'system', value: 's' });
  expect(
    await checkGameReferences(
      doc,
      async () => undefined,
      () => true,
    ),
  ).toEqual([]);
  expect(
    await checkGameReferences(
      doc,
      async () => ({ ...empty, complete: false }),
      () => true,
    ),
  ).toEqual([]);
  const issues = await checkGameReferences(
    doc,
    async () => ({ ...empty, complete: false, problems: ['syntax'] }),
    () => true,
  );
  expect(issues[0]).toMatchObject({ severity: 'info', message: expect.stringContaining('syntax') });
  expect(
    (
      await checkGameReferences(
        doc,
        async () => {
          throw Error('bad source');
        },
        () => true,
      )
    )[0],
  ).toMatchObject({ severity: 'info', message: expect.stringContaining('bad source') });
});
it('distinguishes a closed project from an unknown weapon and keeps the affected range', async () => {
  const doc = input({ target: 'weapon', value: 'small' });
  const error = { code: 'session.unknown', message: 'unknown project session: abc', location: null };
  const issues = await checkGameReferences(
    doc,
    () => Promise.reject(error),
    () => true,
  );
  expect(issues).toMatchObject([{ ...doc.references[0]!.range, severity: 'info', message: expect.stringMatching(/检查失败.*项目.*关闭/) }]);
  expect(issues[0]!.message).not.toContain('abc');
});
it('starts at most two groups and drops results and queued reads after input', async () => {
  let active = true;
  const doc = input(...Array.from({ length: 14 }, (_, i) => ({ target: 'texture' as const, value: 'graphics/' + i + '/a.png' })));
  const read = vi.fn(async () => empty);
  const check = checkGameReferences(doc, read, () => active);
  active = false;
  expect(await check).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('checks projectile references in one directory read and reports only missing configuration IDs', async () => {
  const owner = { sessionId: 'mod', modRoot: 'M:/mod', label: 'Mod', readOnly: false };
  const choices: GameCatalog['choices'] = new Map();
  for (const [id, specClass] of [
    ['missile', 'missile'],
    ['shot', 'projectile'],
    ['unknown', ''],
  ] as const) {
    const relative = id + '.proj';
    choices.set(id, {
      id,
      owner,
      label: id,
      resource: null,
      summary: '',
      covered: [],
      record: {
        source: owner,
        name: id,
        relative,
        data: { specClass },
        target: { kind: 'file', entityKind: 'projectile', id, relPath: relative },
      },
    });
  }
  const doc = input(
    { target: 'projectile', value: 'missile' },
    { target: 'projectile', value: 'unknown' },
    { target: 'projectile', value: 'missing' },
    { target: 'projectile', value: 'shot' },
  );
  const read = vi.fn(async () => ({ ...empty, choices }));
  const issues = await checkGameReferences(doc, read, () => true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(issues).toMatchObject([
    { ...doc.references[2]!.range, severity: 'warning', line: 4, column: 4, message: '当前来源中找不到弹体 · missing' },
  ]);
  expect(
    await checkGameReferences(
      doc,
      async () => ({ ...empty, choices, complete: false }),
      () => true,
    ),
  ).toEqual([]);
});
