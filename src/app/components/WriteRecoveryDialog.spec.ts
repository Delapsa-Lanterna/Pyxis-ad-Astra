import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { NModal } from 'naive-ui/es/modal';
import { nButton, nSelect } from '@/test/unit/ui-stubs';
import { useWriteRecoveryStore } from '@/stores/write-recovery.store';
import { probeWriteRecovery } from '@/orchestrators/write-recovery.orchestrator';
import { useWriteRecoveryWindow } from '@/app/composables/use-write-recovery';
import type { PendingWriteRecovery, WriteRecoveryQuery } from '@/shared/types';
import WriteRecoveryNotice from './WriteRecoveryNotice.vue';
import WriteRecoveryDialog from './WriteRecoveryDialog.vue';

const mock = vi.hoisted(() => ({
  status: vi.fn(),
  acknowledge: vi.fn(),
  listen: vi.fn(),
  dispose: vi.fn(),
  feedback: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock('@/shared/runtime/command.runtime', () => ({
  invokeCommand: (command: string, { modRoot, input }: { modRoot: string; input: WriteRecoveryQuery }) => {
    if (command === 'recovery_status') return mock.status(modRoot, input);
    if (command === 'recovery_acknowledge') return mock.acknowledge(modRoot, input.reviewId);
    throw new Error(command);
  },
}));
vi.mock('@/shared/runtime/event.runtime', () => ({
  listenAppEvent: (_event: string, handler: (id: string) => void) => mock.listen(handler),
}));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => mock.feedback }));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: vi.fn() }));
const root = 'M:/sample';
function page(reviewId = 'first'): PendingWriteRecovery {
  return {
    pending: true,
    reviewId,
    transactionId: 'transaction',
    operation: 'write',
    startedAtMs: 1800000000000,
    summary: { total: 2, before: 1, after: 0, unchanged: 0, changed: 0, intermediate: 1, unknown: 0 },
    offset: 0,
    nextOffset: 1,
    files: [
      {
        index: 0,
        path: 'new/file.txt',
        oldPath: 'old/file.txt',
        originalPath: '.hold/source',
        stagedPath: '.hold/prepared',
        directory: false,
        state: 'intermediate',
        beforeHash: 'before',
        afterHash: 'after',
        actualHash: null,
      },
    ],
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  mock.status.mockResolvedValue(page());
  mock.listen.mockResolvedValue(mock.dispose);
});

async function harness() {
  const store = useWriteRecoveryStore();
  const wrapper = mount(
    defineComponent({
      setup() {
        useWriteRecoveryWindow(mock.feedback);
        return () => [
          h(WriteRecoveryNotice),
          store.selectedRoot && h(WriteRecoveryDialog, { modRoot: store.selectedRoot, key: store.selectedRoot }),
        ];
      },
    }),
    { attachTo: document.body, global: { components: { NButton: nButton, NSelect: nSelect, NModal } } },
  );
  onTestFinished(async () => {
    wrapper.unmount();
    await flushPromises();
  });
  await probeWriteRecovery(root);
  await flushPromises();
  return wrapper;
}
function button(name: string) {
  const node = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === name);
  expect(node, name).toBeDefined();
  return node!;
}
async function click(name: string) {
  button(name).click();
  await flushPromises();
}
const text = () => document.body.textContent ?? '';

describe('interrupted write review', () => {
  it('keeps the notice on dismiss, paginates a rename without discarding the displaced original, and acknowledges only explicitly', async () => {
    const wrapper = await harness();
    expect(wrapper.text()).toContain('暂停写入');
    expect(wrapper.text()).toContain(root);
    await click('核对中断写入');
    expect(text()).toContain('old/file.txt');
    expect(text()).toContain('new/file.txt');
    expect(text()).toContain('移交的原件');
    expect(text()).toContain('.hold/source');
    expect(text()).toContain('暂存位置');
    expect(text()).toContain('.hold/prepared');
    expect(text()).toContain('保留原件和暂存内容');
    expect(text()).toContain('未写入 1');
    expect(text()).toContain('中间状态 1');
    expect(text()).toContain('保留当前文件');
    expect(text()).toContain('原件');
    await click('暂不处理');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    await click('核对中断写入');
    button('暂不处理').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(mock.acknowledge).not.toHaveBeenCalled();
    await click('核对中断写入');
    const last = {
      ...page(),
      offset: 1,
      nextOffset: null,
      files: [{ index: 1, path: 'dir', directory: true, state: 'before', beforeHash: 'b', actualHash: 'b', afterHash: null }],
    };
    mock.status.mockResolvedValueOnce(last);
    await click('下一页');
    expect(mock.status).toHaveBeenLastCalledWith(root, { offset: 1, reviewId: 'first' });
    expect(text()).toContain('dir');
    expect(text()).toContain('目录');
    await click('上一页');
    expect(mock.status).toHaveBeenLastCalledWith(root, { offset: 0, reviewId: 'first' });
    expect(text()).toContain('old/file.txt');
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    const confirm = button('已核对，允许写入');
    confirm.click();
    confirm.click();
    await flushPromises();
    expect(mock.acknowledge).toHaveBeenCalledExactlyOnceWith(root, 'first');
    expect(wrapper.text()).not.toContain('暂停写入');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
  });

  it.each(['下一页', '已核对，允许写入'])('requires a fresh decision if %s detects changed files', async (action) => {
    const wrapper = await harness();
    await click('核对中断写入');
    (action === '下一页' ? mock.status : mock.acknowledge).mockRejectedValueOnce({ code: 'recovery.stale', message: 'stale' });
    const changed = page('second');
    changed.files[0]!.path = 'changed.txt';
    mock.status.mockResolvedValue(changed);
    await click(action);
    expect(text()).toContain('重新核对');
    expect(text()).toContain('changed.txt');
    expect(text()).not.toContain('new/file.txt');
    expect(mock.acknowledge).toHaveBeenCalledTimes(Number(action !== '下一页'));
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    await click('已核对，允许写入');
    expect(mock.acknowledge).toHaveBeenLastCalledWith(root, 'second');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
  });

  it.each([
    ['recovery.displaced', '目标路径仍为空'],
    ['recovery.renamed', '仍是写入前的内容'],
    ['recovery.original_changed', '原件与写入前的记录不一致'],
    ['source.writer_busy', '文件正被占用'],
    ['recovery.type_changed', '文件和目录的类型已变化'],
    ['other.read_failed', 'other.read_failed'],
  ])('explains the reason %s while retaining its diagnostic', async (reason, explanation) => {
    const reviewed = page();
    reviewed.files[0]!.reason = reason;
    mock.status.mockResolvedValue(reviewed);
    await harness();
    await click('核对中断写入');
    expect(text()).toContain(explanation);
    expect(text()).toContain(reason);
  });

  it('prefers the active Mod while keeping checks on every affected root accessible', async () => {
    const store = useWriteRecoveryStore();
    store.accept(root, page());
    store.accept('N:/second', page('second'));
    const wrapper = mount(WriteRecoveryNotice, {
      props: { activeRoot: 'N:/second' },
      global: { components: { NButton: nButton, NSelect: nSelect } },
    });
    onTestFinished(() => wrapper.unmount());
    await wrapper.get('button').trigger('click');
    expect(store.selectedRoot).toBe('N:/second');
    store.close();
    await wrapper.setProps({ activeRoot: root });
    await wrapper.get('button').trigger('click');
    expect(store.selectedRoot).toBe(root);
    expect(mock.status).not.toHaveBeenCalled();
  });

  it('keeps another blocked root visible and bound to its own confirmation', async () => {
    const wrapper = await harness();
    const other = 'M:/other';
    mock.status.mockResolvedValue(page('second'));
    await probeWriteRecovery(other);
    await flushPromises();
    await wrapper.get('select').setValue(JSON.stringify(other));
    await click('核对中断写入');
    expect(mock.status).toHaveBeenLastCalledWith(other, {});
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    await click('已核对，允许写入');
    expect(mock.acknowledge).toHaveBeenCalledExactlyOnceWith(other, 'second');
    expect(wrapper.text()).toContain(root);
    expect(wrapper.text()).not.toContain(other);
    expect(mock.dispose).not.toHaveBeenCalled();
  });

  it('ignores the late result of a dismissed report and releases its pending listener', async () => {
    let receive!: (value: PendingWriteRecovery) => void;
    let finish!: (value: typeof mock.dispose) => void;
    const late = new Promise<PendingWriteRecovery>((resolve) => {
      receive = resolve;
    });
    const subscription = new Promise<typeof mock.dispose>((resolve) => {
      finish = resolve;
    });
    onTestFinished(async () => {
      receive(page());
      finish(mock.dispose);
      await flushPromises();
    });
    mock.listen.mockReturnValueOnce(subscription);
    const wrapper = await harness();
    mock.status.mockReturnValueOnce(late);
    await click('核对中断写入');
    await click('暂不处理');
    useWriteRecoveryStore().clear();
    await nextTick();
    receive(page('late'));
    finish(mock.dispose);
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂停写入');
    expect(mock.dispose).toHaveBeenCalledOnce();
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it('refreshes a visible page on focus after a headless acknowledgement invalidates its review', async () => {
    const wrapper = await harness();
    await click('核对中断写入');
    mock.status.mockRejectedValueOnce({ code: 'recovery.stale', message: 'changed' }).mockResolvedValueOnce({ pending: false });
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂停写入');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(mock.acknowledge).not.toHaveBeenCalled();
    expect(mock.status).toHaveBeenCalledTimes(4);
  });

  it('discards only the acknowledged review, including when another window confirms while this dialog is open', async () => {
    const wrapper = await harness();
    await click('核对中断写入');
    const receive = mock.listen.mock.calls[0]![0];
    receive('older');
    await nextTick();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(true);
    receive('first');
    await flushPromises();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(wrapper.text()).not.toContain('暂停写入');
    expect(mock.acknowledge).not.toHaveBeenCalled();
    expect(mock.dispose).toHaveBeenCalledOnce();
  });

  it('refreshes on return after a headless confirmation and stops polling when clear', async () => {
    const wrapper = await harness();
    mock.status.mockResolvedValueOnce({ pending: false });
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂停写入');
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(mock.status).toHaveBeenCalledTimes(2);
  });

  it('waits for a separate focus or user action after a busy write instead of starting a read loop', async () => {
    mock.status.mockRejectedValue({ code: 'project.busy', message: '项目正在写入或核对中' });
    const wrapper = await harness();
    expect(wrapper.text()).toContain('项目正在写入或核对中');
    expect(mock.status).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(mock.status).toHaveBeenCalledTimes(2);
    await click('核对中断写入');
    expect(mock.feedback.error).toHaveBeenCalledOnce();
    expect(mock.status).toHaveBeenCalledTimes(3);
    expect(text()).not.toContain('已核对，允许写入');
    mock.status.mockResolvedValueOnce({ pending: false });
    await click('刷新');
    expect(mock.status).toHaveBeenCalledTimes(4);
    expect(mock.listen).toHaveBeenCalledOnce();
    expect(mock.dispose).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain('暂停写入');
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it('shows a failed check without allowing acceptance of a stale report and permits an explicit refresh', async () => {
    const wrapper = await harness();
    await click('核对中断写入');
    mock.status.mockRejectedValueOnce({ code: 'project.busy', message: '项目正在写入或核对中' });
    await click('刷新');
    expect(text()).toContain('项目正在写入或核对中');
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === '已核对，允许写入' && !b.disabled)).toBe(false);
    mock.status.mockResolvedValueOnce({ pending: false });
    await click('刷新');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it.each(['damaged', 'unsupported'] as const)('distinguishes record state %s from a successful empty operation', async (operation) => {
    mock.status.mockResolvedValue({
      ...page(),
      operation,
      startedAtMs: null,
      transactionId: null,
      files: [],
      nextOffset: null,
      summary: { total: 0, before: 0, after: 0, changed: 0, unchanged: 0, intermediate: 0, unknown: 0 },
    });
    await harness();
    await click('核对中断写入');
    expect(text()).not.toContain('已核对，允许写入');
    if (operation === 'unsupported') {
      expect(text()).toContain('兼容');
      expect(text()).not.toContain('清除损坏记录');
    } else {
      expect(text()).toContain('无法列出');
      mock.acknowledge.mockResolvedValueOnce({ pending: false });
      await click('清除损坏记录并允许写入');
      expect(mock.acknowledge).toHaveBeenCalledExactlyOnceWith(root, 'first');
    }
  });
});
