import { dialogText, selectDialogOption } from '@/test/unit/dialog-text';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import type { WindowFeedback, ManagedWindowContext, WindowSaveMessage, WindowSaveReply, WindowSaveRequest } from '@/shared/types';
import { AppError } from '@/shared/lib/errors';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import { useSaveCommandStore, type EditParticipant } from '@/stores/save-command.store';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import type { DocumentSaveResult } from '@/shared/runtime/document-editor';
import { createModSaveCoordinator, prepareCloseSave } from './mod-save.orchestrator';
import {
  registerWindowSaveReceiver,
  unregisterWindowSaveReceiver,
  queryEditTargetOwners,
  requestWindowSave,
} from '@/services/window.service';
const wire = vi.hoisted(() => ({
  label: 'main',
  context: { value: null as ManagedWindowContext | null },
  active: 'a',
  owners: ['main'],
  receivers: new Map<string, (message: WindowSaveMessage) => void>(),
  replies: new Map<number, { resolve: (value: WindowSaveReply) => void; reject: (error: unknown) => void }>(),
  sequence: 0,
  order: [] as string[],
}));
vi.mock('@/windows/current.window', () => ({ currentWindowLabel: () => wire.label }));
vi.mock('@/windows/window-context.window', () => ({ managedWindowContext: wire.context }));
vi.mock('@/stores/project.store', () => ({
  useProjectStore: () => ({ getManifest: (root: string) => ({ sessionId: root.slice(-1), modRoot: root }) }),
}));
vi.mock('@/stores/workspace.store', () => ({
  useWorkspaceStore: () => ({
    get activeManifest() {
      return { sessionId: wire.active, modRoot: 'M:/' + wire.active };
    },
  }),
}));
vi.mock('@/services/window.service', () => ({
  registerWindowSaveReceiver: vi.fn(async (receive: (message: WindowSaveMessage) => void) => {
    wire.receivers.set(wire.label, receive);
    return ++wire.sequence;
  }),
  unregisterWindowSaveReceiver: vi.fn(async () => {}),
  queryEditTargetOwners: vi.fn(async () => wire.owners),
  requestWindowSave: vi.fn(
    (receiver: string, request: WindowSaveRequest) =>
      new Promise<WindowSaveReply>((resolve, reject) => {
        const requestId = ++wire.sequence;
        wire.replies.set(requestId, { resolve, reject });
        wire.receivers.get(receiver)!({ owner: wire.label, requestId, receiverGeneration: 1, request });
      }),
  ),
  replyWindowSave: vi.fn(async (message: WindowSaveMessage, result: WindowSaveReply, diagnostic: unknown) => {
    const pending = wire.replies.get(message.requestId)!;
    wire.replies.delete(message.requestId);
    if (diagnostic) pending.reject(diagnostic);
    else pending.resolve(result);
  }),
}));
function feedback(): WindowFeedback {
  return {
    fileActions: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    choose: vi.fn(async () => null),
    confirmDanger: vi.fn(),
    confirmWarning: vi.fn(),
  };
}
function editor(name: string, sessionId = 'a') {
  const targetKey = ref(name),
    dirty = ref(true),
    inputs = createFieldInputs(targetKey);
  const save = vi.fn<() => Promise<DocumentSaveResult>>(async () => {
    wire.order.push(name);
    dirty.value = false;
    return { status: 'saved', receipt: savedWriteFixture() };
  });
  const participant = {
    targetKey,
    modRoot: ref('M:/' + sessionId),
    saving: ref(false),
    waitForSave: async () => true,
    editing: {
      label: name,
      dirty,
      targets: ref([{ sessionId, modRoot: 'M:/' + sessionId, path: 'M:/' + sessionId + '/' + name }]),
      draftSession: { draftValue: ref({}), inputs },
      save,
    },
  };
  const release = useSaveCommandStore().registerSaveParticipant(participant);
  return { participant, save, dirty, inputs, targetKey, release };
}
function coordinatorFixture(...args: Parameters<typeof createModSaveCoordinator>) {
  const coordinator = createModSaveCoordinator(...args);
  onTestFinished(async () => {
    coordinator.dispose();
    await flushPromises();
  });
  return coordinator;
}
beforeEach(() => {
  setActivePinia(createPinia());
  wire.label = 'main';
  wire.active = 'a';
  wire.context.value = null;
  wire.owners = ['main'];
  wire.order = [];
  wire.receivers.clear();
  wire.replies.clear();
  vi.clearAllMocks();
});
describe('Mod save coordination', () => {
  it('reports only pending local paths for file operations without saving or disclosing handles', async () => {
    coordinatorFixture(feedback(), () => false);
    const a = editor('a'),
      b = editor('b'),
      other = editor('c', 'other');
    b.dirty.value = false;
    const request = { target: { sessionId: 'a', modRoot: 'M:/a' }, action: { kind: 'pendingPaths' as const } };
    await expect(requestWindowSave('main', request)).resolves.toEqual({ kind: 'paths', paths: ['M:/a/a'] });
    b.participant.saving.value = true;
    await expect(requestWindowSave('main', request)).resolves.toEqual({ kind: 'paths', paths: ['M:/a/a', 'M:/a/b'] });
    for (const file of [a, b, other]) expect(file.save).not.toHaveBeenCalled();
  });

  it('only includes the selected sessions and saves linked texts once even with a clean lead', async () => {
    const a = editor('a'),
      b = editor('b'),
      other = editor('z', 'b');
    const group = { revision: 1, members: [a.participant, b.participant] };
    a.dirty.value = false;
    const reveal = vi.fn();
    for (const member of group.members) {
      const editing: EditParticipant = member.editing;
      editing.saveGroup = () => group;
      if (member === b.participant) editing.reveal = reveal;
    }
    const groups = prepareCloseSave(useSaveCommandStore(), { kind: 'sessions', sessionIds: ['a'] });
    expect(groups.map((item) => item.document)).toEqual([{ label: '关联文件 (2)', paths: ['M:/a/a', 'M:/a/b'] }]);
    await groups[0]!.save();
    expect(wire.order).toEqual(['a']);
    expect(other.save).not.toHaveBeenCalled();
    await groups[0]!.reveal({ code: 'file', message: 'failure', location: { path: 'M:/a/b' } });
    expect(reveal).toHaveBeenCalledOnce();
  });
  it.each(['draft', 'target', 'membership', 'input'])('rechecks the confirmed %s before saving a later document', async (change) => {
    const item = editor('a');
    const [entry] = prepareCloseSave(useSaveCommandStore(), { kind: 'application' });
    if (change === 'draft') item.participant.editing.draftSession.draftValue.value = { text: 1 };
    if (change === 'target') item.participant.editing.targets.value[0]!.path = 'other';
    if (change === 'membership') item.release();
    if (change === 'input') item.inputs.cancel();
    await expect(entry!.save()).rejects.toThrow(/变化/);
    expect(item.save).not.toHaveBeenCalled();
  });
  it('identifies an earlier cancelled save without claiming the selected file changed', async () => {
    const item = editor('a');
    item.participant.waitForSave = async () => false;
    const [entry] = prepareCloseSave(useSaveCommandStore(), { kind: 'application' });
    await expect(entry!.save()).rejects.toThrow(/上一次保存.*未完成/);
    expect(item.save).not.toHaveBeenCalled();
  });
  it.each(['close', 'retry', 'regroup'] as const)('consumes one failed write per associated operation before %s', async (outcome) => {
    const a = editor('a'),
      b = editor('b'),
      output = feedback();
    const group = { revision: 1, members: [b.participant, a.participant] };
    for (const member of group.members) {
      const editing: EditParticipant = member.editing;
      editing.saveGroup = () => group;
    }
    a.dirty.value = false;
    a.save.mockRejectedValueOnce(new Error('batch failed'));
    let summary = '';
    vi.mocked(output.choose).mockImplementationOnce(async (options) => {
      summary = dialogText(options);
      if (outcome === 'regroup') group.revision++;
      return outcome === 'close' ? null : 'retry';
    });
    await coordinatorFixture(output, () => false).saveCurrentMod();
    expect(summary).toContain('失败 1 项');
    expect(summary).toContain('M:/a/a');
    expect(summary).toContain('M:/a/b');
    expect(a.save).toHaveBeenCalledTimes(outcome === 'retry' ? 2 : 1);
    expect(b.save).not.toHaveBeenCalled();
    expect(output.success).toHaveBeenCalledTimes(outcome === 'retry' ? 1 : 0);
    if (outcome === 'regroup') expect(vi.mocked(output.choose).mock.lastCall![0].choices).toEqual([]);
  });
  it('confirms the whole associated scope and refuses changed input in a companion document', async () => {
    const a = editor('build.gradle'),
      b = editor('companion'),
      output = feedback();
    const group = { revision: 1, members: [a.participant, b.participant] };
    for (const member of group.members) {
      const editing: EditParticipant = member.editing;
      editing.saveGroup = () => group;
    }
    let details = '';
    vi.mocked(output.choose).mockImplementationOnce(async (options) => {
      details = dialogText(options);
      b.participant.editing.draftSession.draftValue.value = { changed: 'later' };
      return 'save';
    });
    coordinatorFixture(output, () => false);
    const reply = await requestWindowSave('main', {
      target: { sessionId: 'a', modRoot: 'M:/a' },
      action: { kind: 'prepare', preparation: { purpose: 'sync', paths: ['M:/a/build.gradle'] } },
    });
    expect(details).toContain('M:/a/companion');
    expect(reply).toMatchObject({ kind: 'results', items: [{ status: 'failed' }] });
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).not.toHaveBeenCalled();
  });
  it('prepares configuration inputs in another window and filters ordinary drafts', async () => {
    const unrelated = editor('notes.txt'),
      output = feedback();
    vi.mocked(output.choose).mockResolvedValue('save');
    coordinatorFixture(output, () => false);
    setActivePinia(createPinia());
    wire.label = 'text-window';
    const config = editor('build.gradle'),
      notes = editor('other.txt');
    const initiator = feedback();
    vi.mocked(initiator.choose).mockResolvedValue('save');
    coordinatorFixture(initiator, () => false);
    wire.owners = ['main', 'text-window'];
    const result = await requestWindowSave('main', {
      target: { sessionId: 'a', modRoot: 'M:/a' },
      action: { kind: 'prepare', preparation: { purpose: 'sync', paths: ['M:/a/build.gradle'] } },
    });
    expect(result).toMatchObject({ kind: 'results', items: [{ status: 'saved', label: 'build.gradle' }] });
    expect(config.save).toHaveBeenCalledOnce();
    expect(notes.save).not.toHaveBeenCalled();
    expect(unrelated.save).not.toHaveBeenCalled();
    expect(output.choose).not.toHaveBeenCalled();
    expect(initiator.choose).toHaveBeenCalledWith(
      expect.objectContaining({ title: '保存构建配置后同步？', choices: [expect.objectContaining({ label: '保存并同步' })] }),
    );
  });
  it.each(['save', 'cancel', 'released'])(
    'confirms a view change in the originating editor and isolates the affected paths on %s',
    async (choice) => {
      const main = feedback(),
        caller = feedback();
      const other = editor('other.txt');
      coordinatorFixture(main, () => false);
      setActivePinia(createPinia());
      wire.label = 'code';
      const config = editor('example.wpn');
      coordinatorFixture(caller, () => false);
      wire.owners = ['main', 'code'];
      if (choice === 'released') vi.mocked(caller.choose).mockRejectedValueOnce(new Error('window released'));
      else vi.mocked(caller.choose).mockResolvedValue(choice === 'save' ? 'save' : null);
      const result = await requestWindowSave('main', {
        target: { sessionId: 'a', modRoot: 'M:/a' },
        action: { kind: 'prepare', preparation: { purpose: 'navigate', paths: ['M:/a/example.wpn'] } },
      });
      expect(main.choose).not.toHaveBeenCalled();
      expect(caller.choose).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '保存修改并打开编辑器？',
          waitForFocusReturn: true,
          content: 'M:/a/example.wpn',
          choices: [expect.objectContaining({ label: '保存并打开' })],
        }),
      );
      expect(result).toMatchObject({
        kind: 'results',
        items: [{ status: choice === 'released' ? 'failed' : choice === 'save' ? 'saved' : 'cancelled' }],
      });
      expect(config.save).toHaveBeenCalledTimes(choice === 'save' ? 1 : 0);
      expect(other.save).not.toHaveBeenCalled();
      expect(wire.replies.size).toBe(0);
      expect(vi.mocked(requestWindowSave).mock.calls.filter(([, request]) => request.action.kind === 'finish')).toHaveLength(1);
    },
  );
  it.each(['save', 'cancel', 'changed', 'mutated', 'new-input', 'failed'])(
    'build confirmation handles %s without losing drafts',
    async (outcome) => {
      const own = editor('Sample.java'),
        output = feedback();
      coordinatorFixture(output, () => false);
      vi.mocked(output.choose).mockImplementation(async () => {
        if (outcome === 'changed') own.participant.editing.draftSession.draftValue.value = { value: 'new input' };
        if (outcome === 'mutated') Reflect.set(own.participant.editing.draftSession.draftValue.value, 'field', 'new input');
        if (outcome === 'new-input') editor('New.java');
        return outcome === 'cancel' ? null : 'save';
      });
      if (outcome === 'failed') own.save.mockRejectedValueOnce(new Error('fixture disk failure'));
      const result = await requestWindowSave('main', {
        target: { sessionId: 'a', modRoot: 'M:/a' },
        action: { kind: 'prepare', preparation: { purpose: 'build', paths: null } },
      });
      expect(output.choose).toHaveBeenCalledWith(expect.objectContaining({ title: '保存并构建？', cancelText: '继续编辑' }));
      expect(dialogText(vi.mocked(output.choose).mock.calls[0]![0])).toContain('Sample.java');
      expect(result.kind).toBe('results');
      if (result.kind !== 'results') throw Error('expected build save results');
      if (outcome === 'save') expect(result.items.map((item) => item.status)).toEqual(['saved']);
      else expect(result.items.some((item) => item.status === (outcome === 'cancel' ? 'cancelled' : 'failed'))).toBe(true);
      expect(own.save).toHaveBeenCalledTimes(outcome === 'cancel' || outcome === 'changed' || outcome === 'mutated' ? 0 : 1);
      expect(wire.replies.size).toBe(0);
    },
  );
  it('refuses a build when input submission is cancelled', async () => {
    const own = editor('Sample.java');
    own.inputs.registerFinalizer(() => false);
    const output = feedback();
    coordinatorFixture(output, () => false);
    const reply = await requestWindowSave('main', {
      target: { sessionId: 'a', modRoot: 'M:/a' },
      action: { kind: 'prepare', preparation: { purpose: 'build', paths: null } },
    });
    expect(reply).toMatchObject({ kind: 'results', items: [{ status: 'failed' }] });
    expect(own.save).not.toHaveBeenCalled();
    expect(output.choose).not.toHaveBeenCalled();
  });
  it('accepts one grouped save and rejects new input in an already saved member', async () => {
    const first = editor('A.java'),
      second = editor('B.java'),
      output = feedback();
    vi.mocked(output.choose).mockResolvedValue('save');
    coordinatorFixture(output, () => false);
    first.save.mockImplementationOnce(async () => {
      first.dirty.value = false;
      second.dirty.value = false;
      return { status: 'saved', receipt: savedWriteFixture() };
    });
    const request = {
      target: { sessionId: 'a', modRoot: 'M:/a' },
      action: { kind: 'prepare' as const, preparation: { purpose: 'build' as const, paths: null } },
    };
    expect(await requestWindowSave('main', request)).toMatchObject({ kind: 'results', items: [{ status: 'saved' }, { status: 'noop' }] });
    expect(second.save).not.toHaveBeenCalled();
    first.dirty.value = true;
    second.dirty.value = true;
    second.save.mockImplementationOnce(async () => {
      first.dirty.value = true;
      first.participant.editing.draftSession.draftValue.value = { value: 'input during saving' };
      second.dirty.value = false;
      return { status: 'saved', receipt: savedWriteFixture() };
    });
    const reply = await requestWindowSave('main', request);
    expect(reply.kind === 'results' && reply.items.some((item) => item.status === 'failed')).toBe(true);
    expect(first.dirty.value).toBe(true);
  });
  it('commits pending input and saves only the captured Mod editors', async () => {
    const own = editor('csv'),
      other = editor('json', 'b'),
      pending = ref(true);
    own.dirty.value = false;
    own.inputs.register({
      key: 'field',
      label: 'Field',
      dirty: pending,
      focus: vi.fn(),
      cancel: vi.fn(),
      commit: () => {
        pending.value = false;
        own.dirty.value = true;
        return null;
      },
    });
    const output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    await coordinator.saveCurrentMod();
    expect(own.save).toHaveBeenCalledOnce();
    expect(other.save).not.toHaveBeenCalled();
    expect(output.success).toHaveBeenCalledWith('已保存 1 项。', { paths: ['M:/a', 'M:/a/csv'] });
  });
  it('continues after cancellation and failure and reports concrete outcomes', async () => {
    const cancelled = editor('a'),
      failed = editor('b'),
      saved = editor('c');
    cancelled.participant.editing.save = vi.fn(async () => ({ status: 'cancelled' as const }));
    failed.save.mockRejectedValueOnce(new Error('fixture failure'));
    const output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    await coordinator.saveCurrentMod();
    expect(saved.save).toHaveBeenCalledOnce();
    expect(dialogText(vi.mocked(output.choose).mock.lastCall![0])).toContain('已保存 1 项，取消 1 项，失败 1 项');
    expect(output.choose).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        cancelText: '关闭',
        choices: [{ label: '打开文件', value: 'open' }, expect.objectContaining({ value: 'retry', label: '重试失败项 (1)' })],
      }),
    );
    expect(dialogText(vi.mocked(output.choose).mock.calls[0]![0])).toContain('M:/a/b');
  });
  it('distinguishes an unfinished history update from a failed write in the same batch', async () => {
    const written = editor('a.ship'),
      failed = editor('b.ship');
    written.save.mockRejectedValueOnce({ code: 'write.history', message: 'busy', committedStage: 'history', location: null });
    failed.save.mockRejectedValueOnce(new Error('fixture failure'));
    const output = feedback();
    await coordinatorFixture(output, () => false).saveCurrentMod();
    const prompt = vi.mocked(output.choose).mock.lastCall![0];
    const text = dialogText(prompt);
    expect(text).toContain('失败 1 项');
    expect(text).toContain('后续处理未完成 1 项');
    expect(text).not.toContain('失败：a.ship');
    expect(text).toContain('撤销记录');
    expect(text).toContain('失败：b.ship');
    expect(prompt.choices.find((choice) => choice.value === 'retry')?.label).toContain('重新保存');
    expect(written.save).toHaveBeenCalledOnce();
    expect(failed.save).toHaveBeenCalledOnce();
  });
  it('opens the chosen diagnostic in the captured session with its source position', async () => {
    const output = feedback(),
      open = vi.fn(),
      coordinator = coordinatorFixture(output, () => false);
    editor('a').save.mockRejectedValueOnce(new Error('locked'));
    editor('b').save.mockRejectedValueOnce(new AppError('invalid value', { location: { path: 'M:/a/data.csv', line: 21, column: 4 } }));
    vi.mocked(output.fileActions).mockReturnValue([{ label: '打开文件', type: 'error', run: open }]);
    let content = '';
    vi.mocked(output.choose).mockImplementationOnce(async (options) => {
      wire.active = 'b';
      content = await selectDialogOption(options, '定位文件', 'M:/a/data.csv (第 21 行，第 4 列)');
      return 'open';
    });
    await coordinator.saveCurrentMod();
    expect(content).toContain('第 21 行，第 4 列');
    expect(content).toContain('M:/a/data.csv');
    expect(output.fileActions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ target: { sessionId: 'a', modRoot: 'M:/a', mode: 'session', path: 'M:/a/data.csv' }, line: 21, column: 4 }),
      'error',
      '',
    );
    expect(open).toHaveBeenCalledOnce();
    expect(output.error).not.toHaveBeenCalled();
    expect(requestWindowSave).toHaveBeenCalledOnce();
  });
  it.each(['M:/a', 'M:/a/nested', 'M:/'])(
    'opens a blocked root %s after the result dialog releases focus without retrying the save',
    async (root) => {
      const output = feedback(),
        review = vi.fn(),
        coordinator = coordinatorFixture(output, () => false);
      const own = editor('data.csv');
      own.save.mockRejectedValueOnce(
        new AppError('blocked', { code: 'recovery.pending', location: { path: root, line: null, column: null } }),
      );
      vi.mocked(output.fileActions).mockReturnValue([{ label: '检查文件', type: 'warning', run: review }]);
      vi.mocked(output.choose).mockImplementationOnce(async () => {
        wire.active = 'b';
        return 'review';
      });
      await coordinator.saveCurrentMod();
      const result = vi.mocked(output.choose).mock.calls[0]![0];
      expect(result.waitForFocusReturn).toBe(true);
      expect(result.choices.map((choice) => choice.label)).toEqual(['检查文件']);
      expect(dialogText(result)).toContain(root);
      expect(output.fileActions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: root }), 'error', 'recovery.pending');
      expect(review).toHaveBeenCalledOnce();
      expect(own.save).toHaveBeenCalledOnce();
      expect(own.dirty.value).toBe(true);
      expect(output.error).not.toHaveBeenCalled();
    },
  );

  it('separates interrupted roots from ordinary file errors and retries in a mixed batch', async () => {
    const output = feedback(),
      review = vi.fn(),
      coordinator = coordinatorFixture(output, () => false);
    for (const [name, path] of [
      ['a.txt', 'M:/a'],
      ['b.txt', 'M:/a/nested'],
      ['c.txt', 'M:/a'],
    ] as const)
      editor(name).save.mockRejectedValueOnce(
        new AppError('blocked', { code: 'recovery.pending', location: { path, line: null, column: null } }),
      );
    editor('other.txt').save.mockRejectedValueOnce(new Error('write failed'));
    vi.mocked(output.fileActions).mockReturnValue([{ label: '检查文件', type: 'warning', run: review }]);
    vi.mocked(output.choose).mockImplementationOnce(async (options) => {
      await selectDialogOption(options, '要检查的 Mod', 'M:/a/nested');
      return 'review';
    });
    await coordinator.saveCurrentMod();
    const result = vi.mocked(output.choose).mock.calls[0]![0];
    expect(result.choices.map((choice) => choice.label)).toEqual(['检查文件', '打开文件', '重试失败项 (1)']);
    expect(output.fileActions).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: 'M:/a/nested' }),
      'error',
      'recovery.pending',
    );
    expect(review).toHaveBeenCalledOnce();
    expect(output.error).not.toHaveBeenCalled();
    expect(requestWindowSave).toHaveBeenCalledOnce();
  });

  it('offers only the captured retry for a diagnostic outside the project', async () => {
    const output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    editor('a').save.mockRejectedValueOnce(new AppError('invalid', { location: { path: 'M:/b/file', line: 4, column: null } }));
    await coordinator.saveCurrentMod();
    expect(vi.mocked(output.choose).mock.lastCall![0].choices.map((choice) => choice.value)).toEqual(['retry']);
  });
  it('retries only failed entries, retains cancellations and merges repeated outcomes by their original positions', async () => {
    const saved = editor('a'),
      failed = editor('b'),
      cancelled = editor('c'),
      another = editor('d'),
      later = editor('z');
    later.dirty.value = false;
    cancelled.save.mockResolvedValue({ status: 'cancelled' });
    failed.save.mockRejectedValueOnce(new Error('disk')).mockRejectedValueOnce(new Error('disk again'));
    another.save.mockRejectedValueOnce(new Error('locked'));
    const output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    const summaries: string[] = [];
    vi.mocked(output.choose).mockImplementation(async (options) => {
      summaries.push(dialogText(options));
      later.dirty.value = true;
      wire.active = 'b';
      return summaries.length < 3 ? 'retry' : null;
    });
    await coordinator.saveCurrentMod();
    expect(summaries).toEqual([
      expect.stringContaining('已保存 1 项，取消 1 项，失败 2 项'),
      expect.stringContaining('已保存 2 项，取消 1 项，失败 1 项'),
      expect.stringContaining('已保存 3 项，取消 1 项，失败 0 项'),
    ]);
    expect(summaries[1]).toContain('disk again');
    expect(summaries[2]).toContain('M:/a/c');
    expect(vi.mocked(output.choose).mock.calls[2]![0].choices).toEqual([]);
    expect([saved, failed, cancelled, another, later].map((own) => own.save.mock.calls.length)).toEqual([1, 3, 1, 2, 0]);
    expect(queryEditTargetOwners).toHaveBeenCalledOnce();
    expect(wire.replies.size).toBe(0);
  });
  it.each(['registration', 'target', 'paths', 'closed'] as const)('retires a failed handle after a change of %s', async (change) => {
    const own = editor('a'),
      output = feedback();
    let closing = false;
    const coordinator = coordinatorFixture(output, () => closing);
    own.save.mockRejectedValueOnce(new Error('save'));
    vi.mocked(output.choose).mockImplementationOnce(async () => {
      if (change === 'registration') {
        own.release();
        editor('a');
      }
      if (change === 'target') own.targetKey.value = 'new target';
      if (change === 'paths') own.participant.editing.targets.value[0]!.path = 'M:/a/other';
      if (change === 'closed') closing = true;
      return 'retry';
    });
    await coordinator.saveCurrentMod();
    expect(own.save).toHaveBeenCalledOnce();
    expect(wire.order).toEqual([]);
    expect(wire.replies.size).toBe(0);
    expect(output.choose).toHaveBeenCalledTimes(change === 'closed' ? 1 : 2);
    if (change !== 'closed') expect(vi.mocked(output.choose).mock.lastCall![0].choices).toEqual([]);
  });
  it.each([false, true])('uses the captured receiver across a child initiated retry with replacement=%s', async (replace) => {
    const main = editor('main');
    coordinatorFixture(feedback(), () => false);
    setActivePinia(createPinia());
    wire.label = 'child';
    wire.context.value = { identity: { type: 'text-editor', sessionId: 'a', modRoot: 'M:/a', path: 'M:/a/child' } } as ManagedWindowContext;
    wire.owners = ['child', 'main'];
    const original = editor('child'),
      output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    original.save.mockRejectedValueOnce(new Error('locked'));
    vi.mocked(output.choose).mockImplementationOnce(async () => {
      if (replace) {
        setActivePinia(createPinia());
        editor('child');
        coordinatorFixture(feedback(), () => false);
      }
      return 'retry';
    });
    await coordinator.saveCurrentMod();
    expect(main.save).toHaveBeenCalledOnce();
    expect(original.save).toHaveBeenCalledTimes(replace ? 1 : 2);
    expect(wire.order).toEqual(replace ? ['main'] : ['main', 'child']);
    if (replace) expect(vi.mocked(output.choose).mock.lastCall![0].choices).toEqual([]);
    else expect(output.success).toHaveBeenCalledWith('已保存 2 项。', expect.anything());
    expect(wire.replies.size).toBe(0);
  });
  it('saves the triggering child Mod before its main-window documents', async () => {
    const a = editor('a', 'a'),
      b = editor('main-b', 'b');
    coordinatorFixture(feedback(), () => false);
    setActivePinia(createPinia());
    wire.label = 'child';
    wire.context.value = { identity: { type: 'text-editor', sessionId: 'b', modRoot: 'M:/b', path: 'M:/b/file' } } as ManagedWindowContext;
    const child = editor('child-b', 'b'),
      coordinator = coordinatorFixture(feedback(), () => false);
    wire.owners = ['main', 'child'];
    await coordinator.saveCurrentMod();
    expect(wire.order).toEqual(['child-b', 'main-b']);
    expect(a.save).not.toHaveBeenCalled();
    expect(b.save).toHaveBeenCalledOnce();
    expect(child.save).toHaveBeenCalledOnce();
  });
  it('coalesces repeated triggers and queues different Mods with captured targets', async () => {
    const a = editor('a'),
      b = editor('b', 'b');
    let finish!: () => void;
    a.save.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: 'saved', receipt: savedWriteFixture() });
        }),
    );
    const coordinator = coordinatorFixture(feedback(), () => false);
    const first = coordinator.saveCurrentMod();
    expect(coordinator.saveCurrentMod()).toBe(first);
    await flushPromises();
    wire.active = 'b';
    const second = coordinator.saveCurrentMod();
    onTestFinished(async () => {
      finish();
      await Promise.all([first, second]);
    });
    await flushPromises();
    expect(b.save).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, second]);
    expect(a.save).toHaveBeenCalledOnce();
    expect(b.save).toHaveBeenCalledOnce();
  });
  it.each(['release', 'retarget', 'closing'])('preserves drafts when a captured editor is %s', async (change) => {
    const first = editor('a'),
      next = editor('b');
    let closing = false;
    first.save.mockImplementationOnce(async () => {
      if (change === 'release') next.release();
      else if (change === 'retarget') next.targetKey.value = 'new';
      else closing = true;
      return { status: 'saved', receipt: savedWriteFixture() };
    });
    const coordinator = coordinatorFixture(feedback(), () => closing);
    await coordinator.saveCurrentMod();
    expect(next.save).not.toHaveBeenCalled();
    expect(next.dirty.value).toBe(true);
  });
  it('releases the registered generation when registration finishes after disposal', async () => {
    let complete!: (generation: number) => void;
    vi.mocked(registerWindowSaveReceiver).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const coordinator = createModSaveCoordinator(feedback(), () => false);
    onTestFinished(async () => {
      complete(31);
      await flushPromises();
    });
    coordinator.dispose();
    complete(31);
    await coordinator.ready;
    await flushPromises();
    expect(unregisterWindowSaveReceiver).toHaveBeenCalledExactlyOnceWith(31);
  });
  it('releases a failed batch before accepting another request for the same Mod', async () => {
    const own = editor('csv'),
      output = feedback(),
      coordinator = coordinatorFixture(output, () => false);
    vi.mocked(queryEditTargetOwners).mockRejectedValueOnce(new Error('fixture owner query failure'));
    await coordinator.saveCurrentMod();
    expect(output.error).toHaveBeenCalledOnce();
    expect(wire.replies.size).toBe(0);
    await coordinator.saveCurrentMod();
    expect(own.save).toHaveBeenCalledOnce();
    expect(output.success).toHaveBeenCalledWith('已保存 1 项。', { paths: ['M:/a', 'M:/a/csv'] });
    expect(wire.replies.size).toBe(0);
  });
});
