import assert from 'node:assert/strict';

/** @param {import('playwright').Page|import('playwright').FrameLocator} editor */
export async function verifyTextFeatures(editor) {
  const menu = editor.locator('.window-context-menu');
  const input = editor.getByRole('textbox', { name: '文件内容' });
  await input.fill('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.locator('footer,.text-editor-status').filter({ hasText: '已保存' }).waitFor();
  await input.pressSequentially('(');
  assert.equal(await input.innerText(), '()');
  await editor.locator('.cm-matchingBracket').first().waitFor();
  await input.press(')');
  assert.equal(await input.innerText(), '()');
  await input.press('Control+z');
  assert.equal((await input.innerText()).trim(), '');
  await verifyClipboard(input, menu);
  await input.fill('value value');
  await input.press('Home');
  for (let index = 0; index < 5; index++) await input.press('Shift+ArrowRight');
  await editor.locator('.cm-selectionMatch').first().waitFor();
  await input.click({ button: 'right' });
  await menu.getByText('全选', { exact: true }).click();
  assert.equal(
    await input.evaluate((element) => element.ownerDocument.getSelection()?.toString()),
    'value value',
    await editor.locator('footer,.text-editor-status').innerText(),
  );
  await input.press('Backspace');
  assert.equal((await input.innerText()).trim(), '');
  await input.press('Control+z');
  assert.equal(await input.innerText(), 'value value');
  await input.click({ button: 'right' });
  await menu.getByText('刷新', { exact: true }).click();
  assert.equal(await input.innerText(), 'value value');
  const source = 'class Sample {\n  void run() {\n    int value = 1; // value\n  }\n}';
  await input.fill(source);
  await editor.locator('.text-token-keyword').first().waitFor();
  assert.ok(await editor.locator('.cm-lineNumbers').count());
  await input.press('Control+Home');
  await input.press('ArrowDown');
  await input.press('End');
  await input.press('Enter');
  assert.equal((await input.locator('.cm-line').allTextContents())[2], '    ');
  await input.press('Control+z');
  await editor.getByTitle('折叠代码', { exact: true }).last().click();
  await editor.locator('.cm-foldPlaceholder').waitFor();
  assert.equal(await editor.locator('.cm-foldPlaceholder').innerText(), '');
  assert.equal(await editor.locator('.cm-foldPlaceholder svg').count(), 1);
  const tabs = editor.getByRole('tab');
  if ((await tabs.count()) > 1) {
    await tabs.first().click();
    assert.equal(await editor.locator('.cm-foldPlaceholder').count(), 0);
    await tabs.last().click();
    await editor.locator('.cm-foldPlaceholder').waitFor();
  }
  await editor.locator('.cm-foldPlaceholder').click();
  await input.press('Control+f');
  const find = editor.getByRole('textbox', { name: '查找', exact: true });
  await find.fill('value');
  assert.equal(await editor.getByRole('button', { name: '关闭查找', exact: true }).locator('svg').count(), 1);
  await find.press('Enter');
  if ((await tabs.count()) > 1) {
    await tabs.first().click();
    assert.equal(await editor.locator('.cm-search').count(), 0);
    await tabs.last().click();
    assert.equal(await find.inputValue(), 'value');
  }
  await editor.getByRole('textbox', { name: '替换', exact: true }).fill('count');
  await editor.getByRole('button', { name: '替换全部', exact: true }).click();
  assert.equal((await input.locator('.cm-line').allTextContents()).join('\n'), source);
  await editor.getByRole('button', { name: '确认替换 2 处', exact: true }).click();
  await find.press('Escape');
  assert.equal(await editor.locator('.cm-search').count(), 0);
  assert.ok((await input.locator('.cm-line').allTextContents()).join('\n').includes('int count = 1; // count'));
  await input.press('Control+z');
  assert.equal((await input.locator('.cm-line').allTextContents()).join('\n'), source);
  await input.press('Control+y');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.locator('footer,.text-editor-status').filter({ hasText: '已保存' }).waitFor();
  await input.press('Control+h');
  await find.fill('[');
  await editor.getByText('正则表达式', { exact: true }).click();
  await find.press('Enter');
  assert.ok(await editor.locator('.cm-search').count());
  await find.press('Escape');
  return {
    name: 'bracket pairing, matching, selection highlighting, context editing with a window-local clipboard, Java highlighting, indentation, folding, replace and undo/redo',
    pass: true,
  };
}

/** @param {import('playwright').Locator} input @param {import('playwright').Locator} menu */
async function verifyClipboard(input, menu) {
  // 仅替换样本窗口自己的浏览器剪贴板，右键菜单与正文事务走实际路径。
  await input.evaluate(() => {
    const clipboard = {
      writes: /** @type {string[]} */ ([]),
      reads: 0,
      async writeText(/** @type {string} */ text) {
        clipboard.writes.push(text);
      },
      async readText() {
        clipboard.reads++;
        return clipboard.writes.at(-1) ?? '';
      },
    };
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: clipboard });
  });
  try {
    const lines = input.locator('.cm-line');
    const content = async () => (await lines.allTextContents()).join('\n');
    /** @param {string} name */
    const apply = async (name) => {
      await (name === '粘贴' ? lines.last() : lines.first()).click({ button: 'right', position: { x: 20, y: 8 } });
      await menu.getByText(name, { exact: true }).click();
      await menu.waitFor({ state: 'hidden' });
    };
    await input.fill('class Orbit {}');
    await input.press('Control+Home');
    await input.press('Shift+End');
    await apply('复制');
    await input.press('End');
    await input.press('Enter');
    await apply('粘贴');
    assert.equal(await content(), 'class Orbit {}\nclass Orbit {}');
    await input.press('Control+z');
    assert.equal(await content(), 'class Orbit {}\n');
    await input.press('Control+Home');
    await input.press('Shift+End');
    await apply('剪切');
    assert.equal(await content(), '\n');
    await input.press('Control+z');
    assert.equal(await content(), 'class Orbit {}\n');
    assert.deepEqual(
      await input.evaluate(() => {
        const clipboard = globalThis.navigator.clipboard;
        return [Reflect.get(clipboard, 'writes'), Reflect.get(clipboard, 'reads')];
      }),
      [['class Orbit {}', 'class Orbit {}'], 1],
    );
  } finally {
    await input.evaluate(() => Reflect.deleteProperty(globalThis.navigator, 'clipboard'));
  }
}
