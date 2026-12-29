import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

/** @typedef {{exe:string,cwd:string,env:NodeJS.ProcessEnv}} Launch */
/** @typedef {import('node:child_process').ChildProcessWithoutNullStreams} Child */

/** @param {Launch} launch @param {string[]} args @param {{timeoutMs?:number,input?:string|Buffer,interact?:(child:Child)=>Promise<void>}} [options] */
export async function runTestProcess({ exe, cwd, env }, args, { timeoutMs = 15000, input, interact } = {}) {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
  /** @type {Promise<number|null>} */
  const closed = new Promise((done) => child.once('close', done));
  const command = [exe, ...args].join(' ');
  /** @type {unknown[]} */
  const failures = [];
  let processes = '';
  /** @param {unknown} error */
  function stop(error) {
    failures.push(error);
    if (failures.length > 1) return;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      // A shell can leave its nested CLI or compiler holding the workspace and pipes.
      if (process.platform === 'win32') {
        const script = join(import.meta.dirname, 'stop-test-process.ps1');
        const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, String(child.pid)], {
          windowsHide: true,
          timeout: 15000,
        });
        processes = result.stdout?.toString().trim() ?? '';
        if (result.status !== 0) {
          failures.push(result.error ?? Error('Could not stop process tree ' + child.pid + ': ' + result.stderr));
          child.kill('SIGKILL');
        }
      } else child.kill('SIGKILL');
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  const timeout = setTimeout(() => stop(Error('Timed out after ' + timeoutMs + ' ms: ' + command)), timeoutMs);
  /** @type {Buffer[]} */
  const output = [];
  /** @type {Buffer[]} */
  const diagnostics = [];
  child.stderr.on('data', (part) => diagnostics.push(part));
  try {
    if (interact) await interact(child);
    else {
      child.stdout.on('data', (part) => output.push(part));
      child.stdin.end(input);
    }
  } catch (error) {
    stop(error);
  }
  const status = await closed;
  clearTimeout(timeout);
  const stdout = Buffer.concat(output);
  const stderr = Buffer.concat(diagnostics);
  if (failures.length) {
    const message = [command + ' exited with ' + status, ...failures.map(String), processes, stdout.toString(), stderr.toString()];
    throw new AggregateError(failures, message.filter(Boolean).join('\n'));
  }
  return { command, status, stdout, stderr };
}
