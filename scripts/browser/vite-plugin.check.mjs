import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import { resolveConfig } from 'vite';
import { browserTestPlugin, root } from './vite-plugin.mjs';

test('browser updates follow text changes independently of build output and temporary workspaces', async () => {
  const plugin = browserTestPlugin();
  const config = await resolveConfig({ configFile: false, root, plugins: [plugin] }, 'serve');
  assert.ok(Array.isArray(config.server.watch?.ignored));
  assert.ok(config.server.watch.ignored.includes('**/src-tauri/target/**'));
  const patterns = config.server.watch.ignored;
  /** @param {string} path */
  const ignored = (path) => patterns.some((pattern) => typeof pattern === 'string' && matchesGlob(root + path, pattern));
  for (const path of ['.zcode/plans/sample/tsconfig.json', '.zcode/plans/sample/index.html', 'src-tauri/target/build/trace.json'])
    assert.ok(ignored(path), path);
  for (const path of ['tsconfig.json', 'index.html', 'src/test/browser/host.ts']) assert.ok(!ignored(path), path);
  const handle = plugin.hotUpdate.handler;
  for (const path of ['src/test/browser/host.ts', 'src/test/browser/preview/WorkspaceShell.vue', 'src/test/browser/browser.css']) {
    const file = (root + path).replaceAll('\\', '/');
    const original = await readFile(file, 'utf8');
    const same = { file, read: () => original };
    const changed = { file, read: async () => original + '\n' };
    assert.deepEqual(await handle({ ...same, type: 'update' }), []);
    assert.equal(await handle({ ...changed, type: 'update' }), undefined);
    assert.deepEqual(await handle({ ...changed, type: 'update' }), []);
    assert.equal(await handle({ ...same, type: 'update' }), undefined);
    assert.equal(await handle({ ...same, type: 'delete' }), undefined);
    assert.equal(await handle({ ...same, type: 'create' }), undefined);
    assert.deepEqual(await handle({ ...same, type: 'update' }), []);
  }
  assert.equal(await handle({ file: root + 'unknown.bin', type: 'update', read: () => assert.fail('untracked binary') }), undefined);
});
