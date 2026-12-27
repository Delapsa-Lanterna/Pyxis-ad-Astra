import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { h, ref, shallowRef } from 'vue';
import { NInput } from 'naive-ui/es/input';
import { NSelect } from 'naive-ui/es/select';
import { NButton } from 'naive-ui/es/button';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import { jointObject } from '@/domain/joint-edit';
import { skinJointFixture } from '@/test/fixtures/joint-edit/skin-joint-edit';
import { shipJointFixture } from '@/test/fixtures/joint-edit/ship-joint-edit';
import { jointFixtureValues } from '@/test/fixtures/joint-edit/joint-record';
import { projectShipPanel } from '@/domain/immersive/ship/ship-panel';
import { projectWeaponPanel } from '@/domain/immersive/weapon/weapon-panel';
import { weaponJointFixture } from '@/test/fixtures/joint-edit/weapon-joint-edit';
import { variantJointFixture } from '@/test/fixtures/joint-edit/variant-joint-edit';
import { projectVariantPanel } from '@/domain/immersive/variant/variant-panel';
import { immersiveDisplayValues } from '@/domain/immersive/source-records';
import { updateImmersiveField, type ImmersiveFieldChange } from '@/domain/immersive/fields';
import ImmersiveFieldPopover from './ImmersiveFieldPopover.vue';
const feedback = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => feedback }));
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture({ theme: 'dark' }));
  vi.clearAllMocks();
});
function harness(id = 'hitpoints', missing = false, skin = false, baseReadonly = false) {
  const snapshot = skin ? skinJointFixture() : shipJointFixture();
  const values = shallowRef(jointFixtureValues(snapshot));
  const active = ref(true);
  if (missing && values.value.csv?.state === 'present') delete (values.value.csv.value as Record<string, unknown>).hitpoints;
  const inputs = createFieldInputs(ref('ship'));
  const stat = projectShipPanel(snapshot, values.value).allStats.find((stat) => stat.id === id)!;
  const wrapper = mount(
    {
      setup() {
        provideFieldInputs(inputs);
        return () =>
          h(ImmersiveFieldPopover, {
            stat,
            snapshot,
            values: values.value,
            active: active.value,
            fieldEditable: (field) => !baseReadonly || field.recordKey === 'skin',
            runtimeContext: { sessionId: 's', modRoot: 'M:/mod' },
            onUpdate: (changes: ImmersiveFieldChange[]) => {
              for (const { field, update } of changes) {
                values.value = updateImmersiveField(
                  values.value,
                  snapshot.records.find((record) => record.key === field.recordKey)!,
                  field,
                  update,
                );
              }
            },
            onClose: () => {
              active.value = false;
            },
          });
      },
    },
    { global: { components: { NInput, NSelect, NButton } } },
  );
  return { wrapper, inputs, values, active };
}
describe('immersive raw field popover', () => {
  it.each([false, true])('shows a retained long in the allocation input (inherited=%s)', async (inherited) => {
    const snapshot = variantJointFixture(),
      record = snapshot.records.find((item) => item.key === 'variant')!;
    const exact = { kind: 'integer' as const, value: '9223372036854775807' };
    const value = Number(exact.value);
    const local = { ...jointObject(record.value) };
    if (inherited) {
      delete local.fluxVents;
      record.composition = {
        replace: false,
        excluded: [],
        layers: [
          { data: { fluxVents: value }, source: { ...record.source!, source: 'core' }, version: record.sourceVersion!, replace: false },
        ],
      };
      snapshot.variants.variant!.fluxNumbers = { fluxVents: exact };
    } else {
      local.fluxVents = value;
      record.document!.content = { kind: 'object', value: [['fluxVents', exact]] };
    }
    record.value = { state: 'present', value: local };
    const values = jointFixtureValues(snapshot);
    const stat = projectVariantPanel(snapshot, immersiveDisplayValues(snapshot, values)).variants[0]!.fields[3]!;
    const inputs = createFieldInputs(ref('variant'));
    const onUpdate = vi.fn();
    const wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(ImmersiveFieldPopover, {
              stat,
              snapshot,
              values,
              active: true,
              runtimeContext: { sessionId: 's', modRoot: 'M:/mod' },
              onUpdate,
            });
        },
      },
      { global: { components: { NInput, NSelect, NButton } } },
    );
    try {
      const input = wrapper.get<HTMLInputElement>('input');
      expect(inherited ? input.element.placeholder : input.element.value).toBe(exact.value);
      await inputs.commit();
      expect(onUpdate).not.toHaveBeenCalled();
      await input.setValue('9223372036854775806');
      await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
      await input.setValue('8');
      await inputs.commit();
      expect(onUpdate).toHaveBeenCalledWith([expect.objectContaining({ update: { kind: 'set', value: 8 } })]);
    } finally {
      wrapper.unmount();
      inputs.release();
    }
  });
  it('uses the declared integer rule and preserves the OP original through one input batch', async () => {
    const snapshot = weaponJointFixture(),
      values = shallowRef(jointFixtureValues(snapshot));
    const stat = projectWeaponPanel(snapshot, values.value).allStats.find((stat) => stat.id === 'OPs')!;
    const inputs = createFieldInputs(ref('op-fixture'));
    const wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(ImmersiveFieldPopover, {
              stat,
              snapshot,
              values: values.value,
              active: true,
              runtimeContext: { sessionId: 's', modRoot: 'M:/mod' },
              onUpdate: (changes: ImmersiveFieldChange[]) => {
                for (const { field, update } of changes)
                  values.value = updateImmersiveField(
                    values.value,
                    snapshot.records.find((record) => record.key === field.recordKey)!,
                    field,
                    update,
                  );
              },
            });
        },
      },
      { global: { components: { NInput, NSelect, NButton } } },
    );
    try {
      await flushPromises();
      await wrapper.get('input').setValue('1.5');
      await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
      expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('1.5');
      expect(jointObject(values.value.csv).OPs).not.toBe('1.5');
      await wrapper.get('input').setValue('2e2');
      await inputs.commit();
      expect(jointObject(values.value.csv).OPs).toBe('2e2');
    } finally {
      wrapper.unmount();
      inputs.release();
    }
  });
  it('keeps inherited values unchanged on inspection and edits the Mod skin beside a readonly base', async () => {
    const own = harness('max speed', false, true, true);
    await flushPromises();
    const fields = own.wrapper.findAll('input');
    expect(fields).toHaveLength(2);
    expect(fields[0]!.element.disabled).toBe(true);
    expect(fields[1]!.element.disabled).toBe(false);
    expect(own.inputs.dirty.value).toBe(false);
    await own.inputs.commit();
    expect(own.values.value.skin).toMatchObject({ value: { maxSpeed: 180 } });
    await fields[1]!.setValue('');
    await own.inputs.commit();
    expect(jointObject(own.values.value.skin)).not.toHaveProperty('maxSpeed');
    expect(own.values.value['hull-csv']).toMatchObject({ value: { 'max speed': '140' } });
    own.wrapper.unmount();
  });
  it('retains every raw field and applies one complete batch after a later field is corrected', async () => {
    const own = harness('crew');
    await flushPromises();
    const fields = own.wrapper.findAll('input');
    await fields[0]!.setValue('30');
    await fields[1]!.setValue('1e');
    await expect(own.inputs.commit()).rejects.toThrow();
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { 'min crew': '25', 'max crew': '50' } });
    expect(fields[0]!.element.value).toBe('30');
    expect(own.inputs.dirty.value).toBe(true);
    await fields[1]!.setValue('60');
    await own.inputs.commit();
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { 'min crew': '30', 'max crew': '60' } });
    expect(own.inputs.dirty.value).toBe(false);
    own.wrapper.unmount();
  });
  it('cancels the complete pending batch after a validation failure', async () => {
    const own = harness('crew');
    await flushPromises();
    const fields = own.wrapper.findAll('input');
    await fields[0]!.setValue('30');
    await fields[1]!.setValue('1e');
    await expect(own.inputs.commit()).rejects.toThrow();
    await fields[1]!.trigger('keydown', { key: 'Escape' });
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { 'min crew': '25', 'max crew': '50' } });
    expect(own.inputs.dirty.value).toBe(false);
    own.wrapper.unmount();
  });
  it('lets the IME complete a text candidate before Enter submits the field', async () => {
    const own = harness('name');
    await flushPromises();
    await own.wrapper.find('input').setValue('中文舰船');
    await own.wrapper.find('input').trigger('keydown', { key: 'Escape', isComposing: true });
    expect(own.inputs.dirty.value).toBe(true);
    expect(own.active.value).toBe(true);
    await own.wrapper.find('input').trigger('keydown', { key: 'Enter', isComposing: true });
    await flushPromises();
    expect(own.active.value).toBe(true);
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { name: 'Lasher' } });
    await own.wrapper.find('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { name: '中文舰船' } });
    own.wrapper.unmount();
  });
  it('commits a numeric source through the input registry on Enter', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('input').setValue('2000');
    expect(own.inputs.dirty.value).toBe(true);
    await own.wrapper.find('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { hitpoints: '2000' } });
    expect(own.active.value).toBe(false);
    own.wrapper.unmount();
  });
  it('keeps invalid text and reports its source while submission is blocked', async () => {
    const own = harness();
    await flushPromises();
    await own.wrapper.find('input').setValue('1e');
    await own.wrapper.find('input').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(own.wrapper.find('input').element.value).toBe('1e');
    expect(own.values.value.csv).toMatchObject({ state: 'present', value: { hitpoints: '1750' } });
    expect(feedback.error).toHaveBeenCalledOnce();
    expect(own.active.value).toBe(true);
    own.wrapper.unmount();
  });
  it('cancels an explicit missing-field request without publishing a new column value', async () => {
    const own = harness('hitpoints', true);
    await flushPromises();
    expect(own.inputs.dirty.value).toBe(false);
    await own.wrapper.find('input').setValue('500');
    await own.wrapper.find('input').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(own.values.value.csv).toMatchObject({ state: 'present' });
    if (own.values.value.csv?.state === 'present') expect(own.values.value.csv.value).not.toHaveProperty('hitpoints');
    expect(own.inputs.dirty.value).toBe(false);
    own.wrapper.unmount();
  });
  it('edits all description segments and commits multiline original text on Ctrl+Enter', async () => {
    const own = harness('description');
    await flushPromises();
    expect(own.wrapper.findAll('textarea')).toHaveLength(5);
    await own.wrapper.findAll('textarea')[0]!.setValue('第一段\n第二段');
    await own.wrapper.findAll('textarea')[0]!.trigger('keydown', { key: 'Enter', ctrlKey: true });
    await flushPromises();
    expect(own.values.value.description).toMatchObject({
      state: 'present',
      value: { text1: '第一段\n第二段', text2: 'second' },
    });
    own.wrapper.unmount();
  });
});
