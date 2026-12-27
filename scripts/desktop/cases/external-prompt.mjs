import assert from 'node:assert/strict';
import { isAbsolute, relative, toNamespacedPath } from 'node:path';

/** @param {import('playwright').Page} page @param {string} exe @param {string} mod */
export async function copyPrompt(page, exe, mod) {
  await page.getByRole('button', { name: '工作区菜单', exact: true }).click();
  const menu = page.locator('.titlebar-workspace-menu');
  const buttons = menu.getByRole('button');
  await buttons.last().waitFor();
  assert.deepEqual((await buttons.allTextContents()).map((name) => name.trim()).slice(-2), ['关于', '复制 MCP 提示词']);
  // Windows desktops in the same window station share a clipboard. Capture the plugin
  // payload privately and block Wry's fallback transport before activating the button.
  const sink = await page.evaluateHandle(() => {
    const native = Reflect.get(globalThis, 'chrome').webview;
    const send = native.postMessage;
    const fetch = globalThis.window.fetch;
    const state = { queries: 0, writes: /** @type {string[]} */ ([]) };
    const clipboard = 'plugin:clipboard-manager|';
    function guard(/** @type {unknown} */ payload) {
      if (String(payload).includes(clipboard)) throw Error('Native clipboard disabled for desktop testing');
      return send.call(native, payload);
    }
    if (!Reflect.set(native, 'postMessage', guard) || Reflect.get(globalThis, 'chrome').webview.postMessage !== guard)
      throw Error('Unable to isolate the desktop clipboard');
    globalThis.window.fetch = async function (input, init) {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'ipc.localhost') {
        const command = decodeURIComponent(url.pathname.slice(1));
        if (command === 'query_mcp_executable') state.queries++;
        if (command.startsWith(clipboard)) {
          if (command !== clipboard + 'write_text') throw Error('Unexpected clipboard operation');
          state.writes.push(String(init?.body));
          return new Response('null', { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } });
        }
      }
      return fetch.call(this, input, init);
    };
    // Keep the isolation until this WebView closes, including a late reply after a failed check.
    return state;
  });
  try {
    await menu.getByRole('button', { name: '复制 MCP 提示词', exact: true }).click();
    await page.getByText('MCP 提示词已复制', { exact: true }).first().waitFor();
    const { queries, writes } = await sink.jsonValue();
    assert.equal(queries, 1);
    assert.equal(writes.length, 1);
    assert.ok(writes[0]);
    const prompt = /** @type {string} */ (JSON.parse(writes[0]).text);
    assert.match(prompt, /cli --help.*mcp --help/);
    assert.match(prompt, /MCP stdio/);
    assert.match(prompt, /--context desktop/);
    assert.match(prompt, /planId.*operations/);
    assert.match(prompt, /--access apply.*change_apply/);
    assert.match(prompt, /change_verify.*files/);
    assert.ok(!prompt.includes(mod) && !prompt.includes(JSON.stringify(mod).slice(1, -1)) && !prompt.includes('desktop_sample'));
    const json = prompt.split('\n').find((line) => line.startsWith('{'));
    assert.ok(json);
    const { command, args } = /** @type {{command:string,args:string[]}} */ (JSON.parse(json));
    assert.ok(isAbsolute(command));
    assert.equal(relative(toNamespacedPath(command), toNamespacedPath(exe)), '');
    assert.deepEqual(args, ['mcp', '--project', '<用户授权的 Mod 根目录>', '--access', 'propose']);
    return { command, args };
  } finally {
    await sink.dispose();
  }
}
