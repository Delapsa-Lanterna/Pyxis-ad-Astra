import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTestProcess } from './test-process.mjs';
import { shellPrelude, windowsShellEnvironment } from './test-shell.mjs';
import { TestWorkspace } from './test-workspace.mjs';

test(
  'Windows PowerShell resolves the build and host commands without module discovery',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const work = await TestWorkspace.create(tmpdir(), 'shell [test] 中文');
    await work.run(async () => {
      const system = process.env.SystemRoot;
      assert.ok(system);
      const shell = join(system, 'System32', 'WindowsPowerShell', 'v1.0');
      const env = await windowsShellEnvironment(work.root, shell);
      const exe = join(shell, 'powershell.exe');
      const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$clock = [Diagnostics.Stopwatch]::StartNew()
function Measure-Stage([string]$stage) {
    [Console]::Error.WriteLine($stage + ' ' + $clock.ElapsedMilliseconds + 'ms')
}
Measure-Stage 'entered'
$local = [Environment]::GetFolderPath('LocalApplicationData')
Measure-Stage 'profile'
if ($local -ne [IO.Path]::Combine($env:USERPROFILE, 'AppData', 'Local')) { throw 'Unexpected profile' }
${await shellPrelude()} { Measure-Stage $args[0] }
$path = Join-Path $local 'Temp'
Measure-Stage 'Join-Path'
Set-Location -LiteralPath $path
Measure-Stage 'Set-Location'
if ((Get-Location).Path -ne $env:TEMP) { throw 'Unexpected working directory' }
Write-Output 'ready'
Measure-Stage 'Write-Output'
`;
      const start = performance.now();
      const result = await runTestProcess({ exe, cwd: work.root, env }, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]);
      t.diagnostic(result.stderr.toString().trim());
      t.diagnostic('PowerShell process ' + Math.round(performance.now() - start) + 'ms');
      assert.equal(result.status, 0, result.stderr.toString());
      assert.equal(result.stdout.toString().trim(), 'ready');
      for (const stage of [
        'Microsoft.PowerShell.Management',
        'Microsoft.PowerShell.Utility',
        'Join-Path',
        'Set-Location',
        'Write-Output',
      ]) {
        assert.ok(result.stderr.toString().includes(stage + ' '), stage);
      }
    });
  },
);
