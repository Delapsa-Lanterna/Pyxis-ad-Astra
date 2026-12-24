import { appThemes } from '../../../shared/app-themes.mjs';
import assert from 'node:assert/strict';
import { performanceScenarios } from '../scenarios.mjs';
import { waitForEditorPanel } from '../../runtime.mjs';
import { readFile } from 'node:fs/promises';
import { markdown } from '../../../shared/test-report.mjs';

/**
 * @param {import('playwright').Page} page
 * @param {string} artifacts
 * @param {import('../../../shared/test-report.mjs').TestCheck[]} checks
 */
export async function verifyTestbed(page, artifacts, checks) {
  assert.deepEqual(
    await page.locator('#scene option').evaluateAll((options) => options.map((option) => option.getAttribute('value'))),
    performanceScenarios.map((scene) => scene.id),
  );
  assert.equal(await page.locator('a[href*="1461"]').count(), 0);
  for (const scene of performanceScenarios) {
    await page.locator('#scene').selectOption(scene.id);
    assert.equal(await page.locator('#file-bytes').isVisible(), Boolean(scene.fileBytes));
    assert.equal(await page.locator('#count').isDisabled(), scene.id === 'text-editor');
    await page.locator('#preview').click();
    await page.locator('#status').filter({ hasText: '样本已显示' }).waitFor();
    const sample = scene.keyboard ? page.frameLocator('iframe[data-window]').locator(scene.selector) : page.locator(scene.selector);
    await sample.first().waitFor();
    if (scene.immersive) await waitForEditorPanel(page, 'immersive', scene.id);
    if (scene.scale !== 'files') {
      const panel = page.locator('.table-panel,.variant-picker-list,.variant-hullmod-list');
      await panel.evaluate((element) => {
        element.scrollTop = 200;
        element.dispatchEvent(new Event('scroll'));
      });
      assert.ok(await panel.evaluate((element) => element.scrollTop > 0));
    }
    for (const width of [1280, 800])
      for (const theme of appThemes) {
        await page.setViewportSize({ width, height: 720 });
        const toggle = page.getByRole('switch', { name: '主题明暗', exact: true });
        if ((await toggle.getAttribute('aria-checked')) !== String(theme === 'dark')) await toggle.click();
        await page.waitForFunction((theme) => Reflect.get(globalThis, 'testbed').host.settings.theme === theme, theme);
        await page.waitForFunction(
          (theme) =>
            Reflect.get(globalThis, 'document').querySelector('[role=switch][aria-label="主题明暗"]')?.getAttribute('aria-checked') ===
            String(theme === 'dark'),
          theme,
        );
        if (scene.keyboard)
          await page
            .frameLocator('iframe[data-window]')
            .locator('html[data-theme="' + theme + '"]')
            .waitFor();
        else
          assert.equal(
            await page.locator('html').getAttribute('data-theme'),
            scene.immersive || scene.scale === 'entries' ? 'dark' : theme,
            scene.id,
          );
        await page.screenshot({ path: artifacts + '/testbed-' + scene.id + '-' + width + '-' + theme + '.png', animations: 'disabled' });
      }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => Reflect.get(globalThis, 'testbed').close());
    assert.equal(
      await page.evaluate(() => Reflect.get(globalThis, 'testbed').eventListenerCount()),
      1,
      'One settings subscription after ' + scene.id,
    );
    checks.push({ name: '测试台样本：' + scene.id, pass: true });
  }
  await page.locator('#scene').selectOption('weapons');
  await page.locator('#warmup').fill('1');
  await page.locator('#rounds').fill('2');
  await page.locator('.testbed-results > summary').click();
  const started = await page.evaluate(() => globalThis.performance.timeOrigin);
  await page.locator('#aa').click();
  await page.waitForFunction(
    (origin) =>
      globalThis.performance.timeOrigin !== origin ||
      Reflect.get(globalThis, 'document').querySelector('#status')?.getAttribute('data-complete') === 'true',
    started,
    { timeout: 120000 },
  );
  assert.equal(await page.evaluate(() => globalThis.performance.timeOrigin), started, '测试台页面在交替对照期间重新加载');
  assert.equal(await page.locator('#status').textContent(), '对照通过');
  for (const format of ['json', 'md']) {
    const download = page.waitForEvent('download');
    await page.locator('#' + format).click();
    await (await download).saveAs(artifacts + '/export.' + format);
  }
  const report = /** @type {import('../../../shared/test-report.mjs').TestReport} */ (
    JSON.parse(await readFile(artifacts + '/export.json', 'utf8'))
  );
  assert.equal(report.pass, true);
  assert.deepEqual(
    report.runs.map((run) => [run.scenario, run.environment.variant, run.samples.map((s) => s.phase)]),
    [
      ['weapons', 'A', ['warmup', 'measurement', 'measurement']],
      ['weapons', 'B', ['warmup', 'measurement', 'measurement']],
    ],
  );
  assert.deepEqual(
    report.order,
    ['A', 'B', 'B', 'A', 'A', 'B'].map((variant, index) => ({
      variant,
      iteration: Math.floor(index / 2),
      phase: index < 2 ? 'warmup' : 'measurement',
    })),
  );
  assert.equal(await readFile(artifacts + '/export.md', 'utf8'), markdown(report));
  checks.push({ name: '测试台交替对照和报告导出', pass: true });
}
