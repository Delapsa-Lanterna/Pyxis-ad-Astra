import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve, join } from 'node:path';
import { within } from '../shared/test-deadline.mjs';
import { launchNative } from './native.mjs';
import { chromium } from 'playwright';
import { removeTestTree } from '../shared/test-workspace.mjs';
import { desktopConfiguration, stores, invoke } from './config.mjs';

export const delay = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
/** @param {() => Promise<unknown> | unknown} predicate @param {string} label @param {number} [timeout] */
export async function until(predicate, label, timeout = 30000) {
  await within(label, timeout, async (signal) => {
    while (!signal.aborted) {
      if (await predicate()) return;
      await delay(50);
    }
  });
}
/** @param {import('playwright').Page} page @param {string} expression */
export async function waitFor(page, expression) {
  await until(() => page.evaluate(expression), expression);
}

// Windows can temporarily hide or exclusively open the target during replacement.
// Observe the application's receipt before reading the published bytes once.
/** @param {import('playwright').Page} page */
export async function waitForTextSave(page) {
  await page.locator('.text-editor-status, .code-editor-status').filter({ hasText: '已保存' }).waitFor();
}
/** @param {import('playwright').Page} page */
export async function saveEditorText(page) {
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await waitForTextSave(page);
}

/** @param {import('playwright').Page} page @param {string} source @param {string} roaming */
async function prepareJava(page, source, roaming) {
  const refresh = () =>
    page.evaluate(() =>
      Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('manage_java_analysis', {
        action: { kind: 'refresh' },
        operationKey: crypto.randomUUID(),
      }),
    );
  const before = await refresh();
  assert.equal(before.installation, 'missing', before.error ?? 'Expected an empty Java installation');
  const target = resolve(before.installationPath);
  assert.equal(dirname(target), join(roaming, 'java-analysis', 'dependencies'));
  await cp(source, target, { recursive: true, force: false, errorOnExist: true });
  // The normal component boundary verifies the full inventory and locked hashes before timing.
  const current = await refresh();
  assert.equal(current.installation, 'installed', current.error ?? 'Prepared Java inventory differs from the packaged catalog');
  assert.equal(current.instances, 0);
  return { version: current.jdtVersion, bytes: current.installedBytes };
}

/** @typedef {{name:string,pid:number,port:number,released:boolean,logs:{application:string,process:string,native:string}}} NativeDesktop */
/** @typedef {{released:boolean,desktops:NativeDesktop[]}} DesktopResources */

/** @param {{exe:string,port?:number,isolatedDesktop?:boolean,localAppData?:string,preparedJava?:string,performanceMonitor?:boolean,artifacts:string,errors:string[],resources:DesktopResources}} options */
export async function startDesktop(options) {
  const config = await desktopConfiguration(options.isolatedDesktop);
  const roaming = resolve(process.env.APPDATA ?? '', config.identifier);
  /** @type {[string, string]} */
  const directories = [roaming, resolve(process.env.LOCALAPPDATA ?? '', config.identifier)];
  /** @type {string[]} */
  const owned = [];
  /** @type {import('playwright').Browser | undefined} */
  let browser;
  /** @type {import('playwright').Page | undefined} */
  let main;
  /** @type {Awaited<ReturnType<typeof launchNative>>|undefined} */
  let host;
  /** @type {string[]} */
  const output = [];
  // Windows can reuse both PIDs in one report. A launch owns its logs even if it fails before spawning.
  const launch = options.resources.desktops.length + 1;
  const logs = {
    application: 'application-' + launch + '.log',
    process: 'process-' + launch + '.log',
    native: 'native-' + launch + '.log',
  };
  const nativeDesktop = { name: '', pid: 0, port: options.port ?? config.port, released: false, logs };
  options.resources.desktops.push(nativeDesktop);
  async function close() {
    let graceful;
    try {
      if (host && !host.exited && main && !main.isClosed()) {
        const app = host,
          page = main;
        await within('normal desktop application close', 15000, async (signal) => {
          for (const open of browser?.contexts()[0]?.pages() ?? []) {
            await open
              .getByRole('dialog')
              .getByRole('button', { name: /^(返回编辑|稍后处理)$/ })
              .evaluateAll((buttons) => {
                const button = /** @type {HTMLButtonElement|undefined} */ (buttons.at(-1));
                button?.click();
              });
          }
          if (signal.aborted) return;
          await page.evaluate('setTimeout(()=>{void ' + invoke + '("request_close",{scope:{kind:"application"}})},0)');
          while (!app.exited && !signal.aborted) {
            for (const open of browser?.contexts()[0]?.pages() ?? []) {
              // A dialog can disappear between two driver round trips.
              try {
                await open.locator('[role="dialog"] button').evaluateAll((buttons) => {
                  const discard = /** @type {HTMLButtonElement|undefined} */ (
                    buttons.find((button) => button.textContent.trim() === '放弃修改并关闭')
                  );
                  discard?.click();
                });
              } catch (error) {
                if (!open.isClosed()) throw error;
              }
            }
            if (!app.exited) await delay(50);
          }
        });
      }
    } catch (error) {
      graceful = error;
    }
    try {
      const code = host ? await host.close() : 0;
      nativeDesktop.released = true;
      assert.equal(code, 0, 'Desktop application exit code\n' + output.join(''));
    } catch (error) {
      if (!nativeDesktop.released) options.resources.released = false;
      if (graceful) throw new AggregateError([graceful, error], String(graceful) + '\n' + error, { cause: error });
      throw error;
    } finally {
      try {
        if (browser) await within('desktop debugger disconnect', 10000, () => browser?.close() ?? Promise.resolve());
      } catch (error) {
        options.resources.released = false;
        options.errors.push('Debugging connection release: ' + String(error));
      }
      if (host) {
        try {
          const data = await readFile(join(roaming, 'pyxis-ad-astra.log'));
          await writeFile(join(options.artifacts, logs.application), data, { flag: 'wx' });
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') options.errors.push('Application log: ' + String(error));
        }
      }
      if (!host || host.exited) {
        for (const directory of owned) {
          let errors = await removeTestTree(directory);
          for (let retry = 0; errors.length && retry < 20; retry++) {
            await delay(100);
            errors = await removeTestTree(directory);
          }
          options.errors.push(...errors.map((error) => error.message));
          if (errors.length) options.resources.released = false;
        }
      } else {
        options.resources.released = false;
        options.errors.push('Desktop process still owns its test directories: ' + host.pid);
      }
      await writeFile(join(options.artifacts, logs.process), output.join(''), { flag: 'wx' });
    }
    if (graceful) throw graceful;
  }
  try {
    const port = createServer();
    await new Promise((done, reject) => {
      port.once('error', reject);
      port.listen(nativeDesktop.port, '127.0.0.1', () => {
        const address = port.address();
        assert.ok(address && typeof address !== 'string');
        config.port = nativeDesktop.port = address.port;
        port.close(done);
      });
    });
    for (const directory of directories) {
      await mkdir(directory);
      owned.push(directory);
    }
    if (options.performanceMonitor)
      await writeFile(join(roaming, 'settings.json'), JSON.stringify({ performanceMonitorEnabled: true }), 'utf8');
    const app = await launchNative({
      exe: options.exe,
      isolated: config.isolation === 'win32-desktop',
      log: join(options.artifacts, logs.native),
      output,
      env: {
        ...process.env,
        LOCALAPPDATA: options.localAppData ?? directories[1],
        WEBVIEW2_USER_DATA_FOLDER: join(directories[1], 'profile-' + Date.now()),
      },
    });
    host = app;
    nativeDesktop.name = app.name;
    nativeDesktop.pid = app.pid;
    const webview = performance.now();
    // Process creation and WebView availability have independent clocks. Connect the driver exactly once.
    await until(
      async () => {
        if (app.exited) throw Error('Desktop application exited before the WebView was ready: ' + app.exitCode);
        try {
          const result = await fetch(config.endpoint + '/json/version', { signal: AbortSignal.timeout(5000) });
          if (!result.ok) throw Error('Desktop WebView discovery: ' + result.status);
          const version = await result.json();
          if (!version.webSocketDebuggerUrl) throw Error('Desktop debugger did not advertise a WebSocket');
          return true;
        } catch (error) {
          if (error instanceof TypeError && /** @type {NodeJS.ErrnoException|undefined} */ (error.cause)?.code === 'ECONNREFUSED')
            return false;
          throw error;
        }
      },
      'desktop debugging endpoint',
      15000,
    );
    output.push('WEBVIEW_AVAILABLE ' + Math.round(performance.now() - webview) + ' ms\n');
    browser = await chromium.connectOverCDP(config.endpoint, { timeout: 15000 });
    const connected = browser;
    const context = connected.contexts()[0];
    assert.ok(context);
    const observe = (/** @type {import('playwright').Page} */ page) => {
      page.on('pageerror', (error) => options.errors.push(error.message));
      page.on('console', (message) => {
        if (['warning', 'error'].includes(message.type())) options.errors.push(message.type() + ': ' + message.text());
      });
    };
    context.pages().forEach(observe);
    context.on('page', observe);
    await until(() => {
      main = context.pages().find((page) => page.url().startsWith('http://tauri.localhost'));
      return main;
    }, 'main desktop page');
    assert.ok(main);
    const page = main;
    await waitFor(page, 'document.querySelector("#app")?.__vue_app__?.config?.globalProperties?.$pinia?._s?.has("workspace")');
    const prepared = options.preparedJava ? await prepareJava(page, options.preparedJava, roaming) : undefined;
    const session = await context.newCDPSession(page);
    const environment = {
      isolation: config.isolation,
      ...(prepared ? { preparedJava: prepared } : {}),
      ...(options.performanceMonitor ? { performanceMonitor: true, toolCache: prepared ? 'java' : 'empty', osCache: 'retained' } : {}),
      browser: connected.version(),
      nativeDesktop,
      ...(await page.evaluate('({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})')),
    };
    return {
      main: page,
      context,
      session,
      environment,
      config,
      close,
      async disconnectDriver() {
        await browser?.close();
        browser = undefined;
        main = undefined;
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (release) {
      options.errors.push('Release: ' + String(release));
    }
    throw error;
  }
}

/** @param {import('playwright').Page} page @param {string} mod @param {string} game @param {string} table */
export async function openMod(page, mod, game, table) {
  const manifest = await page.evaluate(
    invoke + '("open_project_session",{payload:{modRoot:' + JSON.stringify(mod) + ',starsectorRoot:' + JSON.stringify(game) + '}})',
  );
  await page.evaluate(
    'window.__desktopTarget=' +
      JSON.stringify(manifest) +
      ';const stores=' +
      stores +
      ';const manifest=window.__desktopTarget;stores.get("project").registerProjectManifest(manifest);stores.get("csv-editor").initializeModTables({sessionId:manifest.sessionId,modRoot:manifest.modRoot,manifest});stores.get("workspace").registerMod({modRoot:manifest.modRoot,displayName:"Desktop sample",version:"1",status:"ready"});stores.get("csv-editor").switchTab(manifest.modRoot,' +
      JSON.stringify(table) +
      ');stores.get("workspace").activateModTable(manifest.modRoot);',
  );
  return manifest;
}

/** @param {Awaited<ReturnType<typeof startDesktop>>} app @param {{sessionId:string,modRoot:string,kind:import('../shared/performance-scenarios.mjs').ImmersiveKind,id:string}} identity @param {string|null} [rowKey] */
export async function openImmersiveWindow(app, identity, rowKey = null) {
  const before = new Set(app.context.pages());
  const began = performance.now();
  await app.main.evaluate(
    ({ identity, rowKey }) =>
      Reflect.get(globalThis, '__TAURI_INTERNALS__').invoke('request_window', {
        payload: {
          identity: { type: 'immersive', ...identity },
          title: 'Immersive performance ' + identity.kind,
          input: { kind: 'immersive-editor', rowKey },
          width: 1280,
          height: 860,
          minWidth: 430,
          minHeight: 480,
        },
      }),
    { identity, rowKey },
  );
  await until(() => app.context.pages().some((page) => !before.has(page)), 'immersive window created');
  const editor = app.context.pages().find((page) => !before.has(page));
  assert.ok(editor);
  await editor.getByRole('button', { name: '保存', exact: true }).waitFor();
  await until(() => editor.getByRole('button', { name: '保存', exact: true }).isEnabled(), 'immersive content ready');
  await editor.evaluate(() => new Promise((done) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(done))));
  const firstOpen = performance.now() - began;
  const firstOpenEnvironment = await editor.evaluate(() => ({
    width: globalThis.innerWidth,
    height: globalThis.innerHeight,
    dpr: globalThis.devicePixelRatio,
  }));
  await editor.evaluate(() => {
    const original = globalThis.window.fetch;
    Reflect.set(globalThis, '__immersiveCalls', []);
    globalThis.window.fetch = async function (input, init) {
      const start = performance.now();
      let failure;
      try {
        const response = await original.call(this, input, init);
        if (response.headers.get('Tauri-Response') === 'error') failure = await response.clone().text();
        return response;
      } finally {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === 'ipc.localhost') {
          const command = decodeURIComponent(url.pathname.slice(1));
          // Record the catalogue kind, never the draft sent through the same command.
          const catalog = command === 'query_joint_edit' && typeof init?.body === 'string' ? JSON.parse(init.body).payload.catalog : null;
          Reflect.get(globalThis, '__immersiveCalls').push({
            command,
            ...(catalog ? { catalog } : {}),
            ...(failure ? { failure } : {}),
            start,
            duration: performance.now() - start,
          });
        }
      }
    };
  });
  const session = await app.context.newCDPSession(editor);
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1.5, mobile: false });
  const viewport = await editor.evaluate(() => ({
    width: globalThis.innerWidth,
    height: globalThis.innerHeight,
    dpr: globalThis.devicePixelRatio,
  }));
  assert.deepEqual(viewport, { width: 1280, height: 860, dpr: 1.5 });
  return { editor, session, viewport, firstOpen, firstOpenEnvironment };
}
