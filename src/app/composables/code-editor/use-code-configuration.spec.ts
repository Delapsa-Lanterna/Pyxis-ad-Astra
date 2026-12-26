import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useCodeProject } from './use-code-project';
import { ref } from 'vue';
import { useStructuredNavigation } from './use-structured-navigation';
import { useCodeLanguage } from './use-code-language';
import { useGameCatalog } from './use-game-catalog';
import { useCodeConfiguration } from './use-code-configuration';
import { inspectBrowserDraft } from '@/test/browser/inspection';
import type { EntityRecord } from '@/shared/types';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  read: vi.fn(),
  records: vi.fn(),
  options: vi.fn(),
  images: vi.fn(),
  locate: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock('@/services/text-file-editing.service', () => ({ loadTextFile: mocks.load }));
vi.mock('@/services/source-catalog.service', () => ({ querySourceOptionCatalog: mocks.options, queryTextureDirectory: mocks.images }));
vi.mock('@/services/entity-query.service', () => ({ queryEntityRecords: mocks.records }));
vi.mock('./code-save', () => ({ prepareCodeSave: mocks.prepare }));
vi.mock('@/services/code-editor.service', () => ({
  locateCodeRecord: mocks.locate,
  inspectCodeDocument: (format: string, text: string) => Promise.resolve(inspectBrowserDraft(format, text)),
  queryCodeEditorSources: async () => ({
    revision: 1,
    analysisRoots: [],
    sources: [],
    tables: [['hullmods', 'data/hullmods/hull_mods.csv']],
    coreRoot: 'M:/base',
    compositionRoots: ['M:/base'],
    fileRoots: [
      { sessionId: 'local', modRoot: 'M:/mod', label: 'Local', readOnly: false },
      { sessionId: null, modRoot: 'M:/base', label: 'Core', readOnly: true },
    ],
  }),
  queryCodeDocuments: mocks.read,
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => await import('@/test/unit/project-changes'));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn() }) }));
enableAutoUnmount(afterEach);
const saved: EntityRecord[] = [
  { kind: 'file', entityKind: 'weapon', relPath: 'data/weapons/test.wpn', id: 'test', name: '灯', data: { everyFrameEffect: 'Old' } },
  { kind: 'table', table: 'hullmods', id: 'test', rowKey: 'a', name: '旧', data: { script: 'Saved' } },
];
beforeEach(() => {
  vi.clearAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.load.mockImplementation(async (_session, _root, path) => ({ path, text: 'before', entity: null, baseVersions: [] }));
  mocks.read.mockImplementation(async (session: string | null, paths: string[]) => [
    session && paths[0] === 'mod_info.json'
      ? { kind: 'text', text: '{"modPlugin":"Mine"}' }
      : { kind: 'problem', diagnostic: { code: 'text.missing', message: 'missing', location: null } },
  ]);
  mocks.records.mockImplementation(async (_session, { core }) => (core ? [] : saved));
});
async function setup() {
  const { value } = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'local', modRoot: 'M:/mod' });
    const project = useCodeProject(async () => {});
    const catalog = useCodeConfiguration({ documents: host.documents, project });
    const game = useGameCatalog({ documents: host.documents, project });
    return { host, project, catalog, game };
  });
  await Promise.all([value.host.ready, value.project.ready]);
  return value;
}
async function finish() {
  await flushPromises();
  await vi.dynamicImportSettled();
  await flushPromises();
}

it('shares one lazy projection, reads live settings and maps exact script literals in dirty CSV and weapon files', async () => {
  const { host, catalog } = await setup();
  const weapon = '\ufeff{"id":"test","name":"🚀",\r\n"beamEffect":"example.Outer$Inner"}';
  const csv = 'id,script,script\r\n#ignore,Wrong\r\none,"first\ncolumn","example.Outer$Inner"\r\ntwo,Short\r\n';
  const settings = '{"plugins":{"vendor.a":"Override"}}';
  for (const [relative, text] of [
    ['data/weapons/test.wpn', weapon],
    ['data/hullmods/hull_mods.csv', csv],
    ['data/config/settings.json', settings],
  ] as const) {
    await host.openFiles([{ path: 'M:/mod/' + relative }]);
    host.active.value!.setText(text);
  }
  expect(mocks.read).not.toHaveBeenCalled();
  const close = catalog.retain(),
    release = catalog.retain();
  await finish();
  expect(catalog.problems.value).toEqual([]);
  expect(mocks.records).toHaveBeenCalledTimes(2);
  expect(mocks.records.mock.calls[1]?.slice(0, 2)).toMatchObject(['local', { core: true }]);
  const index = catalog.index.value!;
  expect([...index.keys()].sort()).toEqual(['Mine', 'Override', 'Short', 'example.Outer$Inner']);
  const found = index.get('example.Outer$Inner')!;
  expect(found).toHaveLength(2);
  for (const { field, record } of found) {
    const draft = record.draft!;
    const range = draft.range(field)!;
    expect((record.target.kind === 'file' ? weapon : csv).slice(range.start, range.end)).toBe('"example.Outer$Inner"');
  }
  const plugin = index.get('Override')![0]!;
  const range = plugin.record.draft!.range(plugin.field)!;
  expect(settings.slice(range.start, range.end)).toBe('"Override"');
  expect(index.get('Mine')![0]?.record.draft).toBeUndefined();
  close();
  expect(catalog.index.value).toBe(index);
  release();
  expect(catalog.index.value).toBeUndefined();
  expect(saved[0]!.data).toEqual({ everyFrameEffect: 'Old' });
});
it('retains a saved result with a draft diagnostic, and invalidates only configuration inputs', async () => {
  const { host, catalog } = await setup();
  await host.openFiles([{ path: 'M:/mod/data/weapons/test.wpn' }]);
  const weapon = host.active.value!;
  weapon.setText('{');
  const close = catalog.retain();
  await finish();
  expect(catalog.problems.value[0]).toContain('test.wpn');
  expect(catalog.index.value?.has('Old')).toBe(true);
  await host.openFiles([{ path: 'M:/mod/src/Example.java' }]);
  host.active.value!.setText('class Example {}');
  expect(catalog.index.value?.has('Old')).toBe(true);
  weapon.setText('{"id":"test","beamEffect":"New"}');
  expect(catalog.index.value).toBeUndefined();
  catalog.refresh();
  await finish();
  expect(catalog.index.value?.has('New')).toBe(true);
  expect(catalog.problems.value).toEqual([]);
  close();
});
it('revokes a source read while the catalog is closing and rejects late answers', async () => {
  const { catalog } = await setup();
  let resolve!: (value: EntityRecord[]) => void;
  mocks.records.mockReturnValueOnce(
    new Promise<EntityRecord[]>((done) => {
      resolve = done;
    }),
  );
  const release = catalog.retain();
  await finish();
  const signal = mocks.records.mock.calls[0]![2] as AbortSignal;
  expect(signal.aborted).toBe(false);
  release();
  expect(signal.aborted).toBe(true);
  resolve(saved);
  await finish();
  expect(catalog.index.value).toBeUndefined();
  expect(mocks.read).not.toHaveBeenCalled();
});

it('shares pending game catalogs, tracks configuration drafts and revokes late directory reads', async () => {
  const { host, project, game } = await setup();
  mocks.options.mockResolvedValue([
    { origin: 'mod', options: [{ origin: 'mod', label: '灯 (test)', value: 'test', description: null, resourceRef: null }] },
  ]);
  const one = game.read('weapon', 'te');
  expect(game.read('weapon', 'test')).toBe(one);
  const catalog = await one;
  expect(catalog?.complete).toBe(true);
  expect(catalog?.choices.get('test')?.record?.relative).toBe('data/weapons/test.wpn');
  expect(mocks.options).toHaveBeenCalledTimes(1);
  await host.openFiles([{ path: 'M:/mod/src/Test.java' }]);
  host.active.value!.setText('class Test {}');
  expect(await game.read('weapon', '')).toBe(catalog);
  await host.openFiles([{ path: 'M:/mod/data/weapons/test.wpn' }]);
  host.active.value!.setText('{"id":"test","type":"ENERGY","size":"LARGE"}');
  const draft = await game.read('weapon', 'test');
  expect(draft?.choices.get('test')?.summary).toBe('ENERGY · LARGE');
  expect(draft?.choices.get('test')?.record?.draft?.range('id')).toEqual({ start: 6, end: 12 });
  expect(mocks.options).toHaveBeenCalledTimes(2);
  let reply!: (value: []) => void;
  mocks.images.mockImplementationOnce(() => new Promise<[]>((resolve) => (reply = resolve)));
  const late = game.read('texture', 'graphics/a.png');
  expect(game.read('texture', 'graphics/b.png')).toBe(late);
  await flushPromises();
  expect(mocks.images.mock.calls[0]?.slice(0, 2)).toEqual(['local', 'graphics']);
  project.catalog.invalidate();
  expect(mocks.images.mock.calls[0]![2].aborted).toBe(true);
  reply([]);
  expect(await late).toBeUndefined();
  mocks.images.mockResolvedValue([]);
  expect((await game.read('texture', 'graphics/b.png'))?.choices.size).toBe(0);
  expect(mocks.images).toHaveBeenCalledTimes(2);
  expect(await game.read('texture', '../a.png')).toBeUndefined();
  expect(mocks.images).toHaveBeenCalledTimes(2);
});

it('isolates physical game uses from the shared script index and releases them with the panel', async () => {
  const { catalog, host } = await setup();
  mocks.records.mockImplementation(async (_session, { core }) =>
    core
      ? []
      : [
          ...saved,
          {
            kind: 'file',
            entityKind: 'variant',
            relPath: 'data/variants/ship.variant',
            id: 'ship',
            name: '舰船',
            data: { weaponGroups: [{ weapons: { LEFT: 'test', RIGHT: 'test' } }] },
          },
        ],
  );
  const { value: uses } = mountSetup(() =>
    catalog.forGame({ target: 'weapon', value: 'test', method: 'getWeaponSpec', range: { start: 0, end: 4 } }),
  );
  const close = uses.retain();
  await finish();
  expect(catalog.index.value).toBeUndefined();
  expect(uses.index.value?.get('test')?.map((match) => match.field)).toEqual([
    'weaponGroups[0]["weapons"]["LEFT"]',
    'weaponGroups[0]["weapons"]["RIGHT"]',
  ]);
  await host.openFiles([{ path: 'M:/mod/data/variants/ship.variant' }]);
  host.active.value!.setText('{"variantId":"ship","weaponGroups":[{"weapons":{"LEFT":"other","RIGHT":"test"}}]}');
  expect(uses.index.value).toBeUndefined();
  uses.refresh();
  await finish();
  const matches = uses.index.value!.get('test')!;
  expect(matches).toHaveLength(1);
  const match = matches[0]!;
  expect(match.field).toBe('weaponGroups[0]["weapons"]["RIGHT"]');
  const range = match.record.draft!.range(match.field)!;
  expect(host.active.value!.document.content.value.text.sliceString(range.start, range.end)).toBe('"test"');
  close();
  expect(uses.index.value).toBeUndefined();
});

it.each(['open', 'cancel', 'switch', 'change', 'late'])(
  'uses the initiating file and the confirmed text on a view change (%s)',
  async (outcome) => {
    const target = { sessionId: 'local', modRoot: 'M:/mod' };
    const path = target.modRoot + '/data/weapons/test.wpn';
    const text = '{\r\n "id":"test",\r\n "everyFrameEffect":"effect"\r\n}';
    const { value } = mountSetup(() => {
      const host = useTextFiles(target);
      const project = useCodeProject(async () => {});
      const overview = ref(false);
      const language = useCodeLanguage({ ...host, project });
      const navigation = useStructuredNavigation(host, language, overview);
      return { host, project, language, navigation, overview };
    });
    const { host, project, language, navigation, overview } = value;
    await Promise.all([project.ready, host.ready]);
    mocks.load.mockResolvedValueOnce({ path, text, baseVersions: [], entity: null });
    await host.openFiles([{ path }]);
    const file = host.active.value!;
    file.document.dispatch(file.document.state.value.update({ selection: { anchor: text.replaceAll('\r', '').indexOf('effect') } }));
    await language.read();
    expect(navigation.title.value).toBe('在规格编辑器中打开');
    mocks.prepare.mockImplementationOnce(async () => {
      if (outcome === 'switch') await host.openFiles([{ path: 'M:/mod/notes.txt' }]);
      if (outcome === 'change') file.setText(text.replace('effect', 'next'));
      return outcome !== 'cancel';
    });
    if (outcome === 'late')
      mocks.records.mockImplementationOnce(async () => {
        overview.value = true;
        return saved;
      });
    if (outcome === 'change') await expect(navigation.open()).rejects.toThrow('已变化');
    else await navigation.open();
    expect(navigation.busy.value).toBe(false);
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(target, { purpose: 'navigate', paths: [path] });
    if (outcome === 'open')
      expect(mocks.locate).toHaveBeenCalledExactlyOnceWith(
        'local',
        { kind: 'file', entityKind: 'weapon', relPath: 'data/weapons/test.wpn', id: 'test' },
        'everyFrameEffect',
      );
    else expect(mocks.locate).not.toHaveBeenCalled();
    expect(file.dirty.value).toBe(outcome === 'change');
  },
);
