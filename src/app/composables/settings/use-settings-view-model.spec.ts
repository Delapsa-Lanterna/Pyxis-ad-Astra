import type { AppFeedback } from '@/shared/types';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { mountSetup } from '@/test/unit/mount-setup';

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  feedback: {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    confirmDanger: vi.fn<AppFeedback['confirmDanger']>(),
    confirmWarning: vi.fn<AppFeedback['confirmWarning']>(),
    choose: vi.fn(async () => null),
  },
  pickDirectoryDialog: vi.fn(async () => null as string | null),
  saveLogDirectory: vi.fn(async () => {}),
  saveStarsectorRoot: vi.fn<typeof saveStarsectorRoot>(async () => true),
  changeSource: vi.fn<SettingsSourceChange>(async () => true),
  loadLogStatus: vi.fn(async () => ({ path: 'C:/log/app.log', sizeBytes: 0 })),
  openConfigFolder: vi.fn(async () => {}),
  resetSettings: vi.fn<typeof resetSettings>(async () => true),
  clearLog: vi.fn(async () => ({ path: 'C:/log/app.log', sizeBytes: 0 })),
  querySystemFonts: vi.fn(async () => ['Arial', 'Microsoft YaHei']),
}));

vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => mocks.feedback,
}));

vi.mock('@/shared/runtime/dialog.runtime', () => ({
  pickDirectoryDialog: mocks.pickDirectoryDialog,
}));

vi.mock('@/services/app-log.service', () => ({
  loadLogStatus: mocks.loadLogStatus,
  clearLog: mocks.clearLog,
}));

vi.mock('@/services/app-config.service', () => ({ openConfigFolder: mocks.openConfigFolder }));
vi.mock('@/services/app-settings.service', () => ({ querySystemFonts: mocks.querySystemFonts }));

vi.mock('@/orchestrators/settings-persistence.orchestrator', () => ({
  saveStarsectorRoot: mocks.saveStarsectorRoot,
  saveLogDirectory: mocks.saveLogDirectory,
  resetSettings: mocks.resetSettings,
}));

import { useSettingsViewModel } from './use-settings-view-model';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import type { saveStarsectorRoot, resetSettings, SettingsSourceChange } from '@/orchestrators/settings-persistence.orchestrator';

describe('useSettingsViewModel', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
    vi.clearAllMocks();
  });

  it('loads installed families while retaining the default combination', async () => {
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    const loading = viewModel.loadSystemFonts();
    expect(viewModel.fontsLoading.value).toBe(true);
    await loading;
    expect(viewModel.fontsLoading.value).toBe(false);
    expect(viewModel.fontOptions.value).toEqual([
      { label: '默认字体组合', value: '' },
      { label: 'Arial', value: 'Arial' },
      { label: 'Microsoft YaHei', value: 'Microsoft YaHei' },
    ]);
    wrapper.unmount();
  });

  it.each(['success', 'error'] as const)('releases late installed-font %s after leaving settings', async (result) => {
    let resolve!: (fonts: string[]) => void;
    let reject!: (error: Error) => void;
    mocks.querySystemFonts.mockImplementationOnce(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    );
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    const loading = viewModel.loadSystemFonts();
    wrapper.unmount();
    if (result === 'success') resolve(['Arial']);
    else reject(new Error('late enumeration'));
    await loading;
    expect(viewModel.fontOptions.value).toEqual([{ label: '默认字体组合', value: '' }]);
    expect(mocks.feedback.error).not.toHaveBeenCalled();
  });

  it('reports enumeration failures and finishes loading', async () => {
    mocks.querySystemFonts.mockRejectedValueOnce(new Error('enumeration failed'));
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.loadSystemFonts();
    expect(viewModel.fontsLoading.value).toBe(false);
    expect(mocks.feedback.error).toHaveBeenCalledWith(expect.any(Error), '读取系统字体失败');
    wrapper.unmount();
  });

  it('reports the log size in the same binary units as rotation and the file browser', async () => {
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 512 });
    await viewModel.refreshLogStatus();
    expect(viewModel.formattedLogSize.value).toBe('512 B');

    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 2048 });
    await viewModel.refreshLogStatus();
    expect(viewModel.formattedLogSize.value).toBe('2 KiB');

    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 3 * 1024 * 1024 });
    await viewModel.refreshLogStatus();
    expect(viewModel.formattedLogSize.value).toBe('3 MiB');
  });

  it('hints about the log path once a status is loaded', async () => {
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    expect(viewModel.logStatus.value).toBeNull();
    expect(viewModel.formattedLogSize.value).toBe('—');
    expect(viewModel.logPathHint.value).toContain('尚未获取日志路径');
    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 10 });
    await viewModel.refreshLogStatus();
    expect(viewModel.logPathHint.value).toBe('日志文件 C:/log/app.log');
  });

  it('passes a picked starsector root to the source switching action', async () => {
    mocks.pickDirectoryDialog.mockResolvedValue('D:/games/starsector');
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.pickStarsectorRoot();
    expect(mocks.saveStarsectorRoot).toHaveBeenCalledWith('D:/games/starsector', expect.any(Function));
  });

  it.each(['root', 'clear', 'reset'] as const)('passes the supplied source action through %s', async (action) => {
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    if (action !== 'reset') await viewModel.changeStarsectorRoot(action === 'clear' ? null : 'G:/selected');
    else {
      viewModel.confirmResetSettings();
      await mocks.feedback.confirmDanger.mock.calls[0]![0].onConfirm();
    }
    if (action === 'reset') expect(mocks.resetSettings).toHaveBeenCalledExactlyOnceWith(mocks.changeSource);
    else expect(mocks.saveStarsectorRoot).toHaveBeenCalledExactlyOnceWith(action === 'clear' ? null : 'G:/selected', mocks.changeSource);
  });
  it('ignores a cancelled starsector directory pick', async () => {
    mocks.pickDirectoryDialog.mockResolvedValue(null);
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.pickStarsectorRoot();
    expect(useSettingsStore().starsectorRoot).toBeNull();
  });
  it('stores the chosen font directory and retains it when selection is cancelled', async () => {
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    mocks.pickDirectoryDialog.mockResolvedValueOnce('F:/fonts');
    await viewModel.pickImmersiveFontDirectory();
    expect(mocks.pickDirectoryDialog).toHaveBeenLastCalledWith('选择沉浸式字体目录');
    expect(useSettingsStore().immersiveFontDirectory).toBe('F:/fonts');
    mocks.pickDirectoryDialog.mockResolvedValueOnce(null);
    await viewModel.pickImmersiveFontDirectory();
    expect(useSettingsStore().immersiveFontDirectory).toBe('F:/fonts');
    wrapper.unmount();
  });
  it('persists a picked log directory and refreshes the status', async () => {
    mocks.pickDirectoryDialog.mockResolvedValue('C:/custom-log');
    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/custom-log/app.log', sizeBytes: 0 });
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.pickLogDirectory();
    expect(mocks.saveLogDirectory).toHaveBeenCalledWith('C:/custom-log');
    expect(mocks.feedback.success).toHaveBeenCalledWith('日志输出目录已更新');
    expect(viewModel.logPathHint.value).toContain('C:/custom-log');
  });

  it('reports log directory save failures', async () => {
    mocks.pickDirectoryDialog.mockResolvedValue('C:/custom-log');
    mocks.saveLogDirectory.mockRejectedValue(new Error('denied'));
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.pickLogDirectory();
    expect(mocks.feedback.error).toHaveBeenCalledTimes(1);
  });

  it('restores the default log directory', async () => {
    mocks.pickDirectoryDialog.mockResolvedValue(null);
    mocks.loadLogStatus.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 0 });
    mocks.saveLogDirectory.mockResolvedValue(createSettingsFixture() as never);
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.restoreDefaultLogDirectory();
    expect(mocks.saveLogDirectory).toHaveBeenCalledWith(null);
    expect(mocks.feedback.success).toHaveBeenCalledWith('日志输出目录已恢复默认位置');
  });

  it('confirms a settings reset and reports completion after leaving the page', async () => {
    const onReset = vi.fn();
    let finish!: (value: boolean) => void;
    mocks.resetSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource, onReset));
    viewModel.confirmResetSettings();
    expect(mocks.feedback.confirmDanger).toHaveBeenCalledTimes(1);
    expect(mocks.resetSettings).not.toHaveBeenCalled();
    const resetting = mocks.feedback.confirmDanger.mock.calls[0]![0].onConfirm();
    wrapper.unmount();
    finish(true);
    await resetting;
    expect(mocks.resetSettings).toHaveBeenCalledOnce();
    expect(mocks.feedback.success).toHaveBeenCalledWith('已恢复默认设置');
    expect(onReset).not.toHaveBeenCalled();
    expect(mocks.loadLogStatus).not.toHaveBeenCalled();
  });
  it('refreshes the log location after resetting settings', async () => {
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    viewModel.confirmResetSettings();
    await mocks.feedback.confirmDanger.mock.calls[0]![0].onConfirm();
    expect(mocks.resetSettings).toHaveBeenCalledOnce();
    expect(viewModel.logPathHint.value).toBe('日志文件 C:/log/app.log');
    wrapper.unmount();
  });
  it('reports a settings reset failure', async () => {
    mocks.resetSettings.mockRejectedValueOnce(new Error('configuration is locked'));
    const { value: viewModel, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    viewModel.confirmResetSettings();
    await mocks.feedback.confirmDanger.mock.calls[0]![0].onConfirm();
    expect(mocks.feedback.error).toHaveBeenCalledExactlyOnceWith(expect.any(Error), '恢复默认设置失败');
    expect(mocks.feedback.success).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('clears the log file behind a danger confirmation', async () => {
    mocks.clearLog.mockResolvedValue({ path: 'C:/log/app.log', sizeBytes: 0 });
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.refreshLogStatus();
    viewModel.confirmClearLog();
    const dialog = mocks.feedback.confirmDanger.mock.calls[0]![0];
    expect(dialog.content).toContain('C:/log/app.log');
    expect(dialog.content).toMatch(/保留.*备份/);
    expect(dialog.content).toContain('无法撤销');
    expect(mocks.clearLog).not.toHaveBeenCalled();
    await dialog.onConfirm();
    expect(mocks.clearLog).toHaveBeenCalledTimes(1);
    expect(mocks.feedback.success).toHaveBeenCalledWith('已清空日志');
    expect(viewModel.formattedLogSize.value).toBe('0 B');
  });

  it('reports a failure to open the config directory', async () => {
    mocks.openConfigFolder.mockRejectedValue(new Error('gone'));
    const { value: viewModel } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    await viewModel.openConfigFolderAction();
    expect(mocks.feedback.error).toHaveBeenCalledTimes(1);
  });

  it('accepts only the newest log status and releases page reads on navigation', async () => {
    let finish!: (value: { path: string; sizeBytes: number }) => void;
    mocks.loadLogStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { value: vm, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    const old = vm.refreshLogStatus();
    mocks.loadLogStatus.mockResolvedValueOnce({ path: 'C:/latest/app.log', sizeBytes: 9 });
    await vm.refreshLogStatus();
    finish({ path: 'C:/old/app.log', sizeBytes: 100 });
    await old;
    expect(vm.logPathHint.value).toContain('C:/latest/app.log');
    mocks.loadLogStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const late = vm.refreshLogStatus();
    wrapper.unmount();
    finish({ path: 'C:/late/app.log', sizeBytes: 200 });
    await late;
    expect(vm.formattedLogSize.value).toBe('9 B');
    expect(mocks.feedback.error).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)('reports a log-directory %s after leaving the page', async (outcome) => {
    let finish!: () => void;
    let fail!: (error: Error) => void;
    mocks.pickDirectoryDialog.mockResolvedValueOnce('C:/chosen');
    mocks.saveLogDirectory.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    const { value: vm, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    const action = vm.pickLogDirectory();
    await flushPromises();
    wrapper.unmount();
    if (outcome === 'success') finish();
    else fail(new Error('directory denied'));
    await action;
    expect(mocks.feedback.success).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
    expect(mocks.feedback.error).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
    expect(mocks.loadLogStatus).not.toHaveBeenCalled();
    expect(vm.logStatus.value).toBeNull();
    expect(vm.logPathHint.value).toContain('尚未获取日志路径');
  });

  it('keeps clear-log completion at the window while ending older status reads', async () => {
    let finish!: (value: { path: string; sizeBytes: number }) => void;
    mocks.loadLogStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { value: vm, wrapper } = mountSetup(() => useSettingsViewModel(mocks.changeSource));
    const old = vm.refreshLogStatus();
    vm.confirmClearLog();
    await mocks.feedback.confirmDanger.mock.calls[0]![0].onConfirm();
    finish({ path: 'C:/old/app.log', sizeBytes: 100 });
    await old;
    expect(vm.formattedLogSize.value).toBe('0 B');
    let clear!: (value: { path: string; sizeBytes: number }) => void;
    mocks.clearLog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          clear = resolve;
        }),
    );
    vm.confirmClearLog();
    const action = mocks.feedback.confirmDanger.mock.calls[1]![0].onConfirm();
    wrapper.unmount();
    clear({ path: 'C:/new/app.log', sizeBytes: 0 });
    await action;
    expect(mocks.feedback.success).toHaveBeenCalledTimes(2);
    expect(vm.logPathHint.value).toContain('C:/log/app.log');
  });
});
