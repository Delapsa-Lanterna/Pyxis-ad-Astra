import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { queryCodeDocuments } from '@/services/code-editor.service';
import { computed } from 'vue';
import { NInput } from 'naive-ui/es/input';
import CodeProjectTree from '@/app/components/code-editor/CodeProjectTree.vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { projectChangeFixture } from '@/test/unit/project-changes';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { readTextContent } from '@/shared/runtime/text-content';
import { scanCodeFiles, scanInputs, scanProgress } from './use-code-scan';
import { useCodeSnapshots } from './use-code-snapshots';
import { useCodeFileActions } from './use-code-file-actions';
import { useCodeProject } from './use-code-project';
import { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useCodeReading } from './use-code-reading';
import type { CodeEditorSources, CodeLayout, FileDirectory } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  sources: vi.fn<() => Promise<CodeEditorSources>>(),
  directory: vi.fn<(session: string, path: string | null) => Promise<FileDirectory>>(),
  catalog: vi.fn(),
  core: vi.fn(),
  documents: vi.fn<typeof queryCodeDocuments>(),
  snapshot: vi.fn<(path: string) => Promise<void>>(async () => {}),
  preview: vi.fn(),
  browse: vi.fn(),
  start: vi.fn(),
  write: vi.fn(),
  reserve: vi.fn(),
  pending: vi.fn<() => Promise<string[]>>(),
  settle: vi.fn(async () => {}),
  feedback: vi.fn(),
  readLayout: vi.fn<() => Promise<CodeLayout | null>>(),
  saveLayout: vi.fn<(layout: CodeLayout) => Promise<void>>(),
  choice: vi.fn(),
}));
vi.mock('@/services/java-analysis.service', () => ({
  startJavaEditor: mocks.start,
  closeJavaEditor: async () => {},
  browseJavaEditor: mocks.browse,
}));
vi.mock('@/services/code-editor.service', () => ({
  readCodeLayout: mocks.readLayout,
  saveCodeLayout: mocks.saveLayout,
  previewCodeFiles: mocks.preview,
  changeCodeFiles: mocks.write,
  queryCodeEditorSources: mocks.sources,
  queryCodeDocuments: mocks.documents,
  queryCodeCoreFiles: mocks.core,
  subscribeCodeEditor: async () => {},
  finishCodeEditorOpen: async () => {},
}));
vi.mock('@/services/file-browser.service', () => ({
  queryFileDirectory: mocks.directory,
  queryFileTextTarget: async (session: string, path: string) =>
    path.endsWith('.jar')
      ? null
      : {
          sessionId: session,
          modRoot: session === 'sample' ? 'M:/sample' : 'M:/reference',
          path: (session === 'sample' ? 'M:/sample/' : 'M:/reference/') + path,
        },
  queryFileSearch: async (...args: unknown[]) => {
    await mocks.catalog(...args);
    return {
      query: 'Entry',
      entries: [
        { name: 'src', relPath: 'src', kind: 'directory', sizeBytes: null, modifiedAt: null },
        { name: 'Entry.java', relPath: 'src/Entry.java', kind: 'file', sizeBytes: 4, modifiedAt: null },
      ],
      matchedPaths: ['src/Entry.java'],
    };
  },
}));
vi.mock('@/services/text-file-editing.service', () => ({
  loadTextFile: async (_s: string, _r: string, path: string) => ({ path, text: 'sample', entity: null, baseVersions: [] }),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => await import('@/test/unit/project-changes'));
vi.mock('@/orchestrators/window-identity.orchestrator', () => ({
  withFileTargets: async (targets: unknown, action: () => Promise<void>) => {
    mocks.reserve(targets);
    await action();
  },
}));
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({ error: mocks.feedback, success: mocks.feedback, choose: mocks.choice }),
}));
enableAutoUnmount(afterEach);
afterEach(() => vi.unstubAllGlobals());
const owner = { sessionId: 'sample', modRoot: 'M:/sample' };
const source = { ...owner, label: 'Sample', directory: null, readOnly: false };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.pending.mockResolvedValue([]);
  mocks.write.mockResolvedValue({});
  mocks.preview.mockImplementation(async (operation) => ({
    request: { ...owner, operation, review: 'verified' },
    files: ['src/Entry.java'],
    directories: [],
    bytes: 6,
  }));
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.sources.mockResolvedValue({
    tables: [],
    coreRoot: null,
    compositionRoots: ['M:/reference'],
    fileRoots: [source, { sessionId: 'reference', modRoot: 'M:/reference', label: 'Library', readOnly: true }],
    revision: 1,
    analysisRoots: ['M:/sample/src', 'M:/reference/src'],
    sources: [source, { sessionId: 'reference', modRoot: 'M:/reference', label: 'Library', directory: 'src', readOnly: true }],
  });
  mocks.directory.mockImplementation(async (_session, directory) => ({
    directory,
    entries:
      directory === null
        ? [{ name: 'src', relPath: 'src', kind: 'directory', sizeBytes: null, modifiedAt: null }]
        : [{ name: 'Entry.java', relPath: 'src/Entry.java', kind: 'file', sizeBytes: 4, modifiedAt: null }],
  }));
});
async function setup() {
  const mounted = mountSetup(() => {
    const host = useTextFiles(owner);
    const project = useCodeProject(async (path, readOnly, temporary) =>
      readOnly ? mocks.snapshot(path) : host.openFiles([{ path }], temporary),
    );
    useCodeSnapshots(host, project.catalog, { supports: (file) => file.path.value.endsWith('.java') });
    const analysis = { browse: mocks.browse, problem: computed(() => ''), isStarting: () => false };
    return { host, project, actions: useCodeFileActions(host, project, mocks.pending, mocks.settle, analysis) };
  });
  await mounted.value.host.ready;
  await mounted.value.project.ready;
  return { ...mounted, ...mounted.value };
}
function positions(): CodeLayout {
  const position = { line: 1, column: 3, anchorLine: 1, anchorColumn: 5, top: 27, left: 4 };
  return {
    tree: true,
    treeWidth: 240,
    outline: false,
    outlineWidth: 180,
    panel: null,
    panelHeight: 200,
    side: 'files',
    overview: false,
    follow: false,
    view: { size: 14, indent: 4, wrap: false, space: true, guides: true },
    treeTop: 0,
    outlineTop: 0,
    panelTop: 0,
    overviewTop: 0,
    branches: [],
    tabs: [
      { path: 'a.txt', reference: null, pinned: true, position },
      { path: 'lost.txt', reference: 'M:/removed', pinned: false, position },
      { path: 'src/Entry.java', reference: 'M:/REFERENCE', pinned: false, position },
    ],
    active: 2,
    split: null,
  };
}
async function readingWindow() {
  const { host, project } = await setup();
  const restore = vi.fn();
  const view = positions();
  const capture = vi.fn(() => view);
  const { value: reading } = mountSetup(() =>
    useCodeReading(
      host,
      project,
      { capture, restore },
      (file) => file.path.value.endsWith('.class'),
      () => undefined,
    ),
  );
  await reading.ready;
  return { host, reading, restore, capture };
}
it('loads from current roots, skips missing references and records only clean permanent tabs in current order', async () => {
  mocks.readLayout.mockResolvedValueOnce(positions());
  mocks.documents.mockResolvedValueOnce([{ kind: 'text', text: 'library' }]);
  const { host, reading, restore } = await readingWindow();
  expect(host.documents.map((file) => file.path.value)).toEqual(['M:/sample/a.txt', 'M:/reference/src/Entry.java']);
  expect(mocks.documents).toHaveBeenCalledExactlyOnceWith('reference', ['src/Entry.java']);
  expect(mocks.feedback).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: expect.stringContaining('lost.txt') }),
    '未能恢复 1 个文件',
  );
  expect(restore).toHaveBeenCalledOnce();
  const [mine, other] = host.documents;
  expect(host.active.value).toBe(other);
  expect(host.recent.value).toEqual([other]);
  expect(other!.readOnly).toBe(true);
  expect(host.pinned.has(mine!)).toBe(true);
  expect(other!.document.state.value.selection.main).toMatchObject({ anchor: 4, head: 2 });
  expect(mine!.document.scroll).toEqual({ top: 27, left: 4 });
  await host.openFiles(['draft', 'moved', 'error', 'archive.class'].map((name) => ({ path: 'M:/sample/' + name })));
  host.documents[2]!.setText('private content');
  host.documents[3]!.pendingPath.value = 'M:/sample/moved-twice';
  host.documents[4]!.problem.value = { code: 'error', message: 'missing', location: null };
  await host.openFiles([{ path: 'M:/sample/preview' }], true);
  host.move(other!, mine!, false);
  host.active.value = mine!;
  expect(mocks.saveLayout).not.toHaveBeenCalled();
  await reading.flush();
  expect(mocks.saveLayout).toHaveBeenCalledOnce();
  const saved = structuredClone(mocks.saveLayout.mock.calls[0]![0]);
  expect(saved.tabs).toEqual([{ ...positions().tabs[2], reference: 'M:/reference' }, positions().tabs[0]]);
  expect(saved.active).toBe(1);
  expect(JSON.stringify(saved)).not.toMatch(/private|draft|moved|archive|preview|error|library|sample-session/);
});
it('keeps a broken record intact, and leaves an ordinary file open usable', async () => {
  mocks.readLayout.mockRejectedValueOnce(new Error('invalid layout'));
  const { host, reading, restore } = await readingWindow();
  expect(restore).not.toHaveBeenCalled();
  expect(mocks.feedback).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'invalid layout' }),
    '无法恢复代码编辑器布局，已保留原记录',
  );
  await host.openFiles([{ path: 'M:/sample/new', line: 1, column: 3 }]);
  expect(host.active.value!.document.state.value.selection.main.head).toBe(2);
  await reading.flush();
  expect(mocks.saveLayout).not.toHaveBeenCalled();
});
it('reports failed layout writes and requires a decision before closing without one', async () => {
  mocks.readLayout.mockResolvedValueOnce(null);
  const { reading } = await readingWindow();
  mocks.saveLayout.mockRejectedValueOnce(new Error('locked'));
  mocks.choice.mockResolvedValueOnce(null);
  await expect(reading.flush()).rejects.toThrow('locked');
  mocks.saveLayout.mockRejectedValueOnce(new Error('locked'));
  mocks.choice.mockResolvedValueOnce('skip');
  await reading.flush();
  expect(mocks.choice).toHaveBeenCalledTimes(2);
});
it('explains a blocked layout save before asking to close and keeps the original rejection', async () => {
  mocks.readLayout.mockResolvedValueOnce(null);
  const { reading } = await readingWindow();
  const raw = { code: 'path.link_rejected', message: 'Code layout: rejected link', location: null };
  mocks.saveLayout.mockRejectedValueOnce(raw);
  mocks.choice.mockResolvedValueOnce(null);
  await expect(reading.flush()).rejects.toBe(raw);
  const message = mocks.choice.mock.calls[0]![0].content;
  expect(message).toMatch(/符号链接[\s\S]+上次保存的布局/);
  expect(message).not.toContain(raw.message);
});
it('leaves a composing Enter in the project query and searches once on confirmation', async () => {
  const { project } = await setup();
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect = disconnect;
    },
  );
  const search = vi.spyOn(project, 'search');
  const wrapper = mount(CodeProjectTree, { props: { project }, global: { components: { NInput }, stubs: { NButton: true, NTree: true } } });
  const input = wrapper.get('input[aria-label="搜索项目文件"]');
  await input.setValue('Entry');
  await input.trigger('keydown', { key: 'Enter', isComposing: true });
  expect(search).not.toHaveBeenCalled();
  await input.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(search).toHaveBeenCalledOnce();
  expect(project.branches[0]!.browser.view.showingSearch).toBe(true);
  wrapper.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});
it('keeps the full keyboard order and stable expanded rows while following distant files', async () => {
  const { project } = await setup();
  const branch = project.branches[0]!;
  const names = Array.from({ length: 5000 }, (_, i) => 'File' + i + '.txt');
  mocks.directory.mockResolvedValue({
    directory: 'src',
    entries: names.map((name) => ({ name, relPath: 'src/' + name, kind: 'file', sizeBytes: 1, modifiedAt: null })),
  });
  await project.reveal('M:/sample/src/File4999.txt');
  const { view, actions } = branch.browser;
  const rows = view.rows;
  expect(rows).toHaveLength(5001);
  expect(view.selected).toEqual(['src/File4999.txt']);
  actions.navigate('ArrowUp');
  expect(view.selected).toEqual(['src/File4998.txt']);
  await project.reveal('M:/sample/src/File0.txt');
  expect(view.rows).toBe(rows);
  expect(view.selected).toEqual(['src/File0.txt']);
  actions.navigate('ArrowLeft');
  expect(view.selected).toEqual(['src']);
  actions.navigate('ArrowLeft');
  expect(view.rows.map((row) => row.key)).toEqual(['src']);
  expect(mocks.directory.mock.calls).toEqual([
    ['sample', null],
    ['sample', 'src'],
  ]);
});
it('loads only the current root and merges repeated expansions while preserving loaded nodes', async () => {
  const { project } = await setup();
  expect(mocks.directory.mock.calls).toEqual([['sample', null]]);
  const branch = project.branches[0]!;
  branch.browser.actions.setExpanded(['src']);
  branch.browser.actions.setExpanded(['src']);
  await flushPromises();
  expect(mocks.directory.mock.calls).toEqual([
    ['sample', null],
    ['sample', 'src'],
  ]);
  const nodes = branch.browser.view.nodes;
  branch.browser.actions.setExpanded([]);
  branch.browser.actions.setExpanded(['src']);
  expect(branch.browser.view.nodes).toBe(nodes);
  expect(mocks.directory).toHaveBeenCalledTimes(2);
});
it('refreshes expanded packages under a nested reference source root', async () => {
  const directory = 'src/main/java',
    child = directory + '/pkg';
  mocks.sources.mockResolvedValue({
    revision: 1,
    tables: [],
    coreRoot: null,
    compositionRoots: [],
    fileRoots: [{ ...source, readOnly: true }],
    analysisRoots: [],
    sources: [{ ...source, directory, readOnly: true }],
  });
  let name = 'Before.java';
  mocks.directory.mockImplementation(async (_session, path) => ({
    directory: path,
    entries: [
      path === directory
        ? { name: 'pkg', relPath: child, kind: 'directory', sizeBytes: null, modifiedAt: null }
        : { name, relPath: child + '/' + name, kind: 'file', sizeBytes: 4, modifiedAt: null },
    ],
  }));
  const { project } = await setup();
  const branch = project.branches[0]!;
  await project.toggle(branch);
  branch.browser.actions.setExpanded([child]);
  await flushPromises();
  expect(branch.browser.view.nodes[0]?.children?.[0]?.label).toBe('Before.java');
  name = 'After.java';
  mocks.directory.mockClear();
  await project.refresh();
  expect(mocks.directory.mock.calls).toEqual([
    ['sample', directory],
    ['sample', child],
  ]);
  expect(branch.browser.view.nodes[0]?.children?.[0]?.label).toBe('After.java');
});
it('opens owned text through the file queue and references through the snapshot reader', async () => {
  const { project, host } = await setup();
  project.branches[0]!.browser.actions.setExpanded(['src']);
  await flushPromises();
  await project.branches[0]!.browser.actions.activate('src/Entry.java');
  host.active.value!.setText('draft');
  project.branches[0]!.browser.actions.setExpanded(['src']);
  await flushPromises();
  await project.branches[0]!.browser.actions.activate('src/Entry.java');
  expect(host.documents).toHaveLength(1);
  expect(host.active.value!.document.state.value.doc.toString()).toBe('draft');
  await project.toggle(project.branches[1]!);
  await project.branches[1]!.browser.actions.activate('src/Entry.java');
  expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith('M:/reference/src/Entry.java');
  await project.branches[0]!.browser.actions.activate('archive.jar');
  expect(host.documents).toHaveLength(1);
});
it('refreshes affected directories, searches files and releases removed references', async () => {
  const { project } = await setup();
  await project.toggle(project.branches[1]!);
  await projectChangeFixture(
    'sample',
    { paths: ['New.java'], entities: [], resources: [], tables: [], queryScopes: [], session: false },
    owner.modRoot,
  );
  expect(mocks.directory.mock.calls.filter(([id, path]) => id === 'sample' && path === null)).toHaveLength(2);
  project.setSearch('Entry');
  await project.search();
  expect(project.branches[0]!.browser.view.nodes.flatMap((file) => file.children ?? []).some((file) => file.label === 'Entry.java')).toBe(
    true,
  );
  mocks.sources.mockResolvedValue({
    revision: 2,
    tables: [],
    coreRoot: null,
    compositionRoots: [],
    fileRoots: [source],
    sources: [source],
    analysisRoots: ['M:/sample/src'],
  });
  await project.refresh();
  expect(project.branches).toHaveLength(1);
});
it('retains an actionable directory failure and prevents late reads after disposal', async () => {
  const { project, wrapper } = await setup();
  mocks.directory.mockRejectedValueOnce(new Error('sample read failure'));
  const branch = project.branches[0]!;
  await branch.browser.actions.load('src');
  expect(branch.browser.view.directories.get('src')!.error).toBe('sample read failure');
  await branch.browser.actions.load('src', true);
  expect(branch.browser.view.directories.get('src')!.error).toBe('');
  let release!: (value: FileDirectory) => void;
  mocks.directory.mockImplementationOnce(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const pending = branch.browser.actions.load('other');
  wrapper.unmount();
  await pending;
  release({ directory: 'other', entries: [] });
  await flushPromises();
  expect(project.branches).toHaveLength(0);
});

it('replaces an in-flight directory read after a committed change and excludes its old result', async () => {
  const { project } = await setup();
  const branch = project.branches[0]!;
  let finish!: (result: FileDirectory) => void;
  mocks.directory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = branch.browser.actions.load(null, true);
  await flushPromises();
  const update = projectChangeFixture(
    'sample',
    { paths: ['New.java'], entities: [], resources: [], tables: [], queryScopes: [], session: false },
    owner.modRoot,
  );
  await flushPromises();
  expect(mocks.directory.mock.calls.filter(([session, path]) => session === 'sample' && path === null)).toHaveLength(3);
  expect(await pending).toBe(false);
  finish({ directory: null, entries: [{ name: 'Old.java', relPath: 'Old.java', kind: 'file', sizeBytes: 1, modifiedAt: null }] });
  await update;
  await flushPromises();
  expect(branch.browser.view.nodes.map((node) => node.key)).toEqual(['src']);
});

it('keeps browsing and searching scroll positions separate within the project window', async () => {
  const { project } = await setup();
  project.setScroll(120);
  project.setSearch('Entry');
  expect(project.scrollTop.value).toBe(0);
  project.setScroll(40);
  project.setSearch('');
  expect(project.scrollTop.value).toBe(120);
  project.setSearch('Entry');
  expect(project.scrollTop.value).toBe(40);
});
it('keeps multiple roots of the same reference independent across refreshes', async () => {
  const { project } = await setup();
  mocks.sources.mockResolvedValue({
    tables: [],
    coreRoot: null,
    compositionRoots: ['M:/reference'],
    fileRoots: [source, { sessionId: 'reference', modRoot: 'M:/reference', label: 'Library', readOnly: true }],
    revision: 2,
    analysisRoots: ['M:/sample/src', 'M:/reference/src', 'M:/reference/generated'],
    sources: [
      source,
      { sessionId: 'reference', modRoot: 'M:/reference', label: 'Library src', directory: 'src', readOnly: true },
      { sessionId: 'reference', modRoot: 'M:/reference', label: 'Library generated', directory: 'generated', readOnly: true },
    ],
  });
  await project.refreshSources();
  const first = project.branches[1]!,
    second = project.branches[2]!;
  await project.toggle(first);
  await project.toggle(second);
  expect(first.browser).not.toBe(second.browser);
  first.browser.actions.select(['src/Entry.java']);
  expect(second.browser.view.selected).toEqual([]);
  await project.refreshSources();
  expect(project.branches[1]).toBe(first);
  expect(project.branches[2]).toBe(second);
});

it('previews a file before promoting the same tab with Enter and retains its position', async () => {
  const { project, host } = await setup();
  const path = 'src/Entry.java';
  const branch = project.branches[0]!;
  expect(await project.reveal('m:/SAMPLE/src/entry.JAVA')).toMatchObject({ path });
  await project.preview(branch, path);
  const file = host.active.value!;
  expect(host.preview.value).toBe(file);
  file.document.locate(1, 4);
  branch.browser.actions.navigate('Enter');
  await project.settle();
  expect(host.documents).toEqual([file]);
  expect(host.preview.value).toBeNull();
  expect(file.document.state.value.selection.main.head).toBe(3);
});
it('reveals source ancestors on demand, reuses reads and keeps the search until explicit reveal', async () => {
  const { project } = await setup();
  const [mine, ref] = project.branches;
  const path = 'M:/sample/src/Entry.java';
  await project.reveal(path);
  expect(mine!.browser.view.expanded).toEqual(['src']);
  project.collapseAll();
  expect(mine!.browser.view.expanded).toEqual([]);
  await project.reveal(path);
  expect(mocks.directory).toHaveBeenCalledTimes(2);
  project.setSearch('Entry');
  await project.search();
  expect(await project.reveal(path)).toBeUndefined();
  expect(project.searchText.value).toBe('Entry');
  expect(await project.reveal('M:/reference/src/Entry.java', true)).toMatchObject({ path: 'src/Entry.java' });
  expect(mine!.browser.view.selected).toEqual([]);
  expect(ref!.browser.view.selected).toEqual(['src/Entry.java']);
  expect(project.searchText.value).toBe('');
  expect(await project.reveal('M:/reference/other/Entry.java')).toBeUndefined();
  expect(await project.reveal('M:/sample/../other/a')).toBeUndefined();
  expect(mocks.directory).toHaveBeenCalledTimes(3);
});
it('restores expansions from current directories only and never records a filtered search instead of the tree', async () => {
  const { project } = await setup();
  const path = 'src/Entry.java';
  await project.restoreTree(
    [
      { reference: null, directory: null, opened: true, expanded: ['obsolete', 'src', 'src/deleted', path], selected: path },
      { reference: 'M:/elsewhere', directory: 'src', opened: true, expanded: [], selected: path },
    ],
    82,
  );
  expect(project.scrollTop.value).toBe(82);
  expect(mocks.directory.mock.calls).toEqual([
    ['sample', null],
    ['sample', 'src'],
  ]);
  expect(project.branches[0]!.browser.view.selected).toEqual([path]);
  expect(project.branches[1]!.opened).toBe(false);
  project.setSearch('Entry');
  await project.search();
  project.collapseAll();
  project.setScroll(7);
  expect(project.browseScroll.value).toBe(82);
  const saved = project.captureTree();
  expect(saved[0]).toEqual({ reference: null, directory: null, opened: true, expanded: ['src'], selected: path });
  expect(saved[1]).toEqual({ reference: 'M:/reference', directory: 'src', opened: false, expanded: [], selected: null });
  expect(structuredClone(saved)).toEqual(saved);
});
it('delays closed branch reads until expansion, restores a surviving selection and skips a different source directory', async () => {
  const { project } = await setup();
  const path = 'src/Entry.java';
  await project.restoreTree(
    [
      { reference: 'M:/reference', directory: 'data', opened: true, expanded: [], selected: null },
      { reference: 'm:/REFERENCE', directory: 'src', opened: false, expanded: [], selected: path },
    ],
    0,
  );
  expect(mocks.directory).toHaveBeenCalledTimes(1);
  expect(project.captureTree()[1]!.selected).toBe(path);
  await project.toggle(project.branches[1]!);
  expect(project.branches[1]!.browser.view.selected).toEqual([path]);
  expect(mocks.directory.mock.calls).toEqual([
    ['sample', null],
    ['reference', 'src'],
  ]);
});
it('yields to a new choice during folder restoration', async () => {
  const { project } = await setup();
  const branch = project.branches[0]!;
  let finish!: (value: FileDirectory) => void;
  mocks.directory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = project.restoreTree(
    [{ reference: null, directory: null, opened: true, expanded: ['src'], selected: 'src/Entry.java' }],
    0,
  );
  await flushPromises();
  branch.browser.actions.select(['src']);
  project.collapseAll();
  finish({ directory: 'src', entries: [] });
  await pending;
  expect(branch.browser.view.selected).toEqual(['src']);
  expect(branch.browser.view.expanded).toEqual([]);
});
it('stops late path expansion on collapse and missing ancestors', async () => {
  const { project } = await setup();
  let finish!: (result: FileDirectory) => void;
  mocks.directory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = project.reveal('M:/sample/src/Entry.java');
  await flushPromises();
  project.collapseAll();
  finish({ directory: 'src', entries: [{ name: 'Entry.java', relPath: 'src/Entry.java', kind: 'file', sizeBytes: 3, modifiedAt: null }] });
  expect(await pending).toBeUndefined();
  expect(project.branches[0]!.browser.view.expanded).toEqual([]);
  expect(await project.reveal('M:/sample/absent/Child.java')).toBeUndefined();
  expect(mocks.directory).toHaveBeenCalledTimes(2);
});

it('shares a lazy catalog read across file pickers and rebuilds it after invalidation', async () => {
  const { project } = await setup();
  expect(mocks.catalog).not.toHaveBeenCalled();
  const { catalog } = project;
  await Promise.all([catalog.load(), catalog.load()]);
  expect(mocks.catalog.mock.calls).toEqual([
    ['sample', '', null],
    ['reference', '', null],
  ]);
  expect(catalog.files.value.map((f) => f.path)).toEqual(['M:/sample/src/Entry.java', 'M:/reference/src/Entry.java']);
  await catalog.load();
  expect(mocks.catalog).toHaveBeenCalledTimes(2);
  catalog.invalidate();
  expect(catalog.files.value).toEqual([]);
  await catalog.load();
  expect(mocks.catalog).toHaveBeenCalledTimes(4);
  await project.refreshSources();
  expect(catalog.files.value).toEqual([]);
  let finish!: () => void;
  mocks.catalog.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const pending = catalog.load();
  await project.refreshSources();
  finish();
  await pending;
  await flushPromises();
  expect(mocks.catalog).toHaveBeenCalledTimes(5);
  expect(catalog.files.value).toEqual([]);
});

it('loads roots on demand, opens a config snapshot and withdraws it with the reference', async () => {
  const core = { sessionId: null, modRoot: 'M:/Core', label: 'Core', readOnly: true };
  const config = { sessionId: 'other', modRoot: 'M:/other', label: 'Other', readOnly: true };
  mocks.sources.mockResolvedValueOnce({
    tables: [],
    coreRoot: core.modRoot,
    compositionRoots: [core.modRoot, config.modRoot],
    fileRoots: [source, config, core],
    sources: [source],
    revision: 1,
    analysisRoots: [],
  });
  mocks.core.mockResolvedValue([{ name: 'a.wpn', relPath: 'data/a.wpn', kind: 'file', sizeBytes: 5, modifiedAt: null }]);
  mocks.documents.mockResolvedValue([{ kind: 'text', text: '{"id":"new"}' }]);
  const { project, host } = await setup();
  const { catalog } = project;
  await catalog.load('local');
  expect(mocks.catalog).toHaveBeenCalledExactlyOnceWith('sample', '', null);
  expect(mocks.core).not.toHaveBeenCalled();
  await catalog.load('core');
  expect(catalog.files.value.map((f) => f.relative)).toEqual(['src/Entry.java', 'data/a.wpn']);
  const path = 'M:/Core/data/a.wpn';
  expect(await catalog.readReference(path)).toContain('new');
  expect(mocks.documents).toHaveBeenCalledExactlyOnceWith(null, ['data/a.wpn']);
  await expect(catalog.readReference('M:/Core/../a.wpn')).rejects.toThrow('引用范围');
  await expect(catalog.readReference('M:/sample/src/Entry.java')).rejects.toThrow('引用范围');
  await host.openSnapshot('M:/other/config.json', 'old');
  const file = host.active.value!;
  catalog.invalidate();
  await flushPromises();
  expect(file.document.content.value.text.toString()).toBe('{"id":"new"}');
  mocks.documents.mockResolvedValueOnce([{ kind: 'problem', diagnostic: { code: 'text.missing', message: 'missing', location: null } }]);
  catalog.invalidate();
  await flushPromises();
  expect(file.problem.value?.message).toBe('missing');
  expect(file.document.content.value.text.toString()).toBe('{"id":"new"}');
  await project.refreshSources();
  await host.settle();
  expect(host.documents).toEqual([]);
});

it('matches a published Core by the actual root and keeps unrelated failures out of local searches', async () => {
  const core = { sessionId: 'base', modRoot: 'M:/Core', label: 'Core', readOnly: true };
  const other = { sessionId: 'library', modRoot: 'M:/library', label: 'Library', readOnly: true };
  mocks.sources.mockResolvedValueOnce({
    tables: [],
    coreRoot: 'm:\\CORE',
    compositionRoots: [core.modRoot],
    fileRoots: [source, other, core],
    sources: [source],
    revision: 1,
    analysisRoots: [],
  });
  const { project } = await setup();
  const { catalog } = project;
  mocks.catalog.mockRejectedValueOnce(new Error('unreadable'));
  const reading = catalog.load('reference');
  expect(catalog.loading('reference')).toBe(true);
  expect(catalog.loading('local')).toBe(false);
  await reading;
  expect(catalog.problem('all')).toContain('unreadable');
  expect(catalog.problem('reference')).toContain('Library');
  expect(catalog.problem('core')).toBe('');
  expect(catalog.problem('local')).toBe('');
  await catalog.load('core');
  expect(mocks.core).not.toHaveBeenCalled();
  expect(mocks.catalog.mock.calls.map((args) => args[0])).toEqual(['library', 'base']);
  expect(catalog.files.value.map((file) => file.source)).toEqual([core]);
  expect(catalog.recent('M:/Core/file.txt', true, 'core')).toBe(true);
  expect(catalog.recent('M:/Core/file.txt', true, 'reference')).toBe(false);
  expect(catalog.recent('M:/old/file.txt', true, 'all')).toBe(false);
  expect(catalog.recent('jar:lib!/A.java', true, 'all')).toBe(true);
  expect(catalog.recent('jar:lib!/A.java', true, 'core')).toBe(false);
  await catalog.load('reference');
  expect(catalog.problem('all')).toBe('');
});
it('uses current drafts for an editable Core with either local or Core scope', async () => {
  mocks.sources.mockResolvedValueOnce({
    tables: [],
    coreRoot: source.modRoot,
    compositionRoots: [],
    fileRoots: [source],
    sources: [source],
    revision: 1,
    analysisRoots: [],
  });
  const { project, host } = await setup();
  await host.openFiles([{ path: 'M:/sample/src/Entry.java' }]);
  host.active.value!.setText('live');
  for (const scope of ['core', 'local', 'all'] as const) {
    const texts: string[] = [];
    await scanCodeFiles(
      { project, documents: host.documents },
      scope,
      () => true,
      new AbortController().signal,
      scanProgress(),
      async (batch) => {
        texts.push(...batch.map((item) => item.text));
        return true;
      },
    );
    expect(texts).toEqual(['live']);
  }
  expect(mocks.documents).not.toHaveBeenCalled();
  expect(mocks.catalog).toHaveBeenCalledExactlyOnceWith('sample', '', null);
});
it('indexes drafts with pending paths once and reads only unshadowed source contents', async () => {
  const { host, project } = await setup();
  const input = scanInputs({ documents: host.documents, project });
  const initial = input.value;
  await host.openFiles([{ path: 'M:/sample/src/Entry.java' }]);
  expect(input.value).toBe(initial);
  host.active.value!.setText('草稿🪐\r\n');
  host.active.value!.pendingPath.value = 'M:/sample/src/Pending.java';
  expect(input.value).not.toBe(initial);
  mocks.documents.mockResolvedValueOnce([{ kind: 'text', text: 'Library' }]);
  const progress = scanProgress(),
    files: unknown[] = [];
  await scanCodeFiles(
    { documents: host.documents, project },
    'all',
    () => true,
    new AbortController().signal,
    progress,
    async (batch) => {
      for (const { file, text, draft } of batch) files.push([file.path, text, draft]);
      return true;
    },
  );
  expect(progress).toEqual({ processed: 2, binary: [], large: [], problems: [] });
  expect(files).toEqual([
    ['M:/sample/src/Pending.java', '草稿🪐\r\n', true],
    ['M:/reference/src/Entry.java', 'Library', false],
  ]);
  expect(mocks.documents).toHaveBeenCalledExactlyOnceWith('reference', ['src/Entry.java']);
});
it('consumes bounded prefixes, surfaces skips and discards a cancelled result', async () => {
  const { host, project } = await setup();
  const progress = scanProgress();
  const core = { sessionId: null, modRoot: 'M:/Core', label: 'Core', readOnly: true };
  mocks.sources.mockResolvedValueOnce({
    revision: 1,
    analysisRoots: [],
    tables: [],
    coreRoot: core.modRoot,
    compositionRoots: [core.modRoot],
    fileRoots: [source, core],
    sources: [source],
  });
  await project.refreshSources();
  mocks.core.mockResolvedValue(
    ['large', 'img', 'bad', 'valid'].map((name) => ({ name, relPath: name, kind: 'file', sizeBytes: 4, modifiedAt: null })),
  );
  mocks.documents
    .mockResolvedValueOnce([{ kind: 'large' }])
    .mockResolvedValueOnce([
      { kind: 'binary' },
      { kind: 'problem', diagnostic: { code: 'fixture.unmapped', message: 'not readable', location: null } },
      { kind: 'text', text: 'OK' },
    ]);
  const consume = vi.fn(async () => true);
  const target = { documents: host.documents, project };
  await scanCodeFiles(target, 'core', () => true, new AbortController().signal, progress, consume);
  expect(mocks.documents.mock.calls).toEqual([
    [null, ['large', 'img', 'bad', 'valid']],
    [null, ['img', 'bad', 'valid']],
  ]);
  expect(consume).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ text: 'OK', draft: false })]);
  expect(progress).toEqual({
    processed: 4,
    large: ['M:/Core/large'],
    binary: ['M:/Core/img'],
    problems: [{ path: 'M:/Core/bad', message: 'not readable' }],
  });
  const controller = new AbortController();
  mocks.documents.mockImplementationOnce(async () => {
    controller.abort();
    return [{ kind: 'text', text: 'obsolete' }];
  });
  await expect(scanCodeFiles(target, 'core', () => true, controller.signal, progress, consume)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(consume).toHaveBeenCalledTimes(1);
});

it('reserves original and resulting paths and refuses main window changes in a selected directory', async () => {
  const { actions } = await setup();
  actions.begin('move', 'src', true, 'renamed');
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  mocks.pending.mockResolvedValueOnce(['m:/SAMPLE/src/unrelated.json']);
  await actions.apply();
  expect(actions.message.value).toContain('主窗口');
  expect(actions.message.value).toContain('m:/SAMPLE/src/unrelated.json');
  expect(mocks.write).not.toHaveBeenCalled();
  expect(actions.confirm.value).toBe(false);
  actions.refresh();
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  const writing = actions.apply();
  expect(actions.apply()).toBeUndefined();
  await writing;
  expect(mocks.reserve.mock.lastCall?.[0]).toEqual(
    ['src', 'renamed', 'src/Entry.java', 'renamed/Entry.java'].map((path) => ({ ...owner, path: 'M:/sample/' + path })),
  );
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
    { ...owner, operation: { kind: 'move', source: 'src', target: 'renamed' }, review: 'verified' },
    { id: 'fixture-save' },
  );
  expect(mocks.settle).toHaveBeenCalledOnce();
  expect(actions.editing.value).toBeNull();
  expect(mocks.feedback).toHaveBeenCalledWith(expect.stringContaining('已重命名'));
});
it('rechecks drafts after asynchronously listing other windows and closes a deleted clean tab without remembering it', async () => {
  const { actions, host } = await setup();
  await host.openFiles([{ path: 'M:/sample/src/Entry.java' }]);
  const file = host.active.value!;
  actions.begin('delete', 'src', true);
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  mocks.pending.mockImplementationOnce(async () => {
    file.setText('modified');
    return [];
  });
  await actions.apply();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(actions.message.value).toContain('Entry.java');
  actions.refresh();
  await vi.waitFor(() => expect(actions.issue.value).toContain('Entry.java'));
  expect(actions.issue.value).toContain('未保存');
  expect(actions.confirm.value).toBe(false);
  file.setText('sample');
  await actions.apply();
  expect(mocks.write).toHaveBeenCalledOnce();
  expect(host.documents).toHaveLength(0);
  expect(host.closed).toHaveLength(0);
});
it('flags the real reason an open file prevents a folder operation without writing anything', async () => {
  const { actions, host } = await setup();
  const path = 'M:/sample/src/Entry.java';
  await host.openFiles([{ path }]);
  const file = host.active.value!;
  actions.begin('delete', 'src', true);
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  const blocked = (reason: string, target = path) => {
    expect(actions.issue.value).toContain(target);
    expect(actions.issue.value).toContain(reason);
    expect(actions.confirm.value).toBe(false);
    expect(actions.apply()).toBeUndefined();
  };
  file.session.saving.value = true;
  blocked('正在保存');
  file.session.saving.value = false;
  file.problem.value = { code: 'text.missing', message: 'missing', location: null };
  blocked('找不到文件');
  file.problem.value = { code: 'read', message: 'locked', location: null };
  blocked('读取失败');
  file.problem.value = null;
  file.pendingPath.value = 'M:/sample/src/New.java';
  blocked('路径', file.pendingPath.value);
  file.pendingPath.value = null;
  expect(actions.confirm.value).toBe(true);
  file.setText('unsaved');
  const original = file.session.baselineSnapshot.value!;
  file.session.applyExternalForTarget({ ...original, value: readTextContent('external') });
  expect(file.session.hasPendingExternalValue.value).toBe(true);
  blocked('外部');
  expect(file.document.content.value.text.toString()).toBe('unsaved');
  expect(mocks.write).not.toHaveBeenCalled();
});
it('identifies a completed deletion even if refreshing the window fails', async () => {
  const { actions } = await setup();
  actions.begin('delete', 'src', true);
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  mocks.settle.mockRejectedValueOnce(new Error('refresh stopped'));
  await actions.apply();
  expect(mocks.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation: { kind: 'delete', source: 'src' } }), {
    id: 'fixture-save',
  });
  expect(mocks.feedback).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'refresh stopped' }),
    expect.stringMatching(/已删除.*刷新失败/),
  );
  expect(actions.editing.value).toBeNull();
  expect(actions.apply()).toBeUndefined();
  expect(mocks.write).toHaveBeenCalledOnce();
});
it('revokes a stale preview after edits and surfaces write and acceptance failures separately', async () => {
  const { actions } = await setup();
  let resolve!: (value: unknown) => void;
  mocks.preview.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  actions.begin('java', 'src', true);
  actions.input.value = 'src/temp/Foo';
  await vi.waitFor(() => expect(resolve).toBeDefined());
  actions.input.value = 'src/another/Bar';
  resolve({ request: { ...owner, operation: { kind: 'delete', source: 'src' } } });
  await flushPromises();
  expect(actions.preview.value).toBeUndefined();
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  expect(actions.preview.value?.request.operation).toMatchObject({
    kind: 'createFile',
    target: 'src/another/Bar.java',
    text: expect.stringContaining('package another;'),
  });
  mocks.write.mockRejectedValueOnce(new Error('source changed'));
  await actions.apply();
  expect(actions.message.value).toBe('source changed');
  expect(actions.confirm.value).toBe(false);
  actions.refresh();
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  mocks.settle.mockRejectedValueOnce(new Error('cannot refresh'));
  await actions.apply();
  expect(actions.editing.value).toBeNull();
  expect(mocks.feedback).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'cannot refresh' }),
    expect.stringMatching(/已新建文件.*刷新失败/),
  );
  expect(actions.apply()).toBeUndefined();
  expect(mocks.write).toHaveBeenCalledTimes(2);
});

it('reads loose script candidates in root order and stops at the first real read failure', async () => {
  const core = { sessionId: null, modRoot: 'M:/Core', label: 'Core', readOnly: true };
  mocks.sources.mockResolvedValueOnce({
    tables: [],
    coreRoot: core.modRoot,
    compositionRoots: [core.modRoot],
    fileRoots: [source, core],
    sources: [source],
    revision: 1,
    analysisRoots: [],
  });
  const { project } = await setup();
  const scripts = project.catalog.scripts;
  const current = 'M:/sample/data/skills/Entry.java';
  expect(scripts.accepts(current)).toBe(true);
  expect(scripts.accepts('M:/sample/Outside.java')).toBe(false);
  expect(await scripts.lookup('data...bad', () => undefined)).toBeNull();
  expect(await scripts.lookup('data.skills.Entry$Effect', (p) => (p === current ? 'unsaved' : undefined))).toEqual({
    file: current,
    source: 'unsaved',
  });
  expect(mocks.documents).not.toHaveBeenCalled();
  mocks.documents
    .mockResolvedValueOnce([{ kind: 'problem', diagnostic: { code: 'text.missing', message: 'not found', location: null } }])
    .mockResolvedValueOnce([{ kind: 'text', text: 'actual' }]);
  expect(await scripts.lookup('data.skills.Entry$Effect', () => undefined)).toEqual({
    file: 'M:/Core/data/skills/Entry.java',
    source: 'actual',
  });
  expect(mocks.documents.mock.calls).toEqual([
    ['sample', ['data/skills/Entry.java']],
    [null, ['data/skills/Entry.java']],
  ]);
  mocks.documents.mockResolvedValueOnce([{ kind: 'problem', diagnostic: { code: 'source.writer_busy', message: 'busy', location: null } }]);
  await expect(scripts.lookup('data.skills.Entry', () => undefined)).rejects.toThrow('busy');
  expect(mocks.documents).toHaveBeenCalledTimes(3);
});

it('keeps a failed Java launch idle while editing the template name, then previews just the latest name on refresh', async () => {
  const { host, project } = await setup();
  const { value: actions } = mountSetup(() => {
    const analysis = useJavaEditor(host, owner.modRoot, project.analysisRoots);
    return useCodeFileActions(host, project, mocks.pending, mocks.settle, analysis);
  });
  mocks.start.mockRejectedValueOnce(new Error('Analysis unavailable')).mockResolvedValue(undefined);
  mocks.browse.mockImplementation(async ({ query }) => ({
    template: 'public class ' + query + ' {}',
    entries: [{ typeName: 'BeamEffectPlugin', origin: 'game.jar' }],
  }));
  vi.useFakeTimers();
  try {
    actions.begin('java', 'src', true);
    actions.template.value = 'beam';
    actions.input.value = 'src/R';
    await vi.advanceTimersByTimeAsync(400);
    expect(actions.message.value).toContain('Analysis unavailable');
    actions.input.value = 'src/Ra';
    await vi.advanceTimersByTimeAsync(80);
    expect(actions.message.value).toContain('Analysis unavailable');
    expect(actions.reading.value).toBe(false);
    actions.input.value = 'src/2invalid';
    await vi.advanceTimersByTimeAsync(400);
    expect(actions.message.value).toContain('Java 标识符');
    actions.input.value = 'src/Ra';
    expect(actions.message.value).toContain('Analysis unavailable');
    await vi.advanceTimersByTimeAsync(400);
    actions.input.value = 'src/Ray';
    await vi.advanceTimersByTimeAsync(400);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(actions.message.value).toContain('Analysis unavailable');
    expect(actions.confirm.value).toBe(false);
    expect(mocks.browse).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
    mocks.start.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 550)));
    actions.refresh();
    await vi.advanceTimersByTimeAsync(220);
    expect(actions.reading.value).toBe(true);
    expect(actions.message.value).toContain('Analysis unavailable');
    actions.input.value = 'src/Ray2';
    await vi.advanceTimersByTimeAsync(240);
    expect(actions.message.value).toContain('Analysis unavailable');
    expect(mocks.browse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.browse).toHaveBeenCalledExactlyOnceWith({ purpose: 'template', name: 'beam', query: 'Ray2' });
    expect(actions.generated.value?.name).toBe('Ray2');
    expect(actions.generated.value?.text).toBe('public class Ray2 {}');
    expect(actions.confirm.value).toBe(true);
    expect(actions.message.value).toBe('');
    expect(mocks.write).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('binds a generated script to its actual API and refuses a changed origin before reserving files', async () => {
  const { actions, host } = await setup();
  const source = 'package light;\npublic class Pulse implements BeamEffectPlugin {}\n';
  const reply = (origin: string) => ({ template: source, entries: [{ typeName: 'com.fs.starfarer.api.combat.BeamEffectPlugin', origin }] });
  mocks.browse.mockResolvedValue(reply('game/starfarer.api.jar'));
  actions.begin('java', 'src', true);
  actions.template.value = 'beam';
  actions.input.value = 'src/light/Pulse';
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  expect(mocks.browse).toHaveBeenCalledWith({ purpose: 'template', name: 'beam', query: 'light.Pulse' }, expect.any(Function), false);
  expect(mocks.preview).toHaveBeenCalledWith({ kind: 'createFile', target: 'src/light/Pulse.java', text: source });
  expect(actions.generated.value?.origin).toBe('game/starfarer.api.jar');
  expect(mocks.write).not.toHaveBeenCalled();
  mocks.browse.mockResolvedValue(reply('other/starfarer.api.jar'));
  await actions.apply();
  expect(actions.message.value).toContain('重新预览');
  expect(mocks.reserve).not.toHaveBeenCalled();
  actions.refresh();
  await vi.waitFor(() => expect(actions.generated.value?.origin).toBe('other/starfarer.api.jar'));
  await actions.apply();
  expect(mocks.browse).toHaveBeenCalledTimes(4);
  expect(mocks.write).toHaveBeenCalledOnce();
  expect(host.active.value?.path.value).toBe('M:/sample/src/light/Pulse.java');
});
it('ends delayed templates on a new input and preserves native failures for explicit review', async () => {
  const { actions } = await setup();
  let reply!: (value: unknown) => void;
  mocks.browse.mockImplementationOnce(
    () =>
      new Promise((done) => {
        reply = done;
      }),
  );
  actions.begin('java', 'src', true);
  actions.template.value = 'systemAI';
  actions.input.value = 'src/AI';
  await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalled());
  const live = mocks.browse.mock.calls[0]![1];
  actions.input.value = 'src/Next';
  expect(live()).toBe(false);
  mocks.browse.mockRejectedValueOnce(new Error('API missing'));
  reply({ template: 'old', entries: [{ typeName: 'old', origin: 'old' }] });
  await vi.waitFor(() => expect(actions.message.value).toContain('API missing'));
  expect(actions.generated.value).toBeUndefined();
  expect(actions.confirm.value).toBe(false);
  expect(mocks.preview).not.toHaveBeenCalled();
});

it('returns a generated type only after its reviewed file has been accepted', async () => {
  const { actions, host } = await setup();
  const request = { template: 'beam', field: 'beamEffect', previous: 'before.Beam' } as const;
  const cancel = actions.createScript(request);
  expect(actions.link.value).toEqual(request);
  expect(actions.input.value).toBe('src/');
  expect(actions.template.value).toBe('beam');
  expect(() => actions.createScript(request)).toThrow('文件操作');
  actions.begin('delete', 'src/Entry.java');
  expect(actions.editing.value?.kind).toBe('java');
  actions.dismiss();
  expect(await cancel).toEqual([]);
  expect(mocks.write).not.toHaveBeenCalled();
  mocks.browse.mockResolvedValue({
    template: 'package light; public class Ray {}',
    entries: [{ typeName: 'BeamEffectPlugin', origin: 'game.jar' }],
  });
  const result = actions.createScript(request);
  actions.input.value = 'src/light/Ray';
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  const receive = vi.fn();
  void result.then(receive);
  mocks.write.mockRejectedValueOnce(new Error('write failed'));
  await actions.apply();
  expect(actions.message.value).toContain('write failed');
  expect(receive).not.toHaveBeenCalled();
  actions.refresh();
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  await actions.apply();
  expect(await result).toEqual([{ path: 'M:/sample/src/light/Ray.java', javaType: 'light.Ray', diagnostic: null }]);
  expect(host.active.value?.path.value).toBe('M:/sample/src/light/Ray.java');
  expect(actions.link.value).toBeUndefined();
  expect(mocks.settle).toHaveBeenCalledOnce();
});
it('finishes without a link when post-write acceptance fails', async () => {
  const { actions } = await setup();
  mocks.browse.mockResolvedValue({ template: 'public class Ray {}', entries: [{ typeName: 'BeamEffectPlugin', origin: 'game.jar' }] });
  const result = actions.createScript({ template: 'beam', field: 'beamEffect', previous: '' });
  actions.input.value = 'src/Ray';
  await vi.waitFor(() => expect(actions.confirm.value).toBe(true));
  mocks.settle.mockRejectedValueOnce(new Error('delayed'));
  await actions.apply();
  expect(await result).toEqual([]);
  expect(actions.editing.value).toBeNull();
  expect(mocks.feedback).toHaveBeenCalledWith(expect.any(Error), expect.stringContaining('src/Ray.java'));
  await actions.apply();
  expect(mocks.write).toHaveBeenCalledOnce();
});
