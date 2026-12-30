import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commandClock } from './shared/test-command-clock.mjs';
import { runTestProcess } from './shared/test-process.mjs';
import { shellSetup, windowsShellEnvironment } from './shared/test-shell.mjs';
import { TestWorkspace } from './shared/test-workspace.mjs';

// Each copy uses a unique image name even if a launcher bypasses these shell functions.
const processes = String.raw`
$PSModuleAutoLoadingPreference = 'None'
[Console]::Error.WriteLine('BUILD_SCRIPT_STARTED')
$local = [Environment]::GetFolderPath('LocalApplicationData')
[Console]::Error.WriteLine('BUILD_PROFILE_READ')
if ($local -ne [IO.Path]::Combine($PSScriptRoot, 'home', 'AppData', 'Local')) {
    throw 'Build shell escaped its private profile'
}
if (-not $env:ProgramFiles -or $env:PSModulePath.Contains('%ProgramFiles%')) {
    throw 'Unresolved Windows PowerShell module paths'
}
[Console]::Error.WriteLine('BUILD_ENVIRONMENT_READY')
$script:scans = 0
function Get-Process {
    [CmdletBinding()] param([string]$Name)
    $script:scans++
    if ($env:BUILD_CASE -eq 'scan') { Write-Error 'Enumeration failed' }
    if ($Name -and $Name -ne $env:BUILD_IMAGE) { return }
    if (-not $Name) { [pscustomobject]@{ Id = 42; ProcessName = "$env:BUILD_IMAGE-helper" } }
    if ($script:scans -eq 1 -and $env:BUILD_CASE -ne 'empty') {
        foreach ($number in 11, 12, 13) {
            [pscustomobject]@{ Id = $number; ProcessName = $env:BUILD_IMAGE }
        }
    }
    if ($script:scans -gt 1 -and $env:BUILD_CASE -eq 'restart') {
        [pscustomobject]@{ Id = 19; ProcessName = $env:BUILD_IMAGE }
    }
}
function Stop-Process {
    [CmdletBinding()] param([Parameter(ValueFromPipeline)][object[]]$InputObject, [switch]$Force)
    process {
        foreach ($app in $InputObject) {
            Write-Host "STOP $($app.Id) $Force"
            if ($app.Id -eq 12 -and $env:BUILD_CASE -eq 'denied') { Write-Error 'Access denied' }
        }
    }
}
function Wait-Process {
    [CmdletBinding()] param([Parameter(ValueFromPipeline)][object[]]$InputObject, [int]$Timeout)
    process {
        if ($Timeout -le 0) { throw 'Missing timeout' }
        foreach ($app in $InputObject) { Write-Host "WAIT $($app.Id)" }
        if ($env:BUILD_CASE -eq 'timeout') { Write-Error 'Wait timed out' }
    }
}
`;

for (const entry of ['build.ps1', 'build.bat', 'npm run build']) {
  const frontend = entry === 'npm run build';
  for (const scenario of ['denied', 'scan', 'timeout', 'restart', 'empty', 'running', ...(frontend ? [] : ['npm', 'missing'])]) {
    test(entry + ' release build with ' + scenario, { skip: process.platform !== 'win32' }, async () => {
      const work = await TestWorkspace.create(tmpdir(), scenario === 'empty' ? 'release [test] 中文' : 'release 中文');
      await work.run(async () => {
        const image = 'fixture-' + randomUUID();
        const output = join('src-tauri', 'target', 'release', image + '.exe');
        await mkdir(work.path('src-tauri/target/release'), { recursive: true });
        await mkdir(work.path('scripts/shared'), { recursive: true });
        await copyFile(shellSetup, work.path('scripts/shared/windows-shell.ps1'));
        await mkdir(work.path('dist'));
        await writeFile(work.path('dist/original'), 'unchanged');
        await writeFile(work.path('package.json'), '{}');
        await writeFile(work.path('src-tauri/Cargo.toml'), '');
        for (const name of ['build.ps1', 'build.bat']) {
          const source = await readFile(new URL('../' + name, import.meta.url), 'utf8');
          if (name === 'build.ps1') assert.ok(source.includes('pyxis-ad-astra.exe'));
          const copy = source.replaceAll(/pyxis-ad-astra/gi, image);
          await writeFile(
            work.path(name),
            name === 'build.ps1' ? copy.replace('$OutputEncoding = ', processes + '$OutputEncoding = ') : copy,
          );
        }
        // Run the actual Windows desktop build command with private process, npm and Vite fixtures.
        let build = '';
        if (frontend) {
          const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
          const config = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
          assert.equal(config.build.beforeBuildCommand, entry);
          build = manifest.scripts.build;
          for (const file of build.matchAll(/\bnode (scripts\/[\w.-]+\.mjs)/g)) {
            const name = file[1];
            assert.ok(name);
            await writeFile(work.path(name), await readFile(new URL('../' + name, import.meta.url)));
          }
          await writeFile(work.path('vite.cmd'), '@echo off\r\necho TEST-VITE %*\r\nexit /b 0\r\n');
        }
        const stub = [
          '@echo off',
          'echo TEST-NPM %*',
          'if "%BUILD_CASE%"=="npm" exit /b 17',
          'if "%BUILD_CASE%"=="missing" exit /b 0',
          'type nul > "%~dp0' + output + '"',
          'exit /b 0',
          '',
        ];
        await writeFile(work.path('npm.cmd'), stub.join('\r\n'));
        const system = process.env.SystemRoot;
        assert.ok(system);
        const shell = join(system, 'System32', 'WindowsPowerShell', 'v1.0');
        const environment = await windowsShellEnvironment(work.root, shell);
        const command = environment.ComSpec;
        const batch = entry === 'build.bat';
        const args =
          batch || frontend
            ? ['/d', '/s', '/c', frontend ? build : entry]
            : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', entry];
        const result = await runTestProcess(
          {
            exe: batch || frontend ? command : join(shell, 'powershell.exe'),
            cwd: work.root,
            env: {
              ...environment,
              PATH: [work.root, environment.PATH, dirname(process.execPath)].join(';'),
              PATHEXT: '.COM;.EXE;.BAT;.CMD',
              BUILD_CASE: scenario,
              BUILD_IMAGE: image,
            },
          },
          args,
        );
        const log = result.stdout.toString() + result.stderr.toString();
        assert.match(log, /^BUILD_SCRIPT_STARTED$/m, log);
        assert.match(log, /^BUILD_ENVIRONMENT_READY$/m, log);
        const stopped = ['empty', 'running', 'npm', 'missing'].includes(scenario);
        const success = scenario === 'empty' || scenario === 'running';
        assert.equal(result.status === 0, success, log);
        assert.equal(log.includes('TEST-NPM'), stopped, log);
        assert.equal(log.includes('Build complete!'), success && !frontend, log);
        assert.equal(existsSync(work.path(output)), success, log);
        if (frontend) assert.equal(log.includes('TEST-VITE build'), success, log);
        if (!stopped) {
          assert.doesNotMatch(log, /\[OK\]/);
          if (scenario === 'scan') assert.match(log, /Enumeration failed/);
          if (scenario === 'denied') assert.match(log, /Access denied/);
          if (scenario === 'timeout') assert.match(log, /Wait timed out/);
          if (scenario === 'restart') assert.match(log, /PID.*19/);
          assert.equal(await readFile(work.path('dist/original'), 'utf8'), 'unchanged');
        } else if (frontend) {
          assert.match(log, /TEST-NPM run version/);
          assert.match(log, /TEST-NPM run typecheck:app/);
          assert.equal(await readFile(work.path('dist/original'), 'utf8'), 'unchanged');
        } else {
          assert.match(log, /TEST-NPM .*run tauri -- build --no-bundle/);
          assert.ok(!existsSync(work.path('dist')));
        }
        if (scenario !== 'scan') {
          const ids = scenario === 'empty' ? [] : [11, 12, 13];
          assert.deepEqual(
            log.match(/STOP \d+ \w+/g) ?? [],
            ids.map((id) => 'STOP ' + id + ' True'),
            log,
          );
          if (scenario !== 'denied')
            assert.deepEqual(
              log.match(/WAIT \d+/g) ?? [],
              ids.map((id) => 'WAIT ' + id),
              log,
            );
        }
      });
    });
  }
}

// Match the cmd -> node -> nested tool chain used by beforeBuildCommand.
test('a timed out build preserves both streams and releases the working directory', { skip: process.platform !== 'win32' }, async (t) => {
  const work = await TestWorkspace.create(tmpdir(), 'release timeout 中文');
  t.after(() => work.close());
  const system = process.env.SystemRoot;
  assert.ok(system);
  const env = await windowsShellEnvironment(work.root, join(system, 'System32', 'WindowsPowerShell', 'v1.0'));
  await writeFile(
    work.path('wrapper.cjs'),
    "require('node:child_process').execFileSync(process.execPath, ['tool.cjs'], { stdio: 'inherit', windowsHide: true });",
  );
  await writeFile(
    work.path('tool.cjs'),
    "process.stdout.write('tool-started\\n'); process.stderr.write('tool-pid=' + process.pid + '\\n'); setTimeout(() => {}, 10000);",
  );
  const launch = { exe: env.ComSpec, cwd: work.root, env: { ...env, TEST_BUILD: '"' + process.execPath + '" wrapper.cjs' } };
  await commandClock(t, /tool-pid=\d+\n/);
  await assert.rejects(runTestProcess(launch, ['/d', '/s', '/c', '%TEST_BUILD%'], { timeoutMs: 3000 }), (error) => {
    assert.ok(error instanceof AggregateError, String(error));
    assert.match(error.message, /Timed out after 3000 ms/);
    assert.match(error.message, /tool-started/);
    assert.match(error.message, /cmd\.exe\[\d+\]/i);
    assert.doesNotMatch(error.message, /Could not stop process tree|spawnSync pwsh/);
    const pid = /tool-pid=(\d+)/.exec(error.message);
    assert.ok(pid, error.message);
    assert.ok(error.message.toLowerCase().includes('node.exe[' + pid[1] + ']'), error.message);
    assert.throws(() => process.kill(Number(pid[1]), 0), { code: 'ESRCH' });
    return true;
  });
  await work.close();
  assert.ok(!existsSync(work.root));
});
