import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { TestWorkspace } from './test-workspace.mjs';
import { windowsPath, processMemory } from './windows-test-tool.mjs';

test(
  'the same native path is readable through its long and short spellings without either shell',
  { skip: process.platform !== 'win32' },
  async () => {
    const work = await TestWorkspace.create(tmpdir(), 'long directory [中文]');
    await work.run(async () => {
      await writeFile(work.path('probe.txt'), 'only this fixture');
      const previous = process.env.PATH;
      process.env.PATH = work.root;
      try {
        const long = await windowsPath('Long', work.root);
        const short = await windowsPath('Short', long);
        assert.equal(resolve(await windowsPath('Long', short)), resolve(long));
        assert.ok(long.includes('long directory [中文]-' + process.pid + '-'));
        for (const base of [short, long]) assert.equal(await readFile(join(base, 'probe.txt'), 'utf8'), 'only this fixture');
        await assert.rejects(windowsPath('Long', work.path('missing')), /missing/);
      } finally {
        process.env.PATH = previous;
      }
    });
  },
);

test('process snapshots preserve the individual and grouped memory report formats', { skip: process.platform !== 'win32' }, async () => {
  const row = await processMemory([process.pid]);
  assert.equal(row.Id, process.pid);
  assert.ok(row.WorkingSet64 > 0 && row.PrivateMemorySize64 > 0);
  const rows = await processMemory([process.pid, process.ppid]);
  assert.deepEqual(
    rows.map((/** @type {{Id:number}} */ p) => p.Id),
    [process.pid, process.ppid],
  );
  await assert.rejects(processMemory([process.pid, 2147483647]), /2147483647/);
  await assert.rejects(processMemory([]), /process/i);
});
