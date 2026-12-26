import assert from 'node:assert/strict';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome @param {string} api */
export async function sourceImports(session, directory, javaHome, api) {
  const { update, assist, inspect, accept, close } = await sourceScenarios(session, directory, javaHome, 'import-preview', [api]);
  const expectClean = async () => {
    const result = await inspect();
    assert.deepEqual(
      result.diagnostics.filter(/** @param {{severity:string}} issue */ (issue) => issue.severity === 'error'),
      [],
    );
  };
  try {
    const note = '// 星🪐 · 说明';
    const nested = 'import java.util.Set; ' + note + '\r\nimport java.util.Map;\r\nclass Entry { Map.Entry<String,String> x; }';
    await update(nested);
    const organized = await accept(await assist('imports'));
    assert.ok(organized.includes(note + '\r\nimport java.util.Map;'));
    assert.ok(!organized.includes('java.util.Set'));
    await expectClean();
    for (const source of [
      'import java.util.Map;\nclass Entry { Object f=Map.Entry.comparingByKey(); }',
      'import static java.util.Collections.*;\nclass Entry {Object run(){return emptyList();}}',
      'class Entry { static int X; int a=X; }',
    ]) {
      await update(source);
      assert.deepEqual((await assist('imports')).files, []);
      await expectClean();
    }
    await update('import java.util.Map;\nimport java.util.Map;\nclass Entry {Map<String,String> entries;}');
    const cleaned = await accept(await assist('unusedImports'));
    assert.equal(cleaned.match(/import/g)?.length, 1);
    await expectClean();
    const src = note + '\r\nclass Entry { void test(){Global.getSettings();} }';
    await update(src);
    const fixed = await accept(await assist('quickImport', src.indexOf('Global') + 2));
    assert.ok(fixed.includes('import com.fs.starfarer.api.Global;'));
    assert.ok(fixed.startsWith(note + '\r\n'));
    await expectClean();
    const ambiguous = 'import java.util.Set;\r\nclass Entry {List<String> items;}\r\n';
    await update(ambiguous);
    const ambiguousPlan = await assist('imports');
    assert.ok(ambiguousPlan.choices[0].candidates.includes('java.util.List'));
    assert.ok(ambiguousPlan.choices[0].candidates.includes('java.awt.List'));
    const collision = await assist('imports', 0, { choices: { List: 'java.awt.List' } });
    assert.deepEqual(collision.conflicts, ['edit_compilation_changed']);
    assert.deepEqual(collision.files, []);
    const chosen = await accept(await assist('imports', 0, { choices: { List: 'java.util.List' } }));
    assert.equal(chosen, ambiguous.replace('util.Set', 'util.List'));
    await expectClean();
    const raw = 'class Entry{void foo(){int x=1;}}\r\n';
    await update('\ufeff' + raw);
    const marked = await accept(await assist('format', 0, { choices: { indent: 'tab' } }));
    assert.equal(marked, '\ufeffclass Entry {\r\n\tvoid foo() {\r\n\t\tint x = 1;\r\n\t}\r\n}\r\n');
    const plain = await accept(await assist('removeBom'));
    assert.equal(plain, marked.slice(1));
    await expectClean();
    const prefix = 'class Entry {\r\n    ',
      suffix = '\r\n    int   other( ){return  2;}\r\n}';
    const selected = 'int    test( ){return  1;}';
    await update(prefix + selected + suffix);
    const formatted = await accept(
      await assist('format', prefix.length, { choices: { end: String(prefix.length + selected.length), indent: '4' } }),
    );
    assert.equal(formatted, prefix + 'int test() {\r\n        return 1;\r\n    }' + suffix);
    await expectClean();
    return { nested: organized, quick: fixed, choices: ambiguousPlan.choices[0].candidates, format: formatted, cleaned };
  } finally {
    await close();
  }
}
