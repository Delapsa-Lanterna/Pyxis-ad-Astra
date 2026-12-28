import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';

/** @param {import('playwright').Locator} surface @param {string} name */
function tokenPosition(surface, name) {
  return surface.evaluate((element, name) => {
    const doc = element.ownerDocument,
      walker = doc.createTreeWalker(element, 4),
      bounds = element.getBoundingClientRect();
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent ?? '').indexOf(name);
      if (index < 0) continue;
      const range = doc.createRange();
      range.setStart(node, index + 1);
      range.setEnd(node, index + 2);
      const rect = range.getBoundingClientRect();
      return { x: rect.x - bounds.x + rect.width / 2, y: rect.y - bounds.y + rect.height / 2 };
    }
    throw Error('Expected token ' + name);
  }, name);
}

/** @param {import('playwright').Locator} tooltip */
async function checkTooltipBounds(tooltip) {
  await tooltip.waitFor();
  const bounds = await tooltip.evaluate(async (element) => {
    await new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
    const view = element.closest('.cm-editor')?.querySelector('.cm-scroller')?.getBoundingClientRect();
    if (!view) throw Error('Expected a text scroller');
    const rect = element.getBoundingClientRect();
    return [rect.left - view.left, rect.top - view.top, view.right - rect.right, view.bottom - rect.bottom];
  });
  assert.ok(
    bounds.every((edge) => edge >= -1),
    'tooltip overflow: ' + bounds.join(', '),
  );
}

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
        origin: 'M:/sample-game/mods/library/build/classes/starsector/modding/scripts/examples/long-directory/fixture-api.jar',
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
  const position = await tokenPosition(surface, 'value');
  const help = editor.locator('.cm-tooltip-hover').filter({ hasText: 'Library.value' });
  await surface.hover({ position });
  await checkTooltipBounds(help);
  const javaMenu = editor.getByRole('button', { name: 'Java 操作', exact: true });
  await javaMenu.click();
  const commands = editor.locator('.code-java-tools');
  await commands.waitFor();
  await javaMenu.click();
  await commands.waitFor({ state: 'hidden' });
  await surface.hover({ position });
  await checkTooltipBounds(help);
  await surface.click({ position });
  await help.waitFor({ state: 'detached' });
  await editor.getByRole('button', { name: '诊断与引用', exact: true }).click();
  await editor.getByRole('button', { name: /示例警告/ }).waitFor();
  assert.equal(await editor.locator('.code-diagnostic-warning').count(), 1);
  assert.equal(await editor.locator('.code-diagnostic-rail i').count(), 1);
  assert.equal(await editor.locator('.cm-lineNumbers .code-line-warning').innerText(), '3');
  assert.equal(await editor.locator('.mod-tab.active .code-warning').innerText(), '1');
  const breadcrumb = editor.locator('.code-editor-path');
  const status = editor.locator('.code-editor-status');
  assert.match(await status.innerText(), /目标 Java 17 · 1 个警告/);
  await surface.press('Control+End');
  await surface.press('ArrowLeft');
  await surface.press('ArrowLeft');
  await surface.press('ArrowLeft');
  await breadcrumb.filter({ hasText: 'src/Third.java › Orbit › run' }).waitFor();
  const panels = editor.getByRole('button', { name: '诊断与引用', exact: true });
  const previous = await panels.boundingBox();
  await surface.press('F8');
  await editor.locator('.code-editor-status').filter({ hasText: '行 3，列 7' }).waitFor();
  assert.equal(await breadcrumb.innerText(), 'src/Third.java › Orbit');
  const current = await panels.boundingBox();
  assert.ok(previous && current && Math.abs(current.x - previous.x) < 1, 'Moving the caret displaced the toolbar');
  const query = editor.getByRole('textbox', { name: '筛选消息或路径' });
  await query.fill('other');
  assert.equal(await editor.getByRole('button', { name: /示例警告/ }).count(), 0);
  await query.fill('THIRD');
  await editor.getByRole('button', { name: /示例警告/ }).waitFor();
  await query.clear();
  await editor.locator('.code-problem-scope').click();
  await editor.getByText('当前目录', { exact: true }).click();
  const diagnostics = editor.locator('.code-problem-list');
  await diagnostics.getByText(/当前目录 · Java 项目检查结果/).waitFor();
  assert.equal(await diagnostics.getByRole('button', { name: /示例警告/ }).count(), 1);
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
        methodDisabled: element.querySelector('.code-method-links button')?.hasAttribute('disabled'),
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
  assert.equal(retained.methodDisabled, true);
  assert.match(retained.status ?? '', /等待更新/);
  assert.doesNotMatch(retained.status ?? '', /1 个警告/);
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
  const method = surface.getByRole('button', { name: 'Orbit.run() · 1 处引用', exact: true });
  await method.click();
  await editor.getByRole('button', { name: /行 1，列 7 · 调用 · Library.value/ }).waitFor();
  assert.match(await status.innerText(), /行 3，列 7/);
  await surface.press('Control+a');
  const copied = await surface.evaluate((el) => {
    const data = new globalThis.DataTransfer();
    el.dispatchEvent(new globalThis.ClipboardEvent('copy', { cancelable: true, bubbles: true, clipboardData: data }));
    return data.getData('text/plain');
  });
  assert.equal(copied.replaceAll('\r\n', '\n'), source.replaceAll('\r\n', '\n') + ' ');
  await surface.press('Shift+F8');
  await editor.getByRole('button', { name: '查看 run 的 1 处引用', exact: true }).click();
  await editor.getByRole('button', { name: /行 1，列 7 · 调用 · Library.value/ }).waitFor();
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
  await commands.waitFor({ state: 'hidden' });
  assert.ok(await surface.evaluate((node) => node === node.ownerDocument.activeElement));
  const point = await tokenPosition(surface, 'Library');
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
  // Measure the rendered text fragments because a narrow pane can split a name inside a correctly sized row.
  for (const word of ['TargetingFeedStats', 'PLSC_halo_field.system']) {
    const lines = await api.evaluate((root, word) => {
      const doc = root.ownerDocument;
      const walker = doc.createTreeWalker(root, 4);
      for (let text; (text = walker.nextNode());) {
        const from = text.textContent?.indexOf(word) ?? -1;
        if (from < 0) continue;
        const range = doc.createRange();
        range.setStart(text, from);
        range.setEnd(text, from + word.length);
        return new Set(Array.from(range.getClientRects(), (r) => r.top)).size;
      }
      return 0;
    }, word);
    assert.equal(lines, 1, word);
  }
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
  const removed = editor.locator('.n-message').filter({ hasText: /文件已不在当前引用范围内/ });
  await removed.locator('.n-message__close').click();
  await removed.waitFor({ state: 'detached' });
  assert.equal(await editor.getByRole('tab', { name: /引用，只读/ }).count(), 0);
  assert.equal(await editor.getByRole('status').filter({ hasText: 'Java 分析就绪' }).count(), 1);
  await verifyConfigurationFields(page, editor);
  await verifyReferenceWindow(page, editor);
  return [
    { name: 'hover and completion stay inside the text pane and keep Java actions reachable', pass: true },
    { name: 'method links preserve selection, pause during pending analysis and stay out of copied source', pass: true },
    { name: 'multiline input, bounded Java references, keyboard ends and stale location guards', pass: true },
    {
      name: 'variant field diagnostics, pictured weapon completion, exact undo and nested weapon texture directories',
      pass: true,
    },
    {
      name: 'fixture diagnostics, outline, references, Core script fields, API navigation, Ctrl-click import declaration and read-only snapshot',
      pass: true,
    },
  ];
}

/** @param {import('playwright').Page} page @param {import('playwright').FrameLocator} editor */
async function verifyConfigurationFields(page, editor) {
  const surface = editor.getByRole('textbox', { name: '文件内容' });
  const root = editor.locator('.code-editor');
  const open = async (/** @type {string} */ relative, /** @type {string} */ source) => {
    await page.evaluate(
      async ({ relative, source }) => {
        const workspace = Reflect.get(globalThis, 'browserWorkspace');
        const project = workspace.projects.find(
          /** @param {{manifest:{modRoot:string}}} item */ (item) => item.manifest.modRoot.endsWith('/code_sample'),
        );
        const { sessionId, modRoot } = project.manifest;
        const path = modRoot + '/' + relative;
        project.textFiles.set(path, source);
        await workspace.invoke('main', 'open_code_editor', { key: crypto.randomUUID(), input: { sessionId, modRoot, files: [{ path }] } });
      },
      { relative, source },
    );
    await surface.filter({ hasText: source.split('\r\n')[1] ?? source }).waitFor();
  };
  const original = '{\r\n  "weaponGroups":[{"weapons":{"WS 001":"lightm_typo"}}]\r\n}';
  await open('data/variants/Sample.variant', original);
  const marked = root.locator('.code-diagnostic-warning').filter({ hasText: 'lightm_typo' });
  await marked.waitFor();
  assert.match((await marked.getAttribute('title')) ?? '', /找不到武器/);
  await surface.press('Control+Home');
  await surface.press('ArrowDown');
  await surface.press('End');
  for (let i = 0; i < '_typo"}}]'.length; i++) await surface.press('ArrowLeft');
  await surface.press('Control+Space');
  const list = root.locator('.cm-tooltip-autocomplete');
  const option = list.locator('li').filter({ hasText: 'lightmg' }).first();
  await option.waitFor();
  const card = root.locator('.cm-completionInfo').filter({ hasText: /32 × 32/ });
  await checkTooltipBounds(card);
  await checkTooltipBounds(list);
  const item = await option.boundingBox();
  assert.ok(item && item.height >= 22, JSON.stringify(item));
  assert.match(await card.innerText(), /lightmg\.wpn/);
  assert.equal(
    await list.evaluate((el) => {
      const a = el.getBoundingClientRect(),
        b = el.querySelector('.cm-completionInfo')?.getBoundingClientRect();
      return !!b && (a.bottom <= b.top || a.top >= b.bottom || a.right <= b.left || a.left >= b.right);
    }),
    true,
  );
  await option.click();
  await marked.waitFor({ state: 'detached' });
  const text = () =>
    surface
      .locator('.cm-line')
      .allTextContents()
      .then((lines) => lines.join('\r\n'));
  assert.equal(await text(), original.replace('lightm_typo', 'lightmg'));
  await surface.press('Control+z');
  assert.equal(await text(), original);
  await marked.waitFor();
  const path = '{\r\n  "turretSprite":"gr"\r\n}';
  await open('data/weapons/Sample.wpn', path);
  await surface.press('Control+Home');
  await surface.press('ArrowDown');
  await surface.press('End');
  await surface.press('ArrowLeft');
  await surface.press('Control+Space');
  const directory = list.locator('li').filter({ hasText: 'graphics/' });
  await directory.click();
  await list.locator('li').filter({ hasText: 'ships/' }).waitFor();
  assert.equal(await text(), path.replace('"gr"', '"graphics/"'));
  await surface.press('Escape');
  await editor.getByRole('tab', { name: /Third.java/ }).click();
}

/** @param {import('playwright').Page} page @param {import('playwright').FrameLocator} editor */
async function verifyReferenceWindow(page, editor) {
  const count = 1025;
  const source = await page.evaluate((count) => {
    const w = Reflect.get(globalThis, 'browserWorkspace');
    const file =
      w.projects.find(/** @param {{manifest:{modRoot:string}}} project */ (project) => project.manifest.modRoot.endsWith('/code_sample'))
        .manifest.modRoot + '/src/Third.java';
    const lines = [
      'class Third {',
      ' int shots;',
      ' void fire(){',
      ...Array.from(
        { length: count - 1 },
        (_, i) => '    shots=' + (i + 1) + ';' + (i % 8 === 5 ? ' // 星🪐 ' + 'science'.repeat(56) : ''),
      ),
      ' }',
      '}',
    ];
    const source = lines.join('\r\n');
    const locations = Array.from(source.matchAll(/shots/g), (m, i) => ({
      file,
      version: 2,
      range: { start: m.index, end: m.index + 5 },
      role: i ? 'write' : 'declaration',
      line: i ? i + 3 : 2,
      column: i ? 5 : 6,
      context: i ? 'Third.fire' : 'Third',
      sample: lines[i ? i + 2 : 1]?.trim(),
    }));
    w.javaQueries.facts.set(file, {
      locations,
      diagnostics: [],
      outline: [{ name: 'shots', kind: 'VariableDeclarationFragment', references: count - 1, depth: 1, range: locations[0]?.range }],
    });
    return source;
  }, count);
  const body = editor.getByRole('textbox', { name: '文件内容', exact: true });
  await body.fill(source.replaceAll('\r\n', '\n'));
  const status = editor.locator('.code-editor-status');
  await status.filter({ hasText: '行 1029，列 2' }).waitFor();
  const show = editor.getByRole('button', { name: '展开大纲', exact: true });
  if (await show.count()) await show.click();
  await editor.getByRole('button', { name: '查看 shots 的 1024 处引用' }).click();
  const results = editor.locator('.code-results-content[aria-label="诊断与引用"]');
  const declaration = results.getByRole('button', { name: /行 2，列 6 · 声明/ });
  await declaration.waitFor();
  assert.ok((await results.locator('.code-result-entry').count()) < 100);
  await declaration.press('End');
  const end = results.getByRole('button', { name: /行 1027，列 5 · 写入/ });
  await end.waitFor();
  assert.equal(await end.evaluate((el) => el === el.ownerDocument.activeElement), true);
  await end.press('Home');
  await declaration.waitFor();
  assert.equal(await declaration.evaluate((el) => el === el.ownerDocument.activeElement), true);
  // A wheel scroll leaves the focused item mounted off screen. Home must not lose its target
  // when the previously held block is removed on the same render.
  await declaration.press('End');
  await end.waitFor();
  await results.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await declaration.waitFor({ state: 'detached' });
  await results.locator('[data-position="1023"]').waitFor({ state: 'detached' });
  assert.equal(await end.evaluate((el) => el === el.ownerDocument.activeElement), true);
  await page.keyboard.press('Home');
  await declaration.waitFor();
  assert.equal(await declaration.evaluate((el) => el === el.ownerDocument.activeElement), true);
  await results.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await end.waitFor();
  await end.click();
  await status.filter({ hasText: '行 1027，列 5' }).waitFor();
  await body.press('Space');
  await results.getByText('源码已变化，请重新查找引用').waitFor();
  assert.equal(await results.locator('.code-result-entry:not(:disabled)').count(), 0);
}
