import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { sharedOperations, sharedTools } from '../architecture/rules/capabilities/external-policy.mjs';

/** @typedef {import('./process.mjs').Run} Run */
/** @typedef {{name:string,description:string,inputSchema:object}} Tool */
/** @typedef {Tool & {annotations:{readOnlyHint:boolean,destructiveHint:boolean}}} McpTool */
/** @typedef {Tool & {command:string,access:string}} CliTool */

const digest = '1a'.repeat(32);
const field = { operation: 'set_field', kind: 'weapon', id: 'atlas', field: 'OPs', expected: 6, value: 8 };
const json = { ...field, kind: 'weaponSpec', field: '/custom/a~1b~0', expected: null, value: { nested: [null, true] } };
const config = { operation: 'create', kind: 'config', id: 'strings', value: { group: { greeting: '你好🌠' } } };
const rename = { operation: 'rename', kind: 'variant', id: 'child', nextId: 'module', keepFilename: true };
const remove = { operation: 'delete', kind: 'projectile', id: 'obsolete', confirmed: true };
const mission = { operation: 'create', kind: 'mission', id: 'intro', value: { descriptor: { title: 'Start' }, text: { content: 'Test' } } };
const csv = { operation: 'create', kind: 'weapon', id: 'laser', value: { name: '光束', OPs: 3, 'damage/second': 40 } };
const path = 'src/Example.java';
const edit = { operation: 'text_edit', path, version: digest, edits: [{ start: 0, end: 1, expected: 'A', text: 'B' }] };
const replace = { operation: 'text_replace', path, version: digest, find: 'a', replace: '', count: 1, confirm: true };
const transcode = { operation: 'text_transcode', path, version: digest, encoding: 'gbk', confirm: true };
const createFile = { operation: 'file_create', path, text: '', confirm: true };
const moveFile = { operation: 'file_move', path, target: 'src/Next.java', version: digest, confirm: true };
const deleteFile = { operation: 'file_delete', path, version: digest, confirm: true };

/** @param {Tool[]} tools @param {boolean} persistent */
function checkInputs(tools, persistent) {
  const ajv = new Ajv({ strictKeywords: true });
  const validators = new Map(tools.map(({ name, inputSchema }) => [name, ajv.compile(inputSchema)]));
  const exercised = new Set();
  /** @type {string[]} */
  const failures = [];
  /** @param {string} name @param {object} input @param {boolean} valid */
  function check(name, input, valid) {
    const validate = validators.get(name);
    assert.ok(validate, name);
    const actual = validate(input);
    if (actual !== valid) {
      const sample = JSON.stringify(input).slice(0, 240);
      failures.push(name + (valid ? ' rejected ' : ' accepted ') + sample);
    }
    if (valid) {
      exercised.add(name);
      if (validate({ ...input, unknownParameter: true })) failures.push(name + ' accepted an unknown parameter');
    }
  }
  /** @param {string} name @param {object} input @param {...object} invalid */
  function example(name, input, ...invalid) {
    check(name, input, true);
    for (const item of invalid) check(name, item, false);
  }
  /** @param {object} operation @param {boolean} [valid] */
  function operation(operation, valid = true) {
    const operations = [operation];
    check('change_plan', { operations }, valid);
    check('change_apply', { planId: digest, operations }, valid);
    check('change_inspect', { planId: digest, operations, path, side: 'before' }, valid);
  }

  const rowRename = { operation: 'rename', kind: 'weapon', id: ' old ', nextId: 'module' };
  const missing = { operation: 'set_field', kind: 'config', id: 'settings', field: '/graphics', expectedMissing: true, value: false };
  for (const valid of [
    config,
    { ...field, id: ' ' },
    rowRename,
    { ...remove, kind: 'industry', id: '  ' },
    { ...remove, kind: 'config', id: 'strings' },
    { ...csv, associated: 'overwrite', allowOverwrite: true },
    { ...csv, kind: 'system', associated: 'read', value: { name: 'System' } },
    { ...csv, kind: 'variant', value: { hullId: 'unit', weaponGroups: [], custom: false } },
    {
      ...csv,
      kind: 'faction',
      value: {
        displayName: 'First',
        displayNameWithArticle: 'The First',
        logo: 'logo.png',
        crest: 'crest.png',
        color: [1, 2, 3, 4],
        names: {},
        knownShips: {},
        knownFighters: {},
        knownWeapons: {},
        portraits: {},
      },
    },
    { ...csv, kind: 'simOpponent', id: 'fresh_wing', value: {} },
    { ...rename, kind: 'shipSpec' },
    { ...rename, kind: 'faction' },
    { operation: 'rename', kind: 'mission', id: 'intro', nextId: 'opening' },
    { operation: 'rename', kind: 'weapon', id: 'old', nextId: 'changed', associated: 'read' },
    { operation: 'rename', kind: 'industry', id: 'old', nextId: 'changed' },
    { ...remove, kind: 'industry' },
    rename,
    mission,
    { ...mission, value: { ...mission.value, list: { name: 'Story' } } },
    { ...remove, kind: 'mission', deleteTarget: true },
    { ...remove, kind: 'faction', deleteTarget: false },
    { ...remove, kind: 'skill', associated: 'delete' },
    remove,
    field,
    { ...field, id: ' atlas ', expected: '6', value: '8' },
    { ...field, kind: 'system', field: 'noDissipation', expected: true, value: false },
    json,
    { ...json, expectedMissing: false, allowReplace: true },
    { ...json, kind: 'modInfo', field: '/name', value: 'New name' },
    { ...json, kind: 'mission', field: '/text/content', expected: 'Before', value: 'After' },
    { ...json, kind: 'mission', field: '/descriptor/title', expected: 'Before', value: 'After' },
    missing,
    edit,
    replace,
    transcode,
    createFile,
    moveFile,
    deleteFile,
  ])
    operation(valid);

  for (const invalid of [
    { ...field, id: '' },
    { ...remove, kind: 'industry', id: '' },
    { ...rowRename, associated: 'read' },
    { ...rowRename, keepFilename: true },
    { ...remove, kind: 'weapon', id: ' ', associated: 'delete' },
    { ...csv, id: ' ' },
    { operation: 'create', kind: 'weapon', id: 'test' },
    { operation: 'delete', kind: 'projectile', id: 'test' },
    { operation: 'rename', kind: 'weapon', id: 'test' },
    { operation: 'rename', kind: 'config', id: 'strings', nextId: 'sounds' },
    { ...config, id: 'data/strings/strings.json' },
    { ...config, kind: 'modInfo' },
    { ...csv, id: '../target' },
    { ...csv, value: { OPs: null } },
    { ...csv, confirmed: true },
    { ...csv, nextId: 'target' },
    { ...csv, associated: 'delete' },
    { ...csv, kind: 'industry', associated: 'read' },
    { ...mission, value: { descriptor: {} } },
    { ...mission, value: { ...mission.value, list: { name: false } } },
    { operation: 'rename', kind: 'weapon', id: 'unsafe/id', nextId: 'changed', associated: 'read' },
    { ...mission, value: { descriptor: {}, text: { content: 42 } } },
    { ...rename, value: {} },
    { ...rename, kind: 'ship' },
    { ...rename, kind: 'mission' },
    { ...remove, confirmed: false },
    { ...remove, kind: 'mission' },
    { ...remove, kind: 'faction' },
    { ...remove, deleteTarget: true },
    { ...remove, allowOverwrite: true },
    { ...remove, kind: 'ship', associated: 'read' },
    { ...remove, kind: 'variant', associated: 'delete' },
    { operation: 'set_field', kind: 'weapon', id: 'atlas', field: 'OPs', value: 8 },
    { ...field, expected: null },
    { ...field, expected: [] },
    { ...field, value: {} },
    { ...field, expectedMissing: false },
    { ...field, allowReplace: true },
    { ...json, field: 'width' },
    { ...json, field: '/bad~2' },
    { ...json, expectedMissing: true },
    { ...missing, expectedMissing: false },
    { ...missing, id: 'notRegistered' },
    { ...json, kind: 'modInfo', field: '/id' },
    { ...json, kind: 'modInfo', field: '/replace/1' },
    { ...missing, kind: 'mission', field: '/text' },
    { operation: 'set_field', kind: 'variant', id: 'child', field: '/displayName', value: 'Name' },
    { ...edit, edits: [{ start: 0, end: 2, text: 'a' }] },
    { ...replace, count: 0 },
    { ...transcode, encoding: 'utf-8' },
    { ...createFile, confirm: false },
    { ...moveFile, target: '' },
    { ...deleteFile, version: 'invalid' },
  ])
    operation(invalid, false);

  for (const id of ['strings', 'engineStyles', 'hullStyles', 'sounds', 'settings', 'customEntities', 'planets', 'defaultShipRoles']) {
    operation({ ...remove, kind: 'config', id });
  }
  const file = { path, beforeHash: null, afterHash: digest };
  example('change_plan', { operations: [field, config, json] }, {}, { operations: [] });
  example('change_apply', { planId: digest, operations: [field] }, {}, { planId: 'not a digest' });
  check('change_apply', { planId: digest }, persistent);
  const inspection = { planId: digest, path, side: 'after' };
  check('change_inspect', inspection, persistent);
  example(
    'change_inspect',
    { ...inspection, operations: [field], offset: 0, limit: 4 },
    { ...inspection, operations: [field], limit: 3 },
    { ...inspection, operations: [field], side: 'wrong' },
  );
  example('change_verify', { files: [file] }, { files: [{ ...file, beforeHash: 'broken' }] }, { files: [{ path }] });
  example('recovery_status', {}, { offset: -1 }, { offset: 1 }, { limit: 0 }, { limit: 201 }, { reviewId: 'broken' });
  example('recovery_status', { offset: 0 });
  example('recovery_status', { offset: 1, limit: 200, reviewId: digest });
  example(
    'recovery_acknowledge',
    { reviewId: digest, confirm: true },
    { reviewId: digest },
    { reviewId: digest, confirm: false },
    { confirm: true },
    { reviewId: 'invalid', confirm: true },
  );

  const ids = Array.from({ length: 501 }, (_, i) => 'id' + i);
  example('file_list', { directory: 'src', recursive: true, limit: 500 }, { offset: -1 }, { limit: 501 });
  example('file_read', { path, startLine: 1, encoding: 'gb18030' }, { path, endLine: 0 }, { path, encoding: 'unknown' });
  example('text_search', { query: ' ', paths: ids }, { query: '' }, { query: 'a', directory: 'src', paths: [path] });
  const target = { kind: 'weapon', id: 'atlas' };
  const kind = { kind: target.kind };
  const fields = { ...kind, fields: ['OPs'] };
  example('project_inspect', {});
  example(
    'config_inspect',
    {},
    { pointer: '/name' },
    { kind: 'typo' },
    { kind: 'modInfo', pointer: 'bad' },
    { kind: 'strings', pointer: '/wrong~2' },
  );
  example('config_inspect', { kind: 'modInfo', pointer: '/name' });
  example('config_inspect', { kind: 'sounds', pointer: '/a~0b~1c/0' });
  example('schema_describe', kind, { kind: 'config' });
  example('validate', { ...kind, ids }, { ids: ['atlas'] }, { ...kind, ids: ['atlas', 'atlas'] });
  example('validate', {});
  example('source_explain', { ...target, field: 'OPs' }, target);
  example('references_find', { ...target, source: 'reference:example', direction: 'both' }, { ...target, source: 'all' });
  example('references_impact', { ...target, depth: 8 }, { ...target, depth: 9 });
  const image = { path: 'graphics/ship.png' };
  example('asset_inspect', image, { ...image, source: 'all' }, { ...image, includeContent: 'true' });
  example('asset_inspect', { ...image, includeContent: true });
  for (const id of [' foo ', '  ']) {
    example('entity_get', { ...fields, ids: [id] });
    example('validate', { ...kind, ids: [id] });
    example('entity_compare', { ...fields, left: { id }, right: { id } });
    example('source_explain', { ...kind, id, field: 'OPs' });
    for (const name of ['references_find', 'references_impact']) example(name, { ...kind, id }, { ...kind, id: '' });
  }
  example('asset_references', { ...image, limit: 1 }, { ...image, limit: 0 });
  const filter = { field: 'OPs', operator: 'gte', value: '6.5' };
  example(
    'entity_search',
    { ...fields, filter, stats: ['OPs'] },
    { ...fields, filter: { ...filter, value: 'x' } },
    { ...fields, filter: { ...filter, operator: 'contains', value: 4 } },
    { ...fields, cursor: 'invalid' },
    { ...fields, fields: ['  '] },
  );
  for (const value of ['-.5D', '1.e+2f', '-0x1.Fp-2', ' +0X.8P1D ']) example('entity_search', { ...fields, filter: { ...filter, value } });
  for (const value of ['-.f', '0x1', '0x.p1', 'xx', '7ff', '1e', 'NaN', 'Infinity'])
    check('entity_search', { ...fields, filter: { ...filter, value } }, false);
  example('entity_search', { ...fields, filter: { ...filter, operator: 'eq', value: null } });
  example('entity_search', { ...fields, filter: { ...filter, operator: 'contains', value: '1' }, cursor: '5.' + digest });
  example('entity_get', { ...fields, ids: ['atlas'] }, { ...fields, ids });
  example('entity_compare', { ...fields, left: { id: 'one' }, right: { id: 'two' } }, { ...fields, left: {} });
  const side = { id: 'child', variant: { variantId: 'child', hullId: 'base', weaponGroups: [{ weapons: { S: 'atlas' } }] } };
  example('variant_evaluate', { id: ' child' }, { id: ' ' });
  example('variant_compare', { left: { id: 'child ' }, right: side }, { left: { id: ' ' }, right: side });
  example('variant_evaluate', side, { id: 'child', variant: {} }, { ...side, variant: { ...side.variant, modules: [0] } });
  for (const modules of [[{}], [{ L: 'child', R: 'other' }]])
    check('variant_evaluate', { ...side, variant: { ...side.variant, modules } }, false);
  example('variant_evaluate', { ...side, variant: { ...side.variant, modules: [{ L: 'child' }, { L: 'other' }] } });
  example('variant_compare', { left: side, right: { id: 'other' } }, { left: side, right: { variant: {} } });

  const continuation = '7.' + digest;
  for (const [tool, args] of /** @type {[string,object][]} */ ([
    ['config_inspect', { kind: 'settings' }],
    ['references_find', target],
    ['references_impact', target],
    ['asset_references', image],
    ['source_explain', { ...target, field: 'OPs' }],
    ['entity_get', { ...fields, ids: ['atlas'] }],
    ['entity_compare', { ...fields, left: { id: 'one' }, right: { id: 'two' } }],
    ['variant_evaluate', side],
    ['variant_compare', { left: side, right: side }],
    ['validate', {}],
  ]))
    example(tool, { ...args, cursor: continuation }, { ...args, cursor: 'bad' });
  check('variant_compare', { left: { ...side, cursor: continuation }, right: side }, false);
  const cursor = { path, offset: 0 };
  example('java_status', {});
  example('java_symbols', { path }, cursor);
  example('java_definition', cursor, { path }, { path, offset: 2147483648 });
  example('java_references', cursor, { path }, { path, offset: -1 });
  example('java_diagnostics', {}, cursor);
  const build = { confirm: true, configuration: digest, tasks: [':classes'] };
  example('java_build', build, { ...build, confirm: false }, { ...build, tasks: [':classes', ':classes'] });
  const preview = { artifactId: 'build:0', target: 'jars/example.jar' };
  example('java_deploy_preview', preview, { target: preview.target });
  example(
    'java_deploy',
    { ...preview, confirm: true, sourceFingerprint: digest, targetFingerprint: null },
    { ...preview, confirm: true, sourceFingerprint: digest },
  );
  assert.deepEqual([...exercised].sort(), [...validators.keys()].sort());
  if (failures.length) assert.fail(failures.length + ' incorrect tool input contracts\n' + failures.join('\n'));
}

/** @param {Run} run @param {string} modRoot */
export async function catalog(run, modRoot) {
  const launch = ['--project', modRoot, '--access', 'apply', '--allow-delete', '--allow-replace', '--allow-build', '--allow-deploy'];
  /** @type {McpTool[]} */
  let tools = [];
  await run(['mcp', ...launch], {
    async mcp({ request, names }) {
      tools = (await request('catalog', 'tools/list', {})).result.tools;
      assert.deepEqual(
        tools.map((tool) => tool.name),
        names,
      );
      assert.equal(new Set(names).size, names.length);
      assert.deepEqual([...names].sort(), [...sharedTools].sort(), 'shared capability coverage');
      const schema = /** @type {{properties:{operations:{items:{oneOf:{properties:{operation:{const:string}}}[]}}}}} */ (
        tools.find((tool) => tool.name === 'change_plan')?.inputSchema
      );
      const operations = schema.properties.operations.items.oneOf.map((item) => item.properties.operation.const);
      assert.deepEqual([...new Set(operations)].sort(), [...sharedOperations].sort(), 'typed operation coverage');
    },
  });
  const help = JSON.parse(await run(['cli', '--help', '--json', ...launch]));
  /** @type {CliTool[]} */
  const commands = help.tools;
  assert.deepEqual(
    commands.map((tool) => tool.name),
    tools.map((tool) => tool.name),
  );
  for (const tool of commands) {
    const entry = tools.find(({ name }) => name === tool.name);
    assert.ok(entry);
    assert.equal(tool.command, tool.name.replaceAll('_', ' '));
    assert.equal(tool.description, entry.description);
    if (['change_inspect', 'change_apply'].includes(tool.name)) {
      const schema = /** @type {{required:string[]}} */ (entry.inputSchema);
      assert.deepEqual(tool.inputSchema, { ...schema, required: [...schema.required, 'operations'] }, tool.name);
    } else assert.deepEqual(tool.inputSchema, entry.inputSchema, tool.name);
    assert.equal(entry.annotations.readOnlyHint, tool.access !== 'apply');
    assert.equal(entry.annotations.destructiveHint, tool.access === 'apply');
  }
  const selected = JSON.parse(await run(['cli', 'change', 'plan', '--help', '--json', ...launch]));
  assert.deepEqual(
    selected,
    commands.find(({ name }) => name === 'change_plan'),
  );
  checkInputs(tools, true);
  checkInputs(commands, false);
}
