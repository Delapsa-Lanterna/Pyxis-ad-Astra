import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome */
export async function sourceSignature(session, directory, javaHome) {
  const declaration =
    'class Entry { static String size(String text, int n){return text+n;} static int size(int count,int value){return count*value;} }';
  const calls = '/** {@link Entry#size(String, int)} */ class Caller { String label=Entry.size("x",2)+Entry.size(3,4); }';
  const caller = join(directory, 'Caller.java');
  const { entry, source, assist, inspect, accept, update, close } = await sourceScenarios(session, directory, javaHome, 'signature', [], {
    'Entry.java': declaration,
    'Caller.java': calls,
  });
  /** @param {string} order */
  const orderPlan = (order) => assist('changeSignature', source.get(entry).indexOf('size(') + 1, { choices: { order } });
  /** @param {string} owner @param {string} other @param {string} expected @param {string} [order] */
  async function blocked(owner, other, expected, order = '1,0') {
    await update(owner);
    await update(other, caller);
    const result = await orderPlan(order);
    assert.deepEqual(result.conflicts, [expected]);
    assert.deepEqual(result.files, []);
  }
  try {
    const start = calls.indexOf('size("x"') + 1;
    assert.deepEqual((await assist('changeSignature', start, { file: caller })).parameters, ['text · String', 'n · int']);
    assert.ok((await assist('actions', start, { file: caller })).actions.includes('changeSignature'));
    const plan = await orderPlan('1,0');
    assert.equal(plan.files.length, 2);
    assert.equal(await accept(plan), declaration.replace('String text, int n', 'int n, String text'));
    assert.equal(source.get(caller), calls.replace('size(String, int)', 'size(int, String)').replace('size("x",2)', 'size(2,"x")'));
    for (const file of [entry, caller])
      assert.deepEqual(
        (await inspect(file)).diagnostics.filter(/** @param {{severity:string}} d */ (d) => d.severity === 'error'),
        [],
      );
    await update('class Entry {static String size(String a,String b,String c){return a+b+c;}}');
    await update('class Caller {String s=Entry.size("a","b","c");}', caller);
    assert.match(await accept(await orderPlan('2,0,1')), /String c,String a,String b/);
    assert.match(source.get(caller), /size\("c","a","b"\)/);
    await blocked(declaration, calls, 'signature_order', '0,0');
    await blocked(declaration, calls.replace('"x",2', '/* id */ "x",2'), 'signature_comments');
    await blocked(declaration, 'class Caller {int n; String r=Entry.size("a", n++);}', 'signature_effect');
    await blocked(declaration, 'class Caller {String run(Integer n){return Entry.size("a", n);}}', 'signature_effect');
    await blocked(declaration, 'class Caller {java.util.function.BiFunction<String,Integer,String> f=Entry::size;}', 'signature_reference');
    const instance = 'class Entry {int size(String s,int i){return i;}}';
    await blocked(instance, 'class Caller extends Entry {int size(String s,int i){return i;}}', 'signature_override');
    await blocked(instance, 'class Caller extends Entry {int size(int i,String s){return i;}}', 'signature_override');
    await blocked(
      instance.replace('Entry', 'Entry extends Caller'),
      'class Caller {int size(int i,String s){return i;}}',
      'signature_override',
    );
    await blocked(
      'class Entry {static int size(String s,int i){return i;} static int size(Object i,Object s){return 0;} }',
      'class Caller {int r=Entry.size(2,"test"); }',
      'method_binding_changed',
    );
    return { callers: plan.files.length - 1, documentLink: true, sameType: true, overloads: true };
  } finally {
    await close();
  }
}
