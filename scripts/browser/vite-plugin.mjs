import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const OPERATION_VERSION = 4;

export const root = fileURLToPath(new URL('../../', import.meta.url));
/** @param {'preview' | 'testbed'} mode */
export function browserTestPlugin(mode = 'preview') {
  const entry = 'src/test/browser/' + mode + '/entry.ts';
  /** @type {Record<string, string>} */
  let metadata;
  let base = '/';
  /** @type {Map<string, string | null>} */
  const textVersions = new Map();
  /** @param {string} text */
  const version = (text) => createHash('sha256').update(text).digest('hex');
  /** @satisfies {import('vite').Plugin} */
  const plugin = {
    name: 'browser-simulation',
    configResolved(config) {
      base = config.base;
    },
    async config(config, environment) {
      // The checkout itself may live under a different worktree's ignored directory.
      const checkout = resolve(config.root ?? root);
      const excluded = [resolve(checkout, 'src-tauri/target'), resolve(checkout, '.zcode/plans')];
      /** @param {string} file */
      function ignored(file) {
        const path = resolve(checkout, file);
        return excluded.some((directory) => path === directory || path.startsWith(directory + sep));
      }
      const paths = [];
      const media = [];
      for (const folder of ['src', 'schemas', 'scripts/browser', 'scripts/shared']) {
        for (const path of await readdir(root + folder, { recursive: true }))
          if (/\.(vue|ts|mjs|mts|css|json|csv|ship|skin|wpn|proj|variant|system|skill|faction|txt)$/.test(path))
            paths.push(folder + '/' + path.replaceAll('\\', '/'));
          else if (/\.(png|jpg|jpeg|ogg|svg|fnt|java)$/.test(path)) media.push(folder + '/' + path.replaceAll('\\', '/'));
      }
      paths.push('package-lock.json', 'vite.config.ts');
      paths.sort();
      const sources = await Promise.all(paths.map((path) => readFile(root + path, 'utf8')));
      const hash = createHash('sha256');
      if (environment.command === 'serve')
        paths.forEach((path, index) =>
          textVersions.set(root.replaceAll('\\', '/') + path, version(/** @type {string} */ (sources[index]))),
        );
      paths.forEach((path, index) =>
        hash
          .update(path)
          .update('\0')
          .update(/** @type {string} */ (sources[index]))
          .update('\0'),
      );
      // Media affects the build identity but does not contribute text to the generated font.
      media.sort();
      const bytes = await Promise.all(media.map((path) => readFile(root + path)));
      media.forEach((path, index) =>
        hash
          .update(path)
          .update('\0')
          .update(/** @type {Buffer} */ (bytes[index]))
          .update('\0'),
      );
      metadata = {
        sourceHash: hash.digest('hex'),
        operationVersion: String(OPERATION_VERSION),
        build: environment.command + ':' + environment.mode,
        mode,
      };
      const characters = [
        ...new Set(
          ' ?' +
            Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join('') +
            (sources.join('').match(/[\u00a0-\uffef]/g) ?? []).join(''),
        ),
      ].join('');
      return {
        cacheDir: root + 'node_modules/.cache/browser/vite-' + mode,
        server: { watch: { ignored: [ignored] } },
        define: { __BROWSER_FONT_CHARS__: JSON.stringify(characters) },
        resolve: {
          alias: [
            '@tauri-apps/api/core',
            '@tauri-apps/api/event',
            '@tauri-apps/api/window',
            '@tauri-apps/api/app',
            '@tauri-apps/plugin-dialog',
            '@tauri-apps/plugin-clipboard-manager',
          ].map((find) => ({
            find,
            replacement: root + 'src/test/browser/runtime/native.ts',
          })),
        },
      };
    },
    hotUpdate: {
      order: 'pre',
      // Windows can report an access-time change as an update. Only suppress an identical source, never creation or deletion.
      /** @param {Pick<import('vite').HotUpdateOptions,'type'|'file'|'read'>} change */
      async handler({ type, file, read }) {
        if (!textVersions.has(file)) return;
        if (type === 'delete') {
          textVersions.set(file, null);
          return;
        }
        const next = version(await read());
        if (type === 'update' && textVersions.get(file) === next) return [];
        textVersions.set(file, next);
        return undefined;
      },
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0];
        if (path === '/environment') {
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(metadata));
        } else if (path === '/testbed/' || path === '/testbed') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html('/src/test/browser/testbed/entry.ts', '', 'testbed'));
        } else if (path === '/testbed/environment') {
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(metadata));
        } else if (path === '/') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html('/' + entry, '', mode));
        } else next();
      });
    },
    generateBundle(_options, bundle) {
      let script = '',
        styles = '';
      const hash = createHash('sha256');
      for (const name of Object.keys(bundle).sort()) {
        const item = /** @type {(typeof bundle)[string]} */ (bundle[name]);
        hash.update(name).update(item.type === 'chunk' ? item.code : item.source);
        if (item.type === 'chunk' && item.isEntry) script = base + item.fileName;
        if (item.fileName.endsWith('.css')) styles += '<link rel="stylesheet" href="' + base + item.fileName + '">';
      }
      metadata.buildHash = hash.digest('hex');
      this.emitFile({ type: 'asset', fileName: 'index.html', source: html(script, styles, mode) });
      this.emitFile({ type: 'asset', fileName: 'environment.json', source: JSON.stringify(metadata) });
    },
  };
  return plugin;
}
/** @param {string} script @param {string} styles @param {string} mode */
function html(script, styles, mode) {
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    (mode === 'preview' ? '前端测试工作区' : '性能测试台') +
    '</title>' +
    styles +
    '</head><body><div id="controls"></div><div id="app"></div><script type="module" src="' +
    script +
    '"></script></body></html>'
  );
}
