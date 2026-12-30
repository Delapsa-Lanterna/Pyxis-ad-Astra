import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { commandClock } from '../shared/test-command-clock.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { run, setReportDirectory } from './runtime.mjs';

test('Java test commands record a failed start even without a process exit code', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'analysis-start');
  await work.run(async () => {
    setReportDirectory(work.root);
    const missing = work.path('missing-tool.exe');
    await assert.rejects(run('missing', missing, []), /missing-tool/);
    const report = JSON.parse(await readFile(work.path('missing.json'), 'utf8'));
    assert.equal(report.command, missing);
    assert.equal(report.exitCode, null);
    assert.match(report.failure, /missing-tool/);
    assert.ok(report.milliseconds >= 0);
    await access(work.path('missing.log'));
  });
});

test('Java test commands retain split UTF-8 characters on stdout and stderr', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'analysis-stream');
  await work.run(async () => {
    setReportDirectory(work.root);
    const child =
      'const bytes=Buffer.from("中🌠");for(const stream of [process.stdout,process.stderr]){stream.write(bytes.subarray(0,1));setTimeout(()=>stream.write(bytes.subarray(1)),75);}';
    const result = await run('encoding', process.execPath, ['-e', child]);
    assert.equal(result.stdout, '中🌠');
    assert.equal(result.stderr, '中🌠');
  });
});

test('Java test commands stop a hung tool and keep its last diagnostic', async (t) => {
  await commandClock(t, /stalled=\d+\n/);
  const work = await TestWorkspace.create(tmpdir(), 'analysis-timeout');
  await work.run(async () => {
    setReportDirectory(work.root);
    const code = "console.error('stalled='+process.pid);setTimeout(()=>{},4000)";
    await assert.rejects(run('hang', process.execPath, ['-e', code], process.env, 1200), /Timed out after 1200 ms/);
    const report = JSON.parse(await readFile(work.path('hang.json'), 'utf8'));
    const pid = /stalled=(\d+)/.exec(report.failure);
    assert.ok(pid, report.failure);
    assert.throws(() => process.kill(Number(pid[1]), 0), { code: 'ESRCH' });
  });
});
