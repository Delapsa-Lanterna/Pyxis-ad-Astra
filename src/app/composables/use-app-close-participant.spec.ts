import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createFieldInputs } from '@/shared/runtime/field-inputs';
import { savedWriteFixture } from '@/test/fixtures/write-result';
import { computed, h, ref } from 'vue';
import type { WindowCloseIntent, CloseResult } from '@/shared/types';
import { useSaveCommandStore } from '@/stores/save-command.store';
import { useProjectSyncStore } from '@/stores/project-sync.store';
const api = vi.hoisted(() => ({
  listener: vi.fn(),
  native: vi.fn(),
  reply: vi.fn(),
  ready: vi.fn(),
  choose: vi.fn(),
  error: vi.fn(),
  prepare: vi.fn(),
  resume: vi.fn(),
  close: vi.fn(),
  flush: vi.fn(),
  flushPerformance: vi.fn(),
  label: 'close-fixture',
  readResume: vi.fn(),
  acceptReleased: vi.fn(),
}));
vi.mock('@/app/composables/use-query-read-owner', async (original) => {
  const actual = await original<typeof UseQueryReadOwnerModule>();
  return {
    ...actual,
    pauseQueryReads: () => {
      const resume = actual.pauseQueryReads();
      api.readResume.mockImplementation(resume);
      return api.readResume;
    },
  };
});
vi.mock('@/windows/current.window', () => ({
  currentWindowLabel: () => api.label,
  listenCurrentWindowCloseRequest: async (handler: (...args: unknown[]) => unknown) => {
    api.close.mockImplementation(handler);
    return vi.fn();
  },
}));
vi.mock('@/shared/runtime/event.runtime', () => ({
  listenAppEvent: async (_event: string, handler: (intent: WindowCloseIntent) => unknown) => {
    api.listener.mockImplementation(handler);
    return vi.fn();
  },
}));
vi.mock('@/services/project-sync.service', () => ({ registerSaveWindow: vi.fn(async () => {}), waitProjectSaves: vi.fn(async () => {}) }));
vi.mock('@/services/window.service', () => ({
  updateNativeWindowStatus: vi.fn(async () => {}),
}));
vi.mock('@/windows/window-context.window', () => ({ settleWindowRequests: async () => {}, managedWindowContext: { value: null } }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ choose: api.choose, error: api.error }) }));
vi.mock('./use-window-close-state', () => ({ useWindowCloseState: () => ref(false), useWindowCloseRequest: () => api.native }));
import { useAppCloseParticipant, provideAppCloseActions } from './use-app-close-participant';
import { useQueryReadOwner } from './use-query-read-owner';
import type * as UseQueryReadOwnerModule from '@/app/composables/use-query-read-owner';

const intent = (phase: WindowCloseIntent['phase']): WindowCloseIntent => ({
  operationId: 7,
  phase,
  scope: { kind: 'window' },
  onlyIfClean: false,
  releasedSessions: [],
});
async function setup(
  dirty = ref(false),
  flushSettings = async () => {},
  dirtyForScope?: () => boolean,
  activeSessionId?: () => string | null,
  activePath?: () => string,
) {
  let guard!: ReturnType<typeof useAppCloseParticipant>;
  const Content = {
    setup() {
      guard = useAppCloseParticipant({
        dirty,
        dirtyForScope,
        activeSessionId,
        activePath,
        title: 'fixture',
        content: 'fixture',
        acceptReleasedSessions: api.acceptReleased,
      });
      return () => null;
    },
  };
  const wrapper = mount({
    setup() {
      api.flush.mockImplementation(flushSettings);
      provideAppCloseActions({
        replyClose: api.reply,
        readyClose: api.ready,
        flushPerformance: api.flushPerformance,
        flushSettings: api.flush,
        prepareDisplay: () => {
          api.prepare();
          return api.resume;
        },
      });
      return () => h(Content);
    },
  });
  await guard.install();
  return { guard, wrapper };
}
beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  api.label = 'close-fixture';
  api.flushPerformance.mockResolvedValue(undefined);
  api.choose.mockResolvedValue('discard');
  api.reply.mockResolvedValue(undefined);
  api.resume.mockResolvedValue(undefined);
});
describe('window close preparation', () => {
  it('resumes on the failed document and excludes the successful write from the next confirmation', async () => {
    api.label = 'main';
    const a = ref(true),
      b = ref(true);
    const commands = useSaveCommandStore();
    const { guard, wrapper } = await setup(computed(() => a.value || b.value));
    const reveal = vi.fn(),
      writes: string[] = [];
    let invalid = true;
    for (const [name, dirty] of [
      ['first', a],
      ['second', b],
    ] as const) {
      commands.registerSaveParticipant({
        targetKey: ref(name),
        modRoot: ref('M:/sample'),
        saving: ref(false),
        waitForSave: async () => true,
        editing: {
          label: name,
          dirty,
          targets: ref([{ sessionId: 'sample', modRoot: 'M:/sample', path: 'M:/sample/' + name }]),
          draftSession: { inputs: createFieldInputs(), draftValue: ref(name) },
          reveal: () => {
            reveal(name, commands.closePrepared);
          },
          save: async () => {
            if (name === 'second' && invalid) throw new Error('invalid second');
            writes.push(name);
            dirty.value = false;
            return { status: 'saved', receipt: savedWriteFixture() };
          },
        },
      });
    }
    const step = (operationId: number, phase: WindowCloseIntent['phase']) =>
      api.listener({ ...intent(phase), scope: { kind: 'application' }, operationId });
    api.choose.mockResolvedValue('save');
    for (const phase of ['hold', 'settle', 'prepare', 'confirm', 'beginSave', 'save'] as const) await step(1, phase);
    expect(api.reply).toHaveBeenCalledWith(1, 'confirm', true, null, { kind: 'save' });
    expect(api.reply).toHaveBeenLastCalledWith(1, 'save', false, expect.objectContaining({ message: 'invalid second' }));
    expect(writes).toEqual(['first']);
    await step(1, 'resume');
    expect(reveal).toHaveBeenCalledExactlyOnceWith('second', false);
    expect(api.resume).toHaveBeenCalledOnce();
    expect(b.value).toBe(true);
    invalid = false;
    for (const phase of ['hold', 'settle', 'prepare'] as const) await step(2, phase);
    expect(api.reply).toHaveBeenLastCalledWith(2, 'prepare', true, null, {
      kind: 'changes',
      documents: [{ label: 'second', paths: ['M:/sample/second'] }],
    });
    for (const phase of ['confirm', 'beginSave', 'save', 'verify'] as const) await step(2, phase);
    expect(api.reply).toHaveBeenLastCalledWith(2, 'verify', true, null);
    expect(writes).toEqual(['first', 'second']);
    expect(api.choose).toHaveBeenCalledTimes(2);
    guard.dispose();
    wrapper.unmount();
  });
  it.each([true, false])('offers saving only for a group with known paths (can save = %s)', async (canSave) => {
    const { guard, wrapper } = await setup();
    const paths = canSave ? ['M:/second/table.csv'] : [];
    for (const phase of ['hold', 'prepare', 'confirm'] as const)
      await api.listener({
        ...intent(phase),
        scope: { kind: 'sessions', sessionIds: ['first', 'second'] },
        documents: [
          { label: 'first', paths: ['M:/first/data.json'] },
          { label: 'second', paths },
        ],
      });
    const prompt = api.choose.mock.calls[0]![0];
    expect(prompt.choices.map((choice: { value: string }) => choice.value)).toEqual(canSave ? ['save', 'discard'] : ['discard']);
    expect(prompt.title).toContain(canSave ? '保存修改' : '放弃');
    const dialog = mount({ render: prompt.content });
    expect(dialog.text()).toContain('M:/first/data.json');
    expect(dialog.text()).toContain('second');
    expect(dialog.text()).toContain(canSave ? '已经保存' : '继续编辑');
    dialog.unmount();
    await api.listener(intent('resume'));
    guard.dispose();
    wrapper.unmount();
  });
  it('refuses a clean handoff of dirty content and a stale discard confirmation', async () => {
    const dirty = ref(true);
    const { guard, wrapper } = await setup(dirty);
    for (const phase of ['hold', 'prepare', 'confirm'] as const) await api.listener({ ...intent(phase), onlyIfClean: true });
    expect(api.reply).toHaveBeenLastCalledWith(7, 'confirm', false, null);
    expect(api.choose).not.toHaveBeenCalled();
    await api.listener(intent('resume'));
    for (const phase of ['hold', 'prepare', 'confirm'] as const) await api.listener({ ...intent(phase), operationId: 8 });
    dirty.value = false;
    await api.listener({ ...intent('verify'), operationId: 8 });
    expect(api.reply).toHaveBeenLastCalledWith(
      8,
      'verify',
      false,
      expect.objectContaining({ message: expect.stringContaining('内容已变化') }),
    );
    await api.listener({ ...intent('resume'), operationId: 8 });
    guard.dispose();
    wrapper.unmount();
  });
  it('delivers queued identity reads after a cancelled close resumes queries', async () => {
    const { guard, wrapper } = await setup();
    const ready = vi.fn();
    const consumer = mount({
      setup() {
        const owner = useQueryReadOwner();
        api.resume.mockImplementation(async () => {
          await owner.consume('identity', { id: 'renamed' }, () => 'renamed', { ready });
        });
        return () => null;
      },
    });
    for (const phase of ['hold', 'prepare', 'confirm', 'resume'] as const) await api.listener(intent(phase));
    expect(ready).toHaveBeenCalledExactlyOnceWith('renamed');
    consumer.unmount();
    guard.dispose();
    wrapper.unmount();
  });
  it('hands released sessions to display cleanup before resuming reads', async () => {
    const { guard, wrapper } = await setup();
    for (const phase of ['hold', 'prepare'] as const) await api.listener(intent(phase));
    await api.listener({ ...intent('resume'), releasedSessions: ['released-fixture'] });
    expect(api.acceptReleased).toHaveBeenCalledExactlyOnceWith(['released-fixture']);
    expect(api.acceptReleased.mock.invocationCallOrder[0]).toBeLessThan(api.readResume.mock.invocationCallOrder[0]!);
    expect(api.readResume.mock.invocationCallOrder[0]).toBeLessThan(api.resume.mock.invocationCallOrder[0]!);
    guard.dispose();
    wrapper.unmount();
  });
  it('resumes reads when display preparation fails before content is captured', async () => {
    const { guard, wrapper } = await setup();
    api.prepare.mockImplementationOnce(() => {
      throw new Error('display failed');
    });
    await api.listener(intent('hold'));
    await api.listener(intent('prepare'));
    expect(api.reply).toHaveBeenLastCalledWith(7, 'prepare', false, expect.objectContaining({ message: 'display failed' }));
    await api.listener(intent('resume'));
    expect(api.readResume).toHaveBeenCalledOnce();
    expect(api.resume).not.toHaveBeenCalled();
    expect(api.reply).toHaveBeenLastCalledWith(7, 'resume', true, null);
    guard.dispose();
    wrapper.unmount();
  });
  it('resumes all prepared owners and reports the first release failure', async () => {
    const { guard, wrapper } = await setup();
    const commands = useSaveCommandStore();
    api.acceptReleased.mockImplementationOnce(() => {
      throw new Error('session cleanup failed');
    });
    api.resume.mockRejectedValueOnce(new Error('display failed'));
    for (const phase of ['hold', 'prepare'] as const) await api.listener(intent(phase));
    await api.listener({ ...intent('resume'), releasedSessions: ['released-fixture'] });
    expect(commands.closePrepared).toBe(false);
    expect(api.readResume).toHaveBeenCalledOnce();
    expect(api.resume).toHaveBeenCalledOnce();
    expect(api.reply).toHaveBeenLastCalledWith(7, 'resume', false, expect.objectContaining({ message: 'session cleanup failed' }));
    for (const phase of ['hold', 'prepare', 'confirm', 'resume'] as const) await api.listener({ ...intent(phase), operationId: 8 });
    expect(api.reply).toHaveBeenLastCalledWith(8, 'resume', true, null);
    expect(api.resume).toHaveBeenCalledTimes(2);
    guard.dispose();
    wrapper.unmount();
  });
  it('keeps the original focus when a clean child close occurs before preparation', async () => {
    const { guard, wrapper } = await setup();
    const outer = document.createElement('input'),
      inner = document.createElement('button');
    document.body.append(outer, inner);
    try {
      outer.focus();
      await api.listener(intent('hold'));
      inner.focus();
      for (const phase of ['hold', 'prepare', 'confirm', 'resume'] as const)
        await api.listener({ ...intent(phase), operationId: 8, onlyIfClean: true });
      expect(document.activeElement).toBe(inner);
      for (const phase of ['prepare', 'confirm', 'resume'] as const) await api.listener(intent(phase));
      expect(api.reply).toHaveBeenLastCalledWith(7, 'resume', true, null);
      expect(document.activeElement).toBe(outer);
      expect(api.resume).toHaveBeenCalledTimes(2);
    } finally {
      outer.remove();
      inner.remove();
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('waits for executing actions and saves before capturing the latest dirty content', async () => {
    const dirty = ref(false),
      saving = ref(true);
    let finish!: () => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = () => {
        saving.value = false;
        dirty.value = true;
        resolve(true);
      };
    });
    useSaveCommandStore().registerSaveParticipant({ targetKey: ref('a'), modRoot: ref('M:/fixture'), saving, waitForSave: () => pending });
    const { guard, wrapper } = await setup(dirty);
    await api.listener(intent('hold'));
    const settling = api.listener(intent('settle'));
    await flushPromises();
    expect(api.choose).toHaveBeenCalledTimes(0);
    finish();
    await settling;
    await api.listener(intent('prepare'));
    await api.listener(intent('confirm'));
    expect(api.choose).toHaveBeenCalledOnce();
    expect(api.reply).toHaveBeenLastCalledWith(7, 'confirm', true, null, { kind: 'discard' });
    await api.listener(intent('resume'));
    expect(api.resume).toHaveBeenCalledOnce();
    guard.dispose();
    wrapper.unmount();
  });
  it.each(['cancel', 'failure'])('delivers %s to the native operation and resumes surviving owners', async (outcome) => {
    const { guard, wrapper } = await setup(ref(true));
    if (outcome === 'cancel') api.choose.mockResolvedValue(null);
    else api.choose.mockRejectedValue(new Error('fixture failure'));
    for (const phase of ['hold', 'settle', 'prepare', 'confirm'] as const) await api.listener(intent(phase));
    expect(api.reply).toHaveBeenLastCalledWith(
      7,
      'confirm',
      false,
      outcome === 'cancel' ? null : expect.objectContaining({ message: 'fixture failure' }),
    );
    await api.listener(intent('resume'));
    expect(useSaveCommandStore().closePrepared).toBe(false);
    expect(api.resume).toHaveBeenCalledOnce();
    guard.dispose();
    wrapper.unmount();
  });
  it('holds a close request until the native result and coalesces repeated requests', async () => {
    let finish!: (result: CloseResult) => void;
    api.native.mockImplementation(
      () =>
        new Promise<CloseResult>((resolve) => {
          finish = resolve;
        }),
    );
    const { guard, wrapper } = await setup();
    const pending = guard.requestClose();
    expect(guard.requestClose()).toBe(pending);
    expect(api.native).toHaveBeenCalledExactlyOnceWith({ kind: 'window' });
    finish({ status: 'closed', destroyedWindows: ['managed-1'], releasedSessions: [], diagnostic: null });
    expect(await pending).toBe(true);
    guard.dispose();
    wrapper.unmount();
  });
  it('reports a settings failure as a structured flush result', async () => {
    api.label = 'main';
    const { guard, wrapper } = await setup(ref(false), async () => {
      throw new Error('disk failure');
    });
    await api.listener(intent('hold'));
    await api.listener({ ...intent('flush'), scope: { kind: 'application' } });
    expect(api.reply).toHaveBeenLastCalledWith(7, 'flush', false, expect.objectContaining({ message: 'disk failure' }));
    guard.dispose();
    wrapper.unmount();
  });
  it('delivers a child window performance tail before acknowledging flush', async () => {
    const { guard, wrapper } = await setup();
    await api.listener(intent('hold'));
    await api.listener(intent('flush'));
    expect(api.flushPerformance).toHaveBeenCalledOnce();
    expect(api.flush).not.toHaveBeenCalled();
    expect(api.flushPerformance.mock.invocationCallOrder[0]!).toBeLessThan(api.reply.mock.invocationCallOrder.at(-1)!);
    expect(api.reply).toHaveBeenLastCalledWith(7, 'flush', true, null);
    guard.dispose();
    wrapper.unmount();
  });
});

const bridge = (phase: 'guardWrite' | 'releaseWrite', operationId = 41) =>
  api.listener({ ...intent(phase), onlyIfClean: true, operationId, scope: { kind: 'sessions', sessionIds: ['mine'] } });
function editable(sessionId: string) {
  const inputs = createFieldInputs(),
    dirty = ref(false),
    saving = ref(false),
    modRoot = 'M:/' + sessionId;
  const participant = {
    targetKey: ref(sessionId),
    modRoot: ref(modRoot),
    saving,
    waitForSave: vi.fn(async () => true),
    editing: {
      label: 'Document',
      dirty,
      targets: ref([{ sessionId, modRoot, path: modRoot + '/data.json' }]),
      draftSession: { inputs, draftValue: ref('unchanged') },
      save: vi.fn(async () => ({ status: 'saved' as const, receipt: savedWriteFixture() })),
    },
  };
  useSaveCommandStore().registerSaveParticipant(participant);
  return { participant, inputs, dirty, saving, modRoot };
}
describe('desktop external writes', () => {
  it('protects a nested path in its parent editor while leaving unrelated drafts in place', async () => {
    const outer = editable('parent'),
      other = editable('parent'),
      unrelated = editable('sibling');
    outer.participant.editing.targets.value[0]!.path = 'M:/parent/Nested/notes.txt';
    outer.dirty.value = other.dirty.value = unrelated.dirty.value = true;
    const active = ref('M:/parent/data.json');
    const { guard, wrapper } = await setup(ref(true), undefined, undefined, undefined, () => active.value);
    const step = (operationId: number, phase: 'guardWrite' | 'releaseWrite') =>
      api.listener({
        ...intent(phase),
        operationId,
        scope: { kind: 'sessions', sessionIds: ['child', 'parent'] },
        writePaths: ['m:\\parent\\nested\\NOTES.txt'],
      });
    const edit = () => document.body.dispatchEvent(new InputEvent('beforeinput', { data: 'x', bubbles: true, cancelable: true }));
    try {
      await step(61, 'guardWrite');
      expect(api.reply).toHaveBeenLastCalledWith(61, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      await step(61, 'releaseWrite');
      outer.dirty.value = false;
      await step(62, 'guardWrite');
      expect(api.reply).toHaveBeenLastCalledWith(62, 'guardWrite', true, null, { kind: 'guarded' });
      expect(edit()).toBe(true);
      active.value = 'M:/parent/nested/notes.txt';
      expect(edit()).toBe(false);
      await step(62, 'releaseWrite');
      expect(edit()).toBe(true);
      expect(other.dirty.value).toBe(true);
      expect(unrelated.dirty.value).toBe(true);
    } finally {
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('keeps unrelated projects editable and checks all group members even with its own queue notice', async () => {
    const current = ref('other');
    const { participant, modRoot } = editable('mine');
    const linked = editable('mine');
    linked.participant.editing.targets.value[0]!.path = modRoot + '/linked.txt';
    Object.assign(participant.editing, { saveGroup: () => ({ revision: 1, members: [participant, linked.participant] }) });
    linked.dirty.value = true;
    const { guard, wrapper } = await setup(
      ref(false),
      undefined,
      () => false,
      () => current.value,
    );
    const request = (id: number) =>
      api.listener({
        ...intent('guardWrite'),
        operationId: id,
        scope: { kind: 'sessions', sessionIds: ['mine'] },
        writePaths: [modRoot + '/data.json'],
      });
    const edit = () => document.body.dispatchEvent(new InputEvent('beforeinput', { data: 'x', bubbles: true, cancelable: true }));
    try {
      useProjectSyncStore().setWaiting(modRoot, true);
      await request(71);
      expect(api.reply).toHaveBeenLastCalledWith(71, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      linked.dirty.value = false;
      document.body.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      await request(72);
      expect(api.reply).toHaveBeenLastCalledWith(72, 'guardWrite', true, null, { kind: 'guarded' });
      expect(edit()).toBe(true);
      document.body.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      current.value = 'mine';
      expect(edit()).toBe(false);
      await bridge('releaseWrite', 72);
      expect(edit()).toBe(true);
    } finally {
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('isolates project guards and scopes drafts to every affected file or containing directory', async () => {
    api.label = 'main';
    const { participant, dirty, modRoot } = editable('mine');
    dirty.value = true;
    participant.editing.targets.value.push({ sessionId: 'mine', modRoot, path: modRoot + '/sub/linked.txt' });
    editable('other');
    const { guard, wrapper } = await setup(dirty, undefined, () => dirty.value);
    const request = (operationId: number, session: string, writePaths: string[], phase: 'guardWrite' | 'releaseWrite' = 'guardWrite') =>
      api.listener({ ...intent(phase), operationId, scope: { kind: 'sessions', sessionIds: [session] }, writePaths });
    const edit = () => document.body.dispatchEvent(new InputEvent('beforeinput', { data: 'x', bubbles: true, cancelable: true }));
    try {
      await request(51, 'mine', ['M:/mine/data.json.bak']);
      expect(api.reply).toHaveBeenLastCalledWith(51, 'guardWrite', true, null, { kind: 'guarded' });
      await request(51, 'mine', [], 'releaseWrite');
      for (const [id, path] of [
        [52, 'm:\\MINE\\sub'],
        [53, 'M:/mine/data.json'],
      ] as const) {
        await request(id, 'mine', [path]);
        expect(api.reply).toHaveBeenLastCalledWith(id, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
        await request(id, 'mine', [], 'releaseWrite');
      }
      expect(dirty.value).toBe(true);
      dirty.value = false;
      await request(55, 'other', ['M:/other/data.json']);
      await request(54, 'mine', ['M:/mine/data.json']);
      expect(api.reply).toHaveBeenLastCalledWith(54, 'guardWrite', true, null, { kind: 'guarded' });
      await request(55, 'other', [], 'releaseWrite');
      expect(edit()).toBe(false);
      await request(54, 'mine', [], 'releaseWrite');
      expect(edit()).toBe(true);
    } finally {
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('refuses raw text before blur or validation, preserving the caret, draft and focus', async () => {
    const { inputs, participant } = editable('mine');
    const { guard, wrapper } = await setup();
    const field = document.createElement('input');
    document.body.append(field);
    const commit = vi.fn(() => 'invalid'),
      cancel = vi.fn(),
      raw = ref('');
    field.addEventListener('input', () => {
      raw.value = field.value;
    });
    field.addEventListener('blur', commit);
    inputs.register({ key: 'mass', dirty: computed(() => raw.value !== ''), label: 'Mass', commit, cancel, focus: () => field.focus() });
    try {
      field.focus();
      field.value = '-1e';
      field.dispatchEvent(new Event('input'));
      field.setSelectionRange(1, 3, 'backward');
      await bridge('guardWrite');
      expect(api.reply).toHaveBeenCalledExactlyOnceWith(41, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      await bridge('releaseWrite');
      expect(document.activeElement).toBe(field);
      expect([field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual(['-1e', 1, 3, 'backward']);
      expect(inputs.dirty.value).toBe(true);
      expect(participant.editing.draftSession.draftValue.value).toBe('unchanged');
      for (const callback of [commit, cancel, participant.editing.save, api.choose, api.flush, api.prepare, api.acceptReleased])
        expect(callback).not.toHaveBeenCalled();
    } finally {
      guard.dispose();
      wrapper.unmount();
      field.remove();
    }
  });
  it('protects dirty editors and main-window drafts scoped to the requested project', async () => {
    api.label = 'main';
    const scoped = ref(true);
    const { dirty } = editable('mine');
    editable('other').dirty.value = true;
    const { guard, wrapper } = await setup(ref(true), undefined, () => scoped.value);
    try {
      await bridge('guardWrite');
      expect(api.reply).toHaveBeenLastCalledWith(41, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      await bridge('releaseWrite');
      scoped.value = false;
      dirty.value = true;
      await bridge('guardWrite', 42);
      expect(api.reply).toHaveBeenLastCalledWith(42, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      await bridge('releaseWrite', 42);
      dirty.value = false;
      await bridge('guardWrite', 43);
      expect(api.reply).toHaveBeenLastCalledWith(43, 'guardWrite', true, null, { kind: 'guarded' });
    } finally {
      await bridge('releaseWrite', 43);
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('refuses pending saves, source deliveries and IME composition without prompting or waiting for recovery', async () => {
    const { saving, modRoot, participant } = editable('mine');
    const { guard, wrapper } = await setup();
    const sync = useProjectSyncStore();
    let complete!: () => void;
    try {
      saving.value = true;
      await bridge('guardWrite');
      expect(api.reply).toHaveBeenLastCalledWith(41, 'guardWrite', false, expect.objectContaining({ code: 'bridge.busy' }));
      await bridge('releaseWrite');
      saving.value = false;
      const queued = useSaveCommandStore().requestSave(
        participant,
        () =>
          new Promise((resolve) => {
            complete = () => resolve({ status: 'cancelled' });
          }),
      );
      await bridge('guardWrite', 42);
      expect(api.reply).toHaveBeenLastCalledWith(42, 'guardWrite', false, expect.objectContaining({ code: 'bridge.busy' }));
      await bridge('releaseWrite', 42);
      complete();
      await queued;
      sync.setWaiting(modRoot, true);
      await bridge('guardWrite', 43);
      expect(api.reply).toHaveBeenLastCalledWith(43, 'guardWrite', false, expect.objectContaining({ code: 'bridge.busy' }));
      await bridge('releaseWrite', 43);
      sync.setWaiting(modRoot, false);
      document.body.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      await bridge('guardWrite', 44);
      expect(api.reply).toHaveBeenLastCalledWith(44, 'guardWrite', false, expect.objectContaining({ code: 'bridge.busy' }));
      document.body.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(api.choose).not.toHaveBeenCalled();
      expect(participant.waitForSave).not.toHaveBeenCalled();
    } finally {
      await bridge('releaseWrite', 44);
      guard.dispose();
      wrapper.unmount();
    }
  });
  it('temporarily blocks input and accelerators without moving focus, pausing saved receipts or leaving a stale lock', async () => {
    const { guard, wrapper } = await setup();
    const field = document.createElement('input');
    document.body.append(field);
    const click = vi.fn();
    field.addEventListener('click', click);
    const keys = () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    const edit = () => field.dispatchEvent(new InputEvent('beforeinput', { data: 'x', bubbles: true, cancelable: true }));
    try {
      field.focus();
      await bridge('guardWrite');
      expect(api.reply).toHaveBeenLastCalledWith(41, 'guardWrite', true, null, { kind: 'guarded' });
      expect(api.prepare).not.toHaveBeenCalled();
      expect(useSaveCommandStore().closePrepared).toBe(false);
      expect(keys()).toBe(false);
      expect(edit()).toBe(false);
      field.click();
      expect(click).not.toHaveBeenCalled();
      await bridge('releaseWrite', 40);
      expect(edit()).toBe(false);
      await bridge('releaseWrite');
      expect(document.activeElement).toBe(field);
      expect(keys()).toBe(true);
      expect(edit()).toBe(true);
      field.click();
      expect(click).toHaveBeenCalledOnce();
      await bridge('releaseWrite', 42);
      await bridge('guardWrite', 42);
      expect(edit()).toBe(true);
      await bridge('guardWrite', 43);
      expect(edit()).toBe(false);
    } finally {
      guard.dispose();
      wrapper.unmount();
      expect(edit()).toBe(true);
      field.remove();
    }
  });
  it('checks for new work after concurrent actions and releases timed-out requests independently', async () => {
    const dirty = ref(false);
    const { guard, wrapper } = await setup(dirty);
    let complete!: () => void;
    const pending = () =>
      useSaveCommandStore().trackCloseAction(
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
      );
    try {
      void pending();
      const checking = bridge('guardWrite');
      await flushPromises();
      dirty.value = true;
      complete();
      await checking;
      expect(api.reply).toHaveBeenLastCalledWith(41, 'guardWrite', false, expect.objectContaining({ code: 'bridge.unsaved' }));
      await bridge('releaseWrite');
      dirty.value = false;
      void pending();
      const stale = bridge('guardWrite', 42);
      await flushPromises();
      await bridge('releaseWrite', 42);
      complete();
      await stale;
      expect(api.reply).not.toHaveBeenCalledWith(42, 'guardWrite', true, null, { kind: 'guarded' });
      for (const step of ['hold', 'prepare', 'resume'] as const) await api.listener({ ...intent(step), operationId: 43 });
      expect(api.reply).toHaveBeenLastCalledWith(43, 'resume', true, null);
    } finally {
      complete();
      guard.dispose();
      wrapper.unmount();
    }
  });
});
