import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';

/** @typedef {import('playwright').FrameLocator} Frame */
/** @param {Frame} frame */
function panes(frame) {
  const body = frame.getByRole('textbox', { name: '文件内容', exact: true });
  const other = frame.getByRole('region', { name: '只读对照', exact: true });
  const read = other.getByRole('textbox', { name: '对照内容', exact: true });
  const divider = frame.getByRole('separator', { name: '调整对照栏大小' });
  const scroll = frame.locator('.code-text-area .cm-scroller, .code-comparison .cm-scroller');
  const status = frame.locator('.code-editor-status');
  const settle = () =>
    body.evaluate(
      () => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve(true)))),
    );
  const positions = async () => {
    await settle();
    return scroll.evaluateAll((items) => items.map((el) => [el.scrollTop, el.scrollLeft]));
  };
  const swap = async () => {
    await other.getByRole('button', { name: '与主栏交换' }).click();
    await settle();
  };
  const close = async () => {
    const button = frame.locator('.titlebar').getByRole('button', { name: '关闭', exact: true });
    await button.hover();
    assert.equal(await button.getAttribute('title'), '');
    await button.click();
    await body.waitFor({ state: 'detached' });
  };
  return { body, other, read, divider, scroll, status, positions, swap, settle, close };
}

/** @param {Frame} editor */
async function verifyShortSearch(editor) {
  const { body, read, settle } = panes(editor);
  const panel = editor.getByRole('button', { name: '诊断与引用', exact: true });
  await panel.click();
  await editor.locator('.code-problem-list').waitFor();
  const areas = [];
  for (const [index, input] of [body, read].entries()) {
    await input.press('Control+f');
    const field = editor.getByRole('textbox', { name: '查找', exact: true });
    await field.fill(index ? 'Sample0' : 'draft');
    await field.press('Enter');
    await settle();
    areas.push(
      await input.evaluate((el) => {
        const client = el.closest('.cm-editor');
        const region = client?.querySelector('.cm-panels');
        const close = client?.querySelector('[name="close"]');
        const source = client?.querySelector('.cm-scroller');
        const match = el.querySelector('.cm-searchMatch-selected');
        if (!region || !close || !source || !match) throw Error('Missing search controls or selected match');
        const { left, right, top, bottom } = region.getBoundingClientRect();
        const button = close.getBoundingClientRect();
        const selected = match.getBoundingClientRect();
        const content = source.getBoundingClientRect();
        return {
          panel: [region.clientWidth, region.clientHeight],
          visibleClose: button.top >= top && button.left >= left && button.right <= right && button.bottom <= bottom,
          source: source.clientHeight,
          visibleMatch: selected.top >= content.top && selected.bottom <= content.bottom,
        };
      }),
    );
    await field.press('Escape');
  }
  await panel.click();
  assert.ok(
    areas.every((area) => area.visibleClose && area.visibleMatch && area.source >= 20),
    JSON.stringify(areas),
  );
  return areas;
}

/** @param {import('playwright').Page} page @param {string} output */
export async function verifyCodeReading(page, output) {
  await page.setViewportSize({ width: 1921, height: 794 });
  const editor = await openEditorSample(page);
  const initial = panes(editor);
  const saves = () =>
    page.evaluate(
      () =>
        Reflect.get(globalThis, 'browserWorkspace').calls.filter(
          /** @param {{command:string}} item */ (item) => item.command === 'save_project',
        ).length,
    );
  const count = await saves();
  await initial.body.press('Control+Backslash');
  await initial.read.waitFor();
  assert.equal(await initial.read.getAttribute('contenteditable'), 'false');
  await initial.body.press('Control+Home');
  await page.keyboard.insertText('// draft ');
  await initial.read.filter({ hasText: '// draft class Sample2' }).waitFor();
  await initial.read.click();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+s');
  await page.keyboard.press('Control+f');
  const query = initial.other.getByRole('textbox', { name: '查找', exact: true });
  await query.waitFor();
  assert.equal(await editor.locator('.code-text-area .cm-search').count(), 0);
  await query.press('Escape');
  await query.waitFor({ state: 'hidden' });
  await initial.read.press('Control+w');
  await initial.other.waitFor({ state: 'hidden' });
  assert.equal(await saves(), count);
  assert.match(await initial.body.innerText(), /draft class Sample2/);
  await editor.getByRole('tab', { name: 'src/alpha/Entry.java', exact: true }).click({ button: 'right' });
  await editor.locator('.window-context-menu').getByText('在下方对照', { exact: true }).click();
  await initial.read.filter({ hasText: 'class Sample0' }).waitFor();
  assert.equal(await initial.divider.getAttribute('aria-orientation'), 'horizontal');
  await page.setViewportSize({ width: 1602, height: 614 });
  const areas = await verifyShortSearch(editor);
  await page.setViewportSize({ width: 1921, height: 794 });
  await initial.swap();
  assert.match(await initial.body.innerText(), /class Sample0/);
  assert.match(await initial.read.innerText(), /draft class Sample2/);
  await initial.swap();
  await initial.body.press('Control+z');
  await initial.status.filter({ hasText: '已保存' }).waitFor();
  await initial.other.getByRole('button', { name: '关闭对照栏', exact: true }).click();
  assert.equal(await editor.locator('.mod-tab-activate').count(), 3);
  /** @param {number} line */
  const open = async (line) => {
    const label = await page.evaluate(async (line) => {
      const w = Reflect.get(globalThis, 'browserWorkspace');
      const p = w.projects.find(/** @param {{manifest:{modRoot:string}}} item */ (item) => item.manifest.modRoot.endsWith('/code_sample'));
      const { sessionId, modRoot } = p.manifest,
        path = modRoot + '/Reading.txt';
      if (!p.textFiles.has(path))
        p.textFiles.set(path, Array.from({ length: 2000 }, (_, i) => '# Row ' + (i + 1) + ' ' + 'abcdefgh'.repeat(60)).join('\r\n'));
      const files = line ? [{ path, line, column: 27 }] : [];
      const result = await w.invoke('main', 'open_code_editor', { key: crypto.randomUUID(), input: { sessionId, modRoot, files } });
      if (result.some(/** @param {{diagnostic:unknown}} result */ (result) => result.diagnostic)) throw new Error(JSON.stringify(result));
      return [...w.windows].find(([, entry]) => entry.context?.kind === 'code-editor')[0];
    }, line);
    return page.frameLocator('iframe[data-window="' + label + '"]');
  };
  await open(853);
  await initial.body.press('Shift+ArrowLeft');
  await initial.body.press('Control+Backslash');
  await initial.read.waitFor();
  await initial.divider.press('ArrowRight');
  await initial.settle();
  await initial.read.press('Control+Home');
  await initial.read.press('ArrowRight');
  await initial.read.press('Shift+ArrowRight');
  await initial.read.press('Shift+ArrowRight');
  await initial.settle();
  await initial.scroll.evaluateAll((items) => {
    if (items.length !== 2 || !items[0] || !items[1]) throw new Error('Expected two editors');
    items[0].scrollTo(93, 10770);
    items[1].scrollTo(176, 21540);
  });
  const positions = await initial.positions();
  assert.deepEqual(positions, [
    [10770, 93],
    [21540, 176],
  ]);
  await initial.swap();
  const exchanged = [...positions].reverse();
  assert.deepEqual(await initial.positions(), exchanged);
  assert.match(await initial.status.innerText(), /行 1，列 4 · 选中 2/);
  await initial.close();
  const reopened = await open(0);
  const restored = panes(reopened);
  await restored.read.waitFor();
  await restored.status.filter({ hasText: '行 1，列 4 · 选中 2' }).waitFor();
  assert.deepEqual(await restored.positions(), exchanged);
  assert.equal(await restored.body.evaluate((el) => el === el.ownerDocument.activeElement), true);
  assert.equal(await restored.divider.getAttribute('aria-valuenow'), '55');
  await restored.swap();
  assert.deepEqual(await restored.positions(), positions);
  assert.match(await restored.status.innerText(), /行 853，列 26 · 选中 1/);
  await restored.close();
  const target = await open(1889);
  const last = panes(target);
  await last.status.filter({ hasText: '行 1889，列 27' }).waitFor();
  await last.read.waitFor();
  const main = (await last.positions())[0];
  assert.ok(main && main[0] && main[0] > 35000);
  assert.equal(await last.body.evaluate((el) => el === el.ownerDocument.activeElement), true);
  await target.getByRole('tab', { name: 'Reading.txt', exact: true }).click({ button: 'middle' });
  await last.other.waitFor({ state: 'hidden' });
  assert.equal(await target.locator('.mod-tab-activate').count(), 3);
  await page.setViewportSize({ width: 1065, height: 614 });
  await page.evaluate(() => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme: 'light' }));
  await target.getByRole('button', { name: '展开项目树', exact: true }).waitFor();
  await last.body.press('Control+Backslash');
  await last.read.waitFor();
  await last.other.getByRole('button', { name: '改为左右分栏' }).click();
  await target.getByRole('button', { name: '展开项目树', exact: true }).click();
  await target.locator('.code-comparison button[aria-label="改为左右分栏"]:disabled').waitFor();
  await last.settle();
  assert.equal(await last.divider.getAttribute('aria-orientation'), 'horizontal');
  assert.ok(await last.other.evaluate((node) => node.clientWidth >= 200 && node.scrollWidth === node.clientWidth));
  await target.locator('.code-editor').screenshot({ path: join(output, 'code-comparison-light-532.png'), animations: 'disabled' });
  await target.getByRole('button', { name: '收起项目树', exact: true }).click();
  await last.settle();
  assert.equal(await last.divider.getAttribute('aria-orientation'), 'vertical');
  for (let n = 0; n < 5; n++) await last.divider.press('ArrowRight');
  await last.settle();
  assert.ok(await last.other.evaluate((node) => node.clientWidth >= 200 && node.scrollWidth === node.clientWidth));
  await page.setViewportSize({ width: 1921, height: 794 });
  await page.evaluate(() => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme: 'dark' }));
  await last.settle();
  await target.locator('.code-editor').screenshot({ path: join(output, 'code-comparison-dark-960.png'), animations: 'disabled' });
  await last.other.getByRole('button', { name: '关闭对照栏', exact: true }).click();
  await open(1889);
  await last.status.filter({ hasText: '行 1889，列 27' }).waitFor();
  await target.getByRole('button', { name: '展开大纲', exact: true }).click();
  const outline = target.locator('.code-outline');
  await outline.locator('[aria-current="location"]').filter({ hasText: 'Row 1889 ' }).waitFor();
  assert.ok((await outline.locator('.code-outline-row').count()) < 120);
  await outline.locator('.code-rows').evaluate((el) => (el.scrollTop = 14129));
  await last.settle();
  await last.close();
  const again = await open(0);
  const visible = panes(again);
  await visible.status.filter({ hasText: '行 1889，列 27' }).waitFor();
  const list = again.locator('.code-outline .code-rows');
  await list.getByRole('button', { name: /^Row 545 / }).waitFor();
  assert.equal(await list.evaluate((el) => el.scrollTop), 14129);
  const filter = again.getByRole('textbox', { name: '筛选大纲' });
  await filter.fill('Row 1234');
  await list.getByRole('button', { name: /^Row 1234 / }).waitFor();
  await filter.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(await filter.evaluate((el) => el === el.ownerDocument.activeElement), true);
  await filter.press('Enter');
  await visible.status.filter({ hasText: '行 1234，列 1' }).waitFor();
  await visible.settle();
  assert.match(await visible.status.innerText(), /已保存.*行 1234，列 1/);
  await visible.body.press('Control+Shift+o');
  const prompt = again.getByRole('dialog', { name: '快速导航' });
  const choices = prompt.getByRole('listbox');
  await prompt.getByText('1 / 2000', { exact: true }).waitFor();
  await choices.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const end = choices.getByRole('option', { name: /^Row 2000 / });
  await end.waitFor();
  assert.equal(await end.getAttribute('aria-posinset'), '2000');
  assert.equal(await end.getAttribute('aria-setsize'), '2000');
  assert.ok((await choices.getByRole('option').count()) < 80);
  await end.click();
  await visible.status.filter({ hasText: '行 2000，列 1' }).waitFor();
  const restoredFrame = await verifyMethodRows(page, again, () => open(0));
  await verifyProjectRows(page, restoredFrame);
  assert.equal(await saves(), count);
  return [
    { name: 'isolated search, undo, save and close with a live comparison' },
    { name: 'stacked searches keep matches and close buttons visible above diagnostics', areas },
    { name: 'read-only tab choice and two-way view exchange preserve the original history' },
    { name: 'restored independent selections, scroll coordinates and split ratio', positions, exchanged },
    { name: 'requested line overrides restoration and tab close releases the comparison' },
    { name: 'constrained split restores its requested direction when space permits' },
    { name: '5,000 method hints retain the requested line, split offsets, bottom clipping and saved viewport' },
    { name: '5,000 files retain keyboard selection, delete target, scroll and reveal across search and collapse' },
    { name: 'bounded outline and symbol choices preserve manual scroll, input composition and clean navigation' },
  ];
}

/** @param {import('playwright').Page} page @param {Frame} frame @param {()=>Promise<Frame>} reopen */
async function verifyMethodRows(page, frame, reopen) {
  const main = panes(frame);
  await page.evaluate(async () => {
    const w = Reflect.get(globalThis, 'browserWorkspace');
    const project = w.projects.find(
      /** @param {{manifest:{modRoot:string}}} item */ (item) => item.manifest.modRoot.endsWith('/code_sample'),
    );
    const { sessionId, modRoot } = project.manifest,
      path = modRoot + '/src/Heavy.java';
    const outline = [];
    let source = 'class Heavy {\r\n';
    for (let i = 0; i < 5000; i++) {
      source += '    void ';
      const name = 'fire' + i,
        start = source.length;
      outline.push({
        name,
        depth: 1,
        kind: 'MethodDeclaration',
        detail: 'Heavy.' + name + '()',
        references: i,
        range: { start, end: start + name.length },
      });
      source += name + '() {}\r\n';
    }
    project.textFiles.set(path, source + '}');
    w.javaQueries.facts.set(path, { origin: path, outline, locations: [], diagnostics: [] });
    await w.invoke('main', 'open_code_editor', {
      key: crypto.randomUUID(),
      input: { sessionId, modRoot, files: [{ path, line: 4400, column: 10 }] },
    });
  });
  const active = main.body.locator('.cm-activeLine').filter({ hasText: 'fire4398()' });
  await main.body.getByRole('button', { name: 'Heavy.fire4398() · 4398 处引用', exact: true }).waitFor();
  await main.settle();
  const coordinates = () =>
    active.evaluate((el) => {
      const area = el.closest('.cm-scroller')?.getBoundingClientRect();
      if (!area) throw new Error('Missing editor scroll area');
      const rect = el.getBoundingClientRect();
      return [rect.top - area.top, area.bottom - rect.bottom];
    });
  const before = await coordinates();
  assert.ok(before.every((value) => value >= 0));
  assert.ok((await main.body.locator('.code-method-links').count()) < 100);
  await main.body.press('End');
  await main.body.press('Space');
  await main.status.filter({ hasText: 'Java 分析就绪' }).waitFor();
  await main.settle();
  assert.deepEqual(await coordinates(), before);
  await main.body.press('Control+z');
  await main.status.filter({ hasText: /Java 分析就绪.*已保存/ }).waitFor();
  await main.body.press('Control+Backslash');
  await main.read.waitFor();
  await main.settle();
  const visible = (/** @type {import('playwright').Locator} */ editor) =>
    editor.evaluate((el) => {
      const top = el.closest('.cm-scroller')?.getBoundingClientRect().top;
      if (top === undefined) throw new Error('Missing editor scroll area');
      return [...el.querySelectorAll('.cm-line')].find((row) => row.getBoundingClientRect().top >= top)?.textContent?.trim();
    });
  assert.equal(await visible(main.read), 'void fire4398() {}');
  await main.scroll.nth(1).evaluate((el) => (el.scrollTop = 21040));
  const positions = await main.positions();
  await main.swap();
  assert.equal(await visible(main.body), 'void fire1051() {}');
  await main.swap();
  assert.deepEqual(await main.positions(), positions);
  // Omitting hint rows halves the height of the read-only pane. Swapping back must restore the source line even at the bottom.
  await main.scroll.first().evaluate((el) => (el.scrollTop = el.scrollHeight - el.clientHeight - 7));
  const nearEnd = await main.positions();
  await main.swap();
  await main.swap();
  assert.deepEqual(await main.positions(), nearEnd);
  await main.close();
  const restoredFrame = await reopen();
  const restored = panes(restoredFrame);
  await restored.body.locator('.code-method-links').first().waitFor();
  await restored.read.waitFor();
  assert.deepEqual(await restored.positions(), nearEnd);
  return restoredFrame;
}

/** @param {import('playwright').Page} page @param {Frame} frame */
async function verifyProjectRows(page, frame) {
  const tree = frame.getByRole('complementary', { name: '项目文件', exact: true });
  const show = frame.getByRole('button', { name: '展开项目树', exact: true });
  if (await show.isVisible()) await show.click();
  const { body, settle } = panes(frame);
  const scope = tree.locator('.code-rows');
  const entry = /** @param {string} path */ (path) => tree.locator('[data-code-path="' + path + '"]');
  const name = /** @param {number} index */ (index) => 'raw/File' + String(index).padStart(5, '0') + '.txt';
  const { sessionId, modRoot } = await page.evaluate(() => {
    const w = Reflect.get(globalThis, 'browserWorkspace');
    const project = w.projects.find(
      /** @param {{manifest:{modRoot:string}}} item */ (item) => item.manifest.modRoot.endsWith('/code_sample'),
    );
    const { sessionId, modRoot } = project.manifest;
    for (let i = 0; i < 5000; i++) project.textFiles.set(modRoot + '/raw/File' + String(i).padStart(5, '0') + '.txt', 'Row ' + i);
    return { sessionId, modRoot };
  });
  await tree.getByRole('button', { name: '刷新项目' }).click();
  await entry('raw').waitFor();
  await page.evaluate(
    ({ sessionId, modRoot, path }) =>
      Reflect.get(globalThis, 'browserWorkspace').invoke('main', 'open_code_editor', {
        key: crypto.randomUUID(),
        input: { sessionId, modRoot, files: [{ path }] },
      }),
    { sessionId, modRoot, path: modRoot + '/' + name(4999) },
  );
  await body.filter({ hasText: 'Row 4999' }).waitFor();
  const selected = tree.locator('.n-tree-node--selected');
  await selected.filter({ hasText: 'File04999.txt' }).waitFor();
  await settle();
  const visible = () =>
    selected.evaluate((el) => {
      const area = el.closest('.code-rows')?.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      return !!area && bounds.top >= area.top - 1 && bounds.bottom <= area.bottom + 1;
    });
  assert.equal(await visible(), true);
  assert.ok((await tree.locator('[data-code-file]').count()) < 100);
  const group = tree.locator('.file-browser-tree').filter({ has: frame.locator('.n-tree-node--selected') });
  await group.press('ArrowUp');
  await selected.filter({ hasText: 'File04998.txt' }).waitFor();
  await group.press('Enter');
  await body.filter({ hasText: 'Row 4998' }).waitFor();
  await settle();
  await scope.evaluate((el) => (el.scrollTop = 74613));
  const middle = entry(name(2488));
  await middle.waitFor();
  await settle();
  assert.equal(await visible(), false);
  await middle.click({ button: 'right' });
  await frame.locator('.window-context-menu').getByText('删除', { exact: true }).click();
  const dialog = frame.locator('.app-dialog');
  await dialog.getByText(name(2488), { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  const top = await scope.evaluate((el) => el.scrollTop);
  const search = tree.getByRole('textbox', { name: '搜索项目文件' });
  await search.fill('File01234');
  await search.press('Enter');
  await entry(name(1234)).waitFor();
  await search.press('Escape');
  await middle.waitFor();
  await settle();
  assert.equal(await scope.evaluate((el) => el.scrollTop), top);
  assert.equal(await visible(), false);
  await tree.getByRole('button', { name: '定位当前文件', exact: true }).click();
  await settle();
  assert.equal(await visible(), true);
  assert.equal(await selected.getAttribute('data-code-path'), name(4998));
  await scope.evaluate((el) => (el.scrollTop = 0));
  await entry(name(0)).waitFor();
  await entry('raw').click();
  await entry(name(0)).waitFor({ state: 'detached' });
  await entry('raw').click();
  await entry(name(0)).waitFor();
  await entry(name(0)).dblclick();
  await body.filter({ hasText: 'Row 0' }).waitFor();
}
