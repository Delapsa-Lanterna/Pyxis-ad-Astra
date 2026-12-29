import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { TestWorkspace } from './test-workspace.mjs';

const tool = resolve('scripts/shared/ci-frontend.mjs');

/** @param {TestWorkspace} work @param {string} action @param {string} [digest] @param {string} [revision] */
function run(work, action, digest = '', revision = 'a'.repeat(40)) {
  return spawnSync(process.execPath, [tool, action], {
    cwd: work.root,
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_SHA: revision, PYXIS_FRONTEND_SHA256: digest, GITHUB_OUTPUT: work.path('output') },
  });
}

test('packaging accepts only the complete frontend built for this revision', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'ci asset 中文');
  await root.run(async (work) => {
    await mkdir(work.path('dist/assets'), { recursive: true });
    const asset = work.path('dist/assets/table.js');
    await writeFile(asset, 'window.test=1');
    const missing = run(work, 'hash');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /index.html/);
    await writeFile(work.path('dist/index.html'), '<script src="assets/table.js"></script>');
    const build = run(work, 'hash');
    assert.equal(build.status, 0, build.stderr);
    const digest = build.stdout.trim();
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(run(work, 'verify', digest).status, 0);
    for (const [value, sha] of [
      [digest, 'b'.repeat(40)],
      ['', 'a'.repeat(40)],
      [digest, ''],
    ]) {
      assert.notEqual(run(work, 'verify', value, sha).status, 0);
    }
    await writeFile(asset, 'window.test=2');
    assert.notEqual(run(work, 'verify', digest).status, 0);
    await writeFile(asset, 'window.test=1');
    await rename(asset, asset + '.bak');
    assert.notEqual(run(work, 'verify', digest).status, 0);
    await writeFile(asset, 'window.test=1');
    assert.notEqual(run(work, 'verify', digest).status, 0);
    await unlink(asset + '.bak');
    assert.equal(run(work, 'verify', digest).status, 0);
  });
});

test('only the functional desktop build opts out of release LTO and uses verified assets', () => {
  /** @param {...string} args */
  const build = (...args) =>
    spawnSync(process.execPath, ['scripts/desktop/build.mjs', '--dry-run', ...args], { encoding: 'utf8', windowsHide: true });
  const normal = build();
  const ci = build('--ci');
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(ci.status, 0, ci.stderr);
  const original = JSON.parse(normal.stdout),
    prepared = JSON.parse(ci.stdout);
  assert.equal(prepared.executable, original.executable);
  assert.deepEqual(prepared.args.slice(0, original.args.length), original.args);
  assert.equal(original.profile, undefined);
  assert.equal(prepared.profile.CARGO_PROFILE_RELEASE_LTO, 'off');
  assert.ok(Number(prepared.profile.CARGO_PROFILE_RELEASE_CODEGEN_UNITS) > 1);
  const config = JSON.parse(prepared.args.at(-1));
  assert.match(
    config.build.beforeBuildCommand,
    /^node scripts\/prepare-build\.mjs && npm run version && node scripts\/shared\/ci-frontend\.mjs verify$/,
  );
});
