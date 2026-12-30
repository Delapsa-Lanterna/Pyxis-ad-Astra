import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { runTestProcess } from '../shared/test-process.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';

const entry = 'scripts/ci/run.mjs';
const scripts = JSON.parse(await readFile('package.json', 'utf8')).scripts;

/** @param {string[]} args @param {string} [inject] */
function run(args, inject = '') {
  const hooks = inject ? ['--import', 'data:text/javascript,' + encodeURIComponent(inject)] : [];
  return spawnSync(process.execPath, [...hooks, entry, ...args], { encoding: 'utf8', windowsHide: true });
}

/** @param {string} group */
function plan(group) {
  const result = run([group, '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  return /** @type {Array<{stage:string,command:string[]}>} */ (JSON.parse(result.stdout));
}

test('the local base exercises each gate once, includes all Rust roots and tests the packaged release', () => {
  assert.equal(scripts['ci:base'], 'node ' + entry + ' base');
  const steps = plan('base');
  assert.deepEqual(
    steps.map((step) => step.command.join(' ')),
    [
      'npm run format:check',
      'npm run lint:full',
      'npm run lint:checks',
      'npm run typecheck:tools',
      'npm run test:checks',
      'npm run test:resources',
      'npm run test',
      'npm run test:demo-locations -- --production',
      'npm run lint:rust',
      'npm run test:rust -- --all-paths',
      'npm run tauri -- build --no-bundle',
      'npm run test:external',
      'git diff --check',
    ],
  );
  assert.equal(new Set(steps.map((step) => step.stage)).size, steps.length);
});

test('the hosted release only substitutes the verified frontend in the Tauri build', () => {
  const result = run(['release', '--prepared', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  const [step] = JSON.parse(result.stdout);
  assert.deepEqual(step.command.slice(0, -1), ['node', 'node_modules/@tauri-apps/cli/tauri.js', 'build', '--no-bundle', '--config']);
  assert.deepEqual(JSON.parse(step.command.at(-1)), {
    build: { beforeBuildCommand: 'node scripts/prepare-build.mjs && npm run version && node scripts/shared/ci-frontend.mjs verify' },
  });
  for (const args of [['base', '--prepared'], ['java-analysis', '--prepared'], ['constructor'], ['release', 'external'], ['missing'], []]) {
    const invalid = run([...args, '--dry-run']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /CI stage/);
  }
});

// Exercise process boundaries without actually publishing a binary on an intentional failure.
test('a failing lint halts the local pipeline and returns its exact exit status with the failed stage', () => {
  const result = run(
    ['base'],
    `
   import childProcess from 'node:child_process';
   import { syncBuiltinESMExports } from 'node:module';
   childProcess.spawnSync = (file,args) => {
     console.log('CHILD ' + JSON.stringify([file,...args]));
     return {status: args.includes('lint:full') ? 23 : 0};
   };
   syncBuiltinESMExports();
 `,
  );
  assert.equal(result.status, 23, result.stderr);
  const children = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('CHILD '));
  assert.equal(children.length, 2);
  assert.ok(children[0]?.includes('format:check'));
  assert.ok(children[1]?.includes('lint:full'));
  assert.match(result.stderr, /eslint.*23/);
});

test('each hosted job runs the full set of assigned local steps exactly once with no implicit Java prerequisite', async () => {
  const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
  const section = workflow.split('\njobs:\n')[1];
  assert.ok(section);
  const jobs = section.split(/(?=^ {2}[\w-]+:$)/m);
  const expected = new Map([
    ['quality', ['format', 'eslint', 'architecture', 'types', 'checkers', 'diff']],
    ['frontend', ['resources', 'frontend', 'demo']],
    ['rust', ['clippy', 'rust']],
    ['java-analysis', ['java-resources', 'java-archive', 'java-live']],
    ['assets', []],
    ['release', ['release --prepared']],
    ['desktop', []],
    ['external', ['external']],
    ['check', []],
  ]);
  const local = [...plan('base'), ...plan('java-analysis')].map((step) => step.stage).sort();
  const seen = [];
  for (const [name, stages] of expected) {
    const job = jobs.find((source) => source.startsWith('  ' + name + ':\n'));
    assert.ok(job, name);
    const hosted = [...job.matchAll(/^\s+run: node scripts\/ci\/run\.mjs (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(hosted, stages, name);
    seen.push(...hosted.map((step) => step.split(' ')[0]));
    if (['quality', 'frontend', 'rust', 'java-analysis', 'assets'].includes(name)) assert.doesNotMatch(job, /\bneeds:/);
    if (['release', 'desktop'].includes(name)) {
      assert.match(job, /^ {4}needs: assets$/m);
      assert.match(job, /name: frontend-dist[\s\S]+path: dist/);
      assert.match(job, /PYXIS_FRONTEND_SHA256: .*needs\.assets\.outputs\.sha256/);
    }
    if (name === 'check') {
      const dependencies = job.match(/^ {4}needs: \[([^\]]+)\]/m)?.[1]?.split(/,\s*/);
      assert.deepEqual(dependencies?.sort(), [...expected.keys()].filter((key) => key !== 'check').sort());
      assert.ok(job.includes('!cancelled()'));
      assert.ok(job.includes('toJSON(needs)'));
      assert.match(job, /node scripts\/ci\/summary\.mjs/);
    }
    if (name === 'frontend') assert.match(job, /PYXIS_TEST_USER_DESKTOP: '1'/);
  }
  assert.deepEqual(seen.sort(), local);
  assert.equal(workflow.split('run: npm.cmd run build\n').length - 1, 1);
  assert.match(workflow, /cancel-in-progress: true/);
  assert.doesNotMatch(workflow, /continue-on-error:/);
});

test('browser and desktop cold starts are isolated, while all frontend checks report independent results', async () => {
  const suite = scripts['test:resources'];
  const options = suite.split(' ');
  assert.equal(options.filter((/** @type {string} */ token) => token.startsWith('--test-concurrency')).length, 1);
  assert.ok(options.includes('--test-concurrency=1'));
  assert.deepEqual(options.filter((/** @type {string} */ token) => token.endsWith('.test.mjs')).sort(), [
    'scripts/browser/run-resources.test.mjs',
    'scripts/desktop/run-resources.test.mjs',
  ]);
  const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
  const job = workflow.split('\n  frontend:\n')[1]?.split(/\n {2}[\w-]+:\n/)[0];
  assert.ok(job);
  const steps = job.split(/\n {6}- /);
  const setup = steps.find((step) => step.includes('uses: ./.github/actions/ci-setup'));
  assert.match(setup ?? '', /id: tools/);
  for (const stage of ['frontend', 'demo']) {
    const step = steps.find((s) => s.includes('run: node scripts/ci/run.mjs ' + stage));
    assert.ok(step, stage);
    assert.ok(step.includes("if: ${{ !cancelled() && steps.tools.outcome == 'success' }}"), step);
  }
  assert.doesNotMatch(job, /continue-on-error|--test-rerun-failures/);
});

test(
  'Windows workflow forwards the separator, desktop options and one path argument even when npm.ps1 wins lookup',
  { skip: process.platform !== 'win32' },
  async () => {
    const workflow = await readFile('.github/workflows/ci.yml', 'utf8');
    const calls = [...workflow.matchAll(/^ +run: (npm(?:\.cmd)? run (?:build|test):desktop -- .+)$/gm)].map((m) => m[1] ?? '');
    assert.equal(calls.length, 2);
    const work = await TestWorkspace.create(tmpdir(), 'npm wrappers [CI] 中文');
    await work.run(async () => {
      await writeFile(work.path('npm.ps1'), '& $env:TEST_NODE capture.cjs @args\n');
      await writeFile(work.path('npm.cmd'), '@echo off\r\n"%TEST_NODE%" capture.cjs %*\r\n');
      await writeFile(work.path('capture.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
      // Use the exact workflow command lines. Only the two fixture launchers are on the package tool path.
      const probe = await runTestProcess(
        { exe: 'pwsh.exe', cwd: work.root, env: { ...process.env, TEST_NODE: process.execPath, RUNNER_TEMP: work.root } },
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            "$ErrorActionPreference='Stop'",
            "$env:Path=$env:RUNNER_TEMP+';'+$env:SystemRoot+'\\System32'",
            "if((Get-Command npm).Name -ne 'npm.ps1'){throw 'Missing ambiguous PowerShell entry'}",
            ...calls,
          ].join('\n'),
        ],
        { timeoutMs: 30000 },
      );
      assert.equal(probe.status, 0, probe.stderr.toString());
      assert.deepEqual(
        probe.stdout
          .toString()
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line)),
        [
          ['run', 'build:desktop', '--', '--ci'],
          ['run', 'test:desktop', '--', '--suite', 'external', '--isolated-desktop', '--output', work.root + '/pyxis-desktop/report.json'],
        ],
      );
    });
  },
);
