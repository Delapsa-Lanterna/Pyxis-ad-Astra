import assert from 'node:assert/strict';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function sourceExtract(session, directory, javaHome) {
  const { entry, source, assist, update, inspect, accept, close } = await sourceScenarios(
    session,
    directory,
    javaHome,
    'source-extract',
    [],
  );
  let accepted = 0,
    rejected = 0;
  /** @param {string} action @param {string} src @param {string} span @param {string} name @param {RegExp|string} expected */
  async function extract(action, src, span, name, expected) {
    await update(src);
    const at = src.indexOf(span);
    assert.ok(at >= 0);
    const choices = { end: String(at + span.length), indent: '2' };
    assert.ok((await assist('actions', at, { choices })).actions.includes(action));
    const plan = await assist(action, at, { name, choices });
    assert.equal(source.get(entry), src);
    if (typeof expected === 'string') {
      assert.deepEqual(plan.conflicts, [expected]);
      assert.deepEqual(plan.files, []);
      rejected++;
      return;
    }
    const text = await accept(plan);
    assert.match(text, expected);
    assert.deepEqual(
      (await inspect()).diagnostics.filter(/** @param {{severity:string}} d */ (d) => d.severity === 'error'),
      [],
    );
    accepted++;
  }
  try {
    const sample = 'class Entry {\r\n  static String run(String name, int a) {\r\n    // 🪐\r\n    return name.substring(a);\r\n  }\r\n}';
    await extract(
      'extractLocal',
      sample,
      'name.substring(a)',
      'suffix',
      /\/\/ 🪐\r\n {4}final String suffix = name\.substring\(a\);\r\n {4}return suffix;/,
    );
    await extract(
      'extractMethod',
      sample,
      'return name.substring(a);',
      'suffix',
      /return suffix\(name, a\);\r\n {2}}\r\n {2}private static String suffix\(String name, int a\)/,
    );
    await extract(
      'extractMethod',
      'class Entry { int n; void run(int value){ int x = value*2; n += x; } }',
      'int x = value*2; n += x;',
      'increase',
      /private void increase\(int value\) \{\s+int x = value \* 2;\s+n \+= x;/,
    );
    await extract(
      'extractMethod',
      'class Entry { int run(java.io.InputStream s) throws java.io.IOException {return s.read();}}',
      's.read()',
      'readByte',
      /readByte\(java.io.InputStream s\) throws java.io.IOException/,
    );
    await extract(
      'extractMethod',
      'class Entry { int run(int n){return n /* factor */ * 9;} }',
      'n /* factor */ * 9',
      'scale',
      /return n \/\* factor \*\/ \* 9;/,
    );
    await extract('extractMethod', 'class Entry { int run(int n) { int x=n; return x; } }', 'int x=n;', 'calc', 'extract_output');
    await extract('extractLocal', sample, 'name.substring', 'suffix', 'extract_selection');
    await extract('extractLocal', sample, 'name.substring(a)', 'name', 'local_name_collision');
    await extract('extractLocal', sample, 'name.substring(a)', 'class', 'invalid_identifier');
    const branch = 'class Entry { boolean run(boolean b,String name){ return b && name.isEmpty(); } }';
    await extract('extractLocal', branch, 'name.isEmpty()', 'empty', 'extract_order');
    await extract('extractMethod', branch, 'name.isEmpty()', 'empty', /b && empty\(name\)/);
    for (const change of ['x++', 'x=4', '--x', 'x+=1']) {
      const src = 'class Entry { int run(int x) {return x + (' + change + ');} }';
      await extract('extractLocal', src, change, 'value', 'extract_order');
      await extract('extractMethod', src, change, 'value', 'extract_flow');
    }
    return { accepted, rejected };
  } finally {
    await close();
  }
}
