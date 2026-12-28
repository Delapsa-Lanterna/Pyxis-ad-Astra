import { FEEDBACK_LEVELS } from '@/shared/types';
import type * as AppLogServiceModule from '@/services/app-log.service';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider';
import type { DialogApiInjection } from 'naive-ui/es/dialog/src/DialogProvider';
import { createAppFeedback, type FeedbackFileActions } from './app-feedback';
import { AppError, withCause, MediaReadError } from '@/shared/lib/errors';
import { createSettingsFixture } from '@/test/fixtures/settings';
const mocks = vi.hoisted(() => ({ log: vi.fn<typeof AppLogServiceModule.recordLogBestEffort>() }));
vi.mock('@/services/app-log.service', () => ({ recordLogBestEffort: mocks.log }));
let wrapper: VueWrapper | null = null;
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});
function harness(actions: FeedbackFileActions = () => [], durations = createSettingsFixture().toastDurations) {
  const messages = { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() };
  const dialogs = { warning: vi.fn(), error: vi.fn(), create: vi.fn() };
  dialogs.create.mockImplementation(() => ({ destroy: vi.fn() }));
  for (const create of Object.values(messages)) create.mockImplementation(() => ({ destroy: vi.fn() }));
  return {
    messages,
    dialogs,
    feedback: createAppFeedback(
      messages as unknown as MessageApiInjection,
      dialogs as unknown as DialogApiInjection,
      actions,
      () => durations,
    ),
  };
}
describe('window feedback presentation', () => {
  it.each([undefined, 'info', 'success', 'warning', 'error'] as const)('applies the requested choice dialog theme %s', (type) => {
    const { feedback, dialogs } = harness();
    void feedback.choose({ title: '保存', type, choices: [] });
    const options = dialogs.create.mock.lastCall![0];
    expect(options.type).toBe(type ?? 'info');
    expect(options.showIcon).toBe(true);
    options.onClose();
  });
  it.each([
    [['primary'], 'info'],
    [['warning'], 'warning'],
    [['warning', 'error'], 'error'],
  ] as const)('uses action severity when the dialog omits its level: %s', (types, expected) => {
    const { feedback, dialogs } = harness();
    void feedback.choose({ title: '确认', choices: types.map((type) => ({ label: type, value: type, type })) });
    const options = dialogs.create.mock.lastCall![0];
    expect(options.type).toBe(expected);
    expect(options.showIcon).toBe(true);
    options.onClose();
  });
  it('preserves the explicit dialog level when an action uses another color', () => {
    const { feedback, dialogs } = harness();
    void feedback.choose({ title: '结果', type: 'info', choices: [{ label: '继续', value: 'continue', type: 'warning' }] });
    const options = dialogs.create.mock.lastCall![0];
    expect(options.type).toBe('info');
    expect(options.showIcon).toBe(true);
    options.onClose();
  });
  it.each(FEEDBACK_LEVELS)('captures %s duration and expires the corresponding message', async (level) => {
    const durations = createSettingsFixture().toastDurations,
      { feedback, messages } = harness(() => [], durations);
    const show = () =>
      level === 'warning'
        ? feedback.warning({ userMessage: 'fixture', diagnostic: { code: 'fixture', message: 'fixture', location: null } })
        : feedback[level]('fixture');
    show();
    wrapper = mount({ render: messages[level].mock.lastCall![0] });
    const seconds = durations[level];
    expect(wrapper.findAll('.app-toast-countdown')).toHaveLength(seconds > 0 ? 1 : 0);
    wrapper.unmount();
    durations[level] = 9;
    wrapper = mount({ render: messages[level].mock.lastCall![0] });
    expect(wrapper.findAll('.app-toast-countdown')).toHaveLength(seconds > 0 ? 1 : 0);
    if (seconds > 0) expect(wrapper.get('.app-toast-countdown').attributes('style')).toContain(seconds + 's');
    wrapper.unmount();
    show();
    wrapper = mount({ render: messages[level].mock.lastCall![0] });
    expect(wrapper.get('.app-toast-countdown').attributes('style')).toContain('9s');
    await wrapper.get('.app-toast-countdown').trigger('animationend');
    expect(messages[level].mock.results[1]!.value.destroy).toHaveBeenCalledOnce();
    expect(messages[level].mock.results[0]!.value.destroy).not.toHaveBeenCalled();
  });
  it('reports a shared media batch once and logs each original diagnostic', () => {
    const { feedback, messages } = harness();
    const failures = [1, 2].map((index) => ({ code: 'reference.unavailable', message: 'fixture ' + index, location: null }));
    const error = new MediaReadError(failures);
    feedback.error(error, '预读');
    feedback.error(error, '缩略图');
    expect(messages.error).toHaveBeenCalledTimes(1);
    expect(mocks.log).toHaveBeenCalledTimes(2);
    expect(mocks.log.mock.calls.map(([entry]) => entry.message)).toEqual(['fixture 1', 'fixture 2']);
    feedback.error(new MediaReadError(failures));
    expect(messages.error).toHaveBeenCalledTimes(2);
  });
  it('preserves raw diagnostics, mapped text, location, command and action', () => {
    const { feedback, messages } = harness();
    feedback.error(
      withCause(
        '保存失败',
        new AppError('Unexpected token', {
          command: 'save_skin_entity',
          cause: { code: 'parse.json_syntax', message: 'Raw diagnostic', location: { path: 'M:/mod/demo.skin', line: 3, column: 7 } },
        }),
        'save-skin',
      ),
    );
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    expect(wrapper.text()).toContain('JSON 语法错误');
    expect(wrapper.text()).toContain('第 3 行，第 7 列');
    expect(messages.error.mock.lastCall![1]).toEqual({ duration: 0 });
    expect(mocks.log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: 'parse.json_syntax',
        message: 'Raw diagnostic',
        fields: { action: 'save-skin', command: 'save_skin_entity', column: '7' },
      }),
    );
  });
  it('keeps the actual disk result through both editor and toast wrappers', () => {
    const { feedback, messages } = harness();
    const raw = { code: 'write.history', committedStage: 'history', message: 'history lock', location: { path: 'M:/mod/a.csv' } };
    const action = withCause('保存文档失败', new AppError('save', { command: 'submit_project_save', cause: raw }), 'save-csv');
    feedback.error(action, '保存 CSV 失败');
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    const text = wrapper.text();
    expect(text).toContain('M:/mod/a.csv');
    expect(text).toContain('文件已更改');
    expect(text).toContain('撤销记录');
    expect(text).not.toMatch(/保存.*失败|history lock/);
    expect(mocks.log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: raw.code,
        message: raw.message,
        path: raw.location.path,
        fields: expect.objectContaining({ action: 'save-csv', command: 'submit_project_save' }),
      }),
    );
  });
  it('shows one action and the reason when the outer error repeats the action', () => {
    const { feedback, messages } = harness();
    const action = withCause('保存失败', { code: 'parse.json_syntax', message: 'token', location: null });
    feedback.error(action, '保存失败');
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    expect(wrapper.text().match(/保存失败/g)).toHaveLength(1);
    expect(wrapper.text()).toContain('JSON 语法错误');
  });
  it('captures supplied file actions once and renders their labels and callbacks', async () => {
    const run = vi.fn();
    const actions = vi.fn(() => [{ label: '定位', type: 'warning' as const, run }]);
    const { feedback, messages } = harness(actions);
    feedback.error({ code: 'parse.json', message: 'Invalid', location: { path: 'M:/mod/demo.json', line: 1, column: null } });
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    await wrapper.get('button').trigger('click');
    expect(run).toHaveBeenCalledOnce();
    wrapper.unmount();
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    expect(actions).toHaveBeenCalledOnce();
  });
  it.each(['sync', 'async'] as const)('reports a %s file action failure through the window feedback', async (kind) => {
    const failure = new Error('File action failed');
    const actions: FeedbackFileActions = () => [
      {
        label: '定位',
        type: 'warning',
        run:
          kind === 'sync'
            ? () => {
                throw failure;
              }
            : () => Promise.reject(failure),
      },
    ];
    const { feedback, messages } = harness(actions);
    feedback.error({ code: 'parse.json', message: 'Invalid', location: { path: 'M:/mod/demo.json', line: 1, column: null } });
    wrapper = mount({ render: messages.error.mock.lastCall![0] });
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(messages.error).toHaveBeenCalledTimes(2);
    expect(mocks.log).toHaveBeenLastCalledWith(expect.objectContaining({ message: failure.message, fields: { action: '文件操作失败' } }));
    expect(messages.error.mock.lastCall![1]).toEqual({ duration: 0 });
  });
  it('keeps warning copy separate from diagnostics and lets the countdown own expiry', () => {
    const { feedback, messages } = harness();
    feedback.warning({ userMessage: '读取任务失败', diagnostic: { code: 'parse.json', message: 'Raw detail', location: null } });
    wrapper = mount({ render: messages.warning.mock.lastCall![0] });
    expect(wrapper.text()).toContain('读取任务失败');
    expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ message: 'Raw detail' }));
    expect(messages.warning.mock.lastCall![1]).toEqual({ duration: 0 });
    mocks.log.mockClear();
    feedback.success('已完成');
    feedback.info('信息');
    expect(mocks.log).not.toHaveBeenCalled();
    expect(messages.success.mock.lastCall![1]).toEqual({ duration: 0 });
    expect(messages.info.mock.lastCall![1]).toEqual({ duration: 0 });
  });
  it.each(['confirmWarning', 'confirmDanger'] as const)('forwards confirmation and all cancellation routes through %s', (kind) => {
    const { feedback, dialogs } = harness();
    const onConfirm = vi.fn(),
      onCancel = vi.fn();
    feedback[kind]({ title: '交接', actionText: '继续', onConfirm, onCancel });
    const options = (kind === 'confirmWarning' ? dialogs.warning : dialogs.error).mock.lastCall![0];
    expect(options.showIcon).toBe(true);
    options.onPositiveClick();
    expect(onConfirm).toHaveBeenCalledOnce();
    for (const event of ['onNegativeClick', 'onClose', 'onMaskClick']) options[event]();
    expect(onCancel).toHaveBeenCalledTimes(3);
  });
});
describe('text confirmation actions', () => {
  it.each(['onClose', 'onEsc', 'onMaskClick'] as const)('cancels a choice through %s', async (route) => {
    const { feedback, dialogs } = harness();
    const pending = feedback.choose({
      title: '保存？',
      content: '第一段\n\nM:/example/source.json',
      choices: [{ label: '保存', value: 'save' }],
      cancelText: '返回编辑',
    });
    const options = dialogs.create.mock.lastCall![0];
    wrapper = mount({ render: options.content });
    expect(wrapper.get('.dialog-text').text()).toContain('第一段\n\nM:/example/source.json');
    wrapper.unmount();
    wrapper = mount({ render: options.action });
    expect(wrapper.findAll('button').map((button) => button.text())).toEqual(['保存', '返回编辑']);
    options[route]();
    expect(await pending).toBeNull();
  });
  it.each(['save', 'cancel', 'onClose', 'onEsc', 'onMaskClick', 'destroy'] as const)(
    'waits for the focus trap to leave before navigation on %s',
    async (route) => {
      const { feedback, dialogs } = harness();
      const received = vi.fn();
      const pending = feedback
        .choose({ title: '保存并打开', waitForFocusReturn: true, choices: [{ label: '保存', value: 'save' }] })
        .then(received);
      const options = dialogs.create.mock.lastCall![0];
      wrapper = mount({ render: options.action });
      if (route === 'save' || route === 'cancel') await wrapper.findAll('button')[route === 'save' ? 0 : 1]!.trigger('click');
      else if (route !== 'destroy') options[route]();
      await flushPromises();
      expect(received).not.toHaveBeenCalled();
      if (route === 'save') options.onClose();
      options.onAfterLeave();
      expect(received).not.toHaveBeenCalled();
      await pending;
      expect(received).toHaveBeenCalledExactlyOnceWith(route === 'save' ? 'save' : null);
    },
  );
  it('shows one close action on a result', async () => {
    const { feedback, dialogs } = harness();
    const pending = feedback.choose({ title: '保存结果', choices: [], cancelText: '关闭' });
    wrapper = mount({ render: dialogs.create.mock.lastCall![0].action });
    expect(wrapper.findAll('button').map((button) => button.text())).toEqual(['关闭']);
    await wrapper.get('button').trigger('click');
    expect(await pending).toBeNull();
  });
});
