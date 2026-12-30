import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { commandTool } from './windows-test-tool.mjs';

/** @typedef {{exe:string,cwd:string,env:NodeJS.ProcessEnv}} Launch */
/** @typedef {import('node:child_process').ChildProcessWithoutNullStreams} Child */

/** @param {Launch} launch @param {string[]} args @param {{compiler?:boolean,display?:boolean,interactive?:boolean}} [options] */
export async function startTestProcess({ exe, cwd, env }, args, { compiler, display, interactive } = {}) {
  const host = process.platform === 'win32' ? await commandTool() : undefined;
  const id = randomUUID();
  const marker = host ? join(dirname(host), id) : undefined;
  const child = spawn(host ?? exe, host ? [compiler ? 'compiler' : 'test', id, exe, ...args] : args, {
    cwd,
    env,
    windowsHide: true,
    stdio: 'pipe',
  });
  const command = [exe, ...args].join(' ');
  /** @type {unknown[]} */
  const failures = [];
  /** @type {Buffer[]} */
  const output = [];
  /** @type {Buffer[]} */
  const diagnostics = [];
  /** @type {NodeJS.Timeout|undefined} */
  let force;
  const controller = new AbortController();
  const stopped = new Promise((done) => controller.signal.addEventListener('abort', () => done(undefined), { once: true }));
  /** @type {Promise<number|null>} */
  const closed = new Promise((done) => child.once('close', done));
  /** @param {unknown} error */
  function stop(error) {
    failures.push(error);
    if (controller.signal.aborted) return;
    controller.abort();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (marker) {
        // The owner holds the job handle. It reports and waits for the entire tree on cancellation.
        try {
          writeFileSync(marker, '', { flag: 'wx' });
        } catch (failure) {
          failures.push(failure);
        }
        force = setTimeout(() => {
          failures.push(Error('Test host did not release: ' + child.pid));
          child.kill('SIGKILL');
        }, 6000);
      } else child.kill('SIGKILL');
    }
    child.stdin.destroy();
  }
  child.on('error', stop);
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', stop);
  child.stderr.on('data', (part) => {
    diagnostics.push(part);
    if (display) process.stderr.write(part);
  });
  if (!interactive)
    child.stdout.on('data', (part) => {
      output.push(part);
      if (display) process.stdout.write(part);
    });
  async function finish() {
    const status = await closed;
    clearTimeout(force);
    let releasedWorkers;
    if (marker) {
      const released = marker + '.workers';
      if (existsSync(released)) {
        releasedWorkers = await readFile(released, 'utf8');
        await unlink(released);
      }
    }
    if (marker) {
      const path = marker + '.error';
      if (existsSync(path)) {
        const text = await readFile(path, 'utf8');
        const [code, ...detail] = text.split('\n');
        const missing = code === '2' || code === '3';
        const error = Error((missing ? 'ENOENT: ' : '') + detail.join('\n'));
        if (missing) Object.assign(error, { code: 'ENOENT' });
        failures.push(error);
        await unlink(path);
      }
      if (existsSync(marker)) await unlink(marker);
    }
    const stdout = Buffer.concat(output);
    const stderr = Buffer.concat(diagnostics);
    if (failures.length) {
      const message = [command + ' exited with ' + status, ...failures.map(String), stdout.toString(), stderr.toString()];
      throw new AggregateError(failures, message.filter(Boolean).join('\n'));
    }
    return { command, status, stdout, stderr, releasedWorkers };
  }
  return { child, stop, stopped, finish };
}

/** @param {Launch} launch @param {string[]} args @param {{timeoutMs?:number,input?:string|Buffer,display?:boolean,compiler?:boolean,interact?:(child:Child)=>Promise<void>}} [options] */
export async function runTestProcess({ exe, cwd, env }, args, { timeoutMs = 15000, input, interact, display, compiler } = {}) {
  const { child, stop, stopped, finish } = await startTestProcess({ exe, cwd, env }, args, {
    display,
    compiler,
    interactive: Boolean(interact),
  });
  const timeout = setTimeout(() => stop(Error('Timed out after ' + timeoutMs + ' ms: ' + exe)), timeoutMs);
  // Closing the peer cannot unblock a caller waiting for an unrelated editor response.
  if (interact)
    await Promise.race([
      Promise.resolve()
        .then(() => interact(child))
        .catch(stop),
      stopped,
    ]);
  else child.stdin.end(input);
  try {
    return await finish();
  } finally {
    clearTimeout(timeout);
  }
}
