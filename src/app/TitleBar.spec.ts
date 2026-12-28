import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { NPopover } from 'naive-ui/es/popover';
import TitleBar from './TitleBar.vue';
import { initializeSettingsStore } from '@/stores/settings.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { nPopover } from '@/test/unit/ui-stubs';

const actions = vi.hoisted(() => ({ close: vi.fn(), minimize: vi.fn(), maximize: vi.fn(), drag: vi.fn(), maximized: vi.fn() }));
const mcp = vi.hoisted(() => ({ invoke: vi.fn(), copy: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn() }));
const closing = ref(false);
vi.mock('@tauri-apps/api/core', () => ({ invoke: mcp.invoke }));
vi.mock('@/shared/runtime/clipboard.runtime', () => ({ writeClipboardText: mcp.copy }));
vi.mock('@/app/composables/use-window-close-state', () => ({ useWindowCloseState: () => closing }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => mcp }));
vi.mock('@/windows/current.window', () => ({
  closeCurrentWindow: actions.close,
  minimizeCurrentWindow: actions.minimize,
  toggleMaximizeCurrentWindow: actions.maximize,
  startCurrentWindowDrag: actions.drag,
  isCurrentWindowMaximized: actions.maximized,
}));
let wrapper: VueWrapper | null = null;
beforeEach(() => {
  vi.clearAllMocks();
  actions.maximized.mockResolvedValue(false);
});
afterEach(() => wrapper?.unmount());

describe('main window MCP prompt', () => {
  const executable = "M:\\工具 O'Brien & $demo\\pyxis-ad-astra.exe";
  beforeEach(() => {
    closing.value = false;
    mcp.invoke.mockResolvedValue(executable);
    const pinia = createPinia();
    setActivePinia(pinia);
    initializeSettingsStore(createSettingsFixture());
    wrapper = mount(TitleBar, { attachTo: document.body, global: { plugins: [pinia], components: { NPopover } } });
  });
  async function copyPrompt() {
    await wrapper!.get('[aria-label="工作区菜单"]').trigger('click');
    await flushPromises();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.titlebar-workspace-menu button')];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['设置', '关于', '复制 MCP 提示词']);
    buttons[2]!.click();
    await flushPromises();
    expect(wrapper!.getComponent(NPopover).props('show')).toBe(false);
  }
  it('copies the current program and safe client arguments without navigating or disclosing a loaded Mod', async () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'M:/private-sample', displayName: 'Private Sample', version: '', status: 'ready' });
    workspace.activateModOverview('M:/private-sample');
    expect(mcp.invoke).not.toHaveBeenCalled();
    await copyPrompt();
    expect(mcp.invoke).toHaveBeenCalledExactlyOnceWith('query_mcp_executable', undefined);
    expect(mcp.copy).toHaveBeenCalledOnce();
    const prompt: string = mcp.copy.mock.calls[0]![0];
    expect(prompt).toMatch(/cli --help[\s\S]*mcp --help/);
    expect(prompt).toContain('stdio');
    expect(prompt).toContain('--context desktop');
    expect(prompt).toContain('已保存');
    expect(prompt).toContain('提案');
    expect(prompt).toMatch(/planId.*operations/);
    expect(prompt).toMatch(/--access apply.*change_apply/);
    expect(prompt).toMatch(/change_verify.*files/);
    expect(prompt).toMatch(/recovery\.pending.*recovery_status.*逐页.*明确批准.*--access apply.*recovery_acknowledge.*保留现有文件/);
    expect(prompt).toContain('确认');
    expect(JSON.parse(prompt.split('\n').find((line) => line.startsWith('{'))!)).toEqual({
      command: executable,
      args: ['mcp', '--project', '<用户授权的 Mod 根目录>', '--access', 'propose'],
    });
    expect(prompt).not.toMatch(/private-sample|Private Sample/);
    expect([workspace.currentView, workspace.activeModRoot]).toEqual(['mod-overview', 'M:/private-sample']);
    expect(wrapper!.emitted('show-about')).toBeUndefined();
    expect(mcp.success).toHaveBeenCalledExactlyOnceWith('MCP 提示词已复制');
    expect(mcp.error).not.toHaveBeenCalled();
  });
  it('explains desktop availability in the browser and preserves the clipboard', async () => {
    mcp.invoke.mockResolvedValueOnce(null);
    await copyPrompt();
    expect(mcp.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('桌面版'));
    expect(mcp.copy).not.toHaveBeenCalled();
    expect(mcp.success).not.toHaveBeenCalled();
    expect(mcp.error).not.toHaveBeenCalled();
  });
  it.each(['invoke', 'copy'] as const)('reports one %s failure and permits a fresh attempt', async (step) => {
    mcp[step].mockRejectedValueOnce(new Error('fixture failure'));
    await copyPrompt();
    expect(mcp.copy).toHaveBeenCalledTimes(step === 'invoke' ? 0 : 1);
    expect(mcp.error).toHaveBeenCalledExactlyOnceWith(expect.any(Error), '复制 MCP 提示词失败');
    expect(mcp.success).not.toHaveBeenCalled();
    await copyPrompt();
    expect(mcp.invoke).toHaveBeenCalledTimes(2);
    expect(mcp.success).toHaveBeenCalledOnce();
    expect(mcp.error).toHaveBeenCalledOnce();
  });
  it.each(['close', 'unmount'])('discards a late executable result after %s', async (operation) => {
    let resolve!: (path: string) => void;
    mcp.invoke.mockReturnValueOnce(
      new Promise<string>((finish) => {
        resolve = finish;
      }),
    );
    onTestFinished(async () => {
      resolve(executable);
      await flushPromises();
    });
    await copyPrompt();
    expect(mcp.invoke).toHaveBeenCalledOnce();
    if (operation === 'unmount') wrapper!.unmount();
    else {
      closing.value = true;
      closing.value = false;
    }
    resolve(executable);
    await flushPromises();
    expect(mcp.copy).not.toHaveBeenCalled();
    expect(mcp.success).not.toHaveBeenCalled();
    expect(mcp.error).not.toHaveBeenCalled();
  });
});

describe('child window titlebar', () => {
  it.each(['沉浸式编辑器', '文本编辑器', 'Spec 编辑器', '开火预览', '代码编辑器'])(
    'presents %s and its owning Mod with native window actions',
    async (title) => {
      const pinia = createPinia();
      setActivePinia(pinia);
      initializeSettingsStore(createSettingsFixture());
      wrapper = mount(TitleBar, { props: { title, subtitle: 'Owning Mod' }, global: { plugins: [pinia], stubs: { NPopover: nPopover } } });
      await flushPromises();
      expect(wrapper.get('.titlebar-text-value').text()).toBe(title);
      expect(wrapper.get('.titlebar-text-label').text()).toBe('Owning Mod');
      expect(wrapper.findAll('button').map((button) => button.attributes('title'))).toEqual(['最小化', '最大化', '关闭']);
      expect(wrapper.findAll('button').map((button) => button.attributes('aria-label'))).toEqual(['最小化', '最大化', '关闭']);
      await wrapper.get('button[title="最小化"]').trigger('click');
      expect(actions.minimize).toHaveBeenCalledOnce();
      actions.maximized.mockResolvedValue(true);
      await wrapper.get('button[title="最大化"]').trigger('click');
      await flushPromises();
      expect(actions.maximize).toHaveBeenCalledOnce();
      expect(wrapper.get('button[title="还原"]').attributes('title')).toBe('还原');
      expect(wrapper.get('button[title="还原"]').attributes('aria-label')).toBe('还原');
      // The action needs an accessible name while the shared tooltip suppresses the native title.
      wrapper.get('button[title="关闭"]').element.setAttribute('title', '');
      await wrapper.get('button[aria-label="关闭"]').trigger('click');
      expect(actions.close).toHaveBeenCalledOnce();
      await wrapper.setProps({ subtitle: 'Updated Mod' });
      expect(wrapper.get('.titlebar-text-label').text()).toBe('Updated Mod');
    },
  );
});
