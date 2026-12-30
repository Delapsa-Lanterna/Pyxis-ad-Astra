import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { scriptFingerprints } from './test-output.mjs';
import { TestWorkspace } from './test-workspace.mjs';

test('test tool fingerprints include sources compiled into the Windows launcher', async () => {
  const workspace = await TestWorkspace.create(tmpdir(), 'cli-fingerprint');
  await workspace.run(async () => {
    await writeFile(workspace.path('launch.cs'), 'first');
    const before = await scriptFingerprints([workspace.root]);
    assert.equal(Object.values(before).length, 1);
    await writeFile(workspace.path('launch.cs'), 'second');
    assert.notDeepEqual(await scriptFingerprints([workspace.root]), before);
  });
});
