import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { removeTestTree } from '../shared/test-workspace.mjs';
import { desktopConfiguration, stores, invoke, root } from './config.mjs';

export const delay = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
/** @param {() => Promise<unknown> | unknown} predicate @param {string} label @param {number} [timeout] */
export async function until(predicate, label, timeout = 30000) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    if (await predicate()) return;
    await delay(50);
  }
  throw Error('Timed out waiting for: ' + label);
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
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child;
  let exited = Promise.resolve();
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
    try {
      if (child?.exitCode === null && main && !main.isClosed()) {
        for (const page of browser?.contexts()[0]?.pages() ?? []) {
          await page
            .getByRole('dialog')
            .getByRole('button', { name: /^(返回编辑|稍后处理)$/ })
            .evaluateAll((buttons) => {
              const button = /** @type {HTMLButtonElement|undefined} */ (buttons.at(-1));
              button?.click();
            });
        }
        await main.evaluate('setTimeout(()=>{void ' + invoke + '("request_close",{scope:{kind:"application"}})},0)');
        await until(
          async () => {
            if (child?.exitCode !== null) return true;
            for (const page of browser?.contexts()[0]?.pages() ?? []) {
              // A dialog can disappear between two driver round trips. Select and activate the close decision atomically.
              try {
                await page.locator('[role="dialog"] button').evaluateAll((buttons) => {
                  const discard = /** @type {HTMLButtonElement|undefined} */ (
                    buttons.find((button) => button.textContent.trim() === '放弃修改并关闭')
                  );
                  discard?.click();
                });
              } catch (error) {
                if (!page.isClosed()) throw error;
              }
            }
            return false;
          },
          'normal desktop application close',
          15000,
        );
      } else if (child?.exitCode === null && child.pid) {
        child.stdin?.end('close\n');
        await until(() => child?.exitCode !== null, 'startup window close', 15000);
      }
      await exited;
      if (nativeDesktop.name) {
        await promisify(execFile)(
          'pwsh',
          ['-NoProfile', '-File', resolve(root, 'scripts/desktop/desktop-host.ps1'), '-VerifyDesktop', nativeDesktop.name],
          { windowsHide: true },
        );
      }
      nativeDesktop.released = true;
      assert.equal(child?.exitCode ?? 0, 0, 'Desktop application exit code');
    } finally {
      try {
        await browser?.close();
      } catch (error) {
        options.resources.released = false;
        options.errors.push('Debugging connection release: ' + String(error));
      }
      if (child?.pid) {
        try {
          const data = await readFile(join(roaming, 'pyxis-ad-astra.log'));
          await writeFile(join(options.artifacts, logs.application), data, { flag: 'wx' });
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') options.errors.push('Application log: ' + String(error));
        }
      }
      if (!child?.pid || child.exitCode !== null) {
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
        child.unref();
        options.resources.released = false;
        options.errors.push('Desktop process still owns its test directories: ' + child.pid);
      }
      await writeFile(join(options.artifacts, logs.process), output.join(''), { flag: 'wx' });
    }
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
    child = spawn(
      'pwsh',
      [
        '-NoProfile',
        '-File',
        resolve(root, 'scripts/desktop/desktop-host.ps1'),
        config.isolation === 'win32-desktop' ? '-IsolatedDesktop' : '-UserDesktop',
        '-Executable',
        options.exe,
        '-Log',
        join(options.artifacts, logs.native),
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          LOCALAPPDATA: options.localAppData ?? directories[1],
          WEBVIEW2_USER_DATA_FOLDER: join(directories[1], 'profile-' + Date.now()),
        },
      },
    );
    assert.ok(child.stdout);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.startsWith('DESKTOP_START ')) Object.assign(nativeDesktop, JSON.parse(line.slice(14)));
    });
    child.stdout?.on('data', (data) => output.push(String(data)));
    child.stderr?.on('data', (data) => output.push(String(data)));
    /** @type {Error | undefined} */
    let launchError;
    child.once('error', (error) => {
      launchError = error;
    });
    exited = new Promise((done) => child?.once('close', () => done()));
    await until(
      async () => {
        if (launchError) throw launchError;
        if (child?.exitCode !== null) throw Error('Desktop application exited before the WebView was ready: ' + child?.exitCode);
        try {
          browser = await chromium.connectOverCDP(config.endpoint, { timeout: 1000 });
          return true;
        } catch (error) {
          output.push(String(error) + '\n');
          return false;
        }
      },
      'desktop debugging connection',
      15000,
    );
    assert.ok(browser);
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
