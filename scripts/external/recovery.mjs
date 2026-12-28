import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

/** @typedef {import('./process.mjs').Run} Run */
/** @typedef {import('./process.mjs').Launch} Launch */
/** @typedef {Parameters<NonNullable<import('./process.mjs').Options['mcp']>>[0]['call']} Call */

const access = ['--access', 'apply'];
const clean = { pending: false };
const info = JSON.stringify({ id: 'review', name: '保存中断', version: '1', gameVersion: '0.98a' });
const initial = 'original-file-contents-not-for-the-journal';
const replacement = 'reviewed-replacement-not-for-the-journal';
const editedElsewhere = 'subsequent-independent-edit';
const milestone = 'marker/published.txt';

/** @param {string|Buffer} data */
const digest = (data) => createHash('sha256').update(data).digest('hex');

/** @param {string} path */
const create = (path) => ({ operation: 'file_create', path, text: replacement + '\n' + path, confirm: true });
const tail = Array.from({ length: 256 }, (_, i) => create('tail/步骤' + i + '.txt'));

/** @param {string} root @param {string} name @param {string[]} [extra] */
function command(root, name, extra = []) {
  return ['cli', ...name.split('_'), '--project', root, '--json', '--stdin', ...extra];
}

/** @param {string} root */
async function snapshot(root) {
  const entries = new Map();
  for (const item of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name);
    assert.ok(item.isDirectory() || item.isFile(), path);
    const { ino, mtimeNs } = await stat(path, { bigint: true });
    entries.set(relative(root, path).replaceAll('\\', '/'), { ino, mtimeNs, bytes: item.isFile() ? await readFile(path) : null });
  }
  return entries;
}

/** @param {Launch} launch @param {string} project @param {object} input */
async function interrupt({ exe, cwd, env }, project, input) {
  const args = command(project, 'change_apply', [...access, '--allow-delete']);
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
  const closed = new Promise((resolve) => child.once('close', resolve));
  /** @type {Error[]} */
  const errors = [];
  let interrupted = false;
  let diagnostics = '';
  /** @param {Error} error */
  function stop(error) {
    errors.push(error);
    if (child.pid && !child.killed && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  for (const output of [child.stdout, child.stderr]) {
    output.on('error', stop);
    output.setEncoding('utf8').on('data', (part) => (diagnostics += part));
  }
  const timeout = setTimeout(() => stop(Error('The CLI did not publish the marker within 60 seconds')), 60000);
  let observer;
  try {
    // Arm the observer before supplying stdin. A separate directory isolates the publication
    // event from the remaining file steps, without a sleep or an assumed stopping index.
    observer = watch(dirname(join(project, milestone)), (_, name) => {
      if (name === basename(milestone) && !interrupted) interrupted = child.kill('SIGKILL');
    });
    observer.on('error', stop);
    child.stdin.end(JSON.stringify(input));
    await closed;
  } catch (error) {
    stop(error instanceof Error ? error : Error(String(error)));
  } finally {
    observer?.close();
    await closed;
    clearTimeout(timeout);
  }
  if (errors.length) throw new AggregateError(errors, diagnostics);
  assert.ok(interrupted && child.exitCode !== 0, 'The target must be stopped during publication: ' + diagnostics);
  assert.equal(diagnostics, '');
}

/** @param {Call} call @param {number} [limit] */
async function review(call, limit = 100) {
  const first = await call('recovery_status', { limit });
  assert.equal(first.pending, true);
  const { reviewId, summary } = first;
  let page = first;
  const rows = [];
  for (;;) {
    assert.equal(page.offset, rows.length);
    assert.equal(page.reviewId, reviewId);
    assert.deepEqual(page.summary, summary);
    assert.ok(page.files.length > 0 && page.files.length <= limit);
    rows.push(...page.files);
    assert.ok(rows.length <= summary.total);
    assert.equal(page.nextOffset, rows.length === summary.total ? null : rows.length);
    if (page.nextOffset === null) break;
    limit = 100;
    page = await call('recovery_status', { offset: page.nextOffset, reviewId, limit });
  }
  return { first, rows };
}

/** @param {Run} run @param {Launch} launch @param {string} project @param {string} oldReview */
async function missingDescriptor(run, launch, project, oldReview) {
  await mkdir(join(project, 'marker'));
  await mkdir(join(project, 'tail'));
  const operations = [create(milestone), ...tail];
  const plan = JSON.parse(await run(command(project, 'change_plan'), { input: { operations }, timeoutMs: 60000 }));
  await interrupt(launch, project, { operations, planId: plan.planId });
  await rename(join(project, 'mod_info.json'), join(launch.cwd, 'withheld-descriptor'));
  const disk = await snapshot(project);
  assert.deepEqual(disk.get(milestone)?.bytes, Buffer.from(create(milestone).text));
  const missing = tail.filter(({ path }) => !disk.has(path)).length;
  assert.ok(missing > 0);
  await run(['mcp', '--project', project], {
    async mcp({ call, names }) {
      assert.ok(!names.includes('recovery_acknowledge'));
      const { first, rows } = await review(call);
      assert.equal(first.summary.before, missing);
      assert.equal(first.summary.after, operations.length - missing);
      assert.equal(rows.length, operations.length);
      assert.notEqual(first.reviewId, oldReview);
      for (const [i, { path, text }] of operations.entries()) {
        assert.equal(rows[i].path, path);
        assert.equal(rows[i].state, disk.has(path) ? 'after' : 'before');
        if (disk.has(path)) assert.deepEqual(disk.get(path).bytes, Buffer.from(text));
      }
      const ack = command(project, 'recovery_acknowledge', access);
      await run(ack, { input: { reviewId: oldReview, confirm: true }, expectedError: 'recovery.stale' });
      const handoff = { reviewId: first.reviewId, confirm: true };
      assert.deepEqual(JSON.parse(await run(ack, { input: handoff })), clean);
    },
  });
  assert.deepEqual(await snapshot(project), disk);
  await run(command(project, 'recovery_status'), { input: {}, expectedError: 'project.descriptor_missing' });
  return { total: operations.length, after: operations.length - missing, before: missing };
}

/** @param {Run} run @param {Launch} launch */
export async function recovery(run, launch) {
  const { cwd, env } = launch;
  const project = join(cwd, '中断的 Mod');
  const moved = join(cwd, '改名后');
  const descriptor = join(project, 'mod_info.json');
  const journal = join(cwd, 'local', 'com.delapsa-lanterna.pyxis-ad-astra', 'recovery');
  assert.equal(env.LOCALAPPDATA, join(cwd, 'local'));
  await mkdir(join(project, 'marker'), { recursive: true });
  await mkdir(join(project, 'tail'));
  await writeFile(descriptor, info, { flag: 'wx' });
  for (const file of ['edit.txt', 'delete.txt', 'move.txt']) await writeFile(join(project, file), initial, { flag: 'wx' });
  const version = digest(initial);
  const edits = [{ start: 0, end: initial.length, expected: initial, text: replacement }];
  const operations = [
    { operation: 'text_edit', path: 'edit.txt', version, edits },
    { operation: 'file_delete', path: 'delete.txt', version, confirm: true },
    { operation: 'file_move', path: 'move.txt', target: 'moved.txt', version, confirm: true },
    create(milestone),
    ...tail,
  ];
  const plan = command(project, 'change_plan');
  const first = JSON.parse(await run(plan, { input: { operations }, timeoutMs: 60000 }));
  assert.deepEqual(
    first.files.map((/** @type {{path:string}} */ file) => file.path),
    operations.map((op) => ('target' in op ? op.target : op.path)),
  );
  await interrupt(launch, project, { operations, planId: first.planId });
  const disk = await snapshot(project);
  assert.deepEqual(disk.get('mod_info.json')?.bytes, Buffer.from(info));
  assert.deepEqual(disk.get('edit.txt')?.bytes, Buffer.from(replacement));
  assert.deepEqual(disk.get('moved.txt')?.bytes, Buffer.from(initial));
  assert.ok(!disk.has('delete.txt') && !disk.has('move.txt'));
  assert.deepEqual(disk.get(milestone)?.bytes, Buffer.from(create(milestone).text));
  const missing = tail.filter(({ path }) => !disk.has(path));
  assert.ok(missing.length > 0, 'The test needs a partial publication');
  for (const { path, text } of tail) if (disk.has(path)) assert.deepEqual(disk.get(path).bytes, Buffer.from(text));

  const status = command(project, 'recovery_status', ['--access', 'read']);
  const firstPage = JSON.parse(await run(status, { input: { limit: 7 } }));
  const count = operations.length;
  const summary = {
    total: count,
    before: missing.length,
    after: count - missing.length,
    changed: 0,
    unchanged: 0,
    unknown: 0,
    intermediate: 0,
  };
  assert.equal(firstPage.pending, true);
  assert.equal(firstPage.operation, 'write');
  assert.match(firstPage.reviewId, /^[a-f0-9]{64}$/);
  assert.ok(firstPage.transactionId && Number.isSafeInteger(firstPage.startedAtMs));
  assert.deepEqual(firstPage.summary, summary);
  assert.equal(firstPage.offset, 0);
  assert.equal(firstPage.nextOffset, 7);
  assert.equal(firstPage.files.length, 7);
  const { reviewId } = firstPage;
  const approval = { reviewId, confirm: true };
  const differentProfile = ['--config-root', join(cwd, 'other-java-config')];
  assert.deepEqual(JSON.parse(await run([...status, ...differentProfile], { input: { limit: 7 } })), firstPage);
  const record = await snapshot(journal);
  assert.ok([...record.values()].some(({ bytes }) => bytes?.length > 0));
  for (const { bytes } of record.values()) {
    if (bytes) for (const secret of [initial, replacement, basename(cwd)]) assert.ok(!bytes.includes(secret));
  }

  await run(['mcp', '--project', project, '--access', 'read'], {
    async mcp({ names, call, request }) {
      assert.ok(names.includes('recovery_status') && !names.includes('recovery_acknowledge'));
      assert.equal((await call('file_read', { path: 'edit.txt' })).text, replacement);
      const denied = await request('hidden', 'tools/call', { name: 'recovery_acknowledge', arguments: approval });
      assert.equal(denied.error.code, -32602);
      const { first: same, rows } = await review(call, 7);
      assert.deepEqual(same, firstPage);
      assert.equal(rows.length, count);
      for (const [index, row] of rows.entries()) {
        const planned = first.files[index];
        const actual = disk.get(planned.path)?.bytes;
        assert.equal(row.index, index);
        assert.equal(row.path, planned.path);
        assert.equal(row.oldPath, planned.oldPath);
        assert.equal(row.directory, false);
        assert.equal(row.beforeHash, planned.beforeHash);
        assert.equal(row.afterHash, planned.afterHash);
        assert.equal(row.actualHash, actual ? digest(actual) : null);
        assert.equal(row.state, row.actualHash === planned.afterHash ? 'after' : 'before');
      }
      assert.ok(!JSON.stringify(rows).includes(basename(cwd)));
    },
  });
  await run(command(project, 'recovery_acknowledge'), { input: approval, expectedExit: 2, expectedError: 'external.arguments' });
  const ack = command(project, 'recovery_acknowledge', access);
  await run(ack, { input: { reviewId, confirm: false }, invalid: true });
  await run(status, { input: { offset: 7 }, invalid: true });
  assert.deepEqual(await snapshot(project), disk);

  // A descriptor can itself be affected. Never depend on a working project parser for review.
  await writeFile(descriptor, '{');
  await run(['mcp', '--project', project], {
    async mcp({ call }) {
      assert.deepEqual(await call('recovery_status', { limit: 7 }), firstPage);
    },
  });
  await writeFile(descriptor, info);

  // Reusing the display name and Mod ID must not transfer the old directory's restriction.
  await rename(project, moved);
  await mkdir(project);
  await run(status, { input: {}, expectedError: 'project.descriptor_missing' });
  await writeFile(descriptor, info, { flag: 'wx' });
  assert.deepEqual(JSON.parse(await run(status, { input: {} })), clean);
  const next = { operations: [create('another.txt')] };
  const other = JSON.parse(await run(plan, { input: next }));
  assert.equal(
    JSON.parse(await run(command(project, 'change_apply', access), { input: { ...next, planId: other.planId } })).verified,
    true,
  );
  assert.equal(await readFile(join(project, 'another.txt'), 'utf8'), create('another.txt').text);
  assert.deepEqual(JSON.parse(await run(command(moved, 'recovery_status'), { input: { limit: 7 } })), firstPage);
  const otherProject = join(cwd, '另一份 Mod');
  await rename(project, otherProject);
  await rename(moved, project);

  const unlock = JSON.parse(await run(plan, { input: next }));
  const submission = { ...next, planId: unlock.planId };
  const apply = command(project, 'change_apply', access);
  await run([...apply, ...differentProfile], { input: submission, expectedError: 'recovery.pending' });
  assert.deepEqual(await snapshot(journal), record);
  assert.ok(!(await snapshot(project)).has('another.txt'));

  // An independent change on a later page invalidates both the continuation and the approval.
  const last = tail.at(-1);
  assert.ok(last && !disk.has(last.path));
  await writeFile(join(project, last.path), editedElsewhere, { flag: 'wx' });
  const changed = await snapshot(project);
  await run(status, { input: { offset: 7, reviewId }, expectedError: 'recovery.stale' });
  await run(ack, { input: approval, expectedError: 'recovery.stale' });
  await run(['mcp', '--project', project, ...access], {
    async mcp({ call, request, names }) {
      assert.ok(names.includes('recovery_acknowledge'));
      const denied = await request('blocked', 'tools/call', { name: 'change_apply', arguments: submission });
      assert.equal(denied.result.isError, true);
      assert.equal(denied.result.structuredContent.code, 'recovery.pending');
      const { first: fresh, rows } = await review(call);
      assert.notEqual(fresh.reviewId, reviewId);
      assert.deepEqual(fresh.summary, { ...summary, before: missing.length - 1, changed: 1 });
      const changedFile = rows[count - 1];
      assert.equal(changedFile.path, last.path);
      assert.equal(changedFile.state, 'changed');
      assert.equal(changedFile.actualHash, digest(editedElsewhere));
      assert.deepEqual(await snapshot(project), changed);
      assert.deepEqual(await snapshot(journal), record);
      assert.deepEqual(await call('recovery_acknowledge', { reviewId: fresh.reviewId, confirm: true }), clean);
      assert.deepEqual(await call('recovery_status', {}), clean);
    },
  });
  assert.deepEqual(await snapshot(project), changed);
  assert.deepEqual(JSON.parse(await run(status, { input: {} })), clean);
  const published = JSON.parse(await run(apply, { input: submission }));
  assert.ok(published.committed && published.verified);
  assert.equal(await readFile(join(project, 'another.txt'), 'utf8'), create('another.txt').text);
  const final = await snapshot(project);
  final.delete('another.txt');
  assert.deepEqual(final, changed);
  const withoutDescriptor = await missingDescriptor(run, launch, otherProject, reviewId);
  const privateFiles = await snapshot(join(cwd, 'local'));
  for (const [path, item] of privateFiles)
    if (path.startsWith('com.delapsa-lanterna.pyxis-ad-astra/recovery/')) assert.equal(item.bytes, null, path);
  return { ...summary, staleApprovalRejected: true, acknowledgedWithoutFileChanges: true, withoutDescriptor };
}
