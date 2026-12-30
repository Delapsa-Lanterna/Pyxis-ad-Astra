import { execFile } from 'node:child_process';
import { rmdirSync, unlinkSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TestWorkspace } from './test-workspace.mjs';

/** Compile once for this driver, independently of every child and its startup clock.
 * @param {string} name @param {string[]} sources @param {string[]} [references]
 */
export function windowsTestTool(name, sources, references = []) {
  /** @type {Promise<string>|undefined} */
  let ready;
  return () => (ready ??= compile());

  async function compile() {
    const system = process.env.SystemRoot;
    if (!system) throw Error('Windows system directory is unavailable');
    const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
    const compiler = join(system, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    const work = await TestWorkspace.create(await realpath(tmpdir()), 'pyxis-test-tool');
    const exe = work.path(name + '.exe');
    const start = performance.now();
    try {
      await promisify(execFile)(
        compiler,
        [
          '/nologo',
          '/noconfig',
          '/utf8output',
          '/codepage:65001',
          '/optimize+',
          '/warnaserror+',
          '/r:System.dll',
          '/r:System.Core.dll',
          ...references.map((name) => '/r:' + name + '.dll'),
          '/out:' + exe,
          join(import.meta.dirname, 'test-job.cs'),
          ...sources,
        ],
        { windowsHide: true, timeout: 120000 },
      );
    } catch (error) {
      const output = error instanceof Error && 'stdout' in error ? String(error.stdout) : '';
      const elapsed = Math.round(performance.now() - start);
      const failure = new Error('Preparing ' + name + ' after ' + elapsed + ' ms: ' + output + String(error), { cause: error });
      try {
        await work.close();
      } catch (cleanup) {
        throw new AggregateError([failure, cleanup], failure.message + '\n' + cleanup, { cause: cleanup });
      }
      throw failure;
    }
    // A driver can own multiple simultaneous children. The compiler output never leaves its private directory.
    process.once('exit', () => {
      unlinkSync(exe);
      rmdirSync(work.root);
    });
    return exe;
  }
}

export const commandTool = windowsTestTool('test-command', [join(import.meta.dirname, 'test-command.cs')]);

/** @param {string[]} args */
async function inspect(args) {
  const { stdout } = await promisify(execFile)(await commandTool(), args, { windowsHide: true, timeout: 15000 });
  return stdout;
}

/** @param {'Long'|'Short'} form @param {string} path */
export function windowsPath(form, path) {
  return inspect([form, path]);
}

/** @param {number[]} ids */
export async function processMemory(ids) {
  if (!ids.length) throw Error('No processes selected for measurement');
  const rows = JSON.parse(await inspect(['memory', ...ids.map(String)]));
  return rows.length === 1 ? rows[0] : rows;
}
