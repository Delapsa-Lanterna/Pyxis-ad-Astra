import { chromium } from 'playwright';
import { failureLines } from '../shared/test-report.mjs';
import { reserveReport, scriptFingerprints } from '../shared/test-output.mjs';

/**
 * @param {{checks:import('../shared/test-report.mjs').TestCheck[],errors:string[]}} report
 * @param {string} name
 * @param {()=>Promise<void>} work
 * @param {()=>Promise<unknown>} screenshot
 */
export async function checkLocation(report, name, work, screenshot) {
  const start = performance.now();
  try {
    await work();
    report.checks.push({ name, pass: true, milliseconds: performance.now() - start });
  } catch (error) {
    report.checks.push({ name, pass: false, milliseconds: performance.now() - start });
    report.errors.push(name + ': ' + (error instanceof Error ? (error.stack ?? error.message) : String(error)));
    try {
      await screenshot();
    } catch (failure) {
      report.errors.push(name + ' screenshot: ' + String(failure));
    }
  }
}

/** @param {import('playwright').Page} page */
export async function waitForLocation(page) {
  const error = page.locator('#browser-location-error');
  await page.locator('body[data-location-ready="true"]').or(error).first().waitFor({ state: 'attached' });
  if (await error.count()) throw Error(await error.innerText());
}

/**
 * @param {import('playwright').FrameLocator | import('playwright').Page} scope
 * @param {'spec' | 'immersive'} view
 * @param {string} kind
 */
export async function waitForEditorPanel(scope, view, kind) {
  const panel = kind === 'ship' || kind === 'skin' ? '.ship-immersive-header' : '.' + kind + '-immersive-panel';
  const selector =
    view === 'spec'
      ? '.editor-spec-page .editor-window, .editor-spec-page .projectile-window'
      : '.immersive-editor-shell[aria-busy="false"] ' + panel;
  const failure = scope.locator('.editor-window-error, .immersive-loading-reason');
  await scope.locator(selector).or(failure).first().waitFor();
  if (await failure.count()) throw Error(kind + ' ' + (await failure.allTextContents()).join('\n'));
}

/** @typedef {{page:import('playwright').Page,context:import('playwright').BrowserContext,environment:Record<string,unknown>}} BrowserEntry */
/** @typedef {{browser:import('playwright').Browser,artifacts:string,newPage:(url?:string)=>Promise<BrowserEntry>}} BrowserExecution */
/** @param {'preview'|'testbed'} kind @param {{output?:string,url?:string}} options @param {(context:BrowserExecution)=>Promise<{runs:import('../shared/test-report.mjs').TestRun[],checks:import('../shared/test-report.mjs').TestCheck[],[key:string]:unknown}>} operation */
export async function runBrowser(kind, options, operation) {
  const output = await reserveReport(options.output, 'node_modules/.cache/browser/' + kind + '/reports');
  const errors = /** @type {string[]} */ ([]);
  const scripts = await scriptFingerprints(['scripts/browser', 'scripts/shared']);
  const contexts = /** @type {Set<import('playwright').BrowserContext>} */ (new Set());
  let browser,
    result = {
      runs: /** @type {import('../shared/test-report.mjs').TestRun[]} */ ([]),
      checks: /** @type {import('../shared/test-report.mjs').TestCheck[]} */ ([]),
    },
    released = true;
  try {
    browser = await chromium.launch({
      channel: process.platform === 'win32' ? 'msedge' : undefined,
      headless: true,
      args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
    });
    const active = browser;
    /** @param {string} [url] */
    async function newPage(url = options.url ?? 'http://127.0.0.1:' + (kind === 'preview' ? '1461' : '1462')) {
      const context = await active.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
      contexts.add(context);
      context.once('close', () => contexts.delete(context));
      context.on('page', (page) => {
        page.on('pageerror', (error) => errors.push(page.url() + ': ' + (error.stack ?? error.message)));
        page.on('crash', () => errors.push('Page crashed: ' + page.url()));
        page.on('console', (message) => {
          if (['warning', 'error'].includes(message.type())) {
            const source = message.location().url;
            errors.push(page.url() + ' ' + message.type() + ': ' + message.text() + (source ? ' (' + source + ')' : ''));
          }
        });
        page.on('response', (response) => {
          if (response.status() >= 400) errors.push(response.status() + ': ' + response.url());
        });
      });
      const page = await context.newPage();
      await page.goto(url);
      if (kind === 'preview') await waitForLocation(page);
      else await page.waitForFunction(() => 'testbed' in globalThis);
      const response = await page.request.get(new URL('environment', url).href);
      return {
        page,
        context,
        environment: {
          ...(await response.json()),
          browserVersion: active.version(),
          viewport: page.viewportSize(),
          dpr: await page.evaluate(() => globalThis.devicePixelRatio),
        },
      };
    }
    result = await operation({ browser, artifacts: output.artifacts, newPage });
    if ('errors' in result) errors.push(.../** @type {string[]} */ (result.errors));
  } catch (error) {
    errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  } finally {
    for (const context of contexts)
      try {
        await context.close();
      } catch (error) {
        released = false;
        errors.push('Context release: ' + String(error));
      }
    contexts.clear();
    try {
      await browser?.close();
    } catch (error) {
      released = false;
      errors.push('Browser release: ' + String(error));
    }
    const pass = errors.length === 0 && released && result.runs.every((run) => run.pass) && result.checks.every((check) => check.pass);
    const report = { ...result, kind, pass, errors, resourcesReleased: released, scripts };
    if (!pass) for (const line of failureLines(report)) console.error(line);
    await output.finish(report);
    console.log(
      JSON.stringify({ output: output.path, pass, runs: result.runs.length, checks: result.checks.length, resourcesReleased: released }),
    );
    process.exitCode = pass ? 0 : 1;
  }
}
