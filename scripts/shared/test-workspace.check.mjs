import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { writeFile, readFile, mkdir, symlink, access } from 'node:fs/promises';
import { TestWorkspace, reserveTestOutput } from './test-workspace.mjs';

test('concurrent runs own separate directories and exact filenames', async () => {
  const roots = await Promise.all(Array.from({ length: 32 }, () => TestWorkspace.create(tmpdir(), 'pyxis-node-test')));
  try {
    assert.equal(new Set(roots.map((root) => root.root)).size, 32);
    await Promise.all(roots.map((root, index) => writeFile(root.path('notes.txt'), String(index))));
    for (const [index, root] of roots.entries()) assert.equal(await readFile(root.path('notes.txt'), 'utf8'), String(index));
  } finally {
    await Promise.all(roots.map((root) => root.close()));
  }
});

test('explicit output conflicts preserve the existing report', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'pyxis-node-report');
  try {
    const output = await reserveTestOutput(root.path('run.json'));
    try {
      await output.handle.writeFile('first report', 'utf8');
      await assert.rejects(reserveTestOutput(output.path), { code: 'EEXIST' });
      assert.equal(await readFile(output.path, 'utf8'), 'first report');
    } finally {
      await output.handle.close();
    }
  } finally {
    await root.close();
  }
});

test('cleanup releases a junction while preserving its external target', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'pyxis-node-link');
  const outside = await TestWorkspace.create(tmpdir(), 'pyxis-node-outside');
  try {
    await mkdir(root.path('nested'));
    await writeFile(outside.path('kept.txt'), 'outside');
    await symlink(outside.root, root.path('nested/link'), 'junction');
    await root.close();
    assert.equal(await readFile(outside.path('kept.txt'), 'utf8'), 'outside');
    await assert.rejects(access(root.root), { code: 'ENOENT' });
  } finally {
    await root.close();
    await outside.close();
  }
});

test('a locked workspace reports both the failed operation and the cleanup path', { skip: process.platform !== 'win32' }, async () => {
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-owned-workspace');
  const failure = Error('fixture process timed out');
  // Windows keeps an active working directory open even when every file has been closed.
  const original = process.cwd();
  try {
    await assert.rejects(
      work.run(async () => {
        process.chdir(work.root);
        throw failure;
      }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(error.errors[0], failure);
        const cleanup = error.errors[1];
        assert.ok(cleanup instanceof AggregateError);
        assert.equal(error.cause, cleanup);
        assert.ok(cleanup.message.includes(work.root));
        assert.equal(cleanup.errors[0].cause.code, 'EBUSY');
        return true;
      },
    );
  } finally {
    process.chdir(original);
    await work.close();
  }
  await assert.rejects(access(work.root), { code: 'ENOENT' });
});
