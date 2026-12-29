import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { TestWorkspace } from './shared/test-workspace.mjs';

// Run the CLI and real report/cleanup paths. Only Cargo, libtest and the path probe are replaced.
const entry = pathToFileURL(resolve('scripts/test-rust.mjs')).href;
const fixture = String.raw`
import { mock } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as actual from 'node:child_process';
const scenario = process.env.SCENARIO;
let probes = 0;
function spawn(command, args, {env}) {
  const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough()});
  queueMicrotask(() => {
    let text = '', code = 0;
    if (command === 'pwsh') text = env.PYXIS_TEST_ROOT;
    else if (args.includes('--no-run')) {
      text = JSON.stringify({reason:'compiler-artifact',profile:{test:true},executable:'pyxis_ad_astra_lib.exe'});
      if (scenario === 'compile') code=101;
    } else if (args.includes('--ignored')) {
      probes++;
      text = 'TEST_CAPABILITIES ' + JSON.stringify({short:scenario==='restricted' && probes===2?'unavailable':null});
    } else if (args.includes('--list')) text = 'tests::real: test\n';
    else if (command === 'pyxis_ad_astra_lib.exe' && probes===2 && scenario==='failed') code=101;
    else if (command !== 'pyxis_ad_astra_lib.exe' && !args.includes('--doc')) throw Error(command);
    child.stdout.end(text);child.stderr.end();child.emit('close',code);
  });
  return child;
}
mock.module('node:child_process',{exports:{...actual,spawn}});
process.argv = [process.execPath,'--all-paths','--strict'];
await import(process.env.RUNNER);
`;

for (const [scenario, forms, code] of /** @type {const} */ ([
  ['pass', ['Long', 'Short', 'Beyond260'], 0],
  ['failed', ['Long', 'Short'], 101],
  ['restricted', ['Long', 'Short'], 1],
  ['compile', ['Long'], 1],
]))
  test('Rust path matrix: ' + scenario, async () => {
    const work = await TestWorkspace.create(tmpdir(), 'rust-matrix');
    await work.run(async () => {
      await mkdir(work.path('src-tauri/src'), { recursive: true });
      await writeFile(work.path('src-tauri/src/tests.rs'), 'fn real() {}');
      const run = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', fixture], {
        cwd: work.root,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, SCENARIO: scenario, RUNNER: entry, TEMP: work.root, TMP: work.root, TMPDIR: work.root },
      });
      const paths = run.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('{"status"'))
        .map((line) => JSON.parse(line).report);
      assert.equal(paths.length, forms.length, run.stderr + run.stdout);
      assert.equal(run.status, code, run.stderr);
      const reports = await Promise.all(paths.map(async (path) => JSON.parse(await readFile(path, 'utf8'))));
      assert.deepEqual(
        reports.map((r) => r.pathForm),
        forms,
      );
      assert.equal(new Set(reports.map((r) => r.testRoot)).size, forms.length);
      const calls = reports.flatMap((r) => r.commands.map((/** @type {{command:string}} */ c) => c.command));
      assert.equal(calls.filter((command) => command.includes('--no-run')).length, 1);
      if (scenario !== 'compile') {
        assert.equal(calls.filter((command) => command.includes('--ignored')).length, forms.length);
        assert.equal(calls.filter((command) => command.trim() === 'pyxis_ad_astra_lib.exe').length, forms.length);
        assert.equal(calls.filter((command) => command.includes('--doc')).length, forms.length);
      }
      assert.equal(reports.at(-1).status, scenario === 'restricted' ? 'incomplete' : code ? 'failed' : 'passed');
      for (const report of reports) await assert.rejects(access(report.testRoot), { code: 'ENOENT' });
    });
  });

test('a compiler failure names the source and path group in the log even after the runner is gone', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'rust-compile');
  await work.run(async () => {
    await mkdir(work.path('src-tauri/src'), { recursive: true });
    await writeFile(work.path('src-tauri/Cargo.toml'), '[package]\nname = "ci_probe"\nversion = "0.0.1"\nedition = "2021"\n');
    await writeFile(work.path('src-tauri/Cargo.lock'), 'version = 4\n\n[[package]]\nname = "ci_probe"\nversion = "0.0.1"\n');
    await writeFile(work.path('src-tauri/src/lib.rs'), 'compile_error!("expected compiler diagnostic");\n');
    const run = spawnSync(process.execPath, [resolve('scripts/test-rust.mjs'), '--all-paths'], {
      cwd: work.root,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        CARGO_NET_OFFLINE: 'true',
        CARGO_TARGET_DIR: work.path('build'),
        TEMP: work.root,
        TMP: work.root,
        TMPDIR: work.root,
      },
    });
    assert.equal(run.status, 1, run.stderr);
    const reports = run.stdout.split(/\r?\n/).filter((line) => line.startsWith('{"status"'));
    assert.equal(reports.length, 1, run.stdout);
    const report = JSON.parse(await readFile(JSON.parse(reports.join('')).report, 'utf8'));
    assert.equal(report.status, 'failed');
    assert.equal(report.pathForm, 'Long');
    assert.ok(report.commands.some((/** @type {{exitCode:number}} */ command) => command.exitCode === 101));
    assert.match(run.stderr, /Long[\s\S]*expected compiler diagnostic/);
    assert.match(run.stderr, /src[\\/]lib\.rs:1/);
    assert.match(report.failure, /expected compiler diagnostic/);
    await assert.rejects(access(report.testRoot), { code: 'ENOENT' });
  });
});
