import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, stat, unlink, watch, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../../src-tauri');
const entry = 'src/Entry.java';
const target = 'jars/compiled.jar';
const source = 'public class Entry { String label = "🌠"; public int run() { return Library.answer(); } }';
const library = 'public class Library { public static int answer() { return 42; } }';
const position = { path: entry, offset: source.indexOf('answer') };
const timeoutMs = 90000;
const apply = ['--access', 'apply'];
const build = [...apply, '--allow-build'];
const deploy = [...apply, '--allow-deploy'];

/** @param {string} cwd */
async function fixture(cwd) {
  const work = join(cwd, 'Java 验收 🪐');
  await mkdir(work);
  const project = join(work, 'Mod 工程');
  const game = join(work, '游戏');
  const config = join(work, '配置');
  const damaged = join(work, '损坏配置');
  for (const path of [
    config,
    damaged,
    join(project, 'src'),
    join(project, 'jars'),
    join(game, 'starsector-core'),
    join(game, 'mods'),
    join(game, 'jre/bin'),
    join(game, 'jre/lib'),
  ])
    await mkdir(path, { recursive: true });
  // An untrusted game root grants data access only. Even a present java.exe must be ignored.
  const placeholder = join(game, 'jre/bin/java.exe');
  await writeFile(placeholder, 'Fixture, not executable', { flag: 'wx' });
  const descriptor = JSON.stringify({ id: 'headless_java', name: 'Java 验收', version: '1', gameVersion: '0.98a', jars: [target] });
  await writeFile(join(project, 'mod_info.json'), descriptor, { flag: 'wx' });
  await writeFile(join(project, entry), source, { flag: 'wx' });
  await writeFile(join(project, 'src/Library.java'), library, { flag: 'wx' });
  return { work, project, game, config, damaged, descriptor, placeholder };
}

/** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */
/** @typedef {import('./process.mjs').Run} Run */
/** @typedef {{artifactId:string,target:string,sourceFingerprint:string,targetFingerprint:string|null}} Preview */

/** @param {Fixture} sample @param {string} config @param {string} [java] */
function flags({ project, game }, config, java) {
  return ['--project', project, '--game', game, '--config-root', config, ...(java ? ['--java', java] : [])];
}

/** @param {string[]} base @param {string} operation @param {string[]} [authorization] */
function command(base, operation, authorization = []) {
  return ['cli', 'java', ...operation.split(' '), ...base, ...authorization, '--json', '--stdin'];
}

/** @param {Run} run @param {Fixture} sample @param {string} version */
async function denied(run, sample, version) {
  const base = flags(sample, sample.config);
  const status = JSON.parse(await run(command(base, 'status'), { input: {} }));
  assert.equal(status.javaConfigured, false);
  assert.equal(status.javaAvailable, false);
  assert.equal(status.sourceCount, 2);
  assert.deepEqual(status.sources, ['src']);
  assert.deepEqual(status.deployTargets, [target]);
  assert.equal(status.analysis.installation, 'missing');
  assert.equal(status.analysis.instances, 0);
  assert.equal(status.analysis.dependencySet, version);
  assert.ok(!JSON.stringify(status).includes(basename(sample.work)));
  await run(command(base, 'diagnostics'), { input: {}, expectedError: 'java_project.java_required' });
  const input = { configuration: status.configuration, confirm: true };
  for (const authorization of [[], ['--allow-build'], apply, build]) {
    await run(command(base, 'build', authorization), { input, invalid: true });
  }
  for (const access of [[], apply]) {
    await run(['mcp', ...base, ...access], {
      async mcp({ call, names, request }) {
        assert.ok(names.includes('java_status'));
        assert.deepEqual(await call('java_status', {}), status);
        for (const name of ['java_build', 'java_deploy']) {
          assert.ok(!names.includes(name));
          const hidden = await request(name, 'tools/call', { name, arguments: input });
          assert.equal(hidden.error.code, -32602);
        }
      },
    });
  }
  assert.deepEqual(await readdir(sample.config), []);
  const broken = join(sample.damaged, 'java-analysis/dependencies', version);
  await mkdir(broken, { recursive: true });
  await writeFile(join(broken, 'engine.json'), '{', { flag: 'wx' });
  const damaged = flags(sample, sample.damaged, sample.placeholder);
  const info = JSON.parse(await run(command(damaged, 'status'), { input: {} }));
  assert.equal(info.analysis.installation, 'damaged');
  assert.equal(info.analysis.instances, 0);
  await run(command(damaged, 'diagnostics'), { input: {}, expectedError: 'java_analysis.dependencies_damaged' });
  await run(['mcp', ...damaged], {
    async mcp({ request, call }) {
      const failure = await request('damaged', 'tools/call', { name: 'java_symbols', arguments: { path: entry } });
      assert.equal(failure.result.isError, true);
      assert.equal(failure.result.structuredContent.code, 'java_analysis.dependencies_damaged');
      assert.equal((await call('java_status', {})).analysis.instances, 0);
    },
  });
  assert.deepEqual(await readdir(broken), ['engine.json']);
  assert.equal(await readFile(join(broken, 'engine.json'), 'utf8'), '{');
  assert.deepEqual(await readdir(join(sample.project, 'jars')), []);
}

/** @param {Fixture} sample @param {string} java @param {string[]} args @param {string} cwd */
async function jar(sample, java, args, cwd) {
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    USERPROFILE: sample.work,
    HOME: sample.work,
    TEMP: sample.work,
    TMP: sample.work,
  };
  return promisify(execFile)(join(dirname(java), 'jar.exe'), args, { cwd, env, windowsHide: true, timeout: timeoutMs });
}

/** @param {Run} run @param {Fixture} sample @param {string} executable @param {{version:string,bytes:number,sha256:string}} catalog */
async function analysis(run, sample, executable, catalog) {
  const archive = join(root, 'target/java-analysis/jdt-dependencies.zip');
  const zip = await stat(archive, { throwIfNoEntry: false });
  if (!zip) return 'missing-archive';
  // Only a complete, pinned offline archive may be expanded in this private fixture.
  assert.equal(zip.size, catalog.bytes);
  const bytes = await readFile(archive);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), catalog.sha256);
  const components = join(sample.config, 'java-analysis/dependencies', catalog.version);
  await mkdir(components, { recursive: true });
  // Pass ASCII file names to the JDK tools even when the checkout or project path uses another script.
  const local = join(components, basename(archive));
  await writeFile(local, bytes, { flag: 'wx' });
  await jar(sample, executable, ['--extract', '--file', basename(local)], components);
  await unlink(local);
  const home = dirname(dirname(executable));
  for (const path of ['lib/jrt-fs.jar', 'lib/modules', 'release']) {
    await copyFile(join(home, path), join(sample.game, 'jre', path), constants.COPYFILE_EXCL);
  }
  const base = flags(sample, sample.config, executable);
  const invalid = Buffer.concat([Buffer.from('class Entry {} // invalid:'), Buffer.of(255)]);
  await writeFile(join(sample.project, entry), invalid);
  await run(['mcp', ...base], {
    timeoutMs,
    async mcp({ call, request }) {
      for (const [index, args] of [{}, {}, { path: entry }].entries()) {
        const result = await request('invalid-source-' + index, 'tools/call', { name: 'java_diagnostics', arguments: args });
        assert.equal(result.result.isError, true);
        const failure = result.result.structuredContent;
        assert.equal(failure.code, 'java_analysis.operation_failed');
        assert.equal(failure.details.code, 'engine.invalid_encoding');
        assert.equal(failure.location.path, entry);
        assert.ok(!JSON.stringify(result).includes(basename(sample.work)));
        assert.equal((await call('java_status', {})).analysis.instances, 0);
      }
    },
  });
  await writeFile(join(sample.project, entry), source);
  const summary = JSON.parse(await run(command(base, 'diagnostics'), { input: {}, timeoutMs }));
  assert.equal(summary.inspectedFiles, 2);
  assert.equal(summary.errors, 0);
  assert.equal(summary.unresolved, 0);
  assert.equal(summary.recovered, 0);
  assert.deepEqual(summary.bindingFailures, []);
  const invalidOffset = await run(command(base, 'definition'), {
    input: { path: entry, offset: 123 },
    expectedError: 'java_analysis.operation_failed',
    timeoutMs,
  });
  assert.ok(!invalidOffset.includes(basename(sample.work)));
  const cliFailure = JSON.parse(invalidOffset);
  assert.equal(cliFailure.location.path, entry);
  assert.equal(cliFailure.details.code, 'engine.invalid_offset');
  assert.equal(cliFailure.details.offset, 123);
  const declaration = JSON.parse(await run(command(base, 'definition'), { input: position, timeoutMs }));
  assert.equal(declaration.locations[0].path, 'src/Library.java');
  assert.equal(declaration.locations[0].range.start, library.indexOf('answer'));
  await run(['mcp', ...base], {
    timeoutMs,
    async mcp({ names, call, request }) {
      for (const name of ['java_diagnostics', 'java_symbols', 'java_definition', 'java_references']) assert.ok(names.includes(name));
      const before = await call('java_status', {});
      assert.equal(before.analysis.installation, 'installed');
      assert.equal(before.analysis.instances, 0);
      assert.deepEqual(await call('java_diagnostics', {}), summary);
      const outline = await call('java_symbols', { path: entry });
      assert.ok(outline.symbols.some((/** @type {{name:string}} */ item) => item.name === 'run'));
      assert.deepEqual(await call('java_definition', position), declaration);
      const references = await call('java_references', position);
      assert.equal(references.locations[0].path, entry);
      assert.equal(references.locations[0].range.start, position.offset);
      assert.equal((await call('java_status', {})).analysis.instances, 1);
      for (const name of ['java_definition', 'java_references']) {
        const result = await request('invalid-' + name, 'tools/call', { name, arguments: { path: entry, offset: 123 } });
        const failure = result.result.structuredContent;
        assert.equal(failure.code, 'java_analysis.operation_failed');
        assert.equal(failure.details.code, 'engine.invalid_offset');
        assert.equal(failure.details.offset, 123);
        assert.equal(failure.location.path, entry);
        assert.ok(!JSON.stringify(result).includes(basename(sample.work)));
      }
      const example =
        'public class Entry { Entry(int n) {} static Entry make() { return new Entry(1); } public static void run() { make(); } }';
      await writeFile(join(sample.project, entry), example);
      const uses = await call('java_references', { path: entry, offset: 22 });
      assert.equal(uses.referenceCount, 1);
      assert.equal(uses.locations[0].range.start, 70);
      assert.equal(uses.locations[0].role, 'call');
      const constructor = await call('java_definition', { path: entry, offset: 71 });
      assert.equal(constructor.locations[0].range.start, 21);
      assert.equal(constructor.binding.key, uses.binding.key);
      await writeFile(join(sample.project, entry), invalid);
      const damaged = await request('bad-refresh', 'tools/call', { name: 'java_diagnostics', arguments: { path: entry } });
      assert.equal(damaged.result.structuredContent.details.code, 'engine.invalid_encoding');
      assert.equal(damaged.result.structuredContent.location.path, entry);
      assert.ok(!JSON.stringify(damaged).includes(basename(sample.work)));
      await writeFile(join(sample.project, entry), 'public class Entry { Missing type; }');
      const changed = await call('java_diagnostics', { path: entry });
      assert.ok(changed.errors > 0);
      assert.ok(changed.revision > summary.revision);
      assert.equal(changed.diagnostics[0].path, entry);
      await writeFile(join(sample.project, entry), source);
      assert.equal((await call('java_diagnostics', {})).errors, 0);
    },
  });
  assert.deepEqual(await readdir(join(sample.config, 'java-analysis/workspaces')), []);
  return 'passed';
}

/** @param {Preview} preview */
function approval({ artifactId, target, sourceFingerprint, targetFingerprint }) {
  return { artifactId, target, sourceFingerprint, targetFingerprint, confirm: true };
}

/** @param {Run} run @param {string[]} selected @param {Fixture} sample @param {object} input @param {()=>Promise<void>} compete */
async function competingBuild(run, selected, sample, input, compete) {
  // A new task log is created after acquiring the project and before starting javac.
  // The other client already has an initialized session, so it need not race startup.
  const logs = join(sample.config, 'java-project');
  const known = new Set(await readdir(logs));
  const abort = new AbortController();
  const started = (async () => {
    for await (const { filename } of watch(logs, { signal: abort.signal })) {
      if (filename && /^operation-\d+\.log$/.test(filename) && !known.has(filename)) return;
    }
    throw Error('No task log appeared during compilation');
  })();
  const worker = run(command(selected, 'build', build), { input, timeoutMs });
  try {
    await Promise.race([
      started,
      worker.then(() => {
        throw Error('Build ended before the task log was observed');
      }),
    ]);
    await compete();
  } finally {
    abort.abort();
    await worker;
  }
  const result = JSON.parse(await worker);
  assert.equal(result.phase, 'succeeded', JSON.stringify(result));
  return result.build;
}

/** @param {Run} run @param {Fixture} sample @param {string} executable */
async function builds(run, sample, executable) {
  const selected = flags(sample, sample.config, executable);
  const saved = flags(sample, sample.config);
  const dest = join(sample.project, target);
  // Build and deployment remain available if a saved analysis directory is damaged.
  await mkdir(join(sample.config, 'java-analysis'), { recursive: true });
  const metadata = join(sample.config, 'java-analysis/dependencies.json');
  await writeFile(metadata, '{', { flag: 'wx' });
  const info = JSON.parse(await run(command(selected, 'status'), { input: {} }));
  assert.equal(info.jdkAvailable, true);
  assert.equal(info.analysis.installation, 'damaged');
  assert.equal(info.analysis.error.code, 'java_analysis.dependencies_damaged');
  assert.equal(info.analysis.instances, 0);
  assert.ok(!JSON.stringify(info).includes(basename(sample.work)));
  await run(command(selected, 'diagnostics'), { input: {}, expectedError: 'java_analysis.dependencies_damaged' });
  assert.equal(info.primaryJar, target);
  const confirmed = { configuration: info.configuration, confirm: true };
  for (const input of [
    { ...confirmed, confirm: false },
    { ...confirmed, tasks: [':jar'] },
    { ...confirmed, online: true },
  ]) {
    await run(command(selected, 'build', build), { input, invalid: true });
  }
  const result = JSON.parse(await run(command(selected, 'build', build), { input: confirmed, timeoutMs }));
  assert.equal(result.phase, 'succeeded', JSON.stringify(result));
  const artifact = result.build.artifacts[0];
  assert.match(result.build.id, /^\d+$/);
  assert.equal(artifact.name, 'compiled.jar');
  assert.equal(artifact.jar, true);
  assert.ok(artifact.bytes > 0);
  const inspect = { artifactId: artifact.id, target };
  const preview = JSON.parse(await run(command(saved, 'deploy preview'), { input: inspect }));
  assert.equal(preview.exists, false);
  assert.equal(preview.targetFingerprint, null);
  assert.equal(preview.sourceFingerprint, artifact.fingerprint);
  assert.deepEqual(await readdir(join(sample.project, 'jars')), []);
  const submit = approval(preview);
  for (const grant of [[], apply, ['--allow-deploy']]) await run(command(saved, 'deploy', grant), { input: submit, invalid: true });
  for (const input of [
    { ...submit, confirm: false },
    { ...submit, target: '../outside.jar' },
    { ...submit, path: executable },
  ]) {
    await run(command(saved, 'deploy', deploy), { input, invalid: true });
  }
  await writeFile(dest, 'external', { flag: 'wx' });
  await run(command(saved, 'deploy', deploy), { input: submit, expectedError: 'write.version_conflict' });
  assert.equal(await readFile(dest, 'utf8'), 'external');
  const second = JSON.parse(await run(command(saved, 'deploy preview'), { input: inspect }));
  const receipt = JSON.parse(await run(command(saved, 'deploy', deploy), { input: approval(second) }));
  assert.equal(receipt.committed, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.target, target);
  const verify = ['cli', 'change', 'verify', ...saved, '--json', '--stdin'];
  assert.equal(JSON.parse(await run(verify, { input: { files: receipt.files } })).verified, true);
  const installed = await readFile(dest);
  assert.equal(installed.length, artifact.bytes);
  const modified = (await stat(dest)).mtimeMs;
  const identical = JSON.parse(await run(command(saved, 'deploy preview'), { input: inspect }));
  const unchanged = JSON.parse(await run(command(saved, 'deploy', deploy), { input: approval(identical) }));
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.committed, false);
  assert.equal(unchanged.verified, true);
  assert.deepEqual(unchanged.files, [{ path: target, beforeHash: receipt.files[0].afterHash, afterHash: receipt.files[0].afterHash }]);
  assert.equal(JSON.parse(await run(verify, { input: { files: unchanged.files } })).verified, true);
  assert.equal((await stat(dest)).mtimeMs, modified);
  assert.deepEqual(await readFile(dest), installed);
  const original = await readFile(join(sample.config, 'java-project', 'build-' + result.build.id, artifact.name));
  assert.deepEqual(installed, original);
  const files = (await jar(sample, executable, ['--list', '--file', basename(dest)], dirname(dest))).stdout.split(/\r?\n/);
  assert.ok(files.includes('Entry.class') && files.includes('Library.class'));
  await run(['mcp', ...selected], {
    async mcp({ call }) {
      const api = join(sample.game, 'starsector-core/api.jar');
      assert.equal((await call('java_status', {})).build.inputsChanged, false);
      await copyFile(dest, api, constants.COPYFILE_EXCL);
      const stale = await call('java_status', {});
      assert.equal(stale.build.inputsChanged, true);
      assert.equal(stale.build.id, result.build.id);
      assert.equal(JSON.parse(await run(command(selected, 'status'), { input: {} })).build.inputsChanged, true);
      await unlink(api);
      const restored = await call('java_status', {});
      assert.equal(restored.build.inputsChanged, false);
      assert.equal(restored.build.id, result.build.id);
      assert.equal(restored.analysis.instances, 0);
    },
  });
  await writeFile(join(sample.project, 'src/Library.java'), library.replace('42', '73'));
  await run(['mcp', ...selected, ...build, '--allow-deploy'], {
    timeoutMs,
    async mcp({ names, call, request, send }) {
      for (const name of ['java_build', 'java_deploy_preview', 'java_deploy']) assert.ok(names.includes(name));
      const before = await call('java_status', {});
      const input = { configuration: before.configuration, confirm: true };
      // Write the frames together. The following status is a queue barrier, whether
      // the reader cancelled a queued request or a task that already started.
      send(
        { id: 'stop-build', method: 'tools/call', params: { name: 'java_build', arguments: input } },
        { method: 'notifications/cancelled', params: { requestId: 'stop-build', reason: 'cancel test build' } },
      );
      const cancelled = await call('java_status', {});
      assert.equal(cancelled.active, false);
      assert.ok(cancelled.phase === before.phase || cancelled.phase === 'cancelled');
      assert.equal(cancelled.build.id, before.build.id);
      const folders = await readdir(join(sample.config, 'java-project'));
      assert.deepEqual(
        folders.filter((name) => name.startsWith('build-')),
        ['build-' + before.build.id],
      );
      assert.deepEqual(await readFile(dest), installed);
      const old = await call('java_deploy_preview', inspect);
      const newer = await competingBuild(run, selected, sample, input, async () => {
        const conflict = await request('busy', 'tools/call', { name: 'java_build', arguments: input });
        assert.equal(conflict.result.isError, true);
        assert.equal(conflict.result.structuredContent.code, 'project.busy');
      });
      assert.notEqual(newer.id, before.build.id);
      for (const [name, args] of [
        ['java_deploy_preview', inspect],
        ['java_deploy', approval(old)],
      ]) {
        const stale = await request('stale-' + name, 'tools/call', { name, arguments: args });
        assert.equal(stale.result.isError, true);
        assert.equal(stale.result.structuredContent.code, 'java_project.artifact');
      }
      const latest = await call('java_deploy_preview', { artifactId: newer.artifacts[0].id, target });
      assert.equal(latest.sourceFingerprint, newer.artifacts[0].fingerprint);
      assert.equal((await call('java_status', {})).build.id, newer.id);
      assert.deepEqual(await readFile(dest), installed);
      const next = await call('java_build', input);
      assert.equal(next.phase, 'succeeded', JSON.stringify(next));
      const retained = await readdir(join(sample.config, 'java-project'));
      assert.deepEqual(
        retained.filter((name) => name.startsWith('build-')),
        ['build-' + next.build.id],
      );
      const current = await call('java_deploy_preview', { artifactId: next.build.artifacts[0].id, target });
      assert.equal(current.targetFingerprint, preview.sourceFingerprint);
      assert.notEqual(current.sourceFingerprint, current.targetFingerprint);
      const invalid = await request('confirm', 'tools/call', { name: 'java_deploy', arguments: { ...approval(current), confirm: false } });
      assert.equal(invalid.result.isError, true);
      assert.deepEqual(await readFile(dest), installed);
      const result = await call('java_deploy', approval(current));
      assert.equal(result.committed, true);
      assert.equal(result.verified, true);
      assert.equal((await call('change_verify', { files: result.files })).verified, true);
      const same = await call('java_deploy_preview', { artifactId: next.build.artifacts[0].id, target });
      const repeated = await call('java_deploy', approval(same));
      assert.equal(repeated.committed, false);
      assert.equal(repeated.unchanged, true);
      assert.equal(repeated.verified, true);
      assert.deepEqual(await call('change_verify', { files: repeated.files }), { verified: true, checked: 1, mismatches: [] });
      const deployed = await readFile(dest);
      assert.notDeepEqual(deployed, installed);
      // A failed compiler run reports the current error and leaves both successful JARs intact.
      await writeFile(join(sample.project, entry), 'public class Entry { Missing type; }');
      const retry = { configuration: (await call('java_status', {})).configuration, confirm: true };
      await run(command(selected, 'build', build), { input: retry, expectedError: 'java_project.build_failed', timeoutMs });
      const failedStatus = await call('java_status', {});
      assert.equal(failedStatus.phase, 'failed');
      assert.equal(failedStatus.build.id, next.build.id);
      const failure = await request('compiler', 'tools/call', { name: 'java_build', arguments: retry });
      assert.equal(failure.result.isError, true);
      assert.equal(failure.result.structuredContent.code, 'java_project.build_failed');
      const failed = failure.result.structuredContent.details;
      assert.equal(failed.phase, 'failed', JSON.stringify(failed));
      assert.equal(failed.locations[0].path, entry);
      assert.match(failed.output, /Missing/);
      assert.ok(!failed.output.includes(basename(sample.work)));
      assert.equal(failed.build.id, next.build.id);
      assert.equal((await call('java_status', {})).output, undefined);
      assert.deepEqual(await readFile(dest), deployed);
      await writeFile(join(sample.project, entry), source);
    },
  });
  assert.deepEqual(await readdir(join(sample.project, 'jars')), ['compiled.jar']);
  assert.equal(await readFile(join(sample.project, 'mod_info.json'), 'utf8'), sample.descriptor);
  assert.equal(await readFile(metadata, 'utf8'), '{');
}

/** @param {Run} run @param {Fixture} sample @param {string} executable */
async function savedGradle(run, sample, executable) {
  // Exercise existing desktop and wire fingerprints without invoking Gradle or changing the real build record.
  const records = join(sample.config, 'java-project');
  const names = (await readdir(records)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  const [filename] = names;
  assert.ok(filename && names.length === 1);
  const previous = JSON.parse(await readFile(join(records, filename), 'utf8'));
  const settings = { ...previous.settings, buildMode: 'gradle' };
  const native = await realpath(executable);
  const wire = native.replaceAll('\\', '/');
  const project = { path: ':', sources: ['src'], resources: [], libraries: [], artifacts: [], target: '17', buildFile: '' };
  const model = { tasks: [], outputs: [], javaHome: dirname(dirname(native)), projects: [project], inputsChanged: false, inputFiles: [] };
  let current;
  for (const [index, path] of [native, wire, sample.placeholder].entries()) {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([path, settings, JSON.parse(sample.descriptor)]))
      .digest('hex');
    const config = join(sample.work, 'Gradle ' + index);
    await mkdir(join(config, 'java-project'), { recursive: true });
    const file = join(config, 'java-project', filename);
    const record = JSON.stringify({
      settings,
      model,
      fingerprint,
      build: null,
      build_versions: [],
      build_configuration: '',
      last_task: null,
    });
    await writeFile(file, record, { flag: 'wx' });
    const result = JSON.parse(await run(command(flags(sample, config, native), 'status'), { input: {} }));
    assert.equal(result.mode, 'gradle');
    assert.equal(result.selectedProject, ':');
    assert.equal(result.sourceCount, 2);
    assert.equal(result.stale, path === sample.placeholder);
    current ??= result.configuration;
    assert.equal(result.configuration, current);
    await run(['mcp', ...flags(sample, config, wire)], {
      async mcp({ call }) {
        assert.deepEqual(await call('java_status', {}), result);
      },
    });
    assert.equal(await readFile(file, 'utf8'), record);
  }
}

/** @param {Run} run @param {string} cwd */
export async function java(run, cwd) {
  const sample = await fixture(cwd);
  const catalog = JSON.parse(await readFile(join(root, 'java-analysis/resources/catalog.json'), 'utf8'));
  assert.match(catalog.version, /^jdt-[\d.]+-[a-f0-9]{16}$/);
  await denied(run, sample, catalog.version);
  const executable = process.env.JAVA_PROJECT_TEST_JAVA ?? process.env.JAVA_ANALYSIS_TEST_JAVA;
  if (!executable) return { access: 'passed', analysis: 'missing-jdk', buildAndDeploy: 'missing-jdk' };
  assert.ok(isAbsolute(executable) && basename(executable).toLowerCase() === 'java.exe');
  const bindings = await analysis(run, sample, executable, catalog);
  await builds(run, sample, executable);
  await savedGradle(run, sample, executable);
  return { access: 'passed', analysis: bindings, buildAndDeploy: 'passed' };
}
