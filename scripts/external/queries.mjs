import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const path = 'data/weapons/weapon_data.csv';

/** @param {string} modRoot */
export async function prepareWeapons(modRoot) {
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
  return [dirname(dirname(table)), dirname(table), table];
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

/** @param {import('./process.mjs').Run} run @param {string} modRoot */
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
}
