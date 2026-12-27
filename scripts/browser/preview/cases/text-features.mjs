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
  await input.press('Control+Home');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await input.press('End');
  for (let i = 0; i < 5; i++) await input.press('Shift+ArrowLeft');
  const occurrence = input.locator('.cm-selectionMatch').first();
  await occurrence.waitFor();
  await input.press('Control+h');
  await find.fill('[');
  await editor.getByText('正则表达式', { exact: true }).click();
  await find.press('Enter');
  assert.ok(await editor.locator('.cm-search').count());
  assert.equal(await find.getAttribute('aria-invalid'), 'true');
  // A failed query must not leave the old word lit up as if it matched.
  assert.equal(await occurrence.evaluate((el) => globalThis.getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
  await find.press('Escape');
  return {
    name: 'bracket pairing, matching, selection highlighting, context editing with a window-local clipboard, Java highlighting, indentation, folding, replace and undo/redo',
    pass: true,
  };
}

/** @param {import('playwright').Locator} input @param {import('playwright').Locator} menu */
async function verifyClipboard(input, menu) {
  // Stub only this window's clipboard so the context menu and the editor still handle the paste.
  await input.evaluate(() => {
    const clipboard = {
      writes: /** @type {string[]} */ ([]),
      reads: 0,
      async writeText(/** @type {string} */ text) {
        clipboard.writes.push(text);
      },
      async readText() {
        clipboard.reads++;
        // Keep the read pending after the menu closes to reproduce the gap before the system clipboard responds.
        return new Promise((resolve) => {
          Object.assign(clipboard, { finishRead: () => resolve(clipboard.writes.at(-1) ?? '') });
        });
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
    assert.equal(await content(), 'class Orbit {}\n');
    await input.evaluate(() => Reflect.get(globalThis.navigator.clipboard, 'finishRead')());
    await lines.nth(1).filter({ hasText: /./ }).waitFor();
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

/** @param {import('playwright').Locator} row */
async function selectionPaint(row) {
  // The selection sits behind the line. Its computed color alone cannot show whether it was painted over.
  const shot = await row.screenshot({ scale: 'css', animations: 'disabled' });
  return row.evaluate(async (element, png) => {
    const image = await globalThis.createImageBitmap(new Blob([Uint8Array.from(globalThis.atob(png), (c) => c.charCodeAt(0))]));
    const ctx = new globalThis.OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true });
    const keyword = element.querySelector('.text-token-keyword');
    if (!ctx || !keyword) throw Error('Expected highlighted Java source');
    ctx.drawImage(image, 0, 0);
    const bounds = keyword.getBoundingClientRect();
    const x = Math.round(bounds.left - element.getBoundingClientRect().left);
    // The space immediately after "class" and the empty tail of the line have no glyphs.
    const y = Math.floor(image.height / 2);
    const inside = ctx.getImageData(Math.round(x + bounds.width + 2), y, 1, 1).data;
    const outside = ctx.getImageData(image.width - 16, y, 1, 1).data;
    image.close();
    /** @param {Uint8ClampedArray} pixel */
    function luminance(pixel) {
      const weights = [0.2126, 0.7152, 0.0722];
      return pixel.reduce((sum, value, i) => {
        const channel = value / 255;
        const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        return sum + linear * (weights[i] ?? 0);
      }, 0.05);
    }
    /** @param {Uint8ClampedArray} pixel */
    const contrast = (pixel) => Math.max(luminance(pixel), luminance(inside)) / Math.min(luminance(pixel), luminance(inside));
    const text = [element, keyword].map((node) => {
      ctx.fillStyle = globalThis.getComputedStyle(node).color;
      ctx.fillRect(0, 0, 1, 1);
      return contrast(ctx.getImageData(0, 0, 1, 1).data);
    });
    return { fill: [...inside].slice(0, 3), separation: contrast(outside), text };
  }, shot.toString('base64'));
}

/** @param {import('playwright').Locator} input */
export async function verifyTextSelection(input) {
  const row = input.locator('.cm-line').first();
  await input.press('Control+Home');
  await input.press('Shift+End');
  assert.equal(await input.evaluate((el) => el.ownerDocument.getSelection()?.toString()), 'class Sample {');
  const single = await selectionPaint(row);
  await input.blur();
  const inactive = await selectionPaint(row);
  await input.press('Control+Home');
  await input.press('Control+Shift+End');
  const multi = await selectionPaint(row);
  await input.press('Control+Home');
  const paints = { single, inactive, multi };
  assert.deepEqual(single.fill, multi.fill, JSON.stringify(paints));
  assert.notDeepEqual(single.fill, inactive.fill, JSON.stringify(paints));
  assert.ok(single.separation >= 1.35 && inactive.separation >= 1.2, JSON.stringify(paints));
  assert.ok(
    Object.values(paints).every((sample) => Math.min(...sample.text) >= 4.5),
    JSON.stringify(paints),
  );
  return paints;
}
