import { appThemes } from '../../../shared/app-themes.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';

/** @param {import('playwright').Page} page @param {string} output */
export async function verifySourceActions(page, output) {
  const editor = await openEditorSample(page),
    surface = editor.getByRole('textbox', { name: '文件内容' });
  await surface.fill('class Orbit {}\r\n');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.locator('footer').filter({ hasText: '已保存' }).waitFor();
  const originals = await page.evaluate(() => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace');
    const project = workspace.projects.find(
      /** @param {{manifest:{modRoot:string}}} entry */ (entry) => entry.manifest.modRoot.endsWith('/code_sample'),
    );
    const file = project.manifest.modRoot + '/src/Third.java';
    const configs = [
      ['/mod_info.json', JSON.stringify({ id: 'code_sample', name: 'Third', modPlugin: 'Orbit' })],
      ['/data/config/settings.json', JSON.stringify({ plugins: { mover: 'Third', nested: 'Orbit$Effect', unrelated: 'Orbit$Unrelated' } })],
    ];
    for (const [path, text] of configs) project.textFiles.set(project.manifest.modRoot + path, text);
    const common = {
      assistance: true,
      project: 'fixture',
      revision: 0,
      file,
      version: 1,
      argument: 0,
      candidates: [],
      files: [],
      choices: [],
      conflicts: [],
    };
    workspace.javaQueries.assists.set(file + ':actions', {
      ...common,
      purpose: 'actions',
      actions: ['getters', 'setters'],
    });
    workspace.javaQueries.assists.set(file + ':getters', {
      ...common,
      purpose: 'getters',
      files: [
        {
          file,
          version: 1,
          source: 'class Orbit {int n;}',
          target: null,
          edits: [{ from: 19, to: 19, text: ' int getN() { return n; }' }],
        },
      ],
    });
    const source = 'class Orbit {int f(int x){return x*2;}}';
    const offset = source.indexOf('x*2');
    workspace.javaQueries.assists.set(file + ':extractMethod', {
      ...common,
      purpose: 'extractMethod',
      files: [
        {
          file,
          version: 1,
          source,
          target: null,
          edits: [
            { from: offset, to: offset + 3, text: 'doubled(x)' },
            { from: source.length - 1, to: source.length - 1, text: ' private int doubled(int x) { return x * 2; }' },
          ],
        },
      ],
    });
    workspace.javaQueries.assists.set(file + ':changeSignature', {
      ...common,
      purpose: 'changeSignature',
      parameters: ['name · String', 'count · int'],
    });
    workspace.javaQueries.assists.set(file + ':moveType', {
      ...common,
      purpose: 'moveType',
      affectedTypes: ['Third'],
      files: [
        {
          file,
          version: 1,
          source: 'class Third {}',
          target: project.manifest.modRoot + '/src/alpha/Third.java',
          edits: [{ from: 0, to: 0, text: 'package alpha;\n' }],
        },
      ],
    });
    workspace.javaQueries.assists.set(file + ':format', {
      ...common,
      purpose: 'format',
      files: [{ file, version: 1, source: 'class Orbit {int n;}', target: null, edits: [{ from: 13, to: 19, text: '\n    int n;\n' }] }],
    });
    workspace.javaQueries.assists.set(file + ':rename', {
      ...common,
      purpose: 'rename',
      affectedTypes: ['Orbit', 'Orbit$Effect'],
      files: [
        {
          file,
          version: 1,
          source: 'class Orbit { static class Effect {} }\n',
          target: null,
          edits: [{ from: 6, to: 11, text: 'Beacon' }],
        },
      ],
    });
    workspace.javaQueries.assists.set(file + ':signature', {
      ...common,
      purpose: 'signature',
      candidates: [{ label: 'value', text: 'value()', detail: 'String (int)', from: 0, to: 0, relevance: 1 }],
    });
    workspace.javaQueries.assists.set(file + ':complete', {
      ...common,
      purpose: 'complete',
      candidates: [{ label: 'value', text: 'value()', detail: 'String (int)', from: 0, to: 3, relevance: 1 }],
    });
    workspace.javaQueries.assists.set(file + ':imports', {
      ...common,
      purpose: 'imports',
      choices: [{ name: 'List', candidates: ['java.util.List', 'java.awt.List'] }],
    });
    return configs;
  });
  await surface.fill('');
  await surface.pressSequentially('val');
  await editor.getByRole('option').filter({ hasText: 'value' }).click();
  assert.equal(await surface.innerText(), 'value()');
  await surface.press('Control+End');
  await surface.pressSequentially('(');
  await editor.locator('.code-signature').waitFor();
  await surface.fill('class Orbit {}');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '参数提示', exact: true }).click();
  await editor.locator('.code-signature').waitFor();
  await editor.locator('.code-java-tools').waitFor({ state: 'hidden' });
  assert.ok(await surface.evaluate((node) => node === node.ownerDocument.activeElement));
  await surface.click();
  await surface.fill('class Orbit {List<String> values;}');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '整理导入', exact: true }).click();
  await editor.getByRole('region', { name: '修改预览' }).locator('.n-select').click();
  const choose = editor.getByRole('button', { name: '预览导入修改' });
  assert.equal(await choose.isDisabled(), true);
  await editor.getByText('java.util.List', { exact: true }).click();
  assert.equal(await choose.isEnabled(), true);
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  const expression = 'class Orbit {int f(int x){return x*2;}}';
  await surface.fill(expression);
  await surface.press('Control+End');
  for (let i = 0; i < 3; i++) await surface.press('ArrowLeft');
  for (let i = 0; i < 3; i++) await surface.press('Shift+ArrowLeft');
  await surface.press('Control+Alt+m');
  const method = editor.getByRole('textbox', { name: '方法名', exact: true });
  await method.waitFor();
  assert.ok(await method.evaluate((node) => node === node.ownerDocument.activeElement));
  await method.fill('doubled');
  await method.press('Enter');
  await editor.getByLabel('修改后', { exact: true }).filter({ hasText: 'private int doubled' }).waitFor();
  assert.equal(await surface.innerText(), expression);
  await editor.getByRole('button', { name: '应用全部修改', exact: true }).click();
  await surface.filter({ hasText: 'return doubled(x)' }).waitFor();
  await surface.press('Control+z');
  assert.equal(await surface.innerText(), expression);
  await surface.fill('class Orbit {int size(String name,int count){return count;}}');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '调整方法参数顺序', exact: true }).click();
  const review = editor.getByRole('button', { name: '预览参数和调用修改' });
  assert.ok(await review.isDisabled());
  await editor.getByRole('button', { name: '上移 count · int' }).click();
  await editor.getByText('1 · count · int', { exact: true }).waitFor();
  assert.ok(await review.isEnabled());
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await surface.fill('class Third {}');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '移动当前类型到包', exact: true }).click();
  const packageName = editor.getByRole('textbox', { name: '目标包名', exact: true });
  await packageName.fill('alpha');
  await packageName.press('Enter');
  await editor.getByText(/目标路径：.*alpha\/Third.java/).waitFor();
  const impact = editor.getByRole('region', { name: '修改预览' }).getByRole('region', { name: '配置引用' });
  async function showImpact(/** @type {number} */ count) {
    const header = impact.getByRole('heading', { name: '配置引用 · ' + count, exact: true });
    await header.waitFor();
    const position = await header.evaluate((node) => {
      const pane = node.closest('[aria-label="修改预览"]');
      if (!pane) throw new Error('配置引用应位于修改预览中');
      const box = node.getBoundingClientRect(),
        frame = pane.getBoundingClientRect();
      return { top: box.top - frame.top, bottom: frame.bottom - box.bottom };
    });
    assert.ok(position.top >= 0 && position.bottom >= 0, JSON.stringify(position));
    await impact.getByRole('button', { name: '展开配置引用' }).click();
  }
  await showImpact(1);
  const actionRow = editor.getByRole('region', { name: '修改预览' }).locator('footer');
  await actionRow.getByText(/应用后可一次撤销，保存时才写入文件/).waitFor();
  await impact.getByRole('button', { name: /plugins.*mover.*settings\.json/ }).waitFor();
  assert.equal(await impact.locator('button.code-result-entry').count(), 1);
  await editor.getByRole('button', { name: '应用全部修改', exact: true }).click();
  await surface.filter({ hasText: 'package alpha;' }).waitFor();
  await surface.press('Control+z');
  assert.equal(await surface.innerText(), 'class Third {}');
  await surface.fill('class Orbit {int n;}');
  await surface.press('Control+.');
  const quick = editor.getByRole('combobox', { name: '快速修复与生成' });
  await editor.getByRole('option', { name: /生成 Getter/ }).waitFor();
  await quick.press('Enter');
  await editor.getByLabel('修改后', { exact: true }).filter({ hasText: 'getN()' }).waitFor();
  assert.equal(await surface.innerText(), 'class Orbit {int n;}');
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await surface.press('Control+Alt+l');
  const apply = editor.getByRole('button', { name: '应用全部修改', exact: true });
  await editor.getByRole('button', { name: '行 1，列 14', exact: true }).waitFor();
  assert.equal(await apply.isEnabled(), true);
  assert.equal(await surface.innerText(), 'class Orbit {int n;}');
  await surface.press('End');
  await surface.press('Space');
  await editor.getByText('源码或工程已变化，请重新预览').waitFor();
  assert.equal(await apply.isDisabled(), true);
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await surface.fill('class Orbit { static class Effect {} }\r\n');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('textbox', { name: '重命名的新名称' }).fill('Beacon');
  await editor.getByRole('button', { name: '预览重命名', exact: true }).click();
  await editor.getByRole('region', { name: '修改预览' }).waitFor();
  await editor.getByRole('button', { name: '行 1，列 7', exact: true }).waitFor();
  await showImpact(2);
  await impact.getByRole('button', { name: /modPlugin.*mod_info\.json/ }).waitFor();
  await impact.getByRole('button', { name: /plugins.*nested.*settings\.json/ }).waitFor();
  assert.equal(await impact.locator('button.code-result-entry').count(), 2);
  assert.match(await impact.innerText(), /Orbit\$Effect/);
  await impact.getByRole('button', { name: '收起配置引用' }).click();
  assert.equal(await impact.getByRole('listitem').count(), 0);
  assert.match(await editor.getByRole('region', { name: '修改预览' }).innerText(), /手动更新/);
  assert.equal(await editor.getByLabel('原文', { exact: true }).innerText(), 'class Orbit { static class Effect {} }');
  assert.equal(await editor.getByLabel('修改后', { exact: true }).innerText(), 'class Beacon { static class Effect {} }');
  const preview = await editor.getByRole('region', { name: '修改预览' }).evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    const before = node.querySelector('[aria-label="原文"]')?.getBoundingClientRect();
    const after = node.querySelector('[aria-label="修改后"]')?.getBoundingClientRect();
    if (!before || !after) throw new Error('应同时展示原文与修改后正文');
    const controls = node.querySelector('footer')?.getBoundingClientRect().top ?? bounds.bottom;
    return { height: bounds.height, top: before.top - bounds.top, bottom: Math.min(controls, bounds.bottom) - after.bottom };
  });
  // Before any scrolling, the guidance next to Apply must leave both one-line edits readable.
  assert.ok(preview.top >= 0 && preview.bottom >= 0, JSON.stringify(preview));
  assert.equal(await actionRow.getByRole('button', { name: '应用全部修改', exact: true }).isEnabled(), true);
  assert.match(await surface.innerText(), /class Orbit/);
  await editor.locator('.code-editor').screenshot({ path: join(output, 'java-preview.png') });
  const separator = editor.getByRole('separator', { name: '调整结果面板高度' });
  const height = Number(await separator.getAttribute('aria-valuenow'));
  const minimum = Number(await separator.getAttribute('aria-valuemin'));
  for (let i = 0; i < height - minimum; i += 16) await separator.press('ArrowDown');
  assert.equal(Number(await separator.getAttribute('aria-valuenow')), minimum);
  const change = editor.getByLabel('修改后', { exact: true });
  await change.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  const visible = await change.evaluate((node) => {
    const pane = node.closest('[aria-label="修改预览"]');
    const viewport = pane?.getBoundingClientRect(),
      before = pane?.querySelector('[aria-label="原文"]');
    return (
      viewport &&
      before &&
      [before, node].every((line) => {
        const box = line.getBoundingClientRect();
        return (
          box.top >= viewport.top &&
          box.bottom <= viewport.bottom &&
          [box.top + 1, box.bottom - 1].every((y) => line.contains(node.ownerDocument.elementFromPoint(box.left + 2, y)))
        );
      })
    );
  });
  assert.ok(visible, '最矮面板内应能同时看清原文与修改后正文');
  for (let i = 0; i < height - minimum; i += 16) await separator.press('ArrowUp');
  await apply.click();
  await surface.filter({ hasText: 'class Beacon' }).waitFor();
  await surface.focus();
  await surface.press('Control+z');
  assert.match(await surface.innerText(), /class Orbit/);
  await surface.press('Control+y');
  assert.match(await surface.innerText(), /class Beacon/);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.locator('footer').filter({ hasText: '已保存' }).waitFor();
  const stored = await page.evaluate((configs) => {
    const project = Reflect.get(globalThis, 'browserWorkspace').projects.find(
      /** @param {{manifest:{modRoot:string}}} entry */ (entry) => entry.manifest.modRoot.endsWith('/code_sample'),
    );
    return configs.map(([path]) => [path, project.textFiles.get(project.manifest.modRoot + path)]);
  }, originals);
  assert.deepEqual(stored, originals);
  for (const theme of appThemes)
    for (const width of [800, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
      await editor
        .locator('.code-editor')
        .screenshot({ path: join(output, `source-actions-${theme}-${width}.png`), animations: 'disabled' });
    }
  return [{ name: 'automatic completion, typed parameter hints, quick actions, preview, grouped undo/redo and batch save', pass: true }];
}
