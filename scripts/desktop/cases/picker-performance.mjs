import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareImmersiveSample } from '../sample.mjs';
import { openImmersiveWindow, until } from '../runtime.mjs';
import { createTestRun } from '../../shared/test-report.mjs';
import { performanceScenarios } from '../../shared/performance-scenarios.mjs';

/** @param {import('playwright').Locator} list @param {'weapons'|'wings'|'hullmods'} kind @param {string[]} ids */
async function scrollCandidates(list, kind, ids) {
  const scene = performanceScenarios.find((entry) => entry.id === kind);
  assert.ok(scene);
  return list.evaluate(
    async (surface, { ids, rowHeight, hullmods }) => {
      const element = /** @type {HTMLElement} */ (surface);
      const first = element.querySelector('[data-entry-id]');
      const height = element.clientHeight;
      const seen = new Set();
      let peak = 0;
      /** @param {number} top */
      async function scroll(top) {
        element.scrollTop = top;
        element.dispatchEvent(new Event('scroll'));
        await new Promise((done) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(done)));
        const offset = element.scrollTop;
        const start = Math.floor(offset / rowHeight);
        const end = Math.min(ids.length, Math.ceil((offset + height) / rowHeight));
        const rows = /** @type {NodeListOf<HTMLElement>} */ (element.querySelectorAll('[data-entry-id]'));
        peak = Math.max(peak, rows.length);

        let index = start;
        for (const row of rows) {
          // Layout offsets stay independent of the opening animation.
          const y = row.offsetTop - (row.offsetParent === element ? 0 : element.offsetTop + element.clientTop);
          const slot = Math.round(y / rowHeight);
          if (slot < start || slot >= end) continue;
          const id = row.getAttribute('data-entry-id');
          const cost = hullmods
            ? row.querySelectorAll('.variant-hullmod-row-label')[2]?.textContent.trim()
            : row.querySelector('.variant-candidate-card-value')?.textContent.trim();
          if (
            id !== ids[index] ||
            Math.abs(y - index * rowHeight) > 1 ||
            row.offsetHeight !== (hullmods ? rowHeight : rowHeight - 3) ||
            cost !== (hullmods ? '1' : '1装配点数')
          )
            throw Error('Unexpected candidate ' + JSON.stringify({ index, id, expected: ids[index], y, height: row.offsetHeight, cost }));
          seen.add(id);
          index++;
        }
        if (index !== end) throw Error('Incomplete candidate viewport ' + JSON.stringify({ offset, start, end, index }));
      }
      const start = performance.now();
      for (const position of [0.5, 1, 0, 1, 0]) await scroll((element.scrollHeight - height) * position);
      const roundTrip = performance.now() - start;
      seen.clear();
      const traversal = performance.now();
      for (let top = 0; top < element.scrollHeight; top += height) await scroll(top);
      const displayed = seen.size;
      await scroll(0);
      return {
        roundTrip,
        traverse: performance.now() - traversal,
        displayed,
        peak,
        firstNodeRetained: Number(first === element.querySelector('[data-entry-id]')),
      };
    },
    { ids, rowHeight: scene.rowHeight, hullmods: kind === 'hullmods' },
  );
}

/** @param {import('./registry.mjs').DesktopCase} context @param {'weapons'|'wings'|'hullmods'} kind */
export async function pickerPerformance({ launch, fixture, check, options, runs }, kind) {
  await prepareImmersiveSample(fixture, 0, kind, options.count);
  const app = await launch();
  const manifest = await app.main.evaluate(async (modRoot) => {
    const { document } = globalThis;
    const invoke = Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke;
    const settings = await invoke('read_settings');
    await invoke('save_settings', {
      payload: { settings: { ...settings.value, immersiveGameFont: false, ignoreEditorWarnings: true, watchFileChanges: false } },
    });
    const manifest = await invoke('open_project_session', { payload: { modRoot, starsectorRoot: null } });
    Reflect.get(/** @type {HTMLElement} */ (document.querySelector('#app')), '__vue_app__')
      .config.globalProperties.$pinia._s.get('project')
      .registerProjectManifest(manifest);
    return manifest;
  }, fixture.mod);
  const root = { sessionId: manifest.sessionId, modRoot: manifest.modRoot, kind: /** @type {const} */ ('variant'), id: 'sample_variant' };
  const { editor, session, viewport, firstOpen } = await openImmersiveWindow(app, root);
  const list = editor.locator(kind === 'hullmods' ? '.variant-hullmod-list' : '.variant-picker-list');
  const variantPath = join(fixture.mod, 'data/variants/sample.variant');
  async function saveVariant() {
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.getByRole('status').filter({ hasText: '已保存' }).waitFor();
    return JSON.parse(await readFile(variantPath, 'utf8'));
  }
  const run = createTestRun({
    scenario: kind,
    parameters: { entries: options.count },
    units: { entries: 'entries', displayed: 'entries', peak: 'entries' },
    execution: 'native',
    completion: '候选绘制完成，核对选择和清空后的写盘内容、提交及目录查询次数，释放窗口与目标',
    environment: { ...app.environment, ...viewport },
    warmup: options.warmup,
    rounds: options.rounds,
    samples: [],
    resources: { released: false, firstOpen },
  });
  runs.push(run);
  try {
    const query = { root, rowKey: null, values: null, newSources: [], catalog: kind };
    const { ids, ...catalog } = await editor.evaluate(async (payload) => {
      const began = performance.now();
      const result = await Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('query_joint_edit', { payload });
      const milliseconds = performance.now() - began;
      const calls = Reflect.get(globalThis, '__immersiveCalls').splice(0);
      return {
        milliseconds,
        bytes: new TextEncoder().encode(JSON.stringify(result)).length,
        count: result.catalog.entries.length,
        ids: /** @type {string[]} */ (result.catalog.entries.map((/** @type {{id:string}} */ entry) => entry.id)),
        previews: Object.keys(result.catalog.wingPreviews),
        observed: calls.some((/** @type {{catalog?:string}} */ call) => call.catalog === payload.catalog),
      };
    }, query);
    assert.ok(catalog.observed, 'Direct catalog request observed');
    assert.equal(catalog.count, options.count);
    assert.deepEqual(catalog.previews, kind === 'wings' ? ['sample_fighter'] : []);
    run.resources.catalog = catalog;
    for (let iteration = 0; iteration < options.warmup + options.rounds; iteration++)
      await check(kind + ':' + iteration, async () => {
        const metrics = /** @type {Record<string,number>} */ ({});
        const began = performance.now();
        if (kind === 'weapons') {
          await editor.getByRole('button', { name: '居中', exact: true }).click();
          await editor.locator('.variant-scene-canvas').click();
        } else if (kind === 'wings') await editor.locator('.variant-wing-tile').first().click();
        else await editor.locator('.variant-add-mod').click();
        await list.locator('[data-entry-id]').first().waitFor();
        await editor.evaluate(() => new Promise((done) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(done))));
        metrics.open = performance.now() - began;
        Object.assign(metrics, await scrollCandidates(list, kind, ids));
        assert.equal(metrics.displayed, options.count, 'Every candidate was displayed during traversal');
        const candidate = list.locator('[data-entry-id]').first();
        const id = await candidate.getAttribute('data-entry-id');
        assert.ok(id);
        const selected = performance.now();
        await candidate.click();
        if (kind === 'hullmods') {
          await candidate.getByRole('img', { name: '普通', exact: true }).waitFor();
          assert.equal(await candidate.getAttribute('data-entry-id'), id);
          assert.equal((await editor.locator('.variant-hullmod-dialog .variant-op-budget').textContent())?.trim(), '1 / 50');
          await editor.locator('.variant-add-mod').click();
        }
        const closed = performance.now();
        await list.waitFor({ state: 'hidden' });
        metrics.select = performance.now() - selected;
        metrics.close = performance.now() - closed;
        const disk = await saveVariant();
        if (kind === 'weapons')
          assert.ok(
            disk.weaponGroups.some((/** @type {{weapons:Record<string,string>}} */ group) => Object.values(group.weapons).includes(id)),
          );
        else assert.ok((kind === 'wings' ? disk.wings : disk.hullMods).includes(id));
        await editor.getByRole('button', { name: '清空装配', exact: true }).click();
        await editor.getByRole('dialog').getByRole('button', { name: '清空装配', exact: true }).click();
        await editor.getByRole('status').filter({ hasText: '未保存' }).waitFor();
        const cleared = await saveVariant();
        assert.deepEqual(cleared.weaponGroups, []);
        assert.deepEqual(cleared.wings, kind === 'wings' ? [''] : []);
        assert.deepEqual(cleared.hullMods, []);
        const calls = /** @type {{command:string,catalog?:string}[]} */ (
          await editor.evaluate(() => Reflect.get(globalThis, '__immersiveCalls').splice(0))
        );
        const writes = calls.filter((call) => call.command === 'save_project').length;
        const reads = calls.filter((call) => call.catalog === kind).length;
        assert.equal(writes, 2, JSON.stringify(calls));
        if (iteration > 0) assert.equal(reads, 0, JSON.stringify(calls));
        metrics.saves = writes;
        metrics.catalogReads = reads;
        run.samples.push({
          iteration,
          phase: iteration < options.warmup ? 'warmup' : 'measurement',
          metrics,
          assertions: [
            { name: '候选数量', pass: true, actual: catalog.count, expected: options.count },
            { name: '逐屏候选顺序、位置和装配点数', pass: true, actual: metrics.displayed, expected: options.count },
            { name: '装配与清空各提交一次', pass: true, actual: writes, expected: 2 },
            ...(iteration > 0 ? [{ name: '复用已加载候选', pass: true, actual: reads, expected: 0 }] : []),
            { name: '选中装配写盘', pass: true, actual: id, expected: id },
          ],
        });
      });
  } finally {
    await session.detach();
  }
  await editor.locator('.immersive-actions').getByRole('button', { name: '关闭', exact: true }).click();
  await until(() => editor.isClosed(), 'picker host released');
  const owners = await app.main.evaluate(
    (targets) => Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('query_edit_target_owners', { targets }),
    [{ sessionId: root.sessionId, modRoot: root.modRoot, path: variantPath }],
  );
  assert.equal(owners.length, 0);
  run.resources.released = true;
  return {};
}
