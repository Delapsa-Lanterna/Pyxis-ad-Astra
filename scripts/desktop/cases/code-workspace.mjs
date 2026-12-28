import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { commodityText } from '../sample.mjs';
import { immersiveFiles, samplePng } from '../../shared/performance-samples.mjs';
import { until } from '../runtime.mjs';

/** @param {import('playwright').Page} page */
function comparison(page) {
  const body = page.getByRole('textbox', { name: '文件内容', exact: true });
  const panel = page.getByRole('region', { name: '只读对照' });
  const other = panel.getByRole('textbox', { name: '对照内容' });
  const status = page.locator('.code-editor-status');
  const scroll = page.locator('.code-text-area .cm-scroller, .code-comparison .cm-scroller');
  const positions = () =>
    scroll.evaluateAll(async (panes) => {
      await new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
      return panes.map((pane) => [Math.round(pane.scrollTop), Math.round(pane.scrollLeft)]);
    });
  const visible = () =>
    scroll.evaluateAll((panes) =>
      panes.map((pane) => {
        const top = pane.getBoundingClientRect().top;
        const row = [...pane.querySelectorAll('.cm-line')].find((line) => line.getBoundingClientRect().bottom > top);
        const label = row?.textContent?.match(/^\s*\/\/ (\d+) /);
        if (!row || !label) throw Error('Missing numbered source line at the top of the pane');
        return { line: Number(label[1]) + 4, offset: Math.round(top - row.getBoundingClientRect().top), left: Math.round(pane.scrollLeft) };
      }),
    );
  const swap = () => panel.getByRole('button', { name: '与主栏交换' }).click();
  const close = () => page.locator('.titlebar').getByRole('button', { name: '关闭', exact: true }).click();
  return { body, other, status, scroll, positions, visible, swap, close };
}

/** @param {import('./registry.mjs').DesktopCase} context */
export async function codeWorkspace({ launch, fixture, options, check, artifacts }) {
  if (!options.game || options.mod) throw Error('Code workspace requires --game and generated samples');
  await mkdir(join(fixture.mod, 'src'), { recursive: true });
  const weapon = 'weapon_7';
  const missing = 'weapon_8';
  const defaults = JSON.parse(await readFile(new URL('../../../schemas/spec-defaults.json', import.meta.url), 'utf8'));
  const files = immersiveFiles(defaults, 0, 'weapons', 9);
  for (const [path, body] of files) {
    if (!path.startsWith('data/weapons/') || path.endsWith(missing + '.wpn')) continue;
    const target = join(fixture.mod, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  await mkdir(join(fixture.mod, 'graphics'));
  await writeFile(join(fixture.mod, 'graphics/sample.png'), Buffer.from(samplePng, 'base64'));
  const loadout = JSON.stringify({ weaponGroups: [{ weapons: { LEFT: weapon, RIGHT: missing } }] });
  const faction = JSON.stringify({ illegalCommodities: ['sample_1'] });
  await writeFile(join(fixture.mod, 'Loadout.variant'), loadout);
  await writeFile(join(fixture.mod, 'Supply.faction'), faction);
  const source = [
    'class Orbit {',
    '  int value() {return 1;}',
    '  int run(com.fs.starfarer.api.SettingsAPI settings) {settings.getWeaponSpec("' +
      weapon +
      '"); settings.getWeaponSpec("' +
      missing +
      '"); settings.getCommoditySpec("sample_1"); return value();}',
    ...Array.from({ length: 240 }, (_, i) => '  // ' + i + ' ' + 'abcdefgh'.repeat(35)),
    '}',
  ].join('\r\n');
  await writeFile(join(fixture.mod, 'src/Orbit.java'), source);
  await writeFile(join(fixture.mod, 'Outside.java'), 'class Outside {}');
  const app = await launch(),
    main = app.main;
  await main.evaluate(
    async ({ game, mod }) => {
      const invoke = Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke;
      const settings = await invoke('read_settings');
      await invoke('save_settings', { payload: { settings: { ...settings.value, starsectorRoot: game, javaExecutable: null } } });
      const manifest = await invoke('open_project_session', { payload: { modRoot: mod, starsectorRoot: game } });
      const stores = Reflect.get(/** @type {HTMLElement} */ (globalThis.document.querySelector('#app')), '__vue_app__').config
        .globalProperties.$pinia._s;
      stores.get('project').registerProjectManifest(manifest);
      stores.get('csv-editor').initializeModTables({ sessionId: manifest.sessionId, modRoot: manifest.modRoot, manifest });
      stores.get('workspace').registerMod({ modRoot: manifest.modRoot, displayName: 'Desktop sample', version: '1', status: 'ready' });
      stores.get('workspace').activateModTab(manifest.modRoot);
    },
    { game: options.game, mod: fixture.mod },
  );
  await main.getByRole('tab').filter({ hasText: 'Desktop sample' }).click();
  const entry = main.getByRole('button', { name: '代码编辑器', exact: true });
  const open = async () => {
    const before = new Set(app.context.pages());
    await entry.click();
    const created = () => app.context.pages().find((candidate) => !before.has(candidate));
    await until(created, 'code workspace window');
    const target = created();
    assert.ok(target);
    return target;
  };
  const begun = performance.now();
  const page = await open();
  await page.getByRole('heading', { name: '代码总览', exact: true }).waitFor();
  const openMilliseconds = performance.now() - begun;
  const management = () =>
    main.evaluate(() =>
      Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
        action: { kind: 'refresh' },
        operationKey: crypto.randomUUID(),
      }),
    );
  const tree = page.getByRole('complementary', { name: '项目文件' }),
    surface = page.getByRole('textbox', { name: '文件内容' });
  await check('formal navigation opens an empty window and ordinary text without Java', async () => {
    assert.equal((await management()).instances, 0);
    await tree.getByText('notes.txt', { exact: true }).dblclick();
    await surface.filter({ hasText: 'Initial text' }).waitFor();
    assert.equal((await management()).instances, 0);
    await surface.fill('Saved from project tree\r\n');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('footer').filter({ hasText: '已保存' }).waitFor();
    assert.equal(await readFile(fixture.notes, 'utf8'), 'Saved from project tree\n');
    await surface.fill('retained draft');
    await page.getByRole('button', { name: '打开代码总览', exact: true }).click();
    await page.getByRole('heading', { name: '代码总览', exact: true }).waitFor();
    await page.keyboard.press('Control+s');
    await page.getByRole('tab').filter({ hasText: 'notes.txt' }).click();
    await page.locator('footer').filter({ hasText: '未保存' }).waitFor();
    assert.equal(await readFile(fixture.notes, 'utf8'), 'Saved from project tree\n');
    await entry.click();
    assert.equal(app.context.pages().length, 2);
    assert.equal(await page.getByRole('tab').count(), 1);
    assert.match(await surface.innerText(), /retained draft/);
  });
  await check('file actions respect a separate open draft, preserve bytes and require a delete decision', async () => {
    const source = 'src/first.txt',
      copy = 'src/copy.txt',
      target = 'src/moved.txt';
    const row = /** @param {string} path */ (path) => tree.locator('[data-code-path="' + path + '"]');
    const dialog = page.locator('.app-dialog');
    const menu = page.locator('.window-context-menu');
    /** @param {string} path @param {string} action @param {string} label @param {string} [input] */
    async function apply(path, action, label, input) {
      await row(path).click({ button: 'right' });
      await menu.getByText(action, { exact: true }).click();
      if (input) await dialog.getByRole('textbox', { name: '目标相对路径' }).fill(input);
      await dialog.getByRole('region', { name: '文件操作预览' }).waitFor();
      await dialog.getByRole('button', { name: label, exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
    }
    const disk = /** @param {string} path */ (path) => readFile(join(fixture.mod, path), 'utf8');
    await apply('src', '新建文件', '新建文件', source);
    await page.getByRole('tab').filter({ hasText: 'first.txt' }).waitFor();
    assert.equal(await disk(source), '');
    const text = '已保存的文本 Ω';
    await surface.fill(text);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.locator('footer').filter({ hasText: '已保存' }).waitFor();
    assert.equal(await disk(source), text);
    await apply(source, '复制到', '确认复制', copy);
    assert.equal(await disk(copy), text);
    await apply(source, '移动或重命名', '确认移动', target);
    const moved = page.getByRole('tab').filter({ hasText: 'moved.txt' });
    await moved.waitFor();
    await assert.rejects(disk(source), { code: 'ENOENT' });
    assert.equal(await disk(target), text);
    await apply(target, '删除', '取消');
    assert.equal(await disk(target), text);
    await apply(target, '删除', '确认删除');
    await moved.waitFor({ state: 'detached' });
    await assert.rejects(disk(target), { code: 'ENOENT' });
    assert.equal(await disk(copy), text);
    await page.getByRole('tab').filter({ hasText: 'notes.txt' }).click();
    assert.match(await surface.innerText(), /retained draft/);
    assert.equal(await readFile(fixture.notes, 'utf8'), 'Saved from project tree\n');
    assert.equal((await management()).instances, 0);
  });
  await check('outside sources keep text editing and source-root Java starts one shared JVM', async () => {
    await tree.getByText('Outside.java', { exact: true }).dblclick();
    await page.getByRole('status').filter({ hasText: '不在 Java 分析的源码目录中' }).waitFor();
    assert.equal((await management()).instances, 0);
    await main.evaluate(() =>
      Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
        action: { kind: 'download' },
        operationKey: crypto.randomUUID(),
      }),
    );
    const search = page.getByRole('textbox', { name: '搜索项目文件' });
    await search.fill('Orbit');
    await search.press('Enter');
    await tree.getByText('Orbit.java', { exact: true }).dblclick();
    await until(async () => /Java 分析就绪|Java 分析失败/.test(await page.locator('footer').innerText()), 'Java startup', 60000);
    assert.match(await page.locator('footer').innerText(), /Java 分析就绪/);
    const state = await management();
    assert.equal(state.instances, 1);
    assert.equal(state.projects, 1);
    await search.fill('');
    await search.press('Enter');
  });
  /** @param {string} id */
  async function navigate(id) {
    await surface.press('Control+f');
    const find = page.getByRole('textbox', { name: '查找', exact: true });
    await find.fill(id);
    await find.press('Enter');
    await find.press('Escape');
    await surface.press('F12');
  }
  await check('Java strings remain ordinary text while method references use the active source', async () => {
    await surface.press('Control+Home');
    await surface.press('Control+f');
    const find = page.getByRole('textbox', { name: '查找', exact: true });
    await find.fill(weapon);
    await find.press('Enter');
    await find.press('Escape');
    await surface.press('ArrowLeft');
    await surface.press('ArrowRight');
    await surface.press('Shift+F12');
    const refs = page.getByRole('region', { name: '诊断与引用' });
    await refs.getByRole('heading', { name: /查找引用/ }).waitFor();
    await refs.getByText('当前分析范围内没有匹配位置', { exact: true }).waitFor();
    assert.equal(await refs.getByRole('region', { name: '配置引用' }).count(), 0);
    await page.getByRole('button', { name: '关闭结果面板', exact: true }).click();
    assert.equal(app.context.pages().length, 2);
  });
  await check('a CSV row without a weapon spec is reported without opening a target', async () => {
    await tree.getByText('Loadout.variant', { exact: true }).dblclick();
    await surface.filter({ hasText: missing }).waitFor();
    await navigate(missing);
    const warning = page.locator('.n-message').filter({ hasText: /weapon_8.*未列入可用候选/s });
    await warning.locator('.n-message__close').click();
    await warning.waitFor({ state: 'detached' });
    assert.equal(app.context.pages().length, 2);
    assert.equal(await main.locator('.csv-cell-selected').count(), 0);
  });
  await check('F12 on a faction commodity field focuses the matching ID cell in the main window', async () => {
    await tree.getByText('Supply.faction', { exact: true }).dblclick();
    await surface.filter({ hasText: 'illegalCommodities' }).waitFor();
    await navigate('sample_1');
    const cell = main.locator('.csv-cell-selected[data-column-key="id"]');
    await cell.locator('textarea:focus').waitFor({ state: 'attached' });
    assert.equal((await cell.locator('.csv-cell-value').innerText()).trim(), 'sample_1');
    assert.match((await cell.locator('textarea').getAttribute('aria-label')) ?? '', /第 2 行.*sample_1/);
    await main.screenshot({ path: join(artifacts, 'java-game-table-native.png') });
    await entry.click();
    assert.equal(app.context.pages().length, 2);
  });
  await check('F12 opens a weapon in a variant slot at its read-only identity and preserves the source', async () => {
    await page.getByRole('tab').filter({ hasText: 'Loadout.variant' }).click();
    await navigate(weapon);
    const opened = () => app.context.pages().find((candidate) => candidate !== page && candidate !== main);
    await until(opened, 'weapon spec window');
    const spec = opened();
    assert.ok(spec);
    const id = spec.locator('[data-field-path="id"]:focus input');
    await id.waitFor();
    assert.equal(await id.inputValue(), weapon);
    assert.equal(await id.isEditable(), false);
    await spec.screenshot({ path: join(artifacts, 'java-game-weapon-native.png') });
    await spec.locator('.titlebar').getByRole('button', { name: '关闭', exact: true }).click();
    await until(() => spec.isClosed(), 'weapon spec released');
    await entry.click();
    assert.equal(app.context.pages().length, 2);
    assert.equal(await readFile(join(fixture.mod, 'src/Orbit.java'), 'utf8'), source);
    assert.equal(await readFile(join(fixture.mod, 'data/weapons/weapon_7.wpn'), 'utf8'), files.get('data/weapons/weapon_7.wpn'));
    assert.equal(await readFile(fixture.table, 'utf8'), commodityText());
    assert.equal(await readFile(join(fixture.mod, 'Loadout.variant'), 'utf8'), loadout);
    assert.equal(await readFile(join(fixture.mod, 'Supply.faction'), 'utf8'), faction);
    await page.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
    await surface.filter({ hasText: 'getWeaponSpec' }).waitFor();
  });
  await check('source watcher refreshes the tree and preserves the edited document on rename', async () => {
    const moved = join(fixture.mod, 'src/Moved.java');
    await rename(join(fixture.mod, 'src/Orbit.java'), moved);
    await page.getByRole('tab').filter({ hasText: 'Moved.java' }).waitFor();
    await tree.getByText('Moved.java', { exact: true }).waitFor();
    await page.screenshot({ path: join(artifacts, 'code-workspace-native.png') });
  });
  const active = comparison(page);
  /** @type {[number, number][]} */
  const positions = [
    [1080, 96],
    [2100, 177],
  ];
  /** @type {Awaited<ReturnType<typeof active.visible>>} */
  let visible = [];
  /** @type {number[][]} */
  let exchanged = [];
  await check('method references navigate to the call and independent view positions exchange', async () => {
    const link = surface.getByRole('button', { name: /value\(\).*1 处引用/ });
    await link.click();
    const refs = page.getByRole('region', { name: '诊断与引用' });
    await refs.getByRole('heading', { name: /查找引用/ }).waitFor();
    await refs.locator('.code-result-entry').filter({ hasText: 'return value()' }).click();
    await active.status.filter({ hasText: '行 3，列' }).waitFor();
    await page.getByRole('button', { name: '关闭结果面板', exact: true }).click();
    await refs.waitFor({ state: 'hidden' });
    await surface.press('Control+Home');
    await surface.press('End');
    await surface.press('Shift+ArrowLeft');
    await active.status.filter({ hasText: '行 1，列 13 · 选中 1' }).waitFor();
    await surface.press('Control+Backslash');
    await active.other.waitFor();
    assert.equal(await active.other.getAttribute('contenteditable'), 'false');
    await active.other.press('Control+Home');
    await active.other.press('Shift+ArrowRight');
    await active.other.press('Shift+ArrowRight');
    await active.positions();
    // Only the main pane shows the two method links. Equal source rows therefore have different scrollTop values.
    const heights = await surface
      .locator('.code-method-links')
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
    assert.equal(heights.length, 2);
    assert.equal(await active.other.locator('.code-method-links').count(), 0);
    const hints = heights.reduce((sum, h) => sum + h, 0);
    exchanged = positions.map(([top, left], i) => [top + (i ? hints : -hints), left]).reverse();
    await active.scroll.evaluateAll((panes, positions) => {
      for (const [i, pane] of panes.entries()) {
        const target = positions[i];
        if (!target) throw Error('Unexpected pane');
        pane.scrollTo(target[1], target[0]);
      }
    }, positions);
    assert.deepEqual(await active.positions(), positions);
    visible = await active.visible();
    assert.equal(visible.length, 2);
    assert.ok(visible[0] && visible[1] && visible[0].line < visible[1].line);
    await active.swap();
    assert.deepEqual(await active.positions(), exchanged);
    assert.deepEqual(await active.visible(), [...visible].reverse());
    assert.match(await active.status.innerText(), /行 1，列 3 · 选中 2/);
    await page.screenshot({ path: join(artifacts, 'code-split-native.png') });
  });
  await active.close();
  await page.getByRole('button', { name: '放弃修改并关闭', exact: true }).click();
  await check('closing the project workspace releases the JVM and reader lifetime', async () => {
    await until(() => page.isClosed(), 'code editor released');
    await until(async () => (await management()).instances === 0, 'shared JVM released');
  });
  const layout = async () => {
    const directory = join(process.env.APPDATA ?? '', app.config.identifier, 'code-editor');
    const names = await readdir(directory);
    assert.equal(names.length, 1);
    assert.match(names[0] ?? '', /^[0-9a-f]{64}\.json$/);
    const raw = await readFile(join(directory, names[0] ?? ''), 'utf8');
    assert.doesNotMatch(raw, /class Orbit|retained draft|Saved from project tree|sample tab close|sample window close|已保存的文本/);
    return JSON.parse(raw);
  };
  const notes = 'Saved from project tree\n';
  await check('discard keeps only saved files and both reading positions in the project layout', async () => {
    const saved = await layout();
    assert.equal(await readFile(fixture.notes, 'utf8'), notes);
    assert.ok(saved.tabs.every(/** @param {{path:string}} tab */ (tab) => tab.path !== 'notes.txt'));
    const selected = saved.tabs[saved.active];
    assert.equal(selected.path.replaceAll('\\', '/'), 'src/Moved.java');
    assert.equal(saved.active, saved.split.tab);
    assert.ok(selected.position.topLine > saved.split.position.topLine);
    assert.deepEqual([selected.position.anchorColumn, selected.position.column], [1, 3]);
    assert.deepEqual([saved.split.position.anchorColumn, saved.split.position.column], [14, 13]);
  });
  const again = await open();
  const restored = comparison(again);
  await check('reopening restores the saved views and reacquires just one Java instance', async () => {
    await restored.other.waitFor();
    await restored.status.filter({ hasText: 'Java 分析就绪' }).waitFor();
    assert.deepEqual(await restored.positions(), exchanged);
    assert.deepEqual(await restored.visible(), [...visible].reverse());
    assert.match(await restored.status.innerText(), /行 1，列 3 · 选中 2/);
    assert.equal((await management()).instances, 1);
    await restored.swap();
    assert.deepEqual(await restored.positions(), positions);
    assert.deepEqual(await restored.visible(), visible);
    assert.match(await restored.status.innerText(), /行 1，列 13 · 选中 1/);
    await again.getByRole('button', { name: '关闭对照栏', exact: true }).click();
    await again.screenshot({ path: join(artifacts, 'code-reading-native.png') });
  });
  await check('tab close saves only the selected file and window close saves the remaining draft', async () => {
    const tab = again.getByRole('tab').filter({ hasText: 'notes.txt' });
    assert.equal(await tab.count(), 0);
    await again.getByRole('complementary', { name: '项目文件' }).getByText('notes.txt', { exact: true }).dblclick();
    await restored.body.filter({ hasText: 'Saved from project tree' }).waitFor();
    await restored.body.fill('sample tab close');
    await tab.click({ button: 'middle' });
    await again.getByRole('button', { name: '保存并关闭', exact: true }).click();
    await tab.waitFor({ state: 'detached' });
    assert.equal(await readFile(fixture.notes, 'utf8'), 'sample tab close');
    await again.getByRole('complementary', { name: '项目文件' }).getByText('notes.txt', { exact: true }).dblclick();
    await restored.body.filter({ hasText: 'sample tab close' }).waitFor();
    await restored.body.fill('sample window close');
    await restored.close();
    await again.getByRole('button', { name: '保存全部并关闭', exact: true }).click();
    await until(() => again.isClosed(), 'restored editor released');
    await until(async () => (await management()).instances === 0, 'restored Java project released');
    assert.equal(await readFile(fixture.notes, 'utf8'), 'sample window close');
    const saved = await layout();
    assert.equal(saved.tabs[saved.active].path, 'notes.txt');
    assert.equal(saved.split, null);
  });
  return { openMilliseconds, positions, exchanged, visible, files: 4, ordinaryTextInstances: 0, javaInstances: 1, finalInstances: 0 };
}
