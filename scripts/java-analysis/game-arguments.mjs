import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome @param {string} core */
export async function gameArguments(session, directory, javaHome, core) {
  const settings = {
    getWeaponSpec: 'weapon',
    getProjectileSpec: 'projectile',
    getMissileSpec: 'projectile',
    getHullSpec: 'ship',
    getSkillSpec: 'skill',
    getVariant: 'variant',
    doesVariantExist: 'variant',
    getShipSystemSpec: 'system',
    getAbilitySpec: 'abilities',
    getMarketConditionSpec: 'marketConditions',
    getHullModSpec: 'hullmods',
    getFighterWingSpec: 'wings',
    getCommoditySpec: 'commodities',
    getFactionSpec: 'faction',
    getIndustrySpec: 'industries',
    getSpecialItemSpec: 'specialItems',
    getSprite: 'texture',
    loadTexture: 'texture',
    unloadTexture: 'texture',
    loadTextureConvertBlackToAlpha: 'texture',
  };
  const preamble = 'import com.fs.starfarer.api.Global;\r\n';
  const code =
    preamble +
    [
      'class Entry { void getWeaponSpec(String id) {}',
      'void run() throws Exception { var s = Global.getSettings();',
      '// 舰船 🪐 s.getWeaponSpec("test");',
      'String value = "test"; getWeaponSpec("test"); s.getWeaponSpec(value);',
      's.getWeaponSpec("te" + "st"); s.getSprite("test","test"); s.getSprite("test","test",true);',
      ...Object.keys(settings).map((method) => 's.' + method + '("test");'),
      'Global.getSector().getFaction("test");',
      's.getWeaponSpec(("te\\u0073t")); s.getWeaponSpec("");',
      '}}',
    ].join('\r\n');
  const second = preamble + 'class Other { void use(){ Global.getSettings().getWeaponSpec("test"); } }';
  const { entry, inspect, update, close } = await sourceScenarios(
    session,
    directory,
    javaHome,
    'game-arguments',
    ['starfarer.api.jar', 'lwjgl.jar', 'lwjgl_util.jar'].map((name) => join(core, name)),
    { 'Entry.java': code, 'Other.java': second },
  );
  try {
    const doc = await inspect();
    assert.deepEqual(
      doc.diagnostics.filter(/** @param {{severity:string}} item */ (item) => item.severity === 'error'),
      [],
    );
    const facts = doc.gameArguments;
    assert.deepEqual(
      facts.map(/** @param {{method:string,target:string}} a */ (a) => [a.method, a.target]),
      [...Object.entries(settings), ['getFaction', 'faction'], ['getWeaponSpec', 'weapon'], ['getWeaponSpec', 'weapon']],
    );
    for (const [i, hit] of facts.entries()) {
      const { start, end } = hit.range;
      assert.equal(hit.value, i === facts.length - 1 ? '' : 'test');
      assert.equal(code.slice(start - 1, end + 1), i === facts.length - 2 ? '"te\\u0073t"' : '"' + hit.value + '"');
      assert.deepEqual((await inspect(entry, 'game', start)).gameArguments, [hit]);
    }
    const offset = facts[0].range.start;
    for (const point of ['String value = "test"', ' getWeaponSpec("test"', 's.getSprite("test"', 's.getWeaponSpec("te" +']) {
      const pos = code.indexOf(point) + point.indexOf('"') + 1;
      assert.equal((await inspect(entry, 'game', pos)).gameArguments?.length ?? 0, 0);
    }
    assert.equal((await inspect(entry, 'occurrences', offset + 1)).locations.length, 2);
    const locations = (await inspect(entry, 'references', offset + 2)).locations;
    assert.equal(locations.length, 3);
    assert.deepEqual(locations[0].range, facts[0].range);
    assert.equal(locations[0].context, 'Entry.run');
    assert.equal(locations[2].file, join(directory, 'Other.java'));
    assert.equal((await inspect(entry, 'references', facts.at(-1).range.start)).locations.length, 0);
    assert.equal(
      (await inspect(entry, 'references', facts.find(/** @param {{target:string}} a */ (a) => a.target === 'texture').range.start))
        .locations.length,
      4,
    );
    await update(second.replace('"test"', '"sample"'), join(directory, 'Other.java'));
    assert.equal((await inspect(entry, 'references', offset)).locations.length, 2);
    const loose = join(directory, '..', 'data', 'Other.java');
    assert.equal((await inspect(loose, 'document', 0, second)).gameArguments[0].target, 'weapon');
    assert.equal((await inspect(loose, 'references', second.indexOf('"test"') + 1, second)).locations.length, 3);
    await update('class Entry { void run(){ missing.getWeaponSpec("test"); }}');
    assert.equal((await inspect()).gameArguments?.length ?? 0, 0);
    return { methods: Object.keys(settings).length + 1, arguments: facts.length, locations: locations.length };
  } finally {
    await close();
  }
}
