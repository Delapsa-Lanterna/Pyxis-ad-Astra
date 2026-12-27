import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Tauri invokes the frontend build even when the release wrappers are not used.
if (process.platform === 'win32') {
  const system = process.env.SystemRoot;
  if (!system) throw Error('The Windows system directory is unavailable.');
  const shell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = join(import.meta.dirname, '..', 'build.ps1');
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-StopOnly'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
