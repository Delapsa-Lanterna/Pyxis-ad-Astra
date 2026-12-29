import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveConfig } from 'vite';
import { browserTestPlugin, root } from './vite-plugin.mjs';

/** @param {import('vite').ResolvedConfig} config */
function watchFilter(config) {
  const patterns = config.server.watch?.ignored;
  assert.ok(Array.isArray(patterns));
  const [ignored] = patterns;
  assert.ok(typeof ignored === 'function');
  return ignored;
}

test('browser updates follow text changes independently of build output and temporary workspaces', async () => {
  const plugin = browserTestPlugin();
  const config = await resolveConfig({ configFile: false, root, plugins: [plugin] }, 'serve');
  const matches = watchFilter(config);
  /** @param {string} path */
  const ignored = (path) => matches(root + path);
  assert.ok(ignored('src-tauri/target'));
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

test('a checkout inside an ignored parent still watches its own sources and excludes only its own build and plan directories', async () => {
  for (const parent of ['.zcode/plans', 'src-tauri/target']) {
    const checkout = resolve(root, parent, 'checkout [预览]');
    const config = await resolveConfig({ configFile: false, root: checkout, plugins: [browserTestPlugin('testbed')] }, 'serve');
    const ignored = watchFilter(config);
    for (const [name, expected] of /** @type {const} */ ([
      ['.', false],
      ['index.html', false],
      ['tsconfig.json', false],
      ['src/test/browser/host.ts', false],
      ['src-tauri/target-old/app.exe', false],
      ['.zcode/plans2/test.ts', false],
      ['.zcode/plans', true],
      ['.zcode/plans/demo/.config/index.html', true],
      ['src-tauri/target', true],
      ['src-tauri/target/release/pyxis-ad-astra.exe', true],
    ])) {
      const file = resolve(checkout, name);
      assert.equal(ignored(file), expected, file);
      assert.equal(ignored(file.replaceAll('\\', '/')), expected, file);
    }
  }
});
