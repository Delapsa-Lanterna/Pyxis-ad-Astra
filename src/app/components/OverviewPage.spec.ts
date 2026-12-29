import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { sessionUpdateFixture } from '@/test/fixtures/write-result';
import { useProjectStore } from '@/stores/project.store';
import WorkspaceModOverview from '@/app/components/workspace/WorkspaceModOverview.vue';
import OverviewPage from '@/app/components/OverviewPage.vue';
import { nButton } from '@/test/unit/ui-stubs';
import { useWorkspaceStore } from '@/stores/workspace.store';
import type { GameOverviewData, GameScanWarning, ModOpeningFailure } from '@/shared/types';
import type { FileReference } from '@/shared/lib/errors';

const open = vi.hoisted(() => vi.fn());
vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({
    fileActions: (reference: FileReference) => (reference.target ? [{ label: '打开文件', type: 'error', run: open }] : []),
  }),
}));

vi.mock('@/app/composables/use-workspace-navigation-actions', () => ({
  useWorkspaceNavigationActions: () => ({ navigateToModOverview: vi.fn() }),
}));

vi.mock('@/app/composables/use-workspace-mod-creation', async () => {
  const { ref } = await import('vue');
  return {
    useWorkspaceModCreation: () => ({
      beginCreateMod: vi.fn(),
      destinationText: ref('D:\\mods'),
      saving: ref(false),
      submitCreateMod: vi.fn(),
      template: ref({ id: '', name: '', version: '', gameVersion: '' }),
      visible: ref(false),
    }),
  };
});

let wrapper: VueWrapper | null = null;

beforeEach(() => setActivePinia(createPinia()));

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe('OverviewPage external Mod opening failures', () => {
  it('lists every counted category and the game path setting for a standalone project', () => {
    const modRoot = 'M:/mods/test';
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot, displayName: 'Example', version: '', status: 'ready' });
    const manifest = sessionUpdateFixture('current', modRoot).content.manifest;
    manifest.tableEntitySummaries.shipSystems = 2;
    manifest.entitySummaries.skins = 3;
    manifest.entitySummaries.variants = 4;
    useProjectStore().registerProjectManifest(manifest);
    workspace.activateModOverview(modRoot);
    wrapper = mount(WorkspaceModOverview);
    const cards = wrapper.findAll('.mod-overview-card');
    expect(cards[0]!.get('strong').text()).toBe('2');
    expect.soft(cards[0]!.get('p').text()).toContain('战术系统');
    expect(cards[1]!.get('strong').text()).toBe('7');
    expect.soft(cards[1]!.get('p').text().split('、')).toEqual(['舰船皮肤', '装配', '势力', '战役']);
    expect(cards[3]!.get('strong').text()).toBe('不可用');
    expect(cards[3]!.text()).toContain('Starsector 安装路径');
  });

  it.each([0, 1])('shows %s actual Mod cards and the exact count while Core is loaded', async (count) => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'D:/game/starsector-core', displayName: 'Core', version: '', status: 'ready' });
    workspace.setGameOverview({
      starsectorRoot: 'D:/game',
      modsDir: 'D:/game/mods',
      coreAvailable: true,
      warnings: [],
      mods: count
        ? [{ modRoot: 'D:/game/mods/example', id: 'example', name: 'Example', version: '1', description: '', hasModInfo: true }]
        : [],
    });
    wrapper = mount(OverviewPage, {
      global: { stubs: { 'n-button': nButton, 'n-input': true, 'n-modal': true } },
    });
    expect(wrapper.get('.overview-header').text()).toContain(`发现 ${count} 个 Mod`);
    expect(wrapper.get('.game-overview-summary').text()).toContain('原版数据可用');
    expect(wrapper.findAll('.overview-mod-card')).toHaveLength(count);
    if (count) expect(wrapper.get('.mod-card-header-value').text()).toBe('Example');
    else {
      const empty = wrapper.get('.game-overview-empty');
      expect(empty.get('h2').text()).toMatch(/未找到.*Mod/);
      expect(empty.get('p').text()).toMatch(/mods.*mod_info\.json/);
      await empty
        .findAll('button')
        .find((item) => item.text() === '刷新工作区')!
        .trigger('click');
      expect(wrapper.emitted('refresh-workspace')).toHaveLength(1);
      expect(wrapper.emitted('load-mod')).toBeUndefined();
    }
    expect(workspace.mods.get('D:/game/starsector-core')?.status).toBe('ready');
  });
  it('keeps discovery, a failed open, loading and actual readiness distinct on the same card', async () => {
    const workspace = useWorkspaceStore();
    const modRoot = 'D:/game/mods/bad';
    workspace.setGameOverview({
      starsectorRoot: 'D:/game',
      modsDir: 'D:/game/mods',
      coreAvailable: true,
      warnings: [],
      mods: [{ modRoot, id: 'bad', name: 'Example', version: '1', description: '', hasModInfo: true }],
    });
    wrapper = mount(OverviewPage, { global: { stubs: { 'n-button': nButton, 'n-input': true, 'n-modal': true } } });
    const card = wrapper.get('.overview-mod-card');
    const header = wrapper.get('.overview-header');
    workspace.setModOpeningFailure({
      modRoot,
      file: null,
      message: '势力条目缺少 ID',
      diagnostic: { code: 'faction.id_missing', message: 'missing faction id', location: null },
    });
    await wrapper.vm.$nextTick();
    expect(header.text()).toMatch(/发现 1 个 Mod.*1 个 Mod 打开失败/);
    expect(header.text()).not.toContain('可用');
    expect(card.get('.mod-card-status.error').text()).toBe('读取失败');
    await card.get('button').trigger('click');
    expect(wrapper.emitted('load-mod')).toEqual([[modRoot]]);
    workspace.registerMod({ modRoot, displayName: 'Example', version: '1', status: 'loading' });
    await wrapper.vm.$nextTick();
    expect(card.get('.mod-card-status.loading').text()).toBe('加载中');
    workspace.updateModStatus(modRoot, 'ready');
    workspace.clearModOpeningFailure(modRoot);
    await wrapper.vm.$nextTick();
    expect(card.get('.mod-card-status.ready').text()).toBe('已加载');
    expect(header.text()).not.toContain('打开失败');
  });
  it('counts visible workspace entries without treating a loading card or Core as an opened Mod', () => {
    const workspace = useWorkspaceStore();
    workspace.registerMod({ modRoot: 'M:/one', displayName: 'One', version: '1', status: 'loading' });
    workspace.registerMod({ modRoot: 'D:/game/starsector-core', displayName: 'Core', version: '', status: 'ready' });
    wrapper = mount(OverviewPage, { global: { stubs: { 'n-button': nButton, 'n-input': true, 'n-modal': true } } });
    expect(wrapper.findAll('.overview-mod-card')).toHaveLength(2);
    expect(wrapper.get('.overview-header').text()).toContain('2 个项目');
    expect(wrapper.get('.overview-header').text()).not.toContain('2 个 Mod 已打开');
  });
  it.each([false, true])('dismisses notices until the next detection with game overview %s', async (game) => {
    const workspace = useWorkspaceStore();
    const failure: ModOpeningFailure = {
      diagnostic: { code: 'parse.csv', message: 'raw CSV detail', location: null },
      modRoot: 'D:\\mods\\broken',
      message: '解析 CSV 失败',
      file: { path: 'D:\\mods\\broken\\data.csv', line: 3 },
    };
    workspace.setModOpeningFailure(failure);
    const warning: GameScanWarning = {
      code: 'scan.mods_missing',
      message: 'Missing mods',
      path: 'D:/game/mods',
      location: null,
      editTarget: null,
    };
    const overview: GameOverviewData = {
      starsectorRoot: 'D:/game',
      modsDir: 'D:/game/mods',
      coreAvailable: true,
      mods: [],
      warnings: [warning],
    };
    if (game) workspace.setGameOverview(overview);

    wrapper = mount(OverviewPage, {
      global: {
        stubs: {
          LoadedModsPanel: true,
          'n-button': nButton,
          'n-input': true,
          'n-modal': true,
        },
      },
    });

    if (game) expect(wrapper.get('.overview-header').text()).toContain('发现 0 个 Mod');
    expect(wrapper.get('.overview-header').text()).toContain('1 个 Mod 打开失败');
    expect(wrapper.get('.mod-opening-failure-item').text()).toContain('解析 CSV 失败');
    const buttons = wrapper.findAll('button').map((button) => button.text());
    expect(buttons).toContain('打开文件');
    expect(buttons).toContain('关闭提示');
    await wrapper.get('.mod-opening-failure-item button').trigger('click');
    expect(open).toHaveBeenCalled();
    workspace.setModOpeningFailure({ ...failure, modRoot: 'D:/mods/other' });
    await wrapper.vm.$nextTick();
    await wrapper.get('.mod-opening-failure-item').findAll('button')[1]!.trigger('click');
    expect(wrapper.findAll('.mod-opening-failure-item')).toHaveLength(1);
    if (!game) expect(wrapper.get('.overview-header').text()).toContain('1 个 Mod 打开失败');
    await wrapper.get('.mod-opening-failure-item').findAll('button')[1]!.trigger('click');
    expect(wrapper.find('.mod-opening-failure-list').exists()).toBe(false);
    if (game) {
      workspace.setGameOverview({ ...overview, warnings: [warning, { ...warning, message: 'Another warning' }] });
      await wrapper.vm.$nextTick();
      await wrapper.get('.game-warning-item button').trigger('click');
      expect(wrapper.findAll('.game-warning-item')).toHaveLength(1);
      expect(workspace.toPersistedState().gameWarnings.map((item) => item.message)).toEqual(['Another warning']);
      await wrapper.get('.game-warning-item button').trigger('click');
      expect(wrapper.find('.game-warning-list').exists()).toBe(false);
      workspace.setGameOverview({ ...overview, warnings: [{ ...warning }] });
      await wrapper.vm.$nextTick();
      expect(wrapper.findAll('.game-warning-item')).toHaveLength(1);
    } else {
      expect(wrapper.find('.overview-header').exists()).toBe(false);
      expect(wrapper.get('.overview-empty-state').text()).toContain('打开目录');
    }
    workspace.setModOpeningFailure(failure);
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.mod-opening-failure-item')).toHaveLength(1);
  });
});
