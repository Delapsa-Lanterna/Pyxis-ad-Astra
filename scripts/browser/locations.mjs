import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fileHash } from '../shared/test-output.mjs';
import { checkLocation, runBrowser, waitForEditorPanel, waitForLocation } from './runtime.mjs';
import { demoBase } from './build.mjs';
import { serve } from './serve.mjs';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:1461/' },
    output: { type: 'string' },
    production: { type: 'boolean' },
    section: { type: 'string', default: 'all' },
  },
});
const server = values.production
  ? await serve({ production: true, directory: 'node_modules/.cache/browser/demo-builds', base: demoBase, demo: true })
  : null;
const url = server ? server.url + demoBase : values.url;
const base = new URL(url.endsWith('/') ? url : url + '/');
await runBrowser('preview', values, async ({ newPage, artifacts }) => {
  const initial = await newPage(base.href);
  let page = initial.page;
  const checks = /** @type {import('../shared/test-report.mjs').TestCheck[]} */ ([]);
  const errors = /** @type {string[]} */ ([]);
  /** @param {string} name @param {() => Promise<void>} work */
  async function check(name, work) {
    // Each independent location gets a fresh renderer. Reload and history checks retain their page.
    await checkLocation(
      { checks, errors },
      name,
      async () => {
        page = await initial.context.newPage();
        await work();
      },
      () => page.screenshot({ path: artifacts + '/failure-' + checks.length + '.png' }),
    );
    console.log((checks.at(-1)?.pass ? '' : 'FAILED: ') + name);
    try {
      await page.close();
    } catch (error) {
      errors.push(name + ' page release: ' + String(error));
    }
  }
  /** @param {Record<string, string>} parameters */
  async function open(parameters) {
    const target = new URL(base);
    target.search = new URLSearchParams(parameters).toString();
    await page.goto(target.href);
    await waitForLocation(page);
  }
  const tablePages = await page.evaluate(() => {
    const entries = /** @type {{id: string}[]} */ (Reflect.get(globalThis, 'browserWorkspaceEntries'));
    return entries.filter(({ id }) => id.startsWith('navigation-table:')).map(({ id }) => id.slice('navigation-table:'.length));
  });
  if (values.production) {
    assert.match(await page.locator('.workbench-identity output').innerText(), /修改.*刷新.*恢复样本/);
    await page.getByRole('group', { name: '演示外观' }).getByRole('switch', { name: '主题明暗' }).waitFor();
  }
  const inventory = await page.evaluate(() => {
    const workspace = Reflect.get(globalThis, 'browserWorkspace');
    return workspace.projects.map(
      (
        /** @type {{manifest:{modInfo:{id:string},modRoot:string},tables:Map<string,{header:string[],rows:{rowKey:string,data:Record<string,string>}[]}>,entities:Map<string,{kind:string,id:string,target:{write:{relPath:string}}}>}} */ project,
      ) => ({
        id: String(project.manifest.modInfo.id),
        root: project.manifest.modRoot,
        tables: [...project.tables].map(([table, data]) => ({
          table,
          rows: data.rows.map((row) => ({ key: row.rowKey, data: row.data })),
          header: data.header,
        })),
        entities: [...project.entities.values()].map((entity) => ({ kind: entity.kind, id: entity.id, path: entity.target.write.relPath })),
      }),
    );
  });
  await page.close();
  for (const view of ['settings', 'about', 'workspace'])
    await check('global ' + view, async () => {
      await open({ view });
      if (view === 'workspace')
        await page.frameLocator('iframe[data-window="main"]').getByRole('button', { name: '进入编辑' }).first().waitFor();
      else
        await page
          .frameLocator('iframe[data-window="main"]')
          .getByRole('heading', { name: view === 'settings' ? '设置' : '关于', exact: true })
          .waitFor();
    });
  const main = () => page.frameLocator('iframe[data-window="main"]');
  if (values.section === 'all')
    for (const project of inventory) {
      await check(project.id + ' misc file corvusSpawnpoints', async () => {
        await open({ view: 'json', mod: project.id, page: 'misc-config', id: 'corvusSpawnpoints' });
        await main().locator('[data-entity-id="corvusSpawnpoints"].active').waitFor();
      });
      for (const target of [
        { view: 'mod-overview' },
        { view: 'file-history' },
        { view: 'files' },
        ...tablePages.map((table) => ({ view: 'table', table })),
        ...['mod-info', 'factions', 'mission', 'variants', 'skins', 'misc-config']
          .filter((entry) => entry !== 'mod-info' || project.id !== 'starsector-core')
          .map((entry) => ({ view: 'json', page: entry })),
        { view: 'code' },
      ]) {
        await check(project.id + ' ' + JSON.stringify(target), async () => {
          await open({ mod: project.id, ...target });
          if (target.view === 'code') await page.frameLocator('iframe[data-window^="window-"]').locator('.code-editor').waitFor();
          else {
            const state = await page.locator('iframe[data-window="main"]').evaluate((frame) => {
              const document = /** @type {HTMLIFrameElement} */ (frame).contentDocument;
              return Boolean(document?.querySelector('.page-title, .json-entity-list-header-title, [role=grid], .file-browser-page'));
            });
            assert.equal(state, true);
          }
        });
      }
    }
  const polaris = inventory.find((/** @type {{id:string}} */ project) => project.id === 'Polaris_Prime');
  assert.ok(polaris);
  // These are product names, independent of schema translations. Verify the deployed UI as well as the raw CSV keys.
  for (const table of ['ships', 'weapons'])
    await check('Tags and Hints in ' + table, async () => {
      await open({ view: 'table', mod: polaris.id, table });
      for (const [key, label] of /** @type {const} */ ([
        ['tags', 'Tags 标签'],
        ['hints', 'Hints 提示'],
      ])) {
        const header = main().locator('[data-header-key="' + key + '"]');
        await header.scrollIntoViewIfNeeded();
        await page.mouse.move(1, 1);
        assert.equal(await header.locator('.csv-th-label').textContent(), label);
        await header.hover();
        const tooltip = main().getByRole('tooltip').filter({ hasText: key });
        await tooltip.waitFor();
        assert.equal((await tooltip.innerText()).split('\n')[0], key);
      }
      await main().getByRole('button', { name: '选择搜索项', exact: true }).click();
      await main().locator('.n-dropdown-option').getByText('Tags 标签', { exact: true }).click();
      assert.equal(await main().getByRole('textbox', { name: '搜索表格', exact: true }).getAttribute('placeholder'), '搜索 Tags 标签');
    });
  await check('CSV ID, row and last column', async () => {
    const table = polaris.tables.find((/** @type {{table:string}} */ entry) => entry.table === 'ships');
    const row = table.rows.find((/** @type {{data:Record<string,string>}} */ entry) => entry.data.id === 'PLSP_blazar');
    const column = table.header.at(-1);
    assert.ok(column);
    await open({ view: 'table', mod: polaris.id, table: 'ships', id: 'PLSP_blazar', column });
    await main()
      .locator('[data-row-key="' + row.key + '"] [data-column-key="' + column + '"]')
      .waitFor();
    assert.equal(await main().locator('.csv-grid-record.selected').getAttribute('data-row-key'), row.key);
    await page.reload();
    await waitForLocation(page);
    assert.equal(await main().locator('.csv-grid-record.selected').getAttribute('data-row-key'), row.key);
  });
  for (const [kind, destination] of /** @type {[string,string][]} */ ([
    ['skin', 'skins'],
    ['variant', 'variants'],
    ['faction', 'factions'],
    ['mission', 'mission'],
  ])) {
    const entity = polaris.entities.find((/** @type {{kind:string}} */ entry) => entry.kind === kind);
    await check('JSON selection ' + kind, async () => {
      await open({ view: 'json', mod: polaris.id, page: destination, id: entity.id });
      await main()
        .locator('[data-entity-id="' + entity.id + '"].active')
        .waitFor();
    });
  }
  for (const id of ['strings', 'engineStyles', 'hullStyles', 'sounds', 'settings'])
    await check('misc file ' + id, async () => {
      await open({ view: 'json', mod: polaris.id, page: 'misc-config', id });
      await main()
        .locator('[data-entity-id="' + id + '"].active')
        .waitFor();
    });
  for (const kind of ['ship', 'weapon', 'projectile', 'system'])
    await check('spec ' + kind, async () => {
      const entity = polaris.entities.find((/** @type {{kind:string}} */ entry) => entry.kind === kind);
      await open({ view: 'spec', mod: polaris.id, kind, id: entity.id });
      await waitForEditorPanel(page.frameLocator('iframe[data-window^="window-"]'), 'spec', kind);
    });
  const core = inventory.find((/** @type {{id:string}} */ project) => project.id === 'starsector-core');
  assert.ok(core);
  for (const project of [polaris, core])
    for (const kind of ['ship', 'skin', 'weapon', 'wing', 'variant'])
      await check((project === core ? 'core ' : '') + 'immersive ' + kind, async () => {
        const wing = project.tables.find((/** @type {{table:string}} */ entry) => entry.table === 'wings').rows[0];
        const blazar = project === polaris && kind === 'ship';
        const id =
          kind === 'wing'
            ? wing.data.id
            : blazar
              ? 'PLSP_blazar'
              : project.entities.find((/** @type {{kind:string}} */ entry) => entry.kind === kind).id;
        const target = { view: 'immersive', mod: project.id, kind, id };
        async function verify() {
          const frame = page.locator('iframe[data-window^="window-"]');
          const child = frame.contentFrame();
          await waitForEditorPanel(child, 'immersive', kind);
          assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), target);
          const actual = await frame.evaluate((element) => {
            const workspace = Reflect.get(globalThis, 'browserWorkspace');
            const { identity, input } = workspace.windows.get(element.getAttribute('data-window')).context;
            return { root: identity.modRoot, kind: identity.kind, id: identity.id, rowKey: input.rowKey };
          });
          assert.deepEqual(actual, { root: project.root, kind, id, rowKey: kind === 'wing' ? wing.key : null });
          if (kind === 'wing') await child.locator('.wing-immersive-panel .immersive-source-note').filter({ hasText: id }).waitFor();
          if (blazar) await child.getByRole('button', { name: '耀变体(Blazar)', exact: true }).waitFor();
        }
        await open(target);
        await verify();
        if (blazar) await page.screenshot({ path: artifacts + '/blazar.png', fullPage: true });
        if (blazar || project === core) {
          await page.reload();
          await waitForLocation(page);
          await verify();
        }
      });
  await check('weapon preview', async () => {
    const entity = polaris.entities.find((/** @type {{kind:string}} */ entry) => entry.kind === 'weapon');
    await open({ view: 'preview', mod: polaris.id, id: entity.id });
    await page.frameLocator('iframe[data-window^="window-"]').locator('.preview-canvas-stage[aria-busy="false"]').waitFor();
  });
  await check('weapon preview texture packaging', async () => {
    await open({ view: 'preview', mod: 'starsector-core', id: 'ionbeam' });
    await page.frameLocator('iframe[data-window^="window-"]').locator('.preview-canvas-stage[aria-busy="false"]').waitFor();
    const samples = await page.evaluate(async () => {
      const workspace = Reflect.get(globalThis, 'browserWorkspace');
      const images = new Map();
      let count = 0;
      for (const project of workspace.projects) {
        const resources = [];
        for (const entity of project.entities.values()) {
          if (!['weapon', 'projectile'].includes(entity.kind)) continue;
          if (entity.kind === 'weapon' && entity.data.spec.specClass !== 'beam') continue;
          const refs = entity.resourceRefs;
          count++;
          const keys = refs.contrailTexture
            ? ['contrailTexture']
            : refs.projectileBody
              ? ['projectileBody', 'projectileTrail']
              : ['fringeTexture', 'coreTexture'];
          for (const key of ['hitGlow', ...keys]) resources.push(refs[key]);
        }
        const batch = await workspace.invoke('main', 'query_resource_data_urls', {
          payload: { sessionId: project.manifest.sessionId, resources },
        });
        for (const ref of batch.entries) {
          if (!ref.dataUrl) throw Error(ref.ownerId + ' missing ' + ref.key);
          const root = ref.source === 'core' ? 'starsector-core' : project.manifest.modRoot.split('/').slice(-2).join('/');
          images.set(root + '/' + ref.relPath, ref.dataUrl);
        }
      }
      const results = await Promise.all(
        [...images].map(async ([path, url]) => {
          const image = new globalThis.Image();
          image.src = url;
          await image.decode();
          const response = await fetch(url);
          if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/png')
            throw Error('Invalid PNG response for ' + path);
          const data = await response.arrayBuffer();
          const digest = await crypto.subtle.digest('SHA-256', data);
          return {
            path,
            bytes: data.byteLength,
            width: image.naturalWidth,
            height: image.naturalHeight,
            hash: Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join(''),
          };
        }),
      );
      return { count, results };
    });
    assert.equal(samples.count, 66);
    assert.equal(samples.results.length, 20);
    for (const image of samples.results) {
      assert.ok(image.width > 0 && image.height > 0 && image.bytes > 0, image.path);
      assert.equal(image.hash, await fileHash('src/test/browser/game/' + image.path), image.path);
    }
  });
  for (const view of ['text', 'code'])
    await check(view + ' file, line and column', async () => {
      await open({ view, mod: polaris.id, path: 'mod_info.json', line: '3', column: '4' });
      const editor = page.frameLocator('iframe[data-window^="window-"]');
      await editor.locator('.cm-content').waitFor();
      assert.match(await editor.locator('.cm-content').innerText(), /Polaris_Prime/);
      await page.waitForFunction(() => {
        const frame = globalThis.document.querySelector('iframe[data-window^="window-"]');
        const document = /** @type {HTMLIFrameElement} */ (frame).contentDocument;
        if (!document) return false;
        const selection = document.getSelection();
        if (!selection?.anchorNode) return false;
        const line = selection?.anchorNode?.parentElement?.closest('.cm-line');
        if (!line) return false;
        const range = document.createRange();
        range.selectNodeContents(line);
        range.setEnd(selection.anchorNode, selection.anchorOffset);
        return [...document.querySelectorAll('.cm-line')].indexOf(line) === 2 && range.toString().length === 3;
      });
      await editor.locator('.cm-content').press('ArrowDown');
      await page.waitForURL(/line=4/);
      await page.goBack();
      await waitForLocation(page);
      assert.equal(new URL(page.url()).searchParams.get('line'), '3');
    });
  await check('file browser selected path', async () => {
    await open({ view: 'files', mod: polaris.id, path: 'data/hulls/ship_data.csv' });
    await main().locator('[title="data/hulls/ship_data.csv"]').waitFor();
  });
  await check('sample code window refresh', async () => {
    await page.goto(new URL('?sampleWindow=code-window', base).href);
    await waitForLocation(page);
    await page.frameLocator('iframe[data-window^="window-"]').locator('.code-editor-tabs .mod-tab').nth(2).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('sampleWindow'), 'code-window');
    await page.reload();
    await waitForLocation(page);
    await page.frameLocator('iframe[data-window^="window-"]').locator('.code-editor-tabs .mod-tab').nth(2).waitFor();
  });
  await check('history synchronization', async () => {
    await open({ view: 'mod-overview', mod: polaris.id });
    await main().getByRole('button', { name: '工作区菜单', exact: true }).click();
    await main().getByRole('button', { name: '关于', exact: true }).click();
    await page.waitForURL(/view=about/);
    await page.goBack();
    await main().getByRole('heading', { name: '北极星之首 [Polaris Prime]', exact: true }).waitFor();
    await page.goForward();
    await main().getByRole('heading', { name: '关于', exact: true }).waitFor();
  });
  const sceneSamples = /** @type {[string,string][]} */ ([
    ['csv', 'csv'],
    ['immersive', 'ship'],
    ['immersive', 'skin'],
    ['immersive', 'weapon'],
    ['immersive', 'wing'],
    ['immersive', 'variant'],
    ['fields', 'fields'],
    ['pickers', 'weapons'],
    ['pickers', 'wings'],
    ['pickers', 'hullmods'],
    ['resources', 'resources'],
    ['feedback', 'feedback'],
  ]);
  for (const [scene, sample] of sceneSamples)
    await check('scene ' + scene + ' ' + sample, async () => {
      const target = new URL(base);
      target.search = new URLSearchParams({ view: 'scene', scene, sample }).toString();
      await page.goto(target.href);
      await page.locator('#status[data-ready="true"]').waitFor();
      assert.equal(await page.locator('#sample').inputValue(), sample);
      if (scene === 'immersive') await waitForEditorPanel(page, 'immersive', sample);
    });
  for (const scene of [
    'csv',
    'weapons',
    'wings',
    'hullmods',
    'code-editor',
    'text-editor',
    'ship',
    'skin',
    'weapon',
    'wing',
    'variant',
    'java-queries',
  ]) {
    await check('testbed ' + scene, async () => {
      const target = new URL('testbed/', base);
      target.search = new URLSearchParams({ view: 'testbed', scene, count: '3', warmup: '0', rounds: '1' }).toString();
      await page.goto(target.href);
      await waitForLocation(page);
      assert.equal(await page.locator('#scene').inputValue(), scene);
      assert.equal(await page.locator('#count').inputValue(), '3');
    });
  }
  await check('testbed root link', async () => {
    await page.goto(new URL('?view=testbed&scene=ship&count=3', base).href);
    await page.waitForURL(/\/testbed\//);
    await waitForLocation(page);
    assert.equal(await page.locator('#scene').inputValue(), 'ship');
  });
  await check('missing wing keeps its address until navigation', async () => {
    const target = new URL(base);
    target.search = new URLSearchParams({ view: 'immersive', mod: core.id, kind: 'wing', id: 'missing_wing' }).toString();
    await page.goto(target.href);
    const error = page.locator('#browser-location-error');
    await error.waitFor();
    assert.match(await error.innerText(), /missing_wing/);
    const menu = main().getByRole('button', { name: '工作区菜单', exact: true });
    await menu.waitFor();
    assert.equal(page.url(), target.href);
    const before = await menu.boundingBox();
    await menu.click();
    assert.deepEqual(await menu.boundingBox(), before);
    assert.equal(page.url(), target.href);
    await main().getByRole('button', { name: '关于', exact: true }).click();
    await page.waitForURL(/view=about/);
    await waitForLocation(page);
    await main().getByRole('heading', { name: '关于', exact: true }).waitFor();
  });
  await check('invalid link feedback', async () => {
    await page.goto(new URL('?view=immersive&mod=missing&kind=ship&id=missing', base).href);
    await page.locator('#browser-location-error').waitFor();
    assert.match(await page.locator('#browser-location-error').innerText(), /项目不存在/);
  });
  return { checks, runs: [], errors, environment: initial.environment };
}).finally(() => server?.close());
