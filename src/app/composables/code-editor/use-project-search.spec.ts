import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { queryCodeDocuments } from '@/services/code-editor.service';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { writeTextContent } from '@/shared/runtime/text-content';
import { useCodeProject } from './use-code-project';
import { searchRows, useProjectSearch } from './use-project-search';
import { searchBatch, type SearchRequest } from './code-search';

const mocks = vi.hoisted(() => ({ load: vi.fn(), read: vi.fn<typeof queryCodeDocuments>(), terminate: vi.fn() }));
vi.mock('@/services/text-file-editing.service', () => ({ loadTextFile: mocks.load }));
vi.mock('@/services/code-editor.service', () => ({
  queryCodeEditorSources: async () => ({
    revision: 1,
    analysisRoots: [],
    sources: [],
    tables: [],
    coreRoot: null,
    compositionRoots: ['M:/ref'],
    fileRoots: [
      { sessionId: 'local', modRoot: 'M:/project', label: 'Local', readOnly: false },
      { sessionId: 'ref', modRoot: 'M:/ref', label: 'Other', readOnly: true },
    ],
  }),
  queryCodeDocuments: mocks.read,
}));
vi.mock('@/services/file-browser.service', () => ({
  queryFileSearch: async () => ({ entries: [{ kind: 'file', relPath: 'other.txt', name: 'other.txt', sizeBytes: 10 }] }),
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => await import('@/test/unit/project-changes'));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn() }) }));
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.load.mockImplementation(async (_session, _root, path) => ({ path, text: 'before', entity: null, baseVersions: [] }));
  mocks.read.mockResolvedValue([{ kind: 'text', text: 'before' }]);
  vi.stubGlobal(
    'Worker',
    class {
      onmessage?: (event: unknown) => void;
      terminate = mocks.terminate;
      postMessage(request: SearchRequest) {
        if (request.pattern.term !== 'waiting') queueMicrotask(() => this.onmessage?.({ data: { result: searchBatch(request) } }));
      }
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});
async function setup() {
  const owner = { sessionId: 'local', modRoot: 'M:/project' };
  const { value } = mountSetup(() => {
    const host = useTextFiles(owner);
    const project = useCodeProject(async () => {});
    const batch = useTextFileBatch(host, owner);
    return { host, project, search: useProjectSearch({ project, batch, documents: host.documents }) };
  });
  const { host, project, search } = value;
  await Promise.all([project.ready, host.ready]);
  await host.openFiles([{ path: 'M:/project/live.txt' }]);
  const file = host.active.value!;
  file.setText('草稿🪐\r\nbefore\rbefore\n');
  Object.assign(search.options, { term: 'before', replace: true, replacement: 'after', scope: 'all' });
  search.enabled.value = true;
  search.refresh();
  await flushPromises();
  return { host, project, search, file };
}
it('reviews only selected local hits, retains mixed endings and links undo across saved and draft documents', async () => {
  const { host, search, file } = await setup();
  expect(search.count.value).toBe(4);
  expect(search.selected.value).toBe(3);
  expect(search.groups.value[0]!.draft).toBe(true);
  expect(search.groups.value[2]!.file.source.readOnly).toBe(true);
  const changes = search.changes.value,
    first = search.groups.value[0]!;
  expect(search.selection.value.total).toBe(3);
  expect(search.selection.value.files.get(first)).toEqual({ checked: true, mixed: false });
  expect(changes.get(search.groups.value[2]!)?.size).toBe(0);
  search.omitted.add(first.hits[1]!);
  expect(search.selected.value).toBe(2);
  expect(search.changes.value).toBe(changes);
  expect(search.selection.value.files.get(first)).toEqual({ checked: false, mixed: true });
  await search.apply();
  expect(host.documents).toHaveLength(1);
  search.review.value = true;
  await search.apply();
  await flushPromises();
  expect(search.message.value).toMatch(/2 个文件.*替换 2 处.*未保存.*撤销/);
  const contents = () => host.documents.map((item) => writeTextContent(item.document.content.value));
  const after = ['草稿🪐\r\nafter\rbefore\n', 'after'];
  expect(contents()).toEqual(after);
  expect(file.undo()).toBe(true);
  expect(contents()).toEqual(['草稿🪐\r\nbefore\rbefore\n', 'before']);
  expect(host.active.value!.redo()).toBe(true);
  expect(contents()).toEqual(after);
});
it('invalidates a review on typing or source invalidation, including between open and apply', async () => {
  const { search, file, project, host } = await setup();
  search.review.value = true;
  file.setText('changed before');
  expect(search.review.value).toBe(false);
  search.refresh();
  await flushPromises();
  search.review.value = true;
  project.catalog.invalidate();
  expect(search.canReview.value).toBe(false);
  search.refresh();
  await flushPromises();
  search.review.value = true;
  mocks.load.mockImplementationOnce(async (_s, _r, path) => ({ path, text: 'changed on disk', entity: null, baseVersions: [] }));
  await search.apply();
  expect(search.problem.value).toContain('other.txt');
  expect(search.problem.value).toContain('重新生成预览');
  expect(host.documents.every((doc) => !doc.group.value)).toBe(true);
  expect(file.document.content.value.text.toString()).toBe('changed before');
});
it('cancels worker execution, reports partial results and rejects invalid or unchanged replacements', async () => {
  const { search } = await setup();
  search.options.term = 'waiting';
  search.refresh();
  await flushPromises();
  expect(search.busy.value).toBe(true);
  mocks.terminate.mockClear();
  search.cancel();
  await flushPromises();
  expect(mocks.terminate).toHaveBeenCalled();
  expect(search.busy.value).toBe(false);
  expect(search.done.value).toBe(false);
  search.options.regex = true;
  search.options.term = '[';
  expect(search.problem.value).toContain('正则表达式无效');
  Object.assign(search.options, { term: 'before', replacement: 'before' });
  search.refresh();
  await flushPromises();
  expect(search.selected.value).toBe(0);
  expect(search.selection.value.total).toBe(0);
  expect([...search.changes.value.values()].map((hits) => hits.size)).toEqual([0, 0, 0]);
  search.options.replacement = 'after';
  mocks.read.mockResolvedValueOnce([{ kind: 'problem', diagnostic: { code: 'io.unexpected', message: 'cannot read', location: null } }]);
  search.refresh();
  await flushPromises();
  expect(search.progress.value.problems).toEqual([{ path: 'M:/project/other.txt', message: '访问文件时出错' }]);
  expect(search.canReview.value).toBe(false);
});

it('navigates all expanded results and keeps omitted hits across folds and the search limit', async () => {
  const { search, file } = await setup();
  file.setText('before\r\n'.repeat(2498));
  search.refresh();
  await flushPromises();
  const groups = search.groups.value;
  const first = groups[0]!,
    last = groups[2]!;
  const end = last.hits[0]!;
  const expanded = searchRows(groups, new Set());
  expect(expanded.rows).toHaveLength(2506);
  expect(expanded.targets.at(-1)).toMatchObject({ hit: end, index: 2505 });
  expect(expanded.targets[100]?.hit).toBe(first.hits[100]);
  search.omitted.add(first.hits[2475]!);
  const folded = searchRows(groups, new Set([first.file.key]));
  expect(folded.targets).toHaveLength(2);
  expect(folded.targets.at(-1)).toMatchObject({ hit: end, index: 7 });
  expect(search.selected.value).toBe(2498);
  expect(search.canReview.value).toBe(true);
  expect(searchRows(groups, new Set()).targets[2475]?.hit).toBe([...search.omitted][0]);
  file.setText('before\n'.repeat(2499));
  search.refresh();
  await flushPromises();
  expect(search.count.value).toBe(2500);
  expect(search.problem.value).toContain('超过 2500');
  expect(search.canReview.value).toBe(false);
  expect(search.omitted.size).toBe(0);
});

it('keeps the same replacement boundary for a closed file, a clean tab and its draft, measured in UTF-8 bytes', async () => {
  const { host, search, file } = await setup();
  const path = 'M:/project/other.txt';
  const edge = 'before\r\n' + '🪐'.repeat((4 * 1024 * 1024 - 8) / 4);
  const large = edge + 'x';
  mocks.read.mockResolvedValue([{ kind: 'large' }]);
  search.options.scope = 'local';
  async function snapshot() {
    search.refresh();
    await flushPromises();
    return { count: search.selected.value, paths: search.groups.value.map((group) => group.file.path) };
  }
  const expected = { count: 2, paths: ['M:/project/live.txt'] };
  expect(await snapshot()).toEqual(expected);
  mocks.load.mockResolvedValueOnce({ path, text: large, entity: null, baseVersions: [] });
  await host.openFiles([{ path }]);
  const opened = host.active.value!;
  expect(opened.dirty.value).toBe(false);
  expect(await snapshot()).toEqual(expected);
  expect(search.progress.value.large).toEqual([path]);
  opened.setText(edge);
  expect(await snapshot()).toEqual({ count: 3, paths: [path, ...expected.paths] });
  expect(search.progress.value.large).toEqual([]);
  search.review.value = true;
  opened.setText(edge + '星🪐');
  expect(search.review.value).toBe(false);
  expect(await snapshot()).toEqual(expected);
  search.review.value = true;
  await search.apply();
  expect(writeTextContent(file.document.content.value)).toBe('草稿🪐\r\nafter\rafter\n');
  expect(writeTextContent(opened.document.content.value)).toBe(edge + '星🪐');
  expect(file.undo()).toBe(true);
  expect(writeTextContent(file.document.content.value)).toBe('草稿🪐\r\nbefore\rbefore\n');
});

it('identifies each omitted file by source and keeps it outside the applied batch', async () => {
  mocks.read.mockResolvedValueOnce([{ kind: 'binary' }]).mockResolvedValueOnce([{ kind: 'large' }]);
  const { search, host, file } = await setup();
  expect(search.progress.value.binary).toEqual(['M:/project/other.txt']);
  expect(search.progress.value.large).toEqual(['M:/ref/other.txt']);
  expect(search.canReview.value).toBe(true);
  search.review.value = true;
  await search.apply();
  expect(host.documents).toHaveLength(1);
  expect(writeTextContent(file.document.content.value)).toBe('草稿🪐\r\nafter\rafter\n');
});
