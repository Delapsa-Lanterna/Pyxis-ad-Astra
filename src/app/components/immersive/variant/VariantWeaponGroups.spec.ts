import { dialogText, selectDialogOption } from '@/test/unit/dialog-text';
import type { AppFeedback } from '@/shared/types';
import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { h, ref, shallowRef } from 'vue';
import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { projectVariantPanel } from '@/domain/immersive/variant/variant-panel';
import { jointObject } from '@/domain/joint-edit';
import type { JointValue, RowData } from '@/shared/types';
import type { useImmersiveVariantEditor } from '@/app/composables/immersive-editor/variant/use-immersive-variant-editor';
import VariantWeaponGroups from './VariantWeaponGroups.vue';
const feedback = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), choose: vi.fn<AppFeedback['choose']>() }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => feedback }));
const media = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('@/app/composables/use-resource-media-registry', () => ({
  useResourceMediaRegistry: () => ({ replaceCollection: media.replace, dataUrl: () => '' }),
}));
afterEach(() => vi.clearAllMocks());
function harness(systemSlot = false, groups?: RowData[]) {
  const snapshot = variantJointFixture(),
    values = shallowRef<Record<string, JointValue>>({ variant: snapshot.records.find((record) => record.key === 'variant')!.value });
  if (groups) values.value.variant = { state: 'present', value: { ...jointObject(values.value.variant), weaponGroups: groups } };
  const editSystemSlots = ref(false);
  if (systemSlot) snapshot.hull!.slots[1] = { id: 'WS2', type: 'SYSTEM', mount: 'TURRET', size: 'SMALL', locations: [0, 0] };
  const snapshotRef = shallowRef(snapshot);
  const inputs = createFieldInputs(ref('variant'));
  const applyVariantAction = vi.fn((key: string, transform: (data: Readonly<RowData>) => RowData) => {
    values.value = { ...values.value, [key]: { state: 'present', value: transform(jointObject(values.value[key])) } };
  });
  const vm = {
    snapshot: snapshotRef,
    joint: { draftValue: values, currentTarget: ref(snapshot.root) },
    applyVariantAction,
  } as unknown as ReturnType<typeof useImmersiveVariantEditor>;
  const wrapper = mount(
    {
      setup() {
        provideFieldInputs(inputs);
        return () =>
          h(VariantWeaponGroups, {
            recordKey: 'variant',
            variant: projectVariantPanel(snapshot, values.value).variants[0]!,
            vm,
            editSystemSlots: editSystemSlots.value,
          });
      },
    },
    { global: { stubs: { ImmersiveText: { props: ['text'], template: '<span>{{text}}</span>' } } } },
  );
  return {
    wrapper,
    inputs,
    applyVariantAction,
    values,
    vm,
    snapshotRef,
    editSystemSlots,
    group: wrapper.findComponent(VariantWeaponGroups),
  };
}
describe('variant weapon group confirmation', () => {
  it('protects SYSTEM group membership from a shift assignment until editing is enabled', async () => {
    const own = harness(true);
    onTestFinished(() => own.wrapper.unmount());
    expect(own.wrapper.findAll('.variant-group-weapon-row')).toHaveLength(1);
    await own.wrapper.findAll('[role=radio]')[6]!.trigger('click', { shiftKey: true });
    await own.inputs.commit();
    const groups = jointObject(own.values.value.variant).weaponGroups as RowData[];
    expect(groups[0]!.weapons).toEqual({ WS2: 'chaingun' });
    expect(groups[6]!.weapons).toEqual({ WS1: 'chaingun' });
    own.editSystemSlots.value = true;
    await flushPromises();
    expect(own.wrapper.findAll('.variant-group-weapon-row')).toHaveLength(2);
  });
  it.each(['local', 'current', null])('applies only the selected conflict result: %s', async (handling) => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[role=checkbox]').trigger('click');
    own.values.value = { variant: { state: 'present', value: { ...jointObject(own.values.value.variant), weaponGroups: [] } } };
    let changedBeforeDecision = false;
    feedback.choose.mockImplementationOnce(async (options) => {
      await selectDialogOption(options, '采用哪份分组', handling ?? 'current');
      changedBeforeDecision = own.applyVariantAction.mock.calls.length !== 0;
      return handling ? 'apply' : null;
    });
    await own.wrapper.findAll('.variant-group-actions button')[0]!.trigger('click');
    await flushPromises();
    const options = feedback.choose.mock.lastCall![0];
    expect(options.choices.map((choice) => choice.label)).toEqual(['应用选择']);
    expect(dialogText(options)).toContain('对比打开前后的武器组');
    expect(dialogText(options)).toContain(handling === 'local' ? '替换装配中的武器组' : '放弃本次调整');
    expect(feedback.error).not.toHaveBeenCalled();
    expect(changedBeforeDecision).toBe(false);
    expect(own.applyVariantAction).toHaveBeenCalledTimes(handling === 'local' ? 1 : 0);
    if (handling !== 'local') expect(own.inputs.dirty.value).toBe(handling === null);
    else expect((jointObject(own.values.value.variant).weaponGroups as RowData[])[0]!.autofire).toBe(true);
    expect(own.group.emitted('close')?.length ?? 0).toBe(handling ? 1 : 0);
    own.wrapper.unmount();
  });
  it('registers available frame and toggle media together while keeping fallback controls usable', async () => {
    const own = harness();
    for (const key of ['toggle20_on', 'toggle20_off', 'ui_border1_top_left'])
      own.vm.snapshot.value!.referenceSettings.resources[key] = {
        source: 'core',
        ownerKind: 'ship',
        ownerId: 'refit-ui',
        relPath: key + '.png',
        key,
      };
    own.snapshotRef.value = {
      ...own.vm.snapshot.value!,
      referenceSettings: {
        ...own.vm.snapshot.value!.referenceSettings,
        resources: { ...own.vm.snapshot.value!.referenceSettings.resources },
      },
    };
    await flushPromises();
    expect(media.replace).toHaveBeenLastCalledWith(own.vm.joint.currentTarget.value!.sessionId, 'weapon-groups', [
      expect.objectContaining({ key: 'toggle20_on' }),
      expect.objectContaining({ key: 'toggle20_off' }),
      expect.objectContaining({ key: 'ui_border1_top_left' }),
    ]);
    expect(own.wrapper.find('.immersive-game-frame').classes()).not.toContain('textured');
    expect(own.wrapper.find('[role=checkbox]').classes()).toContain('fallback');
    expect(own.wrapper.find('.variant-group-resource-note').exists()).toBe(false);
    own.wrapper.unmount();
  });
  it('keeps edits in the input owner and cancels without a history action', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[role=checkbox]').trigger('click');
    expect(own.inputs.dirty.value).toBe(true);
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    await own.wrapper.findAll('.variant-group-actions button')[1]!.trigger('click');
    expect(own.inputs.dirty.value).toBe(false);
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    own.wrapper.unmount();
  });
  it('submits one combined action when saving active adjustments', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[role=checkbox]').trigger('click');
    await own.inputs.commit();
    expect(own.applyVariantAction).toHaveBeenCalledTimes(1);
    const groups = jointObject(own.values.value.variant).weaponGroups as RowData[];
    expect(groups).toHaveLength(7);
    expect(groups[0]!.autofire).toBe(true);
    expect(own.group.emitted('close')).toHaveLength(1);
    own.wrapper.unmount();
  });
  it('rejects a changed grouping baseline and preserves local adjustments', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[role=checkbox]').trigger('click');
    own.values.value = { variant: { state: 'present', value: { ...jointObject(own.values.value.variant), weaponGroups: [] } } };
    await expect(own.inputs.commit()).rejects.toThrow('装配中的武器组已更改');
    expect(own.inputs.dirty.value).toBe(true);
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    own.wrapper.unmount();
  });
  it('registers exactly one action on explicit confirmation', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('[role=checkbox]').trigger('click');
    await own.wrapper.findAll('.variant-group-actions button')[0]!.trigger('click');
    await flushPromises();
    expect(own.applyVariantAction).toHaveBeenCalledTimes(1);
    expect(own.group.emitted('close')).toHaveLength(1);
    own.wrapper.unmount();
  });
  it('shows seven square columns, all fitted weapons, empty modes and three flux values', async () => {
    const own = harness();
    await flushPromises();
    expect(own.wrapper.findAll('[role=checkbox]')).toHaveLength(7);
    expect(own.wrapper.findAll('[role=radio]')).toHaveLength(14);
    expect(own.wrapper.findAll('.variant-group-summary-row')).toHaveLength(7);
    expect(own.wrapper.findAll('.variant-group-summary-row')[6]!.text()).toContain('---');
    expect(own.wrapper.find('.variant-group-budget').text()).toContain('护盾幅能/秒400');
    expect(own.wrapper.find('.variant-weapon-groups').attributes('style')).toContain('461px');
    await own.wrapper.findAll('.variant-group-actions button')[0]!.trigger('click');
    await flushPromises();
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    own.wrapper.unmount();
  });
  it('checks and highlights only the last assignment and counts its flux once', async () => {
    const groups: RowData[] = [
      { mode: 'LINKED', weapons: { WS2: 'earlier' }, custom: 'keep' },
      { mode: 'ALTERNATING', weapons: { WS2: 'chaingun' } },
    ];
    const own = harness(false, groups);
    onTestFinished(() => own.wrapper.unmount());
    await flushPromises();
    const rows = own.wrapper.findAll('.variant-group-summary-row');
    const checked = own.wrapper.findAll('[role=radio][aria-checked=true]');
    expect(checked).toHaveLength(1);
    expect(checked[0]!.attributes('aria-label')).toContain('第2组');
    expect(rows[0]!.classes()).toContain('empty');
    expect(rows[1]!.text()).toContain('交替');
    expect(rows[1]!.text()).toContain('400');
    await rows[0]!.trigger('mouseenter');
    expect(own.wrapper.findAll('.variant-group-weapon-row.highlighted')).toHaveLength(0);
    await rows[0]!.trigger('click');
    expect(own.inputs.dirty.value).toBe(false);
    await rows[1]!.trigger('mouseenter');
    expect(own.wrapper.findAll('.variant-group-weapon-row.highlighted')).toHaveLength(1);
    await own.inputs.commit();
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    expect(jointObject(own.values.value.variant).weaponGroups).toEqual(groups);
  });
  it('moves a Shift batch into group seven and commits all memberships together', async () => {
    const own = harness();
    await flushPromises();
    const row = own.wrapper.find('.variant-group-weapon-row');
    await row.trigger('mouseenter', { shiftKey: true });
    expect(own.wrapper.findAll('.variant-group-weapon-row.highlighted')).toHaveLength(2);
    await row.findAll('[role=radio]')[6]!.trigger('click', { shiftKey: true });
    expect(own.inputs.dirty.value).toBe(true);
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    const last = own.wrapper.findAll('.variant-group-summary-row')[6]!;
    expect(last.text()).toContain('800');
    await last.trigger('mouseenter');
    expect(own.wrapper.findAll('.variant-group-weapon-row.highlighted')).toHaveLength(2);
    await last.trigger('click');
    expect(last.text()).toContain('交替');
    await own.inputs.commit();
    const groups = jointObject(own.values.value.variant).weaponGroups as RowData[];
    expect(groups[6]).toMatchObject({ mode: 'ALTERNATING', weapons: { WS1: 'chaingun', WS2: 'chaingun' } });
    expect(own.applyVariantAction).toHaveBeenCalledTimes(1);
    own.wrapper.unmount();
  });
  it('keeps empty group clicks equal and cancels active changes with Escape', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.findAll('.variant-group-summary-row')[6]!.trigger('click');
    expect(own.inputs.dirty.value).toBe(false);
    await own.wrapper.find('[role=checkbox]').trigger('click');
    await own.wrapper.find('[role=dialog]').trigger('keydown', { key: 'Escape' });
    expect(own.inputs.dirty.value).toBe(false);
    expect(own.applyVariantAction).not.toHaveBeenCalled();
    expect(own.group.emitted('close')).toHaveLength(1);
    own.wrapper.unmount();
  });
});
