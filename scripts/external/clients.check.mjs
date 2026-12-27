import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { clients, hosts, fixture } from './clients.mjs';
import { privateEnvironment } from './process.mjs';

/** @param {import('node:test').TestContext} t */
async function harness(t) {
  const work = await TestWorkspace.create(tmpdir(), 'pyxis-hosts');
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
