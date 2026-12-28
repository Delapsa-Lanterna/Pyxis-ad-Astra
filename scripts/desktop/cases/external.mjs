import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertExternalExecutable, invoke, privateEnvironment } from '../../external/process.mjs';
import { transfer } from '../../external/transport.mjs';
import { invoke as api, stores } from '../config.mjs';
import { openMod, until, waitFor } from '../runtime.mjs';
import { commodityText, sampleInfo } from '../sample.mjs';
import { externalClient } from './external-client.mjs';
import { copyPrompt } from './external-prompt.mjs';

/** @param {import('playwright').Locator} field @param {string} text @param {()=>Promise<void>} rejected */
async function protect(field, text, rejected) {
  const keyboard = field.page().keyboard;
  await field.fill(text);
  await keyboard.press('End');
  await keyboard.press('Shift+ArrowLeft');
  const snapshot = () =>
    field.evaluate((node) => {
      const doc = node.ownerDocument;
      const selection = doc.getSelection();
      const input = node instanceof globalThis.HTMLTextAreaElement;
      const value = input ? node.value : node.textContent;
      return {
        focus: doc.activeElement === node,
        value,
        selected: input ? node.value.slice(node.selectionStart, node.selectionEnd) : selection?.toString(),
        start: input ? node.selectionStart : selection?.anchorOffset,
        end: input ? node.selectionEnd : selection?.focusOffset,
        direction: input ? node.selectionDirection : selection?.direction,
      };
    });
  const pending = await snapshot();
  assert.equal(pending.focus, true);
  assert.equal(pending.value, text);
  assert.equal(pending.selected, text.at(-1));
  await rejected();
  assert.deepEqual(await snapshot(), pending);
  // Use the keyboard directly so a missing focus cannot be repaired by the driver.
  await keyboard.type('X');
  const resumed = await snapshot();
  assert.equal(resumed.value, text.slice(0, -1) + 'X');
  assert.equal(resumed.focus, true);
}

/** @param {Awaited<ReturnType<import('./registry.mjs').DesktopCase['launch']>>} app @param {{modRoot:string,sessionId:string}} manifest @param {string} path */
async function openNotes(app, { sessionId, modRoot }, path) {
  const existing = new Set(app.context.pages());
  const payload = {
    identity: { type: 'text-editor', sessionId, modRoot, path },
    title: '文本编辑器',
    input: { kind: 'text-editor', location: { contextLabel: null, contextSeverity: null, message: null, line: null, column: null } },
    width: 1040,
    height: 760,
    minWidth: 780,
    minHeight: 520,
  };
  await app.main.evaluate((payload) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('request_window', { payload }), payload);
  const target = () => app.context.pages().find((page) => !existing.has(page) && page.url().startsWith('http://tauri.localhost'));
  await until(target, 'managed notes editor');
  const child = target();
  assert.ok(child);
  await child.locator('.text-editor-body[aria-busy="false"]').waitFor();
  return child;
}

/** @param {import('playwright').Page} main @param {'撤销'|'重做'} name @param {readonly string[]} counts */
async function replayChange(main, name, counts) {
  const history = main.locator('.file-history-page');
  const summary = history.locator('.file-history-summary-value');
  await history.getByRole('button', { name, exact: true }).click();
  const dialog = main.getByRole('dialog').filter({ hasText: name + '这次文件操作' });
  await dialog.getByRole('button', { name, exact: true }).click();
  await until(async () => (await summary.allTextContents()).join() === counts.join(), name + ' history moved');
}

/** @param {import('playwright').Page} main @param {string} table */
async function replay(main, table) {
  await main.locator('.mod-navigation-button').filter({ hasText: '文件历史' }).click();
  const history = main.locator('.file-history-page');
  const summary = history.locator('.file-history-summary-value');
  const entries = history.locator('.file-history-entry');
  await entries.nth(1).waitFor();
  assert.deepEqual(await summary.allTextContents(), ['2', '0', '2']);
  assert.deepEqual(await entries.locator('.file-history-entry-main-value').allTextContents(), ['应用外部修改', '应用外部修改']);
  const paths = await entries.locator('.file-history-change-list-key').allTextContents();
  assert.equal(paths.length, 2);
  for (const path of paths) assert.match(path, /[\\/]data[\\/]campaign[\\/]commodities\.csv$/);
  for (const [name, value, counts] of /** @type {const} */ ([
    ['撤销', 'From CLI', ['1', '1', '2']],
    ['重做', 'From MCP', ['2', '0', '2']],
  ])) {
    await replayChange(main, name, counts);
    assert.equal(await readFile(table, 'utf8'), commodityText([value, 'Second']));
  }
  await main.locator('.mod-navigation-button').filter({ hasText: '贸易商品' }).click();
}

/** @param {Awaited<ReturnType<import('./registry.mjs').DesktopCase['launch']>>} app @param {{modRoot:string,sessionId:string}} manifest @param {string} path */
async function openCode(app, { sessionId, modRoot }, path) {
  const entries = await app.main.evaluate(
    (input) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('open_code_editor', { key: crypto.randomUUID(), input }),
    { sessionId, modRoot, files: [{ path }] },
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0].diagnostic, null);
  const pages = app.context.pages().filter((page) => page !== app.main);
  for (const page of pages) if (await page.locator('.code-editor').count()) return page;
  throw Error('Missing code editor after file delivery');
}

/** @param {import('playwright').Page} text @param {import('playwright').Page} code @param {string} path @param {string} content @param {boolean} [deleted] */
async function editorState(text, code, path, content, deleted = false) {
  for (const [page, kind] of /** @type {const} */ ([
    [text, 'text'],
    [code, 'code'],
  ])) {
    const status = page.locator('.' + kind + '-editor-status');
    const title = page.locator('.' + kind + '-editor-path');
    const lines = page.getByRole('textbox', { name: '文件内容', exact: true }).locator('.cm-line');
    await until(
      async () =>
        (await title.getAttribute('title'))?.endsWith(basename(path)) &&
        (await status.innerText()).includes(deleted ? '磁盘上找不到文件' : '已保存') &&
        (await lines.allTextContents()).join('\n') === content,
      kind + ' editor reflects ' + path + (deleted ? ' deletion' : ' contents'),
    );
    if (deleted) assert.doesNotMatch(await status.innerText(), /已保存/);
  }
}

/** @param {import('playwright').Page} main @param {(changed:boolean)=>Promise<void>} verify @param {RegExp} expected */
async function checkHistory(main, verify, expected) {
  await main.locator('.mod-navigation-button').filter({ hasText: '文件历史' }).click();
  const panel = main.locator('.file-history-page');
  const entries = panel.locator('.file-history-entry');
  await entries.nth(2).waitFor();
  assert.deepEqual(await panel.locator('.file-history-summary-value').allTextContents(), ['3', '0', '3']);
  assert.match((await entries.first().locator('.file-history-change-list-key').allTextContents()).join('\n'), expected);
  await verify(true);
  for (const name of /** @type {const} */ (['撤销', '重做', '撤销'])) {
    const changed = name === '重做';
    await replayChange(main, name, changed ? ['3', '0', '3'] : ['2', '1', '3']);
    await verify(changed);
  }
  await main.locator('.mod-navigation-button').filter({ hasText: '贸易商品' }).click();
}

/** @param {string} root @param {string} id */
async function prepareMod(root, id) {
  await mkdir(join(root, 'data/campaign'), { recursive: true });
  await writeFile(join(root, 'mod_info.json'), JSON.stringify({ ...sampleInfo, id }), { flag: 'wx' });
  await writeFile(join(root, 'data/campaign/commodities.csv'), commodityText(), { flag: 'wx' });
}

/** @param {import('./registry.mjs').DesktopCase} context */
export async function external({ launch, close, fixture, options, check }) {
  const { game, mod, table, notes } = fixture;
  await assertExternalExecutable(options.exe);
  assert.equal(fixture.source, 'generated');
  const ship = join(mod, 'data/hulls/base.ship');
  const renamed = join(dirname(ship), 'fresh.ship');
  const original = JSON.stringify({ hullId: 'base', hullName: 'Base', width: 4 });
  await writeFile(ship, original, { flag: 'wx' });
  const other = join(dirname(mod), 'other');
  await prepareMod(other, 'other');
  const cwd = dirname(game);
  const { env } = await privateEnvironment(cwd);
  const local = env.LOCALAPPDATA;
  assert.equal(local, join(cwd, 'local'));
  const child = { exe: options.exe, cwd, env };
  const client = externalClient(child, fixture);
  const app = await launch(local);
  const { main } = app;
  // Only the desktop publication path can deliver this change when file watching is off.
  await main.evaluate(stores + '.get("settings").setWatchFileChanges(false);' + stores + '.get("settings").setEditMode("plain")');
  await waitFor(main, '(async()=>!(await ' + api + '("read_settings")).value.watchFileChanges)()');
  const manifest = await openMod(main, mod, game, 'commodities');
  const name = main.locator('[data-row-key] [data-column-key="name"] .csv-cell-frame').first();
  /** @param {string} expected */
  async function visible(expected) {
    await name.getByText(expected, { exact: true }).waitFor();
    await waitFor(main, '!' + stores + '.get("project-sync").isWaiting(window.__desktopTarget.modRoot)');
  }
  await visible('First');
  await check('Workspace menu copies a runnable proposal-only MCP command to a private clipboard', async () => {
    const { command, args } = await copyPrompt(main, options.exe, mod);
    const copied = { ...child, exe: command };
    for (const protocol of ['cli', 'mcp']) assert.match(await invoke(copied, [protocol, '--help']), /--project/);
    args[2] = mod;
    await externalClient(copied, fixture).inspect([...args, '--context', 'desktop'], 'First');
  });
  const history = (target = manifest) =>
    main.evaluate(
      ({ sessionId, modRoot }) =>
        Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('query_file_history', { payload: { sessionId, modRoot } }),
      { sessionId: target.sessionId, modRoot: target.modRoot },
    );
  for (const mode of /** @type {const} */ (['notifications/cancelled', 'EOF'])) {
    await check('MCP ' + mode + ' during desktop approval leaves the file, history and editable table intact', async () => {
      const previous = await history();
      await client.interrupt(main, mode);
      assert.deepEqual(await history(), previous);
      await visible('First');
      await name.dblclick();
      const input = main.locator('.csv-cell-text-input');
      assert.equal(await input.inputValue(), 'First');
      assert.equal(await input.evaluate((node) => node.ownerDocument.activeElement === node), true);
      await main.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
    });
  }
  await check('CLI reviews, publishes and verifies a change visible in the open desktop table', async () => {
    await client.cli('First', 'From CLI', 'desktop');
    await visible('From CLI');
    // The desktop owns the publication. Its journal lives with its CLI and MCP peers.
    const recovery = join(local, 'com.delapsa-lanterna.pyxis-ad-astra', 'recovery');
    assert.deepEqual(await readdir(recovery), []);
  });
  await check('CLI preserves uncommitted CSV text, selection and focus while reading the saved version', async () => {
    await name.dblclick();
    const input = main.locator('.csv-cell-text-input');
    await protect(input, 'Main draft', () => client.cli('From CLI', 'Blocked CLI', 'dirty'));
    await main.keyboard.press('Escape');
    await input.waitFor({ state: 'detached' });
    await visible('From CLI');
  });
  await check('A new MCP process publishes the proposal from the previous process and the main window refreshes', async () => {
    await client.mcp('From CLI', 'From MCP');
    await visible('From MCP');
  });
  await check('Desktop history shows both writes and replays the latest one', async () => {
    await replay(main, table);
    await visible('From MCP');
  });
  await check('An explicit deletion needs a separate launch grant in both CLI and MCP', async () => {
    const previous = await history();
    await client.removeNotes(false);
    assert.deepEqual(await history(), previous);
    await visible('From MCP');
  });
  const editor = await openNotes(app, manifest, notes);
  const spec = await openNotes(app, manifest, ship);
  for (const watch of [false, true]) {
    if (watch) {
      await main.evaluate(stores + '.get("settings").setWatchFileChanges(true)');
      await waitFor(main, '(async()=> (await ' + api + '("read_settings")).value.watchFileChanges)()');
    }
    await check('Text and code editors follow authorized deletion, undo and redo with watching ' + watch, async () => {
      const code = await openCode(app, manifest, notes);
      await editorState(editor, code, notes, 'Initial text');
      await client.removeNotes(true);
      await checkHistory(
        main,
        async (deleted) => {
          if (deleted) await assert.rejects(readFile(notes), { code: 'ENOENT' });
          else assert.equal(await readFile(notes, 'utf8'), 'Initial text');
          await editorState(editor, code, notes, 'Initial text', deleted);
        },
        /[\\/]notes\.txt$/,
      );
      await visible('From MCP');
    });
    await check('Both editors follow a structured ship rename and its history with watching ' + watch, async () => {
      const code = await openCode(app, manifest, ship);
      await editorState(spec, code, ship, original);
      await client.renameShip();
      await checkHistory(
        main,
        async (changed) => {
          const selected = changed ? renamed : ship;
          const content = changed ? original.replace('"base"', '"fresh"') : original;
          await assert.rejects(readFile(changed ? ship : renamed), { code: 'ENOENT' });
          assert.equal(await readFile(selected, 'utf8'), content);
          await editorState(spec, code, selected, content);
        },
        /[\\/](?:base|fresh)\.ship/,
      );
      await visible('From MCP');
    });
  }
  await check('A dirty child protects its own file and allows unrelated publication without disturbing focus', async () => {
    await editor.bringToFront();
    const body = editor.getByRole('textbox', { name: '文件内容', exact: true });
    await protect(body, 'Child draft', async () => {
      await client.removeNotes(true, true);
      await client.mcp('From MCP', 'Unrelated');
      await visible('Unrelated');
      assert.equal(await readFile(notes, 'utf8'), 'Initial text');
    });
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.locator('.text-editor-status').filter({ hasText: '已保存' }).waitFor();
    assert.equal(await readFile(notes, 'utf8'), 'Child drafX');
    await client.disk('Unrelated');
  });
  await check('Two projects can commit independently and one watch event survives a paused approval', async () => {
    await openMod(main, other, game, 'commodities');
    await visible('First');
    await client.concurrent(main, other);
    await visible('Second project');
  });
  await check('A full-size CLI plan can be inspected and applied by MCP in a live desktop project', async () => {
    await transfer((args, options) => invoke(child, args, options), other, true);
    await visible('Second project');
  });
  await main.evaluate(stores + '.get("settings").setWatchFileChanges(false)');
  await waitFor(main, '(async()=>!(await ' + api + '("read_settings")).value.watchFileChanges)()');
  const nested = join(mod, 'nested');
  const nestedNotes = join(nested, 'notes.txt');
  const saved = 'Nested saved';
  const published = 'From nested MCP';
  await prepareMod(nested, 'nested');
  await writeFile(nestedNotes, saved, { flag: 'wx' });
  const nestedManifest = await openMod(main, nested, game, 'commodities');
  await visible('First');
  const parentText = await openNotes(app, manifest, nestedNotes);
  const parentCode = await openCode(app, manifest, nestedNotes);
  await editorState(parentText, parentCode, nestedNotes, saved);
  const parentHistory = await history();
  const nestedHistory = await history(nestedManifest);
  const body = parentCode.getByRole('textbox', { name: '文件内容', exact: true });
  await check('A parent code draft blocks the nested project from writing the same file through MCP', async () => {
    await parentCode.bringToFront();
    await protect(body, 'Parent draft', async () => {
      await parentCode.locator('.code-editor-status').filter({ hasText: '未保存' }).waitFor();
      await client.editNestedNotes(nested, saved, published, true);
      assert.deepEqual(await history(), parentHistory);
      assert.deepEqual(await history(nestedManifest), nestedHistory);
    });
  });
  await check('Both clean parent editors receive the nested MCP write with file watching off', async () => {
    await body.fill(saved);
    await editorState(parentText, parentCode, nestedNotes, saved);
    await client.editNestedNotes(nested, saved, published, false);
    await editorState(parentText, parentCode, nestedNotes, published);
    assert.deepEqual(await history(), parentHistory);
    const updated = await history(nestedManifest);
    assert.equal(updated.revision, nestedHistory.revision + 1);
    assert.equal(updated.undoStack.length, 1);
    assert.equal(updated.redoStack.length, 0);
    assert.equal(updated.undoStack[0].paths.length, 1);
    assert.match(updated.undoStack[0].paths[0], /[\\/]nested[\\/]notes\.txt$/);
    assert.equal(await readFile(notes, 'utf8'), 'Child drafX');
  });
  await check('Normal desktop shutdown releases the project for independent CLI and MCP processes', async () => {
    await close(app);
    assert.ok(app.environment.nativeDesktop.released);
    await client.cli('Unrelated', 'Independent', 'independent');
    await client.inspect(['mcp', '--project', mod], 'Independent');
    assert.equal(await readFile(notes, 'utf8'), 'Child drafX');
  });
  return { environment: app.environment, sample: { source: fixture.source, rows: 2 }, clipboard: 'isolated WebView receiver' };
}
