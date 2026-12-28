import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { useCodeLanguage } from '@/app/composables/code-editor/use-code-language';
import { useCodeFileRequests } from '@/app/composables/code-editor/use-code-file-requests';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ref, watch, shallowRef } from 'vue';
import CodeEditorContent from '@/app/components/code-editor/CodeEditorContent.vue';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { savedTextFixture } from '@/test/fixtures/write-result';
import { entityTargetFixture } from '@/test/fixtures/entity-target';
import {
  projectChangeFixture,
  projectChangeListeners,
  committedChangeFixture,
  dispatchProjectChangeFixture,
} from '@/test/unit/project-changes';
import type { loadTextFile, saveTextFile } from '@/services/text-file-editing.service';
import type { AppFeedback, CodeEditorDelivery, CodeScriptRequest, CodeEditorResult, TextFileData } from '@/shared/types';
import TextEditorSurface from '@/shared/ui/TextEditorSurface.vue';
import { textEditorSurface } from '@/test/unit/text-editor-surface';
import { writeTextContent } from '@/shared/runtime/text-document';
import * as textDocument from '@/shared/runtime/text-document';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useJavaActions } from '@/app/composables/java-analysis/use-java-actions';
import { Transaction } from '@codemirror/state';

const mocks = vi.hoisted(() => ({
  create: vi.fn<(request: CodeScriptRequest) => Promise<CodeEditorResult[]>>(),
  configuration: vi.fn<(request: NonNullable<CodeEditorDelivery['configuration']>) => Promise<void>>(async () => {}),
  lookup: vi.fn<(name: string) => Promise<void>>(async () => {}),
  wait: vi.fn<() => Promise<void>>(async () => {}),
  load: vi.fn<typeof loadTextFile>(),
  write: vi.fn<typeof saveTextFile>(),
  receive: null as ((delivery: CodeEditorDelivery) => void) | null,
  receipts: vi.fn<(key: string, results: CodeEditorResult[]) => Promise<void>>(async () => {}),
  feedback: {
    success: vi.fn(),
    error: vi.fn(),
    choose: vi.fn<AppFeedback['choose']>(),
    confirmWarning: vi.fn<AppFeedback['confirmWarning']>(),
  },
}));
vi.mock('@/services/text-file-editing.service', () => ({ loadTextFile: mocks.load, saveTextFile: mocks.write }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => mocks.feedback }));
vi.mock('@/services/code-editor.service', () => ({
  subscribeCodeEditor: async (receive: (delivery: CodeEditorDelivery) => void) => {
    mocks.receive = receive;
  },
  finishCodeEditorOpen: mocks.receipts,
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({
  ...(await import('@/test/unit/project-changes')),
  settleSavedContent: mocks.wait,
}));
vi.mock('@/app/composables/code-editor/use-code-editor-window', () => ({
  useCodeEditorWindow: () => {
    const host = createHost();
    const analysis = useJavaEditor(host, owner.modRoot);
    return {
      ...host,
      language: useCodeLanguage({ ...host, project: { sources: shallowRef(null), catalog: { generation: shallowRef(0) } } }),
      analysis,
      actions: useJavaActions(host, analysis, useTextFileBatch(host, owner).apply),
      closing: ref(false),
      game: { catalog: { inputs: ref([]), read: vi.fn() } },
      project: undefined,
    };
  },
}));
vi.mock('@/services/java-analysis.service', () => ({
  closeJavaEditor: async () => {},
  startJavaEditor: async () => {},
  syncJavaEditor: async () => {},
  inspectJavaEditor: async () => ({ diagnostics: [], outline: [], locations: [] }),
}));
vi.mock('@/app/composables/use-window-shortcuts', () => ({ useWindowShortcuts: () => {} }));
enableAutoUnmount(afterEach);
afterEach(() => vi.unstubAllGlobals());
const owner = { sessionId: 'sample-session', modRoot: 'M:/sample' };
function loaded(path: string, text = 'class Sample {}\r\n'): TextFileData {
  return { path, text, entity: null, baseVersions: [{ path, fingerprint: 'sample-version' }] };
}
beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.load.mockImplementation(async (_session, _root, path) => loaded(path));
  mocks.write.mockImplementation(async (_session, _root, path, text) => ({
    ...savedTextFixture(path, text),
    baseVersions: [{ path, fingerprint: 'saved-version' }],
  }));
  mocks.feedback.choose.mockResolvedValue(null);
});
describe('code editor document host', () => {
  it('keeps the last text and marks a deleted tab until undo restores it, including redo', async () => {
    const { value: host } = mountSetup(() => createHost());
    const path = 'M:/sample/active.txt';
    await host.ready;
    await host.openFiles([{ path }]);
    const file = host.active.value!;
    for (const reason of ['save', 'undo', 'redo'] as const) {
      const absent = reason !== 'undo';
      const result = savedTextFixture(path, 'restored');
      Object.assign(result.changes[0]!, { afterExists: !absent, beforeExists: absent, afterText: absent ? null : 'restored' });
      result.baseVersions = [{ path, fingerprint: absent ? null : 'restored' }];
      result.invalidation.paths = [path];
      await dispatchProjectChangeFixture({ ...committedChangeFixture(result, owner.sessionId, owner.modRoot), reason });
      expect(file.problem.value?.code).toBe(absent ? 'text.missing' : undefined);
      expect(writeTextContent(file.session.draftValue.value)).toBe(reason === 'save' ? 'class Sample {}\r\n' : 'restored');
    }
    expect(mocks.load).toHaveBeenCalledTimes(1);
    file.setText('recreated');
    await host.save(file);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(file.problem.value).toBeNull();
    expect(file.dirty.value).toBe(false);
  });
  it('follows a structured file handoff and its history without opening the old path', async () => {
    const { value: host } = mountSetup(() => createHost());
    const first = entityTargetFixture('ship', 'first', 'existing', owner.modRoot);
    const second = entityTargetFixture('ship', 'next', 'existing', owner.modRoot);
    await host.ready;
    await host.openFiles([{ path: first.write.path }]);
    const file = host.active.value!;
    for (const reason of ['save', 'undo', 'redo'] as const) {
      const [before, after] = reason === 'undo' ? [second, first] : [first, second];
      const result = savedTextFixture(after.write.path, after.id);
      result.changes[0]!.beforePath = before.write.path;
      result.identityChanges = [{ before, after }];
      result.invalidation.paths = [before.write.path, after.write.path];
      mocks.load.mockClear().mockImplementation(async (_id, _root, path) => loaded(path, after.id));
      await dispatchProjectChangeFixture({ ...committedChangeFixture(result, owner.sessionId, owner.modRoot), reason });
      expect(file.path.value).toBe(after.write.path);
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(owner.sessionId, owner.modRoot, after.write.path);
      expect(file.problem.value).toBeNull();
    }
  });
  it('keeps a multi-file receipt scoped to the actual paths of each open document', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    const paths = ['M:/sample/one.txt', 'M:/sample/two.txt'];
    await host.openFiles(paths.map((path) => ({ path })));
    const result = savedTextFixture(paths[0]!, 'one');
    result.changes.push(savedTextFixture(paths[1]!, 'two').changes[0]!);
    result.baseVersions = paths.map((path) => ({ path, fingerprint: path }));
    result.invalidation.paths = paths;
    await dispatchProjectChangeFixture(committedChangeFixture(result, owner.sessionId, owner.modRoot));
    for (const file of host.documents) {
      expect(file.participant.editing.targets.value.map((item) => item.path)).toEqual([file.path.value]);
    }
  });
  it('accepts one changed file without rereading the other 49 documents or changing their histories', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(Array.from({ length: 50 }, (_, index) => ({ path: `M:/sample/File${index}.txt` })));
    const first = host.documents[0]!,
      other = host.documents[1]!;
    other.setText('local draft');
    const states = host.documents.slice(1).map((file) => file.document.state.value);
    mocks.load.mockClear();
    const result = savedTextFixture(first.path.value, 'peer saved');
    result.baseVersions = [{ path: first.path.value, fingerprint: 'peer' }];
    result.invalidation = { ...result.invalidation, paths: [first.path.value], session: false };
    await dispatchProjectChangeFixture(committedChangeFixture(result, owner.sessionId, owner.modRoot));
    expect(writeTextContent(first.session.draftValue.value)).toBe('peer saved');
    expect(mocks.load).toHaveBeenCalledTimes(0);
    expect(host.documents.slice(1).map((file) => file.document.state.value)).toEqual(states);
    other.undo();
    expect(writeTextContent(other.session.draftValue.value)).toBe('class Sample {}\r\n');
    await projectChangeFixture(owner.sessionId, { ...result.invalidation, paths: ['M:/sample/File2.txt'] }, owner.modRoot);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    await projectChangeFixture(owner.sessionId, { ...result.invalidation, paths: [], session: true }, owner.modRoot);
    expect(mocks.load).toHaveBeenCalledTimes(51);
  });
  it.each(['finish', 'dispose'] as const)('settles composition before save capture and releases on %s', async (outcome) => {
    const { value: host, wrapper } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/Composition.java' }]);
    const file = host.documents[0]!,
      document = file.document;
    document.startComposition();
    document.dispatch(
      document.state.value.update({
        changes: { from: 0, insert: '中' },
        annotations: Transaction.userEvent.of('input.type.compose.start'),
      }),
    );
    const saving = host.save(file),
      repeated = host.save(file);
    expect(mocks.write).toHaveBeenCalledTimes(0);
    if (outcome === 'dispose') {
      wrapper.unmount();
      expect(await saving).toBe(false);
      expect(await repeated).toBe(false);
      expect(mocks.write).toHaveBeenCalledTimes(0);
      return;
    }
    document.dispatch(
      document.state.value.update({
        changes: { from: 0, to: 1, insert: '中文' },
        annotations: Transaction.userEvent.of('input.type.compose'),
      }),
    );
    document.finishComposition();
    await Promise.all([saving, repeated]);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write.mock.calls[0]![3]).toBe('中文class Sample {}\r\n');
    document.dispatch(
      document.state.value.update({ changes: { from: 0, insert: 'next' }, annotations: Transaction.userEvent.of('input.type') }),
    );
    file.undo();
    expect(writeTextContent(file.session.draftValue.value)).toBe('中文class Sample {}\r\n');
  });
  it('captures a save immediately when no composition is pending', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/Capture.java' }]);
    const file = host.documents[0]!;
    file.setText('submitted');
    const saving = host.save(file);
    file.setText('later');
    await saving;
    expect(mocks.write.mock.calls[0]![3]).toBe('submitted');
    expect(writeTextContent(file.session.draftValue.value)).toBe('later');
  });
  it('generates full text only on save, including large edits, switches and close capture', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    mocks.load.mockImplementation(async (_s, _r, path) => loaded(path, 'x'.repeat(path.endsWith('0.java') ? 10485760 : 102400)));
    await host.openFiles(Array.from({ length: 50 }, (_, index) => ({ path: `M:/sample/${index}.java` })));
    const serialized = vi.spyOn(textDocument, 'writeTextContent');
    try {
      for (const file of host.documents) {
        file.document.dispatch(file.document.state.value.update({ changes: { from: 0, insert: '中' } }));
        host.active.value = file;
      }
      const accepts = useSaveCommandStore().captureCloseState();
      expect(accepts()).toBe(true);
      expect(serialized).toHaveBeenCalledTimes(0);
      const first = host.documents[0]!;
      await host.save(first);
      expect(serialized).toHaveBeenCalledTimes(1);
      first.document.dispatch(first.document.state.value.update({ changes: { from: 0, insert: '后' } }));
      expect(accepts()).toBe(false);
      expect(serialized).toHaveBeenCalledTimes(1);
    } finally {
      serialized.mockRestore();
    }
  });
  it('selects once after a multi-file batch and clears the view before releasing its documents', async () => {
    const { value: host, wrapper } = mountSetup(() => createHost());
    await host.ready;
    const selected: Array<string | null> = [];
    const stop = watch(host.active, (document) => selected.push(document?.path.value ?? null), { flush: 'sync' });
    try {
      await host.openFiles(Array.from({ length: 50 }, (_, index) => ({ path: `M:/sample/Entry${index}.java` })));
      expect(selected).toEqual(['M:/sample/Entry49.java']);
      wrapper.unmount();
      expect(selected).toEqual(['M:/sample/Entry49.java', null]);
      expect(useSaveCommandStore().editTargets).toHaveLength(0);
    } finally {
      stop();
    }
  });
  it('binds independent document states to one input surface across tab switches', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const wrapper = mount(CodeEditorContent, {
      global: {
        stubs: {
          NButton: { template: '<button><slot /></button>' },
          NInput: true,
          NSelect: true,
          NPopover: { template: '<div><slot name="trigger"/><slot /></div>' },
          NSplit: { template: '<div><slot name="1"/><slot name="2"/></div>' },
          TextEditorSurface: textEditorSurface,
        },
      },
    });
    await flushPromises();
    mocks.receive!({ key: 'view', files: [{ path: 'M:/sample/A.java' }, { path: 'M:/sample/B.java' }] });
    await flushPromises();
    const surface = wrapper.getComponent(TextEditorSurface);
    expect(wrapper.get('[aria-label="展开大纲"]').attributes('aria-pressed')).toBe('false');
    await wrapper.get('[aria-label="展开大纲"]').trigger('click');
    expect(wrapper.get('[aria-label="收起大纲"]').attributes('aria-pressed')).toBe('true');
    const second = surface.props('document');
    await wrapper.findAll('[role="tab"]')[0]!.trigger('click');
    const first = surface.props('document');
    first.dispatch(first.state.value.update({ changes: { from: 0, insert: '中' }, selection: { anchor: 1 } }));
    const state = first.state.value;
    await wrapper.findAll('[role="tab"]')[1]!.trigger('click');
    expect(surface.props('document')).toBe(second);
    await wrapper.findAll('[role="tab"]')[0]!.trigger('click');
    expect(surface.props('document').state.value).toBe(state);
    expect(state.selection.main.head).toBe(1);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    await wrapper.findAll('[role="tab"]')[1]!.trigger('click');
    const path = 'M:/sample/B.java';
    const result = savedTextFixture(path, '');
    Object.assign(result.changes[0]!, { afterExists: false, afterText: null });
    result.baseVersions = [{ path, fingerprint: null }];
    await dispatchProjectChangeFixture(committedChangeFixture(result, owner.sessionId, owner.modRoot));
    await flushPromises();
    expect(wrapper.get('.code-editor-status').text()).toContain('磁盘上找不到文件');
    expect(wrapper.findAll('[role="tab"]')[1]!.attributes('aria-description')).toContain('磁盘上找不到文件');
    expect(wrapper.get('.code-editor-status').text()).not.toContain('已保存');
    expect(surface.props('document').state.value.doc.toString()).toBe('class Sample {}\n');
  });
  it('reopens the same file after discarding and replaces its released text state', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/Neighbor.java' }, { path: 'M:/sample/Reopen.java' }]);
    const old = host.active.value!;
    old.setText('changed');
    mocks.feedback.choose.mockResolvedValueOnce('discard');
    await host.close(old);
    await host.openFiles([{ path: 'M:/sample/Reopen.java' }]);
    expect(host.active.value).not.toBe(old);
    expect(host.active.value!.document.state.value.doc.toString()).toBe('class Sample {}\n');
    host.active.value!.document.locate(1, 7);
    expect(host.active.value!.document.state.value.selection.main.head).toBe(6);
  });
  it('releases an in-flight document read when the window is destroyed', async () => {
    const { value: host, wrapper } = mountSetup(() => createHost());
    await host.ready;
    let complete!: (value: TextFileData) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const opening = host.openFiles([{ path: 'M:/sample/Deferred.java' }]);
    await flushPromises();
    wrapper.unmount();
    await opening;
    expect(host.documents).toHaveLength(0);
    expect(useSaveCommandStore().editTargets).toHaveLength(0);
    complete(loaded('M:/sample/Deferred.java'));
    await flushPromises();
    expect(host.documents).toHaveLength(0);
  });
  it('reuses loaded documents and keeps independent history and view across switches', async () => {
    const { value: host, wrapper } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/a/Entry.java' }, { path: 'M:/sample/b/Entry.java' }]);
    const [first, second] = host.documents;
    first!.setText('first');
    second!.setText('second');
    first!.document.locate(1, 4);
    for (let index = 0; index < 100; index++) host.active.value = index % 2 ? first! : second!;
    await host.openFiles([{ path: first!.path.value, line: 1, column: 3 }]);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(host.documents).toHaveLength(2);
    expect(host.label(first!)).toBe('a/Entry.java');
    first!.undo();
    expect(writeTextContent(first!.session.draftValue.value)).toBe('class Sample {}\r\n');
    expect(writeTextContent(second!.session.draftValue.value)).toBe('second');
    wrapper.unmount();
    expect(useSaveCommandStore().editTargets).toHaveLength(0);
    expect(projectChangeListeners.size).toBe(0);
  });
  it('preloads ordered files without activating them and reuses each for an explicit open', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    const path = 'M:/sample/A.java',
      reference = 'R:/library/Other.java';
    const [first, second, alias] = await Promise.all([
      host.preload(path),
      host.preload(reference, 'source'),
      host.preload('M:/sample/a.java'),
    ]);
    expect(first!.created).toBe(true);
    expect(second!.document.readOnly).toBe(true);
    expect(alias!.created).toBe(false);
    expect(alias!.document).toBe(first!.document);
    expect(host.documents).toEqual([first!.document, second!.document]);
    expect(host.active.value).toBeNull();
    expect(host.location.value).toBeNull();
    expect(host.recent.value).toHaveLength(0);
    expect(host.preview.value).toBeNull();
    expect(mocks.load).toHaveBeenCalledOnce();
    first!.document.document.locate(1, 6);
    await host.openFiles([{ path }]);
    expect(host.active.value).toBe(first!.document);
    expect(first!.document.document.state.value.selection.main.head).toBe(5);
    await host.openFiles([{ path, line: 1, column: 3 }]);
    expect(first!.document.document.state.value.selection.main.head).toBe(2);
    expect(await host.openSnapshot(reference, 'ignored')).toBe(second!.document);
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(host.documents).toHaveLength(2);
  });
  it('resolves aliases against the latest tab path while another load is in flight', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    const path = 'M:/sample/Old.java';
    const next = 'M:/sample/New.java';
    const current = (await host.preload(path))!.document;
    mocks.load.mockImplementationOnce(async () => {
      current.pendingPath.value = next;
      return loaded(next);
    });
    const found = await host.preload('M:/sample/new.java');
    expect(found?.created).toBe(false);
    expect(found?.document).toBe(current);
    await host.openFiles([{ path: 'm:\\SAMPLE\\new.java' }]);
    expect(host.active.value).toBe(current);
    expect(host.label(current)).toBe('New.java');
    current.pendingPath.value = null;
    await host.openFiles([{ path }]);
    expect(host.active.value).toBe(current);
    expect(host.label(current)).toBe('Old.java');
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(useSaveCommandStore().editTargets).toHaveLength(1);
  });
  it('releases failed and duplicate preload participants and stays responsive', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    mocks.load.mockRejectedValueOnce(new Error('moved'));
    await expect(host.preload('M:/sample/moved')).rejects.toThrow('moved');
    const path = 'M:/sample/present';
    const file = await host.preload(path);
    mocks.load.mockResolvedValueOnce(loaded(path));
    const alias = await host.preload('M:/sample/alias');
    expect(alias!.document).toBe(file!.document);
    expect(alias!.created).toBe(false);
    expect(host.documents).toHaveLength(1);
    expect(useSaveCommandStore().editTargets).toHaveLength(1);
  });
  it('delivers queued batches in order and continues after a failed file', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    mocks.load.mockImplementation(async (_s, _r, path) => {
      if (path.endsWith('Missing.java')) throw new Error('sample read failed');
      return loaded(path);
    });
    mocks.receive!({ key: 'batch-first', files: [{ path: 'M:/sample/A.java' }, { path: 'M:/sample/Missing.java' }] });
    mocks.receive!({ key: 'batch-next', files: [{ path: 'M:/sample/B.java' }] });
    await flushPromises();
    await host.settle();
    expect(host.documents.map((doc) => doc.path.value)).toEqual(['M:/sample/A.java', 'M:/sample/B.java']);
    expect(mocks.receipts.mock.calls.map(([key]) => key)).toEqual(['batch-first', 'batch-next']);
    expect(mocks.receipts.mock.calls[0]![1][1]!.diagnostic!.message).toContain('sample read failed');
  });
  it('saves the original document once and retains later input after switching tabs', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/A.java' }, { path: 'M:/sample/B.java' }]);
    const first = host.documents[0]!;
    first.setText('submitted');
    const submitted = first.session.draftValue.value;
    let complete!: (value: Awaited<ReturnType<typeof saveTextFile>>) => void;
    mocks.write.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const saving = host.save(first);
    const repeated = host.save(first);
    await flushPromises();
    first.setText('later');
    host.active.value = host.documents[1]!;
    complete({
      ...savedTextFixture(first.path.value, 'submitted'),
      baseVersions: [{ path: first.path.value, fingerprint: 'saved' }],
    });
    await Promise.all([saving, repeated]);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(writeTextContent(first.session.draftValue.value)).toBe('later');
    expect(writeTextContent(first.session.baselineSnapshot.value!.value)).toBe('submitted');
    expect(first.session.baselineSnapshot.value!.value).toBe(submitted);
    expect(first.session.dirty.value).toBe(true);
  });
  it('accepts background external updates, retains dirty drafts and follows a moved file', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles([{ path: 'M:/sample/A.java' }, { path: 'M:/sample/B.java' }]);
    const first = host.documents[0]!;
    first.setText('draft');
    mocks.load.mockRejectedValueOnce(new Error('sample file temporarily absent'));
    await projectChangeFixture(
      owner.sessionId,
      { paths: ['A.java'], tables: [], entities: [], resources: [], queryScopes: [], session: false },
      owner.modRoot,
    );
    expect(first.problem.value?.message).toContain('temporarily absent');
    mocks.load.mockImplementation(async (_s, _r, path) => loaded(path, 'external'));
    await projectChangeFixture(
      owner.sessionId,
      { paths: ['A.java'], tables: [], entities: [], resources: [], queryScopes: [], session: false },
      owner.modRoot,
    );
    expect(writeTextContent(first.session.draftValue.value)).toBe('draft');
    expect(first.session.hasPendingExternalValue.value).toBe(true);
    mocks.feedback.choose.mockResolvedValueOnce('follow');
    await projectChangeFixture(
      owner.sessionId,
      {
        paths: [],
        tables: [],
        entities: [],
        resources: [],
        queryScopes: [],
        session: false,
        renames: [['M:/sample/A.java', 'M:/sample/sub/C.java']],
      },
      owner.modRoot,
    );
    const confirmation = mocks.feedback.choose.mock.lastCall![0];
    expect(confirmation.content).toContain('M:/sample/A.java');
    expect(confirmation.content).toContain('M:/sample/sub/C.java');
    expect(confirmation.content).toContain('下次保存');
    expect(confirmation.choices[0]!.label).toBe('保留修改并继续');
    expect(first.path.value).toBe('M:/sample/sub/C.java');
    expect(writeTextContent(first.session.draftValue.value)).toBe('draft');
    expect(first.problem.value).toBeNull();
  });
  it('reuses a clean preview after a successful load and promotes it on editing, pinning, or a permanent open', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    const open = (name: string, temporary = true) => host.openFiles([{ path: 'M:/sample/' + name }], temporary);
    await open('a');
    const first = host.active.value!;
    mocks.load.mockRejectedValueOnce(new Error('missing'));
    expect((await open('b'))[0]?.diagnostic?.message).toBe('missing');
    expect(host.preview.value).toBe(first);
    await open('b');
    expect(host.documents).toHaveLength(1);
    expect(host.closed).toHaveLength(0);
    expect(first.document.state.value.doc.length).toBe(0);
    const second = host.active.value!;
    second.setText('x');
    second.undo();
    expect(host.preview.value).toBeNull();
    await open('c');
    host.pin(host.active.value!);
    await open('d');
    await open('d', false);
    await open('e');
    expect(host.documents.map((file) => host.label(file))).toEqual(['b', 'c', 'd', 'e']);
    expect(host.preview.value).toBe(host.active.value);
    expect(host.pinned.has(host.documents[1]!)).toBe(true);
    await open('b');
    expect(host.preview.value).toBe(host.documents[3]);
    expect(host.active.value).toBe(second);
    await host.close(second);
    expect(host.active.value).toBe(host.documents[2]);
    expect(host.closed).toMatchObject([{ path: 'M:/sample/b', line: 1, column: 1, readOnly: false }]);
    await open('b', false);
    expect(host.closed).toHaveLength(0);
  });
  it('captures the complete close selection before one confirmation and rejects edits during that confirmation', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(['a', 'b', 'c', 'd'].map((name) => ({ path: 'M:/sample/' + name })));
    const [a, b, c, d] = host.documents;
    host.active.value = a!;
    host.active.value = c!;
    await host.close(c!);
    expect(host.active.value).toBe(a);
    a!.setText('first');
    b!.setText('second');
    mocks.feedback.choose.mockImplementationOnce(async (options) => {
      expect(options.content).toContain('M:/sample/a\nM:/sample/b');
      d!.setText('new');
      return 'discard';
    });
    expect(await host.closeFiles(host.documents.slice())).toBe(false);
    expect(host.documents).toHaveLength(3);
    expect(host.documents.every(host.modified)).toBe(true);
    mocks.feedback.choose.mockResolvedValueOnce('save');
    expect(await host.closeFiles(host.documents.slice())).toBe(true);
    expect(mocks.write).toHaveBeenCalledTimes(3);
    expect(mocks.feedback.choose).toHaveBeenCalledTimes(2);
    expect(host.active.value).toBeNull();
    expect(host.documents).toHaveLength(0);
    expect(host.recent.value).toHaveLength(0);
  });
  it('allows a discarded input wait to finish while a saved input waits for committed text', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(['a', 'b'].map((name) => ({ path: 'M:/sample/' + name })));
    const [a, b] = host.documents;
    a!.document.startComposition();
    const waiter = a!.document.waitForInput();
    mocks.feedback.choose.mockResolvedValueOnce('discard');
    expect(await host.closeFiles([a!])).toBe(true);
    await waiter;
    expect(mocks.write).not.toHaveBeenCalled();
    b!.setText('initial');
    b!.document.startComposition();
    mocks.feedback.choose.mockResolvedValueOnce('save');
    const closing = host.closeFiles([b!]);
    await flushPromises();
    expect(mocks.write).not.toHaveBeenCalled();
    b!.setText('committed');
    b!.document.finishComposition();
    expect(await closing).toBe(true);
    expect(mocks.write.mock.calls[0]![3]).toBe('committed');
  });
  it('holds the tabs until a delayed save delivery arrives and checks for edits made during delivery', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(['a', 'b'].map((name) => ({ path: 'M:/sample/' + name })));
    const [a, b] = host.documents;
    a!.setText('first');
    b!.setText('second');
    const accepting = ref(false);
    vi.spyOn(b!.session.savingStatus, 'value', 'get').mockImplementation(() => accepting.value);
    mocks.feedback.choose.mockResolvedValueOnce('save');
    const write = mocks.write.getMockImplementation()!;
    mocks.write.mockImplementationOnce(async (...args) => {
      accepting.value = true;
      return write(...args);
    });
    mocks.wait.mockImplementationOnce(async () => {
      expect(host.documents).toHaveLength(2);
      expect(b!.dirty.value).toBe(false);
      a!.setText('new input');
      accepting.value = false;
    });
    expect(await host.closeFiles([a!, b!])).toBe(false);
    expect(mocks.wait).toHaveBeenCalledWith(owner.modRoot);
    expect(host.documents).toHaveLength(2);
    expect(a!.dirty.value).toBe(true);
  });
  it('keeps a new edit made to a second tab during a group close save', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(['a', 'b'].map((name) => ({ path: 'M:/sample/' + name })));
    const [a, b] = host.documents;
    a!.setText('edit');
    mocks.feedback.choose.mockResolvedValueOnce('save');
    const write = mocks.write.getMockImplementation()!;
    mocks.write.mockImplementationOnce(async (...args) => {
      b!.setText('later');
      return write(...args);
    });
    expect(await host.closeFiles([a!, b!])).toBe(false);
    expect(host.documents).toHaveLength(2);
    expect(b!.dirty.value).toBe(true);
  });
  it('closes adjacent tabs, preserves canceled or failed saves and ends at an empty view', async () => {
    const { value: host } = mountSetup(() => createHost());
    await host.ready;
    await host.openFiles(['A', 'B', 'C'].map((name) => ({ path: `M:/sample/${name}.java` })));
    const [first, middle, last] = host.documents;
    middle!.setText('modified');
    host.active.value = middle!;
    await host.close(middle!);
    expect(host.documents).toHaveLength(3);
    mocks.feedback.choose.mockResolvedValueOnce('save');
    mocks.write.mockRejectedValueOnce(new Error('sample write failed'));
    await expect(host.close(middle!)).rejects.toThrow('sample write failed');
    expect(host.documents).toHaveLength(3);
    mocks.feedback.choose.mockResolvedValueOnce('discard');
    await host.close(middle!);
    expect(host.active.value).toBe(last);
    await host.close(last!);
    expect(host.active.value).toBe(first);
    await host.close(first!);
    expect(host.active.value).toBeNull();
  });
});

it('acknowledges type requests once with their original failure before receiving a new request', async () => {
  const { value: host } = mountSetup(() => createHost());
  await host.ready;
  mocks.lookup.mockClear().mockRejectedValueOnce({ code: 'java.missing', message: 'Type unavailable', location: null });
  const request = { key: 'lookup', files: [], javaType: 'sample.Outer$Inner' };
  mocks.receive!(request);
  mocks.receive!(request);
  await flushPromises();
  expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(request.javaType);
  expect(mocks.receipts).toHaveBeenCalledWith('lookup', [], expect.objectContaining({ code: 'java.missing', message: 'Type unavailable' }));
  mocks.receive!({ ...request, key: 'another' });
  await flushPromises();
  expect(mocks.receipts).toHaveBeenLastCalledWith('another', []);
});

it('routes a configuration path once and returns a revoked source error to the requesting form', async () => {
  const { value: host } = mountSetup(() => createHost());
  await host.ready;
  const configuration = { path: 'M:/core/file.json', readOnly: true, field: ['effects', '2', 'id.with.dot'] };
  const request = { key: 'source', files: [], configuration };
  mocks.configuration.mockRejectedValueOnce({ code: 'file.unavailable', message: 'Source changed', location: null });
  mocks.receive!(request);
  mocks.receive!(request);
  await flushPromises();
  expect(mocks.configuration).toHaveBeenCalledExactlyOnceWith(configuration);
  expect(mocks.receipts).toHaveBeenCalledWith('source', [], expect.objectContaining({ code: 'file.unavailable' }));
  expect(mocks.load).not.toHaveBeenCalled();
});

it('delivers a single script preview per key and waits for the generated type', async () => {
  const { value: host } = mountSetup(() => createHost());
  await host.ready;
  const request: CodeEditorDelivery = { key: 'link', files: [], script: { template: 'beam', field: 'beamEffect', previous: 'a.Old' } };
  let release!: (results: CodeEditorResult[]) => void;
  mocks.create.mockImplementationOnce(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  mocks.receive!(request);
  mocks.receive!(request);
  await flushPromises();
  expect(mocks.create).toHaveBeenCalledExactlyOnceWith(request.script);
  expect(mocks.receipts).not.toHaveBeenCalledWith('link', expect.anything());
  const receipt = [{ path: 'M:/sample/src/b/New.java', javaType: 'b.New', diagnostic: null }];
  release(receipt);
  await flushPromises();
  expect(mocks.receipts).toHaveBeenLastCalledWith('link', receipt);
});

function createHost() {
  const host = useTextFiles(owner);
  return { ...host, ready: useCodeFileRequests(host, host.ready, mocks.lookup, mocks.create, mocks.configuration) };
}
