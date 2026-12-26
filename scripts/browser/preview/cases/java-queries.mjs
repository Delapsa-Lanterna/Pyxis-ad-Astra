import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';

/** @param {import('playwright').Page} page @param {string} output */
export async function verifyJavaQueries(page, output) {
  const editor = await openEditorSample(page);
  const source = '// 星🪐\r\nimport pkg.Library;\r\nclass Orbit { Object run(){ return Library.value(); } }';
  await page.evaluate(
    async ({ source }) => {
      const workspace = Reflect.get(globalThis, 'browserWorkspace');
      const root = workspace.projects.find(
        /** @param {{manifest:{modRoot:string}}} project */ (project) => project.manifest.modRoot.endsWith('/code_sample'),
      ).manifest.modRoot;
      const file = root + '/src/Third.java',
        library = workspace.projects[2],
        reference = library.manifest.modRoot + '/src/Library.java',
        librarySource = 'class Library { static String value(){ return "fixture"; } }';
      library.textFiles.set(reference, librarySource);
      await workspace.invoke('main', 'set_reference_sources', {
        sessionIds: [library.manifest.sessionId],
        order: workspace.projects.map(/** @param {{manifest:{sessionId:string}}} item */ (item) => item.manifest.sessionId),
      });
      const fact = {
        purpose: 'document',
        project: 'sample',
        revision: 1,
        file,
        version: 1,
        source,
        origin: 'fixture-api.jar',
        binding: { name: 'value', owner: 'Library', type: 'java.lang.String', parameters: [], binary: false },
        diagnostics: [
          {
            file,
            version: 1,
            severity: 'warning',
            start: source.indexOf('Orbit'),
            end: source.indexOf('Orbit') + 5,
            line: 3,
            column: 7,
            message: '示例警告',
          },
        ],
        outline: [
          { name: 'Orbit', kind: 'TypeDeclaration', depth: 0, range: { start: source.indexOf('Orbit'), end: source.indexOf('Orbit') + 5 } },
          {
            name: 'run',
            kind: 'MethodDeclaration',
            depth: 1,
            references: 1,
            detail: 'Orbit.run()',
            range: { start: source.indexOf('run'), end: source.indexOf('run') + 3 },
          },
        ],
        locations: [
          {
            file: reference,
            version: 1,
            range: { start: 6, end: 13 },
            context: 'Library.value',
            sample: 'class Library',
            line: 1,
            column: 7,
            role: 'call',
          },
        ],
      };
      const method = {
        typeName: 'pkg.Library',
        name: 'value',
        signature: 'String value()',
        key: 'value()',
        origin: 'fixture-api.jar',
        kind: 'method',
      };
      const start = source.indexOf('value()'),
        column = start - source.lastIndexOf('\n', start);
      workspace.javaQueries.catalog.set('apiMethods::value:0', { total: 1, entries: [method] });
      workspace.javaQueries.catalog.set('member:pkg.Library:value():0', {
        total: 1,
        entries: [{ ...method, kind: 'class', name: 'Library' }],
        declaration: {
          file: reference,
          version: 1,
          range: { start: librarySource.indexOf('value'), end: librarySource.indexOf('value') + 5 },
        },
        locations: [
          { file, version: 1, line: 3, column, range: { start, end: start + 5 }, context: 'Orbit.run', sample: source.split('\r\n')[2] },
        ],
      });
      const binaryName = 'com.fs.starfarer.api.impl.combat.TargetingFeedStats';
      const type = {
        typeName: binaryName,
        kind: 'class',
        name: 'TargetingFeedStats',
        key: binaryName,
        signature: binaryName,
        origin: 'starfarer.api.jar',
      };
      workspace.javaQueries.catalog.set('apiTypes::TargetingFeedStats:0', { total: 1, entries: [type] });
      workspace.javaQueries.catalog.set('type:' + binaryName + '::0', { total: 1, entries: [type], binaryName });
      workspace.javaQueries.facts.set(file, fact);
      workspace.javaQueries.facts.set(reference, {
        ...fact,
        file: reference,
        source: librarySource,
        locations: [],
        diagnostics: [],
        outline: [
          { name: 'Library', kind: 'TypeDeclaration', depth: 0, range: { start: 6, end: 13 } },
          { name: 'value', kind: 'MethodDeclaration', depth: 1, range: { start: 30, end: 35 } },
        ],
      });
    },
    { source },
  );
  const surface = editor.getByRole('textbox', { name: '文件内容' });
  await surface.fill(source);
  await editor.getByRole('status').filter({ hasText: 'Java 分析就绪' }).waitFor();
  const expandOutline = editor.getByRole('button', { name: '展开大纲', exact: true });
  if (await expandOutline.count()) await expandOutline.click();
  await editor.getByRole('button', { name: 'run', exact: true }).waitFor();
  await editor.getByRole('button', { name: '诊断与引用', exact: true }).click();
  await editor.getByRole('button', { name: /示例警告/ }).waitFor();
  assert.equal(await editor.locator('.code-diagnostic-warning').count(), 1);
  assert.equal(await editor.locator('.code-diagnostic-rail i').count(), 1);
  assert.equal(await editor.locator('.cm-lineNumbers .code-line-warning').innerText(), '3');
  assert.equal(await editor.locator('.mod-tab.active .code-warning').innerText(), '1');
  await surface.press('F8');
  await editor.locator('.code-editor-status').filter({ hasText: '行 3，列 7' }).waitFor();
  const query = editor.getByRole('textbox', { name: '筛选消息或路径' });
  await query.fill('other');
  assert.equal(await editor.getByRole('button', { name: /示例警告/ }).count(), 0);
  await query.fill('THIRD');
  await editor.getByRole('button', { name: /示例警告/ }).waitFor();
  await query.clear();
  await editor.locator('.code-problem-scope').click();
  await editor.getByText('Java 项目', { exact: true }).click();
  await editor
    .locator('.code-problem-list')
    .getByText(/已检查 [1-9]\d* 份源码/)
    .waitFor();
  await editor.locator('.code-editor').screenshot({ path: join(output, 'java-diagnostics.png') });
  await surface.press('Control+End');
  const root = editor.locator('.code-editor');
  await root.evaluate((element) => {
    const observer = new globalThis.MutationObserver(() => {
      if (!element.querySelector('.code-editor-status')?.textContent?.includes('等待更新')) return;
      observer.disconnect();
      Reflect.set(element, 'pendingState', {
        outline: element.querySelector('.code-outline')?.textContent,
        warning: element.querySelector('.code-result-entry')?.textContent,
        disabled: element.querySelector('.code-outline-entry')?.hasAttribute('disabled'),
        status: element.querySelector('.code-editor-status')?.textContent,
      });
    });
    observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await surface.press('Space');
  const retained = await root.evaluate((element) => Reflect.get(element, 'pendingState'));
  assert.match(retained.outline ?? '', /Orbit/);
  assert.match(retained.warning ?? '', /示例警告/);
  assert.equal(retained.disabled, true);
  assert.match(retained.status ?? '', /等待更新/);
  await editor.getByRole('status').filter({ hasText: 'Java 分析就绪' }).waitFor();
  assert.equal(await editor.getByRole('button', { name: 'run', exact: true }).isEnabled(), true);
  const warning = editor.getByRole('button', { name: /示例警告/ });
  assert.equal(await warning.isDisabled(), true);
  await editor.getByRole('button', { name: '重新检查项目', exact: true }).click();
  await editor
    .locator('.code-problem-list')
    .getByText(/已检查 [1-9]\d* 份源码/)
    .waitFor();
  assert.equal(await warning.isEnabled(), true);
  await surface.press('Shift+F8');
  await editor.locator('.code-editor-status').filter({ hasText: '行 3，列 7' }).waitFor();
  await editor.getByRole('button', { name: '查看 run 的 1 处引用', exact: true }).click();
  await editor.getByRole('button', { name: /行 1, 列 7 · 调用 · Library.value/ }).waitFor();
  for (const [key, label] of /** @type {const} */ ([
    ['Alt+F12', '预览声明'],
    ['Control+F12', '查找实现'],
    ['Control+Alt+h', '查找调用方'],
  ])) {
    await surface.press(key);
    await editor.getByRole('heading', { name: new RegExp('^' + label) }).waitFor();
    assert.equal(await surface.getAttribute('contenteditable'), 'true');
  }
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '查找引用', exact: true }).click();
  await editor.getByText('fixture-api.jar', { exact: false }).waitFor();
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  const point = await surface.evaluate((element) => {
    const doc = element.ownerDocument,
      walker = doc.createTreeWalker(element, 4),
      bounds = element.getBoundingClientRect();
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent ?? '').indexOf('Library');
      if (index < 0) continue;
      const range = doc.createRange();
      range.setStart(node, index + 1);
      range.setEnd(node, index + 2);
      const rect = range.getBoundingClientRect();
      return { x: rect.x - bounds.x + rect.width / 2, y: rect.y - bounds.y + rect.height / 2 };
    }
    throw Error('Expected import type name');
  });
  await surface.click({ position: point, modifiers: ['Control'] });
  await editor.getByRole('tab', { name: /引用，只读/ }).waitFor();
  assert.equal(await surface.getAttribute('contenteditable'), 'false');
  assert.equal(await editor.getByRole('button', { name: '保存', exact: true }).isDisabled(), true);
  await editor.locator('.code-editor').screenshot({ path: join(output, 'java-queries.png') });
  await root.getByRole('button', { name: '游戏 API 浏览器' }).click();
  const api = root.getByRole('complementary', { name: '游戏 API 浏览器' }),
    input = api.getByRole('textbox', { name: '搜索游戏 API' });
  await api.getByRole('button', { name: '方法', exact: true }).click();
  await input.fill('value');
  await api.getByText('String value()', { exact: true }).waitFor();
  await input.press('Enter');
  await api.getByRole('button', { name: /Orbit.run/ }).click();
  const column = source.indexOf('value()') - source.lastIndexOf('\n');
  await root
    .locator('.code-editor-status')
    .filter({ hasText: '行 3，列 ' + column })
    .waitFor();
  assert.equal(await surface.getAttribute('contenteditable'), 'true');
  await api.getByRole('button', { name: '打开声明' }).click();
  await root.locator('.code-editor-status').filter({ hasText: '行 1，列 31' }).waitFor();
  assert.equal(await surface.getAttribute('contenteditable'), 'false');
  await api.getByRole('button', { name: '返回' }).click();
  assert.equal(await input.inputValue(), 'value');
  await input.press('Escape');
  assert.equal(await input.inputValue(), '');
  await api.getByRole('button', { name: '类型', exact: true }).click();
  await input.fill('TargetingFeedStats');
  await api.getByText('TargetingFeedStats', { exact: true }).click();
  const uses = api.getByRole('region', { name: '配置引用' });
  await uses.getByRole('button', { name: /targetingfeed .*statsScript.*targetingfeed\.system/ }).waitFor();
  await api.getByRole('button', { name: '返回' }).click();
  await input.press('Escape');
  assert.equal(await input.inputValue(), '');
  await input.press('Escape');
  await api.waitFor({ state: 'hidden' });
  await surface.click({ button: 'right' });
  assert.ok(await editor.getByText('复制', { exact: true }).count());
  assert.equal(await editor.getByText('粘贴', { exact: true }).count(), 0);
  await surface.press('Escape');
  await page.evaluate(() =>
    Reflect.get(globalThis, 'browserWorkspace').invoke('main', 'set_reference_sources', { sessionIds: [], order: [] }),
  );
  await editor.getByRole('tab', { name: /引用，只读/ }).waitFor({ state: 'detached' });
  await editor.getByRole('tab', { name: /Third.java/ }).click();
  await editor.getByRole('status').filter({ hasText: 'Java 分析就绪' }).waitFor();
  await surface.press('F12');
  await editor
    .getByText(/文件已不在当前引用范围内/)
    .first()
    .waitFor();
  assert.equal(await editor.getByRole('tab', { name: /引用，只读/ }).count(), 0);
  assert.equal(await editor.getByRole('status').filter({ hasText: 'Java 分析就绪' }).count(), 1);
  return [
    {
      name: 'fixture diagnostics, outline, references, Core script fields, API navigation, Ctrl-click import declaration and read-only snapshot',
      pass: true,
    },
  ];
}
