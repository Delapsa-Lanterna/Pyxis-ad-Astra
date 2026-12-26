import type * as FileBrowserServiceModule from '@/services/file-browser.service';
import type * as TextEditorWindowModule from '@/windows/text-editor.window';
import type * as ProjectSyncOrchestratorModule from '@/orchestrators/project-sync.orchestrator';
import { observeSavedContentFixture, committedChangeFixture, dispatchProjectChangeFixture } from '@/test/unit/project-changes';
import { projectChangeFixture } from '@/test/unit/project-changes';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { mountSetup } from '@/test/unit/mount-setup';
import { useFileBrowserViewModel } from './use-file-browser-view-model';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useProjectStore } from '@/stores/project.store';
import { useFileBrowserStore } from '@/stores/file-browser.store';
import { sessionUpdateFixture, savedWriteFixture } from '@/test/fixtures/write-result';

import type { FileDirectory, FileEntry } from '@/shared/types/file-browser.types';
const mocks = vi.hoisted(() => ({
  directory: vi.fn<typeof FileBrowserServiceModule.queryFileDirectory>(),
  search: vi.fn<typeof FileBrowserServiceModule.queryFileSearch>(),
  file: vi.fn<typeof FileBrowserServiceModule.queryFileTextTarget>(),
  open: vi.fn<typeof TextEditorWindowModule.openTextEditorWindow>(),
  error: vi.fn(),
  listen: vi.fn<typeof ProjectSyncOrchestratorModule.listenSavedContent>(),
}));
vi.mock('@/services/file-browser.service', () => ({
  queryFileDirectory: mocks.directory,
  queryFileSearch: mocks.search,
  queryFileTextTarget: mocks.file,
}));
vi.mock('@/windows/text-editor.window', () => ({ openTextEditorWindow: mocks.open }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: mocks.error }) }));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  listenSavedContent: mocks.listen,
}));
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
async function paint() {
  const callbacks = [...frames.values()];
  frames.clear();
  callbacks.forEach((callback) => callback(performance.now()));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}
enableAutoUnmount(afterEach);
const entry = (relPath: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name: relPath.split('/').at(-1)!,
  relPath,
  kind,
  sizeBytes: kind === 'file' ? 16 : null,
  modifiedAt: 1700000000000,
});
function register(id = 's1', root = 'M:/A') {
  const workspace = useWorkspaceStore();
  workspace.registerMod({ modRoot: root, displayName: root, version: '', status: 'ready' });
  const update = sessionUpdateFixture(id, root);
  useProjectStore().registerProjectManifest(update.content.manifest);
  workspace.activateFileBrowser(root);
}
async function open() {
  const { value: vm, wrapper } = mountSetup(() => useFileBrowserViewModel(() => useWorkspaceStore().activeManifest));
  await flushPromises();
  return { vm, wrapper };
}
beforeEach(() => {
  setActivePinia(createPinia());
  vi.resetAllMocks();
  frames.clear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  mocks.listen.mockImplementation(async (handler) => {
    return observeSavedContentFixture(handler);
  });
  mocks.directory.mockImplementation(async (_id: string, path: string | null) => ({
    directory: path,
    entries:
      path === null
        ? [entry('data', 'directory'), entry('README'), entry('image.png'), entry('linked', 'restricted')]
        : path === 'data'
          ? [entry('data/nested', 'directory'), entry('data/spec.wpn')]
          : [entry('data/nested/file.txt')],
  }));
  mocks.open.mockResolvedValue({ status: 'accepted', label: 'file', requestId: 1 });
  register();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe('mod file browser actions and read lifetime', () => {
  it.each(['resolve', 'reject'] as const)(
    'revokes directory reads when its active manifest is removed before a late %s',
    async (completion) => {
      const { vm } = await open();
      let resolve!: (result: FileDirectory) => void;
      let reject!: (error: Error) => void;
      mocks.directory.mockImplementationOnce(
        () =>
          new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      const pending = vm.actions.load(null);
      useProjectStore().removeProjectManifest('M:/A');
      if (completion === 'resolve') resolve({ directory: null, entries: [entry('obsolete')] });
      else reject(new Error('obsolete directory'));
      expect(await pending).toBe(false);
      await flushPromises();
      expect(vm.view.nodes).toEqual([]);
      expect(vm.view.title).toBe('');
      expect(vm.view.loading).toBe(false);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );
  it('loads expanded directories and navigates nested folders with the keyboard', async () => {
    const { vm } = await open();
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith('s1', null);
    vm.actions.navigate('ArrowDown');
    expect(vm.view.selected).toEqual(['data']);
    vm.actions.navigate('Enter');
    await flushPromises();
    expect(vm.view.expanded).toEqual(['data']);
    vm.actions.navigate('ArrowDown');
    expect(vm.view.selected).toEqual(['data/nested']);
    vm.actions.navigate('ArrowRight');
    await flushPromises();
    expect(mocks.directory).toHaveBeenLastCalledWith('s1', 'data/nested');
    vm.actions.navigate('ArrowLeft');
    expect(vm.view.expanded).toEqual(['data']);
    await vm.actions.activate('data');
    expect(vm.view.expanded).toEqual([]);
    await vm.actions.activate('data');
    await flushPromises();
    expect(mocks.directory.mock.calls.filter((call) => call[1] === 'data')).toHaveLength(2);
  });
  it('preserves per-Mod selection, expansion and scrolling while rereading on return', async () => {
    const { vm } = await open();
    await vm.actions.activate('data');
    await flushPromises();
    vm.actions.select(['data/spec.wpn']);
    vm.actions.setScroll(70);
    register('s2', 'M:/B');
    await flushPromises();
    expect(vm.view.selected).toEqual([]);
    expect(vm.view.expanded).toEqual([]);
    expect(vm.view.scrollTop).toBe(0);
    vm.actions.setScroll(20);
    useWorkspaceStore().activateFileBrowser('M:/A');
    await flushPromises();
    expect(vm.view.selected).toEqual(['data/spec.wpn']);
    expect(vm.view.expanded).toEqual(['data']);
    expect(vm.view.scrollTop).toBe(70);
    expect(mocks.directory).toHaveBeenLastCalledWith('s1', 'data');
  });
  it('opens the formally returned text target and leaves binary and restricted entries inactive', async () => {
    const { vm } = await open();
    mocks.file.mockResolvedValueOnce({ sessionId: 's1', modRoot: 'M:/A', path: 'M:/A/README' });
    await vm.actions.activate('README');
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', modRoot: 'M:/A', path: 'M:/A/README' });
    mocks.file.mockResolvedValueOnce(null);
    await vm.actions.activate('image.png');
    await vm.actions.activate('linked');
    expect(mocks.file).toHaveBeenCalledTimes(2);
    expect(mocks.open).toHaveBeenCalledOnce();
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it('routes undecodable text through the existing encoding feedback and keeps selection', async () => {
    const { vm } = await open();
    const error = { code: 'text.invalid_utf8', message: 'encoding error', location: { path: 'M:/A/README', line: null, column: null } };
    mocks.file.mockRejectedValueOnce(error);
    await vm.actions.activate('README');
    expect(vm.view.selected).toEqual(['README']);
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(error, '打开文件失败');
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it('reports an already delivered window request failure after leaving the browser', async () => {
    const { vm, wrapper } = await open();
    mocks.file.mockResolvedValueOnce({ sessionId: 's1', modRoot: 'M:/A', path: 'M:/A/README' });
    let fail!: (error: Error) => void;
    mocks.open.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const opening = vm.actions.activate('README');
    await flushPromises();
    expect(vm.view.opening).toBe('README');
    wrapper.unmount();
    fail(new Error('window startup failed'));
    await opening;
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expect.any(Error), '打开文本编辑器失败');
  });
  it('keeps accepted content through failure and recovers via refresh', async () => {
    const { vm } = await open();
    const before = vm.view.nodes;
    let fail!: (error: Error) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const reading = vm.actions.refresh();
    expect(vm.view.ready).toBe(true);
    expect(vm.view.nodes).toBe(before);
    fail(new Error('目录读取失败'));
    await reading;
    expect(vm.view.error).toContain('目录读取失败');
    expect(vm.view.nodes).toBe(before);
    await vm.actions.refresh();
    expect(vm.view.error).toBe('');
  });
  it('removes stale selection and expansion and invalidates an older child read', async () => {
    const { vm } = await open();
    await vm.actions.activate('data');
    await flushPromises();
    vm.actions.select(['data/spec.wpn']);
    let complete!: (result: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const old = vm.actions.load('data');
    mocks.directory.mockResolvedValueOnce({ directory: null, entries: [entry('README')] });
    await vm.actions.refresh();
    complete({ directory: 'data', entries: [entry('data/old')] });
    await old;
    expect(vm.view.expanded).toEqual([]);
    expect(vm.view.selected).toEqual([]);
    expect(vm.view.nodes.map((node) => node.key)).toEqual(['README']);
    expect(useFileBrowserStore().sessions.get('s1')!.directories.has('data')).toBe(false);
  });
  it('shares simultaneous directory reads and ignores late errors after release', async () => {
    const { vm, wrapper } = await open();
    let complete!: (value: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const count = mocks.directory.mock.calls.length;
    const first = vm.actions.load(null),
      second = vm.actions.load(null);
    expect(mocks.directory.mock.calls.length).toBe(count + 1);
    complete({ directory: null, entries: [entry('latest')] });
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(vm.view.nodes.map((node) => node.key)).toEqual(['latest']);
    let reject!: (error: Error) => void;
    mocks.file.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const opening = vm.actions.activate('latest');
    wrapper.unmount();
    reject(new Error('late'));
    await opening;
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });
  it('ends queued subtree updates when the parent listing removes a directory', async () => {
    const { vm } = await open();
    await vm.actions.activate('data');
    await flushPromises();
    mocks.directory.mockClear();
    mocks.directory.mockResolvedValueOnce({ directory: null, entries: [entry('README')] });
    await projectChangeFixture('s1', { paths: ['data'], tables: [], entities: [], resources: [], queryScopes: [], session: false });
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith('s1', null);
    expect(vm.view.directories.has('data')).toBe(false);
    expect(vm.view.expanded).toEqual([]);
  });
  it('shows a new folder when only the deployed file is invalidated', async () => {
    const { vm } = await open();
    mocks.directory.mockClear();
    mocks.directory.mockResolvedValueOnce({ directory: null, entries: [entry('data', 'directory'), entry('jars', 'directory')] });
    const paths = ['M:/A/jars/sample.jar', 'M:/A/JARS/sub/other.jar'];
    await projectChangeFixture('s1', { paths, tables: [], entities: [], resources: [], queryScopes: [], session: false });
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith('s1', null);
    expect(vm.view.nodes.map((node) => node.key)).toEqual(['data', 'jars']);
    await projectChangeFixture('s1', { paths, tables: [], entities: [], resources: [], queryScopes: [], session: false });
    expect(mocks.directory).toHaveBeenCalledOnce();
  });
  it('refreshes related loaded directories from saved, renamed and replayed paths', async () => {
    const { vm } = await open();
    await vm.actions.activate('data');
    await flushPromises();
    mocks.directory.mockClear();
    const result = savedWriteFixture();
    result.changes = [
      {
        kind: 'file',
        beforePath: 'M:/A/data/old.wpn',
        afterPath: 'M:/A/data/new.wpn',
        beforeExists: true,
        afterExists: true,
        afterText: '{}',
        beforeBinary: false,
        afterBinary: false,
        beforeFiles: [],
        afterFiles: [],
      },
    ];
    result.invalidation.paths = ['data/old.wpn', 'data/new.wpn'];
    const change = committedChangeFixture(result, 's1', 'M:/A');
    await dispatchProjectChangeFixture(change);
    await flushPromises();
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith('s1', 'data');
    mocks.directory.mockClear();
    void projectChangeFixture('s1', {
      paths: ['data/spec.wpn'],
      tables: [],
      entities: [],
      resources: [],
      queryScopes: [],
      session: false,
    });
    await flushPromises();
    expect(mocks.directory).toHaveBeenCalledExactlyOnceWith('s1', 'data');
  });
  it('releases late listener registration and module state during Mod removal', async () => {
    let finish!: (stop: () => void) => void;
    mocks.listen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { wrapper } = await open();
    wrapper.unmount();
    const stop = vi.fn();
    finish(stop);
    await flushPromises();
    expect(stop).toHaveBeenCalledOnce();
    useFileBrowserStore().releaseProjectState('M:/A');
    expect(useFileBrowserStore().sessions.has('s1')).toBe(false);
  });
});

describe('directory preload and display continuity', () => {
  it('prefetches one layer after display and reveals cached children before refreshing', async () => {
    const { vm } = await open();
    const rootNodes = vm.view.nodes;
    expect(mocks.directory).toHaveBeenCalledOnce();
    await paint();
    expect(mocks.directory.mock.calls.map((call) => call[1])).toEqual([null, 'data']);
    expect(vm.view.nodes).toBe(rootNodes);
    expect(vm.view.nodes[0]!.children).toEqual([]);
    await paint();
    expect(mocks.directory).toHaveBeenCalledTimes(2);

    let complete!: (value: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await vm.actions.activate('data');
    expect(vm.view.nodes[0]!.children!.map((node) => node.key)).toEqual(['data/nested', 'data/spec.wpn']);
    vm.actions.select(['data/spec.wpn']);
    vm.actions.setScroll(45);
    await paint();
    expect(mocks.directory).toHaveBeenLastCalledWith('s1', 'data/nested');
    expect(vm.view.directories.get('data')!.loading).toBe(true);
    complete({ directory: 'data', entries: [entry('data/nested', 'directory'), entry('data/spec.wpn')] });
    const before = vm.view.nodes;
    await flushPromises();
    expect(vm.view.nodes).toBe(before);
    expect(vm.view.selected).toEqual(['data/spec.wpn']);
    expect(vm.view.scrollTop).toBe(45);
  });
  it('joins a running preload on expansion and accepts its result once', async () => {
    const { vm } = await open();
    let complete!: (value: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await paint();
    await vm.actions.activate('data');
    expect(mocks.directory.mock.calls.filter((call) => call[1] === 'data')).toHaveLength(1);
    complete({ directory: 'data', entries: [entry('data/new.txt')] });
    await flushPromises();
    expect(vm.view.nodes[0]!.children![0]!.key).toBe('data/new.txt');
  });
  it('invalidates an in-flight listing on a committed change before reading its replacement', async () => {
    const { vm } = await open();
    let complete!: (value: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const old = vm.actions.load(null);
    mocks.directory.mockResolvedValueOnce({ directory: null, entries: [entry('current')] });
    void projectChangeFixture('s1', {
      paths: ['current'],
      tables: [],
      entities: [],
      resources: [],
      queryScopes: [],
      session: false,
    });
    await flushPromises();
    expect(await old).toBe(false);
    expect(vm.view.nodes.map((node) => node.key)).toEqual(['current']);
    complete({ directory: null, entries: [entry('obsolete')] });
    await flushPromises();
    expect(vm.view.nodes.map((node) => node.key)).toEqual(['current']);
  });
  it('ends queued frame work and late preloads on search, session replacement and release', async () => {
    const { vm, wrapper } = await open();
    mocks.search.mockResolvedValue(searchResult('find'));
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    await paint();
    expect(mocks.directory).toHaveBeenCalledOnce();
    vm.actions.clearSearch();
    await flushPromises();
    let complete!: (value: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await paint();
    register('s2', 'M:/B');
    await flushPromises();
    complete({ directory: 'data', entries: [entry('data/obsolete')] });
    await flushPromises();
    expect(useFileBrowserStore().sessions.get('s1')!.directories.get('data')!.entries).toBe(null);
    wrapper.unmount();
    await paint();
    expect(frames.size).toBe(0);
    expect(vm.view.title).toBe('M:/B');
  });
});

function searchResult(query: string, entries: FileEntry[] = [entry('data', 'directory'), entry('data/find.txt')]) {
  return { query, entries, matchedPaths: entries.filter((entry) => entry.kind === 'file').map((entry) => entry.relPath) };
}
describe('full Mod search state and input boundary', () => {
  it('resumes an interrupted initial directory read after clearing search and discards the old result', async () => {
    let finish!: (directory: FileDirectory) => void;
    mocks.directory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { vm } = await open();
    try {
      vm.actions.setSearch('first');
      vm.actions.clearSearch();
      await vm.ready;
      expect(mocks.directory.mock.calls).toEqual([
        ['s1', null],
        ['s1', null],
      ]);
      expect(vm.view.ready).toBe(true);
    } finally {
      finish({ directory: null, entries: [entry('stale')] });
      await flushPromises();
    }
    expect(vm.view.nodes.map((node) => node.key)).toContain('data');
    expect(vm.view.loading).toBe(false);
  });
  it('restores changed ordinary branches when a search ends while keeping unchanged searches local', async () => {
    const { vm } = await open();
    vm.actions.setExpanded(['data']);
    await flushPromises();
    mocks.search.mockResolvedValue(searchResult('find'));
    mocks.directory.mockClear();
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    vm.actions.clearSearch();
    await flushPromises();
    expect(mocks.directory).not.toHaveBeenCalled();
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    await projectChangeFixture('s1', {
      paths: ['data/created.txt'],
      tables: [],
      entities: [],
      resources: [],
      queryScopes: [],
      session: false,
    });
    expect(mocks.directory).not.toHaveBeenCalled();
    mocks.directory
      .mockResolvedValueOnce({ directory: null, entries: [entry('data', 'directory')] })
      .mockResolvedValueOnce({ directory: 'data', entries: [entry('data/created.txt')] });
    vm.actions.clearSearch();
    await vm.ready;
    expect(mocks.directory.mock.calls).toEqual([
      ['s1', null],
      ['s1', 'data'],
    ]);
    expect(vm.view.nodes[0]!.children![0]!.key).toBe('data/created.txt');
  });
  it('debounces input and lets Enter submit immediately without duplicating the pending timer', async () => {
    const { vm } = await open();
    vi.useFakeTimers();
    mocks.search.mockImplementation(async (_id: string, query: string) => searchResult(query));
    vm.actions.setSearch(' one ');
    await vi.advanceTimersByTimeAsync(249);
    expect(mocks.search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith('s1', 'one', null);
    vm.actions.setSearch('two');
    await vm.actions.submitSearch();
    expect(mocks.search).toHaveBeenLastCalledWith('s1', 'two', null);
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });
  it('automatically reveals matches while preserving ordinary expansion, selection and scrolling', async () => {
    const { vm } = await open();
    await vm.actions.activate('data');
    await flushPromises();
    vm.actions.select(['data/spec.wpn']);
    vm.actions.setScroll(75);
    mocks.search.mockResolvedValue(searchResult('find'));
    const ordinaryNodes = vm.view.nodes;
    vm.actions.setSearch('find');
    expect(vm.view.ready).toBe(true);
    expect(vm.view.nodes).toBe(ordinaryNodes);
    expect(vm.view.selected).toEqual(['data/spec.wpn']);
    expect(vm.view.scrollTop).toBe(75);
    await vm.actions.submitSearch();
    expect(vm.view.expanded).toEqual(['data']);
    expect(vm.view.nodes[0]!.children![0]!.key).toBe('data/find.txt');
    vm.actions.select(['data/find.txt']);
    vm.actions.setScroll(20);
    vm.actions.collapseAll();
    expect(vm.view.expanded).toEqual([]);
    await vm.actions.refresh();
    expect(vm.view.expanded).toEqual([]);
    expect(vm.view.selected).toEqual(['data/find.txt']);
    expect(vm.view.scrollTop).toBe(20);
    vm.actions.clearSearch();
    expect(vm.view.searching).toBe(false);
    expect(vm.view.expanded).toEqual(['data']);
    expect(vm.view.selected).toEqual(['data/spec.wpn']);
    expect(vm.view.scrollTop).toBe(75);
  });
  it('accepts only the latest search result and discards values and errors after release', async () => {
    const { vm, wrapper } = await open();
    let older!: (value: ReturnType<typeof searchResult>) => void;
    let latest!: (value: ReturnType<typeof searchResult>) => void;
    mocks.search
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            older = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            latest = resolve;
          }),
      );
    vm.actions.setSearch('old');
    const first = vm.actions.submitSearch();
    vm.actions.setSearch('latest');
    const second = vm.actions.submitSearch();
    latest(searchResult('latest', [entry('latest')]));
    await second;
    older(searchResult('old', [entry('old')]));
    await first;
    expect(vm.view.nodes[0]!.key).toBe('latest');
    let fail!: (error: Error) => void;
    mocks.search.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    vm.actions.setSearch('released');
    const pending = vm.actions.submitSearch();
    wrapper.unmount();
    fail(new Error('late'));
    await pending;
    expect(mocks.error).not.toHaveBeenCalled();
  });
  it('retains accepted search results on failure, retries and removes vanished search selection', async () => {
    const { vm } = await open();
    mocks.search.mockResolvedValueOnce(searchResult('find'));
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    vm.actions.select(['data/find.txt']);
    mocks.search.mockRejectedValueOnce(new Error('搜索失败'));
    await vm.actions.refresh();
    expect(vm.view.error).toContain('搜索失败');
    expect(vm.view.selected).toEqual(['data/find.txt']);
    expect(vm.view.nodes[0]!.key).toBe('data');
    mocks.search.mockResolvedValueOnce(searchResult('find', []));
    await vm.actions.refresh();
    expect(vm.view.error).toBe('');
    expect(vm.view.nodes).toEqual([]);
    expect(vm.view.selected).toEqual([]);
  });
  it('keeps search and sorting scoped to each session and rereads the active query on return', async () => {
    const { vm } = await open();
    mocks.search.mockImplementation(async (_id: string, query: string) => searchResult(query));
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    vm.actions.setSort('size');
    vm.actions.setSort('size');
    register('s2', 'M:/B');
    await flushPromises();
    expect(vm.view.searchText).toBe('');
    expect(vm.view.sort).toEqual({ key: 'name', ascending: true });
    useWorkspaceStore().activateFileBrowser('M:/A');
    await flushPromises();
    expect(vm.view.searchText).toBe('find');
    expect(vm.view.sort).toEqual({ key: 'size', ascending: false });
    expect(mocks.search).toHaveBeenLastCalledWith('s1', 'find', null);
  });
  it('refreshes an active full-tree query after committed changes', async () => {
    const { vm } = await open();
    mocks.search.mockResolvedValue(searchResult('find'));
    vm.actions.setSearch('find');
    await vm.actions.submitSearch();
    mocks.search.mockClear();
    void projectChangeFixture('s1', {
      paths: ['new/file.txt'],
      tables: [],
      entities: [],
      resources: [],
      queryScopes: [],
      session: false,
    });
    await flushPromises();
    expect(mocks.search).toHaveBeenCalledExactlyOnceWith('s1', 'find', null);
    expect(mocks.directory).toHaveBeenCalledOnce();
  });
  it('releases a queued debounce when clearing search or leaving its page', async () => {
    const { vm, wrapper } = await open();
    vi.useFakeTimers();
    vm.actions.setSearch('a');
    vm.actions.clearSearch();
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.search).not.toHaveBeenCalled();
    vm.actions.setSearch('b');
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.search).not.toHaveBeenCalled();
  });
});

it('reads the explicitly delivered target independently of workspace selection', async () => {
  register('other', 'M:/B');
  const { value: vm } = mountSetup(() => useFileBrowserViewModel(() => ({ sessionId: 's1', modRoot: 'M:/A' })));
  await flushPromises();
  expect(useWorkspaceStore().activeManifest!.sessionId).toBe('other');
  expect(mocks.directory).toHaveBeenCalledWith('s1', null);
  expect(vm.view.title).toBe('M:/A');
});

it.each(['resolve', 'reject'])('ends an older file-open decision on search before its late %s', async (outcome) => {
  const { vm } = await open();
  let finish!: (value: { sessionId: string; modRoot: string; path: string }) => void;
  let fail!: (error: Error) => void;
  mocks.file.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  const pending = vm.actions.activate('README');
  await flushPromises();
  vm.actions.setSearch('new search');
  if (outcome === 'resolve') finish({ sessionId: 's1', modRoot: 'M:/A', path: 'M:/A/README' });
  else fail(new Error('superseded file decision'));
  await pending;
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.error).not.toHaveBeenCalled();
});
