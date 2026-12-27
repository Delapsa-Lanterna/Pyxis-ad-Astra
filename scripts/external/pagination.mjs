import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** @typedef {(name:string, input:object)=>Promise<any>} Query */
const target = { kind: 'variant', id: 'dense', limit: 500 };
const incoming = { ...target, direction: 'incoming' };
const wingIDs = Array.from({ length: 501 }, (_, i) => 'wing' + String(i).padStart(3, '0'));
const longValue = '中🌠"\\\n'.repeat(35000);
const name = 'a'.repeat(12288);
const maxBytes = 256 * 1024;

/** @param {Query} query @param {string} tool @param {object} input */
async function collect(query, tool, input) {
  let cursor;
  const seen = new Set();
  const pages = [];
  let pending = '';
  do {
    const result = await query(tool, cursor ? { ...input, cursor } : input);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= maxBytes, tool + ' exceeded the JSON byte budget');
    if (result.chunk) {
      assert.equal(result.chunk.encoding, 'json');
      assert.equal(result.chunk.offsetBytes, Buffer.byteLength(pending));
      pending += result.chunk.text;
      if (Buffer.byteLength(pending) === result.chunk.totalBytes) {
        pages.push(JSON.parse(pending));
        pending = '';
      }
    } else {
      assert.equal(pending, '');
      pages.push(result);
    }
    cursor = result.nextCursor;
    if (cursor) {
      assert.equal(result.truncated, true);
      assert.ok(!seen.has(cursor), 'Repeated cursor');
      seen.add(cursor);
    }
  } while (cursor);
  assert.equal(pending, '', 'Incomplete split document');
  return pages;
}

/** @param {Query} query */
async function checkReferences(query) {
  const direct = await collect(query, 'references_find', incoming);
  const impact = await collect(query, 'references_impact', target);
  for (const pages of [direct, impact]) {
    assert.ok(pages.length >= 2);
    for (const page of pages) assert.equal(page.total, wingIDs.length);
  }
  assert.deepEqual(
    direct
      .flatMap((page) => page.incoming)
      .map((edge) => edge.author.id)
      .sort(),
    wingIDs,
  );
  assert.deepEqual(
    impact
      .flatMap((page) => page.affected)
      .map((edge) => edge.record.id)
      .sort(),
    wingIDs,
  );
}

/** @param {Query} query */
async function checkField(query) {
  const [item] = await collect(query, 'entity_get', { kind: 'weapon', ids: ['large'], fields: ['name'] });
  assert.equal(item.records[0].fields.name, longValue);
  const [source] = await collect(query, 'source_explain', { kind: 'weapon', id: 'large', field: 'name' });
  assert.equal(source.value, longValue);
  const [config] = await collect(query, 'config_inspect', { kind: 'strings', pointer: '/ui/title' });
  assert.equal(config.local.value, longValue);
  assert.equal(config.effective.value, longValue);
}

/** @param {import('./process.mjs').Run} run @param {string} cwd */
export async function pagination(run, cwd) {
  const root = join(cwd, '分页');
  const wings = 'data/hulls/wing_data.csv';
  const rows = 'id,variant,op cost\n' + wingIDs.map((id) => id + ',dense,7\n').join('');
  const files = {
    'mod_info.json': JSON.stringify({ id: 'paging', name: 'Pages', version: '1', gameVersion: '0.98a' }),
    [wings]: rows,
    'data/variants/dense.variant': JSON.stringify({ hullId: 'base', variantId: 'dense', weaponGroups: [] }),
    'data/strings/strings.json': JSON.stringify({ ui: { title: longValue } }),
    'data/weapons/weapon_data.csv':
      'id,name,OPs\n' +
      Array.from({ length: 500 }, (_, i) => 'w' + i + ',' + name + ',3\n').join('') +
      'large,"' +
      longValue.replaceAll('"', '""') +
      '",4\n',
  };
  for (const [path, data] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data, { flag: 'wx' });
  }
  const flags = ['--project', root, '--access', 'read'];
  /** @type {Query} */
  const cli = async (name, input) => JSON.parse(await run(['cli', ...name.split('_'), ...flags, '--stdin', '--json'], { input }));
  const maximum = 8 * 1024 * 1024 - 4096;
  const huge = { kind: 'weapon', ids: [''], fields: ['OPs'] };
  huge.ids[0] = 'x'.repeat(maximum - Buffer.byteLength(JSON.stringify(huge)));
  const get = ['cli', 'entity', 'get', ...flags, '--stdin', '--json'];
  await run(get, { input: { ...huge, ids: [huge.ids[0] + 'x'] }, expectedError: 'external.arguments', expectedExit: 2 });
  const first = await cli('entity_get', huge);
  assert.ok(first.nextCursor);
  assert.equal(first.chunk.offsetBytes, 0);
  const second = await cli('entity_get', { ...huge, cursor: first.nextCursor });
  assert.equal(second.chunk.offsetBytes, Buffer.byteLength(first.chunk.text));
  assert.equal(second.chunk.totalBytes, first.chunk.totalBytes);
  await checkReferences(cli);
  const start = await cli('references_find', incoming);
  const stale = ['cli', 'references', 'find', ...flags, '--stdin', '--json'];
  await run(stale, { input: { ...incoming, id: 'other', cursor: start.nextCursor }, expectedError: 'entity.stale_cursor' });
  await run(['mcp', ...flags], {
    timeoutMs: 60000,
    async mcp({ call }) {
      await checkReferences(call);
      const viaMcp = await call('references_find', { ...incoming, cursor: start.nextCursor });
      assert.equal(viaMcp.total, 501);
      assert.ok(viaMcp.incoming.length > 0);
      const same = await cli('references_find', { ...incoming, cursor: start.nextCursor });
      assert.deepEqual(viaMcp, same);
      assert.deepEqual(
        start.incoming.concat(viaMcp.incoming).map((/** @type {{author:{id:string}}} */ edge) => edge.author.id),
        wingIDs,
      );
      const pages = await collect(call, 'entity_search', { kind: 'weapon', fields: ['id', 'name'], limit: 500 });
      const projected = pages.flatMap((page) => page.rows);
      assert.equal(projected.length, 501);
      for (const [index, row] of projected.entries()) {
        assert.deepEqual(row, index === 500 ? ['large', longValue] : ['w' + index, name]);
      }
      await checkField(call);
    },
  });
  // A new single-command process must resume a split record using stable source identities.
  await checkField(cli);
  for (const [path, data] of Object.entries(files)) assert.equal(await readFile(join(root, path), 'utf8'), data);
  await writeFile(join(root, wings), rows.replace('wing500', 'wing501'));
  await run(stale, { input: { ...incoming, cursor: start.nextCursor }, expectedError: 'entity.stale_cursor' });
}
