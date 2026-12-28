import { appThemes } from '../../../shared/app-themes.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';

/** @param {import('playwright').Page} page @param {string} output */
export async function verifyCodeWorkspace(page, output) {
  const projectName = await page.evaluate(() => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace'),
      project = workspace.projects[1];
    project.textFiles.set(project.manifest.modRoot + '/notes.txt', 'Sample text');
    project.textFiles.set(project.manifest.modRoot + '/data/linked.txt', 'a\r\nChanged text\rb\n');
    project.textFiles.set(project.manifest.modRoot + '/data/over-limit.txt', 'Changed text' + '🪐'.repeat(1024 * 1024));
    project.textFiles.set(project.manifest.modRoot + '/build/excluded.txt', 'Changed text');
    project.textFiles.set(
      project.manifest.modRoot + '/data/matches.txt',
      Array.from({ length: 320 }, (_, i) => '星🪐' + (i + 1) + ' GlassComet').join('\r\n'),
    );
    project.textFiles.set(project.manifest.modRoot + '/src/Orbit.java', 'class Orbit {}\r\n');
    project.textFiles.set(project.manifest.modRoot + '/Outside.java', 'class Outside {}');
    return String(project.manifest.modInfo.name);
  });
  const main = page.frameLocator('iframe[data-window="main"]');
  await main.getByRole('tab').first().click();
  const reveal = async () => {
    const toggle = main.getByRole('button', { name: '展开导航栏', exact: true });
    if (await toggle.count()) await toggle.click();
  };
  await reveal();
  const navigation = main.locator('.mod-navigation-button').filter({ hasText: '代码编辑器' });
  assert.equal(await main.locator('.mod-navigation-button').last().innerText(), '代码编辑器');
  const began = performance.now();
  await navigation.click();
  const label = await page.evaluate(
    () => [...Reflect.get(globalThis, 'browserWorkspace').windows].find(([, entry]) => entry.context?.kind === 'code-editor')[0],
  );
  const editor = page.frameLocator('iframe[data-window="' + label + '"]');
  await editor.getByRole('heading', { name: '代码总览', exact: true }).waitFor();
  const openMilliseconds = performance.now() - began;
  const javaCalls = () =>
    page.evaluate(
      () =>
        Reflect.get(globalThis, 'browserWorkspace').calls.filter(
          /** @param {{command:string}} entry */ (entry) => entry.command === 'java_editor',
        ).length,
    );
  assert.equal(await javaCalls(), 0);
  const tree = editor.getByRole('complementary', { name: '项目文件' });
  await tree.getByText('notes.txt', { exact: true }).click();
  const notes = editor.getByRole('tab', { name: 'notes.txt', exact: true });
  await notes.waitFor();
  assert.equal(await notes.getAttribute('aria-description'), '临时预览 · 已保存');
  await page.keyboard.press('Enter');
  await editor.locator('[aria-description="已保存"]').filter({ hasText: 'notes.txt' }).waitFor();
  const surface = editor.getByRole('textbox', { name: '文件内容' });
  await surface.filter({ hasText: 'Sample text' }).waitFor();
  const projectSearch = editor.getByRole('complementary', { name: '项目搜索' });
  const find = projectSearch.getByRole('textbox', { name: '查找项目正文' });
  for (const key of ['f', 'h', 'F', 'H']) {
    await surface.press('Control+Shift+' + key);
    await find.waitFor();
    assert.equal(await find.evaluate((element) => element.ownerDocument.activeElement === element), true);
    assert.equal(await projectSearch.getByRole('textbox', { name: '项目替换为' }).count(), Number(key.toLowerCase() === 'h'));
    assert.equal(await editor.locator('.cm-search').count(), 0);
    await find.press('Escape');
    await projectSearch.waitFor({ state: 'hidden' });
  }
  assert.equal(await javaCalls(), 0);
  await surface.press('Control+g');
  const quick = editor.getByRole('dialog', { name: '快速导航' });
  await quick.getByRole('combobox', { name: '跳转到行列' }).fill(':1:4');
  await quick.getByRole('option', { name: /行 1，列 4/ }).click();
  await editor.locator('footer').filter({ hasText: '行 1，列 4' }).waitFor();
  await surface.press('Control+Shift+p');
  await quick.getByRole('combobox', { name: '执行命令' }).fill('>固定标签');
  await quick.getByRole('combobox').press('Enter');
  assert.equal(await notes.getAttribute('aria-description'), '已固定 · 已保存');
  await surface.fill('Changed text');
  await main.getByRole('tab').first().click();
  await reveal();
  await navigation.click();
  assert.equal(await editor.getByRole('tab').count(), 1);
  assert.match(await surface.innerText(), /Changed text/);
  await surface.press('Control+Shift+h');
  await find.fill('Changed text');
  await projectSearch.getByRole('textbox', { name: '项目替换为' }).fill('Edited');
  const preview = projectSearch.getByRole('button', { name: '预览替换 2 处' });
  await preview.waitFor();
  const skipped = projectSearch.locator('summary').filter({ hasText: /未搜索 \d+ 份文件/ });
  await skipped.click();
  await projectSearch.getByText(/over-limit\.txt.*4 MiB/).waitFor();
  const omittedCount = await skipped.innerText();
  await projectSearch.screenshot({ path: join(output, 'project-search-skipped.png'), animations: 'disabled' });
  await skipped.click();
  await preview.click();
  const dialog = editor.locator('.app-dialog').filter({ hasText: '预览项目替换' });
  const omissions = dialog.locator('summary').filter({ hasText: /未搜索 \d+ 份文件/ });
  await omissions.click();
  await dialog.getByText(/over-limit\.txt.*4 MiB/).waitFor();
  assert.equal(await omissions.innerText(), omittedCount);
  await dialog.screenshot({ path: join(output, 'project-review-skipped.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '取消' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.match(await surface.innerText(), /Changed text/);
  await preview.click();
  await omissions.waitFor();
  await dialog.getByRole('button', { name: '确认替换 2 处' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await projectSearch.getByText(/已在 2 个文件中替换 2 处.*未保存.*撤销/).waitFor();
  await surface.press('Control+z');
  await surface.filter({ hasText: 'Changed text' }).waitFor();
  await surface.press('Control+y');
  await surface.filter({ hasText: 'Edited' }).waitFor();
  await surface.press('Control+s');
  await editor.locator('footer').filter({ hasText: '已保存' }).waitFor();
  assert.deepEqual(
    await page.evaluate(() => {
      const { manifest, textFiles } = Reflect.get(globalThis, 'browserWorkspace').projects[1];
      return ['notes.txt', 'data/linked.txt', 'build/excluded.txt'].map((path) => textFiles.get(manifest.modRoot + '/' + path));
    }),
    ['Edited', 'a\r\nEdited\rb\n', 'Changed text'],
  );
  assert.equal(
    await page.evaluate(() => {
      const { manifest, textFiles } = Reflect.get(globalThis, 'browserWorkspace').projects[1];
      return textFiles.get(manifest.modRoot + '/data/over-limit.txt') === 'Changed text' + '🪐'.repeat(1024 * 1024);
    }),
    true,
  );
  await find.fill('GlassComet');
  const large = projectSearch.getByRole('button', { name: '预览替换 320 处' });
  await large.waitFor();
  await projectSearch.getByRole('button', { name: '重新搜索' }).waitFor();
  await find.press('ArrowUp');
  const tail = projectSearch.getByRole('checkbox', { name: '第 320 行，第 8 列' });
  await tail.click();
  const subset = projectSearch.getByRole('button', { name: '预览替换 319 处' });
  await subset.waitFor();
  await find.press('ArrowDown');
  const first = projectSearch.locator('.code-hit-current').filter({ hasText: '星🪐1 GlassComet' });
  await first.waitFor();
  assert.ok((await projectSearch.locator('.code-hit').count()) < 320);
  await find.press('ArrowUp');
  await tail.waitFor();
  assert.equal(await tail.getAttribute('aria-checked'), 'false');
  await subset.click();
  await dialog.getByText(/320 处匹配 · 已选 319 处/).waitFor();
  await dialog.getByRole('button', { name: '取消' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await find.press('Enter');
  await editor.locator('footer').filter({ hasText: '行 320，列 8' }).waitFor();
  await surface.press('Alt+ArrowLeft');
  await surface.filter({ hasText: 'Edited' }).waitFor();
  await projectSearch.getByRole('button', { name: '返回项目文件' }).click();
  await surface.press('Control+t');
  await quick.getByRole('combobox').fill('#Outside');
  await quick.getByRole('option').filter({ hasText: 'Outside.java' }).first().click();
  await editor.getByRole('status').filter({ hasText: '不在 Java 分析的源码目录中' }).waitFor();
  await surface.press('Alt+ArrowLeft');
  await surface.filter({ hasText: 'Edited' }).waitFor();
  await surface.press('Control+p');
  await quick.getByRole('combobox', { name: '快速打开文件' }).fill('Out:1:7');
  await quick.getByRole('option').filter({ hasText: 'Outside.java' }).waitFor();
  await quick.getByRole('combobox').press('Enter');
  await editor.getByRole('status').filter({ hasText: '不在 Java 分析的源码目录中' }).waitFor();
  assert.equal(await javaCalls(), 0);
  await surface.press('Control+Shift+o');
  await quick.getByRole('combobox', { name: '查找当前文件符号' }).fill('@Out');
  await quick.getByRole('option').filter({ hasText: 'Outside' }).waitFor();
  await quick.getByRole('combobox').press('Escape');
  assert.equal(await surface.evaluate((element) => element.ownerDocument.activeElement === element), true);
  const search = editor.getByRole('textbox', { name: '搜索项目文件' });
  await search.fill('Orbit');
  await search.press('Enter');
  await tree.getByText('Orbit.java', { exact: true }).dblclick();
  await editor.locator('footer').filter({ hasText: 'Java 分析就绪' }).waitFor();
  const before = await page.evaluate(() => Reflect.get(globalThis, 'browserWorkspace').calls.length);
  await editor.getByRole('tab').filter({ hasText: 'notes.txt' }).click();
  await editor.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  const switched = await page.evaluate(
    (from) =>
      Reflect.get(globalThis, 'browserWorkspace')
        .calls.slice(from)
        .filter(/** @param {{command:string}} entry */ (entry) => /^(load_text_file|java_editor)$/.test(entry.command)).length,
    before,
  );
  assert.equal(switched, 0);
  await search.fill('');
  await search.press('Enter');
  const libraryName = await page.evaluate(async () => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace'),
      library = workspace.projects[2];
    const file = library.manifest.modRoot + '/src/Library.java';
    library.textFiles.set(file, 'class Library {}');
    library.textFiles.set(library.manifest.modRoot + '/data/sample-ref.wpn', '星🪐\r\noriginal');
    const core = workspace.projects[0];
    core.textFiles.set(core.manifest.modRoot + '/data/sample-core.ship', '{"id":"sample-core"}');
    workspace.javaQueries.facts.set(file, { source: 'class Library {}', diagnostics: [], outline: [], locations: [] });
    await workspace.invoke('main', 'set_reference_sources', {
      sessionIds: [library.manifest.sessionId],
      order: workspace.projects.map(/** @param {{manifest:{sessionId:string}}} item */ (item) => item.manifest.sessionId),
    });
    return String(library.manifest.modInfo.name);
  });
  await tree.getByRole('button', { name: libraryName + ' (引用，只读)', exact: true }).click();
  const libraryFile = tree.getByText('Library.java', { exact: true });
  const assertVisible = /** @param {import('playwright').Locator} item */ async (item) => {
    assert.equal(
      await item.evaluate((element) => {
        const area = element.closest('.code-rows')?.getBoundingClientRect();
        const row = element.closest('[data-code-path]')?.getBoundingClientRect();
        return !!area && !!row && row.top >= area.top && row.bottom <= area.bottom;
      }),
      true,
    );
  };
  await assertVisible(libraryFile);
  await libraryFile.dblclick();
  await editor.getByRole('tab').filter({ hasText: '引用，只读' }).waitFor();
  assert.equal(await surface.getAttribute('contenteditable'), 'false');
  const branch = tree.locator('.file-browser-tree').first();
  const folder = branch.locator('[data-code-path="src"]');
  const firstChild = branch.locator('[data-code-path="src/Orbit.java"]');
  for (const action of ['click', 'ArrowRight', 'Enter']) {
    await folder.evaluate((element) => {
      const area = element.closest('.code-rows');
      if (area) area.scrollTop += element.getBoundingClientRect().bottom - area.getBoundingClientRect().bottom;
    });
    if (action === 'click') await folder.getByText('src', { exact: true }).click();
    else await branch.press(action);
    await assertVisible(firstChild);
    await branch.press('ArrowLeft');
    await firstChild.waitFor({ state: 'detached' });
  }
  for (const [name, position] of /** @type {const} */ ([
    ['sample-ref.wpn', '2:3'],
    ['sample-core.ship', '1:7'],
  ])) {
    await surface.press('Control+p');
    await quick.getByRole('combobox').fill(name + ':' + position);
    await quick.getByRole('option').filter({ hasText: name }).first().click();
    await editor.getByRole('tab', { selected: true }).filter({ hasText: name }).waitFor();
    assert.equal(await surface.getAttribute('contenteditable'), 'false');
  }
  await surface.press('Alt+ArrowLeft');
  await editor.locator('footer').filter({ hasText: '行 2，列 3' }).waitFor();
  assert.match(await surface.innerText(), /original/);
  await surface.press('Alt+ArrowRight');
  await editor.locator('footer').filter({ hasText: '行 1，列 7' }).waitFor();
  assert.match(await surface.innerText(), /sample-core/);
  await surface.press('Control+p');
  const origins = quick.getByRole('group', { name: '文件来源' });
  const query = quick.getByRole('combobox');
  await query.fill('sample-');
  const refHit = quick.getByRole('option').filter({ hasText: 'sample-ref.wpn' });
  const coreHit = quick.getByRole('option').filter({ hasText: 'sample-core.ship' });
  await refHit.waitFor();
  await coreHit.waitFor();
  await origins.getByRole('button', { name: '当前项目' }).click();
  await refHit.waitFor({ state: 'detached' });
  assert.equal(await coreHit.count(), 0);
  await origins.getByRole('button', { name: '引用', exact: true }).click();
  await refHit.waitFor();
  assert.equal(await coreHit.count(), 0);
  await origins.getByRole('button', { name: 'Core', exact: true }).click();
  await coreHit.waitFor();
  assert.equal(await refHit.count(), 0);
  await query.fill('#Outside');
  const symbolOrigins = quick.getByRole('group', { name: '符号来源' });
  assert.equal(await symbolOrigins.getByRole('button', { name: '当前项目' }).getAttribute('aria-pressed'), 'true');
  await query.fill('sample-');
  assert.equal(await origins.getByRole('button', { name: 'Core' }).getAttribute('aria-pressed'), 'true');
  await origins.getByRole('button', { name: '全部来源' }).click();
  await refHit.waitFor();
  await coreHit.waitFor();
  await query.press('Escape');
  await page.evaluate(() =>
    Reflect.get(globalThis, 'browserWorkspace').invoke('main', 'set_reference_sources', { sessionIds: [], order: [] }),
  );
  await tree.getByRole('button', { name: libraryName + ' (引用，只读)', exact: true }).waitFor({ state: 'detached' });
  await editor.getByRole('tab').filter({ hasText: 'sample-ref.wpn' }).waitFor({ state: 'detached' });
  assert.equal(await editor.getByRole('tab').filter({ hasText: 'sample-core.ship' }).count(), 1);
  await editor.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  const entry = /** @param {string} path */ (path) => tree.locator('[data-code-path="' + path + '"]');
  const fileMenu = editor.locator('.window-context-menu');
  const fileDialog = editor.locator('.app-dialog');
  const pathInput = fileDialog.getByRole('textbox', { name: '目标相对路径' });
  const button = /** @param {string} label */ (label) => fileDialog.getByRole('button', { name: label, exact: true });
  await entry('src').click({ button: 'right' });
  await fileMenu.getByText('新建 Java 类型', { exact: true }).click();
  await pathInput.waitFor();
  assert.equal(await pathInput.evaluate((element) => element.ownerDocument.activeElement === element), true);
  await page.keyboard.type('local/Beacon');
  await fileDialog.locator('pre').filter({ hasText: 'package local;' }).waitFor();
  await button('新建 Java 类型').click();
  await surface.filter({ hasText: 'public class Beacon' }).waitFor();
  const created = entry('src/local/Beacon.java');
  await created.locator('[draggable=true]').dragTo(entry('src'));
  await pathInput.waitFor();
  assert.equal(await pathInput.inputValue(), 'src/Beacon.java');
  await button('取消').click();
  await created.locator('[draggable=true]').dragTo(entry('src'));
  await button('确认移动').click();
  await entry('src/Beacon.java').click({ button: 'right' });
  await fileMenu.getByText('删除', { exact: true }).click();
  await button('取消').click();
  await entry('src/Beacon.java').click({ button: 'right' });
  await fileMenu.getByText('删除', { exact: true }).click();
  await button('确认删除').click();
  await editor.getByRole('tab').filter({ hasText: 'Beacon.java' }).waitFor({ state: 'detached' });
  await entry('src/Beacon.java').waitFor({ state: 'detached' });
  await editor.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  await verifyFormHandoff(page, main, editor);
  await editor.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  await main.getByRole('button', { name: '打开原版', exact: true }).click();
  await reveal();
  await navigation.click();
  const coreLabel = await page.evaluate(
    () =>
      [...Reflect.get(globalThis, 'browserWorkspace').windows].find(
        ([, entry]) => entry.context?.kind === 'code-editor' && entry.context.identity.modRoot.endsWith('starsector-core'),
      )[0],
  );
  await page
    .frameLocator('iframe[data-window="' + coreLabel + '"]')
    .getByRole('heading', { name: '代码总览', exact: true })
    .waitFor();
  await page.evaluate(() => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme: 'light' }));
  await main.getByRole('tab').first().click();
  for (const theme of appThemes)
    for (const width of [800, 1280]) {
      await page.setViewportSize({ width: 2 * width + 1, height: 1800 });
      assert.equal(await editor.locator('.code-editor').evaluate((element) => element.clientWidth), width);
      await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
      await tree.getByRole('button', { name: projectName, exact: true }).waitFor();
      await editor
        .locator('.code-editor')
        .screenshot({ path: join(output, `code-workspace-${theme}-${width}.png`), animations: 'disabled' });
    }
  return [
    {
      name: 'search and replacement preview identify skipped files and preserve their original contents through a linked save',
      pass: true,
    },
    { name: 'source and folder expansion reveal the first child by mouse and keyboard', pass: true },
    { name: 'project search cycles all results and retains omitted changes outside the viewport', pass: true },
    { name: 'configuration and form saves preserve file identity, source coordinates and final focus', pass: true },
    {
      name: 'project search and linked replacement, keyboard navigation, source scopes, symbol loaded switching, Java creation, move and delete confirmations',
      pass: true,
      openMilliseconds,
      switchReadsAndIpc: switched,
    },
  ];
}

/**
 * @param {import('playwright').Page} page
 * @param {import('playwright').FrameLocator} main
 * @param {import('playwright').FrameLocator} editor
 */
async function verifyFormHandoff(page, main, editor) {
  const original = await page.evaluate(async () => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace'),
      project = workspace.projects[1];
    const { sessionId, modRoot } = project.manifest;
    const path = modRoot + '/mod_info.json',
      source = String(project.textFiles.get(path));
    const lines = source.slice(0, source.indexOf('"name"')).split(/\r?\n/);
    await workspace.invoke('main', 'open_code_editor', {
      key: crypto.randomUUID(),
      input: { sessionId, modRoot, files: [{ path, line: lines.length, column: /** @type {string} */ (lines.at(-1)).length + 2 }] },
    });
    return source;
  });
  const field = main.locator('[data-field-path="file.name"] input');
  const raw = main.getByRole('button', { name: '在代码编辑器中打开', exact: true });
  const form = editor.getByRole('button', { name: '在配置编辑器中打开', exact: true });
  const surface = editor.getByRole('textbox', { name: '文件内容' });
  const read = () =>
    page.evaluate(() => {
      const project = Reflect.get(globalThis, 'browserWorkspace').projects[1];
      return String(project.textFiles.get(project.manifest.modRoot + '/mod_info.json'));
    });
  await form.click();
  await main.locator('[data-field-path="file.name"] input:focus').waitFor();
  const updated = '测试 · 本地配置';
  await field.fill(updated);
  for (const name of ['继续编辑', '保存并打开']) {
    await raw.click();
    const confirm = main.getByRole('dialog').filter({ hasText: '保存修改并打开编辑器？' });
    await confirm.getByRole('button', { name, exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
    if (name === '继续编辑') {
      assert.equal(await read(), original);
      assert.equal(await field.inputValue(), updated);
    }
  }
  await surface.filter({ hasText: updated }).waitFor();
  const saved = await read();
  const parts = saved.slice(0, saved.indexOf(JSON.stringify(updated))).split(/\r?\n/);
  const line = parts.at(-1);
  assert.ok(line !== undefined);
  await editor
    .locator('footer')
    .filter({ hasText: '行 ' + parts.length + '，列 ' + (line.length + 1) })
    .waitFor();
  assert.equal(JSON.parse(saved).name, updated);
  await surface.press('Control+a');
  await page.keyboard.insertText(original);
  const prefix = original.slice(0, original.indexOf('"name"')).split(/\r?\n/);
  await surface.press('Control+Home');
  for (let i = 1; i < prefix.length; i++) await surface.press('ArrowDown');
  for (let i = 0; i <= /** @type {string} */ (prefix.at(-1)).length; i++) await surface.press('ArrowRight');
  await form.click();
  const confirm = editor.getByRole('dialog').filter({ hasText: '保存修改并打开编辑器？' });
  await confirm.getByRole('button', { name: '保存并打开', exact: true }).click();
  await confirm.waitFor({ state: 'detached' });
  await main.locator('[data-field-path="file.name"] input:focus').waitFor();
  assert.equal(await field.inputValue(), JSON.parse(original).name);
  assert.equal(await field.evaluate((input) => input.ownerDocument.hasFocus()), true);
  assert.equal(await read(), original);
}
