import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { readFile, access } from 'node:fs/promises';
import { chromium } from 'playwright';
import { checkLocation, waitForLocation } from './runtime.mjs';
import { TestWorkspace } from '../shared/test-workspace.mjs';

const execute = promisify(execFile);

test('location failure retains prior checks and both diagnostics when a screenshot fails', async () => {
  const report = { checks: /** @type {import('../shared/test-report.mjs').TestCheck[]} */ ([]), errors: /** @type {string[]} */ ([]) };
  const success = async () => {};
  const artifact = async () => {
    throw Error('capture timed out');
  };
  await checkLocation(report, 'first', success, artifact);
  await checkLocation(
    report,
    'failed',
    async () => {
      throw Error('location failed');
    },
    artifact,
  );
  await checkLocation(report, 'last', success, artifact);
  assert.deepEqual(
    report.checks.map(({ name, pass }) => [name, pass]),
    [
      ['first', true],
      ['failed', false],
      ['last', true],
    ],
  );
  assert.equal(report.errors.length, 2);
  assert.deepEqual(
    report.errors.map((message) => message.split('\n')[0]),
    ['failed: Error: location failed', 'failed screenshot: Error: capture timed out'],
  );
});

test('location checks wait for routing even with a visible child, retain the failed address and continue', async (t) => {
  const start = performance.now();
  const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
  t.diagnostic('Browser launch ' + Math.round(performance.now() - start) + ' ms');
  const report = { checks: /** @type {import('../shared/test-report.mjs').TestCheck[]} */ ([]), errors: /** @type {string[]} */ ([]) };
  const failures = /** @type {string[]} */ ([]);
  try {
    const context = await browser.newContext();
    t.diagnostic('First context ready after ' + Math.round(performance.now() - start) + ' ms');
    for (const name of ['code-window', 'spec-window', 'preview-window']) {
      const page = await context.newPage();
      try {
        await page.setContent('<iframe data-window="window-1" srcdoc="<div class=titlebar>Editor</div>"></iframe>');
        await page.frameLocator('iframe').locator('.titlebar').waitFor();
        const result = checkLocation(
          report,
          name,
          async () => {
            await waitForLocation(page);
            assert.equal(await page.locator('body').getAttribute('data-location-ready'), 'true');
          },
          async () => {
            failures.push(name);
          },
        );
        await page.evaluate((name) => {
          if (name === 'spec-window') {
            const error = globalThis.document.createElement('p');
            error.id = 'browser-location-error';
            error.textContent = '子窗口加载失败';
            globalThis.document.body.prepend(error);
          } else globalThis.document.body.dataset.locationReady = 'true';
        }, name);
        await result;
      } finally {
        await page.close();
      }
    }
    assert.equal(context.pages().length, 0);
    await context.close();
    assert.equal(browser.contexts().length, 0);
  } finally {
    await browser.close();
    t.diagnostic('Browser released after ' + Math.round(performance.now() - start) + ' ms');
  }
  assert.deepEqual(
    report.checks.map(({ name, pass }) => [name, pass]),
    [
      ['code-window', true],
      ['spec-window', false],
      ['preview-window', true],
    ],
  );
  assert.deepEqual(
    report.errors.map((message) => message.split('\n')[0]),
    ['spec-window: Error: 子窗口加载失败'],
  );
  assert.deepEqual(failures, ['spec-window']);
});

test('an unmatched performance selection fails with an explicit report', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'pyxis-browser-empty');
  try {
    const output = root.path('empty.json');
    await assert.rejects(execute(process.execPath, ['scripts/browser/testbed.mjs', '--scene', 'settings', '--output', output]), {
      code: 1,
      stderr: /没有匹配的性能项目.*settings/,
    });
    const report = /** @type {{pass:boolean, errors:string[]}} */ (JSON.parse(await readFile(output, 'utf8')));
    assert.equal(report.pass, false);
    assert.ok(report.errors.some((error) => error.includes('没有匹配的性能项目')));
  } finally {
    await root.close();
  }
});

test('browser connection failures retain reports without changing the test workspace', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'pyxis-browser-failure');
  try {
    const output = root.path('failed.json');
    await assert.rejects(
      execute(process.execPath, [
        'scripts/browser/testbed.mjs',
        '--url',
        'http://127.0.0.1:1',
        '--scene',
        'csv',
        '--rounds',
        '1',
        '--output',
        output,
      ]),
      { code: 1, stderr: /ERR_UNSAFE_PORT|ERR_CONNECTION_REFUSED/ },
    );
    const report = /** @type {{pass:boolean, errors:string[]}} */ (JSON.parse(await readFile(output, 'utf8')));
    assert.equal(report.pass, false);
    assert.ok(report.errors.some((error) => error.includes('ERR_UNSAFE_PORT') || error.includes('ERR_CONNECTION_REFUSED')));
    const before = await readFile(output);
    await assert.rejects(execute(process.execPath, ['scripts/browser/testbed.mjs', '--url', 'http://127.0.0.1:1', '--output', output]), {
      code: 1,
    });
    assert.deepEqual(await readFile(output), before);
  } finally {
    await root.close();
  }
});

test('parallel browser runs report an unavailable shared service independently', async () => {
  const root = await TestWorkspace.create(tmpdir(), 'pyxis-browser-parallel');
  try {
    const results = await Promise.allSettled(
      [0, 1].map((index) =>
        execute(process.execPath, [
          'scripts/browser/preview.mjs',
          '--scene',
          'editors',
          '--url',
          'http://127.0.0.1:1',
          '--output',
          root.path(`run-${index}.json`),
        ]),
      ),
    );
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 'rejected');
      assert.equal(JSON.parse(await readFile(root.path(`run-${index}.json`), 'utf8')).pass, false);
    }
    for (const index of [0, 1]) assert.ok(JSON.parse(await readFile(root.path(`run-${index}.json`), 'utf8')).errors.length > 0);
    await access(root.path('run-0.md'));
    await access(root.path('run-1.md'));
  } finally {
    await root.close();
  }
});
