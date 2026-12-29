import { parseArgs } from 'node:util';
import { resolve, join } from 'node:path';
import { stat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { TestWorkspace } from '../shared/test-workspace.mjs';
import { output as javaOutput } from '../java-analysis/runtime.mjs';
import { executable, cacheDirectory, desktopConfiguration, root } from './config.mjs';
import { fileHash, reserveReport, scriptFingerprints } from '../shared/test-output.mjs';
import { createTestRun } from '../shared/test-report.mjs';
import { startDesktop } from './runtime.mjs';
import { prepareSample } from './sample.mjs';
import { desktopCases } from './cases/registry.mjs';

const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: 'sources' },
    exe: { type: 'string' },
    output: { type: 'string' },
    mod: { type: 'string' },
    game: { type: 'string' },
    soak: { type: 'string', default: '600' },
    rounds: { type: 'string', default: '30' },
    warmup: { type: 'string', default: '2' },
    count: { type: 'string', default: '50' },
    bytes: { type: 'string', default: '10485760' },
    shape: { type: 'string' },
    phase: { type: 'string', default: 'all' },
    screenshots: { type: 'boolean' },
    'prepared-java': { type: 'boolean' },
    'isolated-desktop': { type: 'boolean' },
    'user-desktop': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
  },
});
if (values['user-desktop'] && values['isolated-desktop']) throw Error('Select only one desktop mode');
if (values.suite === 'external' && (values.mod || values.game)) throw Error('External desktop suite requires a generated project');
const options = {
  suite: values.suite,
  exe: resolve(values.exe ?? executable),
  output: values.output,
  mod: values.mod ? resolve(values.mod) : undefined,
  game: values.game ? resolve(values.game) : undefined,
  soak: Number(values.soak),
  rounds: Number(values.rounds),
  warmup: Number(values.warmup),
  count: Number(values.count),
  bytes: Number(values.bytes),
  shape: values.shape,
  phase: values.phase,
  screenshots: values.screenshots ?? false,
  isolatedDesktop: !values['user-desktop'],
  preparedJava: values['prepared-java'] ? join(javaOutput, 'dependencies') : undefined,
};
if (values['dry-run'])
  console.log(
    JSON.stringify({
      ...options,
      ...(await desktopConfiguration(options.isolatedDesktop)),
      cacheDirectory,
      normalClose: 'request_close(application)',
    }),
  );
else if (import.meta.main) await runDesktop();

/** @param {number} [port] Loopback port for in-process resource probes. */
export async function runDesktop(port) {
  const output = await reserveReport(options.output, join(cacheDirectory, 'reports'));
  /** @type {string[]} */
  const errors = [];
  /** @type {{name:string,milliseconds:number,pass:boolean}[]} */
  const checks = [];
  const runs = /** @type {import('../shared/test-report.mjs').TestRun[]} */ ([]);
  /** @type {Set<Awaited<ReturnType<typeof startDesktop>>>} */
  const applications = new Set();
  let work;
  let metadata = {};
  let result = {};
  /** @type {import('./runtime.mjs').DesktopResources} */
  const resources = { released: true, desktops: [] };
  /** @param {string} name @param {() => Promise<void>} operation */
  async function check(name, operation) {
    const started = performance.now();
    let pass = false;
    try {
      await operation();
      pass = true;
    } finally {
      checks.push({ name, milliseconds: performance.now() - started, pass });
    }
  }
  /** @param {string} [localAppData] */
  async function launch(localAppData) {
    const app = await startDesktop({
      localAppData,
      exe: options.exe,
      port,
      isolatedDesktop: options.isolatedDesktop,
      preparedJava: options.preparedJava,
      performanceMonitor: options.suite === 'workspace-opening',
      artifacts: output.artifacts,
      errors,
      resources,
    });
    applications.add(app);
    return app;
  }
  /** @param {Awaited<ReturnType<typeof startDesktop>>} app */
  async function close(app) {
    await app.close();
    applications.delete(app);
  }
  try {
    const scenario = desktopCases[options.suite];
    if (!scenario) throw Error('Unknown desktop suite: ' + options.suite);
    if (
      !['all', 'cold', 'warm'].includes(options.phase) ||
      !Number.isInteger(options.rounds) ||
      options.rounds < 1 ||
      !Number.isInteger(options.warmup) ||
      options.warmup < 0 ||
      !Number.isInteger(options.count) ||
      options.count < 1 ||
      !Number.isInteger(options.bytes) ||
      options.bytes < 4 ||
      (options.shape !== undefined && !['multiline', 'long-line'].includes(options.shape))
    )
      throw Error('Invalid desktop measurement parameters');
    metadata = {
      exe: options.exe,
      sha256: await fileHash(options.exe),
      bytes: (await stat(options.exe)).size,
      platform: process.platform,
      node: process.version,
      scriptSha256: await fileHash(resolve(root, 'scripts/desktop/run.mjs')),
      scripts: await scriptFingerprints([
        'scripts/desktop',
        'scripts/shared',
        ...(options.suite === 'external' ? ['scripts/external'] : []),
      ]),
    };
    // The desktop runs under a standard token even on an elevated Windows runner.
    // Its writes must not depend on permissions inherited from the checkout.
    work =
      options.suite === 'external'
        ? await TestWorkspace.create(await realpath(tmpdir()), 'pyxis-desktop')
        : await TestWorkspace.create(join(cacheDirectory, 'workspaces'), 'run');
    const fixture = await prepareSample(work, options.suite === 'workspace-opening' ? undefined : options.mod, options.count);
    result = await scenario.run({ launch, close, fixture, check, options, artifacts: output.artifacts, runs });
  } catch (error) {
    errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    for (const app of applications) {
      try {
        await close(app);
      } catch (error) {
        resources.released = false;
        errors.push('Release: ' + String(error));
      }
    }
    const afterClose = desktopCases[options.suite]?.afterClose;
    if (afterClose && resources.released && resources.desktops[0]?.pid) {
      try {
        const log = await readFile(join(output.artifacts, resources.desktops[0].logs.application), 'utf8');
        await afterClose(log, check);
      } catch (error) {
        errors.push(String(error));
      }
    }
    if (work && resources.released) {
      try {
        await work.close();
      } catch (error) {
        resources.released = false;
        errors.push('Workspace: ' + String(error));
      }
    }
    for (const run of runs) {
      run.resources.released = resources.released;
      Object.assign(run, createTestRun(run));
    }
    const report = {
      kind: /** @type {const} */ ('desktop'),
      runs,
      suite: options.suite,
      options,
      ...metadata,
      ...result,
      checks,
      errors,
      resourcesReleased: resources.released,
      nativeDesktops: resources.desktops,
      pass: errors.length === 0 && resources.released && checks.every((check) => check.pass) && runs.every((run) => run.pass),
    };
    if (!report.pass) {
      for (const check of checks) if (!check.pass) console.error('Failed desktop check: ' + check.name);
      for (const run of runs) if (!run.pass) console.error('Failed desktop measurement: ' + run.scenario);
      if (!resources.released) console.error('Desktop resources were not released');
      for (const message of errors) console.error(message);
    }
    await output.finish(report);
    console.log(JSON.stringify({ output: output.path, pass: report.pass, checks: checks.length, resourcesReleased: resources.released }));
    process.exitCode = report.pass ? 0 : 1;
  }
}
