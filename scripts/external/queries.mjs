import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const path = 'data/weapons/weapon_data.csv';
const variantPath = 'data/variants/ships/demo.variant';
const sprite = 'graphics/shared.png';
const missing = 'graphics/missing.png';
const saved = { variantId: 'demo', hullId: 'base', fluxVents: 2, fluxCapacitors: 3, weaponGroups: [{ weapons: { main: 'atlas' } }] };
const localId = 'external_queries';

/** @typedef {import('./process.mjs').Run} Run */

/** @param {string} modRoot */
const project = (modRoot) => join(dirname(modRoot), '查询 验收 Mod');

/** @param {string} modRoot @param {boolean} [withQueries] */
export async function prepareWeapons(modRoot, withQueries = true) {
  const table = join(modRoot, path);
  await mkdir(dirname(table), { recursive: true });
  const csv = [
    'name,id,range,OPs,type',
    '#停用,ignored,1500,30,ENERGY',
    '缺列,short',
    '"远航,甲",atlas,800,6,ENERGY',
    '临界,border,750,5,KINETIC',
    '近程,near,600,2,ENERGY',
    '星火,borealis,1200,10,KINETIC',
    '',
  ].join('\r\n');
  await writeFile(table, csv, { flag: 'wx' });
  const paths = [dirname(dirname(table)), dirname(table), table];
  if (!withQueries) return paths;

  // Keep the first Mod as a reference. Only the local Mod owns the ship and its loadout.
  const root = project(modRoot);
  const files = {
    'mod_info.json': { id: localId, name: '查询测试', version: '1.0.0', gameVersion: '0.98a' },
    [path]:
      'id,name,range,OPs,type\r\natlas,远航,900,8,ENERGY\r\nlight,微光,400,3,ENERGY\r\ninvalid,异常,400,1.5,ENERGY\r\n light ,独立,500,7,ENERGY\r\n',
    'data/weapons/atlas.wpn': {
      id: 'atlas',
      type: 'ENERGY',
      size: 'MEDIUM',
      specClass: 'projectile',
      projectileSpecId: 'shot',
      turretSprite: sprite,
      hardpointSprite: missing,
    },
    'data/weapons/distinct.wpn': { id: ' light ', type: 'ENERGY', size: 'MEDIUM' },
    'data/weapons/light.wpn': { id: 'light', type: 'ENERGY', size: 'SMALL' },
    'data/weapons/proj/shot.proj': { id: 'shot' },
    'data/hulls/ship_data.csv':
      'id,ordnance points,max flux,flux dissipation,fighter bays,shield type,shield upkeep\r\nbase,55,500,40,0,OMNI,0.5\r\n',
    'data/hulls/base.ship': {
      hullId: 'base',
      hullSize: 'FRIGATE',
      builtInWeapons: { fixed: 'light' },
      weaponSlots: [
        { id: 'fixed', type: 'ENERGY', size: 'SMALL' },
        { id: 'main', type: 'ENERGY', size: 'MEDIUM' },
      ],
    },
    'data/config/settings.json': { fluxPerCapacitor: 250, dissipationPerVent: 12 },
    [variantPath]: saved,
    'data/variants/distinct.variant': { variantId: ' demo ', hullId: 'base', weaponGroups: [{ weapons: { main: ' light ' } }] },
    'data/variants/unused.variant': { ...saved, fluxCapacitors: 5 },
    'data/hullmods/hull_mods.csv': 'id,cost_frigate,script\r\nordinary,45,mod.VariableCost\r\n',
    // Transparent 3 x 2 RGBA PNG, shared with the native image inspection test.
    [sprite]: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAC0lEQVR4nGNgwAUAABoAAbw84EEAAAAASUVORK5CYII=', 'base64'),
  };
  await mkdir(root);
  for (const [name, contents] of Object.entries(files)) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    const data = typeof contents === 'string' || Buffer.isBuffer(contents) ? contents : JSON.stringify(contents);
    await writeFile(file, data, { flag: 'wx' });
  }
  return [...paths, root, ...(await readdir(root, { recursive: true })).map((name) => join(root, name))];
}

/** @param {(operation:'search'|'get',input:object)=>Promise<Record<string,unknown>>} query */
async function verifyQueries(query) {
  const fields = ['id', 'range', 'OPs'];
  const input = { kind: 'weapon', fields, filter: { field: 'range', operator: 'gt', value: 750 }, limit: 1 };
  const first = await query('search', input);
  assert.deepEqual(first.columns, fields);
  assert.deepEqual(first.rows, [['atlas', '800', '6']]);
  assert.equal(first.total, 2);
  assert.equal(first.truncated, true);
  assert.ok(first.nextCursor);
  const second = await query('search', { ...input, cursor: first.nextCursor });
  assert.deepEqual(second.columns, fields);
  assert.deepEqual(second.rows, [['borealis', '1200', '10']]);
  assert.equal(second.total, 2);
  assert.equal(second.truncated, false);
  assert.equal(second.nextCursor, null);
  const detail = await query('get', { kind: 'weapon', ids: ['atlas'], fields: ['name', 'range', 'OPs'] });
  assert.ok(Array.isArray(detail.records));
  assert.equal(detail.records.length, 1);
  const [record] = detail.records;
  assert.equal(record.id, 'atlas');
  assert.deepEqual(record.fields, { name: '远航,甲', range: '800', OPs: '6' });
  assert.equal(record.source.path, path);
}

/** @param {Run} run @param {string} modRoot */
async function checkProjectQueries(run, modRoot) {
  const flags = ['--project', project(modRoot), '--reference', modRoot, '--access', 'read'];
  const referenceId = JSON.parse(await readFile(join(modRoot, 'mod_info.json'), 'utf8')).id;
  const weapon = { kind: 'weapon', id: 'atlas' };
  const variant = { id: 'demo' };
  const reference = { kind: 'reference', modId: referenceId, path };
  const local = { kind: 'local', modId: localId, path };
  /** @type {Array<{name:string,input:object,value:object,invalid?:object,code:string}>} */
  const examples = [];

  /** @param {string} name @param {object} input @param {object} [invalid] @param {string} [code] */
  async function query(name, input, invalid, code = 'entity.invalid_request') {
    const options = name === 'schema_describe' ? [] : flags;
    const args = ['cli', ...name.split('_'), ...options, '--json', '--stdin'];
    const output = await run(args, { input });
    assert.ok(!output.includes(basename(dirname(modRoot))), name + ' exposed the workspace path');
    const value = JSON.parse(output);
    if (invalid) await run(args, { input: invalid, expectedError: code });
    examples.push({ name, input, value, invalid, code });
    return value;
  }

  const configs = await query('config_inspect', {}, { pointer: '/name' }, 'config.invalid_request');
  assert.deepEqual(
    configs.files.map((/** @type {{kind:string}} */ record) => record.kind).sort(),
    ['modInfo', 'strings', 'engineStyles', 'hullStyles', 'sounds', 'settings', 'customEntities', 'planets', 'defaultShipRoles'].sort(),
  );
  assert.partialDeepStrictEqual(await query('config_inspect', { kind: 'modInfo', pointer: '/name' }), {
    local: { present: true, value: '查询测试' },
    effective: { present: true, value: '查询测试' },
  });
  assert.partialDeepStrictEqual(await query('config_inspect', { kind: 'settings', pointer: '/fluxPerCapacitor' }), {
    local: { present: true, value: 250 },
    effective: { present: true, value: 250 },
  });
  assert.partialDeepStrictEqual(await query('config_inspect', { kind: 'settings', pointer: '/missing' }), {
    local: { present: false },
    effective: { present: false },
  });
  const schema = await query('schema_describe', { kind: 'weapon' }, { kind: 'weapons' });
  const declared = JSON.parse(await readFile(new URL('../../schemas/csv/weapons.schema.json', import.meta.url), 'utf8'));
  assert.partialDeepStrictEqual(schema, { kind: 'weapon', schema: declared });
  assert.equal(schema.schema.columns.length, declared.columns.length);
  assert.partialDeepStrictEqual(schema.schema.columns, [
    { key: 'id', requiredColumn: true },
    { key: 'range', valueType: 'float' },
    { key: 'OPs', valueType: 'integer', warningMin: 0 },
  ]);

  const search = {
    kind: 'weapon',
    source: 'all',
    fields: ['id', 'range'],
    filter: { field: 'id', operator: 'eq', value: 'atlas' },
    sort: { field: 'range', direction: 'asc' },
    stats: ['range'],
  };
  const sorted = await query('entity_search', search, { ...search, limit: 501 });
  assert.deepEqual(sorted.rows, [
    ['atlas', '800'],
    ['atlas', '900'],
  ]);
  assert.deepEqual(sorted.stats.range, { count: 2, sum: 1700, min: 800, max: 900 });
  const get = { kind: 'weapon', ids: ['atlas', 'short', 'ignored'], fields: ['range', 'OPs'], source: 'reference:' + referenceId };
  const detail = await query('entity_get', get, { ...get, source: 'core' }, 'entity.source_unavailable');
  assert.deepEqual(detail.missingIds, ['ignored']);
  assert.equal(detail.records.length, 2);
  assert.partialDeepStrictEqual(detail.records[0], { id: 'atlas', fields: { range: '800', OPs: '6' }, source: reference });
  assert.equal(detail.records[1].id, 'short');
  assert.deepEqual(detail.records[1].fields, {});

  const valid = await query('validate', { kind: 'weapon', ids: ['atlas'] });
  assert.partialDeepStrictEqual(valid, { valid: true, checkedCount: 1, errorCount: 0 });
  const validation = await query('validate', { kind: 'weapon', ids: ['invalid', 'absent'] }, { kind: 'weapon', ids: ['atlas', 'atlas'] });
  assert.equal(validation.checkedCount, 1);
  assert.equal(validation.valid, false);
  assert.deepEqual(validation.missingIds, ['absent']);
  assert.partialDeepStrictEqual(validation.issues, [
    { id: 'invalid', column: 'OPs', code: 'csv.value_invalid', severity: 'error', raw: '1.5', location: { path, line: 4, column: 16 } },
  ]);

  const compare = {
    kind: 'weapon',
    fields: ['id', 'range', 'OPs'],
    left: { id: 'atlas', source: 'reference:' + referenceId },
    right: { id: 'atlas', source: 'local' },
  };
  const diff = await query('entity_compare', compare, { ...compare, right: { id: 'absent' } }, 'entity.not_found');
  assert.partialDeepStrictEqual(diff.left.source, reference);
  assert.partialDeepStrictEqual(diff.right.source, local);
  assert.deepEqual(diff.differences, [
    { field: 'range', left: '800', right: '900', leftPresent: true, rightPresent: true },
    { field: 'OPs', left: '6', right: '8', leftPresent: true, rightPresent: true },
  ]);
  const field = { ...weapon, field: 'range' };
  const origin = await query('source_explain', field, { ...field, id: 'absent' }, 'entity.not_found');
  assert.partialDeepStrictEqual(origin, {
    mode: 'wholeRow',
    present: true,
    value: '900',
    source: local,
    layers: [
      { source: local, selected: true, value: '900' },
      { source: reference, selected: false, value: '800' },
    ],
  });

  const links = await query('references_find', weapon, { ...weapon, direction: 'sideways' });
  assert.partialDeepStrictEqual(links, {
    pairs: [{ kind: 'weaponSpec', id: 'atlas' }],
    incoming: [{ author: { kind: 'variant', id: 'demo' }, field: 'weaponGroups[0]["weapons"]["main"]' }],
    outgoing: [{ target: { kind: 'projectile', id: 'shot' }, missing: false }],
    total: 2,
    truncated: false,
  });
  const projectile = { kind: 'projectile', id: 'shot' };
  const impact = await query('references_impact', { ...projectile, depth: 2 }, { ...projectile, depth: 0 });
  assert.partialDeepStrictEqual(impact, {
    total: 2,
    truncated: false,
    coverage: { java: false },
    affected: [
      { depth: 1, record: { id: 'atlas' } },
      { depth: 2, record: { id: 'demo' } },
    ],
  });

  const image = await query('asset_inspect', { path: sprite }, { path: '../outside.png' }, 'path.invalid_relative');
  assert.partialDeepStrictEqual(image, {
    found: true,
    mimeType: 'image/png',
    width: 3,
    height: 2,
    bytes: 68,
    source: { kind: 'local', modId: localId, path: sprite },
  });
  assert.equal(image.contentBase64, undefined);
  const pixels = await query('asset_inspect', { path: sprite, includeContent: true });
  assert.deepEqual(Buffer.from(pixels.contentBase64, 'base64'), await readFile(join(project(modRoot), sprite)));
  const uses = await query('asset_references', { path: sprite }, { path: sprite, source: 'reference:absent' }, 'entity.source_unavailable');
  const author = { kind: 'weaponSpec', id: 'atlas' };
  assert.partialDeepStrictEqual(uses, { source: image.source, total: 1, references: [{ author, field: 'turretSprite', missing: false }] });
  const absent = await query('asset_references', { path: missing });
  assert.partialDeepStrictEqual(absent, {
    found: false,
    diagnostic: { code: 'resource.missing' },
    total: 1,
    references: [{ author, field: 'hardpointSprite', missing: true }],
  });

  // Project indexing keeps the first variant for a duplicated ID. A complete
  // preview must still be able to evaluate the other file without changing it.
  const lookup = await query('entity_get', { kind: 'variant', ids: [variant.id], fields: ['fluxCapacitors'] });
  assert.equal(lookup.records.length, 1);
  assert.partialDeepStrictEqual(lookup.records[0], { source: { path: variantPath }, fields: { fluxCapacitors: 3 } });
  const duplicate = await query('variant_evaluate', { ...variant, variant: { ...saved, fluxCapacitors: 5 } });
  assert.partialDeepStrictEqual(duplicate, { source: { kind: 'preview' }, opUsed: 15, capacity: 1750 });

  const invalid = { ...variant, variant: { ...saved, variantId: 'other' } };
  const report = await query('variant_evaluate', variant, invalid, 'variant.invalid_request');
  assert.partialDeepStrictEqual(report, {
    source: { kind: 'local', path: variantPath },
    hullId: 'base',
    opTotal: 55,
    opUsed: 13,
    opRemaining: 42,
    capacity: 1250,
    dissipation: 64,
    shieldFlux: 20,
    fluxLimit: 10,
    budget: { weapons: 8 },
    weapons: [
      { slot: 'fixed', builtin: true, cost: 0 },
      { slot: 'main', compatible: true, cost: 8 },
    ],
  });
  assert.deepEqual(report.diagnostics, []);
  const spaced = { id: ' demo ' };
  const exact = await query('variant_evaluate', spaced, { id: '   ' }, 'variant.invalid_request');
  assert.partialDeepStrictEqual(exact, { source: { path: 'data/variants/distinct.variant' }, budget: { weapons: 7 }, opUsed: 7 });
  const both = await query(
    'variant_compare',
    { left: spaced, right: variant },
    { left: { id: 'NUL ' }, right: variant },
    'variant.invalid_request',
  );
  assert.deepEqual(both.left, exact);
  assert.deepEqual(both.right, report);
  assert.equal(both.delta.opUsed, 6);
  const preview = { variantId: 'demo', hullId: 'base', fluxVents: 6, weaponGroups: [{ weapons: { main: 'light' } }] };
  const change = { left: variant, right: { ...variant, variant: preview } };
  const changed = await query('variant_compare', change, { ...change, right: { id: '../escape' } }, 'variant.invalid_request');
  assert.deepEqual(changed.left, report);
  assert.partialDeepStrictEqual(changed, {
    right: { source: { kind: 'preview' }, opUsed: 9, opRemaining: 46 },
    delta: { opUsed: -4, opRemaining: 4 },
    differences: [{ kind: 'weapon', key: 'main' }],
  });
  const scripted = await query('variant_evaluate', { ...variant, variant: { ...saved, hullMods: ['ordinary'] } });
  assert.equal(scripted.opRemaining, -3);
  const coverage = { mode: 'static', scripts: false, combat: false };
  assert.partialDeepStrictEqual(scripted, {
    coverage,
    hullMods: [{ id: 'ordinary', script: 'mod.VariableCost', cost: 45 }],
    diagnostics: [{ code: 'variant.op_budget', severity: 'warning' }],
  });
  assert.deepEqual(changed.left.coverage, coverage);
  assert.deepEqual(changed.right.coverage, coverage);
  const excessive = await query('variant_evaluate', { ...variant, variant: { ...saved, fluxVents: 60 } });
  assert.equal(excessive.opRemaining, -16);
  for (const code of ['variant.flux_limit', 'variant.op_budget']) assert.partialDeepStrictEqual(excessive.diagnostics, [{ code }]);

  // Replay both contracts in one session, including successful calls after errors and previews.
  await run(['mcp', ...flags], {
    async mcp({ names, call, request }) {
      assert.ok(!names.includes('change_plan'));
      assert.ok(!names.includes('change_apply'));
      for (const [index, { name, input, value, invalid, code }] of examples.entries()) {
        assert.ok(names.includes(name), name);
        assert.deepEqual(await call(name, input), value, name);
        if (invalid) {
          const failure = await request('invalid-' + index + '-' + name, 'tools/call', { name, arguments: invalid });
          assert.equal(failure.result.isError, true, name);
          assert.equal(failure.result.structuredContent.code, code, name);
        }
      }
      assert.deepEqual(await call('variant_evaluate', variant), report);
    },
  });
}

/** @param {Run} run @param {string} modRoot */
export async function queries(run, modRoot) {
  await verifyQueries(async (operation, input) => {
    const output = await run(['cli', 'entity', operation, '--project', modRoot, '--json', '--stdin'], { input });
    return JSON.parse(output);
  });
  await run(['mcp', '--project', modRoot], {
    async mcp({ names, call }) {
      assert.ok(names.includes('entity_search'));
      assert.ok(names.includes('entity_get'));
      await verifyQueries((operation, input) => call('entity_' + operation, input));
    },
  });
  await checkProjectQueries(run, modRoot);
}
