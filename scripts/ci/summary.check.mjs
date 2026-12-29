import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { TestWorkspace } from '../shared/test-workspace.mjs';

/** @param {string} name @param {number} start @param {number} seconds @param {string} [conclusion] */
function job(name, start, seconds, conclusion = 'success') {
  const started_at = new Date(start * 1000).toISOString();
  const completed_at = new Date((start + seconds) * 1000).toISOString();
  return {
    id: 20 + start,
    name,
    started_at,
    completed_at,
    conclusion,
    steps: [{ number: 2, name: 'Compile | test', started_at, completed_at, conclusion }],
  };
}

/** @param {string} outcome @param {'full'|'offline'|'first'|'history-error'} mode */
async function exercise(outcome, mode) {
  const work = await TestWorkspace.create(tmpdir(), 'ci-summary');
  return work.run(async (w) => {
    const current = [job('rust', 0, 80), job('release', 50, 60, outcome), job('check', 110, 7)];
    const api = `
     const prefix='https://api.github.com/repos/Org/Project/actions/';
     globalThis.fetch=async (url,options)=>{
       if (!String(url).startsWith(prefix)||options.headers.Authorization!=='Bearer test-only')throw Error('Unexpected request');
       const request=new URL(url);
       if('${mode}'==='offline')return new Response('offline',{status:503});
       if(request.pathname.endsWith('/runs/200/attempts/1/jobs'))return Response.json({jobs:${JSON.stringify(current)}});
       if(request.pathname.endsWith('/workflows/ci.yml/runs')){
          if(request.searchParams.get('status')!=='success'||request.searchParams.get('branch')!=='fix/a+b&c'||request.searchParams.get('event')!=='pull_request')throw Error('Wrong baseline');
          if('${mode}'==='history-error')return new Response('unavailable',{status:403});
          return Response.json({workflow_runs:'${mode}'==='first'?[]:[
            {id:222,run_number:141,run_attempt:1},{id:199,run_number:139,run_attempt:2},{id:198,run_number:138,run_attempt:1}
          ]});
       }
       if(request.pathname.endsWith('/runs/198/attempts/1/jobs'))return Response.json({jobs:${JSON.stringify([job('rust', 1, 95), job('release', 40, 40)])}});
       throw Error('Unexpected endpoint '+request.pathname);
     };
   `;
    const summary = w.path('summary.md');
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(api), 'scripts/ci/summary.mjs'], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: 'Org/Project',
        GITHUB_RUN_ID: '200',
        GITHUB_RUN_NUMBER: '140',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_HEAD_REF: 'fix/a+b&c',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_TOKEN: 'test-only',
        CI_JOBS: JSON.stringify({
          rust: { result: 'success', outputs: { cache: 'npm=True, Rust=False' } },
          release: { result: outcome, outputs: {} },
        }),
      },
    });
    const md = await readFile(summary, 'utf8');
    assert.ok(!(result.stdout + result.stderr + md).includes('test-only'));
    return { md, ...result };
  });
}

test('overlapping jobs use wall time and cumulative time separately and compare the preceding complete run', async () => {
  const { md, status, stderr } = await exercise('success', 'full');
  assert.equal(status, 0, stderr);
  assert.match(md, /110 s/);
  assert.match(md, /140 s/);
  assert.match(md, /#138/);
  assert.match(md, /rust.*80 s.*-15 s.*npm=True, Rust=False/);
  assert.match(md, /release.*60 s.*\+20 s/);
  assert.ok(md.includes('Compile \\| test'));
  assert.doesNotMatch(md, /\/job\/130/);
});

test('a failed release keeps the job and failing step link without requiring previous data', async () => {
  const { md, status, stderr } = await exercise('failure', 'first');
  assert.equal(status, 1);
  assert.match(stderr, /release.*failure/);
  assert.ok(md.includes('https://github.com/Org/Project/actions/runs/200/job/70#step:2:1'));
  assert.match(md, /release.*failure/);
  assert.doesNotMatch(md, /#138|NaN|undefined/);
});

test('timing service failures leave check results authoritative including skipped dependencies', async () => {
  const missing = await exercise('skipped', 'offline');
  assert.equal(missing.status, 1);
  assert.match(missing.md, /release.*skipped/);
  assert.match(missing.stderr, /503/);
  const available = await exercise('success', 'history-error');
  assert.equal(available.status, 0, available.stderr);
  assert.match(available.md, /110 s/);
  assert.match(available.md, /rust.*80 s/);
  assert.match(available.stderr, /403/);
});
