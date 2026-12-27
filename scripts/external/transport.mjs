import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const limit = 8 * 1024 * 1024 - 4096;

/** @param {number} bytes @param {string} [first] */
function boundary(bytes, first = 'a.txt') {
  const operations = [first, 'b.txt'].map((path) => ({ operation: 'file_create', confirm: true, path, text: '舰🌠"\\\n' }));
  const remaining = bytes - Buffer.byteLength(JSON.stringify(operations));
  const part = Math.floor(remaining / 2);
  for (const [i, op] of operations.entries()) op.text += 'x'.repeat(i ? remaining - part : part);
  assert.equal(Buffer.byteLength(JSON.stringify(operations)), bytes);
  return { operations };
}

/** @param {import('./process.mjs').Run} run @param {string} root @param {boolean} [desktop] */
export async function transfer(run, root, desktop = false) {
  const args = ['--project', root, ...(desktop ? ['--context', 'desktop'] : [])];
  const flags = ['--access', 'apply'];
  const cli = ['cli', 'change'];
  const plan = [...cli, 'plan', ...args, '--json', '--stdin'];
  const before = await readdir(root);
  const path = ('航'.repeat(230) + '/').repeat(6) + 'a.txt';
  await run(plan, { input: boundary(limit, path), expectedError: 'external.plan_too_large', expectedExit: 2, timeoutMs: 30000 });
  const reduced = boundary(limit - 5000, path);
  const long = JSON.parse(await run(plan, { input: reduced, timeoutMs: 30000 }));
  assert.ok(long.budget.maxOperationsBytes < limit);
  assert.equal(long.budget.remainingBytes, long.budget.maxOperationsBytes - limit + 5000);
  const exact = boundary(long.budget.maxOperationsBytes, path);
  const full = JSON.parse(await run(plan, { input: exact, timeoutMs: 30000 }));
  assert.equal(full.budget.remainingBytes, 0);
  const part = JSON.parse(
    await run([...cli, 'inspect', ...args, '--stdin', '--json'], {
      input: { ...exact, planId: full.planId, path, side: 'after', offset: 0, limit: 7 },
      timeoutMs: 30000,
    }),
  );
  assert.equal(part.text, '舰🌠');
  assert.equal(part.nextOffset, 7);
  const input = boundary(limit);
  const large = boundary(limit + 1);
  const size = await run(plan, { input: large, expectedError: 'external.plan_too_large', expectedExit: 2 });
  assert.match(JSON.parse(size).message, new RegExp(String(limit)));
  const summary = JSON.parse(await run(plan, { input, timeoutMs: 30000 }));
  assert.equal(summary.budget.operationsBytes, limit);
  assert.equal(summary.budget.remainingBytes, 0);
  assert.equal(summary.budget.maxOperationsBytes, limit);
  await run(['mcp', ...args], {
    timeoutMs: 30000,
    async mcp({ call, request }) {
      const reject = await request('over', 'tools/call', { name: 'change_plan', arguments: large });
      assert.equal(reject.result.isError, true);
      assert.equal(reject.result.structuredContent.code, 'external.plan_too_large');
      assert.deepEqual(await call('change_plan', input), summary);
      const end = await call('change_inspect', { planId: summary.planId, path: 'b.txt', side: 'after', offset: 4000000 });
      assert.equal(end.text, 'x'.repeat(65536));
    },
  });
  assert.deepEqual(await readdir(root), before);
  const reviewed = { ...input, planId: summary.planId };
  const record = JSON.parse(
    await run([...cli, 'inspect', ...args, '--stdin', '--json'], {
      input: { ...reviewed, path: 'a.txt', side: 'after', limit: 7 },
      timeoutMs: 30000,
    }),
  );
  assert.equal(record.text, '舰🌠');
  assert.equal(record.nextOffset, 7);
  if (desktop) {
    await run(['mcp', ...args, ...flags], {
      timeoutMs: 45000,
      async mcp({ call }) {
        const preview = await call('change_plan', input);
        assert.equal(preview.planId, summary.planId);
        const receipt = await call('change_apply', { planId: preview.planId });
        assert.equal(receipt.verified, true);
        assert.deepEqual(receipt.files, summary.files);
      },
    });
  } else {
    const receipt = JSON.parse(await run([...cli, 'apply', ...args, ...flags, '--stdin', '--json'], { input: reviewed, timeoutMs: 30000 }));
    assert.equal(receipt.verified, true);
    assert.deepEqual(receipt.files, summary.files);
  }
  const verify = JSON.parse(await run([...cli, 'verify', ...args, '--stdin', '--json'], { input: { files: summary.files } }));
  assert.equal(verify.verified, true);
  for (const op of input.operations) assert.equal(await readFile(join(root, op.path), 'utf8'), op.text);
}

/** @param {import('./process.mjs').Run} run @param {string} cwd */
export async function transport(run, cwd) {
  const root = join(cwd, '交接测试');
  await mkdir(root);
  const descriptor = JSON.stringify({ id: 'handoff', name: '边界', gameVersion: '0.98a', version: '1' });
  await writeFile(join(root, 'mod_info.json'), descriptor, { flag: 'wx' });
  await transfer(run, root);
  assert.equal(await readFile(join(root, 'mod_info.json'), 'utf8'), descriptor);
}
