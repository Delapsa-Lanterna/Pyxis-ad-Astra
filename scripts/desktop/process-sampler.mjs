import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { within } from '../shared/test-deadline.mjs';
import { desktopTool } from './native.mjs';
import { until } from './runtime.mjs';
import { summarize } from '../shared/sample-statistics.mjs';

/** @typedef {{kind:'sample',phase:string,ms:number,cpuMs:number,workingBytes:number,privateBytes:number,nativeCpuMs:number,nativePrivateBytes:number}} ProcessSample */
/** @param {number} pid */
export async function startProcessSampler(pid) {
  const child = spawn(await desktopTool(), ['sample', String(pid)], { windowsHide: true, stdio: 'pipe' });
  /** @type {ProcessSample[]} */
  const samples = [];
  /** @type {{pids:number[],logicalProcessors:number}|undefined} */
  let environment;
  let diagnostic = '';
  /** @type {Error|undefined} */
  let failure;
  let closed = false;
  /** @type {Promise<number|null>} */
  const finished = new Promise((done) =>
    child.once('close', (code) => {
      closed = true;
      done(code);
    }),
  );
  /** @param {Error} error */
  function fail(error) {
    failure ??= error;
  }
  child.on('error', fail);
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
  child.stderr.setEncoding('utf8').on('data', (part) => {
    diagnostic += part;
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const entry = JSON.parse(line);
      if (entry.kind === 'ready') environment = entry;
      else if (entry.kind === 'sample') samples.push(entry);
      else throw Error('Unexpected sample for ' + pid + ': ' + line);
    } catch (error) {
      fail(error instanceof Error ? error : Error(String(error)));
    }
  });
  function check() {
    if (closed || failure)
      throw Error('Process sampler for ' + pid + ' exited with ' + child.exitCode + ': ' + diagnostic + (failure ?? ''), {
        cause: failure,
      });
  }
  async function close() {
    if (!closed) child.stdin.end('stop\n');
    let code;
    try {
      code = await within('sampler exit ' + pid, 5000, () => finished);
    } catch (error) {
      child.kill('SIGKILL');
      await within('sampler shutdown ' + pid, 5000, () => finished);
      throw error;
    }
    if (code !== 0 || failure) check();
  }
  try {
    await until(() => {
      check();
      return environment;
    }, 'process sampler ready ' + pid);
  } catch (error) {
    if (!closed) await close();
    throw error;
  }
  /** @type {{name:string,start:number}|undefined} */
  let active;
  /** @param {string} name */
  async function phase(name) {
    check();
    const start = samples.length;
    child.stdin.write(name + '\n');
    await until(() => {
      check();
      return samples.length > start && samples.at(-1)?.phase === name;
    }, 'process phase ' + name);
    active = { name, start };
  }
  return {
    samples,
    environment: /** @type {{pids:number[],logicalProcessors:number}} */ (environment),
    close,
    phase,
    /** @param {string} name */
    async finish(name) {
      if (!active || active.name !== name) throw Error('Inactive process phase ' + name);
      const start = active.start;
      await phase('between');
      const rows = samples.slice(start).filter((row) => row.phase === name);
      if (rows.length < 2) throw Error('Incomplete process phase ' + name);
      const first = /** @type {ProcessSample} */ (rows[0]),
        last = /** @type {ProcessSample} */ (rows.at(-1));
      const milliseconds = last.ms - first.ms;
      return {
        samples: rows.length,
        milliseconds,
        cpuMs: last.cpuMs - first.cpuMs,
        nativeCpuMs: last.nativeCpuMs - first.nativeCpuMs,
        cpuMachinePercent:
          (((last.cpuMs - first.cpuMs) / milliseconds) * 100) / /** @type {{logicalProcessors:number}} */ (environment).logicalProcessors,
        privateMiB: summarize(rows.map((row) => row.privateBytes / 1048576)),
        nativePrivateMiB: summarize(rows.map((row) => row.nativePrivateBytes / 1048576)),
      };
    },
  };
}
