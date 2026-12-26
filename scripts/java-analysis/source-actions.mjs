import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { summarize } from '../shared/sample-statistics.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function sourceActions(session, directory, javaHome) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'Entry.java'),
    base = join(directory, 'Base.java');
  const original =
    '// 星🪐\r\nclass Entry extends Base { int count=2; int run(int size){return count+size;} String invoke(){return value(1);} }\r\n';
  await writeFile(file, original);
  await writeFile(base, 'class Base { String value(int n){return "a";} String value(String n){return n;} }');
  const project = 'source-actions';
  let revision = 1,
    version = 1;
  await session.request('open', { project, sources: [directory], classpath: [], javaHome });
  /** @param {string} purpose @param {number} [offset] @param {Record<string,unknown>} [extra] */
  const assist = async (purpose, offset = 0, extra = {}) =>
    (await session.request('assist', { project, revision, file, offset, purpose, ...extra })).value;
  try {
    /** @param {string} purpose @param {number} offset @param {Record<string,unknown>} [extra] */
    const measure = async (purpose, offset, extra = {}) => {
      const raw = [];
      let bytes = 0;
      for (let round = 0; round < 32; round++) {
        const began = performance.now();
        const result = await assist(purpose, offset, extra);
        raw.push(performance.now() - began);
        bytes = Buffer.byteLength(JSON.stringify(result));
      }
      return { raw, bytes, statistics: summarize(raw.slice(2)) };
    };
    const rename = await assist('rename', original.indexOf('count'), { name: 'size' });
    const renamePerformance = await measure('rename', original.indexOf('count'), { name: 'size' });
    assert.equal(rename.files.length, 1);
    assert.ok(rename.files[0].edits.some(/** @param {{text:string}} edit */ (edit) => edit.text === 'this.size'));
    await assist('validate', 0);
    const patch = /** @param {string} text @param {{from:number,to:number,text:string}[]} edits */ (text, edits) => {
      for (const edit of [...edits].reverse()) text = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
      return text;
    };
    const updated = patch(original, rename.files[0].edits);
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ file, version: ++version, source: updated, edits: [] }],
      })
    ).value.revision;
    assert.equal((await session.request('analyze', { project })).value.errors, 0);
    const stale = await session.request('assist', { project, revision: 1, file, offset: 0, purpose: 'validate' }, true);
    assert.equal(stale.value.code, 'engine.stale_project');
    const completionSource = 'class Entry extends Base {String run(){return val;}}';
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ file, version: ++version, source: completionSource, edits: [] }],
      })
    ).value.revision;
    const candidates = await assist('complete', completionSource.indexOf('val;') + 3);
    const completionPerformance = await measure('complete', completionSource.indexOf('val;') + 3);
    assert.equal(candidates.candidates.filter(/** @param {{label:string}} item */ (item) => item.label === 'value').length, 2);
    const signatureSource = 'class Entry extends Base {String run(){return value();}}';
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ file, version: ++version, source: signatureSource, edits: [] }],
      })
    ).value.revision;
    const signatures = await assist('signature', signatureSource.indexOf('value(') + 6);
    const signaturePerformance = await measure('signature', signatureSource.indexOf('value(') + 6);
    assert.equal(signatures.candidates.length, 2);
    for (const offset of [0, 1, 5]) {
      const named = await assist('signature', signatureSource.indexOf('value(') + offset);
      assert.deepEqual(named.candidates, signatures.candidates);
      assert.equal(named.argument, 0);
    }
    const imported = 'import java.util.Set;\r\nclass Entry {List<String> values;}\r\n';
    revision = (
      await session.request('editorUpdate', {
        project,
        expectedRevision: revision,
        documents: [{ file, version: ++version, source: imported, edits: [] }],
      })
    ).value.revision;
    const choices = await assist('imports');
    assert.ok(choices.choices[0].candidates.includes('java.util.List'));
    assert.equal(choices.files.length, 0);
    const organized = await assist('imports', 0, { choices: { List: 'java.util.List' } });
    const text = patch(imported, organized.files[0].edits);
    assert.ok(text.includes('import java.util.List;\r\n'));
    assert.ok(!text.includes('import java.util.Set;'));
    const times = [];
    for (let round = 0; round < 32; round++) {
      const before = performance.now();
      await assist('imports', 0, { choices: { List: 'java.util.List' } });
      times.push(performance.now() - before);
    }
    assert.equal(await readFile(file, 'utf8'), original);
    const child = 'class Entry extends Base {String value(int n){return "child";}}';
    revision = (
      await session.request('update', {
        project,
        expectedRevision: revision,
        files: [
          { action: 'replace', file, version: ++version, source: child },
          { action: 'replace', file: base, version: 2, source: 'class Base {String value(int n){return "base";}}' },
          {
            action: 'add',
            file: join(directory, 'Sibling.java'),
            version: 1,
            source: 'class Sibling extends Base {String value(int n){return "sibling";}}',
          },
        ],
      })
    ).value.revision;
    const hierarchy = await assist('rename', child.indexOf('value'), { name: 'measure' });
    assert.equal(hierarchy.files.length, 3);
    const external = 'class Base implements Runnable {public void run(){}}';
    revision = (
      await session.request('update', {
        project,
        expectedRevision: revision,
        files: [{ action: 'replace', file: base, version: 3, source: external }],
      })
    ).value.revision;
    const contract = await assist('rename', external.indexOf('run()'), { file: base, name: 'go' });
    assert.ok(contract.conflicts.includes('binary_override_contract'));
    assert.equal(contract.files.length, 0);
    const constructor = 'class Entry {Entry(){}}';
    revision = (
      await session.request('update', {
        project,
        expectedRevision: revision,
        files: [{ action: 'replace', file, version: ++version, source: constructor }],
      })
    ).value.revision;
    const constructorPlan = await assist('rename', constructor.lastIndexOf('Entry('), { name: 'Beacon' });
    assert.equal(constructorPlan.files[0].edits.length, 2);
    assert.ok(constructorPlan.files[0].target.endsWith('Beacon.java'));
    const generic = 'class Entry<T> {Entry(int n){} Entry(String n){} void run(){new Entry<String>();}}';
    revision = (
      await session.request('update', {
        project,
        expectedRevision: revision,
        files: [{ action: 'replace', file, version: ++version, source: generic }],
      })
    ).value.revision;
    const constructorSignatures = await assist('signature', generic.indexOf('Entry<String>(') + 'Entry<String>('.length);
    assert.equal(constructorSignatures.candidates.length, 2);
    assert.deepEqual((await assist('signature', generic.indexOf('Entry<String>'))).candidates, constructorSignatures.candidates);
    /** @param {string} source @param {string} token @param {string} [purpose] */
    async function query(source, token, purpose = 'complete') {
      revision = (
        await session.request('editorUpdate', {
          project,
          expectedRevision: revision,
          documents: [{ file, version: ++version, source, edits: [] }],
        })
      ).value.revision;
      return assist(purpose, source.lastIndexOf(token) + token.length);
    }
    const body = '// 星🪐\r\nclass Entry { ArrayL<String> values; }';
    const types = (await query(body, 'ArrayL')).candidates;
    assert.equal(types[0].detail, 'java.util.ArrayList');
    assert.equal(types[0].kind, 'class');
    assert.ok(!types.some(/** @param {{label:string}} item */ (item) => item.label === 'ArrayListSpliterator'));
    const patched = patch(body, [...types[0].imports, types[0]]);
    assert.equal(patched, '// 星🪐\r\nimport java.util.ArrayList;\r\n\r\nclass Entry { ArrayList<String> values; }');
    const ambiguous = 'import java.awt.List; class Entry { Lis values; }';
    const lists = (await query(ambiguous, 'Lis')).candidates;
    const util = lists.find(/** @param {{detail:string}} item */ (item) => item.detail === 'java.util.List');
    assert.equal(util.imports.length, 0);
    assert.equal(patch(ambiguous, [util]), ambiguous.replace('Lis values', 'java.util.List values'));
    const qualified = 'class Entry { java.util.Arr values; }';
    const direct = (await query(qualified, 'Arr')).candidates.find(
      /** @param {{detail:string}} item */ (item) => item.detail === 'java.util.ArrayList',
    );
    assert.equal(direct.imports.length, 0);
    assert.equal(patch(qualified, [direct]), qualified.replace('Arr', 'ArrayList'));
    const member = 'class Entry { void work(){ "test".sub(); } }';
    const sub = (await query(member, '.sub')).candidates.find(
      /** @param {{label:string,parameters:string[]}} item */ (item) => item.label === 'substring' && item.parameters.length === 2,
    );
    assert.equal(sub.owner, 'java.lang.String');
    assert.equal(sub.kind, 'method');
    assert.deepEqual(sub.parameters, ['int', 'int']);
    assert.equal(patch(member, [sub]), member.replace('sub()', 'substring()'));
    const nested = 'class Entry extends Base { void call(String a,int b){} void run(){call(value /* ( */ (2) /* , */, 2);} }';
    const inner = await query(nested, 'val', 'signature');
    assert.deepEqual(
      inner.candidates.map(/** @param {{label:string}} item */ (item) => item.label),
      ['value', 'value'],
    );
    assert.equal(inner.argument, 0);
    for (const marker of ['value', 'value /* ( */ (']) {
      const methods = await assist('signature', nested.indexOf(marker) + marker.length);
      assert.deepEqual(methods.candidates, inner.candidates);
    }
    const outer = await assist('signature', nested.indexOf('*/, 2'));
    assert.equal(outer.candidates[0].label, 'call');
    assert.equal(outer.argument, 0);
    assert.equal((await assist('signature', nested.indexOf(', 2') + 1)).argument, 1);
    const chain = 'class Entry extends Base {void run(){super.value(1).substring(0);}}';
    const inherited = await query(chain, 'super.', 'signature');
    assert.equal(inherited.candidates.length, 2);
    const method = await assist('signature', chain.indexOf('substring'));
    assert.equal(method.candidates[0].label, 'substring');
    assert.equal((await assist('signature', chain.indexOf(';'))).candidates.length, 0);
    const partial = 'class Entry { void call(String first, int second){} void call(Object x,int n){} void run() { call("a,b" /* , */, ';
    const help = await query(partial, ', ', 'signature');
    assert.equal(help.argument, 1);
    assert.equal(help.candidates.length, 2);
    assert.ok(help.candidates.some(/** @param {{names:string[]}} item */ (item) => item.names.join(',') === 'first,second'));
    return {
      passed: true,
      protocol: 4,
      overloads: 2,
      sourceVersions: version,
      importChoices: choices.choices,
      renameEdits: rename.files[0].edits,
      imports: { raw: times, statistics: summarize(times.slice(2)) },
      performance: { rename: renamePerformance, completion: completionPerformance, signature: signaturePerformance },
      hierarchyFiles: hierarchy.files.length,
      binaryContractRejected: true,
    };
  } finally {
    await session.request('close', { project });
  }
}
