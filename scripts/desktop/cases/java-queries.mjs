import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { javaTool } from '../../java-analysis/runtime.mjs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { until } from '../runtime.mjs';
import { summarize } from '../../shared/sample-statistics.mjs';

/** @param {import('./registry.mjs').DesktopCase} context */
export async function javaQueries(
  context,
  actions = /** @type {((entry:{app:Awaited<ReturnType<import('./registry.mjs').DesktopCase['launch']>>,page:import('playwright').Page,file:string,manifest:{sessionId:string,modRoot:string}})=>Promise<Record<string,unknown>>) | undefined} */ (
    undefined
  ),
) {
  const { fixture, check, options, artifacts } = context;
  if (!options.game) throw Error('Java queries require --game for the real Java 17 runtime');
  const source =
    '// 星🪐\r\nimport pkg.Imported;\r\nclass Orbit { Object run(){return Library.value();} int binary(){return catalog.Archive.choose(42);} }\r';
  const file = join(fixture.mod, 'src/Orbit.java'),
    libraryRoot = join(fixture.game, 'mods/library'),
    library = join(libraryRoot, 'src/Library.java');
  await mkdir(join(fixture.mod, 'src'), { recursive: true });
  await mkdir(join(libraryRoot, 'src'), { recursive: true });
  await writeFile(file, source);
  await writeFile(join(libraryRoot, 'mod_info.json'), '{"id":"library","name":"Library","version":"1","jars":["catalog.jar"]}');
  const fixtureClasses = join(fixture.game, 'binary-classes');
  const fixtureSource = join(fixture.game, 'Archive.java');
  await mkdir(fixtureClasses);
  await writeFile(
    fixtureSource,
    'package catalog; public class Archive { public static int choose(String n){return 0;} public static int choose(int n){return Helper.resolve(n);} } class Helper {static int resolve(int n){return n+1;}}',
  );
  await promisify(execFile)(javaTool('javac'), ['--release', '17', '-d', fixtureClasses, fixtureSource]);
  await promisify(execFile)(javaTool('jar'), ['cf', join(libraryRoot, 'catalog.jar'), '-C', fixtureClasses, '.']);
  await writeFile(library, 'public class Library { public static String value(){return "fixture";} }');
  await mkdir(join(libraryRoot, 'src/pkg'), { recursive: true });
  await writeFile(join(libraryRoot, 'src/pkg/Imported.java'), 'package pkg; public class Imported {}');
  const app = await context.launch();
  await app.main.evaluate(async (game) => {
    const invoke = Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke;
    const settings = await invoke('read_settings');
    await invoke('save_settings', { payload: { settings: { ...settings.value, starsectorRoot: game, javaExecutable: null } } });
  }, options.game);
  /** @param {import('playwright').Page} page @param {Record<string,unknown>} action */
  const action = (page, action) =>
    page.evaluate(async (action) => {
      try {
        return await Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('java_editor', { action });
      } catch (error) {
        throw Error(JSON.stringify(error), { cause: error });
      }
    }, action);
  /** @param {string} root */
  const open = (root) =>
    app.main.evaluate(
      ({ root, game }) =>
        Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('open_project_session', { payload: { modRoot: root, starsectorRoot: game } }),
      { root, game: options.game },
    );
  const manifest = await open(fixture.mod),
    reference = await open(libraryRoot);
  const installation = await app.main.evaluate(() =>
    Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
      action: { kind: 'download' },
      operationKey: crypto.randomUUID(),
    }),
  );
  assert.equal(installation.installation, 'installed', installation.error ?? 'Java component installed');
  /** @param {string[]} ids */
  const references = (ids) =>
    app.main.evaluate(
      ({ sessionIds, order }) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('set_reference_sources', { sessionIds, order }),
      { sessionIds: ids, order: [reference.sessionId, manifest.sessionId] },
    );
  await references([reference.sessionId]);
  const opening = app.main.evaluate(
    (input) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('open_code_editor', { input, key: crypto.randomUUID() }),
    { ...manifest, files: [{ path: file }] },
  );
  /** @type {import('playwright').Page | undefined} */
  let editor;
  await until(() => {
    editor = app.context.pages().find((page) => page !== app.main);
    return Boolean(editor);
  }, 'Java code editor created');
  await opening;
  const page = editor;
  assert.ok(page);
  const surface = page.getByRole('textbox', { name: '文件内容' });
  await check('real Java startup and five editor projections', async () => {
    await until(
      async () => /Java 分析就绪|Java 分析失败/.test(await page.locator('footer').innerText()),
      'Java editor startup result',
      60000,
    );
    const status = await page.locator('footer').innerText();
    if (!status.includes('Java 分析就绪')) {
      await page.screenshot({ path: join(artifacts, 'java-startup.png') });
      const error = await page.evaluate(async () => {
        try {
          await Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('java_editor', { action: { kind: 'start' } });
          return null;
        } catch (error) {
          return error;
        }
      });
      const java = await app.main.evaluate(
        (sessionId) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('java_analysis_context', { sessionId, gameRoot: null }),
        manifest.sessionId,
      );
      assert.fail(status + '\n' + JSON.stringify({ java, error }));
    }
    await page.getByRole('button', { name: '展开大纲', exact: true }).click();
    await page.getByRole('button', { name: 'run', exact: true }).waitFor();
    const hover = await action(page, { kind: 'inspect', file, offset: source.indexOf('value'), purpose: 'hover' });
    assert.equal(hover.result.binding.type, 'java.lang.String');
    assert.deepEqual(hover.result.locations, []);
    const declaration = await action(page, { kind: 'inspect', file, offset: source.indexOf('value'), purpose: 'declaration' });
    assert.equal(declaration.result.locations.length, 1);
    await surface.press('Control+f');
    await page.getByRole('textbox', { name: '查找', exact: true }).fill('value');
    await page.getByRole('textbox', { name: '查找', exact: true }).press('Enter');
    await page.getByRole('textbox', { name: '查找', exact: true }).press('Escape');
    const point = await page.evaluate(() => {
      const { document, NodeFilter } = globalThis;
      const walker = document.createTreeWalker(/** @type {HTMLElement} */ (document.querySelector('.cm-content')), NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const index = String(node.textContent).indexOf('value');
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index + 1);
        range.setEnd(node, index + 2);
        const rect = range.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      }
      throw Error('Expected fixture method token');
    });
    await page.mouse.move(point.x, point.y);
    await page.locator('.cm-tooltip').filter({ hasText: 'java.lang.String' }).waitFor();
    await page.mouse.click(point.x, point.y);
    await page.getByRole('button', { name: 'Java 操作', exact: true }).click();
    await page.getByRole('button', { name: '查找引用', exact: true }).click();
    await page.getByRole('region', { name: '诊断与引用' }).waitFor();
    await page.locator('.code-java-tools').waitFor({ state: 'hidden' });
    assert.ok(await surface.evaluate((node) => node === node.ownerDocument.activeElement));
    const bounds = await surface.boundingBox();
    assert.ok(bounds);
    await surface.click({ position: { x: point.x - bounds.x, y: point.y - bounds.y }, modifiers: ['Control'] });
    await page.getByRole('tab', { name: /引用，只读/ }).waitFor();
    assert.equal(await surface.getAttribute('contenteditable'), 'false');
    await page.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
    const imported = await action(page, { kind: 'inspect', file, offset: source.indexOf('Imported'), purpose: 'declaration' });
    assert.ok(imported.result.locations[0].file.endsWith('Imported.java'));
    await surface.press('Control+Home');
    const importPoint = await surface.evaluate((element) => {
      const doc = element.ownerDocument,
        walker = doc.createTreeWalker(element, 4),
        bounds = element.getBoundingClientRect();
      let node;
      while ((node = walker.nextNode())) {
        const index = (node.textContent ?? '').indexOf('Imported');
        if (index < 0) continue;
        const range = doc.createRange();
        range.setStart(node, index + 1);
        range.setEnd(node, index + 2);
        const rect = range.getBoundingClientRect();
        return { x: rect.x - bounds.x + rect.width / 2, y: rect.y - bounds.y + rect.height / 2 };
      }
      throw Error('Expected imported source type');
    });
    await surface.click({ position: importPoint, modifiers: ['Control'] });
    await page.getByRole('tab').filter({ hasText: 'Imported.java' }).waitFor();
    assert.equal(await surface.getAttribute('contenteditable'), 'false');
    await page.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  });
  await check('automatic reference removal and restoration updates the existing project', async () => {
    await references([]);
    await until(
      async () =>
        (await action(page, { kind: 'inspect', file, offset: 0, purpose: 'document' })).result.diagnostics.some(
          /** @param {{severity:string}} entry */ (entry) => entry.severity === 'error',
        ),
      'missing reference diagnostic',
    );
    await references([reference.sessionId]);
    const restored = await action(page, { kind: 'inspect', file, offset: source.indexOf('value'), purpose: 'hover' });
    assert.equal(restored.result.binding.type, 'java.lang.String');
  });
  await check('F12 opens the selected archive overload and continues through read-only navigation history', async () => {
    /** @param {string} name */
    const jump = async (name) => {
      await surface.press('Control+f');
      const search = page.getByRole('textbox', { name: '查找', exact: true });
      await search.fill(name);
      await search.press('Enter');
      await search.press('Escape');
      await surface.press('F12');
    };
    const selected = page.getByRole('navigation', { name: '已打开文件' }).getByRole('tab', { selected: true });
    await jump('choose');
    await until(async () => (await selected.innerText()).includes('Archive.java'), 'archive declaration');
    assert.match(await selected.innerText(), /反编译，只读/);
    assert.match(await page.locator('.code-editor-header .code-readonly').innerText(), /catalog\.jar/);
    await jump('resolve');
    await until(async () => (await selected.innerText()).includes('Helper.java'), 'chained archive declaration');
    await page.screenshot({ path: join(artifacts, 'archive-navigation.png') });
    await surface.press('Alt+ArrowLeft');
    await until(async () => (await selected.innerText()).includes('Archive.java'), 'first back');
    await surface.press('Alt+ArrowLeft');
    await until(async () => (await selected.innerText()).includes('Orbit.java'), 'second back');
    await surface.press('Alt+ArrowRight');
    await until(async () => (await selected.innerText()).includes('Archive.java'), 'forward');
    await page.getByRole('tab').filter({ hasText: 'Orbit.java' }).click();
  });
  const editing = actions ? await actions({ app, page, file, manifest }) : {};
  const samples = /** @type {number[]} */ ([]),
    bytes = /** @type {number[]} */ ([]);
  await check('typing, queued source queries, signatures and rename use the current draft', async () => {
    await surface.fill(source.replace('Object run()', 'String run()'));
    await until(
      async () => (await action(page, { kind: 'inspect', file, offset: 0, purpose: 'source' })).result.source.includes('String run()'),
      'debounced draft submitted',
    );
    for (let index = 0; index < 30; index++) {
      const began = performance.now(),
        result = await action(page, { kind: 'inspect', file, offset: source.indexOf('value'), purpose: 'hover' });
      samples.push(performance.now() - began);
      bytes.push(Buffer.byteLength(JSON.stringify(result)));
    }
    const moved = join(fixture.mod, 'src/Moved.java');
    await rename(file, moved);
    await page.getByRole('button', { name: '保留修改并继续', exact: true }).click();
    await page.getByRole('tab').filter({ hasText: 'Moved.java' }).waitFor();
    await until(async () => {
      try {
        return (await action(page, { kind: 'inspect', file: moved, offset: 0, purpose: 'source' })).result.source.includes('String run()');
      } catch (error) {
        if (String(error).includes('engine.source_unavailable')) return false;
        throw error;
      }
    }, 'renamed draft submitted');
    await page.screenshot({ path: join(artifacts, 'java-native.png') });
  });
  await page.getByTitle('关闭', { exact: true }).click();
  await page.getByRole('button', { name: '放弃修改并关闭', exact: true }).click();
  await check('last Java window releases the shared JVM', async () => {
    await until(() => page.isClosed(), 'Java editor destroyed');
    await until(async () => {
      const state = await app.main.evaluate(() =>
        Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
          action: { kind: 'refresh' },
          operationKey: crypto.randomUUID(),
        }),
      );
      return state.instances === 0 && state.projects === 0;
    }, 'Java projects and JVM released');
  });
  return { hoverRoundtrip: summarize(samples), responseBytes: summarize(bytes), samples, bytes, references: 1, rawUtf16: true, editing };
}
