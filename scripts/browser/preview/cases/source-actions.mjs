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
  await page.evaluate(() => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace');
    const project = workspace.projects.find(
      /** @param {{manifest:{modRoot:string}}} entry */ (entry) => entry.manifest.modRoot.endsWith('/code_sample'),
    );
    const file = project.manifest.modRoot + '/src/Third.java';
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
      files: [{ file, version: 1, source: 'class Orbit {}\n', target: null, edits: [{ from: 6, to: 11, text: 'Beacon' }] }],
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
  await surface.click();
  await surface.fill('class Orbit {List<String> values;}');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('button', { name: '整理导入', exact: true }).click();
  await editor.getByRole('region', { name: '修改预览' }).locator('.n-select').click();
  const choose = editor.getByRole('button', { name: '接纳导入选择' });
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
  await editor.getByRole('button', { name: '接纳整批修改', exact: true }).click();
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
  await editor.getByRole('button', { name: '接纳整批修改', exact: true }).click();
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
  const apply = editor.getByRole('button', { name: '接纳整批修改', exact: true });
  await editor.getByRole('button', { name: '行 1，列 14', exact: true }).waitFor();
  assert.equal(await apply.isEnabled(), true);
  assert.equal(await surface.innerText(), 'class Orbit {int n;}');
  await surface.press('End');
  await surface.press('Space');
  await editor.getByText('来源已变化，请重新生成预览').waitFor();
  assert.equal(await apply.isDisabled(), true);
  await editor.getByRole('button', { name: '取消', exact: true }).click();
  await surface.fill('class Orbit {}\r\n');
  await editor.getByRole('button', { name: 'Java 操作', exact: true }).click();
  await editor.getByRole('textbox', { name: '重命名的新名称' }).fill('Beacon');
  await editor.getByRole('button', { name: '预览重命名', exact: true }).click();
  await editor.getByRole('region', { name: '修改预览' }).waitFor();
  await editor.getByRole('button', { name: '行 1，列 7', exact: true }).waitFor();
  assert.equal(await editor.getByLabel('原文', { exact: true }).innerText(), 'class Orbit {}');
  assert.equal(await editor.getByLabel('修改后', { exact: true }).innerText(), 'class Beacon {}');
  assert.match(await surface.innerText(), /class Orbit/);
  await editor.locator('.code-editor').screenshot({ path: join(output, 'java-preview.png') });
  await apply.click();
  await surface.filter({ hasText: 'class Beacon' }).waitFor();
  await surface.focus();
  await surface.press('Control+z');
  assert.match(await surface.innerText(), /class Orbit/);
  await surface.press('Control+y');
  assert.match(await surface.innerText(), /class Beacon/);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.locator('footer').filter({ hasText: '已保存' }).waitFor();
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
