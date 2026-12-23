import assert from 'node:assert/strict';
import { join } from 'node:path';

/** @param {import('playwright').Locator} canvas */
async function middlePixels(canvas) {
  return canvas.evaluate((element) => {
    const source = /** @type {HTMLCanvasElement} */ (element);
    const copy = source.ownerDocument.createElement('canvas');
    copy.width = Math.floor(source.width / 2);
    copy.height = Math.floor(source.height / 3);
    const context = copy.getContext('2d', { willReadFrequently: true });
    if (!context) throw Error('Missing canvas context');
    // Keep the muzzle, range marker and control panel outside the measured strip.
    context.drawImage(source, -Math.floor(source.width / 4), -Math.floor(source.height / 3));
    return copy.toDataURL();
  });
}

/** @param {import('playwright').Page} page @param {string} artifacts */
export async function verifyWeaponPreview(page, artifacts) {
  const checks = [];
  await page.setViewportSize({ width: 1920, height: 1080 });
  for (const { mod, id, theme, finalPhase } of [
    { mod: 'Kratogen_TA', id: 'Kratogen_capacitor_l', theme: 'dark', finalPhase: '持续发射' },
    { mod: 'Kratogen_TA', id: 'Kratogen_capacitor_m', theme: 'light', finalPhase: '持续发射' },
    { mod: 'Kratogen_TA', id: 'Kratogen_capacitor_s', theme: 'dark', finalPhase: '冷却' },
    { mod: 'Polaris_Prime', id: 'PLSP_stream_s', theme: 'light', finalPhase: '冷却' },
  ]) {
    const query = new URLSearchParams({ view: 'immersive', kind: 'weapon', mod, id });
    await page.goto(new URL('?' + query.toString(), page.url()).href);
    await page.locator('body[data-location-ready="true"]').waitFor();
    const children = page.frameLocator('iframe[data-window^="window-"]');
    const actions = children.first().locator('.weapon-immersive-sources');
    await actions.getByRole('button', { name: '开火预览', exact: true }).waitFor();
    await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
    assert.equal(await actions.getByRole('button', { name: '弹体编辑器', exact: true }).count(), 0);
    await actions.getByRole('button', { name: '开火预览', exact: true }).click();
    const preview = children.last(),
      controls = preview.locator('.preview-control-panel'),
      canvas = preview.locator('.preview-canvas');
    const heading = preview.locator('.editor-inspector-heading');
    await preview.locator('html[data-theme="' + theme + '"]').waitFor();
    await preview.locator('.preview-canvas-stage[aria-busy="false"]').waitFor();
    await controls.getByRole('button', { name: '暂停', exact: true }).click();
    assert.equal(await preview.locator('h1.page-title').innerText(), '武器 ' + id + ' · 光束');
    await controls.getByRole('button', { name: '试射 5 秒', exact: true }).click();
    await controls.getByRole('button', { name: '重新试射 5 秒', exact: true }).waitFor();
    // Republish the same reference set while the trial is running. A new snapshot must not restart an unchanged simulation.
    const previous = await page.evaluate(async () => {
      const workspace = Reflect.get(globalThis, 'browserWorkspace');
      const index = workspace.calls.length;
      await workspace.invoke('main', 'set_reference_sources', { sessionIds: [] });
      return index;
    });
    await page.waitForFunction(
      (offset) =>
        Reflect.get(globalThis, 'browserWorkspace')
          .calls.slice(offset)
          .some((/** @type {{command:string}} */ entry) => entry.command === 'query_draft_resources'),
      previous,
    );
    await controls.getByRole('button', { name: '重新试射 5 秒', exact: true }).waitFor({ state: 'hidden' });
    assert.ok(
      await controls.getByRole('button', { name: '播放', exact: true }).isVisible(),
      id + ' trial stopped: ' + (await heading.innerText()),
    );
    assert.match(await heading.innerText(), /5\.00 秒/);
    assert.ok(await controls.getByText(finalPhase, { exact: true }).isVisible(), id + ' final phase');
    const final = await middlePixels(canvas);
    // Frame 210 is in the firing interval of all four sources. Their final phases differ.
    const back = controls.getByRole('button', { name: '上一帧', exact: true });
    await back.evaluate((button) => {
      for (let step = 0; step < 90; step++) /** @type {HTMLButtonElement} */ (button).click();
    });
    assert.match(await heading.innerText(), /3\.50 秒/);
    assert.ok(await controls.getByText('持续发射', { exact: true }).isVisible());
    const firing = await middlePixels(canvas);
    await canvas.screenshot({ path: join(artifacts, 'beam-' + id + '.png') });
    await back.click();
    assert.match(await heading.innerText(), /3\.48 秒/);
    await controls.getByRole('button', { name: '下一帧', exact: true }).click();
    assert.match(await heading.innerText(), /3\.50 秒/);
    assert.ok((await middlePixels(canvas)) === firing, id + ' restored beam');
    // Compare the same rasterized grid after the first textured draw, including the complete cooldown image.
    await controls.getByRole('button', { name: '重置', exact: true }).click();
    await controls.getByRole('button', { name: '暂停', exact: true }).click();
    await controls.getByText('待机', { exact: true }).waitFor();
    const idle = await middlePixels(canvas);
    assert.equal(final === idle, finalPhase === '冷却', id + ' final beam');
    assert.ok(firing !== idle, id + ' active beam');
    const before = await children.last().owner().getAttribute('data-window');
    const saved = await page.evaluate(async (label) => {
      const workspace = Reflect.get(globalThis, 'browserWorkspace');
      const { identity, title } = workspace.windows.get(label).context;
      return workspace.invoke('main', 'request_window', {
        payload: {
          identity,
          title,
          input: { kind: 'weapon-fire-preview', source: { kind: 'saved' } },
          width: 1120,
          height: 760,
          minWidth: 760,
          minHeight: 520,
        },
      });
    }, before);
    assert.equal(saved.label, before);
    assert.equal(saved.status, 'accepted');
    await controls.getByText('已保存的武器规格', { exact: true }).waitFor();
    await actions.getByRole('button', { name: '开火预览', exact: true }).click();
    await controls.getByText('武器规格草稿', { exact: true }).waitFor();
    assert.equal(await children.last().owner().getAttribute('data-window'), before);
    assert.equal(await page.locator('iframe[data-window^="window-"]').count(), 2);
    checks.push({ id, theme, finalPhase, activeFrame: 210, restored: true, reused: true });
  }
  for (const { mod, id, theme } of [
    { mod: 'Kratogen_TA', id: 'Kratogen_discrete_pd', theme: 'light' },
    { mod: 'Kratogen_TA', id: 'Kratogen_advection_m', theme: 'light' },
    { mod: 'Polaris_Prime', id: 'PLSP_nebula_blaster', theme: 'light' },
    { mod: 'nbj_ice', id: 'Idoneus_flamebolt', theme: 'dark' },
    { mod: 'starsector-core', id: 'ionbeam', theme: 'light' },
  ]) {
    const url = new URL(page.url());
    url.search = new URLSearchParams({ view: 'preview', mod, id }).toString();
    await page.goto(url.href);
    await page.locator('body[data-location-ready="true"]').waitFor();
    await page.evaluate((theme) => Reflect.get(globalThis, 'browserWorkspace').setAppearance({ theme }), theme);
    const preview = page.frameLocator('iframe[data-window^="window-"]').last();
    await preview.locator('html[data-theme="' + theme + '"]').waitFor();
    await preview.locator('.preview-canvas-stage[aria-busy="false"]').waitFor();
    const controls = preview.locator('.preview-control-panel');
    await controls.getByRole('button', { name: '暂停', exact: true }).waitFor();
    // Start and pause in one task so the display frame rate cannot advance the trial before stepping.
    await controls.evaluate((element) => {
      const buttons = Array.from(element.querySelectorAll('button'));
      /** @param {string} label */
      const click = (label) => {
        const button = buttons.find((item) => item.textContent?.trim() === label);
        if (!button) throw Error('Missing preview control ' + label);
        button.click();
      };
      click('试射 5 秒');
      click('暂停');
      for (let i = 0; i < 13; i++) click('下一帧');
    });
    assert.match(await preview.locator('.editor-inspector-heading').innerText(), /0\.22 秒/);
    const canvas = preview.locator('.preview-canvas');
    const contrast = await canvas.evaluate((element) => {
      const source = /** @type {HTMLCanvasElement} */ (element);
      const copy = source.ownerDocument.createElement('canvas');
      copy.width = source.width;
      copy.height = source.height;
      const ctx = copy.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw Error('Missing canvas context');
      ctx.drawImage(source, 0, 0);
      const { data } = ctx.getImageData(0, 0, copy.width, copy.height);
      const channels = Array.from({ length: 256 }, (_, value) => {
        const n = value / 255;
        return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      });
      /** @param {number} index */
      const luminance = (index) =>
        0.2126 * (channels[data[index] ?? 0] ?? 0) +
        0.7152 * (channels[data[index + 1] ?? 0] ?? 0) +
        0.0722 * (channels[data[index + 2] ?? 0] ?? 0);
      let peak = 0;
      for (let y = Math.floor(copy.height * 0.38); y < copy.height * 0.62; y++)
        for (let x = Math.floor(copy.width * 0.24); x < copy.width * 0.82; x++) peak = Math.max(peak, luminance(4 * (copy.width * y + x)));
      return (peak + 0.05) / (luminance(4 * (copy.width + 1)) + 0.05);
    });
    assert.ok(contrast > 3, id + ' shot contrast ' + contrast);
    await canvas.screenshot({ path: join(artifacts, 'shot-' + id + '.png') });
    checks.push({ id, theme, activeFrame: 13, contrast });
  }
  return checks;
}
