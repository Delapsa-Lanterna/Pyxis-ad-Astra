import { spawn, execFile } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { within } from '../shared/test-deadline.mjs';
import { windowsTestTool } from '../shared/windows-test-tool.mjs';

export const desktopTool = windowsTestTool(
  'desktop-host',
  ['desktop-host.cs', 'desktop-probe.cs', 'process-sampler.cs'].map((name) => join(import.meta.dirname, name)),
  ['System.Web.Extensions', 'System.Management'],
);

/** @param {{log:string,isolated:boolean,env?:NodeJS.ProcessEnv,output:string[]} & ({exe:string,probe?:never}|{probe:{file:string,foreign:boolean},exe?:never})} options */
export async function launchNative(options) {
  const { isolated, log, env, output } = options;
  const start = performance.now();
  const tool = await desktopTool();
  const prepared = performance.now();
  output.push('HOST_PREPARED ' + Math.round(prepared - start) + ' ms\n');
  const args = ['run', isolated ? 'isolated' : 'user', log, options.exe ?? tool];
  if (options.probe) args.push(options.probe.foreign ? 'foreign-timer' : 'normal', options.probe.file);
  const child = spawn(tool, args, { windowsHide: true, stdio: 'pipe', env });
  let closed = false;
  let stage = 'launch';
  /** @type {Promise<number|null>} */
  const finished = new Promise((done) =>
    child.once('close', (code) => {
      closed = true;
      done(code);
    }),
  );
  /** @type {Promise<{name:string,pid:number}>} */
  const ready = new Promise((done, fail) => {
    child.once('error', fail);
    child.stdin.on('error', (error) => {
      output.push(String(error) + '\n');
      fail(error);
    });
    child.stderr.setEncoding('utf8').on('data', (line) => output.push(line));
    createInterface({ input: child.stdout }).on('line', (line) => {
      output.push(line + '\n');
      if (line.startsWith('DESKTOP_STAGE ')) stage = line;
      if (!line.startsWith('DESKTOP_START ')) return;
      try {
        const data = JSON.parse(line.slice(14));
        if (
          !Number.isSafeInteger(data.pid) ||
          data.pid <= 0 ||
          typeof data.name !== 'string' ||
          (isolated ? !/^PyxisTesting-[a-f\d]{32}$/.test(data.name) : data.name !== '')
        )
          throw Error('Invalid desktop identity: ' + line);
        done(data);
      } catch (error) {
        fail(error);
      }
    });
    child.once('close', (code) => fail(Error('Native host exited before startup: ' + code)));
  });

  /** @param {number} timeout */
  async function shutdown(timeout) {
    if (!closed && !child.stdin.writableEnded) child.stdin.end('close\n');
    try {
      return await within('desktop host exit', timeout, () => finished);
    } catch (error) {
      // Killing this specific owner closes its job handle, including a child stuck before its first window.
      child.kill('SIGKILL');
      await within('forced desktop host exit', 5000, () => finished);
      throw Error(String(error) + '\n' + output.join(''), { cause: error });
    }
  }
  try {
    const identity = await within('native process ready', 30000, () => ready);
    output.push('PROCESS_READY ' + Math.round(performance.now() - prepared) + ' ms\n');
    /** @type {Promise<number|null>|undefined} */
    let closing;
    async function release(timeout = 15000) {
      const code = await shutdown(timeout);
      if (identity.name) {
        const verified = await promisify(execFile)(tool, ['verify', identity.name], { windowsHide: true, timeout: 15000 });
        output.push(verified.stdout);
        if (!verified.stdout.includes('DESKTOP_RELEASED ' + identity.name)) throw Error('Desktop release not confirmed: ' + identity.name);
      }
      return code;
    }
    return {
      ...identity,
      get exited() {
        return closed;
      },
      get exitCode() {
        return child.exitCode;
      },
      finished,
      /** @param {number} [timeout] */
      close: (timeout) => (closing ??= release(timeout)),
    };
  } catch (error) {
    const why = 'Native startup at ' + stage + ': ' + error;
    try {
      await shutdown(15000);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], why + '\n' + cleanup, { cause: cleanup });
    }
    throw Error(why + '\n' + output.join(''), { cause: error });
  }
}
