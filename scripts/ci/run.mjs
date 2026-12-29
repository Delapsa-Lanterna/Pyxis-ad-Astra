import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { preparedConfig } from '../shared/ci-frontend.mjs';

// Local groups and independently timed GitHub steps share the same commands.
const base = new Map([
  ['format', 'npm run format:check'],
  ['eslint', 'npm run lint:full'],
  ['architecture', 'npm run lint:checks'],
  ['types', 'npm run typecheck:tools'],
  ['checkers', 'npm run test:checks'],
  ['resources', 'npm run test:resources'],
  ['frontend', 'npm run test'],
  ['demo', 'npm run test:demo-locations -- --production'],
  ['clippy', 'npm run lint:rust'],
  ['rust', 'npm run test:rust -- --all-paths'],
  ['release', 'npm run tauri -- build --no-bundle'],
  ['external', 'npm run test:external'],
  ['diff', 'git diff --check'],
]);
const java = new Map([
  ['java-resources', 'npm run build:java-analysis -- --verify'],
  ['java-archive', 'npm run check:java-analysis'],
  ['java-live', 'node scripts/java-analysis/ci.mjs'],
]);

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { 'dry-run': { type: 'boolean' }, prepared: { type: 'boolean' } },
});
const [key] = positionals;
const group = key === 'base' ? base : key === 'java-analysis' ? java : undefined;
const entries = [...(group ?? new Map([...base, ...java]))].filter(([stage]) => group || stage === key);
if (positionals.length !== 1 || !entries.length || (values.prepared && key !== 'release'))
  throw Error('Expected one valid CI stage or group');
const plan = entries.map(([stage, command]) => ({
  stage,
  command: values.prepared
    ? ['node', 'node_modules/@tauri-apps/cli/tauri.js', 'build', '--no-bundle', '--config', preparedConfig]
    : command.split(' '),
}));

if (values['dry-run']) console.log(JSON.stringify(plan));
else
  for (const { stage, command } of plan) {
    const [program, ...args] = /** @type {[string,...string[]]} */ (command);
    console.log('[ci] ' + stage + ' > ' + command.join(' '));
    const start = performance.now();
    // On Windows npm is a command file. Only fixed tokens from the tables above reach cmd.
    const windowsNpm = program === 'npm' && process.platform === 'win32';
    const executable = windowsNpm ? 'cmd.exe' : program === 'node' ? process.execPath : program;
    const result = spawnSync(executable, windowsNpm ? ['/d', '/c', 'npm.cmd', ...args] : args, { stdio: 'inherit', windowsHide: true });
    const elapsed = Math.round(performance.now() - start);
    const code = result.status ?? 1;
    if (code) {
      if (result.error) console.error(result.error);
      const prefix = process.env.GITHUB_ACTIONS ? '::error title=CI ' + stage + '::' : '';
      console.error(prefix + '[ci] ' + stage + ' failed with ' + (result.signal ?? code) + ' after ' + elapsed + ' ms');
      process.exitCode = code;
      break;
    }
    console.log('[ci] ' + stage + ' completed in ' + elapsed + ' ms');
  }
