import { scenarios, scenarioHref, workspaceEntries, sampleLabels, sampleSelector, type ScenarioOptions } from './scenarios';
import { listen, eventListenerCount } from '../runtime/events';
import type { BrowserWorkspace } from '../workspace-runtime';
import { workspaceClient } from '../workspace-client';
import { createApp, watch } from 'vue';
import { readBrowserLocation, locationHref } from '../location';
import { startBrowserRouting, showLocationError } from '../routing';
import type { BrowserLocation } from '../location';
import { until } from '../timing';
import appIcon from '@/assets/app-icon.svg';
import { mountSceneAppearance } from '../appearance';
import { mountBrowserHeader } from '../header';
import '@/styles/style.css';
import '../browser.css';

const query = new URLSearchParams(location.search);
if (query.get('view') === 'testbed') window.location.replace(new URL('testbed/' + location.search, location.href).href);
Object.assign(globalThis, {
  browserScenarios: scenarios.map((scene) => ({ ...scene, href: scenarioHref(scene.id) })),
  browserWorkspaceEntries: workspaceEntries,
});
const icon = document.createElement('link');
icon.rel = 'icon';
icon.href = appIcon;
document.head.append(icon);
document.title =
  import.meta.env.VITE_BROWSER_DEMO === true
    ? '星界罗盘 · 浏览器演示'
    : query.has('scene')
      ? '前端场景预览'
      : query.has('window')
        ? '应用子窗口 · 浏览器验收'
        : '前端测试工作区';
if ((!query.has('scene') || (query.get('view') !== 'scene' && query.has('view'))) && !query.has('window')) {
  void startWorkspace().catch(showLocationError);
} else {
  document.body.dataset.workspaceBridge = String(Boolean(workspaceClient()));
  void workspaceWindows().catch((error) => {
    const output = document.createElement('pre');
    const workspace = workspaceClient();
    output.textContent =
      (error instanceof Error ? (error.stack ?? error.message) : String(error)) +
      '\n' +
      JSON.stringify(workspace?.calls.slice(-5)) +
      '\n' +
      JSON.stringify([...(workspace?.windows.keys() ?? [])]);
    document.querySelector('#app')?.replaceChildren(output);
  });
}
async function startWorkspace() {
  document.body.classList.add('browser-preview-layout');
  const controls = document.querySelector<HTMLElement>('#controls')!;
  controls.replaceChildren();
  const [{ createBrowserWorkspace }, { default: WorkspaceShell }] = await Promise.all([
    import('../workspace-runtime'),
    import('./WorkspaceShell.vue'),
  ]);
  await import('./game-files');
  const workspace = createBrowserWorkspace(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  (window as Window & { browserWorkspace?: typeof workspace }).browserWorkspace = workspace;
  createApp(WorkspaceShell, { workspace }).mount('#app');
  const requested = readBrowserLocation(location.search);
  if (query.has('navigation')) await navigateInitial(workspace, query.get('navigation')!);
  if (query.has('page')) await navigateGlobal(query.get('page')!);
  if (requested.sampleWindow) {
    const kinds = {
      'code-window': 'code-editor',
      'spec-window': 'editor',
      'text-window': 'text-editor',
      'immersive-window': 'immersive-editor',
      'preview-window': 'weapon-fire-preview',
    } as const;
    await workspace.openSampleWindow(kinds[requested.sampleWindow]);
  }
  if (query.has('view')) {
    startBrowserRouting(workspace, requested);
    return;
  }
  await until(() => workspace.locations.clients.has('main'), '链接定位入口');
  const child = [...workspace.windows.keys()].findLast((label) => label !== 'main');
  if (child) await until(() => workspace.locations.clients.has(child), '子窗口链接入口');
  const initial = workspace.locations.clients.get(child ?? 'main')!.read() ?? { view: 'workspace' };
  if (requested.sampleWindow) initial.sampleWindow = requested.sampleWindow;
  startBrowserRouting(workspace, initial);
}
async function navigateInitial(workspace: BrowserWorkspace, id: string) {
  const item = workspace.navigation.find((entry) => entry.id === id)!;
  const frame = () => document.querySelector<HTMLIFrameElement>('iframe[data-window="main"]')!.contentDocument!;
  await until(() => Boolean(frame()?.querySelector('.mod-card-actions button')), '工作区入口');
  frame().querySelector<HTMLButtonElement>('.mod-card-actions button')!.click();
  const button = () =>
    [...frame().querySelectorAll<HTMLButtonElement>('.mod-navigation-button')].find(
      (entry) => entry.querySelector('.mod-navigation-button-label')!.textContent === item.label,
    );
  await until(() => Boolean(button()), item.label);
  button()!.click();
}
async function navigateGlobal(page: string) {
  const frame = () => document.querySelector<HTMLIFrameElement>('iframe[data-window="main"]')!.contentDocument!;
  await until(() => Boolean(frame()?.querySelector('[aria-label="工作区菜单"]')), '工作区菜单');
  frame().querySelector<HTMLButtonElement>('[aria-label="工作区菜单"]')!.click();
  const item = () =>
    [...frame().querySelectorAll<HTMLButtonElement>('.titlebar-workspace-menu button')].find(
      (button) => button.textContent?.trim() === (page === 'settings' ? '设置' : '关于'),
    );
  await until(() => Boolean(item()), '全局页面');
  item()!.click();
}
async function workspaceWindows() {
  if (query.has('window')) {
    const { mountBrowserWindow } = await import('../windows');
    await mountBrowserWindow();
  } else if (query.has('scene')) await startScene();
}
async function startScene() {
  const destination = query.has('view') ? readBrowserLocation(location.search) : readBrowserLocation('view=scene&' + query.toString());
  const definition = scenarios.find((scene) => scene.id === destination.scene)!;
  document.body.classList.add('browser-preview', 'browser-preview-layout');
  const controls = document.querySelector<HTMLElement>('#controls')!;
  controls.className = 'browser-controls browser-chrome';
  controls.innerHTML =
    '<div id="browser-header"></div><div class="testbed-actions"><a href="' +
    import.meta.env.BASE_URL +
    '">完整测试工作区</a><details class="workbench-menu workbench-catalog"><summary>场景目录</summary><nav class="workbench-menu-panel workbench-catalog-panel">' +
    scenarios.map((item) => '<a href="' + scenarioHref(item.id) + '">' + item.label + '</a>').join('') +
    '</nav></details><label ' +
    (definition.samples.length === 1 ? 'hidden' : '') +
    '>样本 <select id="sample" aria-label="场景样本">' +
    definition.samples.map((id) => '<option value="' + id + '">' + (sampleLabels[id] ?? performanceLabel(id)) + '</option>').join('') +
    '</select></label><label ' +
    (definition.id !== 'pickers' ? 'hidden' : '') +
    '>来源 <select id="source" aria-label="候选来源"><option value="mod">本 Mod</option><option value="core">原版</option><option value="all">全部来源</option></select></label><button id="reopen">重新打开</button><button id="reset">恢复样本</button>' +
    '<button id="close">关闭场景</button><div id="appearance"></div><span id="status" role="status">正在准备</span></div>';
  const element = document.querySelector<HTMLElement>('#app')!;
  const status = document.querySelector<HTMLElement>('#status')!;
  mountBrowserHeader(
    document.querySelector<HTMLElement>('#browser-header')!,
    definition.label,
    controls.querySelector<HTMLElement>('.testbed-actions')!,
    status,
  );
  const [{ createBrowserHost }, { createGamePreview }] = await Promise.all([import('../host'), import('./game-preview')]);
  await import('./game-files');
  const host = createBrowserHost(element);
  let appearance: ReturnType<typeof mountSceneAppearance> | undefined;
  const options: ScenarioOptions = {
    scene: definition.samples[0]!,
    count: destination.count ?? 30,
    resourceSize: destination.resourceSize ?? 0,
    monitor: false,
    accent: destination.accent,
    theme: (query.get('theme') as ScenarioOptions['theme']) ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  };
  document.querySelector<HTMLSelectElement>('#sample')!.value = destination.sample!;
  if (destination.source) document.querySelector<HTMLSelectElement>('#source')!.value = destination.source;
  let restoringLocation = false;
  let stopAppearance = () => {};
  function publishScene() {
    if (restoringLocation || !host.model || status.dataset.ready !== 'true') return;
    const target: BrowserLocation = {
      ...destination,
      view: 'scene',
      scene: definition.id,
      sample: options.scene,
      source: options.source,
      theme: host.settings.theme,
      accent: host.settings.accent,
    };
    const href = locationHref(target);
    if (href !== location.pathname + location.search) history.pushState(null, '', href);
  }
  async function show(reset = false) {
    delete status.dataset.ready;
    controls.querySelectorAll<HTMLButtonElement>('button').forEach((button) => (button.disabled = true));
    try {
      stopAppearance();
      appearance?.unmount();
      if (!restoringLocation && host.model) {
        options.theme = host.settings.theme;
        options.accent = host.settings.accent;
      }
      options.scene = document.querySelector<HTMLSelectElement>('#sample')!.value as ScenarioOptions['scene'];
      options.source = document.querySelector<HTMLSelectElement>('#source')!.value as ScenarioOptions['source'];
      const model = reset || !host.model ? createGamePreview(options, destination.mod, destination.id) : host.model;
      if (query.has('readFailure')) model.failures.set('query_joint_edit', '样本来源读取失败，请重试');
      await host.open(model);
      await until(() => Boolean(element.querySelector(sampleSelector(options.scene))), definition.label);
      appearance = mountSceneAppearance(document.querySelector<HTMLElement>('#appearance')!, host);
      appearance.mount('#appearance');
      status.textContent = definition.operations.join(' · ');
      status.dataset.ready = 'true';
      publishScene();
      stopAppearance = watch(() => [host.settings.theme, host.settings.accent], publishScene);
      document.body.dataset.locationReady = 'true';
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
      status.dataset.ready = 'false';
    } finally {
      controls.querySelectorAll<HTMLButtonElement>('button').forEach((button) => (button.disabled = false));
    }
  }
  document.querySelector<HTMLButtonElement>('#reopen')!.onclick = () => void show();
  document.querySelector<HTMLButtonElement>('#reset')!.onclick = () => void show(true);
  document.querySelector<HTMLSelectElement>('#sample')!.onchange = () => void show(true);
  document.querySelector<HTMLSelectElement>('#source')!.onchange = () => void show(true);
  async function close() {
    stopAppearance();
    appearance?.unmount();
    appearance = undefined;
    await host.close();
    status.textContent = '已关闭';
    status.dataset.ready = 'false';
  }
  document.querySelector<HTMLButtonElement>('#close')!.onclick = () => void close();
  void listen('browser-close', close);
  Object.assign(globalThis, { browserTest: { host, eventListenerCount } });
  window.addEventListener('popstate', () => {
    const target = readBrowserLocation(location.search);
    if (target.view !== 'scene' || target.scene !== definition.id) {
      location.reload();
      return;
    }
    destination.sample = target.sample;
    destination.source = target.source;
    options.theme = target.theme ?? options.theme;
    options.accent = target.accent;
    document.querySelector<HTMLSelectElement>('#sample')!.value = target.sample!;
    if (target.source) document.querySelector<HTMLSelectElement>('#source')!.value = target.source;
    restoringLocation = true;
    void show(true).finally(() => {
      restoringLocation = false;
    });
  });
  void show();
}
function performanceLabel(id: ScenarioOptions['scene']) {
  return sampleLabels[id] ?? id;
}
