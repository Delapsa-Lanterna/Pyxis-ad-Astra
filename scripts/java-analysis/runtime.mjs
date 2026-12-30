import { execFileSync } from 'node:child_process';
import { runTestProcess } from '../shared/test-process.mjs';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const component = join(root, 'src-tauri/java-analysis');
export const output = join(root, 'src-tauri/target/java-analysis');
export let reports = join(output, 'reports');
/** @param {string} directory */
export function setReportDirectory(directory) {
  reports = directory;
}
export const resources = join(component, 'resources');
export const executable = join(root, 'src-tauri/target/debug/examples/java-analysis.exe');

/** @type {{engine: string, protocol: number, java: number, language: string, jdt: string}} */
export const versions = await readJson(join(component, 'versions.json'));

/** @param {string} path */
export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
/** @param {string} path @param {unknown} value */
export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
/** @param {string | Buffer} bytes */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @param {string} name @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [env] @param {number} [timeoutMs] */
export async function run(name, command, args, env = process.env, timeoutMs = 20 * 60 * 1000) {
  await mkdir(reports, { recursive: true });
  const started = performance.now();
  let exitCode = null,
    stdout = '',
    stderr = '';
  let failure, releasedWorkers;
  try {
    const result = await runTestProcess({ exe: command, cwd: root, env }, args, { timeoutMs, compiler: command === 'cargo' });
    releasedWorkers = result.releasedWorkers;
    exitCode = result.status;
    // A multi-byte character can straddle any two packets from javac or the analysis host.
    stdout = result.stdout.toString('utf8');
    stderr = result.stderr.toString('utf8');
  } catch (error) {
    failure = error;
  }
  const result = {
    command,
    args,
    exitCode,
    releasedWorkers,
    milliseconds: performance.now() - started,
    stdout,
    stderr,
    ...(failure ? { failure: String(failure) } : {}),
  };
  await writeFile(join(reports, name + '.log'), stdout + stderr + (failure ? String(failure) : ''), 'utf8');
  await writeJson(join(reports, name + '.json'), result);
  if (failure) throw failure;
  if (exitCode !== 0) throw new Error(command + ' ' + args.join(' ') + '\nexit=' + exitCode + '\n' + stdout + '\n' + stderr);
  console.log(JSON.stringify({ name, exitCode, releasedWorkers, milliseconds: result.milliseconds }));
  return result;
}
/** @param {string} directory @returns {Promise<string[]>} */
export async function files(directory) {
  const nested = await Promise.all(
    (await readdir(directory, { withFileTypes: true })).map((entry) =>
      entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)],
    ),
  );
  return nested.flat().sort();
}
/** @param {string} filename */
export function javaTool(filename) {
  const home = process.env.AST_JDK ?? process.env.JAVA_HOME;
  if (!home) throw new Error('Set AST_JDK or JAVA_HOME to a complete JDK 17');
  return join(home, 'bin', filename + (process.platform === 'win32' ? '.exe' : ''));
}
export function mavenArguments() {
  const executable = execFileSync(
    process.platform === 'win32' ? 'where.exe' : 'which',
    [process.platform === 'win32' ? 'mvn.cmd' : 'mvn'],
    { encoding: 'utf8', timeout: 15000 },
  )
    .trim()
    .split(/\r?\n/)[0];
  if (!executable) throw new Error('Maven executable was not found');
  const home = process.env.MAVEN_HOME ?? dirname(dirname(executable));
  return [
    '-classpath',
    join(home, 'boot/*'),
    '-Dmaven.home=' + home,
    '-Dclassworlds.conf=' + join(home, 'bin/m2.conf'),
    '-Dmaven.multiModuleProjectDirectory=' + root,
    'org.codehaus.plexus.classworlds.launcher.Launcher',
  ];
}
