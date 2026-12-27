import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, copyFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { summarize } from '../shared/sample-statistics.mjs';
import { run, javaTool, sha256, versions } from './runtime.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
async function sourceEncoding(session, directory, javaHome) {
  const project = 'encoding';
  const file = join(directory, 'Bad.java');
  const extra = directory + '-extra';
  const added = join(extra, 'Added.java');
  await mkdir(directory, { recursive: true });
  await mkdir(extra);
  const invalid = Buffer.concat([Buffer.from('class Bad {} // invalid:'), Buffer.of(255)]);
  await writeFile(file, invalid);
  await writeFile(added, invalid);
  const params = { project, sources: [directory], classpath: [], javaHome };
  const workspace = (await session.request('hello')).value.workspace;
  const projects = async () => (await readdir(workspace)).filter((entry) => /^analysis\d+$/.test(entry));
  const before = await projects();
  /** @param {string} operation @param {Record<string,unknown>} options @param {string} path */
  const reject = async (operation, options, path) => {
    const error = (await session.request(operation, options, true)).value;
    assert.equal(error.code, 'engine.invalid_encoding');
    assert.equal(error.file, path);
  };
  for (let i = 0; i < 2; i++) {
    await reject('open', params, file);
    assert.deepEqual(await projects(), before);
  }
  await writeFile(file, '');
  const { revision } = (await session.request('open', params)).value;
  try {
    const inspect = { project, file, revision, purpose: 'references', offset: 0 };
    await session.request('inspect', inspect);
    const outOfRange = await session.request('inspect', { ...inspect, offset: 1 }, true);
    assert.equal(outOfRange.value.code, 'engine.invalid_offset');
    assert.equal(outOfRange.value.file, file);
    assert.equal(outOfRange.value.offset, 1);
    const refresh = { project, expectedRevision: revision, paths: [file], retained: [] };
    await writeFile(file, invalid);
    await reject('refreshSources', refresh, file);
    const configure = { ...params, sources: [extra], expectedRevision: revision, language: '17' };
    await reject('configure', configure, added);
    await session.request('inspect', inspect);
    await writeFile(file, 'class Bad {} // valid: \ufffd');
    const restored = (await session.request('refreshSources', refresh)).value;
    assert.equal(restored.revision, revision + 1);
    const document = await session.request('inspect', { ...inspect, revision: restored.revision, purpose: 'document' });
    assert.equal(document.value.outline[0].name, 'Bad');
    await writeFile(added, 'class Added {}');
    const configured = await session.request('configure', { ...configure, expectedRevision: restored.revision });
    assert.equal(configured.value.files, 1);
  } finally {
    await session.request('close', { project });
  }
  assert.deepEqual(await projects(), before);
}

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function lifecycle(session, directory, javaHome) {
  await sourceEncoding(session, directory + '-encoding', javaHome);
  const roots = /** @type {[string, string]} */ ([join(directory, 'sources 中文 spaces'), join(directory, 'second')]);
  await Promise.all(roots.map((root) => mkdir(root, { recursive: true })));
  const pathA = join(roots[0], 'probe/A.java');
  const pathB = join(roots[0], 'probe/B.java');
  await mkdir(join(roots[0], 'probe'));
  const a = 'package probe; public class A { Object run(){ return B.value(); } int scale=B.SCALE; }';
  const b = 'package probe; public class B { public static final int SCALE=6; public static int value(){ return 1; } }';
  await writeFile(pathA, a);
  await writeFile(pathB, b);
  const before = sha256(Buffer.concat([await readFile(pathA), await readFile(pathB)]));
  const open = async (project = 'alpha') => session.request('open', { project, sources: roots, classpath: [], javaHome });
  const summary = async (project = 'alpha') => (await session.request('analyze', { project })).value;
  let revision = 1;
  /** @param {object[]} files @param {boolean} [fails] */
  const update = async (files, fails = false) => {
    const response = await session.request('update', { project: 'alpha', expectedRevision: revision, files }, fails);
    if (!fails) assert.equal(response.value.revision, ++revision);
    return response.value;
  };
  /** @param {string} file @param {string} text @param {string} token @param {string} [project] */
  const query = async (file, text, token, project = 'alpha') =>
    (await session.request('query', { project, revision: project === 'alpha' ? revision : 1, file, offset: text.indexOf(token) })).value;
  await open();
  await open('beta');
  assert.equal((await summary()).errors, 0);
  assert.equal((await query(pathA, a, 'value')).call.binding.type, 'int');
  const stringB = b.replace('int value()', 'String value()').replace('return 1;', 'return "moon";');
  await update([
    { action: 'replace', file: pathA, source: a, version: 2 },
    { action: 'replace', file: pathB, source: stringB, version: 2 },
  ]);
  const changed = await query(pathA, a, 'value');
  assert.equal(changed.call.binding.type, 'java.lang.String');
  assert.equal(changed.project, 'alpha');
  assert.equal(changed.declarations.length, 1);
  assert.equal(changed.references.length, 1);
  assert.equal(changed.declarations[0].version, 2);
  assert.equal((await query(pathA, a, 'value', 'beta')).call.binding.type, 'int');
  const stale = await session.request('query', { project: 'alpha', revision: 1, file: pathA, offset: a.indexOf('value') }, true);
  assert.equal(stale.value.code, 'engine.stale_project');
  assert.equal(stale.value.file, pathA.replaceAll('/', '\\'));
  await update(
    [
      { action: 'replace', file: pathA, source: a.replace('B.value()', 'null'), version: 3 },
      { action: 'replace', file: pathB, source: b, version: 2 },
    ],
    true,
  );
  assert.equal((await query(pathA, a, 'value')).call.binding.type, 'java.lang.String');
  await update([{ action: 'replace', file: pathB, source: b, version: 3 }]);
  assert.equal((await query(pathA, a, 'SCALE')).node.binding.constant, 6);
  const indexBefore = await summary();
  await query(pathA, a, 'value');
  const hotSamples = [];
  for (let index = 0; index < 100; index++) {
    const sample = await session.request('query', { project: 'alpha', revision, file: pathA, offset: a.indexOf('value') });
    assert.equal(sample.value.call.binding.type, 'int');
    hotSamples.push(sample.milliseconds);
  }
  const indexAfter = await summary();
  assert.equal(indexAfter.referenceIndexBuilds, indexBefore.referenceIndexBuilds);
  assert.equal(indexAfter.parseBatches, indexBefore.parseBatches);
  const updates = [];
  for (let index = 1; index <= 20; index++) {
    const current = b.replace('return 1;', 'return ' + index + ';');
    const started = performance.now();
    await update([{ action: 'replace', file: pathB, source: current, version: index + 3 }]);
    assert.equal((await query(pathA, a, 'value')).call.binding.type, 'int');
    updates.push(performance.now() - started);
  }
  const afterUpdates = await summary();
  assert.equal(afterUpdates.parseBatches, indexAfter.parseBatches + 20);
  assert.equal(afterUpdates.referenceIndexBuilds, indexAfter.referenceIndexBuilds + 20);
  const addedPath = join(roots[0], 'probe/C.java');
  const c = 'package probe; class C { int run(){ return B.value(); } }';
  await update([{ action: 'add', file: addedPath, source: c, version: 1 }]);
  assert.equal((await summary()).errors, 0);
  assert.equal((await query(pathA, a, 'value')).references.length, 2);
  const moved = join(roots[0], 'probe/deeper/C.java');
  const movedText = 'package probe.deeper; class C { int run(){ return probe.B.value(); } }';
  await update([{ action: 'move', file: addedPath, target: moved, source: movedText, version: 2 }]);
  assert.equal((await summary()).errors, 0);
  assert.equal(
    (await query(pathA, a, 'value')).references.some(
      /** @param {{file:string}} entry */ (entry) => entry.file === moved.replaceAll('/', '\\'),
    ),
    true,
  );
  const crossRoot = join(roots[1], 'probe/deeper/C.java');
  await update([{ action: 'move', file: moved, target: crossRoot, source: movedText, version: 3 }]);
  assert.equal((await summary()).errors, 0);
  assert.equal((await query(crossRoot, movedText, 'value')).call.binding.type, 'int');
  await update([{ action: 'delete', file: pathB, version: 24 }]);
  assert.ok((await summary()).errors > 0);
  assert.ok(!(await query(pathA, a, 'value')).call.binding || (await query(pathA, a, 'value')).call.binding.recovered);
  await update([{ action: 'add', file: pathB, source: b, version: 1 }]);
  assert.equal((await summary()).errors, 0);
  assert.equal((await query(pathA, a, 'value')).call.binding.recovered, false);
  await update([{ action: 'delete', file: crossRoot, version: 4 }]);
  assert.equal((await query(pathA, a, 'value')).references.length, 1);
  for (const batch of [
    [{ action: 'add', file: pathA, source: a, version: 1 }],
    [{ action: 'move', file: pathA, target: pathB, source: a, version: 3 }],
    [{ action: 'add', file: join(directory, 'Outside.java'), source: 'class Outside {}', version: 1 }],
    [
      { action: 'replace', file: pathA, source: a, version: 3 },
      { action: 'delete', file: pathA, version: 3 },
    ],
  ])
    await update(batch, true);
  assert.equal((await summary()).errors, 0);
  assert.equal(sha256(Buffer.concat([await readFile(pathA), await readFile(pathB)])), before);
  assert.deepEqual(await readdir(roots[1]), []);
  for (const project of ['alpha', 'beta']) await session.request('close', { project });
  const cycles = [];
  const hello = (await session.request('hello')).value;
  for (let index = 0; index < 10; index++) {
    const project = 'release-' + index;
    await open(project);
    await session.request('update', { project, expectedRevision: 1, files: [{ action: 'replace', file: pathB, source: b, version: 2 }] });
    assert.equal((await summary(project)).errors, 0);
    await session.request('close', { project });
    const privateProjects = (await readdir(hello.workspace)).filter((entry) => /^analysis\d+$/.test(entry));
    assert.deepEqual(privateProjects, []);
    cycles.push({ project, projectsRemaining: privateProjects.length });
  }
  return {
    projects: 2,
    sourceFiles: 2,
    returnTypes: ['int', 'java.lang.String', 'int'],
    constant: 6,
    repeatedQueries: 100,
    queryMilliseconds: { samples: hotSamples, ...summarize(hotSamples) },
    twentyUpdateAndFirstQueryMilliseconds: { samples: updates, ...summarize(updates) },
    invalidBatchPreserved: true,
    crossRootMove: true,
    deletedTypeHidden: true,
    sourceSha256: before,
    diskUnchanged: true,
    releaseCycles: cycles,
  };
}

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function dependencies(session, directory, javaHome) {
  const sourceRoot = join(directory, 'src');
  await mkdir(sourceRoot, { recursive: true });
  const client = join(sourceRoot, 'Consumer.java');
  const source = 'class Consumer { Object run(){ return sample.Library.value("x"); } }';
  await writeFile(client, source);
  for (let index = 0; index < 16; index++)
    await writeFile(join(sourceRoot, 'Independent' + index + '.java'), 'class Independent' + index + ' { int value(){return 1;} }');
  /** @param {string} name @param {string} type */
  const build = async (name, type) => {
    const folder = join(directory, name);
    const source = join(folder, 'Library.java');
    await mkdir(folder);
    await writeFile(
      source,
      'package sample; public class Library { public static ' +
        type +
        ' value(String s){ return ' +
        (type === 'String' ? 's' : '1') +
        '; } public static Object value(Object s){ return s; } }',
    );
    await run('fixture-javac-' + name, javaTool('javac'), ['--release', String(versions.java), '-d', folder, source]);
    const jar = join(directory, name + '.jar');
    await run('fixture-jar-' + name, javaTool('jar'), ['--create', '--file', jar, '-C', folder, 'sample']);
    return jar;
  };
  const integer = await build('integer', 'int');
  const string = await build('string', 'String');
  const fixed = join(directory, 'fixed.jar');
  await copyFile(integer, fixed);
  await session.request('open', { project: 'dependencies', sources: [sourceRoot], classpath: [integer], javaHome });
  let revision = 1;
  const query = async () =>
    (await session.request('query', { project: 'dependencies', revision, file: client, offset: source.indexOf('value') })).value;
  const initial = await query();
  assert.equal(initial.call.binding.type, 'int');
  assert.deepEqual(initial.call.binding.parameters, ['java.lang.String']);
  // Binary declarations stay outside the editable source index. Navigation resolves a read-only snapshot.
  assert.deepEqual(initial.declarations, []);
  /** @param {string} archive @param {string} type */
  async function declaration(archive, type) {
    const binary = (
      await session.request('inspect', {
        project: 'dependencies',
        revision,
        file: client,
        offset: source.indexOf('value'),
        purpose: 'declaration',
      })
    ).value;
    assert.deepEqual(binary.binding.parameters, ['java.lang.String']);
    assert.equal(resolve(binary.origin), resolve(archive));
    assert.equal(binary.locations.length, 1);
    const target = binary.locations[0];
    assert.equal(target.role, 'declaration');
    assert.equal(resolve(target.origin), resolve(archive));
    assert.equal(target.context, 'Library.value');
    const text = (await session.request('inspect', { project: 'dependencies', revision, file: target.file, offset: 0, purpose: 'source' }))
      .value;
    assert.equal(text.archiveKind, 'decompiled');
    assert.equal(text.source.slice(target.range.start, target.range.end), 'value');
    assert.match(text.source.slice(target.range.start), /^value\(String /);
    assert.ok(target.sample.includes(type + ' value(String '));
    return target.file;
  }
  /** @param {string} file */
  async function unavailable(file) {
    const stale = await session.request('inspect', { project: 'dependencies', revision, file, offset: 0, purpose: 'source' }, true);
    assert.equal(stale.value.code, 'engine.source_unavailable');
  }
  await declaration(integer, 'int');
  const badSources = join(directory, 'integer-sources.jar');
  await writeFile(join(directory, 'integer/sample/Library.java'), Buffer.of(255));
  await run('fixture-invalid-attachment', javaTool('jar'), [
    '--create',
    '--file',
    badSources,
    '-C',
    join(directory, 'integer'),
    'sample/Library.java',
  ]);
  const malformed = await session.request(
    'inspect',
    { project: 'dependencies', revision, file: client, offset: source.indexOf('value'), purpose: 'declaration' },
    true,
  );
  assert.equal(malformed.value.code, 'engine.invalid_encoding');
  assert.ok(malformed.value.file.endsWith('/sample/Library.java'));
  /** @param {string[]} classpath */
  const configure = async (classpath) => {
    await session.request('configure', { project: 'dependencies', expectedRevision: revision, classpath, javaHome, language: '17' });
    revision++;
  };
  await configure([string]);
  assert.equal((await query()).call.binding.type, 'java.lang.String');
  await configure([fixed]);
  assert.equal((await query()).call.binding.type, 'int');
  const previous = await declaration(fixed, 'int');
  const old = await stat(fixed);
  const oldHash = sha256(await readFile(fixed));
  await copyFile(string, fixed);
  const currentHash = sha256(await readFile(fixed));
  await configure([fixed]);
  const replacement = await query();
  assert.equal(replacement.call.binding.type, 'java.lang.String');
  assert.equal(replacement.reparsedFiles, 1);
  await unavailable(previous);
  const current = await declaration(fixed, 'String');
  assert.notEqual(current, previous);
  await session.request('analyze', { project: 'dependencies', forceFull: true });
  assert.equal((await query()).call.binding.type, replacement.call.binding.type);
  assert.equal(replacement.version, 1);
  await configure([]);
  await unavailable(current);
  assert.ok((await session.request('analyze', { project: 'dependencies' })).value.errors > 0);
  await configure([string]);
  assert.equal((await session.request('analyze', { project: 'dependencies' })).value.errors, 0);
  await configure([string]);
  const unchanged = (await session.request('analyze', { project: 'dependencies' })).value;
  assert.equal(unchanged.reparsedFiles, 0);
  assert.equal(await readFile(client, 'utf8'), source);
  await session.request('close', { project: 'dependencies' });
  return {
    configurations: revision - 1,
    returnTypes: ['int', 'java.lang.String', 'int', 'java.lang.String'],
    overloadParameters: initial.call.binding.parameters,
    samePathJar: { beforeBytes: old.size, beforeSha256: oldHash, afterSha256: currentHash },
    documentVersion: replacement.version,
    samePathReparsedFiles: replacement.reparsedFiles,
    archiveNavigation: { previous, current, retiredOnReplaceAndRemoval: true },
    projectFiles: 17,
    removedDependencyDiagnosed: true,
    restoredDependencyResolved: true,
    unchangedConfigurationReparsedFiles: unchanged.reparsedFiles,
  };
}
