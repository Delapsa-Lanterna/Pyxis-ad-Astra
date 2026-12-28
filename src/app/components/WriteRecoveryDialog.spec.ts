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
  it('reports the observed outcome of each operation and the effect of confirmation separately', async () => {
    const reviewed = page();
    reviewed.nextOffset = null;
    reviewed.summary = { total: 11, before: 4, after: 5, unchanged: 1, changed: 0, intermediate: 1, unknown: 0 };
    reviewed.files = [
      { index: 0, path: 'deleted', directory: false, state: 'after', beforeHash: 'a', afterHash: null, actualHash: null },
      { index: 1, path: 'retained', directory: true, state: 'before', beforeHash: 'b', afterHash: null, actualHash: 'b' },
      { index: 2, path: 'new', directory: true, state: 'after', beforeHash: null, afterHash: 'c', actualHash: 'c' },
      { index: 3, path: 'absent', directory: false, state: 'before', beforeHash: null, afterHash: 'd', actualHash: null },
      { index: 4, path: 'changed', directory: false, state: 'after', beforeHash: 'e', afterHash: 'f', actualHash: 'f' },
      { index: 5, path: 'old', directory: false, state: 'before', beforeHash: 'g', afterHash: 'h', actualHash: 'g' },
      { index: 6, oldPath: 'a', path: 'b', directory: false, state: 'after', beforeHash: 'i', afterHash: 'i', actualHash: 'i' },
      {
        index: 7,
        oldPath: 'c',
        path: 'd',
        directory: false,
        state: 'before',
        beforeHash: 'j',
        afterHash: 'k',
        actualHash: null,
        oldActualHash: 'j',
      },
      { index: 8, path: 'same', directory: false, state: 'unchanged', beforeHash: 'l', afterHash: 'l', actualHash: 'l' },
      {
        index: 9,
        oldPath: 'e',
        path: 'f',
        directory: false,
        state: 'intermediate',
        beforeHash: 'm',
        afterHash: 'n',
        actualHash: 'm',
        reason: 'recovery.renamed',
      },
      {
        index: 10,
        oldPath: 'source/move',
        path: 'destination/move',
        directory: false,
        state: 'after',
        beforeHash: 'p',
        afterHash: 'q',
        actualHash: 'q',
      },
    ];
    mock.status.mockResolvedValue(reviewed);
    const wrapper = await harness();
    await click(wrapper.get('button').text());
    const rows = Array.from(document.querySelectorAll('ol li'), (row) => row.textContent ?? '');
    expect(rows).toHaveLength(11);
    expect(rows[0]).toMatch(/已删除.*deleted/);
    expect(rows[1]).toMatch(/未删除.*文件夹.*retained/);
    expect(rows[2]).toMatch(/已创建.*文件夹.*new/);
    expect(rows[3]).toMatch(/未创建.*absent/);
    expect(rows[4]).toMatch(/已更新.*changed/);
    expect(rows[5]).toMatch(/未更新.*old/);
    expect(rows[6]).toMatch(/已改名.*原路径.*a.*新路径.*b/);
    expect(rows[7]).toMatch(/仍在原路径.*c.*d/);
    expect(rows[8]).toMatch(/前后相同.*same/);
    expect(rows[9]).toMatch(/改名.*内容.*未更新/);
    expect(rows[10]).toMatch(/已移至新路径.*内容已更新.*source\/move.*destination\/move/);
    expect(text()).toContain('不会更改文件');
    expect(text()).toContain('重新保存');
    expect(text()).not.toContain('暂存');
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it('keeps the notice on dismiss, paginates a rename without discarding the displaced original, and acknowledges only explicitly', async () => {
    const wrapper = await harness();
    expect(wrapper.text()).toContain('暂时无法保存');
    expect(wrapper.text()).toContain(root);
    await click('检查文件');
    expect(text()).toContain('old/file.txt');
    expect(text()).toContain('new/file.txt');
    expect(text()).toContain('原文件现在位于');
    expect(text()).toContain('.hold/source');
    expect(text()).toContain('临时文件');
    expect(text()).toContain('.hold/prepared');
    expect(text()).toContain('不会更改文件');
    expect(text()).toContain('保持原状 1');
    expect(text()).toContain('只完成了一部分 1');
    expect(text()).toContain('重新保存');
    await click('暂不处理');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    await click('检查文件');
    button('暂不处理').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(mock.acknowledge).not.toHaveBeenCalled();
    await click('检查文件');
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
    expect(text()).toContain('文件夹');
    await click('上一页');
    expect(mock.status).toHaveBeenLastCalledWith(root, { offset: 0, reviewId: 'first' });
    expect(text()).toContain('old/file.txt');
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    const confirm = button('我已检查，恢复保存');
    confirm.click();
    confirm.click();
    await flushPromises();
    expect(mock.acknowledge).toHaveBeenCalledExactlyOnceWith(root, 'first');
    expect(wrapper.text()).not.toContain('暂时无法保存');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
  });

  it.each(['下一页', '我已检查，恢复保存'])('requires a fresh decision if %s detects changed files', async (action) => {
    const wrapper = await harness();
    await click('检查文件');
    (action === '下一页' ? mock.status : mock.acknowledge).mockRejectedValueOnce({ code: 'recovery.stale', message: 'stale' });
    const changed = page('second');
    changed.files[0]!.path = 'changed.txt';
    mock.status.mockResolvedValue(changed);
    await click(action);
    expect(text()).toContain('重新检查');
    expect(text()).toContain('changed.txt');
    expect(text()).not.toContain('new/file.txt');
    expect(mock.acknowledge).toHaveBeenCalledTimes(Number(action !== '下一页'));
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    await click('我已检查，恢复保存');
    expect(mock.acknowledge).toHaveBeenLastCalledWith(root, 'second');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
  });

  it.each([
    ['recovery.displaced', '新内容尚未保存'],
    ['recovery.renamed', '内容未更新'],
    ['recovery.original_changed', '原内容已变化'],
    ['source.writer_busy', '文件正被占用'],
    ['recovery.type_changed', '应是文件还是文件夹'],
    ['other.read_failed', 'other.read_failed'],
  ])('explains the reason %s while retaining its diagnostic', async (reason, explanation) => {
    const reviewed = page();
    reviewed.files[0]!.reason = reason;
    mock.status.mockResolvedValue(reviewed);
    await harness();
    await click('检查文件');
    expect(text()).toContain(explanation);
    expect(document.querySelector('li details')?.textContent).toContain(reason);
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
    await click('检查文件');
    expect(mock.status).toHaveBeenLastCalledWith(other, {});
    mock.acknowledge.mockResolvedValueOnce({ pending: false });
    await click('我已检查，恢复保存');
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
    await click('检查文件');
    await click('暂不处理');
    useWriteRecoveryStore().clear();
    await nextTick();
    receive(page('late'));
    finish(mock.dispose);
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂时无法保存');
    expect(mock.dispose).toHaveBeenCalledOnce();
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it('refreshes a visible page on focus after a headless acknowledgement invalidates its review', async () => {
    const wrapper = await harness();
    await click('检查文件');
    mock.status.mockRejectedValueOnce({ code: 'recovery.stale', message: 'changed' }).mockResolvedValueOnce({ pending: false });
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂时无法保存');
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(mock.acknowledge).not.toHaveBeenCalled();
    expect(mock.status).toHaveBeenCalledTimes(4);
  });

  it('discards only the acknowledged review, including when another window confirms while this dialog is open', async () => {
    const wrapper = await harness();
    await click('检查文件');
    const receive = mock.listen.mock.calls[0]![0];
    receive('older');
    await nextTick();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(true);
    receive('first');
    await flushPromises();
    expect(wrapper.findComponent(WriteRecoveryDialog).exists()).toBe(false);
    expect(wrapper.text()).not.toContain('暂时无法保存');
    expect(mock.acknowledge).not.toHaveBeenCalled();
    expect(mock.dispose).toHaveBeenCalledOnce();
  });

  it('refreshes on return after a headless confirmation and stops polling when clear', async () => {
    const wrapper = await harness();
    mock.status.mockResolvedValueOnce({ pending: false });
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(wrapper.text()).not.toContain('暂时无法保存');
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
    await click('检查文件');
    expect(mock.feedback.error).toHaveBeenCalledOnce();
    expect(mock.status).toHaveBeenCalledTimes(3);
    expect(text()).not.toContain('我已检查，恢复保存');
    mock.status.mockResolvedValueOnce({ pending: false });
    await click('刷新');
    expect(mock.status).toHaveBeenCalledTimes(4);
    expect(mock.listen).toHaveBeenCalledOnce();
    expect(mock.dispose).toHaveBeenCalledOnce();
    expect(wrapper.text()).not.toContain('暂时无法保存');
    expect(mock.acknowledge).not.toHaveBeenCalled();
  });

  it('shows a failed check without allowing acceptance of a stale report and permits an explicit refresh', async () => {
    const wrapper = await harness();
    await click('检查文件');
    mock.status.mockRejectedValueOnce({ code: 'project.busy', message: '项目正在写入或核对中' });
    await click('刷新');
    expect(text()).toContain('项目正在写入或核对中');
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === '我已检查，恢复保存' && !b.disabled)).toBe(false);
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
    await click('检查文件');
    expect(text()).not.toContain('我已检查，恢复保存');
    if (operation === 'unsupported') {
      expect(text()).toContain('兼容');
      expect(text()).not.toContain('清除损坏记录');
    } else {
      expect(text()).toContain('无法列出');
      expect(text()).toContain('不会更改文件');
      expect(text()).toContain('无法找回');
      expect(document.querySelector('ol')).toBeNull();
      mock.acknowledge.mockResolvedValueOnce({ pending: false });
      await click('清除记录并恢复保存');
      expect(mock.acknowledge).toHaveBeenCalledExactlyOnceWith(root, 'first');
    }
  });
});
