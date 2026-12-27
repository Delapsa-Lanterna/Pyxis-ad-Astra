import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** @typedef {import('./process.mjs').Run} Run */
/** @param {string} id */
const descriptor = (id) => JSON.stringify({ id, name: id, version: '1', gameVersion: '0.98a' });

/** @param {string} root @param {string} id */
async function mod(root, id) {
  await mkdir(join(root, 'data/weapons'), { recursive: true });
  await writeFile(join(root, 'mod_info.json'), descriptor(id), { flag: 'wx' });
  await writeFile(join(root, 'data/weapons/weapon_data.csv'), 'id,name,OPs\nold,Old,1\n', { flag: 'wx' });
  await writeFile(join(root, 'data/weapons/old.wpn'), "{id:'old',extra:6}", { flag: 'wx' });
  await writeFile(join(root, 'data/weapons/existing.wpn'), "{id:'existing',extra:4}", { flag: 'wx' });
}

/** @param {Run} run @param {string} cwd */
async function scopes(run, cwd) {
  const parent = join(cwd, 'parent');
  const child = join(parent, 'nested');
  await mod(parent, 'parent');
  await mod(child, 'child');
  for (const [a, b] of /** @type {[string,string][]} */ ([
    [parent, child],
    [child, parent],
  ])) {
    await run(['cli', 'project', 'inspect', '--project', a, '--reference', b], { expectedError: 'project.overlap' });
  }
  const op = { operation: 'file_create', path: 'nested/edit.txt', text: 'nested', confirm: true };
  await run(['cli', 'change', 'plan', '--project', parent, '--stdin'], {
    input: { operations: [op] },
    expectedError: 'project.nested_mod',
  });
}

/** @param {Run} run @param {string} cwd */
async function grants(run, cwd) {
  const root = join(cwd, 'rename');
  await mod(root, 'rename');
  const operations = [{ operation: 'rename', kind: 'weapon', id: 'old', nextId: 'existing', associated: 'read', allowOverwrite: true }];
  const base = ['--project', root, '--access', 'apply', '--allow-replace'];
  const value = JSON.parse(await run(['cli', 'change', 'plan', ...base, '--stdin'], { input: { operations } }));
  const approved = { operations, planId: value.planId };
  const apply = ['cli', 'change', 'apply', ...base, '--stdin'];
  await run(apply, { input: approved, expectedError: 'external.denied' });
  await run(['mcp', ...base], {
    async mcp({ request, call }) {
      const plan = await call('change_plan', { operations });
      assert.equal(plan.planId, value.planId);
      const response = await request('partial', 'tools/call', { name: 'change_apply', arguments: { planId: plan.planId } });
      assert.equal(response.result.isError, true);
      assert.equal(response.result.structuredContent.code, 'external.denied');
    },
  });
  assert.equal(await readFile(join(root, 'data/weapons/old.wpn'), 'utf8'), "{id:'old',extra:6}");
  const result = JSON.parse(await run([...apply, '--allow-delete'], { input: approved }));
  assert.equal(result.verified, true);
  await assert.rejects(readFile(join(root, 'data/weapons/old.wpn')), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, 'data/weapons/existing.wpn'), 'utf8'), "{id:'existing',extra:4}");
}

/** @param {Run} run @param {string} cwd */
async function refresh(run, cwd) {
  const current = join(cwd, 'watch');
  const other = join(cwd, 'reference');
  await mod(current, 'watch');
  await mod(other, 'initial');
  await run(['mcp', '--project', current, '--reference', other, '--access', 'read'], {
    async mcp({ call }) {
      assert.equal((await call('project_inspect', {})).references[0].modId, 'initial');
      await writeFile(join(other, 'mod_info.json'), descriptor('replacement'));
      const query = { kind: 'weapon', ids: ['old'], fields: ['OPs'], source: 'all' };
      const end = performance.now() + 6000;
      for (;;) {
        const data = await call('entity_get', query);
        if (data.records.some((/** @type {{source:{modId:string}}} */ row) => row.source.modId === 'replacement')) break;
        assert.ok(performance.now() < end, 'Reference update did not reach the saved source snapshot');
        await delay(30);
      }
      const selected = (await call('project_inspect', {})).references[0].modId;
      assert.equal(selected, 'replacement');
      const found = await call('entity_get', { ...query, source: 'reference:' + selected });
      assert.equal(found.records[0].fields.OPs, '1');
    },
  });
}

/** @param {Run} run @param {string} cwd */
async function handoff(run, cwd) {
  const root = join(cwd, 'handoff');
  await mod(root, 'handoff');
  const project = ['--project', root, '--access', 'apply'];
  const operations = [{ operation: 'set_field', kind: 'weapon', id: 'old', field: 'OPs', expected: 1, value: 2 }];
  const table = join(root, 'data/weapons/weapon_data.csv');
  let planId = '';
  await run(['mcp', ...project], {
    async mcp({ call }) {
      const create = { operation: 'file_create', path: 'notes.txt', text: 'saved', confirm: true };
      const plan = await call('change_plan', { operations: [create] });
      assert.equal((await call('change_apply', { planId: plan.planId })).verified, true);
      planId = (await call('change_plan', { operations })).planId;
    },
  });
  const fresh = JSON.parse(await run(['cli', 'change', 'plan', ...project, '--stdin'], { input: { operations } }));
  assert.equal(fresh.planId, planId);
  const apply = ['cli', 'change', 'apply', ...project, '--stdin'];
  const input = { operations, planId };
  const spec = join(root, 'data/weapons/existing.wpn');
  const original = await readFile(spec, 'utf8');
  await writeFile(spec, "{id:'existing',extra:5}");
  await run(apply, { input, expectedError: 'plan.stale' });
  assert.equal(await readFile(table, 'utf8'), 'id,name,OPs\nold,Old,1\n');
  await writeFile(spec, original);
  const published = JSON.parse(await run(apply, { input }));
  assert.equal(published.verified, true);
  assert.equal(await readFile(table, 'utf8'), 'id,name,OPs\nold,Old,2\n');
  assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), 'saved');
}

/** @param {Run} run @param {string} cwd */
async function replacedProject(run, cwd) {
  const root = join(cwd, 'identity');
  const previous = join(cwd, 'previous');
  const replacement = join(cwd, 'replacement');
  await mod(root, 'initial');
  await writeFile(join(root, 'notes.txt'), 'initial', { flag: 'wx' });
  const command = ['mcp', '--project', root, '--access', 'apply'];
  await run(command, {
    async mcp({ call, request }) {
      const operations = [{ operation: 'file_create', path: 'created.txt', text: 'test', confirm: true }];
      const plan = await call('change_plan', { operations });
      assert.equal((await call('project_inspect', {})).modId, 'initial');
      await rename(root, previous);
      await mod(root, 'replacement');
      await writeFile(join(root, 'notes.txt'), 'replacement', { flag: 'wx' });
      let attempt = 0;
      /** @param {string} name @param {object} input */
      const expired = async (name, input) => {
        const { result } = await request('stale-' + ++attempt, 'tools/call', { name, arguments: input });
        assert.equal(result.isError, true, name);
        assert.equal(result.structuredContent.code, 'session.root_changed', name);
      };
      await expired('project_inspect', {});
      await expired('entity_get', { kind: 'weapon', ids: ['old'], fields: ['name'] });
      await expired('file_read', { path: 'notes.txt' });
      await expired('change_plan', { operations });
      await expired('change_apply', { planId: plan.planId });
      await rename(root, replacement);
      await rename(previous, root);
      await expired('project_inspect', {});
    },
  });
  for (const path of [root, replacement]) await assert.rejects(readFile(join(path, 'created.txt')), { code: 'ENOENT' });
  await run(command, {
    async mcp({ call }) {
      assert.equal((await call('project_inspect', {})).modId, 'initial');
      assert.equal((await call('file_read', { path: 'notes.txt' })).text, 'initial');
    },
  });
}

/** @param {Run} run @param {string} cwd */
async function sequentialWrites(run, cwd) {
  const root = join(cwd, 'sequential');
  await mod(root, 'sequential');
  const table = join(root, 'data/weapons/weapon_data.csv');
  const tail = Array.from({ length: 4999 }, (_, index) => 'w' + index + ',Other,1\n').join('');
  const prefix = 'id,name,OPs\nold,Old,';
  await writeFile(table, prefix + '1\n' + tail);
  await run(['mcp', '--project', root, '--access', 'apply'], {
    timeoutMs: 120000,
    async mcp({ call }) {
      for (let expected = 1; expected <= 16; expected++) {
        const value = expected + 1;
        const operations = [{ operation: 'set_field', kind: 'weapon', id: 'old', field: 'OPs', expected, value }];
        const { planId } = await call('change_plan', { operations });
        const receipt = await call('change_apply', { planId });
        assert.equal(receipt.committed, true);
        assert.equal(receipt.verified, true);
        assert.equal(await readFile(table, 'utf8'), prefix + value + '\n' + tail);
      }
    },
  });
}

/** @param {Run} run @param {string} cwd */
async function inspection(run, cwd) {
  const root = join(cwd, 'inspection');
  const upstream = join(cwd, 'inspection-source');
  await mod(root, 'inspection');
  await mod(upstream, 'upstream');
  const path = 'data/strings/strings.json';
  const image = 'graphics/fixture.gif';
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64');
  for (const project of [root, upstream]) await mkdir(join(project, 'data/strings'));
  await writeFile(join(root, path), JSON.stringify({ group: { 'a/b~c': '本地' } }), { flag: 'wx' });
  await writeFile(join(upstream, path), JSON.stringify({ group: { text: '继承' } }), { flag: 'wx' });
  await mkdir(join(upstream, 'graphics'));
  await writeFile(join(upstream, image), bytes, { flag: 'wx' });
  const limit = 1024 * 1024;
  await writeFile(join(root, 'large.gif'), Buffer.concat([bytes, Buffer.alloc(limit + 1 - bytes.length)]), { flag: 'wx' });
  const base = ['--project', root, '--reference', upstream, '--access', 'read'];
  /** @param {string} group @param {object} input */
  const inspect = async (group, input) => JSON.parse(await run(['cli', group, 'inspect', ...base, '--stdin', '--json'], { input }));
  const catalog = await inspect('config', {});
  assert.equal(catalog.files.length, 9);
  assert.equal(catalog.files[0].path, 'mod_info.json');
  assert.equal(catalog.files[1].path, path);
  assert.deepEqual(catalog.files[1].target, { kind: 'config', id: 'strings' });
  const inherited = { kind: 'strings', pointer: '/group/text' };
  const report = await inspect('config', inherited);
  assert.equal(report.local.present, false);
  assert.equal(report.effective.value, '继承');
  assert.equal(report.effective.source.modId, 'upstream');
  assert.equal(report.valid, true);
  const source = { path: image, source: 'reference:upstream' };
  const metadata = await inspect('asset', source);
  assert.equal(metadata.bytes, bytes.length);
  assert.equal(metadata.contentBase64, undefined);
  const content = await inspect('asset', { ...source, includeContent: true });
  assert.deepEqual(Buffer.from(content.contentBase64, 'base64'), bytes);
  assert.equal(content.fingerprint, metadata.fingerprint);
  const large = { path: 'large.gif', includeContent: true };
  const limited = await inspect('asset', large);
  assert.equal(limited.diagnostic.code, 'resource.content_too_large');
  assert.equal(limited.diagnostic.maxBytes, limit);
  assert.equal(limited.diagnostic.bytes, limit + 1);
  assert.equal(limited.width, 1);
  assert.equal(limited.contentBase64, undefined);
  await run(['mcp', ...base], {
    async mcp({ call, names }) {
      assert.ok(names.includes('config_inspect'));
      assert.deepEqual(await call('config_inspect', {}), catalog);
      assert.equal((await call('config_inspect', catalog.examples[0])).effective.value, 'inspection');
      assert.deepEqual(await call('config_inspect', inherited), report);
      const local = await call('config_inspect', { kind: 'strings', pointer: '/group/a~1b~0c' });
      assert.equal(local.local.value, '本地');
      assert.equal(local.effective.source.kind, 'local');
      assert.deepEqual(await call('asset_inspect', source), metadata);
      assert.deepEqual(await call('asset_inspect', { ...source, includeContent: true }), content);
      assert.deepEqual(await call('asset_inspect', large), limited);
    },
  });
}

/** @param {Run} run @param {string} cwd */
async function rollback(run, cwd) {
  if (process.platform !== 'win32') return;
  const root = join(cwd, 'rollback');
  await mod(root, 'rollback');
  const file = join(root, 'blocked.txt');
  await writeFile(file, 'x', { flag: 'wx' });
  const before = (await readdir(root)).sort();
  const permissions = (await stat(file)).mode;
  const base = ['--project', root, '--stdin', '--json'];
  const { version } = JSON.parse(await run(['cli', 'file', 'read', ...base], { input: { path: 'blocked.txt' } }));
  const operations = [
    { operation: 'file_create', path: 'made/inside/a.txt', text: 'new', confirm: true },
    { operation: 'text_edit', path: 'blocked.txt', version, edits: [{ start: 0, end: 1, expected: 'x', text: 'y' }] },
  ];
  try {
    await chmod(file, 0o444);
    const plan = JSON.parse(await run(['cli', 'change', 'plan', ...base], { input: { operations } }));
    assert.equal(plan.files[0].path, 'made/inside/a.txt');
    await run(['cli', 'change', 'apply', ...base, '--access', 'apply'], {
      input: { operations, planId: plan.planId },
      expectedError: 'io.unexpected',
    });
  } finally {
    await chmod(file, permissions);
  }
  assert.equal(await readFile(file, 'utf8'), 'x');
  assert.deepEqual((await readdir(root)).sort(), before);
  const list = JSON.parse(await run(['cli', 'file', 'list', ...base], { input: { recursive: true } }));
  assert.ok(list.entries.every((/** @type {{path:string}} */ item) => item.path !== 'made' && !item.path.startsWith('made/')));
}

/** @param {Run} run @param {string} cwd */
export async function scope(run, cwd) {
  const failures = [];
  for (const scenario of [scopes, grants, refresh, handoff, replacedProject, sequentialWrites, inspection, rollback]) {
    try {
      await scenario(run, cwd);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Project access and review boundaries');
}
