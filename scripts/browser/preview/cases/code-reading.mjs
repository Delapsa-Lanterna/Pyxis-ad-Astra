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
        p.textFiles.set(path, Array.from({ length: 2000 }, (_, i) => 'Row ' + (i + 1) + ' ' + 'abcdefgh'.repeat(60)).join('\r\n'));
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
  assert.equal(await saves(), count);
  return [
    { name: 'isolated search, undo, save and close with a live comparison' },
    { name: 'read-only tab choice and two-way view exchange preserve the original history' },
    { name: 'restored independent selections, scroll coordinates and split ratio', positions, exchanged },
    { name: 'requested line overrides restoration and tab close releases the comparison' },
    { name: 'constrained split restores its requested direction when space permits' },
  ];
}
