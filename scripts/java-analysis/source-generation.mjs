import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome @param {string} core */
export async function sourceGeneration(session, directory, javaHome, core) {
  const { entry, source, update, assist, inspect, accept, close } = await sourceScenarios(
    session,
    directory,
    javaHome,
    'source-generation',
    ['starfarer.api.jar', 'lwjgl.jar', 'lwjgl_util.jar'].map((name) => join(core, name)),
  );
  const entries = /** @type {[string,string,number][]} */ ([]);
  /** @param {string} action @param {string} [word] */
  async function generate(action, word = 'Entry') {
    const pos = source.get(entry).indexOf(word) + 1;
    const offered = await assist('actions', pos);
    assert.ok(offered.actions.includes(action), JSON.stringify(offered));
    const result = await accept(await assist(action, pos, { choices: { indent: '2' } }));
    const facts = await inspect();
    assert.deepEqual(
      facts.diagnostics.filter(/** @param {{severity:string}} issue */ (issue) => issue.severity === 'error'),
      [],
    );
    const after = await assist('actions', result.indexOf(word) + 1);
    assert.ok(!after.actions.includes(action));
    entries.push([action, word, result.length]);
    return result;
  }
  try {
    await update('class Entry { int age; boolean isReady; final String tag="tag"; }');
    const constructor = await generate('constructor');
    assert.match(constructor, /Entry\(\)/);
    assert.match(constructor, /Entry\(int age, boolean isReady\)/);
    assert.match(await generate('getters'), /boolean isReady\(\)/);
    const setters = await generate('setters');
    assert.match(setters, /setReady\(boolean isReady\)/);
    assert.doesNotMatch(setters, /setTag/);
    await update('class Entry {String name; int count;}');
    assert.doesNotMatch(await generate('getters', 'name'), /getCount/);
    await update('class Entry implements Runnable {\r\n  /** comment */\r\n  public void run() {}\r\n}');
    assert.match(await generate('addOverride', 'run()'), /comment \*\/\r\n {2}@Override\r\n {2}public/);
    await update('class Entry implements java.util.function.Function<Integer,String> {}');
    assert.match(await generate('implement'), /String apply\(Integer /);
    await update('interface Base { Object signal(); } interface Child extends Base { String signal(); } class Entry implements Child {}');
    assert.match(await generate('implement'), /String signal\(\)/);
    for (const [name, expected] of /** @type {const} */ ([
      ['EveryFrameWeaponEffectPlugin', /WeaponAPI weapon/],
      ['BeamEffectPlugin', /BeamAPI beam/],
      ['OnHitEffectPlugin', /ApplyDamageResultAPI damageResult/],
      ['ShipSystemAIScript', /Vector2f collisionDangerDir/],
    ])) {
      await update('class Entry implements com.fs.starfarer.api.combat.' + name + ' {}');
      const generated = await generate('implement');
      assert.match(generated, expected);
      assert.doesNotMatch(generated, /\barg\d+\b/);
    }
    const raw =
      'import com.fs.starfarer.api.combat.*;\r\nclass Entry { void use(EveryFrameWeaponEffectPlugin p) { p.advance(1f,null,null); } }';
    await update(raw);
    const offset = raw.indexOf('advance');
    const hover = await inspect(entry, 'hover', offset);
    assert.match(hover.origin, /starfarer\.api\.zip$/i);
    assert.ok(hover.documentation.length > 0);
    const target = (await inspect(entry, 'declaration', offset)).locations[0];
    const doc = await inspect(target.file, 'source');
    assert.equal(doc.archiveKind, 'attached');
    assert.equal(doc.source.slice(target.range.start, target.range.end), 'advance');
    const signature = await assist('signature', raw.indexOf('1f') + 1);
    assert.deepEqual(signature.candidates[0].names, ['amount', 'engine', 'weapon']);
    await update(raw.replace('advance(1f,null,null)', 'adv'));
    const completion = await assist('complete', offset + 3);
    assert.deepEqual(
      completion.candidates.find(/** @param {{label:string}} item */ (item) => item.label === 'advance').names,
      signature.candidates[0].names,
    );
    return { entries, source: doc.origin, parameters: signature.candidates[0].names };
  } finally {
    await close();
  }
}
