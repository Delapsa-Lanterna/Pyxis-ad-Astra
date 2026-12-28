import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { mountSetup } from '@/test/unit/mount-setup';
import { initializeSettingsStore } from '@/stores/settings.store';
import { createSettingsFixture } from '@/test/fixtures/settings';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useCodeProject } from './use-code-project';
import { useCodeLanguage } from './use-code-language';
import { inspectBrowserDraft } from '@/test/browser/inspection';

const mocks = vi.hoisted(() => ({ load: vi.fn(), inspect: vi.fn(), slots: vi.fn() }));
vi.mock('@/services/text-file-editing.service', () => ({ loadTextFile: mocks.load }));
vi.mock('@/services/hull-reference.service', () => ({ queryHullSlotLayout: mocks.slots }));
vi.mock('@/services/code-editor.service', () => ({
  inspectCodeDocument: mocks.inspect,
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
}));
vi.mock('@/orchestrators/project-sync.orchestrator', async () => await import('@/test/unit/project-changes'));
vi.mock('@/app/composables/use-app-feedback', () => ({ useAppFeedback: () => ({ error: vi.fn() }) }));
enableAutoUnmount(afterEach);

const variant = '\uFEFF{\r\n"hullId":"base",\r\n"weaponGroups":[{"weapons":{"X":"gun"}}]}';
const layout = { all: [], weapons: [], modules: [], builtIn: [] };
beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  initializeSettingsStore(createSettingsFixture());
  mocks.inspect.mockImplementation(async (format: string, text: string) => inspectBrowserDraft(format, text));
  mocks.load.mockImplementation(async (_session, _root, path) => ({ path, text: variant, entity: null, baseVersions: [] }));
  mocks.slots.mockResolvedValue(layout);
});
async function setup() {
  const { value } = mountSetup(() => {
    const host = useTextFiles({ sessionId: 'local', modRoot: 'M:/mod' });
    const project = useCodeProject(async () => {});
    const lang = useCodeLanguage({ ...host, project });
    return { host, project, lang };
  });
  await Promise.all([value.host.ready, value.project.ready]);
  return value;
}
it('joins foreground and automatic reads, locates actual ranges and invalidates on source changes', async () => {
  const { host, lang, project } = await setup();
  await host.openFiles([{ path: 'M:/mod/test.variant' }]);
  const file = host.active.value!;
  const doc = (await lang.read())!;
  await flushPromises();
  expect(mocks.inspect).toHaveBeenCalledExactlyOnceWith('json', variant);
  expect(mocks.slots).toHaveBeenCalledExactlyOnceWith('local', 'base', expect.any(AbortSignal));
  expect(await lang.slots(doc)).toEqual(layout);
  const issue = lang.issues.value.find((x) => x.message.includes('找不到船体槽位'))!;
  expect(issue.line).toBe(3);
  expect(variant.slice(issue.start, issue.end)).toBe('"X"');
  file.document.locate(issue.line, issue.column!);
  expect(lang.cursor.value).toMatchObject({ role: 'key', value: 'X' });
  expect(lang.checks.value?.references.map((x) => x.value)).toEqual(['base', 'gun']);
  project.catalog.invalidate();
  expect(lang.snapshot.value).toBeUndefined();
  await flushPromises();
  expect(mocks.slots).toHaveBeenCalledTimes(2);
  expect(await lang.slots(doc)).toBeUndefined();
  expect(lang.pending.value).toBe(false);
});
it('explains duplicate keys at the original UTF-16 offset and clears the problem on correction', async () => {
  const { host, lang } = await setup();
  const text = '{"id":"星🪐","id":"x"}';
  const offset = text.lastIndexOf('"id"');
  mocks.load.mockResolvedValueOnce({ path: 'M:/mod/test.json', text, entity: null, baseVersions: [] });
  mocks.inspect.mockResolvedValueOnce({
    kind: 'problem',
    diagnostic: { code: 'json.duplicate_key', message: 'Duplicate key', location: null },
    offset,
  });
  await host.openFiles([{ path: 'M:/mod/test.json' }]);
  await lang.read();
  expect(lang.issues.value).toMatchObject([
    { start: offset, end: offset + 1, severity: 'error', message: expect.stringMatching(/JSON.*同名/) },
  ]);
  host.active.value!.setText('{"id":"星🪐"}');
  await lang.read();
  expect(lang.issues.value).toEqual([]);
});
it('retains the specific JSON grammar diagnostic alongside the localized error', async () => {
  const { host, lang } = await setup();
  const text = '{"id" "demo"}';
  const offset = text.lastIndexOf('"demo"');
  const message = "Expected a ':' after a key";
  mocks.load.mockResolvedValueOnce({ path: 'M:/mod/test.json', text, entity: null, baseVersions: [] });
  mocks.inspect.mockResolvedValueOnce({ kind: 'problem', diagnostic: { code: 'parse.json_syntax', message, location: null }, offset });
  await host.openFiles([{ path: 'M:/mod/test.json' }]);
  await lang.read();
  expect(lang.issues.value).toMatchObject([{ start: offset, severity: 'error', message: expect.stringContaining('JSON 语法错误') }]);
  expect(lang.issues.value[0]!.message).toContain(message);
});
it('drops stale responses and coalesces changes while typing', async () => {
  const { host, lang } = await setup();
  let finish!: (value: unknown) => void;
  mocks.inspect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await host.openFiles([{ path: 'M:/mod/test.variant' }]);
  const file = host.active.value!;
  file.setText('{"hullId":');
  file.setText('{"hullId":"next"}');
  expect(mocks.inspect).toHaveBeenCalledTimes(1);
  const doc = await lang.read();
  finish(inspectBrowserDraft('json', variant));
  await flushPromises();
  expect(lang.snapshot.value).toBe(doc);
  expect(mocks.inspect).toHaveBeenCalledTimes(2);
  expect(mocks.slots).toHaveBeenCalledExactlyOnceWith('local', 'next', expect.any(AbortSignal));
  expect(lang.issues.value).toEqual([]);
  file.setText('{');
  expect(lang.snapshot.value).toBeUndefined();
  expect(lang.checks.value).toBeUndefined();
  await lang.read();
  expect(lang.issues.value).toMatchObject([{ start: 0, end: 1, severity: 'error' }]);
});
it('revokes the pending slot load when activating another tab, identifies fields by project path and refreshes after a read error', async () => {
  const { host, lang } = await setup();
  mocks.slots.mockImplementationOnce(() => new Promise(() => {}));
  await host.openFiles([{ path: 'M:/mod/test.variant' }]);
  await flushPromises();
  expect(lang.pending.value).toBe(true);
  const signal = mocks.slots.mock.calls[0]![2] as AbortSignal;
  const text = 'id,script\r\n雷达,demo.Script';
  mocks.load.mockResolvedValueOnce({ path: 'M:/mod/data/hullmods/hull_mods.csv', text, entity: null, baseVersions: [] });
  mocks.inspect.mockRejectedValueOnce(new Error('无法分析'));
  await host.openFiles([{ path: 'M:/mod/data/hullmods/hull_mods.csv' }]);
  await flushPromises();
  expect(signal.aborted).toBe(true);
  expect(lang.issues.value).toMatchObject([{ severity: 'info', message: '结构分析失败 · 无法分析' }]);
  await lang.refresh();
  expect(lang.pending.value).toBe(false);
  expect(lang.issues.value).toEqual([]);
  host.active.value!.document.locate(2, 5);
  expect(lang.cursor.value).toMatchObject({ role: 'cell', value: 'demo.Script', path: 'script', id: '雷达', field: { script: true } });
});
it('preserves ordinary JSON arrays and skips long lines, unrelated languages and cross-source assignment checks', async () => {
  const { host, lang } = await setup();
  await host.openSnapshot('M:/base/list.json', '[1,2]');
  await host.openSnapshot('M:/base/test.ship', ' '.repeat(20001));
  await host.openFiles([{ path: 'M:/mod/test.txt' }]);
  expect(mocks.inspect).not.toHaveBeenCalled();
  await host.openSnapshot('M:/base/base.variant', variant);
  await lang.read();
  expect(lang.snapshot.value?.root).toMatchObject({ readOnly: true, sessionId: null });
  expect(lang.checks.value).toBeUndefined();
  expect(mocks.slots).not.toHaveBeenCalled();
});

it('checks the current skin against its saved base and distinguishes another open hull draft from a layout', async () => {
  const { host, lang } = await setup();
  await host.openFiles([{ path: 'M:/mod/new.skin' }]);
  const skin = host.active.value!;
  skin.setText('{"baseHullId":"base","removeWeaponSlots":["S1"]}');
  const first = (await lang.read())!;
  expect(await lang.slots(first)).toEqual(layout);
  expect(lang.issues.value.map((issue) => issue.message)).toContain('找不到船体槽位 · S1');
  await host.openFiles([{ path: 'M:/mod/base.ship' }]);
  const ship = host.active.value!;
  ship.setText('{"hullId":"base","weaponSlots":[{"id":"S1"}]}');
  host.activate(skin.path.value);
  const doc = (await lang.read())!;
  expect(await lang.slots(doc)).toBeUndefined();
  expect(lang.issues.value).toMatchObject([{ severity: 'info', message: expect.stringContaining('保存后再核对槽位') }]);
  ship.undo();
  await flushPromises();
  expect(lang.issues.value.map((issue) => issue.message)).toContain('找不到船体槽位 · S1');
});
