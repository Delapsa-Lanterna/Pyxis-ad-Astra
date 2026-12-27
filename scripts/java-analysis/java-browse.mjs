import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sourceScenarios } from './source-scenarios.mjs';

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome @param {string} core */
export async function javaBrowse(session, directory, javaHome, core) {
  const api = 'com.fs.starfarer.api.',
    settings = api + 'SettingsAPI',
    jar = join(core, 'starfarer.api.jar');
  const code =
    'import com.fs.starfarer.api.Global; class Entry { class Nested {} void run(){Global.getSettings().getWeaponSpec("test");} } class Extra{}';
  const { browse, entry, inspect, update, close } = await sourceScenarios(
    session,
    directory,
    javaHome,
    'java-browse',
    [jar, join(core, 'lwjgl.jar'), join(core, 'lwjgl_util.jar')],
    { 'Entry.java': code },
  );
  try {
    const folders = await browse('apiPackages');
    assert.equal(folders.entries[0].typeName, 'com.fs.starfarer.api');

    const templates = {
      modPlugin: ['BaseModPlugin', 'onApplicationLoad'],
      hullmod: ['BaseHullMod', 'applyEffectsBeforeShipCreation'],
      system: ['BaseShipSystemScript', 'apply', 'unapply'],
      weapon: ['EveryFrameWeaponEffectPlugin', 'advance'],
      beam: ['BeamEffectPlugin', 'advance'],
      onHit: ['OnHitEffectPlugin', 'onHit'],
      onFire: ['OnFireEffectPlugin', 'onFire'],
      combat: ['BaseEveryFrameCombatPlugin', 'init', 'advance'],
      campaign: ['BaseCampaignEventListener', 'reportBattleOccurred'],
      systemAI: ['ShipSystemAIScript', 'init', 'advance'],
    };
    for (const [kind, [name, ...hooks]] of Object.entries(templates)) {
      const result = await browse('template', kind, 'example.Signal');
      assert.equal(result.revision, folders.revision);
      assert.equal(result.entries[0].name, name);
      assert.equal(result.entries[0].origin, jar);
      assert.match(result.template, /^package example;\n\nimport /);
      assert.match(result.template, /public class Signal (extends|implements) /);
      for (const hook of hooks) assert.ok(result.template.includes('public void ' + hook + '('), kind + ' ' + hook);
      if (kind === 'campaign') assert.match(result.template, /super\(permaRegister\)/);
      if (kind === 'onHit') assert.match(result.template, /import org\.lwjgl\.util\.vector\.Vector2f;/);
    }
    assert.match(
      (await browse('template', 'beam', 'example.BeamEffectPlugin')).template,
      /implements com\.fs\.starfarer\.api\.combat\.BeamEffectPlugin/,
    );
    assert.equal((await browse('type', 'example.Signal')).total, 0);
    for (const [name, query] of [
      ['unknown', 'Valid'],
      ['onHit', 'bad..Name'],
    ]) {
      const error = await session.request(
        'browse',
        { project: 'java-browse', revision: folders.revision, purpose: 'template', name, query, offset: 0 },
        true,
      );
      assert.equal(error.value.code, 'engine.template_unavailable');
    }
    const nested = await browse('apiTypes', api + 'combat.', 'weapon');
    assert.ok(nested.total > 0);
    for (const type of nested.entries) assert.ok(type.typeName.startsWith(api + 'combat.'));
    const types = await browse('apiTypes');
    assert.equal(types.entries.length, 80);
    const next = await browse('apiTypes', '', '', 80);
    assert.equal(next.total, types.total);
    assert.ok(types.entries.at(-1).typeName < next.entries[0].typeName);
    const selected = await browse('type', api + 'impl.combat.BlinkerEffect');
    assert.equal(selected.entries[0].origin, jar);
    assert.equal(selected.binaryName, api + 'impl.combat.BlinkerEffect');
    const ref = await inspect(selected.declaration.file, 'references', selected.declaration.range.start + 1);
    assert.equal(ref.binaryName, selected.binaryName);
    assert.equal((await browse('type', 'Entry.Nested')).binaryName, 'Entry$Nested');
    assert.ok(selected.parents.includes(api + 'combat.EveryFrameWeaponEffectPlugin'));
    assert.match(selected.declaration.file, /\/BlinkerEffect\.java$/);
    const methods = await browse('apiMethods');
    assert.equal(methods.entries.length, 80);
    const lookup = await browse('apiMethods', '', 'settingsapi getweaponspec');
    const method = lookup.entries.find(
      /** @param {{typeName:string,key:string}} row */ (row) => row.typeName === settings && row.key === 'getWeaponSpec(java.lang.String)',
    );
    assert.ok(method);
    const call = await browse('member', method.typeName, method.key);
    assert.match(call.declaration.file, /\/SettingsAPI\.java$/);
    assert.equal(call.locations.length, 1);
    assert.equal(call.locations[0].file, entry);
    assert.equal(call.locations[0].range.start, code.indexOf('getWeaponSpec'));
    assert.ok((await browse('members', settings)).total >= 80);
    assert.ok((await browse('apiMethods', settings, 'getSprite')).total > 1);
    for (const name of ['Entry', 'Entry$Nested', 'Extra']) assert.equal((await browse('type', name)).declaration.file, entry);
    for (const name of ['missing.Type', 'bad..name']) assert.equal((await browse('type', name)).total, 0);
    const path = join(directory, '..', 'data', 'Sample.java');
    const script = 'package data; public class Sample { static class Nested {} int value=1; int read(){return value;} }';
    const outline = (await inspect(path, 'document', 0, script)).outline;
    assert.equal(outline[0].detail, 'data.Sample');
    assert.equal(outline[1].detail, 'data.Sample$Nested');
    assert.equal((await inspect(path, 'references', script.indexOf('Nested') + 1, script)).binaryName, 'data.Sample$Nested');
    const declaration = await inspect(path, 'declaration', script.lastIndexOf('value'), script);
    assert.equal(declaration.locations[0].range.start, script.indexOf('value'));
    const uses = await inspect(path, 'references', script.indexOf('value'), script);
    assert.equal(uses.locations[0].range.start, script.lastIndexOf('value'));
    assert.equal(uses.binaryName, null);
    assert.equal((await inspect(path, 'document', 0, script.replace('data;', 'other;'))).outline[0].detail, 'other.Sample');
    assert.equal((await browse('type', 'data.Sample')).total, 0);
    assert.equal((await inspect(entry, 'diagnostics')).inspectedFiles, 1);
    await update('class UnsavedEntry {}');
    assert.equal((await browse('type', 'UnsavedEntry')).declaration.file, entry);
    assert.equal((await browse('type', 'Entry')).total, 0);
    assert.deepEqual((await browse('member', settings, method.key)).locations, []);
    return {
      templates: Object.keys(templates).length,
      packages: folders.total,
      types: types.total,
      methods: methods.total,
      calls: call.locations.length,
    };
  } finally {
    await close();
  }
}

/** @param {import('./session.mjs').Session} session @param {string} directory @param {string} javaHome @param {string} core */
export async function literalNavigation(session, directory, javaHome, core) {
  const entryText = [
    'import com.fs.starfarer.api.Global;',
    'class Entry {',
    '  static void getWeaponSpec(String weaponId) {}',
    '  static void forward(String unrelatedName) { Global.getSettings().getWeaponSpec(unrelatedName); }',
    '  void fire() {',
    '    Global.getSettings().getWeaponSpec("pulse");',
    '    getWeaponSpec("pulse"); forward("pulse");',
    '    String label = "pulse"; forward(label);',
    '  }',
    '}',
  ].join('\r\n');
  const other = 'class Other { void use() { Entry.forward("pulse"); com.fs.starfarer.api.Global.getSettings().getWeaponSpec("pulse"); }}';
  const { entry, inspect, update, close } = await sourceScenarios(
    session,
    directory,
    javaHome,
    'literal-navigation',
    ['starfarer.api.jar', 'lwjgl.jar', 'lwjgl_util.jar'].map((name) => join(core, name)),
    { 'Entry.java': entryText, 'Other.java': other },
  );
  try {
    const otherFile = join(directory, 'Other.java');
    for (const file of [entry, otherFile]) {
      const errors = (await inspect(file)).diagnostics.filter(/** @param {{severity:string}} item */ (item) => item.severity === 'error');
      assert.deepEqual(errors, []);
    }
    const method = entryText.indexOf('getWeaponSpec("');
    const api = (await inspect(entry, 'references', method)).locations;
    assert.deepEqual(
      api.map(/** @param {{file:string,range:{start:number}}} row */ (row) => [row.file, row.range.start]),
      [
        [entry, entryText.indexOf('getWeaponSpec(unrelatedName)')],
        [entry, method],
        [otherFile, other.indexOf('getWeaponSpec')],
      ],
    );
    const shadow = await inspect(entry, 'declaration', entryText.lastIndexOf('getWeaponSpec'));
    assert.equal(shadow.locations[0].range.start, entryText.indexOf('getWeaponSpec'));
    const calls = await inspect(entry, 'references', entryText.indexOf('forward'));
    assert.deepEqual(
      calls.locations.map(/** @param {{file:string,range:{start:number}}} row */ (row) => [row.file, row.range.start]),
      [
        [entry, entryText.indexOf('forward("')],
        [entry, entryText.indexOf('forward(label)')],
        [otherFile, other.indexOf('forward')],
      ],
    );

    const points = [...entryText.matchAll(/"pulse"/g)].map((match) => match.index + 2);
    assert.equal(points.length, 4);
    for (const offset of points)
      for (const purpose of ['references', 'occurrences', 'declaration', 'peek']) {
        const result = await inspect(entry, purpose, offset);
        assert.deepEqual(result.locations, [], purpose + ' inside ' + entryText.slice(offset - 17, offset + 5));
        assert.equal(result.binaryName, null);
      }
    await update(other.replace('Entry.forward("pulse");', 'Entry.getWeaponSpec("pulse");'), otherFile);
    assert.equal((await inspect(entry, 'references', entryText.indexOf('forward'))).locations.length, 2);
    const loose = join(directory, '..', 'data', 'Other.java');
    assert.deepEqual((await inspect(loose, 'references', other.lastIndexOf('pulse'), other)).locations, []);
    return { literalPositions: points.length, apiCalls: api.length, wrapperCalls: calls.locations.length };
  } finally {
    await close();
  }
}
