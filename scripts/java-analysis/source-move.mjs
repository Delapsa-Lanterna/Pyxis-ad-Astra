import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function sourceMove(session, directory, javaHome) {
  const original =
    '// 🪐\r\npackage old; // keep\r\npublic class Entry {public Helper read(){return new Helper();} public static class Inner{}}';
  const use = 'package other;\nimport old.Entry;\nclass Use {Entry ref; old.Entry.Inner detail; String hint="old.Entry";}';
  const { update, source, assist, inspect, accept, close } = await sourceScenarios(session, directory, javaHome, 'move-type', [], {
    'old/Entry.java': original,
    'old/Helper.java': 'package old; public class Helper {int size(){return 3;}}',
    'old/Private.java': 'package old; class Private {}',
    'old/Caller.java': 'package old;\nclass Caller {Entry ref;}',
    'other/Use.java': use,
    'other/Entry.java': 'package other; public class Entry {}',
    'dest/pkg/Place.java': 'package dest.pkg; class Place { old.Entry ref; }',
  });
  const file = join(directory, 'old/Entry.java'),
    target = join(directory, 'dest/pkg/Entry.java'),
    caller = join(directory, 'old/Caller.java');
  /** @param {string} name */
  const move = (name) => assist('moveType', 0, { name, file });
  try {
    for (const [name, reason] of /** @type {const} */ ([
      ['old', 'move_same_package'],
      ['../bad', 'move_package_name'],
      ['not.present', 'move_package_path'],
      ['other', 'type_file_collision'],
    ])) {
      const rejected = await move(name);
      assert.deepEqual(rejected.conflicts, [reason]);
      assert.deepEqual(rejected.files, []);
    }
    await update('package old; public class Entry {Private p;public static class Inner{}}', file);
    assert.deepEqual((await move('dest.pkg')).conflicts, ['move_visibility']);
    await update('package old; public class Entry extends Helper {public int size(){return 1;}public static class Inner{}}', file);
    assert.deepEqual((await move('dest.pkg')).conflicts, ['move_binding']);
    await update(original, file);
    const plan = await move('dest.pkg');
    assert.deepEqual(plan.conflicts, []);
    assert.equal(plan.files.length, 4);
    assert.deepEqual(plan.affectedTypes, ['old.Entry', 'old.Entry$Inner']);
    await accept(plan);
    assert.ok(source.has(target) && !source.has(file));
    assert.match(source.get(target), /^\/\/ 🪐\r\npackage dest\.pkg; \/\/ keep\r\n\r\nimport old\.Helper;/);
    assert.match(source.get(caller), /import dest\.pkg\.Entry;/);
    assert.equal(
      source.get(join(directory, 'other/Use.java')),
      use.replace('import old.Entry', 'import dest.pkg.Entry').replace('old.Entry.Inner', 'dest.pkg.Entry.Inner'),
    );
    assert.equal((await inspect(caller, 'declaration', source.get(caller).indexOf('Entry ref'))).locations[0].file, target);
    for (const path of source.keys())
      assert.deepEqual(
        (await inspect(path)).diagnostics.filter(/** @param {{severity:string}} d */ (d) => d.severity === 'error'),
        [],
      );
    await assert.rejects(readFile(target), { code: 'ENOENT' });
    return { files: plan.files.length, checked: source.size };
  } finally {
    await close();
  }
}
