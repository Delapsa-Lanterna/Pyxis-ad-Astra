import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** @typedef {import('./process.mjs').Run} Run */
/** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */
/** @typedef {{path:string,oldPath?:string,beforeHash:string|null,afterHash:string|null}} FileVersion */

const path = 'src/星 图.java';
const source = '\uFEFF舟🌠\r\nfirst\rsecond\nlast';
const edited = '\uFEFF舟⭐\r\nfirst\rsecond\n尾';
const read = { path, startLine: 2, endLine: 3 };
const scan = { query: '🌠' };
const listing = { directory: 'src', recursive: true };
const access = ['--access', 'apply'];
const grants = [...access, '--allow-delete', '--allow-replace'];
const legacy = Buffer.from([0xd6, 0xd0]);
const ambiguous = Buffer.from([0xc2, 0xa3, 13, 10]);
const note = 'x🌠x\r\n';

/** @param {string|Buffer|undefined} data */
function digest(data) {
  if (data === undefined) throw Error('Missing fixture content');
  return createHash('sha256').update(data).digest('hex');
}

/** @param {string} cwd @param {string} label */
async function fixture(cwd, label) {
  const work = join(cwd, '文件 ' + label);
  const project = join(work, '独立 Mod');
  const outside = join(work, 'outside.txt');
  await mkdir(work);
  await writeFile(outside, 'outside', { flag: 'wx' });
  /** @type {Record<string, string|Buffer>} */
  const before = {
    'mod_info.json': JSON.stringify({ id: 'external_files', name: '文本测试', version: '1', gameVersion: '0.98a' }),
    [path]: source,
    'old.txt': 'moved',
    'Sample.txt': 'case',
    'remove.txt': 'removed',
    'note.md': note,
    'legacy.txt': legacy,
    'currency.txt': ambiguous,
    'binary.txt': Buffer.from([0, 1, 2]),
    'unknown.exe': '🌠',
    'read.csv': 'id,name\r\nfixture,🌠\r\n',
    'read.ship': '{"hullId":"fixture","hullName":"🌠"}',
    'read.variant': '{"variantId":"fixture","displayName":"🌠"}',
    'read.json': '{"note":"🌠"}',
    '.git/private.txt': '🌠',
  };
  for (const [name, content] of Object.entries(before)) {
    const file = join(project, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { flag: 'wx' });
  }
  const after = { ...before };
  delete after['old.txt'];
  delete after['Sample.txt'];
  after['sample.txt'] = 'case';
  delete after['remove.txt'];
  after[path] = edited;
  after['note.md'] = '星🌠星\r\n';
  after['legacy.txt'] = '中';
  after['currency.txt'] = 'Â£\r\n';
  after['src/已移动.txt'] = 'moved';
  after['new/note.txt'] = 'new\r\n';
  const operations = [
    {
      operation: 'text_edit',
      path,
      version: digest(source),
      edits: [
        { start: 19, end: 23, expected: 'last', text: '尾' },
        { start: 2, end: 4, expected: '🌠', text: '⭐' },
      ],
    },
    { operation: 'file_create', path: 'new/note.txt', text: 'new\r\n', confirm: true },
    { operation: 'file_move', path: 'old.txt', target: 'src/已移动.txt', version: digest('moved'), confirm: true },
    { operation: 'file_delete', path: 'remove.txt', version: digest('removed'), confirm: true },
    { operation: 'text_replace', path: 'note.md', version: digest(note), find: 'x', replace: '星', count: 2, confirm: true },
    { operation: 'text_transcode', path: 'legacy.txt', version: digest(legacy), encoding: 'gb18030', confirm: true },
    { operation: 'text_transcode', path: 'currency.txt', version: digest(ambiguous), encoding: 'windows-1252', confirm: true },
    { operation: 'file_move', path: 'Sample.txt', target: 'sample.txt', version: digest('case'), confirm: true },
  ];
  return { project, outside, before, after, operations };
}

/** @param {Fixture} sample @param {Record<string,string|Buffer>} expected */
async function checkDisk({ project, outside }, expected) {
  const found = await readdir(project, { recursive: true, withFileTypes: true });
  const paths = found.filter((file) => !file.isDirectory()).map((file) => join(file.parentPath, file.name));
  assert.deepEqual(
    paths.sort(),
    Object.keys(expected)
      .map((file) => join(project, file))
      .sort(),
  );
  for (const [name, content] of Object.entries(expected)) assert.deepEqual(await readFile(join(project, name)), Buffer.from(content));
  assert.equal(await readFile(outside, 'utf8'), 'outside');
}

/** @param {Fixture} sample @param {FileVersion[]} files */
function checkVersions({ before, after, operations }, files) {
  assert.equal(files.length, operations.length);
  for (const item of operations) {
    const file = files.find((file) => file.path === (item.target ?? item.path));
    assert.ok(file, JSON.stringify(item));
    assert.equal(file.oldPath, item.target ? item.path : undefined);
    assert.equal(file.beforeHash, item.path in before ? digest(before[item.path]) : null);
    assert.equal(file.afterHash, file.path in after ? digest(after[file.path]) : null);
  }
}

/** @param {Fixture} sample @param {object[]} changes */
function checkReview({ operations, before, after }, changes) {
  const details = [
    {
      count: 2,
      edits: [
        { start: 2, end: 4, before: '🌠', after: '⭐', truncated: false },
        { start: 19, end: 23, before: 'last', after: '尾', truncated: false },
      ],
    },
    { preview: 'new\r\n', totalLines: 2 },
    { target: 'src/已移动.txt' },
    { totalLines: 1 },
    {
      count: 2,
      find: 'x',
      replace: '星',
      matches: [
        { start: 0, end: 1 },
        { start: 3, end: 4 },
      ],
    },
    { sourceEncoding: 'gb18030', targetEncoding: 'utf-8', preview: '中', totalLines: 1 },
    { sourceEncoding: 'windows-1252', targetEncoding: 'utf-8', preview: 'Â£\r\n', totalLines: 2 },
    { target: 'sample.txt' },
  ];
  assert.deepEqual(
    changes,
    operations.map(({ operation, path, target }, index) => ({
      operation,
      path,
      count: 1,
      truncated: false,
      beforeBytes: Buffer.byteLength(before[path] ?? ''),
      afterBytes: Buffer.byteLength(after[target ?? path] ?? ''),
      ...details[index],
    })),
  );
}

const preview = '星'.repeat(159) + '🌠';
const longCreate = { operation: 'file_create', path: 'large.txt', text: preview + 'hidden'.repeat(10_000), confirm: true };

/** @param {{changes: object[], files: FileVersion[]}} plan */
function checkLongReview(plan) {
  assert.partialDeepStrictEqual(plan.changes, [
    { path: 'large.txt', preview, truncated: true, afterBytes: Buffer.byteLength(longCreate.text) },
  ]);
  assert.deepEqual(plan.files, [{ path: longCreate.path, beforeHash: null, afterHash: digest(longCreate.text) }]);
  assert.ok(!JSON.stringify(plan).includes('hidden'));
}

/** @param {Fixture} sample @param {string} operation @param {string[]} [options] */
function command({ project }, operation, options = []) {
  return ['cli', ...operation.split('_'), '--project', project, ...options, '--json', '--stdin'];
}

/** @param {Run} run @param {Fixture} sample */
async function queries(run, sample) {
  const list = JSON.parse(await run(command(sample, 'file_list'), { input: listing }));
  assert.equal(list.total, 1);
  assert.equal(list.entries[0].path, path);
  assert.equal(list.entries[0].bytes, Buffer.byteLength(source));
  const excerpt = JSON.parse(await run(command(sample, 'file_read'), { input: read }));
  assert.equal(excerpt.text, 'first\rsecond\n');
  assert.equal(excerpt.start, 6);
  assert.equal(excerpt.end, 19);
  assert.equal(excerpt.version, digest(source));
  const result = JSON.parse(await run(command(sample, 'text_search'), { input: scan }));
  assert.equal(result.total, 6);
  const names = result.matches.map((/** @type {{path:string}} */ value) => value.path);
  assert.deepEqual(names, ['note.md', 'read.csv', 'read.json', 'read.ship', 'read.variant', path]);
  assert.deepEqual(result.matches.at(-1), { path, start: 2, end: 4, line: 1, column: 3, version: digest(source) });
  assert.deepEqual(result.skipped, [
    { path: 'binary.txt', reason: 'text.binary' },
    { path: 'legacy.txt', reason: 'text.invalid_utf8' },
    { path: 'unknown.exe', reason: 'text.unsupported' },
  ]);
  await run(['mcp', '--project', sample.project, '--access', 'read'], {
    async mcp({ names, call, request }) {
      for (const name of ['file_list', 'file_read', 'text_search']) assert.ok(names.includes(name));
      assert.deepEqual(await call('file_list', listing), list);
      assert.deepEqual(await call('file_read', read), excerpt);
      assert.deepEqual(await call('text_search', scan), result);
      const page = await call('text_search', { ...scan, limit: 2, offset: 1 });
      assert.equal(page.nextOffset, 3);
      assert.deepEqual(page.matches, result.matches.slice(1, 3));
      assert.equal((await call('file_read', { path: 'read.ship' })).editable, false);
      const decoded = await call('file_read', { path: 'legacy.txt', encoding: 'gbk' });
      assert.equal(decoded.text, '中');
      assert.equal(decoded.version, digest(legacy));
      assert.equal((await call('file_read', { path: 'currency.txt' })).text, '£\r\n');
      assert.equal((await call('file_read', { path: 'currency.txt', encoding: 'windows-1252' })).text, 'Â£\r\n');
      for (const name of ['../outside.txt', sample.outside, '.git/private.txt', 'binary.txt', 'src/CON.txt', 'src/item.txt:stream']) {
        const response = await request('invalid-' + name, 'tools/call', { name: 'file_read', arguments: { path: name } });
        assert.equal(response.result.isError, true, name);
      }
    },
  });
  await checkDisk(sample, sample.before);
}

/** @param {FileVersion[]} files */
function beforeRename(files) {
  const moved = files.find((file) => file.oldPath === 'Sample.txt');
  assert.ok(moved);
  const hash = digest(note).toUpperCase();
  return { files: [moved, { path: 'note.md', beforeHash: hash, afterHash: hash }] };
}

/** @param {Run} run @param {Fixture} sample */
async function cliChanges(run, sample) {
  const { operations } = sample;
  const [edit, create, move, remove, replace, transcode] = operations;
  const plan = command(sample, 'change_plan', grants);
  for (const invalid of [
    { ...edit, version: digest('stale') },
    { ...edit, edits: [[2, 4, '🌠', '星']] },
    { ...edit, edits: [{ start: 3, end: 4, expected: 'x', text: '' }] },
    { ...replace, count: 1 },
    { ...move, target: '../outside.txt' },
    { ...move, target: 'read.csv' },
    { ...move, target: sample.outside },
    { ...move, target: 'note.md' },
    ...[create, move, remove, replace, transcode].map((item) => ({ ...item, confirm: false })),
    ...['mod_info.json', 'read.csv', 'read.ship', 'read.variant', 'unknown.exe', 'binary.txt', '.git/private.txt'].map((path) => ({
      ...remove,
      path,
      version: digest(sample.before[path]),
    })),
  ]) {
    await run(plan, { input: { operations: [invalid] }, invalid: true });
  }
  const review = JSON.parse(await run(plan, { input: { operations } }));
  assert.match(review.planId, /^[a-f0-9]{64}$/);
  checkReview(sample, review.changes);
  checkLongReview(JSON.parse(await run(plan, { input: { operations: [longCreate] } })));
  checkVersions(sample, review.files);
  const pending = JSON.parse(await run(command(sample, 'change_verify'), { input: beforeRename(review.files) }));
  assert.deepEqual(
    pending.mismatches.map((/** @type {FileVersion} */ file) => file.path),
    ['sample.txt'],
  );
  const submission = { operations, planId: review.planId };
  for (const permissions of [[], access, [...access, '--allow-delete'], [...access, '--allow-replace']]) {
    await run(command(sample, 'change_apply', permissions), { input: submission, invalid: true });
  }
  await checkDisk(sample, sample.before);
  const apply = command(sample, 'change_apply', grants);
  const stale = join(sample.project, 'remove.txt');
  await writeFile(stale, 'elsewhere');
  await run(apply, { input: submission, invalid: true });
  await checkDisk(sample, { ...sample.before, 'remove.txt': 'elsewhere' });
  await writeFile(stale, 'removed');
  const current = JSON.parse(await run(plan, { input: { operations } }));
  const result = JSON.parse(await run(apply, { input: { operations, planId: current.planId } }));
  assert.equal(result.committed, true);
  assert.equal(result.verified, true);
  assert.deepEqual(result.files, current.files);
  checkVersions(sample, result.files);
  const receipt = JSON.parse(await run(command(sample, 'change_verify'), { input: { files: result.files } }));
  assert.equal(receipt.verified, true);
  await checkDisk(sample, sample.after);
}

/** @param {Run} run @param {Fixture} sample */
async function mcpChanges(run, sample) {
  // A stored plan must carry the same per-operation grants as an explicit CLI submission.
  for (const flag of ['--allow-delete', '--allow-replace']) {
    await run(['mcp', '--project', sample.project, ...access, flag], {
      async mcp({ call, request }) {
        const { planId } = await call('change_plan', { operations: sample.operations });
        const denied = await request('missing-grant', 'tools/call', { name: 'change_apply', arguments: { planId } });
        assert.equal(denied.result.isError, true);
        assert.equal(denied.result.structuredContent.code, 'external.denied');
      },
    });
    await checkDisk(sample, sample.before);
  }
  await run(['mcp', '--project', sample.project, ...grants], {
    async mcp({ call, request }) {
      const input = { operations: sample.operations };
      const invalid = { ...sample.operations[2], target: '../outside.txt' };
      const rejected = await request('escape', 'tools/call', {
        name: 'change_plan',
        arguments: { operations: [...input.operations.slice(0, 2), invalid] },
      });
      assert.equal(rejected.result.isError, true);
      const summary = await call('change_plan', input);
      checkReview(sample, summary.changes);
      checkLongReview(await call('change_plan', { operations: [longCreate] }));
      checkVersions(sample, summary.files);
      const pending = await call('change_verify', beforeRename(summary.files));
      assert.deepEqual(
        pending.mismatches.map((/** @type {FileVersion} */ file) => file.path),
        ['sample.txt'],
      );
      await checkDisk(sample, sample.before);
      const result = await call('change_apply', { planId: summary.planId });
      assert.equal(result.committed, true);
      assert.equal(result.verified, true);
      assert.deepEqual(result.files, summary.files);
      assert.equal((await call('change_verify', { files: result.files })).verified, true);
      assert.equal((await call('file_read', { path })).text, edited);
      assert.equal((await call('file_read', { path: 'legacy.txt' })).text, '中');
      assert.equal((await call('text_search', { query: '🌠' })).total, 5);
    },
  });
  await checkDisk(sample, sample.after);
}

/** @param {Run} run @param {string} cwd */
export async function files(run, cwd) {
  const cli = await fixture(cwd, 'CLI');
  await queries(run, cli);
  await cliChanges(run, cli);
  await mcpChanges(run, await fixture(cwd, 'MCP'));
}
