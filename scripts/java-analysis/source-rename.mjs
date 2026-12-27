import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function renameChecks(session, directory, javaHome) {
  const { source, update, assist, inspect, accept, close } = await sourceScenarios(session, directory, javaHome, 'rename-safety', [], {
    'Entry.java': 'public class Entry {}',
    'Other.java': 'class Other {}',
    'Incomplete.java': 'class Incomplete { Unknown stillMissing; }',
  });
  const other = join(directory, 'Other.java');
  /** @param {string} file */
  const errors = async (file) =>
    (await inspect(file)).diagnostics.filter(/** @param {{severity:string}} d */ (d) => d.severity === 'error');
  try {
    const results = [];
    const cases = /** @type {const} */ ([
      ['public class Entry { public String label(){return "x";} }', 'class Other {}', 'label', 'toString', 'rename_override'],
      ['public class Entry { public Class<?> label(){return null;} }', 'class Other {}', 'label', 'getClass', 'edit_compilation_changed'],
      [
        'public class Entry { int label(){return 1;} }',
        'class Other extends Entry { int size(){return 2;} }',
        'label',
        'size',
        'rename_override',
      ],
      [
        'public class Entry { int label(String s){return 1;} int size(Object o){return 2;} }',
        'class Other { int run(Entry e){return e.size("hello");} }',
        'label',
        'size',
        'method_binding_changed',
      ],
      [
        'public class Entry { int stamp=1; }',
        'class Other { int value=2; class Inner extends Entry { int read(){return value;} } }',
        'stamp',
        'value',
        'rename_binding',
      ],
      ['public class Entry {}', 'class Other { String value; }', 'Entry', 'String', 'rename_binding'],
      ['import java.util.List; public class Entry { List<String> names; }', 'class Other {}', 'Entry', 'List', 'edit_compilation_changed'],
    ]);
    for (const [text, caller, from, name, reason] of cases) {
      await update(text);
      await update(caller, other);
      assert.deepEqual(await errors(join(directory, 'Entry.java')), []);
      assert.deepEqual(await errors(other), []);
      const plan = await assist('rename', text.indexOf(from), { name });
      results.push({ name, reason, conflicts: plan.conflicts, files: plan.files.length });
      assert.deepEqual(await errors(other), []);
    }
    const parent = 'public class Entry { public int label(){return 1;} }';
    const subclass = 'class Other extends Entry { @Override public int label(){return 2;} int call(Entry e){return e.label();} }';
    await update(parent);
    await update(subclass, other);
    const family = await assist('rename', parent.indexOf('label'), { name: 'measure' });
    assert.equal(await accept(family), parent.replace('label', 'measure'));
    assert.equal(source.get(other), subclass.replaceAll('label', 'measure'));
    assert.deepEqual(await errors(other), []);
    assert.equal(
      (await inspect(other, 'declaration', source.get(other).lastIndexOf('measure'))).locations[0].file,
      join(directory, 'Entry.java'),
    );
    const factory = 'public class Entry { public static <X> Entry make(){return null;} }';
    const caller = 'class Other { java.util.function.Supplier<Entry> f = Entry::<java.util.List<String>> /* make */ make; }';
    await update(factory);
    await update(caller, other);
    const reference = await assist('rename', factory.indexOf('make'), { name: 'create' });
    assert.equal(await accept(reference), factory.replace('make', 'create'));
    assert.equal(source.get(other), caller.replace('make;', 'create;'));
    assert.deepEqual(await errors(other), []);
    assert.equal(
      (await inspect(other, 'declaration', source.get(other).lastIndexOf('create'))).locations[0].range.start,
      factory.indexOf('make'),
    );
    const nested = 'public class Entry { public Entry(){} public static class Handler {} }';
    const consumer = 'class Other { Entry make(){return new Entry();} Entry.Handler h; }';
    await update(nested);
    await update(consumer, other);
    const member = await assist('rename', nested.indexOf('Handler'), { name: 'Effect' });
    const plan = await assist('rename', nested.indexOf('Entry()'), { name: 'Beacon' });
    const destination = join(directory, 'Beacon.java');
    assert.deepEqual(member.conflicts, []);
    assert.equal(member.files.length, 2);
    assert.deepEqual(plan.conflicts, []);
    assert.equal(plan.files.length, 2);
    assert.equal(await accept(plan), nested.replaceAll('Entry', 'Beacon'));
    const updated = consumer.replaceAll('Entry', 'Beacon');
    assert.equal(source.get(other), updated);
    assert.deepEqual(await errors(destination), []);
    assert.deepEqual(await errors(other), []);
    assert.equal((await inspect(other, 'declaration', updated.indexOf('Beacon'))).locations[0].file, destination);
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    assert.deepEqual(
      { results, type: plan.affectedTypes, nested: member.affectedTypes },
      {
        results: results.map(({ name, reason }) => ({ name, reason, conflicts: [reason], files: 0 })),
        type: ['Entry', 'Entry$Handler'],
        nested: ['Entry$Handler'],
      },
    );
    return { results, files: plan.files.length, nested: member.affectedTypes };
  } finally {
    await close();
  }
}
