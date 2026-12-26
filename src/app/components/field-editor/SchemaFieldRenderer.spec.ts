import type { openCodeEditor } from '@/services/code-editor.service';
import { NInput } from 'naive-ui/es/input';
import { EDIT_MODES } from '@/shared/types';
import { defineComponent } from 'vue';
import SchemaScalarInput from '@/app/components/field-editor/SchemaScalarInput.vue';
import NumberValueInput from '@/shared/ui/NumberValueInput.vue';
import SchemaCollectionInput from '@/app/components/field-editor/SchemaCollectionInput.vue';
import SchemaReferenceInput from '@/app/components/field-editor/SchemaReferenceInput.vue';
import type { AppFeedback } from '@/shared/types';
import { beginSavedWrite } from '@/test/unit/project-changes';
import { createFieldInputs, provideFieldInputs } from '@/shared/runtime/field-inputs';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldSchema, FileSchema } from '@/domain/schema/schema.types';
import { getSchema } from '@/domain/schema/config-schema-registry';
import { initializeSettingsStore, useSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import FieldLabel from '@/shared/ui/FieldLabel.vue';
import type { FieldEditorContext } from '@/domain/field-editor/field-editor-context';
import SchemaFormRenderer from './SchemaFormRenderer.vue';
import SchemaFieldRenderer from './SchemaFieldRenderer.vue';
import { editorUiStubs } from '@/test/unit/ui-stubs';
import { nButton, nSelect, nSwitch } from '@/test/unit/ui-stubs';
import { h, nextTick, ref, shallowRef, watch } from 'vue';
import { createJsonDocument, projectJsonValue } from '@/domain/json-document';
import { composeJson, setCompositionValue } from '@/domain/json-composition';
import { prepareValue } from '@/domain/schema/game-number';
import { useEditTargetDraftSession } from '@/app/composables/use-edit-target-draft-session';
import { applySchemaFieldUpdate, getNestedValue, prepareSchemaAtPath } from '@/domain/schema/schema-values';
import type { RowData, JsonValue, JsonComposition } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  openCode: vi.fn<typeof openCodeEditor>(async () => []),
  notice: vi.fn(),
  queryImages: vi.fn(async () => [
    {
      origin: 'mod',
      options: [{ label: 'sample.png', value: 'graphics/backgrounds/sample.png', origin: 'mod', resourceRef: null, description: null }],
    },
  ]),
  queryCoreFields: vi.fn(async () => ({})),
  queryCoreGraphics: vi.fn(async () => ['graphics/one.png', 'graphics/two.png']),
}));
const slotUiStubs = { ...editorUiStubs, 'n-select': defineComponent({ extends: nSelect, methods: { focusInput: vi.fn() } }) };
vi.mock('@/services/code-editor.service', () => ({ openCodeEditor: mocks.openCode }));
vi.mock('@/services/source-catalog.service', () => ({ queryImageSourceOptions: mocks.queryImages }));

vi.mock('@/services/core-assets.service', () => ({
  queryCoreFields: mocks.queryCoreFields,
  queryCoreGraphics: mocks.queryCoreGraphics,
}));

vi.mock('@/services/app-log.service', () => ({
  recordLogBestEffort: vi.fn(),
}));

vi.mock('@/app/composables/use-app-feedback', () => ({
  useAppFeedback: () => ({
    success: vi.fn(),
    info: mocks.notice,
    warning: vi.fn(),
    error: vi.fn(),
    confirmDanger: vi.fn<AppFeedback['confirmDanger']>(),
    confirmWarning: vi.fn<AppFeedback['confirmWarning']>(),
    choose: vi.fn(async () => null),
  }),
}));

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

function fieldFixture(type: FieldSchema['type'], extra: Partial<FieldSchema> = {}): FieldSchema {
  return { key: 'field', type, label: 'Field', ...extra };
}

function mountField(field: FieldSchema, value: unknown, props: Record<string, unknown> = {}) {
  wrapper = mount(SchemaFieldRenderer, {
    props: { field, value, runtimeContext: null, ...props },
    global: { stubs: editorUiStubs },
  });
  return wrapper!;
}

function mountBoundField(field: FieldSchema, initial: JsonValue | undefined, runtimeContext?: FieldEditorContext) {
  const inputs = createFieldInputs();
  const value = shallowRef(initial);
  const owner = createJsonDocument(null, { value: prepareValue(initial === undefined ? {} : { [field.key]: initial }).value });
  wrapper = mount(
    {
      setup() {
        provideFieldInputs(inputs);
        watch(value, (next) => owner.update(next === undefined ? {} : { [field.key]: next }, (value) => prepareValue(value)), {
          flush: 'sync',
        });
        return () =>
          h(SchemaFieldRenderer, {
            field,
            value: value.value,
            runtimeContext: { sessionId: 'field', modRoot: 'M:/field', ...runtimeContext, document: owner },
            onUpdate: (update) => {
              if (update.fileEdit) {
                owner.apply(update.fileEdit);
                value.value = (owner.projection as RowData)[field.key];
              } else if (update.kind === 'set') value.value = update.value as JsonValue;
              else value.value = undefined;
            },
          });
      },
    },
    { global: { stubs: editorUiStubs }, attachTo: document.body },
  );
  return { inputs, value };
}

describe('SchemaFieldRenderer smart mode', () => {
  it('uses the typed script name without committing the field or navigating ordinary text', async () => {
    const field = fieldFixture('string', { script: true });
    const { value, inputs } = mountBoundField(field, 'example.Initial');
    const input = wrapper!.get('input');
    input.element.value = 'game.Outer$Inner';
    await input.trigger('input');
    await input.trigger('keydown', { key: 'F12' });
    expect(mocks.openCode).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'field',
      modRoot: 'M:/field',
      files: [],
      javaType: 'game.Outer$Inner',
    });
    expect(inputs.dirty.value).toBe(true);
    expect(value.value).toBe('example.Initial');
    await input.trigger('keydown', { key: 'Escape' });
    await input.trigger('keydown', { key: 'F12' });
    expect(mocks.openCode).toHaveBeenLastCalledWith(expect.objectContaining({ javaType: 'example.Initial' }));
    wrapper!.unmount();
    mountBoundField(fieldFixture('string'), 'sample.Other');
    await wrapper!.get('input').trigger('keydown', { key: 'F12' });
    expect(mocks.openCode).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['file.modPlugin', 'modPlugin'],
    ['everyFrameEffect', 'weapon'],
    ['statsScript', 'system'],
    ['aiScript', 'systemAI'],
    ['beamEffect', 'beam'],
    ['onFireEffect', 'onFire'],
    ['onHitEffect', 'onHit'],
  ])('links %s through its own template and emits one existing document edit', async (key, template) => {
    const document = createJsonDocument(null, { value: prepareValue({ [key.split('.').at(-1)!]: 'example.Initial' }).value });
    const context = { sessionId: 's', modRoot: 'M:/mod', document, documentRoot: key.includes('.') ? ['file'] : [] };
    wrapper = mount(SchemaScalarInput, {
      props: { inputKey: key, field: fieldFixture('string', { key, script: true }), value: 'example.Initial', runtimeContext: context },
      global: { components: { NInput }, stubs: { 'n-button': nButton } },
    });
    mocks.openCode.mockResolvedValueOnce([{ path: 'src/demo/Script.java', javaType: 'demo.Script', diagnostic: null }]);
    await wrapper.get('button[aria-label="新建并关联 Java 脚本"]').trigger('click');
    await flushPromises();
    expect(mocks.openCode).toHaveBeenLastCalledWith({
      sessionId: 's',
      modRoot: 'M:/mod',
      files: [],
      script: { template, field: key, previous: 'example.Initial' },
    });
    expect(wrapper.emitted('update')).toEqual([
      [
        expect.objectContaining({
          kind: 'set',
          value: 'demo.Script',
          fileEdit: expect.objectContaining({ kind: 'replace', path: [key.split('.').at(-1)] }),
        }),
      ],
    ]);
  });
  it.each(['same', 'different'])('links after a clean reload of the %s script target', async (identity) => {
    const current = (id: string) => ({
      sessionId: 's',
      modRoot: 'M:/mod',
      sourceContextKey: id,
      document: createJsonDocument(null, { value: prepareValue({ statsScript: 'same.Type' }).value }),
    });
    const field = fieldFixture('string', { key: 'statsScript', script: true });
    wrapper = mount(SchemaScalarInput, {
      props: { inputKey: 'script', field, value: 'same.Type', runtimeContext: current('first') },
      global: { components: { NInput }, stubs: { 'n-button': nButton } },
    });
    let finish!: (result: Awaited<ReturnType<typeof mocks.openCode>>) => void;
    mocks.openCode.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    await wrapper.get('button[aria-label="新建并关联 Java 脚本"]').trigger('click');
    await wrapper.setProps({ runtimeContext: current(identity === 'same' ? 'first' : 'second') });
    finish([{ path: 'src/demo/Script.java', javaType: 'demo.Script', diagnostic: null }]);
    await flushPromises();
    if (identity === 'same') expect(wrapper.emitted('update')).toEqual([[expect.objectContaining({ kind: 'set', value: 'demo.Script' })]]);
    else expect(wrapper.emitted('update')).toBeUndefined();
  });
  it.each(['cancel', 'typing', 'value', 'target', 'dispose'])('preserves the field on %s during script creation', async (reason) => {
    const context = { sessionId: 's', modRoot: 'M:/mod' };
    wrapper = mount(SchemaScalarInput, {
      props: {
        inputKey: 'script',
        field: fieldFixture('string', { key: 'statsScript', script: true }),
        value: 'example.Initial',
        runtimeContext: context,
      },
      global: { components: { NInput }, stubs: { 'n-button': nButton } },
    });
    let finish!: (result: Awaited<ReturnType<typeof mocks.openCode>>) => void;
    mocks.openCode.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    mocks.notice.mockClear();
    const field = wrapper;
    await field.get('button[aria-label="新建并关联 Java 脚本"]').trigger('click');
    if (reason === 'typing') await field.get('input').setValue('manual.Input');
    if (reason === 'value') await field.setProps({ value: 'external.Change' });
    if (reason === 'target') await field.setProps({ runtimeContext: { ...context, sessionId: 's2' } });
    if (reason === 'dispose') {
      field.unmount();
      wrapper = null;
    }
    const before = field.emitted('update')?.length ?? 0;
    finish(reason === 'cancel' ? [] : [{ path: 'src/demo/Script.java', javaType: 'demo.Script', diagnostic: null }]);
    await flushPromises();
    expect(field.emitted('update')?.length ?? 0).toBe(before);
    if (reason === 'cancel') expect(mocks.notice).not.toHaveBeenCalled();
    else expect(mocks.notice).toHaveBeenCalledWith(expect.stringContaining('demo.Script'), { paths: ['src/demo/Script.java'] });
  });

  it.each(['float', 'object', 'array'] as const)('restores an available reference through the accessible %s icon action', async (type) => {
    const value = type === 'float' ? 4 : type === 'object' ? {} : [];
    const inheritedValue = type === 'float' ? 2 : type === 'object' ? { inherited: true } : ['inherited'];
    const apply = vi.fn();
    const field = mountField(fieldFixture(type), value, {
      runtimeContext: {
        sessionId: 'reference-actions',
        modRoot: 'M:/sample',
        composition: {
          local: () => ({ field: value }),
          sources: () => ({
            layers: [
              {
                source: { source: 'reference', root: 'M:/base', path: 'M:/base/file.json', relPath: 'file.json' },
                version: { path: 'M:/base/file.json', fingerprint: 'base' },
                data: { field: inheritedValue },
                replace: false,
              },
            ],
            excluded: [],
            replace: false,
          }),
          apply,
        },
      },
    });
    const action = field.get('button[aria-label="使用引用值"]');
    expect(
      field
        .findAllComponents(nButton)
        .find((button) => button.attributes('aria-label') === '使用引用值')!
        .props('title'),
    ).toBe('使用引用值');
    expect(action.text()).toBe('');
    expect(action.get('svg').attributes('aria-hidden')).toBe('true');
    await action.trigger('click');
    expect(apply).toHaveBeenCalledExactlyOnceWith(['field'], undefined);
  });
  it.each(['excluded', 'replace'])('only offers restoration of an effective local override with %s settings', async (rule) => {
    const local = { field: 120 },
      apply = vi.fn();
    const sources: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/game', path: 'M:/game/file.json', relPath: 'file.json' },
          version: { path: 'M:/game/file.json', fingerprint: 'read' },
          data: { field: 60 },
          replace: rule === 'replace',
        },
      ],
      excluded: rule === 'excluded' ? ['field'] : [],
      replace: false,
    };
    const value = composeJson(local, sources).field;
    const wrapper = mountField(fieldFixture('float'), value, {
      runtimeContext: { sessionId: 'own', modRoot: 'M:/sample', composition: { local: () => local, sources: () => sources, apply } },
    });
    expect(value).toBe(60);
    expect(wrapper.getComponent(NumberValueInput).props()).toMatchObject({ sourceOrigin: '原版', inheritedValue: 60, value: undefined });
    expect(wrapper.get('input').attributes('placeholder')).toBe('60');
    expect(wrapper.find('button[aria-label="使用引用值"]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label="移除字段"]').exists()).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(local).toEqual({ field: 120 });
  });
  it('hides reference restore when no source layer supplies the field', () => {
    const field = mountField(fieldFixture('string'), 'local', {
      runtimeContext: {
        sessionId: 'reference-actions',
        modRoot: 'M:/sample',
        composition: { local: () => ({ field: 'local' }), sources: () => ({ layers: [], excluded: [], replace: false }), apply: vi.fn() },
      },
    });
    expect(field.find('button[aria-label="使用引用值"]').exists()).toBe(false);
  });
  it('shows the source beside the value and restores only an existing local override', async () => {
    const value = 'inherited';
    const field = mountField(fieldFixture('string'), value, {
      runtimeContext: {
        sessionId: 'reference-actions',
        modRoot: 'M:/sample',
        composition: {
          local: () => ({}),
          sources: () => ({
            layers: [
              {
                source: { source: 'core', root: 'M:/core', path: 'M:/core/file.json', relPath: 'file.json' },
                version: { path: 'M:/core/file.json', fingerprint: 'core' },
                data: { field: 'inherited' },
                replace: false,
              },
            ],
            excluded: [],
            replace: false,
          }),
          apply: vi.fn(),
        },
      },
    });
    expect(field.getComponent(SchemaScalarInput).props('origin')).toBe('原版');
    expect(field.find('button[aria-label="使用引用值"]').exists()).toBe(false);
  });
  it('does not render the empty-string action', () => {
    const field = mountField(fieldFixture('string'), 'value', {
      runtimeContext: {
        sessionId: 'reference-actions',
        modRoot: 'M:/sample',
        composition: { local: () => ({ field: 'value' }), sources: () => ({ layers: [], excluded: [], replace: false }), apply: vi.fn() },
      },
    });
    expect(field.text()).not.toContain('设为空值');
  });
  it('puts the inherited image filename and source in the selected value', () => {
    const selectStub = defineComponent({ extends: nSelect, props: { renderLabel: { type: Function, default: undefined } } });
    const field = mount(SchemaFieldRenderer, {
      props: {
        field: fieldFixture('path-image', { imageDirectories: ['graphics/factions'] }),
        value: 'graphics/factions/tactistar.png',
        runtimeContext: {
          sessionId: 'reference-actions',
          modRoot: 'M:/sample',
          composition: {
            local: () => ({}),
            sources: () => ({
              layers: [
                {
                  source: { source: 'core', root: 'M:/core', path: 'M:/core/file.json', relPath: 'file.json' },
                  version: { path: 'M:/core/file.json', fingerprint: 'core' },
                  data: { field: 'graphics/factions/tactistar.png' },
                  replace: false,
                },
              ],
              excluded: [],
              replace: false,
            }),
            apply: vi.fn(),
          },
        },
      },
      global: { stubs: { ...editorUiStubs, 'n-select': selectStub } },
    });
    const renderLabel = field.getComponent(selectStub).props('renderLabel')!;
    const label = renderLabel({ value: 'graphics/factions/tactistar.png', label: 'tactistar.png' });
    expect(label.children[0]?.children).toBe('tactistar.png');
    expect(label.children[1]?.children).toBe('(来自 原版)');
    expect(label.props?.class).toContain('ui-control-between');
  });
  it('keeps task-image candidates empty until the current task identity is available', async () => {
    const field = mountField(fieldFixture('path-image', { pathBase: 'mission', imageDirectories: ['.'] }), '', {
      runtimeContext: { sessionId: 'images', modRoot: 'M:/images' },
    });
    field.getComponent(nSelect).vm.$emit('update:show', true);
    await flushPromises();
    expect(field.getComponent(nSelect).props('options')).toEqual([]);
    expect(mocks.queryImages).not.toHaveBeenCalled();
  });
  it('loads declared image candidates on opening while retaining free manual paths', async () => {
    const mounted = mountBoundField(
      fieldFixture('path-image', { imageDirectories: ['graphics/backgrounds'] }),
      'graphics/custom/current.png',
      { sessionId: 'images', modRoot: 'M:/images' },
    );
    const select = wrapper!.getComponent(nSelect);
    expect(mocks.queryImages).not.toHaveBeenCalled();
    select.vm.$emit('update:show', true);
    await flushPromises();
    expect(mocks.queryImages).toHaveBeenCalledWith('images', ['graphics/backgrounds'], null, expect.any(AbortSignal));
    expect(select.get('optgroup').get('option').element.value).toBe(JSON.stringify('graphics/backgrounds/sample.png'));
    await select.get('select').setValue(JSON.stringify('graphics/backgrounds/sample.png'));
    await flushPromises();
    expect(mounted.value.value).toBe('graphics/backgrounds/sample.png');
    select.vm.$emit('search', 'graphics/custom/manual.png');
    await mounted.inputs.commit();
    expect(mounted.value.value).toBe('graphics/custom/manual.png');
  });
  it.each([{ modules: {} }, { modules: [] }])(
    'uses real module slots and variant reference fields for $modules',
    async ({ modules: initial }) => {
      const field = (await import('@/domain/schema/config-schema-registry'))
        .getSchema('variant')!
        .sections!.flatMap((section) => section.fields)
        .find((field) => field.key === 'modules')!;
      const value = ref<unknown>(initial);
      const query = vi.fn(async (source: string) => [
        {
          origin: 'mod' as const,
          options: (source === 'hull:moduleSlots' ? ['M1', 'M2'] : ['sample_variant']).map((id) => ({
            value: id,
            label: id,
            origin: 'mod' as const,
            resourceRef: null,
            description: null,
          })),
        },
      ]);
      wrapper = mount(
        {
          setup: () => () =>
            h(SchemaFieldRenderer, {
              field,
              value: value.value,
              runtimeContext: { sessionId: 's1', modRoot: 'M:/sample', querySourceOptions: query },
              onUpdate: (update) => {
                if (update.kind === 'set') value.value = update.value as JsonValue;
              },
            }),
        },
        { global: { stubs: slotUiStubs } },
      );
      await flushPromises();
      await wrapper
        .findAll('button')
        .filter((button) => button.text().startsWith('+'))
        .at(-1)!
        .trigger('click');
      expect(value.value).toEqual(initial);
      await wrapper.get('select.field-map-key-editor').setValue(JSON.stringify('M1'));
      await flushPromises();
      expect(value.value).toEqual(Array.isArray(initial) ? [{ M1: '' }] : { M1: '' });
      expect(
        wrapper
          .get('select.field-map-key-editor')
          .findAll('option')
          .map((option) => option.text()),
      ).toEqual(['M1', 'M2']);
      const reference = wrapper.findAllComponents(SchemaReferenceInput)[0]!;
      expect(reference.props('field')).toMatchObject({ type: 'enum', source: 'csv:variants.variantId' });
      expect(query.mock.calls.map(([source]) => source)).toContain('csv:variants.variantId');
      reference.findComponent(slotUiStubs['n-select']).vm.$emit('update:value', 'sample_variant');
      await flushPromises();
      expect(value.value).toEqual(Array.isArray(initial) ? [{ M1: 'sample_variant' }] : { M1: 'sample_variant' });
      await wrapper.get('select.field-map-key-editor').setValue(JSON.stringify('M2'));
      expect(value.value).toEqual(Array.isArray(initial) ? [{ M2: 'sample_variant' }] : { M2: 'sample_variant' });
    },
  );
  it('selects real slot names, adds available slots and reloads the hull catalog', async () => {
    const value = ref({ A: 'gun' });
    const query = vi.fn(async () => [
      {
        origin: 'mod' as const,
        options: ['A', 'B'].map((id) => ({ value: id, label: id, origin: 'mod' as const, resourceRef: null, description: null })),
      },
    ]);
    const context = ref({ sessionId: 's1', modRoot: 'M:/sample', sourceContextKey: 'hull-a', querySourceOptions: query });
    const field = fieldFixture('object', {
      allowExtraFields: true,
      keySchema: { key: 'slot', label: 'Slot', type: 'enum', source: 'hull:weaponSlots' },
      valueSchema: { key: 'weapon', label: 'Weapon', type: 'string' },
    });
    wrapper = mount(
      {
        setup: () => () =>
          h(SchemaFieldRenderer, {
            field,
            value: value.value,
            runtimeContext: context.value,
            onUpdate: (update) => {
              if (update.kind === 'set') value.value = update.value as typeof value.value;
            },
          }),
      },
      { global: { stubs: slotUiStubs } },
    );
    await flushPromises();
    expect(wrapper.find('input.field-map-key-editor').exists()).toBe(false);
    expect(
      wrapper
        .get('select.field-map-key-editor')
        .findAll('option')
        .map((option) => option.text()),
    ).toEqual(['A', 'B']);
    await wrapper.get('select.field-map-key-editor').setValue(JSON.stringify('B'));
    expect(value.value).toEqual({ B: 'gun' });
    await wrapper
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    expect(value.value).toEqual({ B: 'gun' });
    const pending = () => wrapper!.findAllComponents(slotUiStubs['n-select']).find((select) => select.props('value') === null)!;
    expect(
      pending()
        .props('options')!
        .map((option) => option.value),
    ).toEqual(['A']);
    const choosing = pending().element;
    await pending().trigger('keydown', { key: 'Escape', isComposing: true });
    expect(pending().element).toBe(choosing);
    await pending().trigger('keydown', { key: 'Escape' });
    expect(value.value).toEqual({ B: 'gun' });
    await wrapper
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    pending().vm.$emit('update:show', false);
    await flushPromises();
    expect(value.value).toEqual({ B: 'gun' });
    await wrapper
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    context.value = { ...context.value, sourceContextKey: 'hull-b' };
    await flushPromises();
    expect(pending()).toBeUndefined();
    await wrapper
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    await pending().get('select').setValue(JSON.stringify('A'));
    expect(value.value).toEqual({ B: 'gun', A: '' });
    expect(
      wrapper
        .findAll('button')
        .filter((button) => button.text().startsWith('+'))
        .at(-1)!
        .attributes('disabled'),
    ).toBeDefined();
    expect(query).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, false, true])('keeps object expansion permission %s independent of its contents', async (allowed) => {
    const definition = fieldFixture('object', {
      allowExtraFields: allowed,
      nested: [{ key: 'known', label: 'Known', type: 'string' }],
    });
    const { value, inputs } = mountBoundField(definition, { known: 'kept', custom: null });
    const extra = wrapper!.findAll('.schema-section').filter((group) => group.text().includes('额外字段'));
    expect(extra).toHaveLength(allowed === true ? 1 : 0);
    await wrapper!.get('input').setValue('updated');
    await inputs.commit();
    expect(value.value).toEqual({ known: 'updated', custom: null });
    value.value = { known: 'updated' };
    await nextTick();
    expect(wrapper!.findAll('.schema-section')).toHaveLength(allowed === true ? 1 : 0);
    if (allowed) {
      await wrapper!
        .findAll('button')
        .filter((button) => button.text().startsWith('+'))
        .at(-1)!
        .trigger('click');
      expect(value.value).toEqual({ known: 'updated', newField: null });
    }
  });

  it('keeps list-item and nested-object permissions independent of their open parent', async () => {
    const definition = fieldFixture('object', {
      allowExtraFields: true,
      nested: [
        {
          key: 'items',
          label: 'Items',
          type: 'array',
          item: { key: 'item', label: 'Item', type: 'object', nested: [{ key: 'name', label: 'Name', type: 'string' }] },
        },
      ],
    });
    const { value, inputs } = mountBoundField(definition, { items: [{ name: 'kept', ignored: { private: true } }] });
    expect(wrapper!.text()).not.toContain('ignored');
    await wrapper!.get('input').setValue('updated');
    await inputs.commit();
    expect(value.value).toEqual({ items: [{ name: 'updated', ignored: { private: true } }] });
  });
  it.each([
    ['true', undefined, true],
    ['FALSE', undefined, false],
    [undefined, true, true],
    [undefined, false, false],
  ] as const)('shows the game boolean %s with default %s without writing on mount', async (initial, fallback, enabled) => {
    const { value } = mountBoundField(fieldFixture('boolean', { default: fallback }), initial);
    const toggle = wrapper!.getComponent(nSwitch);
    expect(toggle.props('value')).toBe(enabled);
    expect(value.value).toBe(initial);
    toggle.vm.$emit('update:value', !enabled);
    await nextTick();
    expect(value.value).toBe(!enabled);
  });
  it('flushes untouched required inputs for navigation and validates them for saving', async () => {
    const { inputs, value } = mountBoundField(fieldFixture('string', { required: true }), '');
    await inputs.commit();
    await expect(inputs.commit(undefined, true)).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(value.value).toBe('');
    expect(document.activeElement).toBe(wrapper!.get('input').element);
    await wrapper!.get('input').setValue('sample-id');
    await inputs.commit();
    expect(value.value).toBe('sample-id');
  });
  it('edits version components in their declared types', async () => {
    const schema = (await import('@/domain/schema/config-schema-registry')).getSchema('mod-info')!;
    const version = schema.sections!.flatMap((section) => section.fields).find((field) => field.key === 'file.version')!;
    const { value, inputs } = mountBoundField(version, { major: 2, minor: '4a', patch: 1 });
    expect(wrapper!.findAll('textarea')).toHaveLength(0);
    await wrapper!
      .findAll('input')
      .find((input) => input.element.value === '2')!
      .setValue('3');
    await inputs.commit();
    expect(value.value).toEqual({ major: 3, minor: '4a', patch: 1 });
    await wrapper!
      .findAll('input')
      .find((input) => input.element.value === '4a')!
      .setValue('5b');
    await inputs.commit();
    expect(value.value).toEqual({ major: 3, minor: '5b', patch: 1 });
  });
  it('creates valid weapon groups and uses numeric engine-slot names', async () => {
    const { getSchema } = await import('@/domain/schema/config-schema-registry');
    const group = getSchema('variant')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'weaponGroups')!;
    const mounted = mountBoundField(group, []);
    await wrapper!
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    expect(mounted.value.value).toEqual([{ mode: 'LINKED', weapons: {}, autofire: false }]);
    wrapper!.unmount();
    const engines = getSchema('skin')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'engineSlotChanges')!;
    const { value, inputs } = mountBoundField(engines, {});
    await wrapper!
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    await wrapper!
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    expect(value.value).toEqual({ '0': {}, '1': {} });
    await wrapper!.findAll('input.field-map-key-editor')[1]!.setValue('-1');
    await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(value.value).toEqual({ '0': {}, '1': {} });
  });
  it('limits weapon groups to seven and restores adding after removal', async () => {
    const { getSchema } = await import('@/domain/schema/config-schema-registry');
    const group = getSchema('variant')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'weaponGroups')!;
    const { value } = mountBoundField(
      group,
      Array.from({ length: 6 }, () => ({ mode: 'LINKED', weapons: {}, autofire: false })),
    );
    const collection = wrapper!.findAllComponents(SchemaCollectionInput)[0]!;
    const add = () => collection.findAll(':scope > .ui-control-row > button');
    expect(add()).toHaveLength(1);
    await add()[0]!.trigger('click');
    expect(value.value).toHaveLength(7);
    expect(add()).toHaveLength(0);
    await wrapper!.findAll('button.compact-icon-button')[0]!.trigger('click');
    expect(value.value).toHaveLength(6);
    expect(add()).toHaveLength(1);
    await add()[0]!.trigger('click');
    expect(value.value).toHaveLength(7);
    expect(add()).toHaveLength(0);
  });
  it('keeps music file and files in one branch when either input is changed', async () => {
    const schema = (await import('@/domain/schema/config-schema-registry')).getSchema('sounds')!;
    const track = schema.root!.nested![0]!.valueSchema!.item!;
    const { value, inputs } = mountBoundField(track, { source: 'sounds/music', file: 'solo.ogg', volume: 1 });
    const files = wrapper!.findAllComponents(SchemaCollectionInput).find((input) => input.props('field').key === 'files')!;
    await files
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    expect(value.value).toEqual({ source: 'sounds/music', volume: 1, files: [''] });
    const file = wrapper!.findAllComponents(SchemaScalarInput).find((input) => input.props('field').key === 'file')!;
    await file.get('input').setValue('other.ogg');
    await inputs.commit();
    expect(value.value).toEqual({ source: 'sounds/music', volume: 1, file: 'other.ogg' });
  });
  it('limits fallback roles and prepares direct root text with the existing input', async () => {
    const { getSchema } = await import('@/domain/schema/config-schema-registry');
    const roles = getSchema('faction')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'file.shipRoles')!;
    mountBoundField(
      roles.valueSchema!.nested!.find((field) => field.key === 'fallback')!,
      { 'sample.role': 1 },
    );
    expect(wrapper!.findAll('button').filter((button) => button.text().startsWith('+'))).toHaveLength(0);
    wrapper!.unmount();
    const { value, inputs } = mountBoundField(getSchema('strings')!.root!, { existing: { line: '001' } });
    await wrapper!
      .findAll('button')
      .find((button) => button.text() === '+ 根级文本')!
      .trigger('click');
    expect(value.value).toEqual({ existing: { line: '001' }, newField: '' });
    const input = wrapper!.findAll('textarea').at(-1)!;
    await input.setValue('123\n $sample');
    await inputs.commit();
    expect(value.value).toEqual({ existing: { line: '001' }, newField: '123\n $sample' });
  });
  it('edits nested text maps without converting strings or overwriting duplicate keys', async () => {
    const schema = (await import('@/domain/schema/config-schema-registry')).getSchema('strings')!.root!;
    const value = ref<RowData>({ first: { line: '001' }, second: {} });
    wrapper = mount(
      {
        setup: () => () =>
          h(SchemaFieldRenderer, {
            field: schema,
            value: value.value,
            onUpdate: (update) => {
              if (update.kind === 'set') value.value = update.value as RowData;
            },
          }),
      },
      { global: { stubs: editorUiStubs } },
    );
    await wrapper.get('textarea').setValue('123\n $token "text" ');
    expect(value.value.first).toEqual({ line: '123\n $token "text" ' });
    const names = () => wrapper!.findAll('input.field-map-key-editor');
    await names()[0]!.setValue('second');
    expect(Object.keys(value.value)).toEqual(['first', 'second']);
    await names()[0]!.setValue('组.一');
    expect(value.value['组.一']).toEqual({ line: '123\n $token "text" ' });
    await names()[1]!.setValue('_句.子');
    expect(value.value['组.一']).toEqual({ '_句.子': '123\n $token "text" ' });
    const add = () => wrapper!.findAll('button').filter((button) => button.text() === '+ 添加项' || button.text() === '+ 文本分组');
    await add().at(-1)!.trigger('click');
    expect(value.value.newField).toEqual({});
    await add()[0]!.trigger('click');
    expect(value.value['组.一']).toEqual({ '_句.子': '123\n $token "text" ', newField: '' });
    await wrapper.findAll('.schema-section')[0]!.findAll('button.compact-icon-button')[1]!.trigger('click');
    expect(value.value['组.一']).toEqual({ newField: '' });
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
  });

  it.each([
    ['string', 'before', 'after', 'after'],
    ['text', 'before', '001\n $token "line" ', '001\n $token "line" '],
    ['json', null, '[1,{"flag":true}]', [1, { flag: true }]],
  ] as const)('commits %s once, preserves pending text and cancels with Escape', async (type, initial, raw, expected) => {
    const { value, inputs } = mountBoundField(fieldFixture(type), initial);
    const input = wrapper!.get<HTMLInputElement | HTMLTextAreaElement>(type === 'string' ? 'input' : 'textarea');
    input.element.value = raw;
    await input.trigger('input');
    expect(value.value).toEqual(initial);
    expect(inputs.dirty.value).toBe(true);
    if (type !== 'string') {
      await input.trigger('keydown', { key: 'Enter' });
      expect(value.value).toEqual(initial);
    }
    for (const key of ['Enter', 'Escape']) {
      await input.trigger('keydown', { key, ctrlKey: key === 'Enter' && type !== 'string', isComposing: true });
      expect(value.value).toEqual(initial);
      expect(input.element.value).toBe(raw);
      expect(inputs.dirty.value).toBe(true);
    }
    await input.trigger('keydown', { key: 'Enter', ctrlKey: type !== 'string' });
    expect(value.value).toEqual(expected);
    await input.trigger('blur');
    expect(wrapper!.getComponent(SchemaFieldRenderer).emitted('update')).toHaveLength(1);
    input.element.value = 'pending';
    await input.trigger('input');
    await input.trigger('keydown', { key: 'Escape' });
    expect(value.value).toEqual(expected);
    expect(inputs.dirty.value).toBe(false);
  });

  it.each(EDIT_MODES)('retains undeclared nested values as JSON text in %s mode', async (mode) => {
    useSettingsStore().setEditMode(mode);
    const initial = { known: 'kept', 'extra.key': { enabled: true, count: 3 }, nil: null };
    const { value, inputs } = mountBoundField(
      fieldFixture('object', { allowExtraFields: true, nested: [{ key: 'known', label: 'Known', type: 'string' }] }),
      initial,
    );
    if (mode === 'smart') {
      expect(wrapper!.find('.n-switch-stub').exists()).toBe(false);
      expect(wrapper!.findAll('textarea').some((input) => input.element.value === 'null')).toBe(true);
      const extra = wrapper!.findAll('textarea').find((input) => input.element.value.includes('enabled'))!;
      await extra.setValue('[1, "001", null]');
      await inputs.commit();
      expect(value.value).toEqual({ ...initial, 'extra.key': [1, '001', null] });
    } else {
      await wrapper!.get('textarea').setValue('[]');
      await expect(inputs.commit()).rejects.toMatchObject({ action: 'commit-field-inputs' });
      expect(value.value).toEqual(initial);
    }
  });

  it('keeps a surviving list input and uses the declared initial value after deleting an equal item', async () => {
    const { value } = mountBoundField(
      fieldFixture('array', { item: { key: 'number', label: 'Number', type: 'integer', default: 7 } }),
      [2, 2],
    );
    const retained = wrapper!.findAll('input')[1]!.element;
    await wrapper!.findAll('button.compact-icon-button')[0]!.trigger('click');
    expect(value.value).toEqual([2]);
    expect(wrapper!.get('input').element).toBe(retained);
    await wrapper!
      .findAll('button')
      .filter((button) => button.text().startsWith('+'))
      .at(-1)!
      .trigger('click');
    expect(value.value).toEqual([2, 7]);
  });

  it.each([{ slot: 'one' }, [{ slot: 'one' }, { slot: 'two' }]])(
    'retains the stored dictionary form when renaming an entry',
    async (initial) => {
      const { value } = mountBoundField(
        fieldFixture('object', {
          allowExtraFields: true,
          format: 'array-of-entries',
          valueSchema: { key: 'value', label: 'Value', type: 'string' },
        }),
        initial,
      );
      await wrapper!.findAll('input.field-map-key-editor')[0]!.setValue('renamed.key');
      expect(value.value).toEqual(Array.isArray(initial) ? [{ 'renamed.key': 'one' }, { slot: 'two' }] : { 'renamed.key': 'one' });
    },
  );

  it('updates the second occurrence of a repeated module slot at its own document index', async () => {
    const initial = [{ slot: 'first' }, { slot: 'second' }];
    const { value, inputs } = mountBoundField(
      fieldFixture('object', {
        allowExtraFields: true,
        format: 'array-of-entries',
        valueSchema: { key: 'value', type: 'string', label: 'Value' },
      }),
      initial,
    );
    const controls = () => wrapper!.findAll<HTMLInputElement>('input:not(.field-map-key-editor)');
    expect(controls().map((input) => input.element.value)).toEqual(['first', 'second']);
    const retained = controls()[0]!.element;
    await controls()[1]!.setValue('edited');
    await inputs.commit();
    expect(value.value).toEqual([{ slot: 'first' }, { slot: 'edited' }]);
    await wrapper!.findAll('button[aria-label="删除条目"]')[1]!.trigger('click');
    expect(value.value).toEqual([{ slot: 'first' }]);
    expect(controls()[0]!.element).toBe(retained);
  });

  it.each([{ modules: { first: 'module' } }, { modules: [{ first: 'module' }] }])(
    'retains the $modules format in plain mode',
    async ({ modules }) => {
      useSettingsStore().setEditMode('plain');
      const field = getSchema('variant')!
        .sections!.flatMap((section) => section.fields)
        .find((item) => item.key === 'modules')!;
      const { value, inputs } = mountBoundField(field, modules);
      const next = Array.isArray(modules) ? [{ first: 'other' }] : { first: 'other' };
      await wrapper!.get('textarea').setValue(JSON.stringify(next));
      await inputs.commit();
      expect(value.value).toEqual(next);
    },
  );

  it('expands descriptions without replacing focused input and keeps notices visible', async () => {
    const field = mountField(
      fieldFixture('string', { description: 'Detailed explanation', warning: 'Caution text', danger: 'Risk text' }),
      'raw',
    );
    expect(field.find('.field-description').exists()).toBe(false);
    expect(field.get('.field-warning').text()).toContain('Caution text');
    expect(field.get('.field-danger').text()).toContain('Risk text');
    expect(field.get('.field-label').attributes('title')).toBe('field\nDetailed explanation');
    const input = field.get('input').element;
    document.body.append(field.element);
    input.focus();
    await field.get('input').setValue('pending text');
    const settings = useSettingsStore();
    settings.setExpandFieldDescriptions(true);
    await nextTick();
    expect(field.get('.field-description').text()).toBe('Detailed explanation');
    expect(field.get('.field-label').attributes('title')).toBe('field');
    expect(field.get('input').element).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('pending text');
    settings.setExpandFieldDescriptions(false);
    await nextTick();
    expect(field.find('.field-description').exists()).toBe(false);
    expect(field.findAll('.field-warning, .field-danger')).toHaveLength(2);
    field.get('.schema-field').element.remove();
  });

  it.each(['object', 'array', 'object-list'] as const)('applies description display to nested %s fields', async (type) => {
    const nested = fieldFixture('string', {
      key: 'name',
      description: 'Nested explanation',
      warning: 'Nested caution',
      danger: 'Nested risk',
    });
    const field = mountField(
      fieldFixture(
        type === 'object' ? 'object' : 'array',
        type === 'array'
          ? { item: nested }
          : type === 'object'
            ? { nested: [nested] }
            : { item: { key: 'item', type: 'object', label: 'Item', nested: [nested] } },
      ),
      type === 'object' ? { name: 'value' } : type === 'array' ? ['value'] : [{ name: 'value' }],
    );
    expect(field.find('.field-description').exists()).toBe(false);
    expect(field.findAll('.field-warning, .field-danger')).toHaveLength(2);
    expect(field.findAll('.field-label').at(-1)!.attributes('title')).toContain('\nNested explanation');
    useSettingsStore().setExpandFieldDescriptions(true);
    await nextTick();
    expect(field.get('.field-description').text()).toBe('Nested explanation');
    expect(field.findAll('.field-warning, .field-danger')).toHaveLength(2);
  });

  it('preserves object-array input nodes and focus across cloned drafts', async () => {
    wrapper = mount(
      {
        setup() {
          const draft = useEditTargetDraftSession({
            beginSave: beginSavedWrite,
            emptyValue: [{ name: 'A' }, { name: 'B' }],
            load: () => ({ target: 'one', baseVersions: [], meta: null, value: [] as { name: string }[] }),
            targetKey: (id: string) => id,
          });
          provideFieldInputs(draft.inputs);
          return () =>
            h(SchemaFieldRenderer, {
              field: fieldFixture('array', {
                item: { key: 'item', type: 'object', label: 'Item', nested: [{ key: 'name', type: 'string', label: 'Name' }] },
              }),
              value: draft.draftValue.value,
              onUpdate: (value) => {
                if (value.kind === 'set') draft.draftValue.value = value.value as { name: string }[];
              },
            });
        },
      },
      { global: { stubs: editorUiStubs }, attachTo: document.body },
    );
    const first = wrapper.get('input');
    first.element.focus();
    await first.setValue('AX');
    expect(wrapper.get('input').element).toBe(first.element);
    expect(document.activeElement).toBe(first.element);
    expect(wrapper.findAll('.schema-section')).toHaveLength(2);
  });

  it('keeps key-value controls attached to the surviving row', async () => {
    const values = ref({ A: 'a', B: 'b', C: 'c' });
    wrapper = mount(
      {
        setup: () => () =>
          h(SchemaFieldRenderer, {
            field: fieldFixture('object', { allowExtraFields: true }),
            value: values.value,
            onUpdate: (value) => {
              if (value.kind === 'set') values.value = value.value as typeof values.value;
            },
          }),
      },
      { global: { stubs: editorUiStubs } },
    );
    const names = () => wrapper!.findAll('input.field-map-key-editor');
    const surviving = names()[1]!.element;
    await wrapper.findAll('.schema-field')[1]!.get('button').trigger('click');
    expect(names().map((input) => (input.element as HTMLInputElement).value)).toEqual(['B', 'C']);
    expect(names()[0]!.element).toBe(surviving);
  });

  it('renders strings as a single-line input and emits text', async () => {
    const field = mountField(fieldFixture('string'), 'hello');
    const input = field.get('input');
    expect((input.element as HTMLInputElement).value).toBe('hello');
    await input.setValue('world');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 'world' }]);
  });

  it.each([
    ['integer', 3, '9', 9],
    ['float', 0.5, '1.5', 1.5],
  ] as const)('emits typed numbers for %s fields', async (type, value, raw, expected) => {
    const field = mountField(fieldFixture(type), value);
    await field.get('input').setValue(raw);
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: expected }]);
  });

  it('toggles boolean fields through the switch stub', async () => {
    const field = mountField(fieldFixture('boolean'), false);
    await field.get('.n-switch-stub').trigger('click');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: true }]);
  });

  it('renders enum options and emits the selected value', async () => {
    const field = mountField(fieldFixture('enum', { options: ['A', 'B'] }), 'A');
    const select = field.get('select');
    const options = select.findAll('option');
    expect(options.map((option) => option.text())).toEqual(['A', 'B']);
    await select.setValue(JSON.stringify('B'));
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 'B' }]);
  });

  it.each(['string-array', 'tag-select'] as const)('offers fixed options and submits multiple values for %s', async (type) => {
    const values = ['first', 'second'];
    const field = mountField(fieldFixture(type, { options: values }), []);
    const select = field.getComponent(nSelect);
    expect(field.findAll('option').map((option) => option.text())).toEqual(values);
    select.vm.$emit('update:value', values);
    await nextTick();
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: values }]);
  });

  it.each([
    ['spec-weapon', 'renderHints', 6],
    ['spec-system', 'weaponTypes', 4],
  ] as const)('offers and edits all %s.%s combinations with %s presets', async (id, key, count) => {
    const schema = getSchema(id)!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === key)!;
    const options = schema.options!;
    expect(options).toHaveLength(count);
    const field = mountField(schema, []);
    const select = field.getComponent(nSelect);
    expect(field.findAll('option').map((option) => option.element.value)).toEqual(options.map((value) => JSON.stringify(value)));
    for (const option of select.props('options')!) {
      expect(option.label).toContain('(');
      expect(option.description).toBeTypeOf('string');
    }
    for (let step = 1; step <= 1 << count; step++) {
      const selected = options.filter((_, index) => (step % (1 << count)) & (1 << index));
      select.vm.$emit('update:value', selected);
      await nextTick();
      expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: selected }]);
      await field.setProps({ value: selected });
      expect(select.props('value')).toEqual(selected);
    }
    await field.setProps({ value: [' custom '] });
    expect(field.findAll('option').map((option) => option.element.value)).toEqual(
      [' custom ', ...options].map((value) => JSON.stringify(value)),
    );
    useSettingsStore().setEditMode('plain');
    await nextTick();
    await field.get('input').setValue(options.join(', '));
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: options }]);
  });

  it.each([
    { field: fieldFixture('enum', { source: 'csv:ships.id' }), initial: 'current' },
    { field: fieldFixture('path-image', { imageDirectories: ['graphics/backgrounds'] }), initial: 'graphics/custom/current.png' },
    { field: fieldFixture('string-array', { source: 'csv:weapons.tags' }), initial: ['current'] },
    { field: fieldFixture('tag-select', { source: 'csv:weapons.tags' }), initial: ['current'] },
  ])('keeps the $field.type list open when the filter is erased and closes it on Escape', async ({ field, initial }) => {
    const { inputs, value } = mountBoundField(field, initial);
    const select = wrapper!.getComponent(nSelect);
    select.vm.$emit('update:show', true);
    select.vm.$emit('search', 'manual');
    expect(inputs.dirty.value).toBe(true);
    select.vm.$emit('search', '');
    await flushPromises();
    expect(select.props('show')).toBe(true);
    expect(inputs.dirty.value).toBe(false);
    await inputs.commit();
    expect(value.value).toBe(initial);
    select.vm.$emit('search', 'cancel');
    await select.trigger('keydown', { key: 'Escape' });
    expect(select.props('show')).toBe(false);
    expect(inputs.dirty.value).toBe(false);
    await inputs.commit();
    expect(value.value).toBe(initial);
  });
  it('keeps a typed reference active while Escape dismisses an IME candidate', async () => {
    const { inputs, value } = mountBoundField(fieldFixture('string-array', { source: 'csv:weapons.tags' }), []);
    const select = wrapper!.getComponent(nSelect);
    select.vm.$emit('search', '手填标签');
    await select.trigger('keydown', { key: 'Escape', isComposing: true });
    expect(inputs.dirty.value).toBe(true);
    await inputs.commit();
    expect(value.value).toEqual(['手填标签']);
    select.vm.$emit('search', '取消标签');
    await select.trigger('keydown', { key: 'Escape' });
    expect(inputs.dirty.value).toBe(false);
    await inputs.commit();
    expect(value.value).toEqual(['手填标签']);
  });
  it('routes a numeric tag template to the field custom input and commits the edited value', async () => {
    const inputs = createFieldInputs();
    const value = ref<string[]>([]);
    const runtimeContext = {
      modRoot: 'D:/fixture/mod',
      sessionId: 'session-1',
      querySourceOptions: async () => [
        {
          origin: 'core' as const,
          options: [
            {
              label: 'kinetic* (动能)',
              value: 'kinetic*',
              description: '武器级别',
              resourceRef: null,
              origin: 'core' as const,
              templateValue: 'kinetic0',
              templateMax: 99,
            },
          ],
        },
      ],
    };
    wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(SchemaFieldRenderer, {
              field: fieldFixture('string-array', { source: 'csv:weapons.tags' }),
              value: value.value,
              runtimeContext,
              onUpdate: (update) => {
                if (update.kind === 'set') value.value = update.value as string[];
              },
            });
        },
      },
      { global: { stubs: editorUiStubs } },
    );
    const field = wrapper;
    await flushPromises();
    await nextTick();
    const select = field.findComponent(nSelect);
    expect(select.props('options')).toContainEqual(expect.objectContaining({ label: '数字标签' }));
    select.vm.$emit('update:value', ['kinetic*']);
    await nextTick();
    expect(inputs.dirty.value).toBe(true);
    inputs.cancel();
    expect(value.value).toEqual([]);
    expect(inputs.dirty.value).toBe(false);
    await nextTick();
    select.vm.$emit('update:value', ['kinetic*']);
    await nextTick();
    const input = field.findAll('input').at(-1)!;
    expect((input.element as HTMLInputElement).value).toBe('kinetic0');
    (input.element as HTMLInputElement).value = 'kinetic7';
    await input.trigger('input');
    expect(await inputs.commit()).toBe(true);
    expect(value.value).toEqual(['kinetic7']);
    expect(inputs.dirty.value).toBe(false);
  });

  it('edits dictionary names as text and preserves their mapped value', async () => {
    const inputs = createFieldInputs();
    const value = ref<Record<string, number>>({ existing: 3 });
    const runtimeContext = {
      modRoot: 'D:/fixture/mod',
      sessionId: 'session-1',
      querySourceOptions: async () => [
        {
          origin: 'core' as const,
          options: [
            {
              label: 'kinetic* (动能)',
              value: 'kinetic*',
              description: '武器级别',
              resourceRef: null,
              origin: 'core' as const,
              templateValue: 'kinetic0',
              templateMax: 99,
            },
          ],
        },
      ],
    };
    wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(SchemaFieldRenderer, {
              field: fieldFixture('object', { allowExtraFields: true, source: 'csv:ships.tags' }),
              value: value.value,
              runtimeContext,
              onUpdate: (update) => {
                if (update.kind === 'set') value.value = update.value as Record<string, number>;
              },
            });
        },
      },
      { global: { stubs: editorUiStubs } },
    );
    const field = wrapper;
    await flushPromises();
    expect(field.findComponent(nSelect).exists()).toBe(false);
    const input = field.get('input.field-map-key-editor');
    expect((input.element as HTMLInputElement).value).toBe('existing');
    (input.element as HTMLInputElement).value = 'kinetic12';
    await input.trigger('input');
    expect(await inputs.commit()).toBe(true);
    expect(value.value).toEqual({ kinetic12: 3 });
  });

  it('preserves multiline text and emits edits', async () => {
    const field = mountField(fieldFixture('text'), 'multi\nline');
    expect(field.get<HTMLTextAreaElement>('textarea').element.value).toBe('multi\nline');
    await field.get('textarea').setValue('changed');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 'changed' }]);
  });

  it('emits raw path input', async () => {
    const path = mountField(fieldFixture('path'), 'graphics/x.png');
    await path.get('input').setValue('graphics/y.png');
    expect(path.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 'graphics/y.png' }]);
  });

  it('commits color text as RGBA channels', async () => {
    const color = mountField(fieldFixture('color-rgba'), [255, 0, 0, 255]);
    const colorInput = color.get('.color-picker-text-input');
    expect((colorInput.element as HTMLInputElement).value).toBe('255,0,0,255');
    await colorInput.setValue('[1, 2, 3, 4]');
    await colorInput.trigger('keyup.enter');
    expect(color.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: [1, 2, 3, 4] }]);
  });

  it('disables fields flagged as read-only', () => {
    const field = mountField(fieldFixture('string', { editable: false }), 'fixed');
    expect(field.get('input').attributes('disabled')).toBeDefined();
  });
});

describe('SchemaFieldRenderer plain mode', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture({ editMode: 'plain' }));
  });

  it('renders enums as plain text inputs without options', async () => {
    const field = mountField(fieldFixture('enum', { options: ['A'] }), 'A');
    const input = field.get('input');
    expect((input.element as HTMLInputElement).value).toBe('A');
    await input.setValue('B');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 'B' }]);
  });

  it('joins string arrays into a comma list and splits input back', async () => {
    const field = mountField(fieldFixture('string-array'), ['a', 'b']);
    expect((field.get('input').element as HTMLInputElement).value).toBe('a, b');
    await field.get('input').setValue('x, y');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: ['x', 'y'] }]);
  });

  it('wraps tag selections into the game tag format', async () => {
    const field = mountField(fieldFixture('tag-select'), ['tag1']);
    expect((field.get('input').element as HTMLInputElement).value).toBe('tag1');
    await field.get('input').setValue('tag2, tag3');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: ['tag2', 'tag3'] }]);
  });

  it('emits raw numbers without number controls in plain mode', async () => {
    const field = mountField(fieldFixture('integer'), 4);
    await field.get('input').setValue('12');
    expect(field.emitted('update')?.at(-1)).toEqual([{ kind: 'set', value: 12 }]);
  });

  it('keeps incomplete scalar text outside the typed draft and removes optional keys on commit', async () => {
    let session!: ReturnType<typeof useEditTargetDraftSession<Record<string, JsonValue>, string, null>>;
    const save = vi.fn(async (_target: string, value: Record<string, JsonValue>) => ({
      target: 'one',
      baseVersions: [],
      meta: null,
      value,
    }));
    wrapper = mount(
      {
        setup() {
          session = useEditTargetDraftSession({
            beginSave: beginSavedWrite,
            emptyValue: {},
            load: () => ({ target: 'one', baseVersions: [], meta: null, value: { count: 4 } }),
            save,
            targetKey: (key: string) => key,
          });
          provideFieldInputs(session.inputs);
          return () =>
            h(SchemaFieldRenderer, {
              field: fieldFixture('integer', { key: 'count' }),
              value: session.draftValue.value.count,
              onUpdate: (update) => session.setDraft(applySchemaFieldUpdate(session.draftValue.value, 'count', update)),
            });
        },
      },
      { global: { stubs: editorUiStubs }, attachTo: document.body },
    );
    await session.loadTarget('one');
    await wrapper.get('input').setValue('-');
    expect(session.draftValue.value.count).toBe(4);
    expect(session.dirty.value).toBe(true);
    await expect(session.saveDraft()).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(document.activeElement).toBe(wrapper.get('input').element);
    await wrapper.get('input').setValue('');
    await session.saveDraft();
    expect(save).toHaveBeenCalledWith('one', {}, [], { count: 4 }, { id: 'fixture-save' });
  });
});

describe('partial composition field completeness', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture({ editMode: 'smart' }));
  });
  it.each(['string', 'text', 'float', 'enum', 'path-image', 'object', 'array'] as const)('allows an omitted required %s', async (type) => {
    const { inputs } = mountBoundField(fieldFixture(type, { required: true }), undefined, {
      sessionId: 'partial',
      modRoot: 'M:/partial',
      partial: true,
    });
    expect((await inputs.commit(undefined, true)) ?? true).toBe(true);
    expect(wrapper!.findAllComponents(FieldLabel).every((label) => !label.props('required'))).toBe(true);
  });
  it('switches recursive labels and save finalizers when local identity appears', async () => {
    const partial = ref(true),
      inputs = createFieldInputs();
    const field = fieldFixture('object', { nested: [{ key: 'name', label: 'Name', type: 'string', required: true }] });
    wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(SchemaFieldRenderer, {
              field,
              value: {},
              runtimeContext: { sessionId: 'partial', modRoot: 'M:/partial', partial: partial.value },
            });
        },
      },
      { global: { stubs: editorUiStubs }, attachTo: document.body },
    );
    expect((await inputs.commit(undefined, true)) ?? true).toBe(true);
    partial.value = false;
    await nextTick();
    await expect(inputs.commit(undefined, true)).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(wrapper!.findAllComponents(FieldLabel).some((label) => label.props('required'))).toBe(true);
    partial.value = true;
    await nextTick();
    expect((await inputs.commit(undefined, true)) ?? true).toBe(true);
  });
  it('derives required fields from the draft while retaining the identity declaration', async () => {
    const inputs = createFieldInputs(),
      content = ref<RowData>({ id: 'sample', name: 'Saved' });
    const schema = {
      id: 'partial',
      sections: [
        {
          id: 'main',
          label: 'Main',
          fields: [
            { key: 'id', label: 'ID', type: 'string' as const, required: true, identity: true },
            { key: 'name', label: 'Name', type: 'string' as const, required: true },
          ],
        },
      ],
    };
    wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          return () =>
            h(SchemaFormRenderer, {
              schema,
              modelValue: content.value,
              runtimeContext: { sessionId: 'partial', modRoot: 'M:/partial', partial: !content.value.id },
              'onUpdate:modelValue': (value: RowData) => {
                content.value = value;
              },
            });
        },
      },
      { global: { stubs: editorUiStubs } },
    );
    await wrapper.findAll('input')[0]!.setValue('');
    await inputs.commit(undefined, true);
    expect(content.value).toEqual({ name: 'Saved' });
    expect(wrapper.findAllComponents(FieldLabel).every((label) => !label.props('required'))).toBe(true);
    expect(schema.sections[0]!.fields[0]!.required).toBe(true);
  });

  it('retains range errors for a supplied partial value', async () => {
    const { inputs, value } = mountBoundField(fieldFixture('float', { required: true, max: 4 }), 2, {
      sessionId: 'partial',
      modRoot: 'M:/partial',
      partial: true,
    });
    await wrapper!.get('input').setValue('5');
    await expect(inputs.commit(undefined, true)).rejects.toMatchObject({ action: 'commit-field-inputs' });
    expect(value.value).toBe(2);
  });
});

describe('field deletion and complete document structure', () => {
  let activeInputs: ReturnType<typeof createFieldInputs> | undefined;
  beforeEach(() => {
    setActivePinia(createPinia());
    initializeSettingsStore(createSettingsFixture());
  });
  afterEach(() => {
    activeInputs?.release();
    activeInputs = undefined;
  });
  function mountDocumentField(field: FieldSchema, initial: RowData, schema: FileSchema, composition?: JsonComposition) {
    const owner = createJsonDocument(null, { value: prepareValue(initial).value, filePath: ['file'] });
    const draft = shallowRef(owner.projection as RowData);
    const inputs = createFieldInputs();
    activeInputs = inputs;
    const sources = composition && {
      ...composition,
      layers: composition.layers.map((layer) => ({ ...layer, data: { file: layer.data } })),
    };
    const sync = () => {
      draft.value = owner.projection as RowData;
    };
    const update = (value: RowData) => {
      owner.update(value, (value, path) => prepareSchemaAtPath(value, path, schema));
      sync();
    };
    wrapper = mount(
      {
        setup() {
          provideFieldInputs(inputs);
          const runtimeContext: FieldEditorContext = {
            readValue: () => (sources ? composeJson(draft.value, sources) : draft.value),
            sessionId: 'deletion-fixture',
            modRoot: 'M:/deletion-fixture',
            document: owner,
            get partial() {
              return Boolean(composition && !(draft.value.file as RowData).id);
            },
            applyDocumentEdit(edit) {
              owner.apply(edit);
              sync();
            },
            querySourceOptions: async () => [],
            ...(sources
              ? {
                  composition: {
                    local: () => draft.value,
                    sources: () => sources,
                    root: ['file'],
                    apply: (path: string[], value: JsonValue | undefined) => update(setCompositionValue(draft.value, path, value)),
                  },
                }
              : {}),
          };
          return () =>
            h(SchemaFieldRenderer, {
              field,
              value: getNestedValue(sources ? composeJson(draft.value, sources) : draft.value, field.key),
              runtimeContext,
              onUpdate(value) {
                if (value.fileEdit) {
                  owner.apply(value.fileEdit);
                  sync();
                } else update(applySchemaFieldUpdate(draft.value, field.key, value));
              },
            });
        },
      },
      { global: { stubs: editorUiStubs } },
    );
    return { owner, draft, sync, inputs };
  }
  it.each(['complete', 'complete-composed', 'partial', 'pending'] as const)(
    'restores an omitted collection after adding and removing its only local role in %s files',
    async (kind) => {
      const { createDefaultFaction } = await import('@/domain/json-editor/json-config-entities');
      const schema = getSchema('faction')!;
      const field = schema.sections!.flatMap((section) => section.fields).find((field) => field.key === 'file.shipRoles')!;
      const initial = { file: kind.startsWith('complete') ? createDefaultFaction('fixture_faction') : {} };
      const composition: JsonComposition | undefined =
        kind === 'complete'
          ? undefined
          : {
              layers:
                kind === 'partial'
                  ? [
                      {
                        source: { source: 'core', root: 'M:/base', path: 'M:/base/fixture.faction', relPath: 'fixture.faction' },
                        version: { path: 'M:/base/fixture.faction', fingerprint: 'base' },
                        data: { shipRoles: { inherited: { includeDefault: false } } },
                        replace: false,
                      },
                    ]
                  : [],
              replace: false,
              excluded: [],
            };
      const { owner, draft, sync } = mountDocumentField(field, initial, schema, composition);
      const collection = () => wrapper!.findAllComponents(SchemaCollectionInput)[0]!;
      await collection()
        .findAll(':scope > .ui-control-row > button')
        .find((button) => button.text() === '+ 添加项')!
        .trigger('click');
      await collection().get('button[aria-label="删除条目"]').trigger('click');
      expect(draft.value).toEqual(initial);
      expect(owner.dirty).toBe(false);
      for (const layout of ['preserveStructure', 'expanded'] as const) {
        expect(owner.capture(layout).edits).toEqual([]);
        expect(projectJsonValue(owner.capture(layout).request.content)).toEqual(initial.file);
      }
      owner.undo();
      sync();
      expect((draft.value.file as RowData).shipRoles).toHaveProperty('newField');
      owner.redo();
      sync();
      expect(draft.value).toEqual(initial);
    },
  );
  it.each(['fallback', 'fallback2'])('removes an exhausted optional %s field in one undoable document edit', async (key) => {
    const { createDefaultFaction } = await import('@/domain/json-editor/json-config-entities');
    const schema = getSchema('faction')!;
    const field = schema.sections!.flatMap((section) => section.fields).find((field) => field.key === 'file.shipRoles')!;
    const initial = {
      file: { ...createDefaultFaction('fixture_faction'), shipRoles: { fixture: { includeDefault: false, [key]: { target: 1 } } } },
    };
    const { owner, draft, sync } = mountDocumentField(field, initial, schema);
    const collection = wrapper!.findAllComponents(SchemaCollectionInput).find((input) => input.props('field').key === key)!;
    await collection.get('button[aria-label="删除条目"]').trigger('click');
    expect((draft.value.file as RowData).shipRoles).toEqual({ fixture: { includeDefault: false } });
    expect(owner.history.undoStack).toHaveLength(1);
    owner.undo();
    sync();
    expect(draft.value).toEqual(initial);
  });
  it('retains mandatory voice maps and allows removing their optional parent', async () => {
    const { createDefaultFaction } = await import('@/domain/json-editor/json-config-entities');
    const schema = getSchema('faction')!;
    const field = schema.sections!.flatMap((section) => section.fields).find((field) => field.key === 'file.voices')!;
    const { draft } = mountDocumentField(
      field,
      { file: { ...createDefaultFaction('fixture_faction'), voices: { LOW: {}, MEDIUM: {}, HIGH: {} } } },
      schema,
    );
    expect(wrapper!.findAll('button[aria-label="移除字段"]')).toHaveLength(1);
    await wrapper!.get('button[aria-label="移除字段"]').trigger('click');
    expect(draft.value.file).not.toHaveProperty('voices');
  });
  it.each(['string', 'path'] as const)('retains required %s keys that allow empty strings', async (type) => {
    const { inputs, value } = mountBoundField(fieldFixture(type, { required: true, allowEmptyString: true }), 'before');
    activeInputs = inputs;
    await wrapper!.get('input').setValue('');
    await inputs.commit(undefined, true);
    expect(value.value).toBe('');
    expect(wrapper!.find('button[aria-label="移除字段"]').exists()).toBe(false);
  });
  it('clears a wing while preserving the other bay and its input node', async () => {
    const field = getSchema('variant')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'wings')!;
    const { value, inputs } = mountBoundField(field, ['first_wing', 'second_wing'], {
      sessionId: 'wings',
      modRoot: 'M:/wings',
      querySourceOptions: async () => [],
    });
    activeInputs = inputs;
    const before = wrapper!.findAllComponents(SchemaReferenceInput)[1]!.element;
    await wrapper!.get('button[aria-label="清空条目"]').trigger('click');
    expect(value.value).toEqual(['', 'second_wing']);
    expect(wrapper!.findAllComponents(SchemaReferenceInput)[1]!.element).toBe(before);
  });
  it.each(EDIT_MODES)('clears the path while retaining the required weapon sprite key in %s mode', async (mode) => {
    useSettingsStore().setEditMode(mode);
    const field = getSchema('spec-weapon')!
      .sections!.flatMap((section) => section.fields)
      .find((item) => item.key === 'hardpointSprite')!;
    const { inputs, value } = mountBoundField(field, 'graphics/weapons/sample.png');
    activeInputs = inputs;
    if (mode === 'plain') await wrapper!.get('input').setValue('');
    else wrapper!.getComponent(nSelect).vm.$emit('update:value', null);
    await inputs.commit(undefined, true);
    expect(value.value).toBe('');
    expect(wrapper!.find('button[aria-label="移除字段"]').exists()).toBe(false);
    expect(mocks.queryImages).not.toHaveBeenCalled();
  });
  it('keeps a complete two-texture array at its declared minimum', async () => {
    const field = getSchema('spec-weapon')!
      .sections!.flatMap((section) => section.fields)
      .find((field) => field.key === 'textureType')!;
    const { inputs } = mountBoundField(field, ['graphics/first.png', 'graphics/second.png']);
    activeInputs = inputs;
    expect(wrapper!.find('button[aria-label="删除条目"]').exists()).toBe(false);
    expect(wrapper!.find('button[aria-label="移除字段"]').exists()).toBe(false);
  });
  it('deletes a local appended array item using its physical index and retains the surviving node', async () => {
    const field: FieldSchema = {
      key: 'file.values',
      label: 'Values',
      type: 'array',
      item: { key: 'value', label: 'Value', type: 'string' },
    };
    const schema: FileSchema = { id: 'array-deletion', sections: [{ id: 'all', label: 'All', fields: [field] }] };
    const composition: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
          version: { path: 'M:/base/a.json', fingerprint: 'base' },
          data: { values: ['inherited'] },
          replace: false,
        },
      ],
      excluded: [],
      replace: false,
    };
    const { owner, draft } = mountDocumentField(field, { file: { values: ['local_first', 'local_second'] } }, schema, composition);
    const retained = wrapper!.findAll('input')[2]!.element;
    await wrapper!.get('button[aria-label="删除条目"]').trigger('click');
    expect(draft.value).toEqual({ file: { values: ['local_second'] } });
    expect(wrapper!.findAll('input')[1]!.element).toBe(retained);
    expect(projectJsonValue(owner.capture('preserveStructure').request.content)).toEqual({ values: ['local_second'] });
  });
  it('keeps the clear instruction outside the displayed list when editing, adding and deleting source rows', async () => {
    const field: FieldSchema = {
      key: 'file.values',
      label: 'Values',
      type: 'array',
      item: { key: 'value', label: 'Value', type: 'string', default: 'added' },
    };
    const schema: FileSchema = { id: 'cleared-array', sections: [{ id: 'all', label: 'All', fields: [field] }] };
    const composition: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
          version: { path: 'M:/base/a.json', fingerprint: 'base' },
          data: { values: ['inherited'] },
          replace: false,
        },
      ],
      excluded: [],
      replace: false,
    };
    const { owner, draft, inputs } = mountDocumentField(
      field,
      { file: { values: ['core_clearArray', 'first', 'second'] } },
      schema,
      composition,
    );
    const rows = () => wrapper!.findAll('input');
    expect(rows().map((row) => row.element.value)).toEqual(['first', 'second']);
    const second = rows()[1]!.element;
    await rows()[0]!.setValue('edited');
    await inputs.commit();
    expect(draft.value).toEqual({ file: { values: ['core_clearArray', 'edited', 'second'] } });
    await wrapper!
      .findAll('button')
      .find((button) => button.text().startsWith('+'))!
      .trigger('click');
    expect(draft.value).toEqual({ file: { values: ['core_clearArray', 'edited', 'second', 'added'] } });
    await wrapper!.get('button[aria-label="删除条目"]').trigger('click');
    expect(rows()[0]!.element).toBe(second);
    expect(projectJsonValue(owner.capture('preserveStructure').request.content)).toEqual({
      values: ['core_clearArray', 'second', 'added'],
    });
  });
  it('keeps plain composed object edits sparse', async () => {
    useSettingsStore().setEditMode('plain');
    const field: FieldSchema = {
      key: 'file.weights',
      label: 'Weights',
      type: 'object',
      allowExtraFields: true,
      valueSchema: { key: 'weight', label: 'Weight', type: 'float' },
    };
    const schema: FileSchema = { id: 'object-deletion', sections: [{ id: 'all', label: 'All', fields: [field] }] };
    const composition: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
          version: { path: 'M:/base/a.json', fingerprint: 'base' },
          data: { weights: { inherited: 1 } },
          replace: false,
        },
      ],
      excluded: [],
      replace: false,
    };
    const { draft, inputs } = mountDocumentField(field, { file: { weights: { local: 2 } } }, schema, composition);
    await wrapper!.get('textarea').setValue('{"inherited":1,"local":3}');
    await inputs.commit();
    expect(draft.value).toEqual({ file: { weights: { local: 3 } } });
  });
  it('removes only local reference-list contributions after closing a tag', async () => {
    const field: FieldSchema = { key: 'file.values', label: 'Values', type: 'string-array', source: 'csv:ships.id' };
    const schema: FileSchema = { id: 'reference-deletion', sections: [{ id: 'all', label: 'All', fields: [field] }] };
    const composition: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
          version: { path: 'M:/base/a.json', fingerprint: 'base' },
          data: { values: ['inherited'] },
          replace: false,
        },
      ],
      excluded: [],
      replace: false,
    };
    const { draft } = mountDocumentField(field, { file: { values: ['local'] } }, schema, composition);
    wrapper!.getComponent(SchemaReferenceInput).getComponent(nSelect).vm.$emit('update:value', ['inherited']);
    await nextTick();
    expect(draft.value).toEqual({ file: {} });
  });

  it('keeps inherited numeric dictionary entries outside the local deletion scope', async () => {
    const field: FieldSchema = {
      key: 'file.changes',
      label: 'Changes',
      type: 'object',
      allowExtraFields: true,
      valueSchema: { key: 'change', label: 'Change', type: 'object', nested: [{ key: 'angle', label: 'Angle', type: 'float' }] },
    };
    const schema: FileSchema = { id: 'dictionary-deletion', sections: [{ id: 'all', label: 'All', fields: [field] }] };
    const composition: JsonComposition = {
      layers: [
        {
          source: { source: 'core', root: 'M:/base', path: 'M:/base/a.json', relPath: 'a.json' },
          version: { path: 'M:/base/a.json', fingerprint: 'base' },
          data: { changes: { '0': { angle: 10 } } },
          replace: false,
        },
      ],
      excluded: [],
      replace: false,
    };
    const { draft } = mountDocumentField(field, { file: { changes: { '1': { angle: 20 } } } }, schema, composition);
    const inherited = wrapper!.findAll('[data-field-path]').find((node) => node.attributes('data-field-path') === 'file.changes["0"]')!;
    expect(inherited.find('button[aria-label="删除条目"]').exists()).toBe(false);
    await wrapper!.get('button[aria-label="删除条目"]').trigger('click');
    expect(draft.value).toEqual({ file: { changes: {} } });
  });
});
