import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { preparedConfig } from '../shared/ci-frontend.mjs';
import { configPath, targetDirectory, executable, root, desktopConfiguration } from './config.mjs';

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, ci: { type: 'boolean' } } });
const cli = 'node_modules/@tauri-apps/cli/tauri.js';
const args = [cli, 'build', '--no-bundle', '--config', configPath];
// Functional tests exercise a release WebView with its own identity. Performance measurements keep the full release profile.
const profile = values.ci
  ? { CARGO_PROFILE_RELEASE_LTO: 'off', CARGO_PROFILE_RELEASE_OPT_LEVEL: '1', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16' }
  : undefined;
if (values.ci) args.push('--config', preparedConfig);
if (values['dry-run'])
  console.log(JSON.stringify({ command: process.execPath, args, targetDirectory, executable, profile, ...(await desktopConfiguration()) }));
else {
  const child = spawn(process.execPath, args, {
    cwd: root,
    windowsHide: true,
    stdio: 'inherit',
    env: { ...process.env, ...profile, CARGO_TARGET_DIR: targetDirectory },
  });
  child.once('error', (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  child.once('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}
