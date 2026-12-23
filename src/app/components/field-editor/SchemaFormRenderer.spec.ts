import SchemaValueInput from '@/app/components/field-editor/SchemaValueInput.vue';
import SchemaFieldRenderer from '@/app/components/field-editor/SchemaFieldRenderer.vue';
import type { AppFeedback } from '@/shared/types';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import type { RowData } from '@/shared/types';
import type { FileSchema } from '@/domain/schema/schema.types';
import { NCollapse, NCollapseItem } from 'naive-ui/es/collapse';
import SchemaFormRenderer from './SchemaFormRenderer.vue';
import { createPinia, setActivePinia } from 'pinia';
import { vi } from 'vitest';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { editorUiStubs } from '@/test/unit/ui-stubs';

vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ choose: vi.fn<AppFeedback['choose']>() }) }));

const schema: FileSchema = {
  $schema: 'pyxis-ad-astra/field-schema/v1',
  id: 'fixture',
  sections: [
    { id: 'main', label: '主要', fields: [{ key: 'name', type: 'string', label: '名称' }] },
    { id: 'extra-section', label: '次要', collapsed: true, fields: [{ key: 'level', type: 'integer', label: '等级' }] },
  ],
};

function mountForm(modelValue: RowData, allowExtraFields?: boolean) {
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  return mount(SchemaFormRenderer, {
    attachTo: document.body,
    props: { schema: { ...schema, allowExtraFields }, modelValue },
    global: {
      components: { NCollapse, NCollapseItem },
      stubs: {
        SchemaFieldRenderer: {
          name: 'SchemaFieldRenderer',
          props: ['field', 'value'],
          emits: ['update'],
          template: '<div class="field-stub" @click="$emit(\'update\', $event)" />',
        },
        SchemaValueInput: {
          name: 'SchemaValueInput',
          props: ['field', 'value'],
          emits: ['update'],
          template: '<div class="json-stub" />',
        },
      },
    },
  });
}

enableAutoUnmount(afterEach);

describe('SchemaFormRenderer', () => {
  it('reveals nested unmounted groups, focuses their field and preserves raw input on repeated navigation', async () => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
    const scroll = vi.fn();
    const previousScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
    const form = mount(SchemaFormRenderer, {
      attachTo: document.body,
      props: {
        schema: {
          ...schema,
          sections: [
            {
              id: 'groups',
              label: 'Groups',
              collapsed: true,
              fields: [
                {
                  key: 'groups',
                  label: 'Groups',
                  type: 'array',
                  presentation: 'groups',
                  item: {
                    key: 'group',
                    label: 'Group',
                    type: 'object',
                    nested: [{ key: 'name', label: 'Name', type: 'string' }],
                  },
                },
              ],
            },
          ],
        },
        modelValue: { groups: [{ name: 'kept' }] },
      },
      global: { components: editorUiStubs },
    });
    try {
      expect(form.find('input').exists()).toBe(false);
      const issue = { code: 'fixture.invalid', severity: 'error' as const, path: 'groups[0]["name"]', message: 'Invalid' };
      await form.vm.locate(issue, form.element as HTMLElement, () => true);
      const input = form.get('input');
      expect(document.activeElement).toBe(input.element);
      input.element.value = 'raw text';
      await input.trigger('input');
      await form.vm.locate(issue, form.element as HTMLElement, () => true);
      expect(form.get('input').element).toBe(input.element);
      expect(input.element.value).toBe('raw text');
      expect(form.emitted('update:modelValue')).toBeUndefined();
      expect(scroll).toHaveBeenCalledTimes(2);
      input.element.blur();
      await form.vm.locate(issue, form.element as HTMLElement, () => false);
      expect(document.activeElement).not.toBe(input.element);
    } finally {
      form.unmount();
      if (previousScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previousScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });
  it.each([undefined, false, true])('uses only the declaration %s to show an empty or populated extra section', async (allowed) => {
    const form = mountForm({}, allowed);
    expect(form.find('.json-stub').exists()).toBe(allowed === true);
    await form.setProps({ modelValue: { name: 'kept', custom: null } });
    expect(form.find('.json-stub').exists()).toBe(allowed === true);
    form.findComponent(SchemaFieldRenderer).vm.$emit('update', { kind: 'set', value: 'updated' });
    await nextTick();
    expect(form.emitted('update:modelValue')?.at(-1)).toEqual([{ name: 'updated', custom: null }]);
  });
  it('filters by name, key and modified values without replacing mounted fields or losing expansion', async () => {
    const form = mountForm({ name: 'changed', level: 2 }, true);
    const name = form.get('.field-stub').element;
    await form.setProps({ search: ' LEVel ' });
    const groups = form.findAll('.schema-section');
    expect(groups.map((group) => group.isVisible())).toEqual([false, true, false]);
    expect(groups[1]!.classes()).toContain('n-collapse-item--active');
    await form.setProps({ search: '名称' });
    expect(groups.map((group) => group.isVisible())).toEqual([true, false, false]);
    await form.setProps({ search: '', modifiedFrom: { name: 'initial', level: 2 } });
    expect(groups.map((group) => group.isVisible())).toEqual([true, false, false]);
    await form.setProps({ search: '等级' });
    expect(form.get('[role="status"]').text()).toContain('0');
    await form.setProps({ search: '', modifiedFrom: undefined });
    expect(groups[1]!.classes()).not.toContain('n-collapse-item--active');
    expect(form.get('.field-stub').element).toBe(name);
    expect(form.emitted('update:modelValue')).toBeUndefined();
  });
  it('mounts fields when their section first opens and retains them after closing', async () => {
    const form = mountForm({ name: 'a', level: 1 });
    expect(form.findAll('.schema-section')).toHaveLength(2);
    expect(form.findAll('.field-stub')).toHaveLength(1);
    await form.findAll('.n-collapse-item__header-main')[1]!.trigger('click');
    expect(form.findAll('.field-stub')).toHaveLength(2);
    const field = form.findAll('.field-stub')[1]!.element;
    await form.findAll('.n-collapse-item__header-main')[1]!.trigger('click');
    expect(form.findAll('.field-stub')[1]!.element).toBe(field);
    expect(form.find('.json-stub').exists()).toBe(false);
  });

  it('toggles section collapse on header clicks', async () => {
    const form = mountForm({});
    const headers = form.findAll('.n-collapse-item__header-main');
    expect(form.findAll('.n-collapse-item')[1]!.classes()).not.toContain('n-collapse-item--active');
    await headers[1]!.trigger('click');
    expect(form.findAll('.n-collapse-item')[1]!.classes()).toContain('n-collapse-item--active');
    await headers[1]!.trigger('click');
    expect(form.findAll('.n-collapse-item')[1]!.classes()).not.toContain('n-collapse-item--active');
  });

  it('writes field updates back into the model with dotted paths', async () => {
    const form = mountForm({ name: 'a' });
    const fields = form.findAllComponents(SchemaFieldRenderer);
    fields[0]!.vm.$emit('update', { kind: 'set', value: 'renamed' });
    await nextTick();
    expect(form.emitted('update:modelValue')?.at(-1)).toEqual([{ name: 'renamed' }]);
  });

  it('renders extra keys through the JSON editor and writes them back', async () => {
    const form = mountForm({ name: 'a', bonus: 5 }, true);
    const json = form.findComponent(SchemaValueInput);
    expect(json.exists()).toBe(true);
    expect(json.props('value')).toEqual({ bonus: 5 });
    expect(json.props('field').reservedKeys).toEqual(['name', 'level']);

    json.vm.$emit('update', { kind: 'set', value: { bonus: 7 } });
    await nextTick();
    expect(form.emitted('update:modelValue')?.at(-1)).toEqual([{ name: 'a', bonus: 7 }]);
  });

  it('projects underscore-prefixed business fields into the extra editor', () => {
    const form = mountForm({ name: 'a', _rowKey: 'business', nested: { _slot: 'weapon' } }, true);
    expect(form.findComponent(SchemaValueInput).props('value')).toEqual({
      _rowKey: 'business',
      nested: { _slot: 'weapon' },
    });
  });
});
