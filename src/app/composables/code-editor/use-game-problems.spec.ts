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
  return { file: 'M:/mod/src/Test.java', version: 2, content: readTextContent(raw), references };
}
const empty: GameCatalog = { choices: new Map(), problems: [], sessionId: 'mod', complete: true };
it('groups lookups by category and folder, reports exact ranges and skips optional or unsupported checks', async () => {
  const doc = input(
    { target: 'weapon', value: 'unknown' },
    { target: 'weapon', value: 'ok' },
    { target: 'variant', value: 'potential', method: 'doesVariantExist' },
    { target: 'texture', value: 'graphics/a.png' },
    { target: 'texture', value: 'graphics/b.jpg' },
    { target: 'texture', value: 'graphics/c.other' },
    { target: 'ship', value: '' },
    { target: 'texture', value: '../test.png' },
  );
  const read = vi.fn(async () => ({ ...empty, unlisted: new Set(['ok']) }));
  const issues = await checkGameReferences(doc, read, () => true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(issues.map((i) => [i.line, i.column, i.severity])).toEqual([
    [2, 4, 'warning'],
    [5, 4, 'warning'],
    [6, 4, 'warning'],
  ]);
  expect(issues[0]).toMatchObject({ ...doc.references[0]!.range, message: '当前来源中找不到武器 · unknown' });
  expect(issues[1]!.message).toContain('graphics/a.png');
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
it('starts at most two groups and drops results and queued reads after input', async () => {
  let active = true;
  const doc = input(...Array.from({ length: 14 }, (_, i) => ({ target: 'texture' as const, value: 'graphics/' + i + '/a.png' })));
  const read = vi.fn(async () => empty);
  const check = checkGameReferences(doc, read, () => active);
  active = false;
  expect(await check).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('checks both kinds of Java lookup in a single directory read and warns only about confirmed mismatches', async () => {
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
    { target: 'projectile', value: 'shot', method: 'getMissileSpec' },
    { target: 'projectile', value: 'shot', method: 'getProjectileSpec' },
    { target: 'projectile', value: 'missile', method: 'getProjectileSpec' },
    { target: 'projectile', value: 'missile', method: 'getMissileSpec' },
    { target: 'projectile', value: 'unknown', method: 'getProjectileSpec' },
    { target: 'projectile', value: 'shot' },
  );
  const read = vi.fn(async () => ({ ...empty, choices }));
  const issues = await checkGameReferences(doc, read, () => true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(issues).toMatchObject([
    { ...doc.references[0]!.range, severity: 'warning', line: 2, column: 4, message: 'shot 是普通弹体，getMissileSpec 会返回 null' },
    { ...doc.references[2]!.range, severity: 'warning', line: 4, column: 4, message: 'missile 是导弹，getProjectileSpec 会返回 null' },
  ]);
  expect(
    await checkGameReferences(
      doc,
      async () => ({ ...empty, choices, complete: false }),
      () => true,
    ),
  ).toEqual([]);
});
