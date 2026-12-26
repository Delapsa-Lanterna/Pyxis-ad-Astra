import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function editorRelations(session, directory, javaHome) {
  const project = 'editor-relations',
    file = join(directory, 'Entry.java'),
    signal = join(directory, 'Signal.java'),
    beacon = join(directory, 'Beacon.java'),
    bad = join(directory, 'Bad.java');
  const contract = 'interface Signal { /** Run action. */ int fire(int count); int fire(String id); }';
  const implementation =
    'class Beacon implements Signal { public int fire(int count) { return count; } public int fire(String id){ return 2; }}';
  const src =
    '// 测试🪐\r\nclass Entry {\r\n int shots;\r\n void go(Signal s){\r\n    shots=s.fire(1);\r\n    shots++;\r\n    s.fire("ok");\r\n    System.out.println(shots);\r\n }\r\n}';
  await mkdir(directory, { recursive: true });
  await writeFile(file, src);
  await writeFile(signal, contract);
  await writeFile(beacon, implementation);
  await writeFile(bad, 'class Bad { MissingType item; }');
  let revision = (await session.request('open', { project, sources: [directory], classpath: [], javaHome })).value.revision;
  /** @param {string} purpose @param {number} [offset] @param {string} [path] */
  const inspect = async (purpose, offset = 0, path = file) =>
    (await session.request('inspect', { project, file: path, revision, purpose, offset })).value;
  const counts = async () =>
    (await inspect('document', 0, signal)).outline.slice(1).map(/** @param {{references:number}} item */ (item) => item.references);
  try {
    const diag = await inspect('diagnostics');
    assert.equal(diag.inspectedFiles, 4);
    assert.equal(diag.diagnostics.length, 1);
    assert.equal(diag.diagnostics[0].file, bad);
    assert.equal(diag.diagnostics[0].column, 13);
    assert.deepEqual(await counts(), [1, 1]);
    const shot = src.indexOf('shots'),
      fire = src.indexOf('fire');
    const hover = await inspect('hover', fire);
    assert.equal(hover.origin, signal);
    assert.equal(hover.documentation, 'Run action.');
    assert.equal(hover.referenceCount, 1);
    assert.deepEqual(
      (await inspect('occurrences', shot)).locations.map(/** @param {{role:string}} item */ (item) => item.role),
      ['declaration', 'write', 'update', 'read'],
    );
    const references = (await inspect('references', shot)).locations;
    assert.equal(references.length, 3);
    assert.equal(references[0].line, 5);
    assert.equal(references[0].column, 5);
    assert.equal(references[0].context, 'Entry.go');
    assert.equal(references[0].sample, 'shots=s.fire(1);');
    const peek = (await inspect('peek', fire)).locations;
    assert.equal(peek[0].sample, '/** Run action. */ int fire(int count);');
    const callers = (await inspect('callers', contract.indexOf('fire'), signal)).locations;
    assert.equal(callers.length, 1);
    assert.equal(callers[0].range.start, fire);
    const calls = (await inspect('callees', src.indexOf('go('))).locations;
    assert.deepEqual(
      calls.map(/** @param {{context:string}} item */ (item) => item.context),
      ['Signal.fire(int)', 'Signal.fire(String)', 'java.io.PrintStream.println(int)'],
    );
    const methods = (await inspect('implementations', fire)).locations;
    assert.equal(methods.length, 1);
    assert.equal(methods[0].range.start, implementation.indexOf('fire'));
    assert.equal(methods[0].context, 'Beacon.fire(int)');
    const base = (await inspect('supertypes', implementation.indexOf('fire'), beacon)).locations;
    assert.equal(base.length, 1);
    assert.equal(base[0].range.start, contract.indexOf('fire'));
    assert.equal((await inspect('subtypes', contract.indexOf('Signal'), signal)).locations[0].file, beacon);
    assert.equal((await inspect('implementations', src.indexOf('Signal'))).locations[0].file, beacon);
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ file, source: src.replace('s.fire(1)', 's.fire("a")'), version: 0 }],
      })
    ).value.revision;
    assert.deepEqual(await counts(), [0, 2]);
    assert.equal((await inspect('callers', contract.indexOf('fire'), signal)).locations.length, 0);
    return {
      revision,
      files: diag.inspectedFiles,
      references: references.length,
      callers: callers.length,
      callees: calls.length,
      overloads: await counts(),
    };
  } finally {
    await session.request('close', { project });
  }
}
