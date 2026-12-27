import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TestWorkspace } from './shared/test-workspace.mjs';

// Each copy uses a unique image name even if a launcher bypasses these shell functions.
const processes = String.raw`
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

for (const entry of ['build.ps1', 'build.bat']) {
  for (const scenario of ['denied', 'scan', 'timeout', 'restart', 'empty', 'running', 'npm', 'missing']) {
    test(entry + ' release build with ' + scenario, { skip: process.platform !== 'win32' }, async () => {
      const work = await TestWorkspace.create(tmpdir(), scenario === 'empty' ? 'release [test] 中文' : 'release 中文');
      try {
        const image = 'fixture-' + randomUUID();
        const output = join('src-tauri', 'target', 'release', image + '.exe');
        await mkdir(work.path('src-tauri/target/release'), { recursive: true });
        await mkdir(work.path('dist'));
        await writeFile(work.path('dist/original'), 'unchanged');
        await writeFile(work.path('package.json'), '{}');
        await writeFile(work.path('src-tauri/Cargo.toml'), '');
        for (const name of ['build.ps1', 'build.bat']) {
          const source = await readFile(new URL('../' + name, import.meta.url), 'utf8');
          if (name === 'build.ps1') assert.ok(source.includes('pyxis-ad-astra.exe'));
          const copy = source.replaceAll(/pyxis-ad-astra/gi, image);
          await writeFile(work.path(name), (name === 'build.ps1' ? processes : '') + copy);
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
        const command = join(system, 'System32', 'cmd.exe');
        const batch = entry === 'build.bat';
        const args = batch ? ['/d', '/s', '/c', entry] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', entry];
        const result = spawnSync(batch ? command : join(shell, 'powershell.exe'), args, {
          cwd: work.root,
          windowsHide: true,
          encoding: 'utf8',
          timeout: 15000,
          env: {
            SystemRoot: system,
            ComSpec: command,
            PATH: [work.root, shell, join(system, 'System32')].join(';'),
            PATHEXT: '.COM;.EXE;.BAT;.CMD',
            TEMP: work.root,
            TMP: work.root,
            BUILD_CASE: scenario,
            BUILD_IMAGE: image,
          },
        });
        if (result.error) throw result.error;
        const log = result.stdout + result.stderr;
        const stopped = ['empty', 'running', 'npm', 'missing'].includes(scenario);
        const success = scenario === 'empty' || scenario === 'running';
        assert.equal(result.status === 0, success, log);
        assert.equal(log.includes('TEST-NPM'), stopped, log);
        assert.equal(log.includes('Build complete!'), success, log);
        assert.equal(existsSync(work.path(output)), success, log);
        if (!stopped) {
          assert.doesNotMatch(log, /\[OK\]/);
          if (scenario === 'scan') assert.match(log, /Enumeration failed/);
          if (scenario === 'denied') assert.match(log, /Access denied/);
          if (scenario === 'timeout') assert.match(log, /Wait timed out/);
          if (scenario === 'restart') assert.match(log, /PID.*19/);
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
      } finally {
        await work.close();
      }
    });
  }
}
