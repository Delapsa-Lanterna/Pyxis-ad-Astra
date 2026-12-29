import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { readJson, sha256, writeJson } from '../../java-analysis/runtime.mjs';
import { delay, openMod, until } from '../runtime.mjs';

/** @param {string} directory */
async function inventory(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Promise.all(files.map(async (file) => [file.slice(directory.length + 1), sha256(await readFile(file))]));
}

/** @param {string} prepared @param {string} root @param {string} jdt */
async function previousInstallation(prepared, root, jdt) {
  const current = await readJson(join(prepared, 'engine.json'));
  // Same JDT, different locked inventory. Recreate the package from before the decompiler was added.
  const files = current.files.filter(/** @param {{path:string}} file */ (file) => !file.path.startsWith('lib/vineflower-'));
  assert.equal(files.length, current.files.length - 1);
  const version = 'jdt-' + jdt + '-' + sha256(JSON.stringify(files)).slice(0, 16);
  const previous = join(root, version);
  for (const file of files) {
    const target = join(previous, file.path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(prepared, file.path), target);
    assert.equal(sha256(await readFile(target)), file.sha256);
  }
  await writeJson(join(previous, 'engine.json'), { ...current, version, files });
  return previous;
}

/** @param {import('playwright').Page} page */
async function observeEditor(page) {
  await page.evaluate(() => {
    const state = { added: 0, removed: 0, starts: 0, queries: 0 };
    Reflect.set(globalThis, '__startup', state);
    const editor = globalThis.document.querySelector('.code-editor');
    if (!editor) throw Error('Missing editor');
    const alertCount = (/** @type {NodeList} */ nodes) =>
      [...nodes].filter((node) => node instanceof globalThis.Element && node.matches('[role="alert"]')).length;
    new globalThis.MutationObserver((changes) => {
      for (const change of changes) {
        state.added += alertCount(change.addedNodes);
        state.removed += alertCount(change.removedNodes);
      }
    }).observe(editor, { childList: true });
    const original = globalThis.window.fetch;
    globalThis.window.fetch = async function (input, init) {
      const response = await original.call(this, input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'ipc.localhost' && url.pathname === '/java_editor' && typeof init?.body === 'string') {
        const { kind } = JSON.parse(init.body).action;
        if (kind === 'start') state.starts++;
        if (kind === 'browse') state.queries++;
      }
      return response;
    };
  });
  return () => page.evaluate(() => Reflect.get(globalThis, '__startup'));
}

/** @param {import('./registry.mjs').DesktopCase} context */
export async function javaStartup({ launch, fixture, options, check, artifacts }) {
  if (!options.game || options.mod) throw Error('Java startup requires --game and generated samples');
  await mkdir(join(fixture.mod, 'src'), { recursive: true });
  await writeFile(join(fixture.mod, 'src/Orbit.java'), 'class Orbit { com.fs.starfarer.api.SettingsAPI settings; }');
  const app = await launch();
  const main = app.main;
  assert.ok(app.environment.preparedJava, 'Java startup requires --prepared-java');
  const management = () =>
    main.evaluate(() =>
      Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
        action: { kind: 'refresh' },
        operationKey: crypto.randomUUID(),
      }),
    );
  const state = await management();
  const target = resolve(state.installationPath);
  const root = dirname(target);
  assert.ok(app.config.identifier.endsWith('.desktop-testing'));
  assert.equal(root, resolve(process.env.APPDATA ?? '', app.config.identifier, 'java-analysis', 'dependencies'));
  const prepared = join(dirname(root), 'prepared-fixture');
  await rename(target, prepared);
  const previous = await previousInstallation(prepared, root, state.jdtVersion);
  const before = await inventory(previous);
  await main.evaluate(async (game) => {
    const invoke = Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke;
    const settings = await invoke('read_settings');
    await invoke('save_settings', { payload: { settings: { ...settings.value, starsectorRoot: game, javaExecutable: null } } });
  }, options.game);
  await openMod(main, fixture.mod, options.game, 'commodities');
  await main.getByRole('tab').filter({ hasText: 'Desktop sample' }).click();
  const prior = new Set(app.context.pages());
  await main.getByRole('button', { name: '代码编辑器', exact: true }).click();
  const created = () => app.context.pages().find((candidate) => !prior.has(candidate));
  await until(created, 'code editor');
  const page = created();
  assert.ok(page);
  await page.getByRole('heading', { name: '代码总览', exact: true }).waitFor();
  const measure = await observeEditor(page);
  const panel = page.getByRole('complementary', { name: '游戏 API 浏览器' });
  const input = panel.getByRole('textbox', { name: '搜索游戏 API' });
  const alert = page.locator('.code-editor > [role="alert"]');
  const refresh = panel.getByRole('button', { name: '刷新 API' });
  const retry = page.getByRole('button', { name: '重试分析' });
  const card = main.locator('section.panel-card').filter({ has: main.getByRole('heading', { name: 'Java 分析', exact: true }) });
  const install = card.getByRole('button', { name: '安装匹配版本' });
  const type = panel.getByText('SettingsAPI', { exact: true });
  /** @param {number} starts @param {string} message */
  const failed = async (starts, message) => {
    await alert.filter({ hasText: message }).waitFor();
    await until(async () => (await measure()).starts === starts && (await retry.isEnabled()), 'completed startup ' + starts);
    assert.equal(await page.getByRole('alert').count(), 1);
    assert.equal(await panel.getByRole('status').count(), 0);
    assert.deepEqual(await measure(), { added: 1, removed: 0, starts, queries: 0 });
  };
  await check('one API click on a different component set leaves one stable alert across typing and category changes', async () => {
    await page.getByRole('button', { name: '游戏 API 浏览器', exact: true }).click();
    await failed(1, '组件版本不匹配');
    assert.match(await alert.innerText(), /安装匹配版本/);
    const bounds = await panel.boundingBox();
    assert.ok(bounds);
    for (const label of ['包', '方法', '类型']) await panel.getByRole('button', { name: label, exact: true }).click();
    await input.pressSequentially('SettingsAPI');
    // Cover four former source-refresh intervals after the last input event.
    await delay(1200);
    await failed(1, '安装匹配版本');
    assert.deepEqual(await panel.boundingBox(), bounds);
    await page.screenshot({ path: join(artifacts, 'mismatch-editor.png') });
    await refresh.click();
    await failed(2, '安装匹配版本');
    assert.deepEqual(await panel.boundingBox(), bounds);
  });
  await check('a failed analysis keeps the same alert and retry button while the script name changes', async () => {
    await panel.getByRole('button', { name: '关闭 API 浏览器' }).click();
    await page.getByRole('complementary', { name: '项目文件' }).locator('[data-code-path="src"]').click({ button: 'right' });
    await page.locator('.window-context-menu').getByText('新建 Java 类型', { exact: true }).click();
    const dialog = page.locator('.app-dialog');
    const targetName = dialog.getByRole('textbox', { name: '目标相对路径' });
    await dialog.locator('.code-template-kind').click();
    await page.getByText('光束效果', { exact: true }).click();
    await targetName.fill('src/R');
    const message = dialog.getByRole('alert').filter({ hasText: '安装匹配版本' });
    await message.waitFor();
    const original = await message.elementHandle();
    const action = await dialog.getByRole('button', { name: '重新预览' }).elementHandle();
    await targetName.pressSequentially('ay', { delay: 220 });
    assert.ok(await original.evaluate((element) => element.isConnected));
    assert.ok(await action.evaluate((element) => element.isConnected));
    assert.equal(await targetName.inputValue(), 'src/Ray');
    assert.equal(await dialog.getByRole('region', { name: '文件操作预览' }).count(), 0);
    await targetName.fill('src/3bad');
    await dialog.getByRole('alert').filter({ hasText: 'Java 标识符' }).waitFor();
    await targetName.fill('src/Ray');
    await message.waitFor();
    await dialog.screenshot({ path: join(artifacts, 'mismatch-template.png') });
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '游戏 API 浏览器', exact: true }).click();
    await panel.waitFor();
    await failed(2, '安装匹配版本');
    assert.deepEqual(await readdir(join(fixture.mod, 'src')), ['Orbit.java']);
  });
  await check('settings and manual retries distinguish other versions, an empty installation and damaged files', async () => {
    await main.getByRole('button', { name: '工作区菜单', exact: true }).click();
    await main.getByText('设置', { exact: true }).click();
    await card.getByText(/目标版本 JDT|已安装版本 JDT/).waitFor();
    assert.match(await card.innerText(), /组件版本不匹配/);
    assert.ok(await install.isEnabled());
    await card.getByText('0 个 JVM · 0 个项目', { exact: true }).waitFor();
    assert.ok(await card.getByRole('button', { name: '移除组件' }).isDisabled());
    await card.screenshot({ path: join(artifacts, 'mismatch-settings.png') });
    await rename(previous, previous + '.staging');
    await retry.click();
    await failed(3, '尚未安装 Java 分析组件');
    await card.getByRole('button', { name: '下载安装' }).waitFor();
    await card.getByText('0 个 JVM · 0 个项目', { exact: true }).waitFor();
    await rename(previous + '.staging', previous);
    await mkdir(target);
    await copyFile(join(prepared, 'engine.json'), join(target, 'engine.json'));
    await retry.click();
    await failed(4, '不完整或已损坏');
    await card.getByRole('button', { name: '检查并修复' }).waitFor();
    await card.getByText('0 个 JVM · 0 个项目', { exact: true }).waitFor();
    await rename(target, join(dirname(root), 'damaged-fixture'));
  });
  await check('explicit installation from verified staging keeps the old package and waits for manual retry', async () => {
    await rename(prepared, target + '.staging');
    await card.getByRole('button', { name: '刷新状态' }).click();
    await install.click();
    await card.getByText(/已安装版本 JDT/).waitFor();
    const installed = await management();
    assert.equal(installed.installation, 'installed');
    assert.equal(installed.instances, 0);
    assert.equal(installed.stagedBytes, 0);
    assert.deepEqual(await inventory(previous), before);
    await failed(4, '检查并修复');
    await retry.click();
    await type.waitFor();
    await delay(600);
    assert.equal(await alert.count(), 0);
    assert.equal(await input.inputValue(), 'SettingsAPI');
    assert.deepEqual(await measure(), { added: 1, removed: 1, starts: 5, queries: 1 });
    assert.equal((await management()).instances, 1);
    await page.screenshot({ path: join(artifacts, 'recovered.png') });
  });
  await check('stopped sessions retire stale results, remain stopped, then resume through API refresh', async () => {
    await card.getByRole('button', { name: '停止全部分析' }).click();
    await main.getByRole('dialog').getByRole('button', { name: '停止全部分析' }).click();
    await card.getByText('0 个 JVM · 0 个项目', { exact: true }).waitFor();
    await refresh.click();
    await alert.filter({ hasText: 'Java 分析已停止' }).waitFor();
    await delay(600);
    assert.equal(await type.count(), 0);
    assert.equal(await panel.getByRole('alert').count(), 0);
    assert.deepEqual(await measure(), { added: 2, removed: 1, starts: 5, queries: 2 });
    await refresh.click();
    await type.waitFor();
    assert.equal(await alert.count(), 0);
    assert.deepEqual(await measure(), { added: 2, removed: 2, starts: 6, queries: 3 });
  });
  const counts = await measure();
  await check('closing the recovered editor releases analysis and preserves all files of the other version', async () => {
    await page.locator('.titlebar').getByRole('button', { name: '关闭', exact: true }).click();
    await until(() => page.isClosed(), 'editor closed');
    await until(async () => (await management()).instances === 0, 'Java released');
    assert.deepEqual(await inventory(previous), before);
  });
  return { environment: app.environment, counts, preservedFiles: before.length };
}

/** @param {string} log @param {import('./registry.mjs').DesktopCase['check']} check */
export async function verifyStartupLogs(log, check) {
  await check('native history matches every failed click and each successful launch and release', async () => {
    const count = (/** @type {string} */ event) => log.split('[java_analysis.' + event + ']').length - 1;
    assert.equal(count('start_failed'), 4);
    assert.equal(count('start'), 2);
    assert.equal(count('release'), 2);
    assert.equal(count('window_failed'), 5);
    assert.equal(count('cleanup_failed'), 0);
  });
}
