import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

/** @typedef {import('./process.mjs').Run} Run */
/** @typedef {{path:string,oldPath?:string,beforeHash:string|null,afterHash:string|null,directory?:boolean}} FileVersion */
/** @typedef {{operation:string,kind:string,id:string,path:string,affectedPaths:string[],associated?:string,overwrites?:string[],javaEdits?:unknown[]}} Change */
/** @typedef {{planId:string,changes:Change[],files:FileVersion[]}} Review */
/** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */

const ship = 'data/hulls/nested/unit.ship';
const renamed = 'data/hulls/nested/next.ship';
const ships = 'data/hulls/ship_data.csv';
const descriptions = 'data/strings/descriptions.csv';
const variant = 'data/variants/child.variant';
const parent = 'data/variants/parent.variant';
const weapons = 'data/weapons/weapon_data.csv';
const weapon = 'data/weapons/laser.wpn';
const existing = 'data/weapons/existing.wpn';
const replacement = 'starsector-core/data/weapons/proj/fresh.proj';
const projectile = 'data/weapons/proj/obsolete.proj';
const missions = 'data/missions/mission_list.csv';
const mission = 'data/missions/intro';
const moved = 'data/missions/opening';
const javaBody =
  'class MissionDefinition { static class Missions { int intro; } static class Data { Missions missions; } int get(Data data) { return data.missions.intro; } } // data.missions.intro\n';
const javaSource = 'package data.missions.intro;\n' + javaBody;
const javaMoved = 'package data.missions.opening;\n' + javaBody;
const strings = 'data/strings/strings.json';
const access = ['--access', 'apply'];
const grants = [...access, '--allow-delete', '--allow-replace'];
const operations = [
  { operation: 'rename', kind: 'shipSpec', id: 'unit', nextId: 'next' },
  {
    operation: 'create',
    kind: 'weapon',
    id: 'laser',
    value: { name: '光束', OPs: 3, 'damage/second': 40 },
    associated: 'overwrite',
    allowOverwrite: true,
  },
  { operation: 'rename', kind: 'variant', id: 'child', nextId: 'module', keepFilename: true },
  { operation: 'delete', kind: 'projectile', id: 'obsolete', confirmed: true },
  { operation: 'rename', kind: 'mission', id: 'intro', nextId: 'opening' },
  { operation: 'create', kind: 'config', id: 'strings', value: { group: { greeting: '你好🌠' } } },
  { operation: 'set_field', kind: 'weapon', id: 'existing', field: 'OPs', expected: 7, value: 8 },
  { operation: 'set_field', kind: 'weaponSpec', id: 'existing', field: '/projectileSpecId', expected: 'obsolete', value: 'fresh' },
];
const affected = [
  [ship, renamed, ships, descriptions],
  [weapons, weapon],
  [variant, parent],
  [projectile],
  [missions, mission, moved],
  [strings],
  [weapons],
  [existing],
];
const destinations = [renamed, ships, descriptions, weapons, weapon, existing, variant, parent, projectile, missions, moved, strings];

/** @param {string} project */
async function snapshot(project) {
  /** @type {Map<string,Buffer>} */
  const files = new Map();
  for (const entry of await readdir(project, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), entry.name);
    const path = join(entry.parentPath, entry.name);
    files.set(relative(project, path).replaceAll('\\', '/'), await readFile(path));
  }
  return files;
}

/** @param {string} cwd @param {string} label */
async function fixture(cwd, label) {
  const project = join(cwd, '实体 ' + label);
  await mkdir(project);
  const game = join(cwd, '游戏 ' + label);
  await mkdir(dirname(join(game, replacement)), { recursive: true });
  await mkdir(join(game, 'mods'));
  await writeFile(join(game, replacement), '{"id":"fresh","width":2}', { flag: 'wx' });
  /** @type {Record<string,string|Buffer>} */
  const files = {
    'mod_info.json': JSON.stringify({ id: 'external_entities_' + label, name: '实体测试', version: '1', gameVersion: '0.98a' }),
    [ship]: '{"hullId":"unit","hullName":"First","width":4, # preserve\r\n"extra":1e0}',
    [ships]: 'id,name,mass,shield type,hitpoints\r\nunit,First,3,NONE,10\r\n',
    [descriptions]: 'id,type,text1\nunit,SHIP,文字\nunit,WEAPON,Other\n',
    [variant]: '{"variantId":"child","hullId":"base","weaponGroups":[],"unknown":true} # keep',
    [parent]: '{"variantId":"parent","hullId":"base","weaponGroups":[],"modules":{"S":"child"}}',
    [weapons]: 'id,name,OPs,damage/second\n#disabled,Off,0,0\nexisting,保留,7,0\n',
    [weapon]: '{"id":"laser","obsolete":true}',
    [existing]: '{"id":"existing","projectileSpecId":"obsolete","unknown":1e0}',
    [projectile]: '{"id":"obsolete","width":1}',
    [missions]: 'mission,name\nintro,开始\n#disabled,Disabled\n',
    [mission + '/descriptor.json']: '{"title":"Start","extra":true}',
    [mission + '/mission_text.txt']: '章节 🌠\r\n',
    [mission + '/MissionDefinition.java']: javaSource,
    [mission + '/image.png']: Buffer.from([0, 255, 7, 2]),
  };
  for (const [name, bytes] of Object.entries(files)) {
    const path = join(project, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
  }
  await mkdir(join(project, mission, 'empty'));
  return { project, game, before: await snapshot(project), sources: await snapshot(game) };
}

/** @param {Buffer|undefined} bytes */
function digest(bytes) {
  return bytes === undefined ? null : createHash('sha256').update(bytes).digest('hex');
}

/** @param {Map<string,Buffer>} files @param {string} directory */
function missionDigest(files, directory) {
  const names = ['MissionDefinition.java', 'descriptor.json', 'empty', 'image.png', 'mission_text.txt'];
  const entries = names.map((name) => [name, name === 'empty' ? null : digest(files.get(directory + '/' + name))]);
  return digest(Buffer.from(JSON.stringify(entries)));
}

/** @param {Fixture} sample @param {Review} review */
async function checkPreview({ before, project, game, sources }, review) {
  assert.deepEqual(await snapshot(game), sources);
  assert.match(review.planId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await snapshot(project), before);
  assert.deepEqual(
    review.changes.map(({ operation, kind, id }) => [operation, kind, id]),
    operations.map(({ operation, kind, id }) => [operation, kind, id]),
  );
  assert.deepEqual(
    review.changes.map((change) => (change.operation === 'set_field' ? [change.path] : change.affectedPaths.toSorted())),
    affected.map((paths) => paths.toSorted()),
  );
  assert.equal(review.changes[1]?.associated, 'overwrite');
  assert.deepEqual(review.changes[1]?.overwrites, [weapon]);
  const offset = Buffer.byteLength('package data.missions.');
  assert.deepEqual(review.changes[4]?.javaEdits, [
    {
      member: 'MissionDefinition.java',
      encoding: 'utf-8',
      startByte: offset,
      endByte: offset + Buffer.byteLength('intro'),
      before: 'intro',
      after: 'opening',
    },
  ]);
  assert.deepEqual(review.files.map((file) => file.path).sort(), destinations.toSorted());
  for (const file of review.files) {
    const oldPath = file.path === renamed ? ship : file.path === moved ? mission : undefined;
    assert.equal(file.oldPath, oldPath);
    if (file.path === moved) {
      assert.equal(file.directory, true);
      assert.equal(file.beforeHash, missionDigest(before, mission));
    } else {
      assert.equal(file.beforeHash, digest(before.get(oldPath ?? file.path)), file.path);
    }
    if (file.path === projectile) assert.equal(file.afterHash, null);
    else assert.match(file.afterHash ?? '', /^[a-f0-9]{64}$/);
    assert.notEqual(file.beforeHash, file.afterHash, file.path);
  }
}

/** @param {Fixture} sample @param {Review} review @param {{files:FileVersion[],committed:boolean,verified:boolean,planId:string}} receipt */
async function checkPublished({ before, project, game, sources }, review, receipt) {
  assert.deepEqual(await snapshot(game), sources);
  assert.equal(receipt.planId, review.planId);
  assert.equal(receipt.committed, true);
  assert.equal(receipt.verified, true);
  assert.deepEqual(receipt.files, review.files);
  const after = await snapshot(project);
  for (const file of receipt.files) {
    const hash = file.directory ? missionDigest(after, moved) : digest(after.get(file.path));
    assert.equal(file.afterHash, hash, file.path);
  }
  const expected = [...before.keys()]
    .filter((path) => path !== projectile)
    .map((path) => (path === ship ? renamed : path.replace(mission + '/', moved + '/')));
  assert.deepEqual([...after.keys()].sort(), [...expected, strings].sort());
  assert.deepEqual(after.get('mod_info.json'), before.get('mod_info.json'));
  assert.equal(after.get(renamed)?.toString(), before.get(ship)?.toString().replace('"unit"', '"next"'));
  assert.equal(after.get(ships)?.toString(), before.get(ships)?.toString().replace('unit,First', 'next,First'));
  assert.equal(after.get(descriptions)?.toString(), before.get(descriptions)?.toString().replace('unit,SHIP', 'next,SHIP'));
  assert.equal(after.get(variant)?.toString(), before.get(variant)?.toString().replace('"child"', '"module"'));
  assert.equal(after.get(parent)?.toString(), before.get(parent)?.toString().replace('"child"', '"module"'));
  assert.equal(after.get(weapons)?.toString(), 'id,name,OPs,damage/second\n#disabled,Off,0,0\nexisting,保留,8,0\nlaser,光束,3,40\n');
  assert.match(after.get(weapon)?.toString() ?? '', /"?specClass"?\s*:\s*"beam"/);
  assert.ok(!after.get(weapon)?.includes('obsolete'));
  assert.equal(after.get(existing)?.toString(), before.get(existing)?.toString().replace('"obsolete"', '"fresh"'));
  assert.match(after.get(strings)?.toString() ?? '', /你好🌠/);
  assert.equal(after.get(missions)?.toString(), before.get(missions)?.toString().replace('intro,', 'opening,'));
  assert.deepEqual(await readdir(join(project, moved, 'empty')), []);
  for (const file of ['descriptor.json', 'mission_text.txt', 'image.png']) {
    assert.deepEqual(after.get(moved + '/' + file), before.get(mission + '/' + file));
  }
  assert.equal(after.get(moved + '/MissionDefinition.java')?.toString(), javaMoved);
}

/** @param {(input:object)=>Promise<any>} inspect @param {Fixture} sample */
async function inspectMission(inspect, sample) {
  const target = { path: moved, side: 'after' };
  const directory = await inspect(target);
  assert.equal(directory.file.oldPath, mission);
  assert.deepEqual(directory.operationIndexes, [4]);
  assert.equal(directory.exists, true);
  assert.equal(directory.nextOffset, null);
  assert.deepEqual(directory.entries.map((/** @type {{path:string}} */ v) => v.path).sort(), [
    'MissionDefinition.java',
    'descriptor.json',
    'empty',
    'image.png',
    'mission_text.txt',
  ]);
  assert.equal(directory.entries.find((/** @type {{path:string}} */ v) => v.path === 'empty').directory, true);
  const member = 'MissionDefinition.java';
  const prior = await inspect({ ...target, side: 'before', member });
  assert.equal(prior.text, sample.before.get(mission + '/' + member)?.toString());
  const candidate = await inspect({ ...target, member });
  assert.equal(candidate.text, javaMoved);
  const image = await inspect({ ...target, member: 'image.png' });
  assert.deepEqual(Buffer.from(image.contentBase64, 'base64'), sample.before.get(mission + '/image.png'));
  assert.equal(image.sha256, digest(sample.before.get(mission + '/image.png')));
  const text = await inspect({ ...target, member: 'mission_text.txt', limit: 9 });
  assert.equal(text.text, '章节 ');
  assert.equal(text.nextOffset, 7);
  const tail = await inspect({ ...target, member: 'mission_text.txt', offset: text.nextOffset });
  assert.equal(text.text + tail.text, sample.before.get(mission + '/mission_text.txt')?.toString());
  const deleted = await inspect({ path: projectile, side: 'after' });
  assert.deepEqual(deleted.operationIndexes, [3]);
  assert.equal(deleted.exists, false);
  assert.equal(deleted.file.afterHash, null);
  const linked = await inspect({ path: weapons, side: 'after' });
  assert.deepEqual(linked.operationIndexes, [1, 6]);
  assert.equal(linked.sha256, digest(Buffer.from(linked.text)));
  const description = await inspect({ path: descriptions, side: 'after' });
  assert.deepEqual(description.operationIndexes, [0]);
  assert.equal(description.text, 'id,type,text1\nnext,SHIP,文字\nunit,WEAPON,Other\n');
  assert.deepEqual(await snapshot(sample.project), sample.before);
  assert.deepEqual(await snapshot(sample.game), sample.sources);
}

/** @param {Run} run @param {Fixture} sample */
async function cli(run, sample) {
  const flags = ['--project', sample.project, '--game', sample.game, '--json', '--stdin'];
  const plan = ['cli', 'change', 'plan', ...flags, ...grants];
  const apply = ['cli', 'change', 'apply', ...flags];
  for (const invalid of [
    { ...operations[0], nextId: '../outside' },
    { ...operations[1], allowOverwrite: false },
    { ...operations[3], confirmed: false },
    { operation: 'delete', kind: 'mission', id: 'intro', confirmed: true },
    { operation: 'create', kind: 'config', id: 'mod_info.json', value: {} },
  ]) {
    await run(plan, { input: { operations: [invalid] }, invalid: true });
  }
  await run(plan, {
    input: { operations: [operations[6], { ...operations[7], value: 'missing' }] },
    expectedError: 'csv.validation_failed',
  });
  const review = JSON.parse(await run(plan, { input: { operations } }));
  await checkPreview(sample, review);
  const input = { operations, planId: review.planId };
  const inspect = ['cli', 'change', 'inspect', ...flags];
  await inspectMission(async (options) => JSON.parse(await run(inspect, { input: { ...input, ...options } })), sample);
  for (const options of [{ member: '../mod_info.json' }, { member: 'missing' }, { member: 'mission_text.txt', offset: 8 }]) {
    await run(inspect, { input: { ...input, path: moved, side: 'after', ...options }, expectedError: 'plan.invalid' });
  }
  for (const permissions of [access, [...access, '--allow-delete'], [...access, '--allow-replace']]) {
    await run([...apply, ...permissions], { input, invalid: true });
  }
  assert.deepEqual(await snapshot(sample.project), sample.before);
  const location = join(sample.project, parent);
  const external = Buffer.from(sample.before.get(parent)?.toString() + '\n# outside');
  await writeFile(location, external);
  await run([...apply, ...grants], { input, invalid: true });
  const expected = new Map(sample.before);
  expected.set(parent, external);
  assert.deepEqual(await snapshot(sample.project), expected);
  await writeFile(location, sample.before.get(parent) ?? assert.fail('Missing parent variant'));
  const current = JSON.parse(await run(plan, { input: { operations } }));
  await checkPreview(sample, current);
  const receipt = JSON.parse(await run([...apply, ...grants], { input: { operations, planId: current.planId } }));
  await checkPublished(sample, current, receipt);
  const verify = ['cli', 'change', 'verify', ...flags];
  assert.equal(JSON.parse(await run(verify, { input: { files: receipt.files } })).verified, true);
  await writeFile(join(sample.project, moved, 'image.png'), Buffer.from([0, 255, 7, 3]));
  assert.equal(JSON.parse(await run(verify, { input: { files: receipt.files } })).verified, false);
}

/** @param {Run} run @param {Fixture} sample */
async function mcp(run, sample) {
  await run(['mcp', '--project', sample.project, '--game', sample.game, ...grants], {
    async mcp({ call, request }) {
      const rejected = await request('conflict', 'tools/call', {
        name: 'change_plan',
        arguments: { operations: [operations[0], { operation: 'delete', kind: 'ship', id: 'unit', confirmed: true }] },
      });
      assert.equal(rejected.result.isError, true);
      const review = await call('change_plan', { operations });
      await checkPreview(sample, review);
      await inspectMission((options) => call('change_inspect', { planId: review.planId, ...options }), sample);
      const receipt = await call('change_apply', { planId: review.planId });
      await checkPublished(sample, review, receipt);
      assert.equal((await call('change_verify', { files: receipt.files })).verified, true);
      const result = await call('entity_get', { kind: 'weapon', ids: ['laser'], fields: ['name', 'OPs', 'damage/second'] });
      assert.deepEqual(result.records[0].fields, { name: '光束', OPs: '3', 'damage/second': '40' });
      const spec = await call('entity_get', { kind: 'weaponSpec', ids: ['existing'], fields: ['projectileSpecId'] });
      assert.equal(spec.records[0].fields.projectileSpecId, 'fresh');
      const registration = await call('entity_get', { kind: 'ship', ids: ['next'], fields: ['name'] });
      assert.equal(registration.records[0].fields.name, 'First');
      const replay = await request('used', 'tools/call', { name: 'change_apply', arguments: { planId: review.planId } });
      assert.equal(replay.result.isError, true);
      await checkPublished(sample, review, receipt);
    },
  });
}

/** @param {Run} run @param {string} cwd */
async function shipSlots(run, cwd) {
  const root = join(cwd, '槽位冲突');
  const path = join(root, 'data/hulls/unit.ship');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(root, 'mod_info.json'), JSON.stringify({ id: 'external_slots', name: '槽位', version: '1', gameVersion: '0.98a' }), {
    flag: 'wx',
  });
  const before = JSON.stringify({ hullId: 'unit', hullName: 'Unit', weaponSlots: [{ id: 'A', locations: [0, 2] }, { id: 'B' }] });
  await writeFile(path, before, { flag: 'wx' });
  const base = ['--project', root];
  const input = {
    operations: [{ operation: 'set_field', kind: 'shipSpec', id: 'unit', field: '/weaponSlots/1/id', expected: 'B', value: 'A' }],
  };
  await run(['mcp', ...base], {
    async mcp({ request }) {
      const response = await request('duplicate', 'tools/call', { name: 'change_plan', arguments: input });
      assert.equal(response.result.isError, true, 'Duplicate weapon slot was accepted for publication');
      const { issues } = response.result.structuredContent;
      assert.equal(issues.length, 1);
      assert.equal(issues[0].code, 'spec.slot_id_duplicate');
      assert.equal(issues[0].path, 'weaponSlots[1].id');
    },
  });
  assert.equal(await readFile(path, 'utf8'), before);
  await run(['cli', 'change', 'plan', ...base, '--stdin'], { input, expectedError: 'config.shape_invalid' });
  assert.equal(await readFile(path, 'utf8'), before);
  const conflict = before.replace('"B"', '"A"');
  await writeFile(path, conflict);
  const report = JSON.parse(await run(['cli', 'validate', ...base, '--stdin', '--json'], { input: { kind: 'shipSpec', ids: ['unit'] } }));
  assert.equal(report.valid, false);
  assert.ok(
    report.issues.some(
      (/** @type {{code:string,path:string}} */ issue) => issue.code === 'spec.slot_id_duplicate' && issue.path === 'weaponSlots[1].id',
    ),
  );
  assert.equal(await readFile(path, 'utf8'), conflict);
}

/** @param {Run} run @param {string} cwd */
async function nestedEdits(run, cwd) {
  const root = join(cwd, '保留旧记录');
  const model = {
    hullId: 'unit',
    hullName: 'Unit',
    bounds: [1, 2, 3],
    weaponSlots: [
      { id: 'A', type: 'BUILT_IN', locations: [0, 2] },
      { id: 'bay', type: 'LAUNCH_BAY', locations: [0, 0, 1, 1] },
    ],
    builtInWeapons: { A: 'laser', B: 'missile' },
  };
  const files = {
    'mod_info.json': { id: 'nested', name: 'Edits', version: '1', gameVersion: '0.98a' },
    [ship]: model,
    [weapon]: { id: 'laser', specClass: 'beam', hardpointOffsets: [0, 0], turretOffsets: [1, 2, 3, 4] },
    [variant]: { variantId: 'child', hullId: 'unit', weaponGroups: [], modules: [{ L: 'left' }, { L: 'right' }] },
  };
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(value), { flag: 'wx' });
  }
  const before = await snapshot(root);
  /** @param {string} field @param {unknown} expected @param {unknown} value @param {string} [kind] @param {string} [id] */
  const edit = (field, expected, value, kind = 'shipSpec', id = 'unit') => ({ operation: 'set_field', kind, id, field, expected, value });
  const rename = edit('/weaponSlots/0/id', 'A', 'B');
  const mapping = edit('/builtInWeapons', model.builtInWeapons, { B: 'laser' });
  /** @type {[object[],string,string][]} */
  const checks = [
    [[rename], 'spec.builtin_slot_missing', 'builtInWeapons["A"]'],
    [[rename, mapping], 'spec.builtin_slot_conflict', 'builtInWeapons["B"]'],
    [[mapping, rename], 'spec.builtin_slot_conflict', 'builtInWeapons["B"]'],
    [[edit('/bounds/2', 3, 7)], 'spec.coordinate_invalid', 'bounds'],
    [[edit('/weaponSlots/0/locations', [0, 2], [1])], 'spec.coordinate_invalid', 'weaponSlots[0].locations'],
    [[edit('/weaponSlots/1/locations', [0, 0, 1, 1], [1, 2, 3])], 'spec.coordinate_invalid', 'weaponSlots[1].locations'],
    [[edit('/hardpointOffsets', [0, 0], [1], 'weaponSpec', 'laser')], 'spec.coordinate_invalid', 'hardpointOffsets'],
    [[edit('/turretOffsets', [1, 2, 3, 4], [0, 1, 2], 'weaponSpec', 'laser')], 'spec.coordinate_invalid', 'turretOffsets'],
  ];
  const args = ['--project', root];
  await run(['mcp', ...args, '--access', 'apply'], {
    async mcp({ call, request }) {
      for (const [index, [operations, code, path]] of checks.entries()) {
        const { result } = await request('invalid-' + index, 'tools/call', { name: 'change_plan', arguments: { operations } });
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.ok(
          result.structuredContent.issues.some(
            (/** @type {{path:string,code:string}} */ issue) => issue.path === path && issue.code === code,
          ),
          JSON.stringify(result),
        );
      }
      for (const [index, from] of ['left', 'right'].entries()) {
        const operation = edit('/modules/' + index + '/L', from, 7, 'variant', 'child');
        const { result } = await request('module-' + index, 'tools/call', { name: 'change_plan', arguments: { operations: [operation] } });
        assert.equal(result.isError, true);
        assert.deepEqual(
          result.structuredContent.issues.map((/** @type {{path:string}} */ issue) => issue.path),
          ['modules[' + index + ']["L"]'],
        );
      }
      assert.deepEqual(await snapshot(root), before);
      const plan = await call('change_plan', { operations: [edit('/hullName', 'Unit', 'Updated')] });
      const receipt = await call('change_apply', { planId: plan.planId });
      assert.equal(receipt.verified, true);
      assert.deepEqual(JSON.parse(await readFile(join(root, ship), 'utf8')), { ...model, hullName: 'Updated' });
    },
  });
  const preserved = await snapshot(root);
  const input = { operations: [rename, mapping] };
  const error = JSON.parse(
    await run(['cli', 'change', 'plan', ...args, '--json', '--stdin'], { input, expectedError: 'config.shape_invalid' }),
  );
  assert.equal(error.issues[0].code, 'spec.builtin_slot_conflict');
  assert.deepEqual(await snapshot(root), preserved);
  const operations = [
    edit('/weaponSlots', model.weaponSlots, model.weaponSlots.slice(1)),
    edit('/builtInWeapons', model.builtInWeapons, { B: 'missile' }),
  ];
  const plan = JSON.parse(await run(['cli', 'change', 'plan', ...args, '--json', '--stdin'], { input: { operations } }));
  const receipt = JSON.parse(
    await run(['cli', 'change', 'apply', ...args, '--access', 'apply', '--json', '--stdin'], {
      input: { operations, planId: plan.planId },
    }),
  );
  assert.equal(receipt.verified, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, ship), 'utf8')), {
    ...model,
    hullName: 'Updated',
    weaponSlots: model.weaponSlots.slice(1),
    builtInWeapons: { B: 'missile' },
  });
  const expected = new Map(before);
  expected.set(ship, await readFile(join(root, ship)));
  assert.deepEqual(await snapshot(root), expected);
}

/** @param {Run} run @param {string} cwd */
async function soundConfig(run, cwd) {
  const root = join(cwd, '声音覆盖');
  const path = 'data/config/sounds.json';
  const input = { operations: [{ operation: 'create', kind: 'config', id: 'sounds', value: {} }] };
  const descriptor = join(root, 'mod_info.json');
  const info = { id: 'external_sounds', name: '声音', version: '1', gameVersion: '0.98a' };
  const cli = ['cli', 'change', 'plan', '--project', root, '--stdin', '--json'];
  await mkdir(root);
  await writeFile(descriptor, JSON.stringify({ ...info, replace: [path] }), { flag: 'wx' });
  await run(cli, { input, expectedError: 'misc_config.shape_invalid' });
  assert.deepEqual(await readdir(root), ['mod_info.json']);
  await writeFile(descriptor, JSON.stringify(info));
  const proposal = JSON.parse(await run(cli, { input }));
  assert.deepEqual(
    proposal.files.map((/** @type {FileVersion} */ file) => file.path),
    [path],
  );
  assert.deepEqual(await readdir(root), ['mod_info.json']);
  await run(['mcp', '--project', root, '--access', 'apply'], {
    async mcp({ call }) {
      const result = await call('change_apply', { planId: proposal.planId, ...input });
      assert.equal(result.verified, true);
      assert.deepEqual(result.files, proposal.files);
      assert.deepEqual(JSON.parse(await readFile(join(root, path), 'utf8')), {});
      assert.equal(await readFile(descriptor, 'utf8'), JSON.stringify(info));
    },
  });
}

/** @param {Run} run @param {string} cwd */
export async function entities(run, cwd) {
  await shipSlots(run, cwd);
  await nestedEdits(run, cwd);
  await soundConfig(run, cwd);
  await cli(run, await fixture(cwd, 'CLI'));
  await mcp(run, await fixture(cwd, 'MCP'));
}
