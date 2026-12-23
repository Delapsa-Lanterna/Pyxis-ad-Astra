vi.mock('@/orchestrators/project-sync.orchestrator', async () => ({ ...(await import('@/test/unit/project-changes')) }));
import { mount, flushPromises } from '@vue/test-utils';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { weaponJointFixture } from '@/test/fixtures/joint-edit/weapon-joint-edit';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { projectVariantPanel } from '@/domain/immersive/variant/variant-panel';
import { jointObject } from '@/domain/joint-edit';
import VariantCandidateDetails from './VariantCandidateDetails.vue';
const query = vi.hoisted(() => vi.fn());
vi.mock('@/services/joint-edit.service', () => ({ queryJointCandidate: query }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn() }) }));
vi.mock('@/app/composables/use-resource-media-registry', () => ({
  useResourceMediaRegistry: () => ({ clear: vi.fn(), replaceCollection: vi.fn(), dataUrl: () => '' }),
}));
afterEach(() => vi.clearAllMocks());
describe('module candidate readonly information', () => {
  it('projects only the active comparison without requesting an extra detail', async () => {
    const snapshot = weaponJointFixture();
    query.mockResolvedValue(snapshot);
    const own = mount(VariantCandidateDetails, {
      props: { root: snapshot.root, kind: 'weapons', id: snapshot.root.id },
      global: {
        stubs: {
          ImmersiveText: { props: ['text'], template: '<span>{{text}}</span>' },
          ImmersivePanelRow: { props: ['stat', 'render'], template: '<span>{{stat.label}} {{stat.display}} {{render.mode}}</span>' },
          WeaponImmersivePanel: true,
        },
      },
    });
    try {
      await flushPromises();
      expect(own.find('[aria-label="换装变化"]').exists()).toBe(false);
      await own.setProps({ compareWith: { 装配点数: 5, 武器射程: 650 } });
      const summary = own.get('[aria-label="换装变化"]').text();
      expect(summary).toContain('装配点数 5 → 10 (+5) readonly');
      expect(summary).toContain('武器射程 650 → 450 (-200) readonly');
      await own.setProps({ compareWith: undefined });
      expect(own.find('[aria-label="换装变化"]').exists()).toBe(false);
      expect(query).toHaveBeenCalledOnce();
    } finally {
      own.unmount();
    }
  });
  it('uses the current module draft then reads only the hovered saved candidate', async () => {
    const snapshot = variantJointFixture();
    const values = Object.fromEntries(snapshot.records.map((record) => [record.key, record.value]));
    values.variant = { state: 'present', value: { ...jointObject(values.variant), fluxCapacitors: 10 } };
    query.mockResolvedValue(snapshot);
    const own = mount(VariantCandidateDetails, {
      props: {
        root: snapshot.root,
        kind: 'variants',
        id: 'current',
        currentSnapshot: snapshot,
        currentValues: values,
        currentVariant: projectVariantPanel(snapshot, values).variants[0],
        currentRender: { mode: 'readonly', root: snapshot.root, records: snapshot.records, mediaUrl: () => '' },
      },
      global: {
        stubs: {
          ImmersiveText: { props: ['text'], template: '<span>{{text}}</span>' },
          ShipImmersivePanel: {
            props: ['panel', 'render'],
            template: '<article>{{panel.combat.map(stat => stat.display).join(" ")}} {{render.mode}}</article>',
          },
        },
      },
    });
    await flushPromises();
    expect(query).not.toHaveBeenCalled();
    expect(own.get('article').text()).toContain('13000');
    await own.setProps({ id: 'candidate', currentVariant: undefined });
    await flushPromises();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]).toMatchObject({ kind: 'variant', id: 'candidate' });
    expect(own.get('article').text()).toContain('11800');
    expect(own.get('article').text()).toContain('readonly');
    own.unmount();
  });
});
