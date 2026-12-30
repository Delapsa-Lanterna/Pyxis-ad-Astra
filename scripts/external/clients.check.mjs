import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandClock } from '../shared/test-command-clock.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { clients, hosts, fixture } from './clients.mjs';
import { invoke, privateEnvironment } from './process.mjs';

/** @param {import('node:test').TestContext} t */
async function harness(t) {
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-hosts [test] 中文');
  t.after(() => work.close());
  const { env } = await privateEnvironment(work.root);
  const launch = { exe: process.execPath, cwd: work.root, env };
  return { work, launch, project: await fixture(work.root) };
}

test('unavailable SDKs are visible in release acceptance', async (t) => {
  const { work, launch, project } = await harness(t);
  assert.equal((await clients(launch, project, work.path('missing-sdk'))).result, 'missing-sdk');
});

test(
  'all Windows hosts pass UTF-8 stdin and preserve the project argument and output',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { work, launch, project } = await harness(t);
    await writeFile(
      work.path('cli'),
      [
        "const assert = require('node:assert/strict');",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'assert.equal(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(' + JSON.stringify(work.root) + '));',
        'const shell = process.env.PSModulePath;',
        'if (shell) {',
        "  assert.ok(process.env.ProgramFiles && !shell.includes('%ProgramFiles%'), shell);",
        "  assert.equal(process.env.LOCALAPPDATA, path.join(process.env.USERPROFILE, 'AppData', 'Local'));",
        "  assert.equal(process.env.APPDATA, path.join(process.env.USERPROFILE, 'AppData', 'Roaming'));",
        '  assert.ok(fs.statSync(process.env.LOCALAPPDATA).isDirectory());',
        '}',
        "assert.deepEqual(process.argv.slice(2), ['entity', 'get', '--project', " +
          JSON.stringify(project) +
          ", '--access', 'read', '--json', '--stdin']);",
        "assert.deepEqual(JSON.parse(fs.readFileSync(0, 'utf8')), {kind:'weapon', ids:['w'], fields:['id','name','OPs']});",
        "console.log(JSON.stringify({records:[{fields:{id:'w',name:'冲量 🌠',OPs:'8'}}]}));",
      ].join('\n'),
      { flag: 'wx' },
    );
    const report = await hosts(launch, project);
    assert.ok(report.executed.includes('node'));
    assert.equal(report.executed.length + report.missing.length, 5);
    if (!report.missing.length) assert.equal(report.result, 'passed');
    else assert.equal(report.result, 'missing-host');
  },
);

test('a timed out host releases its nested CLI before the fixture is removed', { skip: process.platform !== 'win32' }, async (t) => {
  const { work, launch } = await harness(t);
  await writeFile(work.path('wait.cjs'), "process.stderr.write('nested-pid=' + process.pid + '\\n'); setTimeout(() => {}, 30000);", {
    flag: 'wx',
  });
  const env = { ...launch.env, PYXIS_COMMAND: '"' + process.execPath + '" wait.cjs' };
  const cmd = { ...launch, env, exe: join(/** @type {string} */ (process.env.SystemRoot), 'System32', 'cmd.exe') };
  const args = ['/d', '/s', '/c', '%PYXIS_COMMAND%'];
  await commandClock(t, /nested-pid=\d+\n/);
  await assert.rejects(invoke(cmd, args, { timeoutMs: 3000 }), (error) => {
    assert.ok(error instanceof AggregateError, String(error));
    assert.match(error.message, /Timed out after 3000 ms/);
    assert.doesNotMatch(error.message, /Could not stop process tree|spawnSync pwsh/);
    const match = /nested-pid=(\d+)/.exec(error.message);
    assert.ok(match, error.message);
    // Only the job owner may terminate a process. The OS can reuse IDs from a diagnostic.
    assert.throws(() => process.kill(Number(match[1]), 0), { code: 'ESRCH' });
    return true;
  });
});
