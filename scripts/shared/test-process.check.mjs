import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runTestProcess } from './test-process.mjs';
import { TestWorkspace } from './test-workspace.mjs';

const launch = { exe: process.execPath, env: { SystemRoot: process.env.SystemRoot }, cwd: process.cwd() };

test('a failed launch preserves the requested executable and system error', async (t) => {
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-missing-tool');
  t.after(() => work.close());
  const exe = work.path('missing-test-tool.exe');
  await assert.rejects(runTestProcess({ ...launch, exe }, []), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.message.includes(exe));
    assert.equal(error.errors[0].code, 'ENOENT');
    return true;
  });
});

test('an ordinary command failure returns both original byte streams and its exit code', async () => {
  const input = Buffer.from([255, 0, 10, 13, 0]);
  const child = 'process.stdout.write(require("node:fs").readFileSync(0)); process.stderr.write("tool failed"); process.exitCode=17';
  const result = await runTestProcess(launch, ['-e', child], { input });
  assert.equal(result.status, 17);
  assert.deepEqual(result.stdout, input);
  assert.equal(result.stderr.toString(), 'tool failed');
});
