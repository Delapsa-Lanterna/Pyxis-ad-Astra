import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestRun } from '../../shared/test-report.mjs';
import { until } from '../runtime.mjs';

/** @typedef {import('./registry.mjs').DesktopCase} DesktopCase */
/** @typedef {import('playwright').Page} Page */
/** @typedef {{dom:number,frame:number,settled:number}} Times */
/** @typedef {{event:'beforeinput'|'keydown'|'mousemove'|'pointerdown', selector:string, text:string, focus?:boolean}} Target */

/** @param {Page} page @param {Target} target @param {()=>Promise<void>} trigger @returns {Promise<Times>} */
async function measure(page, target, trigger) {
  await page.evaluate(({ event, selector, text, focus }) => {
    const doc = globalThis.document;
    const area = doc.querySelector('.code-editor');
    if (!area) throw Error('Missing code editor');
    const current = () =>
      [...area.querySelectorAll(selector)].find((node) => node.textContent?.includes(text) && (!focus || node.contains(doc.activeElement)));
    if (current()) throw Error('Already visible before input ' + selector + ' ' + text);
    // Use one WebView clock for input and both frames. Start counting frames once the matching text or suggestion is mounted.
    const result = new Promise((resolve) => {
      let start = 0;
      const observer = new globalThis.MutationObserver(() => {
        if (!start || !current()) return;
        const dom = performance.now() - start;
        observer.disconnect();
        globalThis.requestAnimationFrame(() => {
          const frame = performance.now() - start;
          globalThis.requestAnimationFrame(() => {
            globalThis.clearTimeout(limit);
            resolve(
              current()
                ? { dom, frame, settled: performance.now() - start }
                : { error: 'Result retired before paint ' + selector + ' ' + text },
            );
          });
        });
      });
      /** @param {Event} input */
      const begin = (input) => {
        if (input instanceof globalThis.KeyboardEvent && ['Alt', 'Meta', 'Control', 'Shift'].includes(input.key)) return;
        doc.removeEventListener(event, begin, true);
        start = performance.now();
        observer.observe(area, { subtree: true, attributes: true, characterData: true, childList: true });
      };
      const limit = globalThis.setTimeout(() => {
        observer.disconnect();
        doc.removeEventListener(event, begin, true);
        resolve({
          error: JSON.stringify({
            event,
            selector,
            text,
            received: !!start,
            status: area.querySelector('footer')?.textContent,
            focus: doc.activeElement?.className,
            found: [...area.querySelectorAll(selector)].slice(0, 4).map((node) => node.textContent?.slice(0, 140)),
            notice: area.querySelector('[role=alert]')?.textContent,
          }),
        });
      }, 15000);
      doc.addEventListener(event, begin, true);
    });
    Reflect.set(globalThis, 'codeMeasurement', result);
  }, target);
  await trigger();
  const timing = await page.evaluate(() => Reflect.get(globalThis, 'codeMeasurement'));
  if (timing.error) throw Error(timing.error);
  assert.ok(timing.dom >= 0 && timing.frame >= timing.dom && timing.settled >= timing.frame);
  return timing;
}

/** @param {Page} page @param {string} name */
async function point(page, name) {
  const position = await page.getByRole('textbox', { name: '文件内容' }).evaluate((el, name) => {
    const doc = el.ownerDocument,
      walker = doc.createTreeWalker(el, 4);
    let node;
    while ((node = walker.nextNode())) {
      const i = (node.textContent ?? '').indexOf(name);
      if (i < 0) continue;
      const range = doc.createRange();
      range.setStart(node, i + 2);
      range.setEnd(node, i + 3);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw Error('Expected token ' + name);
  }, name);
  return position;
}

/** @param {DesktopCase} context */
export async function codePerformance({ launch, fixture, options, check, runs }) {
  if (!options.game || options.mod) throw Error('Code performance requires --game and generated samples');
  const count = options.count;
  const path = /** @param {string} name */ (name) => join(fixture.mod, 'src', name + '.java');
  const name = /** @param {number} index */ (index) => 'Probe' + String(index).padStart(5, '0');
  await mkdir(join(fixture.mod, 'src'), { recursive: true });
  const line = '  String run() {return Library.value();}';
  const source = 'class Orbit {\r\n' + line + '\r\n}';
  const library = 'class Library {\r\n  static String value() {return "sample";}\r\n}';
  await writeFile(path('Orbit'), source);
  await writeFile(path('Library'), library);
  for (let i = 0; i < count; i++) {
    const type = name(i);
    await writeFile(
      path(type),
      'class ' + type + ' {\r\n  // markerJanuary markerFebruary\r\n  int target' + type + '() {return ' + i + ';}\r\n}',
    );
  }
  const app = await launch();
  const manifest = await app.main.evaluate(
    async ({ modRoot, starsectorRoot }) => {
      const invoke = Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke;
      const settings = await invoke('read_settings');
      await invoke('save_settings', { payload: { settings: { ...settings.value, starsectorRoot, javaExecutable: null } } });
      return invoke('open_project_session', { payload: { modRoot, starsectorRoot } });
    },
    { modRoot: fixture.mod, starsectorRoot: options.game },
  );
  const management = (kind = 'refresh') =>
    app.main.evaluate(
      (kind) =>
        Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
          action: { kind },
          operationKey: crypto.randomUUID(),
        }),
      kind,
    );
  const prepared = await management('download');
  assert.equal(prepared.installation, 'installed', prepared.error ?? 'Java dependency inventory');
  assert.equal(prepared.instances, 0);
  /** @param {string[]} paths */
  const open = (paths) =>
    app.main.evaluate(
      (input) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('open_code_editor', { key: crypto.randomUUID(), input }),
      { ...manifest, files: paths.map((path) => ({ path })) },
    );
  /** @type {Record<string,number>} */
  const first = {};
  const start = performance.now();
  await open([fixture.notes]);
  const child = () => app.context.pages().find((candidate) => candidate !== app.main);
  await until(child, 'measurement window');
  const page = child();
  assert.ok(page);
  const surface = page.getByRole('textbox', { name: '文件内容', exact: true });
  const title = page.locator('.code-editor-status');
  const ready = () => title.filter({ hasText: 'Java 分析就绪' }).waitFor();
  const tab = /** @param {string} text */ (text) =>
    page.getByRole('navigation', { name: '已打开文件' }).getByRole('tab').filter({ hasText: text });
  const code = () =>
    surface
      .locator('.cm-line')
      .allTextContents()
      .then((lines) => lines.join('\r\n'));
  const key = /** @param {string} value */ (value) => page.keyboard.press(value);
  const idle = () =>
    page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))));
  /** @param {string} purpose */
  const inspect = (purpose) =>
    page.evaluate(
      async (action) => {
        const started = performance.now();
        const result = await Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('java_editor', { action });
        return { milliseconds: performance.now() - started, result: result.result };
      },
      { kind: 'inspect', file: path('Orbit'), purpose, offset: source.indexOf('value') },
    );
  await check('first text, Java startup and full diagnostics have separate timings', async () => {
    await surface.filter({ hasText: 'Initial text' }).waitFor();
    await idle();
    first.text = performance.now() - start;
    assert.equal((await management()).instances, 0);
    const begin = performance.now();
    await open([path('Library'), path('Orbit')]);
    await tab('Orbit.java').waitFor();
    await surface.filter({ hasText: 'class Orbit' }).waitFor();
    await idle();
    first.javaVisible = performance.now() - begin;
    await ready();
    await idle();
    first.javaReady = performance.now() - begin;
    assert.equal((await management()).instances, 1);
    const report = await inspect('diagnostics');
    first.diagnostics = report.milliseconds;
    assert.equal(report.result.inspectedFiles, count + 2);
    assert.deepEqual(report.result.diagnostics, []);
    assert.equal(await code(), source);
  });
  /** @param {string} name @param {string} completion @param {(iteration:number)=>Promise<Record<string,number>>} action */
  async function repeat(name, completion, action) {
    const run = createTestRun({
      scenario: 'code-' + name,
      parameters: { javaFiles: count + 2, tabs: 3 },
      units: { javaFiles: 'files', tabs: 'tabs' },
      execution: 'native',
      completion,
      environment: app.environment,
      warmup: options.warmup,
      rounds: options.rounds,
      samples: [],
      resources: { released: false },
    });
    runs.push(run);
    await check('code ' + name, async () => {
      for (let iteration = 0; iteration < options.rounds + options.warmup; iteration++) {
        /** @type {import('../../shared/test-report.mjs').TestSample} */
        const sample = { iteration, phase: iteration < options.warmup ? 'warmup' : 'measurement', metrics: {}, assertions: [] };
        run.samples.push(sample);
        try {
          sample.metrics = await action(iteration);
          sample.assertions.push({ name: completion, pass: true });
        } catch (error) {
          sample.error = error instanceof Error ? error.message : String(error);
          sample.assertions.push({ name: completion, pass: false });
          throw error;
        }
      }
    });
  }
  const body = '.code-text-area .cm-line';
  await repeat('tab', '已打开标签按下鼠标至对应文件正文，两种方向均核对全文', async (i) => {
    const notes = i % 2 === 0;
    const target = notes ? 'notes.txt' : 'Orbit.java';
    const text = notes ? 'Initial text' : 'class Orbit';
    const result = await measure(page, { event: 'pointerdown', selector: body, text }, () => tab(target).click());
    assert.equal(await tab(target).getAttribute('aria-selected'), 'true');
    assert.equal(await code(), notes ? text : source);
    return result;
  });
  await tab('notes.txt').click();
  await surface.press('Control+End');
  await repeat('input', '按键至正文增加一个字符，撤销后内容和已保存状态恢复', async () => {
    const text = 'Initial textx';
    const timing = await measure(page, { event: 'keydown', selector: body, text }, () => key('x'));
    assert.equal(await code(), text);
    await key('Control+z');
    await title.filter({ hasText: '已保存' }).waitFor();
    assert.equal(await code(), 'Initial text');
    return timing;
  });
  const palette = page.locator('.code-palette');
  const status = palette.locator('[role=status]').first();
  const selected = '.code-palette-entry[aria-selected=true] strong';
  for (const symbol of [false, true]) {
    const command = symbol ? 'Control+t' : 'Control+p';
    const query = symbol ? '查找项目符号' : '快速打开文件';
    const input = palette.getByRole('combobox', { name: query, exact: true });
    const begin = performance.now();
    await surface.press(command);
    await input.waitFor();
    await status.filter({ hasText: /^1 \/ \d+/ }).waitFor();
    await idle();
    first[symbol ? 'symbolListing' : 'fileListing'] = performance.now() - begin;
    const total = Number((await status.innerText()).split('/')[1]);
    assert.ok(total >= count);
    first[symbol ? 'symbols' : 'files'] = total;
    await key('Escape');
    await palette.waitFor({ state: 'hidden' });
    await repeat(
      symbol ? 'symbols' : 'quick-open',
      symbol ? '已预热的项目符号按名称定位到唯一方法' : '快速打开文件按名称定位到唯一文件',
      async (i) => {
        const target = name(count - 1 - (i % count));
        const expected = symbol ? 'target' + target : target + '.java';
        const opened = await measure(page, { event: 'keydown', selector: '.code-palette', text: '命令', focus: true }, () => key(command));
        assert.equal(await input.inputValue(), symbol ? '#' : '');
        const filtered = await measure(page, { event: 'beforeinput', selector: selected, text: expected }, () =>
          page.keyboard.insertText(expected),
        );
        assert.equal(await page.locator(selected).innerText(), expected);
        assert.equal(await status.innerText(), '1 / 1');
        await key('Escape');
        await palette.waitFor({ state: 'hidden' });
        return { ...filtered, openDom: opened.dom, openFrame: opened.frame, openSettled: opened.settled };
      },
    );
  }
  await surface.press('Control+Shift+f');
  const term = page.getByRole('textbox', { name: '查找项目正文', exact: true });
  await term.waitFor();
  const total = page.locator('.code-search [role=status]').first();
  await repeat('search', '输入查询至首条正文命中，随后核对所有生成文件及结果总数', async (i) => {
    const text = i % 2 ? 'markerJanuary' : 'markerFebruary';
    await term.press('Control+a');
    const found = await measure(page, { event: 'beforeinput', selector: '.code-hit mark', text }, () => page.keyboard.insertText(text));
    await total.filter({ hasText: new RegExp('^' + count + ' 处，' + count + ' 份文件 · 已查 ') }).waitFor();
    assert.equal(await page.locator('.code-hit mark').first().innerText(), text);
    assert.equal(await page.locator('.code-search [role=alert],.code-search details').count(), 0);
    return found;
  });
  await term.press('Escape');
  await term.waitFor({ state: 'hidden' });
  await tab('Orbit.java').click();
  await ready();
  async function atValue() {
    await surface.press('Control+Home');
    await key('ArrowDown');
    await key('End');
    for (let i = line.length; i > line.indexOf('value') + 3; i--) await key('ArrowLeft');
    await title.filter({ hasText: '行 2，列 ' + (line.indexOf('value') + 4) }).waitFor();
  }
  await atValue();
  await repeat('completion', 'Ctrl+空格至真实 Java 候选出现，退出后保留原文', async () => {
    const result = await measure(page, { event: 'keydown', selector: '.cm-tooltip-autocomplete .cm-completionLabel', text: 'value' }, () =>
      key('Control+Space'),
    );
    assert.match(await page.locator('.cm-tooltip-autocomplete li[aria-selected=true]').innerText(), /value/);
    await key('Escape');
    await page.locator('.cm-tooltip-autocomplete').waitFor({ state: 'hidden' });
    assert.equal(await code(), source);
    return result;
  });
  await repeat('declaration', 'F12 至声明源码与选区就绪，后退返回原调用', async () => {
    const column = library.split('\r\n')[1]?.indexOf('value');
    assert.ok(column);
    const result = await measure(page, { event: 'keydown', selector: '.code-editor-status', text: '行 2，列 ' + (column + 1) }, () =>
      key('F12'),
    );
    assert.equal(await code(), library);
    await key('Alt+ArrowLeft');
    await surface.filter({ hasText: 'class Orbit' }).waitFor();
    assert.equal(await code(), source);
    await idle();
    return result;
  });
  await atValue();
  const token = await point(page, 'value');
  await repeat('hover', '鼠标移入方法至悬停签名显示，另记同位置 JDT 查询往返', async () => {
    await page.mouse.move(4, 4);
    await page.locator('.cm-tooltip-hover').waitFor({ state: 'detached' });
    const visible = await measure(page, { event: 'mousemove', selector: '.code-symbol-help', text: 'Library.value()' }, () =>
      page.mouse.move(token.x, token.y),
    );
    const hover = await inspect('hover');
    assert.equal(hover.result.binding.type, 'java.lang.String');
    assert.equal(hover.result.binding.name, 'value');
    assert.deepEqual(hover.result.locations, []);
    return { ...visible, query: hover.milliseconds };
  });
  await page.mouse.move(4, 4);
  await page.locator('.cm-tooltip-hover').waitFor({ state: 'detached' });
  await repeat('diagnostic', '输入一个字符至当前稿中错误方法名被标出，撤销后诊断及正文恢复', async () => {
    const result = await measure(page, { event: 'keydown', selector: '.code-diagnostic-error', text: 'valxue' }, () => key('x'));
    assert.equal(await code(), source.replace('value', 'valxue'));
    await ready();
    assert.match(await title.innerText(), /1 个错误/);
    assert.equal(await page.locator('.mod-tab.active .code-error').innerText(), '1');
    assert.equal(await page.locator('.cm-lineNumbers .code-line-error').innerText(), '2');
    assert.equal(await page.locator('.code-diagnostic-rail .code-error').count(), 1);
    await key('Control+z');
    await page.locator('.code-diagnostic-error').waitFor({ state: 'detached' });
    await ready();
    assert.equal(await code(), source);
    assert.match(await title.innerText(), /已保存/);
    assert.equal(await page.locator('.mod-tab .code-error,.code-line-error,.code-diagnostic-rail .code-error').count(), 0);
    return result;
  });
  await check('closing leaves original bytes, no Java project and no JVM', async () => {
    await page.locator('.titlebar').getByRole('button', { name: '关闭', exact: true }).click();
    await until(() => page.isClosed(), 'measured code window release');
    await until(async () => {
      const state = await management();
      return state.instances === 0 && state.projects === 0;
    }, 'measured Java release');
    assert.equal(await readFile(fixture.notes, 'utf8'), 'Initial text');
    assert.equal(await readFile(path('Orbit'), 'utf8'), source);
    assert.equal(await readFile(path('Library'), 'utf8'), library);
  });
  return { first };
}
