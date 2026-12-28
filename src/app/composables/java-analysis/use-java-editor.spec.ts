import { useCodeProblems } from '@/app/composables/code-editor/use-code-problems';
import { useCodeAnalysisSync } from '@/app/composables/code-editor/use-code-analysis-sync';
import { AppError } from '@/shared/lib/errors';
import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Transaction } from '@codemirror/state';
import { nextTick, ref, watch } from 'vue';
import { useApiBrowser } from './use-api-browser';
import { mountSetup } from '@/test/unit/mount-setup';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { initializeSettingsStore } from '@/stores/settings.store';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useJavaActions } from '@/app/composables/java-analysis/use-java-actions';
import type {
  startJavaEditor,
  syncJavaEditor,
  browseJavaEditor,
  inspectJavaEditor,
  assistJavaEditor,
  refreshJavaSources,
} from '@/services/java-analysis.service';
import type { JavaInspection, JavaAssistance } from '@/shared/types';
import { showTooltip } from '@codemirror/view';
import { completionStatus, startCompletion } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import { onTestFinished } from 'vitest';
import type * as AppLogQueueModule from '@/shared/runtime/app-log-queue';
import { dispatchProjectChangeFixture, committedChangeFixture } from '@/test/unit/project-changes';
import { savedWriteFixture } from '@/test/fixtures/write-result';

const mocks = vi.hoisted(() => ({
  start: vi.fn<typeof startJavaEditor>(),
  sync: vi.fn<typeof syncJavaEditor>(),
  refreshSources: vi.fn<typeof refreshJavaSources>(),
  readProject: vi.fn(async () => {}),
  sources: vi.fn(async () => {}),
  browse: vi.fn<typeof browseJavaEditor>(),
  inspect: vi.fn<typeof inspectJavaEditor>(),
  assist: vi.fn<typeof assistJavaEditor>(),
  close: vi.fn(async () => {}),
  invalidate: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));
vi.mock('@/shared/runtime/app-log-queue', async (importOriginal) => ({
  ...(await importOriginal<typeof AppLogQueueModule>()),
  recordQueuedLog: mocks.log,
}));
vi.mock('@/services/java-analysis.service', () => ({
  startJavaEditor: mocks.start,
  syncJavaEditor: mocks.sync,
  refreshJavaSources: mocks.refreshSources,
  browseJavaEditor: mocks.browse,
  inspectJavaEditor: mocks.inspect,
  assistJavaEditor: mocks.assist,
  closeJavaEditor: mocks.close,
}));
vi.mock('@/services/text-file-editing.service', () => ({
  loadTextFile: async (_session: string, _root: string, path: string) => {
    if (path.endsWith('/Absent.java')) throw Error('sample file unavailable');
    return {
      path,
      text: '// 星🪐\r\nclass Orbit {}',
      entity: null,
      baseVersions: [],
    };
  },
}));
vi.mock('@/services/code-editor.service', () => ({ subscribeCodeEditor: async () => {}, finishCodeEditorOpen: async () => {} }));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => await import('@/test/unit/project-changes'));
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({ error: vi.fn(), info: mocks.info, choose: async () => 'discard' }),
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.start.mockResolvedValue();
  mocks.sync.mockResolvedValue();
  mocks.inspect.mockImplementation(async (file, _offset, purpose) => ({
    purpose,
    project: 'session:sample',
    revision: 2,
    file,
    version: 2,
    source: null,
    origin: null,
    binding: null,
    diagnostics: [],
    outline: [],
    locations: [],
  }));
});
afterEach(() => {
  vi.useRealTimers();
});
async function open() {
  const mounted = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    const analysis = useJavaEditor(host, 'M:/sample');
    useCodeAnalysisSync(
      { sessionId: 'sample', modRoot: 'M:/sample' },
      () => ['M:/sample/src'],
      mocks.readProject,
      mocks.sources,
      analysis.refreshSources,
      mocks.invalidate,
    );
    return {
      host,
      analysis,
      actions: useJavaActions(host, analysis, useTextFileBatch(host, { sessionId: 'sample', modRoot: 'M:/sample' }).apply),
    };
  });
  await mounted.value.host.ready;
  await mounted.value.host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
  return { ...mounted, ...mounted.value, document: mounted.value.host.active.value! };
}
it('queries the clicked import name using its raw CRLF offset and preserves the old selection', async () => {
  const { analysis, document } = await open();
  document.setText('// 星🪐\r\nimport pkg.Library;\r\nclass Orbit {}');
  await analysis.start();
  document.document.locate(3, 7);
  const before = document.document.state.value.selection;
  await analysis.navigate('declaration', 17);
  expect(mocks.inspect).toHaveBeenLastCalledWith(document.path.value, 18, 'declaration');
  expect(document.document.state.value.selection).toBe(before);
});

it('ends cancelled completion before it reaches the JVM queue and skips unavailable analysis', async () => {
  const { analysis } = await open();
  expect(await analysis.assist('complete', 6)).toBeNull();
  await analysis.start();
  const blocking = analysis.refresh();
  let current = true;
  const pending = analysis.assist('complete', 6, null, {}, 0, () => current);
  current = false;
  await blocking;
  expect(await pending).toBeNull();
  expect(mocks.assist).not.toHaveBeenCalled();
});

it('uses the engine source extension and refreshes parameters after typed delimiters', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  onTestFinished(() => frames.mockRestore());
  const { analysis, actions, document } = await open();
  expect(analysis.supports({ ...document, path: ref('M:/sample/src/Orbit.JAVA') })).toBe(false);
  document.setText('class Orbit {void run(){call}}');
  await analysis.start();
  mocks.assist.mockResolvedValue({
    assistance: true,
    purpose: 'signature',
    project: 'sample',
    revision: 2,
    version: 2,
    file: document.path.value,
    argument: 0,
    files: [],
    choices: [],
    conflicts: [],
    candidates: [{ label: 'call', text: 'call()', detail: 'void (int)', from: 0, to: 0, relevance: 1 }],
  });
  document.document.configureSurface(actions.extensions.value);
  const view = new EditorView({
    state: document.document.state.value,
    dispatchTransactions(transactions, editor) {
      editor.update(transactions);
      document.document.dispatchTransactions(transactions);
    },
  });
  onTestFinished(() => view.destroy());
  const position = view.state.doc.toString().indexOf('call') + 4;
  view.dispatch({ changes: { from: position, insert: '(' }, selection: { anchor: position + 1 }, userEvent: 'input.type' });
  await flushPromises();
  expect(mocks.assist).toHaveBeenCalledWith(document.path.value, position + 1, 'signature', null, {}, 0);
  document.document.configureSurface(actions.extensions.value);
  view.setState(document.document.state.value);
  const result = document.document.state.value.facet(showTooltip).filter(Boolean);
  expect(result).toHaveLength(1);
  expect(result[0]?.pos).toBe(position + 1);
  mocks.assist.mockClear();
  startCompletion(view);
  await vi.waitFor(() => expect(mocks.assist).toHaveBeenCalled());
  expect(mocks.assist.mock.calls[0]![2]).toBe('complete');
});
function apiWindow() {
  vi.useFakeTimers();
  const mounted = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    const analysis = useJavaEditor(host, 'M:/sample');
    const visible = ref(false);
    const api = useApiBrowser(analysis, () => visible.value);
    const alerts: string[] = [];
    watch(analysis.problem, (value) => alerts.push(value), { flush: 'sync' });
    return { host, analysis, api, visible, alerts };
  });
  mocks.browse.mockImplementation(async ({ purpose }) => ({
    purpose,
    project: 'sample',
    revision: 1,
    entries: [],
    total: 0,
    locations: [],
    parents: [],
    declaration: null,
  }));
  return { ...mounted.value, wrapper: mounted.wrapper };
}

async function advance(ms = 1000) {
  await nextTick();
  await vi.advanceTimersByTimeAsync(ms);
}

it.each(['apiPackages', 'apiTypes', 'apiMethods', 'type', 'member'] as const)(
  'ends a failed %s startup once and waits for an explicit retry',
  async (purpose) => {
    const { host, api, analysis, visible, alerts } = apiWindow();
    await host.ready;
    mocks.start.mockRejectedValue(new Error('Component unavailable'));
    if (purpose === 'member')
      api.choose({ kind: 'field', typeName: 'Sample', name: 'value', key: 'value', origin: 'lib', signature: 'int value' });
    else if (purpose === 'type') api.follow('Sample');
    else api.search(purpose);
    visible.value = true;
    await advance(5000);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.log).toHaveBeenCalledOnce();
    expect(mocks.browse).not.toHaveBeenCalled();
    expect(api.pending.value).toBe(false);
    expect(api.ready.value).toBe(false);
    expect(analysis.problem.value).toContain('Component unavailable');
    await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
    host.active.value!.setText('class Changed {}');
    await advance();
    api.search('apiMethods', 'orb');
    await advance();
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(api.pending.value).toBe(false);
    api.refresh();
    await advance();
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.log).toHaveBeenCalledTimes(2);
    expect(alerts).toEqual([analysis.problem.value]);
    mocks.start.mockResolvedValue();
    await analysis.start();
    await advance();
    expect(mocks.start).toHaveBeenCalledTimes(3);
    expect(mocks.sync).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ source: 'class Changed {}' })]);
    expect(mocks.browse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: 'apiMethods', query: 'orb' }));
    expect(api.ready.value).toBe(true);
    expect(api.pending.value).toBe(false);
    expect(analysis.problem.value).toBe('');
  },
);

it('queries as soon as startup finishes, refreshes changed drafts once and stops when hidden', async () => {
  const { api, host, visible } = apiWindow();
  await host.ready;
  await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
  visible.value = true;
  await advance(10);
  expect(api.ready.value).toBe(true);
  expect(mocks.browse).toHaveBeenCalledOnce();
  host.active.value!.setText('class First {}');
  await advance(150);
  host.active.value!.setText('class Last {}');
  await advance(299);
  expect(mocks.browse).toHaveBeenCalledOnce();
  await advance();
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  const baseline = mocks.sync.mock.calls[0]![0][0]!.source!;
  const update = mocks.sync.mock.calls[1]![0][0]!;
  expect(baseline).toBe('// 星🪐\r\nclass Orbit {}');
  expect(update.source).toBeNull();
  expect(update.edits.reduceRight((text, { from, to, text: insert }) => text.slice(0, from) + insert + text.slice(to), baseline)).toBe(
    'class Last {}',
  );
  expect(mocks.sync.mock.invocationCallOrder[1]).toBeLessThan(mocks.browse.mock.invocationCallOrder[1]!);
  expect(mocks.browse).toHaveBeenCalledTimes(2);
  expect(mocks.start).toHaveBeenCalledOnce();
  host.active.value!.setText('class Hidden {}');
  visible.value = false;
  await advance();
  expect(mocks.browse).toHaveBeenCalledTimes(2);
  expect(api.pending.value).toBe(false);
});

it('shares a slow failed startup, retries the latest search once and leaves query errors local', async () => {
  const { api, host, visible, analysis } = apiWindow();
  await host.ready;
  mocks.start.mockImplementationOnce(() => new Promise((_, reject) => setTimeout(() => reject(new Error('Launch rejected')), 700)));
  visible.value = true;
  await advance(350);
  api.search('apiTypes', 'Orbit');
  await advance();
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(api.pending.value).toBe(false);
  expect(analysis.problem.value).toContain('Launch rejected');
  expect(api.problem.value).toBe('');
  mocks.browse.mockRejectedValueOnce(new Error('Lookup rejected'));
  api.refresh();
  await advance();
  expect(analysis.problem.value).toBe('');
  expect(api.problem.value).toBe('Lookup rejected');
  expect(mocks.browse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: 'Orbit' }));
  api.refresh();
  await advance();
  expect(mocks.start).toHaveBeenCalledTimes(2);
  expect(mocks.browse).toHaveBeenCalledTimes(2);
  expect(api.ready.value).toBe(true);
  expect(api.problem.value).toBe('');
});

it('releases a window closed during startup without publishing or querying the hidden API', async () => {
  const { wrapper, visible, analysis, host } = apiWindow();
  await host.ready;
  mocks.start.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 700)));
  visible.value = true;
  await advance(350);
  wrapper.unmount();
  await advance();
  await analysis.settle();
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.browse).not.toHaveBeenCalled();
  expect(mocks.log).not.toHaveBeenCalled();
});

it('holds the failure during a slow retry and uses only the last visible search after recovery', async () => {
  const { api, host, analysis, alerts, visible } = apiWindow();
  await host.ready;
  mocks.start.mockRejectedValueOnce(new Error('Start failed'));
  await analysis.start();
  visible.value = true;
  await advance();
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(api.pending.value).toBe(false);
  mocks.start.mockImplementationOnce(() => new Promise((done) => setTimeout(done, 1200)));
  api.refresh();
  await advance(350);
  expect(api.pending.value).toBe(true);
  expect(alerts).toEqual(['Start failed']);
  api.search('apiTypes', 'Previous');
  await advance(350);
  api.search('apiMethods', 'Latest');
  api.refresh();
  await advance(350);
  expect(mocks.browse).not.toHaveBeenCalled();
  expect(analysis.problem.value).toBe('Start failed');
  await advance();
  expect(alerts).toEqual(['Start failed', '']);
  expect(mocks.start).toHaveBeenCalledTimes(2);
  expect(mocks.browse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: 'apiMethods', query: 'Latest' }));
});

it.each(['not_started', 'session_unknown', 'session_closed'])(
  'stops API reads on %s and republishes the current draft on manual refresh',
  async (reason) => {
    const { host, api, analysis, visible } = apiWindow();
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
    visible.value = true;
    await advance();
    expect(api.ready.value).toBe(true);
    const failure = { code: 'java_analysis.' + reason, message: 'Session is no longer available', location: null };
    mocks.browse.mockRejectedValueOnce(failure);
    api.refresh();
    await advance();
    expect(analysis.isReady()).toBe(false);
    expect(analysis.canQuery.value).toBe(false);
    expect(analysis.current.value).toBeUndefined();
    expect(analysis.problem.value).toContain('重试分析');
    expect(api.problem.value).toBe('');
    expect(api.retained.value).toBe(false);
    expect(api.ready.value).toBe(false);
    expect(mocks.log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: failure.message, fields: expect.objectContaining({ errorCode: failure.code }) }),
    );
    host.active.value!.setText('class AfterStop {}');
    api.search('apiTypes', 'Recovered');
    await advance();
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.browse).toHaveBeenCalledTimes(2);
    api.refresh();
    await advance();
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.sync).toHaveBeenLastCalledWith([expect.objectContaining({ source: 'class AfterStop {}' })]);
    expect(mocks.browse).toHaveBeenCalledTimes(3);
    expect(mocks.browse).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'Recovered' }));
    expect(api.ready.value).toBe(true);
  },
);

it('discards an earlier detail response and its member page after changing the API search', async () => {
  const { host, api, visible } = apiWindow();
  await host.ready;
  visible.value = true;
  let resolve!: (data: Awaited<ReturnType<typeof browseJavaEditor>>) => void;
  mocks.browse.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  api.follow('First');
  await advance();
  expect(mocks.browse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: 'type', name: 'First' }));
  api.search('apiTypes', 'Latest');
  await advance();
  resolve({ purpose: 'type', total: 1, project: 'sample', revision: 1, entries: [], parents: [], locations: [], declaration: null });
  await advance();
  expect(mocks.browse).toHaveBeenCalledTimes(2);
  expect(mocks.browse).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'Latest' }));
  expect(api.details.value).toBeUndefined();
  expect(api.page.value?.purpose).toBe('apiTypes');
  expect(api.ready.value).toBe(true);
  expect(api.problem.value).toBe('');
});

it('does not issue API queries while the initial draft upload fails and resends the full draft once', async () => {
  const { host, api, analysis, visible } = apiWindow();
  await host.ready;
  await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
  host.active.value!.setText('class NotYetSent {}');
  mocks.sync.mockRejectedValueOnce(new Error('First upload failed'));
  visible.value = true;
  await advance();
  expect(analysis.problem.value).toBe('First upload failed');
  expect(api.pending.value).toBe(false);
  expect(mocks.browse).not.toHaveBeenCalled();
  expect(mocks.sync).toHaveBeenCalledOnce();
  api.refresh();
  await advance();
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  expect(mocks.sync).toHaveBeenLastCalledWith([expect.objectContaining({ source: 'class NotYetSent {}' })]);
  expect(mocks.browse).toHaveBeenCalledOnce();
  expect(analysis.problem.value).toBe('');
  expect(analysis.canQuery.value).toBe(true);
});

it.each([
  ['dependencies_missing', '尚未安装', '下载安装'],
  ['dependencies_mismatch', '组件版本不匹配', '安装匹配版本'],
  ['dependencies_damaged', '损坏', '检查并修复'],
  ['game_missing', '游戏目录', '设置'],
  ['game_root_required', '游戏目录', '设置'],
  ['java_start', 'Java 17', '设置'],
  ['operation_busy', '正在管理', '重试'],
])('shows the specific action for %s and retains the complete diagnostic in the log', async (reason, explanation, action) => {
  const { host, analysis, api, visible } = apiWindow();
  await host.ready;
  const cause = {
    code: 'java_analysis.' + reason,
    message: 'Native failure (os error 2)',
    location: { path: 'M:/java-analysis/dependencies/required' },
  };
  mocks.start.mockRejectedValueOnce(new AppError(cause.message, { command: 'java_editor', cause }));
  visible.value = true;
  await advance();
  expect(analysis.problem.value).toContain(explanation);
  expect(analysis.problem.value).toContain(action);
  expect(analysis.problem.value).not.toContain('os error');
  expect(api.problem.value).toBe('');
  expect(mocks.log).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      level: reason === 'dependencies_missing' || reason === 'dependencies_mismatch' ? 'warning' : 'error',
      path: cause.location.path,
      message: cause.message,
      fields: expect.objectContaining({ errorCode: cause.code }),
    }),
  );
  expect(mocks.start).toHaveBeenCalledOnce();
});

it('records one failed startup with the original diagnostic and window scope', async () => {
  const { analysis } = await open();
  mocks.start.mockRejectedValueOnce(new Error('sample startup failure'));
  await analysis.start();
  expect(mocks.log).toHaveBeenCalledTimes(1);
  expect(mocks.log).toHaveBeenCalledWith(
    expect.objectContaining({
      level: 'error',
      code: 'java_analysis.window_failed',
      message: 'sample startup failure',
      fields: expect.objectContaining({ modRoot: 'M:/sample' }),
    }),
  );
  expect(analysis.status.value).toBe('Java 分析失败');
});
it('keeps files outside the registered roots out of analysis and coalesces startup requests', async () => {
  const mounted = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    return { host, analysis: useJavaEditor(host, 'M:/sample', ref(['M:/sample/src'])) };
  });
  const { host, analysis } = mounted.value;
  await host.ready;
  await host.openFiles([{ path: 'M:/sample/Outside.java' }]);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(analysis.supports(host.active.value!)).toBe(false);
  await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
  await Promise.all([analysis.start(), analysis.start()]);
  expect(mocks.start).toHaveBeenCalledTimes(1);
  expect(mocks.sync.mock.calls[0]![0].map((file) => file.file)).toEqual(['M:/sample/src/Orbit.java']);
});
it('reuses same-revision background projections and refreshes all files after a semantic change', async () => {
  const { analysis, host, document } = await open();
  await host.openFiles(Array.from({ length: 49 }, (_, index) => ({ path: `M:/sample/src/File${index}.java` })));
  await analysis.start();
  expect(mocks.inspect).toHaveBeenCalledTimes(50);
  mocks.inspect.mockClear();
  const receipt = savedWriteFixture();
  receipt.invalidation.paths = ['M:/sample/README.txt'];
  await dispatchProjectChangeFixture(committedChangeFixture(receipt, 'sample', 'M:/sample'));
  expect(mocks.inspect).not.toHaveBeenCalled();
  expect(mocks.readProject).not.toHaveBeenCalled();
  expect(mocks.sources).not.toHaveBeenCalled();
  const changed = 'M:/sample/src/NotOpen.java';
  receipt.javaProjectChange = { modRoot: 'M:/sample', sessions: ['sample'], sourcePaths: [changed], configuration: false };
  await dispatchProjectChangeFixture(committedChangeFixture(receipt, 'sample', 'M:/sample'));
  expect(mocks.refreshSources).toHaveBeenCalledOnce();
  expect(mocks.refreshSources.mock.calls[0]![0]).toEqual([changed]);
  expect(mocks.refreshSources.mock.calls[0]![1]).toHaveLength(50);
  expect(mocks.readProject).toHaveBeenCalledOnce();
  expect(mocks.sources).not.toHaveBeenCalled();
  expect(mocks.inspect).toHaveBeenCalledTimes(1);
  document.setText('class Orbit { int field; }');
  mocks.inspect.mockClear();
  await analysis.refresh();
  expect(mocks.inspect).toHaveBeenCalledTimes(50);
});
it('prioritizes the tab activated during a refresh without inspecting any document twice', async () => {
  const { analysis, host, document } = await open();
  const paths = Array.from({ length: 19 }, (_, i) => 'M:/sample/src/Other' + i + '.java');
  await host.openFiles(paths.map((path) => ({ path })));
  host.activate(document.path.value);
  const inspect = mocks.inspect.getMockImplementation()!;
  let release!: () => void;
  mocks.inspect.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return inspect(...args);
  });
  const start = analysis.start();
  await flushPromises();
  host.activate(paths[15]!);
  release();
  await start;
  const order = mocks.inspect.mock.calls.map(([file]) => file);
  expect(order.slice(0, 2)).toEqual([document.path.value, paths[15]]);
  expect(order).toHaveLength(20);
  expect(new Set(order).size).toBe(20);
  expect(analysis.current.value?.file).toBe(paths[15]);
});

it('ends superseded background work and coalesces refreshes already waiting in the project queue', async () => {
  const { analysis, host, document } = await open();
  await host.openFiles(Array.from({ length: 19 }, (_, i) => ({ path: 'M:/sample/src/Other' + i + '.java' })));
  host.activate(document.path.value);
  vi.useFakeTimers();
  const inspect = mocks.inspect.getMockImplementation()!;
  let release!: () => void;
  mocks.inspect.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return inspect(...args);
  });
  const start = analysis.start();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) {
    document.setText('class Orbit { int value = ' + i + '; }');
    await vi.advanceTimersByTimeAsync(301);
  }
  release();
  await start;
  await analysis.settle();
  expect(mocks.inspect).toHaveBeenCalledTimes(21);
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  expect(analysis.current.value?.file).toBe(document.path.value);
  expect(analysis.status.value).toBe('Java 分析就绪');
  document.setText('class Orbit { int value = 4; }');
  await analysis.refresh();
  await vi.advanceTimersByTimeAsync(300);
  await analysis.settle();
  expect(mocks.inspect).toHaveBeenCalledTimes(41);
  expect(mocks.sync).toHaveBeenCalledTimes(3);
});

it('keeps signature extensions stable across view configuration transactions', async () => {
  const { actions, analysis, document } = await open();
  mocks.assist.mockResolvedValue({
    assistance: true,
    purpose: 'signature',
    project: 'sample',
    revision: 2,
    file: document.path.value,
    version: 2,
    argument: 0,
    files: [],
    choices: [],
    conflicts: [],
    candidates: [{ label: 'value', text: 'value()', detail: 'String ()', from: 0, to: 0, relevance: 1 }],
  });
  await analysis.start();
  await actions.parameters();
  const extensions = actions.extensions.value;
  document.document.configureSurface(extensions);
  expect(actions.extensions.value).toBe(extensions);
});
it('keeps the scheduled document projection after completion synchronizes a draft', async () => {
  const { analysis, document } = await open();
  await analysis.start();
  vi.useFakeTimers();
  mocks.inspect.mockClear();
  document.setText('class Orbit { int updated; }');
  await analysis.assist('complete', 6);
  expect(mocks.inspect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  await analysis.settle();
  expect(mocks.inspect).toHaveBeenCalledExactlyOnceWith(document.path.value, 0, 'document');
  expect(analysis.current.value).toBeDefined();
});

it('captures the requested source position before waiting for draft submission', async () => {
  const { analysis, document } = await open();
  await analysis.start();
  document.setText('class Orbit { int value; }');
  document.document.locate(1, 7);
  let release!: () => void;
  mocks.sync.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const requested = analysis.assist('rename', undefined, 'Renamed');
  await flushPromises();
  document.document.locate(1, 1);
  release();
  await requested;
  expect(mocks.assist).toHaveBeenLastCalledWith(document.path.value, 6, 'rename', 'Renamed', {}, 0);
});

it('hands off the latest startup draft, then combines edits into raw UTF-16 ranges before a query', async () => {
  const { analysis, document } = await open();
  let release!: () => void;
  mocks.start.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const start = analysis.start();
  await flushPromises();
  document.setText('// 星🪐\r\nclass Orbit { int n=1; }');
  release();
  await start;
  expect(mocks.sync.mock.calls[0]![0][0]).toMatchObject({ version: 0, source: '// 星🪐\r\nclass Orbit { int n=1; }' });
  vi.useFakeTimers();
  const offset = document.document.state.value.doc.toString().indexOf('1');
  const snapshot = document.document.content.value;
  document.document.dispatch(document.document.state.value.update({ changes: { from: offset, to: offset + 1, insert: '1' } }));
  expect(document.document.content.value).toBe(snapshot);
  expect(document.document.state.value.doc).not.toBe(snapshot.text);
  document.document.dispatch(
    document.document.state.value.update({
      changes: { from: offset, to: offset + 1, insert: '2' },
      annotations: Transaction.userEvent.of('input'),
    }),
  );
  document.document.dispatch(
    document.document.state.value.update({ changes: { from: offset + 1, insert: '3' }, annotations: Transaction.userEvent.of('input') }),
  );
  expect(mocks.sync).toHaveBeenCalledTimes(1);
  await analysis.navigate('references');
  expect(mocks.sync.mock.calls[1]![0][0]).toMatchObject({
    source: null,
    version: 0,
    edits: [{ from: offset + 1, to: offset + 2, text: '23' }],
  });
  expect(mocks.inspect.mock.calls.at(-1)![2]).toBe('references');
  expect(mocks.sync.mock.invocationCallOrder[1]).toBeLessThan(mocks.inspect.mock.invocationCallOrder.at(-1)!);
});
it('waits for composition, preserves edits during IPC, and rejects an out-of-date result', async () => {
  const { analysis, document } = await open();
  await analysis.start();
  document.document.startComposition();
  const pending = analysis.navigate('references');
  await flushPromises();
  expect(mocks.inspect).toHaveBeenCalledTimes(1);
  document.setText('class Orbit { int value=2; }');
  document.document.finishComposition();
  await pending;
  const inFlight = analysis.navigate('references');
  let release!: (value: JavaInspection) => void;
  const stale: JavaInspection = {
    purpose: 'references',
    project: 'sample',
    file: document.path.value,
    revision: 3,
    version: 3,
    source: null,
    origin: null,
    binding: null,
    diagnostics: [],
    outline: [],
    locations: [{ file: 'M:/sample/Old.java', version: 1, range: { start: 0, end: 3 } }],
  };
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  await flushPromises();
  document.setText('class Orbit { int value=3; }');
  release(stale);
  await inFlight;
  expect(analysis.locations.value).toEqual([]);
  await analysis.navigate('references');
  expect(mocks.sync.mock.calls.at(-1)![0][0]!.source).toBeNull();
});
it('restores discarded text on close and requests the current engine version on reopen', async () => {
  const { analysis, document, host } = await open();
  await analysis.start();
  document.setText('class Changed {}');
  await analysis.navigate('references');
  await host.close(document);
  await analysis.settle();
  expect(mocks.sync.mock.calls.at(-1)![0][0]).toMatchObject({ version: 0, source: '// 星🪐\r\nclass Orbit {}' });
  await host.openFiles([{ path: 'M:/sample/src/Orbit.java' }]);
  await analysis.navigate('references');
  expect(mocks.sync.mock.calls.at(-1)![0][0]!.version).toBe(0);
  const referenced = await host.openSnapshot('M:/reference/src/Library.java', 'class Library {}');
  expect(referenced).not.toBeNull();
  if (!referenced) throw Error('snapshot document required');
  referenced.setText('changed');
  referenced.undo();
  expect(referenced.document.state.value.doc.toString()).toBe('class Library {}');
  expect(await referenced.save()).toEqual({ status: 'noop' });
});
it('submits a newly opened file before inspecting it during an existing analysis request', async () => {
  const { analysis, host } = await open();
  let release!: (value: JavaInspection) => void;
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const starting = analysis.start();
  await flushPromises();
  await host.openFiles([{ path: 'M:/sample/src/Second.java' }]);
  release({
    purpose: 'document',
    project: 'sample',
    revision: 2,
    file: 'M:/sample/src/Orbit.java',
    version: 2,
    source: null,
    origin: null,
    binding: null,
    diagnostics: [],
    outline: [],
    locations: [],
  });
  await starting;
  expect(mocks.inspect).toHaveBeenCalledTimes(1);
  await analysis.navigate('references');
  expect(mocks.sync.mock.calls.at(-1)![0][0]!.file).toBe('M:/sample/src/Second.java');
  expect(mocks.sync.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.inspect.mock.invocationCallOrder.at(-1)!);
});

it('preserves the current location and delivers the original failed declaration load', async () => {
  const { host, analysis, document } = await open();
  document.document.locate(2, 7);
  const selection = document.document.state.value.selection;
  await expect(analysis.locate({ file: 'M:/sample/src/Absent.java', version: 1, range: { start: 0, end: 1 } })).rejects.toThrow(
    'sample file unavailable',
  );
  expect(host.active.value).toBe(document);
  expect(document.document.state.value.selection).toBe(selection);
});

it('returns through chained archive declarations and reuses the read-only tabs on forward navigation', async () => {
  const { analysis, document, host } = await open();
  const library = 'jar:file:/library.jar!/version/classes/sample/Library.java';
  const helper = 'jar:file:/library.jar!/version/classes/sample/Helper.java';
  const initial = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await initial(file, offset, purpose)),
    source: 'class Library { int resolve() {return 1;} }',
    origin: 'M:/library.jar',
    archiveKind: 'decompiled',
    locations:
      purpose === 'declaration'
        ? [{ file: file === document.path.value ? library : helper, version: 1, range: { start: 6, end: 13 } }]
        : [],
  }));
  await analysis.start();
  await analysis.navigate('declaration', 4);
  expect(host.active.value?.path.value).toBe(library);
  expect(host.active.value?.readOnly).toBe(true);
  await analysis.navigate('declaration', 21);
  expect(host.active.value?.path.value).toBe(helper);
  await analysis.travel('back');
  expect(host.active.value?.document.state.value.selection.main.head).toBe(21);
  await analysis.travel('back');
  expect(host.active.value).toBe(document);
  expect(document.document.state.value.selection.main.head).toBe(4);
  await analysis.travel('forward');
  await analysis.travel('forward');
  expect(host.active.value?.path.value).toBe(helper);
  expect(host.documents).toHaveLength(3);
});

it('refreshes an open reference and releases its tab and diagnostics when the source disappears', async () => {
  const { host, analysis } = await open();
  await analysis.start();
  const inspect = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await inspect(file, offset, purpose)),
    source: purpose === 'source' ? 'class Reference {}' : null,
    diagnostics: file.includes('/reference/')
      ? [{ file, version: 2, start: 6, end: 15, line: 1, message: 'reference warning', severity: 'warning' }]
      : [],
  }));
  const path = 'M:/reference/src/Reference.java';
  await analysis.openSource(path, true);
  expect(host.preview.value).toBe(host.active.value);
  host.active.value!.document.locate(1, 7);
  const reads = mocks.inspect.mock.calls.length;
  await analysis.openSource(path);
  expect(host.preview.value).toBeNull();
  expect(host.active.value!.document.state.value.selection.main.head).toBe(6);
  expect(mocks.inspect).toHaveBeenCalledTimes(reads);
  await analysis.locate({ file: path, version: 2, range: { start: 6, end: 15 } });
  expect(analysis.diagnostics.value).toHaveLength(1);
  host.documents[0]!.setText('class Orbit { int changed; }');
  await analysis.refresh();
  expect(analysis.current.value?.file).toBe('M:/reference/src/Reference.java');
  expect(analysis.diagnostics.value).toHaveLength(1);
  const reference = host.active.value!;
  const project = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await project(file, offset, purpose)),
    source: purpose === 'source' ? 'class Updated {}' : null,
  }));
  await analysis.refreshSources([reference.path.value], 'files');
  expect(reference.document.content.value.text.toString()).toBe('class Updated {}');
  expect(reference.dirty.value).toBe(false);
  mocks.inspect.mockRejectedValueOnce(new AppError('missing', { code: 'engine.source_unavailable' }));
  await analysis.refreshSources([reference.path.value], 'files');
  expect(host.documents).toHaveLength(1);
  expect(analysis.diagnostics.value).toEqual([]);
});

it.each(['rename', 'signature'] as const)('discards a queued %s after text changes', async (purpose) => {
  const { analysis, document } = await open();
  await analysis.start();
  let release!: () => void;
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            purpose: 'hover',
            project: 'sample',
            revision: 2,
            version: 2,
            file: document.path.value,
            source: null,
            origin: null,
            binding: null,
            diagnostics: [],
            outline: [],
            locations: [],
          });
      }),
  );
  const blocking = analysis.navigate('references');
  await flushPromises();
  const queued = analysis.assist(purpose);
  document.setText('class Different {}');
  release();
  await blocking;
  expect(await queued).toBeNull();
  expect(mocks.assist).not.toHaveBeenCalled();
});

it('ends a document input wait without analyzing its disposed state', async () => {
  const { host, analysis, document } = await open();
  await analysis.start();
  document.document.startComposition();
  document.setText('class Changed {}');
  const pending = analysis.navigate('references');
  await flushPromises();
  await host.close(document);
  await pending;
  await analysis.settle();
  expect(analysis.problem.value).toBe('');
  expect(mocks.log).not.toHaveBeenCalled();
  expect(host.documents).toEqual([]);
});

it('discards a parameter tooltip when the cursor moves during its query', async () => {
  const { analysis, actions, document } = await open();
  await analysis.start();
  document.document.locate(2, 7);
  let release!: (result: JavaAssistance) => void;
  mocks.assist.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = actions.parameters();
  await flushPromises();
  document.document.locate(2, 8);
  release({
    assistance: true,
    purpose: 'signature',
    project: 'sample',
    revision: 2,
    file: document.path.value,
    version: 2,
    argument: 0,
    files: [],
    choices: [],
    conflicts: [],
    candidates: [{ label: 'sample(int)', text: '', detail: 'int', from: 0, to: 0, relevance: 0 }],
  });
  await pending;
  document.document.configureSurface(actions.extensions.value);
  expect(document.document.state.value.facet(showTooltip).filter(Boolean)).toEqual([]);
});

it('discards completion from a project whose other source has pending edits', async () => {
  const { host, analysis, document } = await open();
  await host.openFiles([{ path: 'M:/sample/src/Other.java' }]);
  host.activate(document.path.value);
  await analysis.start();
  let release!: (result: JavaAssistance) => void;
  mocks.assist.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = analysis.assist('complete', 6);
  await flushPromises();
  host.documents[1]!.setText('class Other {int changed;}');
  release({
    assistance: true,
    purpose: 'complete',
    project: 'sample',
    revision: 2,
    version: 2,
    file: document.path.value,
    argument: 0,
    candidates: [],
    files: [],
    choices: [],
    conflicts: [],
  });
  expect(await pending).toBeNull();
});
it('keeps visible projections separate from actionable ranges until the new document arrives', async () => {
  const { analysis, document, host } = await open();
  const inspect = mocks.inspect.getMockImplementation()!;
  const second = 'M:/sample/src/B.java';
  await host.openFiles([{ path: second }]);
  host.activate(document.path.value);
  const range = { start: 6, end: 11 };
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await inspect(file, offset, purpose)),
    diagnostics: [{ file, version: 2, ...range, line: 2, message: 'check source', severity: 'warning' }],
    outline: [{ name: 'Orbit', kind: 'TypeDeclaration', depth: 0, range }],
    locations: [{ file, version: 2, range }],
  }));
  await analysis.start();
  await analysis.navigate('references');
  const displayed = analysis.displayed.value;
  expect(analysis.current.value).toBe(displayed);
  expect(analysis.diagnostics.value).toHaveLength(2);
  document.setText('class Orbit { }');
  expect(analysis.status.value).toBe('等待更新');
  expect(analysis.current.value).toBeUndefined();
  expect(analysis.displayed.value).toBe(displayed);
  expect(analysis.staleFiles.value).toEqual(new Set([document.path.value, second]));
  expect(analysis.diagnostics.value).toHaveLength(2);
  expect(analysis.referencesStale.value).toBe(true);
  expect(analysis.locations.value).toHaveLength(1);
  const extensions = analysis.extensions.value;
  document.setText('class Orbit { int x; }');
  expect(analysis.extensions.value).toBe(extensions);
  await analysis.refresh();
  expect(analysis.staleFiles.value.size).toBe(0);
  expect(analysis.current.value).toBeDefined();
  expect(analysis.referencesStale.value).toBe(true);
  await analysis.navigate('references');
  expect(analysis.referencesStale.value).toBe(false);
  await host.close(host.documents[1]!);
  expect(analysis.diagnostics.value).toHaveLength(1);
});
it('yields between documents to completion, navigation and hover with a single query per hover position', async () => {
  const { host, analysis, document } = await open();
  await host.openFiles([{ path: 'M:/sample/src/A.java' }, { path: 'M:/sample/src/B.java' }]);
  host.activate(document.path.value);
  const calls: string[] = [];
  const inspect = mocks.inspect.getMockImplementation()!;
  let release!: () => void;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => {
    calls.push(purpose);
    if (calls.length === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return inspect(file, offset, purpose);
  });
  mocks.assist.mockImplementationOnce(async (file, _, purpose) => {
    calls.push(purpose);
    return {
      file,
      purpose,
      assistance: true,
      project: 'sample',
      revision: 2,
      version: 2,
      argument: 0,
      candidates: [],
      files: [],
      choices: [],
      conflicts: [],
    };
  });
  const start = analysis.start();
  await flushPromises();
  const hover = analysis.inspect('hover', 4);
  expect(analysis.inspect('hover', 4)).toBe(hover);
  const navigation = analysis.navigate('references');
  const completion = analysis.assist('complete', 4);
  release();
  await Promise.all([start, navigation, completion, hover]);
  expect(analysis.inspect('hover', 4)).toBe(hover);
  expect(calls).toEqual(['document', 'complete', 'references', 'hover', 'document', 'document']);
  document.setText('class Other {}');
  await analysis.inspect('hover', 4);
  expect(calls.filter((value) => value === 'hover')).toHaveLength(2);
});

it('visits project data in both directions without starting Java and restores a closed reference', async () => {
  const read = vi.fn(async () => '星🪐\r\nconfig');
  const {
    value: { host, analysis },
  } = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    return { host, analysis: useJavaEditor(host, 'M:/sample', ref(['M:/reference/src']), undefined, read) };
  });
  await host.ready;
  await host.openFiles([{ path: 'M:/sample/info.json', line: 2, column: 4 }]);
  const original = host.active.value;
  const file = 'M:/reference/data/test.wpn';
  await analysis.visit({ file, range: { start: 6, end: 8 } });
  expect(host.active.value?.readOnly).toBe(true);
  expect(host.active.value?.document.state.value.selection.main.head).toBe(5);
  await analysis.travel('back');
  expect(host.active.value).toBe(original);
  expect(original!.document.state.value.selection.main.head).toBe(10);
  await host.closeSnapshot(file);
  await analysis.travel('forward');
  expect(host.active.value?.path.value).toBe(file);
  expect(host.active.value?.document.state.value.selection.main.head).toBe(5);
  expect(read).toHaveBeenCalledTimes(2);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.inspect).not.toHaveBeenCalled();
});

it('separates a peek from navigation, using the CRLF range as the authority for opening the result', async () => {
  const { analysis, document } = await open();
  await analysis.start();
  const inspect = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (...args) => ({
    ...(await inspect(...args)),
    locations: [
      {
        file: document.path.value,
        version: 2,
        range: { start: 14, end: 19 },
        context: 'Orbit',
        role: 'declaration',
        sample: 'class Orbit {}',
        line: null,
        column: null,
      },
    ],
    binding: { name: 'Orbit', type: 'Orbit', owner: null, binary: false, parameters: null },
    documentation: 'Current source',
  }));
  await analysis.navigate('peek', 4);
  expect(analysis.relation.value).toBe('peek');
  expect(analysis.detail.value).toContain('Current source');
  expect(analysis.locations.value[0]?.context).toBe('Orbit');
  expect(analysis.back.value).toHaveLength(0);
  await analysis.locate(analysis.locations.value[0]!);
  expect(document.document.state.value.selection.main.head).toBe(13);
  expect(analysis.back.value).toHaveLength(1);
});

it('keeps the same Windows document associated with Java diagnostics and project navigation', async () => {
  const { host, analysis, document } = await open();
  const path = '\\\\?\\m:\\SAMPLE\\src\\Orbit.java';
  const file = document.path.value;
  const issue = { file: path, start: 14, end: 19, version: 2, line: 2, column: 7, message: 'First', severity: 'error' };
  const inspect = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (name, offset, purpose) => ({
    ...(await inspect(name, offset, purpose)),
    file: name === file ? path : name,
    diagnostics:
      purpose === 'diagnostics'
        ? [issue, { ...issue, message: 'Second' }, { ...issue, file: 'M:/sample/src/Before.java', message: 'Other' }]
        : name === file
          ? [issue]
          : [],
  }));
  const problems = useCodeProblems(host.active, analysis);
  await analysis.start();
  await problems.setScope('current');
  expect(analysis.current.value?.file).toBe(file);
  expect(problems.matches.value).toEqual([{ ...issue, file }]);
  expect(problems.counts.value.get(file)?.get('error')).toBe(1);
  await host.openFiles([{ path: 'M:/sample/notes.txt' }]);
  host.activate(file);
  expect(analysis.current.value?.diagnostics[0]?.message).toBe('First');
  await analysis.navigate('references', 14);
  expect(mocks.inspect.mock.calls.at(-1)?.[0]).toBe(file);
  await problems.setScope('project');
  expect(problems.matches.value.map((entry) => entry.message)).toEqual(['Other', 'First', 'Second']);
  await problems.locate(issue);
  expect(host.active.value).toBe(document);
  await problems.step(false);
  expect(problems.selected.value?.message).toBe('Second');
  await problems.step(true);
  expect(problems.selected.value?.message).toBe('First');
  document.setText('new draft');
  await problems.setScope('current');
  expect(problems.stale(problems.matches.value[0]!)).toBe(true);
  expect(problems.counts.value.size).toBe(0);
});

it('filters direct siblings from a verified project and switches to live diagnostics after a change', async () => {
  const { host, analysis, document } = await open();
  const issue = { file: document.path.value, version: 1, start: 0, end: 5, line: 1, column: 1, message: 'Current', severity: 'warning' };
  const game = { ...issue, message: 'Asset' };
  const pending = ref(false);
  const supplemental = { issues: ref([game]), pending };
  const problems = useCodeProblems(host.active, analysis, supplemental);
  const inspect = mocks.inspect.getMockImplementation()!;
  const siblings = [
    { ...issue, file: 'm:\\SAMPLE\\SRC\\Other.java', message: 'Sibling' },
    { ...issue, file: 'M:/sample/src/child/Nested.java', message: 'Nested' },
    { ...issue, file: 'M:/sample/src2/Neighbor.java', message: 'Prefix' },
    { ...issue, file: 'M:/reference/src/Library.java', message: 'Reference' },
  ];
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await inspect(file, offset, purpose)),
    inspectedFiles: 5,
    diagnostics: purpose === 'diagnostics' ? [issue, ...siblings] : [issue],
  }));
  await analysis.start();
  await problems.setScope('directory');
  const scans = () => mocks.inspect.mock.calls.filter(([, , purpose]) => purpose === 'diagnostics').length;
  expect(scans()).toBe(1);
  expect(problems.matches.value.map((item) => item.message)).toEqual(['Current', 'Asset', 'Sibling']);
  expect(problems.status.value).toContain('当前目录');
  expect(problems.status.value).toContain('项目检查');
  expect(problems.status.value).toContain('当前配置');
  await problems.setScope('project');
  expect(problems.matches.value).toHaveLength(5);
  await problems.setScope('directory');
  expect(scans()).toBe(1);
  document.setText('new');
  supplemental.issues.value = [];
  expect(problems.status.value).toContain('已打开');
  expect(problems.matches.value.map((item) => item.message)).toEqual(['Current']);
  expect(problems.stale(issue)).toBe(true);
  await problems.refresh();
  expect(scans()).toBe(2);
  expect(problems.stale(issue)).toBe(false);
  await host.openFiles([{ path: 'M:/sample/src/child/config.wpn' }]);
  supplemental.issues.value = [{ ...game, file: host.active.value!.path.value }];
  expect(problems.matches.value.map((item) => item.message)).toEqual(['Asset']);
  expect(problems.status.value).toContain('当前配置');
  expect(scans()).toBe(2);
});

it('checks a project on demand, cycles matching locations and keeps stale scans inert', async () => {
  const { host, analysis, document } = await open();
  const problems = useCodeProblems(host.active, analysis);
  const inspect = mocks.inspect.getMockImplementation()!;
  const other = 'M:/sample/src/Before.java';
  const issue = {
    file: document.path.value,
    version: 1,
    start: 14,
    end: 19,
    line: 2,
    column: 7,
    message: 'Orbit message',
    severity: 'warning',
  };
  const failure = { ...issue, file: other, message: 'Missing', severity: 'error' };
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await inspect(file, offset, purpose)),
    inspectedFiles: 2,
    diagnostics:
      purpose === 'diagnostics' ? [issue, failure, { ...failure, message: 'Second at same offset' }] : file === other ? [failure] : [issue],
  }));
  await analysis.start();
  expect(analysis.projectReport.value).toBeUndefined();
  expect(problems.counts.value.get(issue.file)).toEqual(new Map([['warning', 1]]));
  await problems.setScope('project');
  expect(problems.status.value).toContain('2 份');
  expect(problems.matches.value.map((item) => item.message)).toEqual(['Missing', 'Second at same offset', 'Orbit message']);
  document.document.locate(2, 7);
  await problems.step(false);
  expect(host.active.value?.path.value).toBe(other);
  expect(analysis.projectStale.value).toBe(false);
  expect(host.active.value?.document.state.value.selection.main.head).toBe(13);
  await problems.step(false);
  expect(problems.selected.value?.message).toBe('Second at same offset');
  await problems.step(true);
  expect(problems.selected.value?.message).toBe('Missing');
  problems.query.value = 'ORBIT';
  problems.severity.value = 'error';
  expect(problems.matches.value).toEqual([]);
  problems.severity.value = 'warning';
  await problems.step(true);
  expect(host.active.value).toBe(document);
  expect(document.document.state.value.selection.main.head).toBe(13);
  problems.query.value = 'before.java';
  problems.severity.value = '';
  expect(problems.matches.value).toHaveLength(2);
  document.setText('new text');
  expect(problems.status.value).toContain('重新检查');
  expect(problems.counts.value.size).toBe(0);
  await problems.step(false);
  expect(host.active.value).toBe(document);
  await analysis.refresh();
  expect(problems.stale(failure)).toBe(true);
  await problems.refresh();
  expect(problems.stale(failure)).toBe(false);
  await problems.setScope('current');
  expect(problems.matches.value).toHaveLength(0);
  await problems.setScope('open');
  expect(problems.matches.value).toHaveLength(1);
});

it('rejects in-flight project reports invalidated by typing and collapses repeated scan requests', async () => {
  const { analysis, document } = await open();
  await analysis.start();
  const inspect = mocks.inspect.getMockImplementation()!;
  let begin!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
      begin = resolve;
    }),
    resume = new Promise<void>((resolve) => {
      release = resolve;
    });
  mocks.inspect.mockImplementation(async (file, offset, purpose) => {
    if (purpose === 'diagnostics') {
      begin();
      await resume;
    }
    return inspect(file, offset, purpose);
  });
  const request = analysis.scanProject();
  await entered;
  await analysis.scanProject();
  document.setText('class Different {}');
  release();
  await request;
  expect(mocks.inspect.mock.calls.filter(([, , purpose]) => purpose === 'diagnostics')).toHaveLength(1);
  expect(analysis.projectStale.value).toBe(true);
  expect(analysis.projectReport.value).toBeUndefined();
  expect(analysis.scanning.value).toBe(false);
});

it('binds explicit import choices to the initial cursor and invalidates previews across sources', async () => {
  const { host, document, analysis, actions } = await open();
  await host.openFiles([{ path: 'M:/sample/src/Other.java' }]);
  host.activate(document.path.value);
  await analysis.start();
  const proposal: JavaAssistance = {
    assistance: true,
    purpose: 'quickImport',
    argument: 0,
    project: 'sample',
    revision: 2,
    file: document.path.value,
    version: 2,
    files: [],
    choices: [{ name: 'List', candidates: ['java.util.List', 'java.awt.List'] }],
    conflicts: [],
    candidates: [],
  };
  mocks.assist.mockResolvedValueOnce(proposal);
  document.document.locate(2, 7);
  await actions.prepare('quickImport');
  expect(actions.complete.value).toBe(false);
  expect(actions.canApply.value).toBe(false);
  actions.chooseImport('List', 'java.util.List');
  document.document.locate(2, 3);
  mocks.assist.mockResolvedValueOnce({
    ...proposal,
    choices: [],
    files: [
      {
        file: document.path.value,
        source: '// 星🪐\r\nclass Orbit {}',
        target: null,
        version: 2,
        edits: [{ from: 8, to: 8, text: 'import java.util.List;\r\n' }],
      },
    ],
  });
  await actions.confirmImports();
  expect(mocks.assist).toHaveBeenLastCalledWith(document.path.value, 14, 'quickImport', null, { List: 'java.util.List' }, 0);
  expect(actions.canApply.value).toBe(true);
  host.documents[1]!.setText('class Update {}');
  expect(actions.stale.value).toBe(true);
  await actions.apply();
  expect(document.dirty.value).toBe(false);
  expect(mocks.assist).toHaveBeenCalledTimes(2);
  actions.cancel();
  expect(actions.plan.value).toBeNull();
  expect(actions.choices.value).toEqual({});
});

it('formats the selected raw range with the current indentation and discards cancelled assistance', async () => {
  const { document, analysis, actions } = await open();
  document.setText('// 星🪐\r\nclass Orbit {}\r\n');
  await analysis.start();
  document.document.dispatch(document.document.state.value.update({ selection: { anchor: 7, head: 21 } }));
  let release!: (value: JavaAssistance) => void;
  mocks.assist.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = actions.prepare('format');
  await flushPromises();
  expect(mocks.assist).toHaveBeenLastCalledWith(document.path.value, 8, 'format', null, { end: '22', indent: expect.any(String) }, 0);
  actions.cancel();
  release({
    assistance: true,
    purpose: 'format',
    argument: 0,
    project: 'sample',
    revision: 2,
    file: document.path.value,
    version: 2,
    files: [],
    choices: [],
    conflicts: [],
    candidates: [],
  });
  await pending;
  expect(actions.plan.value).toBeNull();
  expect(actions.preparing.value).toBe(false);
});

it('keeps the parameter order request on the original offset and rejects changed input', async () => {
  const { document, analysis, actions } = await open();
  await analysis.start();
  const proposal: JavaAssistance = {
    assistance: true,
    purpose: 'changeSignature',
    argument: 0,
    project: 'sample',
    revision: 2,
    file: document.path.value,
    version: 2,
    files: [],
    choices: [],
    conflicts: [],
    candidates: [],
    parameters: ['count · int', 'name · String', 'cost · int'],
  };
  mocks.assist.mockResolvedValueOnce(proposal);
  document.document.locate(2, 7);
  await actions.prepare('changeSignature');
  expect(actions.order.value).toEqual([0, 1, 2]);
  expect(actions.canReorder.value).toBe(false);
  actions.moveParameter(2, -1);
  actions.moveParameter(0, 1);
  expect(actions.order.value).toEqual([2, 0, 1]);
  expect(actions.canReorder.value).toBe(true);
  document.document.locate(2, 3);
  mocks.assist.mockResolvedValueOnce({ ...proposal, parameters: [], conflicts: ['signature_effect'] });
  await actions.reorder();
  expect(mocks.assist).toHaveBeenLastCalledWith(document.path.value, 14, 'changeSignature', null, { order: '2,0,1' }, 0);
  expect(actions.conflicts.value[0]).toContain('求值顺序');
  expect(actions.canApply.value).toBe(false);
  mocks.assist.mockResolvedValueOnce(proposal);
  await actions.prepare('changeSignature');
  actions.moveParameter(1, -1);
  document.setText('class Changed {}');
  expect(actions.stale.value).toBe(true);
  expect(actions.canReorder.value).toBe(false);
});

it('lets explicit requests publish the new path before a replacement outline or its undo', async () => {
  const { analysis, document } = await open();
  expect(analysis.canQuery.value).toBe(false);
  await analysis.start();
  const original = document.path.value;
  const moved = 'M:/sample/src/moved/Orbit.java';
  expect(analysis.canQuery.value).toBe(true);
  document.pendingPath.value = moved;
  expect(analysis.displayed.value).toBeUndefined();
  expect(analysis.canQuery.value).toBe(true);
  await analysis.inspect('hover', 1);
  expect(mocks.sync).toHaveBeenLastCalledWith([expect.objectContaining({ file: moved, previousFile: original })]);
  expect(mocks.inspect).toHaveBeenLastCalledWith(moved, 1, 'hover');
  document.pendingPath.value = null;
  document.setText('class Orbit {int value;}');
  expect(analysis.canQuery.value).toBe(true);
  expect(analysis.current.value).toBeUndefined();
  await analysis.inspect('references', 2);
  expect(mocks.sync).toHaveBeenLastCalledWith([
    expect.objectContaining({ file: original, previousFile: moved, source: 'class Orbit {int value;}' }),
  ]);
  expect(mocks.inspect).toHaveBeenLastCalledWith(original, 2, 'references');
});

it('uses the reported source line and a single navigation entry only for matching source text', async () => {
  const { host, analysis, document } = await open();
  const file = 'M:/sample/src/other/Orbit.java';
  const from = document.path.value;
  const declaration = { file, version: 1, range: { start: 14, end: 19 } };
  const match = {
    purpose: 'type' as const,
    project: 'sample',
    revision: 1,
    total: 1,
    entries: [],
    parents: [],
    locations: [],
    declaration,
  };
  mocks.browse.mockResolvedValue(match);
  await analysis.openType('other.Orbit', undefined, { sourceName: 'Orbit.java', line: 2 });
  expect(host.active.value!.path.value).toBe(file);
  const state = host.active.value!.document.state.value;
  expect(state.selection.main.head).toBe(state.doc.line(2).from);
  expect(mocks.info).not.toHaveBeenCalled();
  await analysis.travel('back');
  expect(host.active.value!.path.value).toBe(from);
  await analysis.travel('forward');
  expect(host.active.value!.path.value).toBe(file);
  for (const frame of [
    { line: 12, sourceName: 'Orbit.java' },
    { line: 1, sourceName: 'Other.java' },
  ]) {
    await analysis.openType('other.Orbit', undefined, frame);
    expect(host.active.value!.document.state.value.selection.main.head).toBe(13);
    expect(mocks.info).toHaveBeenLastCalledWith(expect.stringContaining(frame.sourceName));
  }
  const archive = 'jar:file:/example.jar!/sample/Orbit.java';
  const initial = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await initial(file, offset, purpose)),
    archiveKind: 'decompiled',
    source: 'class Orbit {}',
    origin: 'M:/example.jar',
  }));
  mocks.browse.mockResolvedValue({ ...match, declaration: { file: archive, version: 1, range: { start: 6, end: 11 } } });
  await analysis.openType('sample.Orbit', undefined, { sourceName: 'Orbit.java', line: 1 });
  expect(host.active.value!.document.state.value.selection.main.head).toBe(6);
  expect(mocks.info).toHaveBeenLastCalledWith(expect.stringContaining('反编译'));
});
it('resolves a type before the first tab and drops stale lookups when its source changes', async () => {
  const {
    value: { host, analysis },
  } = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    return { host, analysis: useJavaEditor(host, 'M:/sample') };
  });
  await host.ready;
  expect(host.documents).toHaveLength(0);
  const file = 'M:/sample/src/Orbit.java';
  const match = {
    purpose: 'type' as const,
    project: 'sample',
    revision: 1,
    total: 1,
    entries: [],
    parents: [],
    locations: [],
    declaration: { file, version: 1, range: { start: 14, end: 19 } },
  };
  mocks.browse.mockResolvedValue(match);
  await analysis.openType('Orbit', () => false);
  expect(mocks.browse).not.toHaveBeenCalled();
  expect(host.documents).toHaveLength(0);
  await analysis.openType('Orbit');
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(mocks.browse).toHaveBeenCalledWith({ purpose: 'type', name: 'Orbit' });
  const document = host.active.value!;
  expect(document.path.value).toBe(file);
  expect(document.document.state.value.selection.main.head).toBe(13);
  let release!: (value: typeof match) => void;
  const pending = new Promise<typeof match>((resolve) => {
    release = resolve;
  });
  mocks.browse.mockReturnValueOnce(pending);
  document.setText('class Changed {}');
  const lookup = analysis.browse({ purpose: 'type', name: 'Changed' });
  await flushPromises();
  expect(mocks.sync.mock.calls.at(-1)?.[0][0]?.source).toBe('class Changed {}');
  document.setText('class Another {}');
  release(match);
  expect(await lookup).toBeNull();
  expect(await analysis.browse({ purpose: 'apiTypes' }, () => false)).toBeNull();
  expect(mocks.browse).toHaveBeenCalledTimes(2);
});

it('navigates loose game scripts by the exact binary type without registering them as project input', async () => {
  const file = 'M:/Core/data/scripts/Stats.java';
  const source = 'package data.scripts;\r\nclass Stats {class Child{}}';
  const lookup = vi.fn(async () => ({ file, source }));
  const read = vi.fn(async () => source);
  const {
    value: { host, analysis },
  } = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'sample', modRoot: 'M:/sample' });
    return {
      host,
      analysis: useJavaEditor(host, 'M:/sample', ref(['M:/sample/src']), undefined, read, { accepts: (path) => path === file, lookup }),
    };
  });
  await host.ready;
  const name = 'data.scripts.Stats$Child';
  mocks.browse.mockResolvedValue({
    purpose: 'type',
    project: 'sample',
    revision: 2,
    total: 0,
    entries: [],
    declaration: null,
    parents: [],
    locations: [],
  });
  const empty = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (path, offset, purpose, text) => {
    const result = await empty(path, offset, purpose);
    if (purpose === 'references' && text === source) result.binaryName = name;
    if (text === source)
      result.outline = [
        {
          kind: 'TypeDeclaration',
          detail: name,
          name: 'Child',
          depth: 1,
          range: { start: source.indexOf('Child'), end: source.indexOf('Child') + 5 },
        },
      ];
    return result;
  });
  await expect(analysis.openType('data.scripts.Stats$Missing')).rejects.toThrow('找不到类型');
  expect(host.documents).toHaveLength(0);
  await analysis.openType(name, undefined, { sourceName: 'Stats.java', line: 2 });
  expect(host.active.value!.document.state.value.selection.main.head).toBe(source.indexOf('class Stats') - 1);
  await analysis.openType(name);
  const document = host.active.value!;
  expect(document.path.value).toBe(file);
  expect(document.document.state.value.selection.main.head).toBe(source.indexOf('Child') - 1);
  expect(analysis.canEdit.value).toBe(false);
  expect(analysis.canQuery.value).toBe(true);
  expect(analysis.registered(document)).toBe(false);
  expect(await analysis.assist('complete')).toBeNull();
  await analysis.navigate('references');
  expect(mocks.inspect).toHaveBeenLastCalledWith(file, source.indexOf('Child'), 'references', source);
  expect(analysis.referenceType.value).toBe(name);
  await analysis.navigate('supertypes');
  expect(analysis.referenceType.value).toBeUndefined();
  await analysis.refresh();
  await analysis.scanProject();
  expect(analysis.projectReport.value).toBeDefined();
  expect(analysis.current.value).toBeDefined();
  document.acceptSnapshot('class New {}');
  expect(analysis.current.value).toBeUndefined();
  expect(analysis.projectStale.value).toBe(false);
  await analysis.refresh();
  expect(mocks.inspect).toHaveBeenLastCalledWith(file, 0, 'document', 'class New {}');
  expect(mocks.sync).not.toHaveBeenCalled();
  await expect(analysis.openType(name)).rejects.toThrow('脚本内容已变化');
  expect(host.documents).toHaveLength(1);
});

it('keeps completion inside a literal local and asks Java for the adjacent method after a CRLF', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  onTestFinished(() => frames.mockRestore());
  const { analysis, actions, document } = await open();
  const source = '// 星🪐\r\nclass Orbit { void call(){ api.getWeaponSpec("amp"); } }';
  document.setText(source);
  await analysis.start();
  document.document.configureSurface(actions.extensions.value);
  const view = new EditorView({ state: document.document.state.value });
  onTestFinished(() => view.destroy());
  mocks.assist.mockResolvedValueOnce({
    assistance: true,
    purpose: 'complete',
    file: document.path.value,
    project: 'session:sample',
    revision: 2,
    version: 2,
    argument: 0,
    files: [],
    candidates: [],
    choices: [],
    conflicts: [],
  });
  const text = view.state.doc.toString();
  view.dispatch({ selection: { anchor: text.indexOf('amp') + 1 } });
  expect(startCompletion(view)).toBe(true);
  expect(completionStatus(view.state)).toBe('pending');
  await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull());
  expect(mocks.assist).not.toHaveBeenCalled();
  view.dispatch({ selection: { anchor: text.indexOf('getWeaponSpec') + 3 } });
  expect(startCompletion(view)).toBe(true);
  await vi.waitFor(() => expect(mocks.assist).toHaveBeenCalledOnce());
  expect(mocks.assist.mock.calls[0]!.slice(0, 3)).toEqual([document.path.value, source.indexOf('getWeaponSpec') + 3, 'complete']);
  expect(view.state.doc.toString()).toBe(text);
});

it('refreshes game catalogs on a table-only update without invalidating the JVM', async () => {
  const { analysis } = await open();
  await analysis.start();
  const receipt = savedWriteFixture();
  receipt.invalidation.tables = ['weapons'];
  await dispatchProjectChangeFixture(committedChangeFixture(receipt, 'sample', 'M:/sample'));
  expect(mocks.invalidate).toHaveBeenCalledOnce();
  expect(mocks.refreshSources).not.toHaveBeenCalled();
});
it('states exactly which open Java and configuration files contribute to the selected diagnostics', async () => {
  const { host, analysis, document } = await open();
  const issue = { file: document.path.value, version: 2, start: 0, end: 5, line: 1, column: 1, message: 'Java', severity: 'warning' };
  const inspect = mocks.inspect.getMockImplementation()!;
  mocks.inspect.mockImplementation(async (file, offset, purpose) => ({
    ...(await inspect(file, offset, purpose)),
    diagnostics: [issue],
    inspectedFiles: 1,
  }));
  const supplemental = { issues: ref<(typeof issue)[]>([]), pending: ref(false) };
  const problems = useCodeProblems(host.active, analysis, supplemental);
  await analysis.start();
  const first = 'M:/sample/data/First.wpn',
    second = 'M:/sample/data/Other.wpn';
  await host.openFiles([{ path: first }, { path: second }]);
  host.activate(second);
  supplemental.issues.value = [{ ...issue, file: second, message: 'Other' }];
  expect(problems.matches.value.map((entry) => entry.file).sort()).toEqual([second, document.path.value].sort());
  expect(problems.status.value).toMatch(/已打开.*Java.*配置.*仅.*当前/);
  host.activate(first);
  supplemental.issues.value = [];
  supplemental.pending.value = true;
  expect(problems.status.value).toContain('正在检查当前文件');
  expect(problems.status.value).toMatch(/配置.*仅.*当前/);
  supplemental.pending.value = false;
  await problems.setScope('project');
  expect(problems.status.value).toContain('Java');
  expect(problems.status.value).toContain('1 份');
  expect(problems.matches.value.map((entry) => entry.file)).toEqual([document.path.value]);
});
