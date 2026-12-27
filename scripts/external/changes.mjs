import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const path = 'data/weapons/weapon_data.csv';

/** @param {string} raw */
const digest = (raw) => createHash('sha256').update(raw).digest('hex');

/** @param {import('./process.mjs').Run} run @param {import('./process.mjs').Run} review @param {string} modRoot */
export async function changes(run, review, modRoot) {
  const table = join(modRoot, path);
  const before = await readFile(table, 'utf8');
  const after = before.replace('atlas,800,6,', 'atlas,800,8,');
  const field = { operation: 'set_field', kind: 'weapon', id: 'atlas', field: 'OPs', expected: 6, value: 8 };
  const input = { operations: [field] };
  const base = ['--project', modRoot, '--stdin', '--json'];
  const plan = ['cli', 'change', 'plan', ...base];
  const apply = ['cli', 'change', 'apply', ...base, '--access', 'apply'];
  const inspect = ['cli', 'change', 'inspect', ...base];
  const initial = JSON.parse(await review(plan, { input }));
  assert.match(initial.planId, /^[a-f0-9]{64}$/);
  assert.equal(initial.files.length, 1);
  assert.equal(initial.files[0].path, path);
  assert.equal(initial.files[0].beforeHash, digest(before));
  assert.equal(initial.files[0].afterHash, digest(after));
  assert.deepEqual(initial.changes, [{ operation: 'set_field', kind: 'weapon', id: 'atlas', field: 'OPs', before: '6', after: '8', path }]);
  const reviewed = { ...input, planId: initial.planId };
  const preview = { ...reviewed, path, side: 'after' };
  const detail = JSON.parse(await review(inspect, { input: preview }));
  assert.deepEqual(detail.file, initial.files[0]);
  assert.deepEqual(detail.operationIndexes, [0]);
  assert.equal(detail.exists, true);
  assert.equal(detail.text, after);
  assert.equal(detail.bytes, Buffer.byteLength(after));
  assert.equal(detail.sha256, digest(after));
  assert.equal(JSON.parse(await review(inspect, { input: { ...preview, side: 'before' } })).text, before);
  for (const bad of [
    { path: 'mod_info.json' },
    { path: '../outside' },
    { side: 'wrong' },
    { offset: Buffer.byteLength(after) + 1 },
    { member: 'secret' },
    { limit: 3 },
  ]) {
    await review(inspect, { input: { ...preview, ...bad }, invalid: true });
  }
  await review(inspect, { input: { ...preview, operations: [{ ...field, value: 7 }] }, expectedError: 'plan.stale' });
  await review([...inspect, '--access', 'read'], { input: preview, invalid: true });
  await review(inspect, { input: { path, side: 'after', planId: initial.planId }, expectedError: 'external.arguments' });
  await review(apply, { input: { planId: initial.planId }, expectedError: 'external.arguments' });
  await review([...plan, '--access', 'read'], { input, invalid: true });
  await review(['cli', 'change', 'apply', ...base], { input: reviewed, invalid: true });
  await review(apply, { input, invalid: true });
  await review(apply, { input: { ...reviewed, operations: [{ ...field, value: 7 }] }, invalid: true });
  for (const bad of [{ value: 1.5 }, { id: 'ignored' }, { expected: 4 }, { id: '../atlas' }, { path: '../outside' }]) {
    await review(plan, { input: { operations: [{ ...field, ...bad }] }, invalid: true });
  }
  await review(['mcp', '--project', modRoot], {
    async mcp({ names, call, request }) {
      assert.ok(names.includes('change_plan'));
      assert.ok(!names.includes('change_apply'));
      assert.deepEqual(await call('change_plan', input), initial);
      const id = initial.planId;
      let offset = 0;
      let result = '';
      do {
        const part = await call('change_inspect', { planId: id, path, side: 'after', offset, limit: 41 });
        assert.equal(part.offset, offset);
        assert.ok(Buffer.byteLength(part.text) > 0 && Buffer.byteLength(part.text) <= 41);
        result += part.text;
        offset = part.nextOffset;
        if (offset !== null) assert.equal(offset, Buffer.byteLength(result));
      } while (offset !== null);
      assert.equal(result, after);
      assert.equal((await call('change_inspect', { planId: id, path, side: 'before' })).text, before);
      const denial = await request('hidden', 'tools/call', { name: 'change_apply', arguments: reviewed });
      assert.equal(denial.error.code, -32602);
    },
  });
  const external = before.replace('near,600', 'near,601');
  await writeFile(table, external);
  await run(inspect, { input: preview, invalid: true });
  await run(apply, { input: reviewed, invalid: true });
  assert.equal(await readFile(table, 'utf8'), external);
  await writeFile(table, before);
  const current = JSON.parse(await run(plan, { input }));
  const submit = { ...input, planId: current.planId };
  const result = JSON.parse(await run(apply, { input: submit }));
  assert.equal(result.planId, current.planId);
  assert.equal(result.committed, true);
  assert.equal(result.verified, true);
  assert.equal(await readFile(table, 'utf8'), after);
  await run(apply, { input: submit, invalid: true });
  assert.equal(await readFile(table, 'utf8'), after);
  const verify = ['cli', 'change', 'verify', ...base, '--access', 'read'];
  const receipt = { files: result.files };
  assert.equal(JSON.parse(await run(verify, { input: receipt })).verified, true);
  for (const invalid of [
    [path, null, false, result.files[0].beforeHash, result.files[0].afterHash],
    { ...result.files[0], oldPath: null },
  ]) {
    await run(verify, { input: { files: [invalid] }, expectedError: 'plan.invalid' });
  }
  await run(['mcp', '--project', modRoot, '--access', 'apply'], {
    async mcp({ names, call, request }) {
      assert.ok(names.includes('change_apply'));
      const reverse = { operations: [{ ...field, expected: '8', value: '6' }] };
      const summary = await call('change_plan', reverse);
      assert.equal((await call('change_inspect', { planId: summary.planId, path, side: 'after' })).text, before);
      const applied = await call('change_apply', { planId: summary.planId });
      assert.equal(applied.committed, true);
      assert.equal(applied.verified, true);
      assert.equal(await readFile(table, 'utf8'), before);
      const duplicate = await request('consumed', 'tools/call', { name: 'change_apply', arguments: { planId: summary.planId } });
      assert.equal(duplicate.result.isError, true);
      assert.equal((await call('change_verify', receipt)).verified, false);
      const read = await call('entity_get', { kind: 'weapon', fields: ['OPs'], ids: ['atlas'] });
      assert.equal(read.records[0].fields.OPs, '6');
    },
  });
  assert.equal(JSON.parse(await run(verify, { input: receipt })).verified, false);
  // A proposal-only host closes before a different client receives permission to publish.
  // Object member order may change when the host deserializes and forwards the arguments.
  let handoff = '';
  await run(['mcp', '--project', modRoot, '--access', 'propose'], {
    async mcp({ names, call }) {
      assert.ok(!names.includes('change_apply'));
      const proposal = await call('change_plan', input);
      assert.deepEqual(proposal.files, initial.files);
      handoff = JSON.stringify({ planId: proposal.planId, operations: [Object.fromEntries(Object.entries(field).reverse())] });
    },
  });
  assert.equal(await readFile(table, 'utf8'), before);
  await run(['mcp', '--project', modRoot, '--access', 'apply'], {
    async mcp({ call }) {
      const published = await call('change_apply', JSON.parse(handoff));
      assert.equal(published.committed, true);
      assert.equal(published.verified, true);
      assert.equal(published.planId, JSON.parse(handoff).planId);
      assert.deepEqual(published.files, initial.files);
      const verified = await call('change_verify', { files: initial.files });
      assert.equal(verified.verified, true);
      assert.deepEqual(verified.mismatches, []);
      assert.equal((await call('entity_get', { kind: 'weapon', ids: ['atlas'], fields: ['OPs'] })).records[0].fields.OPs, '8');
    },
  });
  assert.equal(await readFile(table, 'utf8'), after);
  assert.deepEqual(await readdir(join(modRoot, 'data/weapons')), ['weapon_data.csv']);
  assert.deepEqual((await readdir(modRoot)).sort(), ['data', 'mod_info.json']);
}
