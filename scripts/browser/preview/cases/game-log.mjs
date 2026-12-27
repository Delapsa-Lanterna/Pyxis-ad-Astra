import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';

/** @param {import('playwright').Page} page @param {string} output */
export async function verifyGameLog(page, output) {
  const editor = await openEditorSample(page);
  const tab = editor.locator('.mod-tab-activate');
  const body = editor.getByRole('textbox', { name: '文件内容' });
  const source = 'package alpha;\r\npublic class Entry {\r\n    void run() {\r\n        step();\r\n    }\r\n}\r\n';
  await page.evaluate((source) => {
    const w = Reflect.get(globalThis, 'browserWorkspace');
    const project = w.projects.find(
      /** @param {{manifest:{modRoot:string}}} project */ (project) => project.manifest.modRoot.endsWith('/code_sample'),
    );
    const file = project.manifest.modRoot + '/src/alpha/Entry.java';
    w.javaQueries.catalog.set('type:alpha.Entry::0', {
      declaration: { file, range: { start: source.indexOf('Entry'), end: source.indexOf('Entry') + 5 }, version: 1 },
    });
  }, source);
  await tab.nth(0).click();
  await body.fill(source);
  await tab.nth(2).click();
  await body.press('End');
  await body.press('Space');
  /** @param {string} command */
  const count = (command) =>
    page.evaluate(
      (command) =>
        Reflect.get(globalThis, 'browserWorkspace').calls.filter(/** @param {{command:string}} item */ (item) => item.command === command)
          .length,
      command,
    );
  const log = editor.getByRole('region', { name: '游戏日志', exact: true });
  const options = editor.getByRole('region', { name: '日志选项' });
  const selector = editor.getByRole('button', { name: '日志范围与编码' });
  const link = log.locator('.code-log-link');
  await editor.getByRole('button', { name: '任务、输出与部署', exact: true }).click();
  await editor.getByRole('button', { name: '查看游戏日志', exact: true }).click();
  await link.first().waitFor();
  assert.match(await log.innerText(), /beta\.Entry/);
  /** @param {string} name */
  async function filter(name) {
    await selector.click();
    await options.locator('.n-base-selection').first().click();
    await editor.locator('.n-base-select-option:visible').filter({ hasText: name }).click();
    await selector.click();
    await link.first().waitFor();
  }
  await filter('本 Mod 类');
  const local = await log.innerText();
  assert.doesNotMatch(local, /beta\.Entry|alpha\.Helper/);
  assert.match(local, /演示故障[\s\S]*验证发射器[\s\S]*Entry\.java:4/);
  await filter('本 Mod 包');
  await log.locator('.cm-line').filter({ hasText: 'alpha.Helper' }).waitFor();
  assert.doesNotMatch(await log.innerText(), /beta\.Entry/);
  const query = log.getByRole('textbox', { name: '筛选日志' });
  await query.fill('验证');
  await log.locator('.cm-line').filter({ hasText: 'alpha.Helper' }).waitFor({ state: 'hidden' });
  assert.match(await log.innerText(), /演示故障[\s\S]*Entry\.java:4/);
  await query.press('Escape');
  assert.equal(await query.inputValue(), '');
  await log.getByRole('button', { name: '暂停' }).click();
  const polls = await count('read_game_log'),
    writes = await count('save_project');
  const text = log.locator('.cm-content');
  await text.press('Control+z');
  await text.press('Control+s');
  await text.press('Control+f');
  const search = log.getByRole('textbox', { name: '查找', exact: true });
  await search.waitFor();
  assert.equal(await editor.locator('.code-text-area .cm-search').count(), 0);
  await search.press('Escape');
  await search.waitFor({ state: 'hidden' });
  await link.first().click();
  const status = editor.locator('.code-editor-status');
  const target = status.filter({ hasText: '行 4，列 1' });
  await target.waitFor();
  assert.equal((await body.locator('.cm-line').allTextContents()).join('\r\n'), source);
  await body.press('Alt+ArrowLeft');
  await status.filter({ hasText: '行 1，列 18' }).waitFor();
  assert.equal((await body.locator('.cm-line').allTextContents()).join('\n'), 'class Sample2 {} \n');
  for (const [theme, width] of /** @type {const} */ ([
    ['dark', 1921],
    ['light', 1065],
  ])) {
    await page.setViewportSize({ width, height: width === 1065 ? 614 : 794 });
    await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
    await editor
      .locator('.code-editor')
      .screenshot({ path: join(output, 'game-log-' + theme + '-' + width + '.png'), animations: 'disabled' });
    assert.ok(await log.evaluate((node) => node.scrollWidth === node.clientWidth && node.scrollHeight === node.clientHeight));
  }
  const tabs = editor.getByRole('tablist', { name: '分析结果分类' });
  const selected = tabs.getByRole('tab', { name: '游戏日志' });
  await editor.getByRole('button', { name: '展开项目树', exact: true }).click();
  await editor.getByRole('complementary', { name: '项目文件', exact: true }).waitFor();
  const inView = () =>
    selected.evaluate(async (el) => {
      await new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
      const pane = el.parentElement?.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return !!pane && rect.left >= pane.left - 1 && rect.right <= pane.right + 1;
    });
  assert.equal(await inView(), true);
  await tabs.dispatchEvent('wheel', { deltaY: -600 });
  assert.equal(await inView(), false);
  await tabs.dispatchEvent('wheel', { deltaY: 600 });
  assert.equal(await inView(), true);
  assert.equal(await selected.getAttribute('aria-selected'), 'true');
  await editor.getByRole('button', { name: '收起项目树', exact: true }).click();
  assert.equal(await count('save_project'), writes);
  assert.equal(await count('read_game_log'), polls);
  await log.getByRole('button', { name: '继续' }).click();
  await page.waitForFunction(
    (polls) =>
      Reflect.get(globalThis, 'browserWorkspace').calls.filter(
        /** @param {{command:string}} item */ (item) => item.command === 'read_game_log',
      ).length > polls,
    polls,
  );
  await editor.getByRole('button', { name: '关闭结果面板' }).click();
  const stopped = await count('read_game_log');
  // Switch during the Java completion delay. A callback from the retired view must never read the log's editor state.
  await body.press('Space');
  await page.evaluate(async () => {
    const w = Reflect.get(globalThis, 'browserWorkspace');
    const project = w.projects.find(
      /** @param {{manifest:{modRoot:string}}} project */ (project) => project.manifest.modRoot.endsWith('/code_sample'),
    );
    const path = project.manifest.modRoot + '/debug.log';
    project.textFiles.set(path, 'ERROR test\r\n\tat alpha.Entry.run(Entry.java:4)\r\n');
    await w.invoke('main', 'open_code_editor', { input: { ...project.manifest, files: [{ path }] }, key: crypto.randomUUID() });
  });
  const archived = body.locator('.code-log-link').first();
  await archived.click();
  assert.match(await status.innerText(), /日志/);
  await body.press('F12');
  await target.waitFor();
  await body.press('Alt+ArrowLeft');
  await archived.click({ modifiers: ['Control'] });
  await target.waitFor();
  await page.waitForTimeout(1100);
  assert.equal(await count('read_game_log'), stopped);
  assert.equal(await count('save_project'), writes);
  return [
    { name: 'live log filters use the draft package and top-level classes and keep stack records intact', pass: true },
    { name: 'log search, pause, resume, close and shortcut ownership preserve unsaved input', pass: true },
    {
      name: 'live, archived and keyboard stack navigation distinguish the same Java basename and return to the original column',
      pass: true,
    },
  ];
}
