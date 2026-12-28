import { APP_LOG_LEVELS } from '@/shared/types';
import { FEEDBACK_LEVELS } from '@/shared/types';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { editorUiStubs, nButton, nInputNumber } from '@/test/unit/ui-stubs';
import SettingsPage from './SettingsPage.vue';
import ColorPicker from '@/shared/ui/ColorPicker.vue';
import { useSettingsViewModel } from '@/app/composables/settings/use-settings-view-model';
import type { SettingsSourceChange } from '@/orchestrators/settings-persistence.orchestrator';

const logUi = vi.hoisted(() => ({
  refresh: vi.fn(),
  reset: vi.fn(),
  pickFont: vi.fn(),
  changeSource: vi.fn<SettingsSourceChange>(async () => true),
}));
vi.mock('@/app/composables/settings/use-settings-view-model', () => ({
  useSettingsViewModel: vi.fn((_changeSource: SettingsSourceChange, onReset?: () => void) => ({
    logStatus: ref({ recording: 'stopped', level: 'warning', pending: 0, dropped: 7, lastError: 'fixture write error' }),
    applicationLogError: ref(''),
    monitorStatus: ref({
      enabled: false,
      records: 0,
      overwritten: 0,
      startedAt: 0,
      path: '',
      traceAvailable: true,
      traceState: 'idle',
      traceSeconds: 15,
      traceStartedAt: 0,
      traceError: '',
    }),
    monitorAction: vi.fn(),
    traceSeconds: ref(15),
    performanceMonitorError: ref(''),
    formattedLogSize: ref('0 B'),
    fontOptions: ref([
      { label: '默认字体组合', value: '' },
      { label: 'Microsoft YaHei', value: 'Microsoft YaHei' },
    ]),
    fontsLoading: ref(false),
    loadSystemFonts: vi.fn(),
    logPathHint: ref('Log'),
    pickLogDirectory: vi.fn(),
    pickStarsectorRoot: vi.fn(),
    changeStarsectorRoot: vi.fn(),
    pickImmersiveFontDirectory: logUi.pickFont,
    refreshLogStatus: logUi.refresh,
    openConfigFolderAction: vi.fn(),
    confirmResetSettings: () => {
      logUi.reset();
      onReset?.();
    },
    restoreDefaultLogDirectory: vi.fn(),
    confirmClearLog: vi.fn(),
  })),
}));

beforeEach(() => {
  logUi.refresh.mockClear();
  logUi.reset.mockClear();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
});

describe('settings limit controls', () => {
  it('groups workspace resources and toggles external file watching below the installation path', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: { stubs: { ...editorUiStubs, ColorPicker: true } },
    });
    const section = wrapper.findAll('section')[0]!;
    expect(section.get('h3').text()).toBe('工作区资源');
    expect(section.findAll('.field-label').map((label) => label.text())).toEqual(['Starsector 安装路径', '监听文件变化']);
    expect(section.text()).toContain('监听工作区文件的外部变化，并自动更新已打开的内容。');
    expect(useSettingsStore().watchFileChanges).toBe(true);
    await section.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().settingsSnapshot().watchFileChanges).toBe(false);
    await section.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().watchFileChanges).toBe(true);
    wrapper.unmount();
  });
  it('places toast durations below cache limits and edits all four levels in seconds', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: { stubs: { ...editorUiStubs, ColorPicker: true } },
    });
    expect(useSettingsViewModel).toHaveBeenCalledWith(logUi.changeSource, expect.any(Function));
    const sections = wrapper.findAll('section'),
      index = sections.findIndex((section) => section.get('h3').text() === '提示时长'),
      section = sections[index]!;
    expect(sections[index - 1]!.get('h3').text()).toBe('缓存限制');
    expect(section.findAll('.field-label').map((label) => label.text())).toEqual(['成功', '信息', '警告', '错误', '显示原版提示']);
    const controls = wrapper.findAllComponents(nInputNumber).filter((control) => section.element.contains(control.get('input').element));
    expect(controls.map((control) => control.get<HTMLInputElement>('input').element.value)).toEqual(['5', '7', '7', '0']);
    expect(section.text()).toContain('0 表示持续显示');
    for (const control of controls) {
      expect(control.props()).toMatchObject({ min: 0, max: 3600, step: 1 });
      expect(control.attributes('precision')).toBe('0');
      await control.get('input').setValue('3600');
      expect(control.get<HTMLInputElement>('input').element.value).toBe('3600');
    }
    expect(Object.values(useSettingsStore().settingsSnapshot().toastDurations)).toEqual([3600, 3600, 3600, 3600]);
    const buttons = wrapper.findAllComponents(nButton).filter((button) => section.element.contains(button.element));
    expect(
      buttons.map((button) => [button.text(), button.props('type'), button.props('tertiary'), button.attributes('aria-pressed')]),
    ).toEqual([
      ['成功', 'success', false, 'true'],
      ['信息', 'info', false, 'true'],
      ['警告', 'warning', false, 'true'],
      ['错误', 'error', false, 'true'],
    ]);
    for (const [index, level] of FEEDBACK_LEVELS.entries()) {
      const button = buttons[index]!;
      await button.trigger('click');
      expect(useSettingsStore().settingsSnapshot().showCoreFeedback[level]).toBe(false);
      expect(button.props('tertiary')).toBe(true);
      expect(button.attributes('aria-pressed')).toBe('false');
      await button.trigger('click');
      expect(useSettingsStore().settingsSnapshot().showCoreFeedback[level]).toBe(true);
      expect(button.props('tertiary')).toBe(false);
      expect(button.attributes('aria-pressed')).toBe('true');
    }
    expect(section.text()).toContain('只操作原版文件时，按所选级别显示提示。操作涉及 Mod 文件时，显示全部提示。警告和错误仍记入日志。');
    wrapper.unmount();
  });
  it('keeps the color draft at its declared string output', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: { stubs: { ...editorUiStubs, ColorPicker: true } },
    });
    const color = wrapper.getComponent(ColorPicker);
    const original = color.props('modelValue');
    color.vm.$emit('update:modelValue', [10, 20, 30]);
    await wrapper.vm.$nextTick();
    expect(color.props('modelValue')).toBe(original);
    color.vm.$emit('update:modelValue', '#4477aa');
    await wrapper.vm.$nextTick();
    expect(color.props('modelValue')).toBe('#4477aa');
    expect(useSettingsStore().customAccent).toBe('#4477aa');
    wrapper.unmount();
  });
  it('resets local invalid color input when the saved default color is unchanged', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: { stubs: { ...editorUiStubs, ColorPicker: true } },
    });
    const color = wrapper.getComponent(ColorPicker);
    color.vm.$emit('update:modelValue', 'invalid');
    await wrapper.vm.$nextTick();
    expect(color.props('modelValue')).toBe('invalid');
    expect(wrapper.find('.color-picker-palette .field-description').exists()).toBe(true);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === '恢复默认设置')!
      .trigger('click');
    expect(color.props('modelValue')).toBe(useSettingsStore().customAccent);
    expect(wrapper.find('.color-picker-palette .field-description').exists()).toBe(false);
    wrapper.unmount();
  });
  it('offers all four minimum levels and exposes the stopped-run status', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: { stubs: { ...editorUiStubs, ColorPicker: true } },
    });
    const config = wrapper.findAll('section').find((section) => section.get('h3').text() === '配置文件')!;
    const select = config.get('select');
    await config
      .findAll('button')
      .find((button) => button.text() === '恢复默认设置')!
      .trigger('click');
    expect(logUi.reset).toHaveBeenCalledOnce();
    expect(config.text()).toContain('本次运行已停止记录');
    expect(config.text()).toContain('WARNING');
    expect(config.text()).toContain('未写入 7 条');
    expect(config.text()).toContain('fixture write error');
    expect(logUi.refresh).toHaveBeenCalledOnce();
    await config
      .findAll('button')
      .find((button) => button.text() === '刷新日志状态')!
      .trigger('click');
    expect(logUi.refresh).toHaveBeenCalledTimes(2);
    expect(select.findAll('option').map((option) => option.text())).toEqual([
      '详细 (DEBUG)',
      '常规 (INFO)',
      '警告 (WARNING)',
      '错误 (ERROR)',
    ]);
    for (const level of APP_LOG_LEVELS) {
      await select.setValue(JSON.stringify(level));
      expect(useSettingsStore().logLevel).toBe(level);
    }
    wrapper.unmount();
  });
  it('places default-off monitoring last and keeps the runtime state until restart', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      slots: { 'java-analysis': '<section><h3>Java 分析</h3></section>' },
      global: {
        stubs: { ...editorUiStubs, ColorPicker: true, 'n-radio-group': { template: '<div><slot /></div>' }, 'n-radio-button': true },
      },
    });
    const sections = wrapper.findAll('section');
    const monitor = sections.at(-1)!;
    expect(monitor.get('h3').text()).toBe('性能调试');
    expect(sections.at(-2)!.get('h3').text()).toBe('Java 分析');
    expect(sections.at(-3)!.text()).toContain('日志级别');
    const traceDuration = monitor.findComponent(nInputNumber);
    expect(traceDuration.props()).toMatchObject({ min: 1, max: 60, step: 1, value: 15 });
    expect(monitor.findAll('.action-group button').map((button) => button.text())).toEqual([
      '刷新状态',
      '重新采集',
      '导出报告',
      '开始录制',
      '结束录制',
    ]);
    expect(useSettingsStore().performanceMonitorEnabled).toBe(false);
    expect(monitor.text()).toContain('修改后重启应用生效');
    expect(monitor.text()).toContain('未录制');
    expect(monitor.text()).not.toContain('idle');
    expect(monitor.text()).toContain('已关闭');
    await monitor.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().performanceMonitorEnabled).toBe(true);
    expect(monitor.text()).toContain('已关闭');
    expect(monitor.text()).toContain('重启后生效');
    expect(
      monitor
        .findAll('.action-group button')
        .slice(1)
        .every((button) => button.attributes('disabled') !== undefined),
    ).toBe(true);
    wrapper.unmount();
  });
  it('places font settings below appearance and applies their controls', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: {
        stubs: { ...editorUiStubs, ColorPicker: true, 'n-radio-group': { template: '<div><slot /></div>' }, 'n-radio-button': true },
      },
    });
    const sections = wrapper.findAll('section');
    expect(sections.map((section) => section.get('h3').text()).slice(1, 6)).toEqual(['外观', '字体', '编辑', '缓存限制', '提示时长']);
    const editing = sections[3]!;
    expect(editing.findAll('.field-label').map((label) => label.text())).toEqual([
      '引用字段输入方式',
      '展开字段说明',
      '允许编辑原版',
      '忽略编辑警告',
      '保留 JSON 格式',
    ]);
    expect(useSettingsStore().expandFieldDescriptions).toBe(false);
    await editing.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().editMode).toBe('plain');
    await editing.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().editMode).toBe('smart');
    await editing.findAll('.n-switch-stub')[1]!.trigger('click');
    expect(useSettingsStore().expandFieldDescriptions).toBe(true);
    const core = editing.findAll('.schema-field')[2]!;
    expect(core.get('.field-description').text()).toBe('允许写入 Starsector 原版内容。');
    expect(core.get('.field-warning').text()).toBe('注意：修改原版文件可能影响游戏运行，操作前请备份并谨慎修改。');
    await core.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().allowCoreEditing).toBe(true);
    const warnings = editing.findAll('.schema-field')[3]!;
    expect(warnings.text()).toContain('隐藏编辑警告，并跳过保存前的警告确认。');
    expect(useSettingsStore().ignoreEditorWarnings).toBe(false);
    await warnings.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().settingsSnapshot().ignoreEditorWarnings).toBe(true);
    await warnings.get('.n-switch-stub').trigger('click');
    expect(useSettingsStore().ignoreEditorWarnings).toBe(false);
    useSettingsStore().setStarsectorRoot('D:/fixture');
    await wrapper.vm.$nextTick();
    expect(sections[0]!.get('.field-description').text()).toBe('已设置 D:/fixture');
    const immersive = sections[2]!;
    expect(immersive.findAll('.schema-field > .field-label').map((label) => label.text())).toEqual([
      '界面字体',
      '字段字体',
      '文本编辑器字体',
      '画布编辑器字体',
      '沉浸式编辑器字体',
      '沉浸式字体路径',
    ]);
    expect(useSettingsStore().interfaceFont).toBeNull();
    await immersive.get('select').setValue('"Microsoft YaHei"');
    expect(useSettingsStore().interfaceFont).toBe('Microsoft YaHei');
    await immersive.get('select').setValue('""');
    expect(useSettingsStore().interfaceFont).toBeNull();
    expect(useSettingsStore().fieldFont).toBeNull();
    const fieldFont = immersive.findAll('select')[1]!;
    await fieldFont.setValue('"Microsoft YaHei"');
    expect(useSettingsStore().fieldFont).toBe('Microsoft YaHei');
    expect(useSettingsStore().interfaceFont).toBeNull();
    await fieldFont.setValue('""');
    expect(useSettingsStore().fieldFont).toBeNull();
    expect(useSettingsStore().textEditorFont).toBeNull();
    const editorFont = immersive.findAll('select')[2]!;
    await editorFont.setValue('"Microsoft YaHei"');
    expect(useSettingsStore().textEditorFont).toBe('Microsoft YaHei');
    expect(useSettingsStore().fieldFont).toBeNull();
    await editorFont.setValue('""');
    expect(useSettingsStore().textEditorFont).toBeNull();
    expect(useSettingsStore().canvasEditorFont).toBeNull();
    const canvasFont = immersive.findAll('select')[3]!;
    await canvasFont.setValue('"Microsoft YaHei"');
    expect(useSettingsStore().canvasEditorFont).toBe('Microsoft YaHei');
    expect(useSettingsStore().textEditorFont).toBeNull();
    await canvasFont.setValue('""');
    expect(useSettingsStore().canvasEditorFont).toBeNull();
    expect(immersive.text()).toContain('默认字体组合为 Cascadia Mono、Consolas、Courier New、Microsoft YaHei UI、Microsoft YaHei。');
    expect(immersive.text()).toContain('再尝试游戏原版字体');
    expect(useSettingsStore().immersiveGameFont).toBe(true);
    await immersive.get('button').trigger('click');
    expect(useSettingsStore().immersiveGameFont).toBe(false);
    const directory = immersive.findAll('.schema-field').at(-1)!;
    await directory.get('button').trigger('click');
    expect(logUi.pickFont).toHaveBeenCalledOnce();
    useSettingsStore().setImmersiveFontDirectory('F:/fonts');
    await wrapper.vm.$nextTick();
    expect((directory.get('input').element as HTMLInputElement).value).toBe('F:/fonts');
    await directory.findAll('button')[1]!.trigger('click');
    expect(useSettingsStore().immersiveFontDirectory).toBeNull();
    wrapper.unmount();
  });
  it('places history and log settings in their sections with units and scope hints', async () => {
    const wrapper = mount(SettingsPage, {
      props: { changeSource: logUi.changeSource },
      global: {
        stubs: { ...editorUiStubs, ColorPicker: true, 'n-radio-group': { template: '<div><slot /></div>' }, 'n-radio-button': true },
      },
    });
    const sections = wrapper.findAll('section');
    const history = sections.find((section) => section.get('h3').text() === '缓存限制')!;
    const config = sections.find((section) => section.get('h3').text() === '配置文件')!;
    expect(history.text()).toContain('文件保存历史步数');
    expect(history.text()).toContain('编辑撤销步数');
    expect(history.text()).toContain('独立');
    expect(history.text()).toMatch(/立即删除.*撤销记录/);
    expect(config.text().indexOf('日志多大时备份 (MiB)')).toBeGreaterThan(config.text().indexOf('日志级别'));
    expect(config.text()).toContain('日志备份份数');
    expect(config.text()).toMatch(/下次备份.*删除.*旧备份/);
    const cached = wrapper.findAllComponents(nInputNumber).slice(2, 19);
    expect(cached.map((control) => control.props('value'))).toEqual([
      2048, 64, 1024, 96, 2048, 32, 512, 64, 16, 128, 80, 240, 400, 128, 128, 128, 1024,
    ]);
    for (const control of cached) {
      await control.get('input').setValue('0');
      expect(control.props('value')).toBe(0);
      expect(control.props('min')).toBe(0);
    }
    const controls = [
      ...wrapper
        .findAllComponents(nInputNumber)
        .filter((control) => history.element.contains(control.get('input').element))
        .slice(0, 2),
      ...wrapper.findAllComponents(nInputNumber).filter((control) => config.element.contains(control.get('input').element)),
    ];
    expect(controls.map((control) => [control.props('value'), control.props('min'), control.props('max')])).toEqual([
      [20, 1, 1000],
      [250, 1, 1000],
      [5, 1, 1024],
      [1, 1, 20],
    ]);
    for (const [index, value] of [40, 400, 12, 3].entries()) await controls[index]!.get('input').setValue(String(value));
    expect(useSettingsStore().settingsSnapshot()).toMatchObject({
      fileHistoryLimit: 40,
      editHistoryLimit: 400,
      logRotationSizeMiB: 12,
      logBackupCount: 3,
    });
    await controls[0]!.get('input').setValue('');
    expect(useSettingsStore().fileHistoryLimit).toBe(40);
    wrapper.unmount();
  });
});
