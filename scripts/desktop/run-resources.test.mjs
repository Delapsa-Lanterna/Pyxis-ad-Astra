import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFile, readdir, access, realpath, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { invoke } from '../external/process.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { desktopConfiguration } from './config.mjs';
import { reserveReport } from '../shared/test-output.mjs';
import { startProcessSampler } from './process-sampler.mjs';
import { delay, startDesktop, until } from './runtime.mjs';
import { connectDesktopCdp } from './cdp-client.mjs';
import { createServer as createHttpServer } from 'node:http';

const execute = promisify(execFile);
const runner = resolve('scripts/desktop/run.mjs');
const desktops = process.env.PYXIS_TEST_USER_DESKTOP === '1' ? [true, false] : [true];

for (const isolatedDesktop of desktops)
  for (const phase of ['ready', 'starting', 'foreign-timer', ...(isolatedDesktop ? ['deadline'] : [])])
    test(`native windows retain focus and close on the ${isolatedDesktop ? 'isolated' : 'user'} desktop (${phase})`, async () => {
      const work = await TestWorkspace.create(tmpdir(), 'desktop-close');
      try {
        const executable = (await execute('pwsh', ['-NoProfile', '-Command', '[Environment]::ProcessPath'])).stdout.trim();
        const log = work.path('native.log');
        const started = performance.now();
        const child = spawn(
          'pwsh',
          [
            '-NoProfile',
            '-File',
            'scripts/desktop/desktop-host.ps1',
            isolatedDesktop ? '-IsolatedDesktop' : '-UserDesktop',
            '-Executable',
            executable,
            '-Log',
            log,
            '-Arguments:-NoProfile -File "' +
              resolve('scripts/desktop/desktop-probe.ps1') +
              '" -Output "' +
              work.path('probe.json') +
              '" -WaitForClose' +
              (isolatedDesktop ? '' : ' -UserDesktop') +
              (phase === 'foreign-timer' || phase === 'deadline' ? ' -ForeignTimer' : ''),
          ],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let output = '';
        child.stdout.on('data', (part) => {
          output += String(part);
        });
        child.stderr.on('data', (part) => {
          output += String(part);
        });
        const finished = new Promise((done, reject) => {
          child.once('error', reject);
          child.once('close', done);
        });
        try {
          await until(() => {
            if (child.exitCode !== null) throw Error(output);
            return output.includes('DESKTOP_START ');
          }, 'native process ready');
          if (phase !== 'starting') await until(async () => (await readFile(log, 'utf8')).includes('PROBE_READY'), 'native window ready');
          if (phase === 'deadline') {
            await until(() => child.exitCode !== null, 'probe close deadline', 20000);
            assert.equal(await finished, 1);
            assert.match(await readFile(log, 'utf8'), /Owned window did not close/);
            assert.ok(performance.now() - started >= 10000);
            await absent(work.path('probe.json'));
            return;
          }
          child.stdin.end('close\n');
          assert.equal(await finished, 0, output + '\n' + (await readFile(log, 'utf8')));
          const probe = JSON.parse(await readFile(work.path('probe.json'), 'utf8'));
          assert.equal(probe.desktop === probe.inputDesktop, !isolatedDesktop);
          assert.equal(probe.threadFocus, true);
          const desktop = JSON.parse(output.slice('DESKTOP_START '.length).trim());
          if (isolatedDesktop) {
            assert.match(probe.desktop, /^PyxisTesting-/);
            assert.equal(probe.foregroundAccepted, false);
            const released = await execute('pwsh', [
              '-NoProfile',
              '-File',
              'scripts/desktop/desktop-host.ps1',
              '-VerifyDesktop',
              desktop.name,
            ]);
            assert.match(released.stdout, /DESKTOP_RELEASED/);
          } else assert.equal(desktop.name, '');
        } finally {
          if (!child.stdin.writableEnded) child.stdin.end('close\n');
          await finished;
        }
      } finally {
        await work.close();
      }
    });

test('CDP target discovery reports an unavailable WebView and releases its connection', async () => {
  const server = createHttpServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end('[]');
  });
  try {
    await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await assert.rejects(connectDesktopCdp('http://127.0.0.1:' + address.port), /Desktop WebView target is unavailable/);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('process sampling records owned CPU and private bytes and closes normally', async () => {
  const sampler = await startProcessSampler(process.pid);
  try {
    await sampler.phase('sample');
    const started = performance.now();
    await delay(500);
    const elapsed = performance.now() - started;
    const result = await sampler.finish('sample');
    assert.ok(result.milliseconds >= elapsed);
    assert.equal(sampler.samples.at(-1)?.phase, 'between');
    assert.equal(result.samples, sampler.samples.filter((row) => row.phase === 'sample').length);
    assert.ok(result.samples >= 2);
    assert.ok(result.privateMiB.min !== undefined && result.privateMiB.min > 0);
    assert.ok(result.nativePrivateMiB.min !== undefined && result.nativePrivateMiB.min > 0);
    assert.ok(result.cpuMs >= result.nativeCpuMs);
    assert.ok(sampler.environment.pids.includes(process.pid));
    await sampler.phase('immediate');
    const immediate = await sampler.finish('immediate');
    assert.ok(immediate.samples >= 2);
    assert.ok(immediate.milliseconds > 0);
    assert.equal(immediate.samples, sampler.samples.filter((row) => row.phase === 'immediate').length);
  } finally {
    await sampler.close();
  }
});
/** @param {string} path */
async function absent(path) {
  await assert.rejects(access(path), { code: 'ENOENT' });
}

for (const mode of ['', '--isolated-desktop', '--user-desktop'])
  test(`desktop dry run preserves explicit outputs (${mode || 'default'})`, async () => {
    const isolatedDesktop = mode !== '--user-desktop';
    const work = await TestWorkspace.create(tmpdir(), 'desktop-dry');
    try {
      const output = work.path('report.json');
      const result = await execute(process.execPath, [runner, '--dry-run', '--output', output, ...(mode ? [mode] : [])]);
      const config = JSON.parse(result.stdout);
      assert.equal(config.identifier, 'com.delapsa-lanterna.pyxis-ad-astra.desktop-testing');
      assert.equal(config.port, 9233);
      assert.equal(config.isolatedDesktop, isolatedDesktop);
      assert.equal(config.isolation, isolatedDesktop ? 'win32-desktop' : 'user-desktop');
      assert.ok(config.exe.includes('desktop-testing'));
      assert.equal(config.preparedJava, undefined);
      await absent(output);
      const build = await execute(process.execPath, ['scripts/desktop/build.mjs', '--dry-run']);
      assert.ok(JSON.parse(build.stdout).args.includes('build'));
    } finally {
      await work.close();
    }
  });

test('prepared Java dry run identifies only the build cache and creates no output', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-prepared');
  try {
    const output = work.path('report.json');
    const result = await execute(process.execPath, [
      runner,
      '--suite',
      'code-workspace',
      '--dry-run',
      '--prepared-java',
      '--output',
      output,
    ]);
    const config = JSON.parse(result.stdout);
    assert.equal(config.preparedJava, resolve('src-tauri/target/java-analysis/dependencies'));
    assert.equal(config.isolatedDesktop, true);
    await absent(output);
  } finally {
    await work.close();
  }
});

test('external desktop suite only targets a generated project and the selected executable', async () => {
  const args = [runner, '--suite', 'external', '--exe', process.execPath, '--dry-run'];
  const config = JSON.parse((await execute(process.execPath, args)).stdout);
  assert.equal(config.exe, process.execPath);
  assert.equal(config.suite, 'external');
  assert.equal(config.isolatedDesktop, true);
  for (const option of ['--game', '--mod']) {
    await assert.rejects(execute(process.execPath, [...args, option, 'real-project']), {
      code: 1,
      stderr: /External desktop suite requires a generated project/,
    });
  }
});

test('external process checks the specific rejection code and enforces its deadline', async () => {
  const child = { exe: process.execPath, env: process.env, cwd: process.cwd() };
  const args = ['-e', 'console.error(JSON.stringify({ code: "bridge.busy" })); process.exitCode = 2'];
  await invoke(child, args, { invalid: true, expectedError: 'bridge.busy' });
  await assert.rejects(invoke(child, args, { invalid: true, expectedError: 'bridge.unsaved' }), {
    code: 'ERR_ASSERTION',
    actual: 'bridge.busy',
    expected: 'bridge.unsaved',
  });
  await assert.rejects(invoke(child, ['-e', 'setTimeout(() => {}, 3000)'], { timeoutMs: 100 }), /Timed out after 100 ms/);
});

test('desktop selection rejects conflicting modes before startup', async () => {
  await assert.rejects(execute(process.execPath, [runner, '--dry-run', '--isolated-desktop', '--user-desktop']), {
    code: 1,
    stderr: /Select only one desktop mode/,
  });
});

test('desktop output conflicts preserve the existing report and its ownership', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-report');
  try {
    const output = work.path('report.json');
    await writeFile(output, 'owned report', 'utf8');
    await assert.rejects(execute(process.execPath, [runner, '--output', output]), { code: 1 });
    assert.equal(await readFile(output, 'utf8'), 'owned report');
    await absent(work.path('report.md'));
  } finally {
    await work.close();
  }
});

test('desktop preparation failures retain matching JSON and Markdown diagnostics', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-invalid');
  try {
    const output = work.path('report.json');
    await assert.rejects(execute(process.execPath, [runner, '--suite', 'invalid', '--output', output]), {
      code: 1,
      stderr: /Unknown desktop suite: invalid/,
    });
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.resourcesReleased, true);
    assert.match(report.errors[0], /Unknown desktop suite/);
    assert.match(await readFile(work.path('report.md'), 'utf8'), /Unknown desktop suite/);
  } finally {
    await work.close();
  }
});

test('desktop failures identify the exact check and cause in the job log before the report disappears', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-failure');
  try {
    const output = work.path('report.json');
    const script = `
      import { desktopCases } from './scripts/desktop/cases/registry.mjs';
      import { runDesktop } from './scripts/desktop/run.mjs';
      desktopCases.external.run = async ({check}) => {
        await check('Review', async () => {});
        await check('Publish CLI change', async () => { throw Error('receipt mismatch'); });
      };
      await runDesktop();
    `;
    await assert.rejects(
      execute(process.execPath, [
        '--input-type=module',
        '-e',
        script,
        '--',
        '--suite',
        'external',
        '--exe',
        process.execPath,
        '--output',
        output,
      ]),
      {
        code: 1,
        stdout: /"pass":false,"checks":2,"resourcesReleased":true/,
        stderr: /Publish CLI change[\s\S]*receipt mismatch[\s\S]*at /,
      },
    );
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(report.checks[0].pass, true);
    assert.equal(report.checks[1].pass, false);
    assert.match(report.errors[0], /receipt mismatch/);
  } finally {
    await work.close();
  }
});

test('the unelevated desktop and external clients share a writable sample under the user temp directory', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-profile');
  try {
    const output = work.path('report.json');
    const script = `
      import { desktopCases } from './scripts/desktop/cases/registry.mjs';
      import { runDesktop } from './scripts/desktop/run.mjs';
      desktopCases.external.run = async ({fixture}) => ({sample:fixture.game});
      await runDesktop();
    `;
    const prepared = await execute(
      process.execPath,
      ['--input-type=module', '-e', script, '--', '--suite', 'external', '--exe', process.execPath, '--output', output],
      {
        env: { ...process.env, TMPDIR: work.root, TEMP: work.root, TMP: work.root },
      },
    );
    assert.equal(prepared.stderr, '');
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(report.pass, true);
    assert.equal(resolve(report.sample, '../..'), await realpath(work.root));
    await absent(report.sample);
    assert.equal(report.resourcesReleased, true);
  } finally {
    await work.close();
  }
});

// The startup probe runs Node, which never starts WebView2. Keep its real sockets
// independent of the fixed port of any concurrent native acceptance run.
/** @param {number} port @param {string} output @param {boolean} [isolated] */
function probeArgs(port, output, isolated = true) {
  return [
    '--input-type=module',
    '-e',
    `import { runDesktop } from './scripts/desktop/run.mjs'; await runDesktop(${port});`,
    '--',
    '--exe',
    process.execPath,
    '--output',
    output,
    ...(isolated ? [] : ['--user-desktop']),
  ];
}

for (const isolatedDesktop of desktops)
  test(`desktop startup failure releases the ${isolatedDesktop ? 'isolated' : 'user'} desktop run and private directories`, async () => {
    const work = await TestWorkspace.create(tmpdir(), 'desktop-startup');
    const { identifier } = await desktopConfiguration();
    try {
      const output = work.path('report.json');
      const roaming = work.path('roaming');
      const local = work.path('local');
      await Promise.all([mkdir(roaming), mkdir(local)]);
      // Seed the same artifacts an earlier launch would leave if Windows reused both PIDs.
      const artifacts = work.path('report-artifacts');
      const probe = work.path('logs.cjs');
      await writeFile(
        probe,
        `if (process.argv.length === 1) {
          const { writeFileSync } = require('node:fs');
          const { join } = require('node:path');
          const artifacts = ${JSON.stringify(artifacts)};
          writeFileSync(join(artifacts, 'application-' + process.pid + '.log'), 'previous app', { flag: 'wx' });
          writeFileSync(join(artifacts, 'process-' + process.ppid + '.log'), 'previous host', { flag: 'wx' });
          writeFileSync(${JSON.stringify(resolve(roaming, identifier, 'pyxis-ad-astra.log'))}, 'current app', { flag: 'wx' });
          writeFileSync(join(process.env.LOCALAPPDATA, 'local-probe'), 'owned local state', { flag: 'wx' });
          console.log('current native');
        }`,
        'utf8',
      );
      await assert.rejects(
        execute(process.execPath, probeArgs(0, output, isolatedDesktop), {
          windowsHide: true,
          env: { ...process.env, APPDATA: roaming, LOCALAPPDATA: local, NODE_OPTIONS: '--require="' + probe.replaceAll('\\', '/') + '"' },
        }),
        { code: 1, stdout: /"pass":false/, stderr: /exited before the WebView/ },
      );
      const report = JSON.parse(await readFile(output, 'utf8'));
      assert.equal(report.pass, false);
      assert.equal(report.resourcesReleased, true);
      assert.ok(
        report.errors.some((/** @type {string} */ error) => error.includes('exited before the WebView')),
        report.errors.join('\n'),
      );
      assert.equal(report.nativeDesktops.length, 1);
      assert.ok(report.nativeDesktops[0].port > 0);
      assert.notEqual(report.nativeDesktops[0].port, 9233);
      if (isolatedDesktop) assert.match(report.nativeDesktops[0].name, /^PyxisTesting-/);
      else assert.equal(report.nativeDesktops[0].name, '');
      assert.equal(report.nativeDesktops[0].released, true);
      const { pid, logs } = report.nativeDesktops[0];
      assert.equal(await readFile(resolve(artifacts, 'application-' + pid + '.log'), 'utf8'), 'previous app');
      const files = await readdir(artifacts);
      const prior = files.find((file) => file.startsWith('process-') && file !== logs.process);
      assert.ok(prior);
      assert.equal(await readFile(resolve(artifacts, prior), 'utf8'), 'previous host');
      assert.equal(await readFile(resolve(artifacts, logs.application), 'utf8'), 'current app');
      assert.match(await readFile(resolve(artifacts, logs.process), 'utf8'), /DESKTOP_START/);
      assert.match(await readFile(resolve(artifacts, logs.native), 'utf8'), /current native/);
      await absent(resolve(roaming, identifier));
      await absent(resolve(local, identifier));
      assert.deepEqual(await readdir(local), [], 'the native process must write only under the private run directory');
    } finally {
      await work.close();
    }
  });

test('desktop occupied ports remain owned by the existing listener', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-port');
  const server = createServer();
  try {
    await new Promise((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => done(undefined));
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const { port } = address;
    const output = work.path('report.json');
    await assert.rejects(execute(process.execPath, probeArgs(port, output)), { code: 1, stdout: /"pass":false/, stderr: /EADDRINUSE/ });
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.ok(
      report.errors.some((/** @type {string} */ error) => error.includes('EADDRINUSE')),
      report.errors.join('\n'),
    );
    assert.equal(server.listening, true);
    assert.equal(report.nativeDesktops[0].port, port);
    assert.ok(report.errors.some((/** @type {string} */ error) => error.includes('127.0.0.1:' + port)));
    assert.equal(report.resourcesReleased, true);
    const prior = work.path('process-startup.log');
    await writeFile(prior, 'previous startup', 'utf8');
    /** @type {Parameters<typeof startDesktop>[0]['resources']} */
    const resources = { released: true, desktops: [] };
    for (let i = 0; i < 2; i++) {
      await assert.rejects(startDesktop({ exe: process.execPath, artifacts: work.root, errors: [], resources, port }), {
        code: 'EADDRINUSE',
      });
    }
    assert.equal(await readFile(prior, 'utf8'), 'previous startup');
    const logs = resources.desktops.map((desktop) => desktop.logs.process);
    assert.equal(new Set(logs).size, 2);
    for (const log of logs) assert.equal(await readFile(work.path(log), 'utf8'), '');
  } finally {
    if (server.listening) await new Promise((done) => server.close(done));
    await work.close();
  }
});

test('desktop reports retain results and failed checks while preserving existing outputs', async () => {
  const work = await TestWorkspace.create(tmpdir(), 'desktop-results');
  try {
    const output = work.path('report.json');
    const report = await reserveReport(output);
    await report.finish({
      kind: 'desktop',
      runs: [],
      suite: 'sources',
      pass: true,
      checks: [{ name: 'Sample', milliseconds: 12.5, pass: true }],
      errors: [],
      resourcesReleased: true,
    });
    assert.equal(JSON.parse(await readFile(output, 'utf8')).checks[0].milliseconds, 12.5);
    assert.match(await readFile(work.path('report.md'), 'utf8'), /12\.50/);
    const failed = await reserveReport(work.path('failed.json'));
    await failed.finish({
      kind: 'desktop',
      runs: [],
      suite: 'csv',
      pass: false,
      checks: [{ name: 'Saved value check', milliseconds: 0.5, pass: false }],
      errors: ['CSV saved value differs'],
      statistics: { fields: { p95: 270 } },
      resourcesReleased: true,
    });
    assert.equal(JSON.parse(await readFile(work.path('failed.json'), 'utf8')).statistics.fields.p95, 270);
    const markdown = await readFile(work.path('failed.md'), 'utf8');
    assert.match(markdown, /Saved value check \| 失败 \| 0\.50/);
    assert.match(markdown, /"p95": 270/);
    const occupied = work.path('occupied.md');
    await writeFile(occupied, 'owned markdown', 'utf8');
    await assert.rejects(reserveReport(work.path('occupied.json')), { code: 'EEXIST' });
    assert.equal(await readFile(occupied, 'utf8'), 'owned markdown');
    await absent(work.path('occupied.json'));
  } finally {
    await work.close();
  }
});
