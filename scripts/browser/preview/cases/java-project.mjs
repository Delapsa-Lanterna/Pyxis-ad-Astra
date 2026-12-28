import { appThemes } from '../../../shared/app-themes.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openEditorSample } from './editors.mjs';
/** @param {import('playwright').Page} page @param {string} output */
export async function verifyJavaProject(page, output) {
  const editor = await openEditorSample(page);
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  await editor.getByRole('region', { name: 'Java 工程设置' }).waitFor();
  assert.equal(await editor.getByRole('region', { name: '任务结果', exact: true }).count(), 0);
  assert.equal(await editor.locator('.code-overview .empty-state').count(), 0);
  await editor.getByRole('textbox', { name: '工程源码目录' }).fill('source/main\ngenerated');
  await editor.getByRole('textbox', { name: '工程主 JAR' }).fill('jars/sample.jar');
  await editor.getByRole('heading', { name: '工程配置', exact: true }).click();
  const before = await page.evaluate(
    () =>
      Reflect.get(globalThis, 'browserWorkspace').calls.filter(
        /** @param {{command:string}} entry */ (entry) => entry.command === 'java_project',
      ).length,
  );
  await editor.getByRole('tab').last().click();
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  assert.equal(
    await page.evaluate(
      () =>
        Reflect.get(globalThis, 'browserWorkspace').calls.filter(
          /** @param {{command:string}} entry */ (entry) => entry.command === 'java_project',
        ).length,
    ),
    before,
  );
  assert.equal(await editor.getByRole('textbox', { name: '工程源码目录' }).inputValue(), 'source/main\ngenerated');
  await editor.getByRole('button', { name: '检测环境', exact: true }).click();
  await editor.getByRole('button', { name: '查看输出', exact: true }).click();
  await editor.getByText('java.specification.version = 17', { exact: true }).waitFor();
  await editor.getByRole('button', { name: '使用 javac 编译并生成 JAR', exact: true }).click();
  await editor.getByText('842 字节 · preview-artifact', { exact: true }).waitFor();
  await editor.getByRole('button', { name: '部署', exact: true }).click();
  await editor.getByRole('dialog').filter({ hasText: '部署 Java 产物？' }).waitFor();
  await editor.getByRole('button', { name: '返回', exact: true }).click();
  await editor.getByRole('dialog').filter({ hasText: '部署 Java 产物？' }).waitFor({ state: 'hidden' });
  assert.equal(await editor.getByRole('button', { name: '部署', exact: true }).isEnabled(), true);
  assert.equal(await editor.locator('.code-overview .empty-state').count(), 0);
  for (const theme of appThemes)
    for (const width of [1602, 2242]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
      await editor.locator('.code-overview').evaluate((element) => element.scrollTo({ top: 0 }));
      await editor
        .locator('.code-overview')
        .screenshot({ path: join(output, `java-project-${theme}-${width}.png`), animations: 'disabled' });
      await editor
        .getByRole('region', { name: '工程任务与产物' })
        .screenshot({ path: join(output, `java-build-${theme}-${width}.png`), animations: 'disabled' });
    }
  const deployment = editor.getByRole('region', { name: '工程任务与产物' });
  const calls = () =>
    page.evaluate(() => Reflect.get(globalThis, 'browserWorkspace').calls.map(/** @param {{command:string}} row */ (row) => row.command));
  const start = (await calls()).length;
  /** @param {'部署'|'恢复上一版'} action @param {boolean} accept */
  async function decide(action, accept) {
    await deployment.getByRole('button', { name: action, exact: true }).click();
    const dialog = editor.getByRole('dialog').filter({ hasText: action === '部署' ? '部署 Java 产物？' : '恢复上一版 Java 产物？' });
    await dialog.getByText(/未列入 mod_info.json/).waitFor();
    if (action === '恢复上一版') assert.match(await dialog.innerText(), /文件历史 #\d+ 的替换前内容/);
    await dialog.getByRole('button', { name: accept ? action : '返回', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  await deployment.getByText('目标文件尚未创建').waitFor();
  await decide('部署', true);
  await deployment.getByText('产物与目标文件内容一致。').waitFor();
  const folder = editor.getByRole('complementary', { name: '项目文件', exact: true });
  await folder.getByText('jars', { exact: true }).click();
  await folder.getByText('sample.jar', { exact: true }).waitFor();
  const applied = (await calls()).slice(start);
  assert.equal(applied.filter(/** @param {string} command */ (command) => command === 'code_editor_sources').length, 1);
  assert.equal(await deployment.getByRole('button', { name: '恢复上一版' }).count(), 0);
  await editor.getByRole('button', { name: '使用 javac 编译并生成 JAR', exact: true }).click();
  await deployment.getByText('产物与目标文件内容不同。').waitFor();
  await decide('部署', true);
  await deployment.getByText(/本次打开项目后共 2 条记录/).waitFor();
  await decide('恢复上一版', false);
  await deployment.getByText(/本次打开项目后共 2 条记录/).waitFor();
  await decide('恢复上一版', true);
  await deployment.getByText('目标文件 842 字节 · preview-artifact', { exact: true }).waitFor();
  await deployment.getByText(/本次打开项目后共 3 条记录/).waitFor();
  assert.equal((await calls()).slice(start).filter(/** @param {string} command */ (command) => command === 'save_project').length, 3);
  const main = page.frameLocator('iframe[data-window="main"]');
  await main.getByRole('button', { name: '工作区菜单', exact: true }).click();
  await main.getByText('设置', { exact: true }).click();
  await main.getByRole('heading', { name: '设置', exact: true }).waitFor();
  for (const [key, font] of [
    ['interfaceFont', 'Arial'],
    ['fieldFont', 'Consolas'],
    ['textEditorFont', 'Courier New'],
  ]) {
    await main
      .locator('.schema-field')
      .filter({ hasText: key === 'interfaceFont' ? /^界面字体/ : key === 'fieldFont' ? /^字段字体/ : /^文本编辑器字体/ })
      .locator('.n-base-selection')
      .click();
    await main
      .locator('.n-base-select-option:visible')
      .filter({ hasText: new RegExp('^' + font + '$') })
      .click();
    await main.locator('.n-base-select-menu:visible').waitFor({ state: 'hidden' });
  }
  await editor.locator('.page-title').evaluate((element) => {
    const style = globalThis.getComputedStyle(element);
    if (!style.fontFamily.startsWith('Arial')) throw Error('Interface font setting did not reach the heading');
  });
  await editor.getByRole('textbox', { name: '工程源码目录' }).evaluate((element) => {
    if (!globalThis.getComputedStyle(element).fontFamily.startsWith('Consolas')) throw Error('Field font setting did not reach the input');
  });
  await editor.getByRole('tab').last().click();
  await editor.locator('.cm-content').evaluate((element) => {
    if (!globalThis.getComputedStyle(element).fontFamily.startsWith('"Courier New"'))
      throw Error('Editor font setting did not reach the content');
  });
  await page.evaluate(() => {
    const project = Reflect.get(globalThis, 'browserWorkspace').projects.find((/** @type {{manifest:{modRoot:string}}} */ project) =>
      project.manifest.modRoot.endsWith('/code_sample'),
    );
    project.textFiles.set(project.manifest.modRoot + '/build.gradle', "tasks.register('inspectAssets') {}");
  });
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  await editor.getByRole('switch', { name: '使用 Gradle' }).click();
  await editor.locator('[aria-label="使用 Gradle"][aria-checked="true"]').waitFor();
  const task = editor
    .locator('.schema-field')
    .filter({ hasText: /^项目任务/ })
    .locator('.n-base-selection');
  await task.click();
  await editor
    .locator('.n-base-select-option:visible')
    .filter({ hasText: /^:inspectAssets$/ })
    .click();
  await editor.getByRole('heading', { name: '构建与部署', exact: true }).click();
  await editor.getByRole('textbox', { name: 'Gradle 任务参数' }).fill('-Psample=value');
  const overview = editor.locator('.code-overview');
  const scroll = await overview.evaluate((element) => element.scrollTop);
  await editor.getByRole('tab').last().click();
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  assert.equal(await overview.evaluate((element) => element.scrollTop), scroll);
  await deployment.locator('summary').click();
  const expandedScroll = await overview.evaluate((element) => element.scrollTop);
  await editor.getByRole('tab').last().click();
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  assert.equal(await overview.evaluate((element) => element.scrollTop), expandedScroll);
  assert.equal(await deployment.locator('details').evaluate((el) => el.hasAttribute('open')), true);
  assert.equal(await editor.getByRole('textbox', { name: 'Gradle 任务参数' }).inputValue(), '-Psample=value');
  assert.match(await task.innerText(), /:inspectAssets/);
  await editor.getByRole('button', { name: '运行 Gradle', exact: true }).click();
  await editor.getByText(':inspectAssets -Psample=value', { exact: true }).first().waitFor();
  for (const theme of appThemes)
    for (const width of [1602, 2242]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
      await editor
        .getByRole('region', { name: '工程任务与产物' })
        .screenshot({ path: join(output, `gradle-tasks-${theme}-${width}.png`), animations: 'disabled' });
    }
  await editor.getByRole('tab').filter({ hasText: 'Third.java' }).click();
  const surface = editor.getByRole('textbox', { name: '文件内容' });
  const outputPanel = editor.locator('.code-results-content');
  const quick = editor.getByRole('button', { name: '运行当前构建 (Ctrl+Shift+B)', exact: true });
  await surface.press('Control+Shift+b');
  await outputPanel.getByText('Completed: :inspectAssets -Psample=value', { exact: true }).waitFor();
  await editor.getByRole('tab', { name: '任务', exact: true }).click();
  const args = outputPanel.getByRole('textbox', { name: 'Gradle 任务参数' });
  assert.equal(await args.inputValue(), '-Psample=value');
  await args.fill('-Psample=second');
  await quick.click();
  await outputPanel.getByText('Completed: :inspectAssets -Psample=second', { exact: true }).waitFor();
  await editor.getByRole('tab', { name: '任务', exact: true }).click();
  await outputPanel
    .locator('.schema-field')
    .filter({ hasText: /^最近执行/ })
    .locator('.n-base-selection')
    .click();
  await editor
    .locator('.n-base-select-option:visible')
    .filter({ hasText: /^2 · :inspectAssets/ })
    .click();
  assert.equal(await args.inputValue(), '-Psample=value');
  await editor.getByRole('tab', { name: '构建输出', exact: true }).click();
  await outputPanel.getByText('Completed: :inspectAssets -Psample=second', { exact: true }).waitFor();
  await editor.getByRole('button', { name: '任务、输出与部署', exact: true }).click();
  await editor.getByRole('button', { name: '产物与部署', exact: true }).click();
  await outputPanel.getByText('当前编译模式下还没有成功生成的产物。', { exact: true }).waitFor();
  await editor.getByRole('button', { name: '关闭结果面板' }).click();
  await editor.getByRole('button', { name: '打开代码总览', exact: true }).click();
  assert.equal(await editor.getByRole('textbox', { name: 'Gradle 任务参数' }).inputValue(), '-Psample=value');
  return [
    { name: 'deployment creates a visible JAR, refreshes its project once and restores the exact previous version', pass: true },
    { name: 'editor build shortcut, output, deployment and recent Gradle selections share one task draft', pass: true },
    { name: 'project overview, settings, local reuse, build result, deployment preview cancellation and theme layouts', pass: true },
  ];
}
