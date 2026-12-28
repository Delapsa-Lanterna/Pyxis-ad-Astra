import { MISC_CONFIG_DEFINITIONS, type MiscConfigDefinition } from '@/domain/misc-config';
import { miscConfigFixture } from '@/test/fixtures/misc-config';
import type { JsonDocumentKind } from '@/domain/json-editor/json-document-definitions';
import { TABLE_KEYS } from '@/shared/types';
import { associatedSpecKind } from '@/domain/csv-editor/associated-specs';
import { JOINT_EDIT_KINDS } from '@/shared/types';
import { SPEC_EDITOR_KINDS } from '@/shared/types';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { reactive } from 'vue';
import type * as T from '@/shared/types';
import { gameImages, readGameCsv } from './game-files';
import { formatModVersion } from '@/shared/lib/starsector';
import { buildModNavigationSections } from '@/domain/workspace/mod-navigation';
import { createBrowserWorkspace } from '../workspace-runtime';
import { createWorkspaceProject } from '../project';
import { coreRoot, gameRoot, workspaceRoots } from './game-files';
import {
  JSON_DOCUMENT_DEFINITIONS,
  jsonDocumentMedia,
  jsonDocumentRecord,
  jsonDocumentSummary,
} from '@/domain/json-editor/json-document-definitions';
import { composeJson } from '@/domain/json-composition';
import { jsonEntitySavedData } from '@/domain/json-editor/json-file-records';
import { jsonFileFixture, jsonWriteFixture } from '@/test/fixtures/json-file';
import { jsonSourceField, projectJsonValue } from '@/domain/json-document';
import { jointObject } from '@/domain/joint-edit';

const sessionRequestCases = workspaceRoots.flatMap((modRoot) =>
  (['main', 'owner', 'other'] as const).map((caller) => ({ modRoot, caller })),
);
async function createSessionRequest(modRoot: string, caller: 'main' | 'owner' | 'other') {
  const workspace = createBrowserWorkspace(),
    project = workspace.projects.find((entry) => entry.manifest.modRoot === modRoot)!;
  let label = 'main';
  if (caller !== 'main') {
    const source = caller === 'owner' ? project : workspace.projects.slice(1).find((entry) => entry !== project)!;
    const opened = (await workspace.invoke('main', 'request_window', {
      payload: {
        identity: { type: 'code-editor', sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot },
        input: { kind: 'code-editor' },
        title: 'Session request fixture',
        width: 1120,
        height: 780,
        minWidth: 800,
        minHeight: 520,
      },
    })) as T.WindowRequestReceipt;
    label = opened.label;
  }
  return { workspace, project, label };
}

describe('complete browser workspace fixtures', () => {
  it('keeps preview samples free of desktop interruption records and rejects unrelated acknowledgements', async () => {
    const workspace = createBrowserWorkspace();
    const modRoot = workspaceRoots[0]!;
    await expect(workspace.invoke('main', 'recovery_status', { modRoot, input: {} })).resolves.toEqual({ pending: false });
    const reviewId = 'a'.repeat(64);
    await expect(workspace.invoke('main', 'recovery_status', { modRoot, input: { reviewId, offset: 1 } })).rejects.toMatchObject({
      code: 'recovery.stale',
    });
    await expect(workspace.invoke('main', 'recovery_acknowledge', { modRoot, input: { reviewId, confirm: true } })).rejects.toMatchObject({
      code: 'recovery.stale',
    });
  });
  it('reserves the participant list for the main window and permits only a project-scoped path request', async () => {
    const { workspace, project, label } = await createSessionRequest(workspaceRoots[0]!, 'owner');
    const { sessionId, modRoot } = project.manifest;
    const channel = { onmessage: vi.fn<(message: T.WindowSaveMessage) => void>() };
    const generation = await workspace.invoke('main', 'register_window_save_receiver', { channel });
    const run = (kind: string, root = modRoot) =>
      workspace.invoke(label, 'request_window_save', {
        receiver: 'main',
        request: { target: { sessionId, modRoot: root }, action: { kind } },
      });
    try {
      await expect(run('list')).rejects.toThrow('保存请求不属于主窗口');
      await expect(run('pendingPaths', modRoot + '/other')).rejects.toThrow('保存窗口的项目已变化');
      const pending = run('pendingPaths');
      expect(channel.onmessage).toHaveBeenCalledOnce();
      const [{ requestId }] = channel.onmessage.mock.lastCall!;
      const result = { kind: 'paths', paths: [modRoot + '/mod_info.json'] };
      await workspace.invoke('main', 'reply_window_save', { requestId, generation, result });
      await expect(pending).resolves.toEqual(result);
    } finally {
      await workspace.invoke('main', 'unregister_window_save_receiver', { generation });
    }
  });

  it('relays a confirmation only to the original caller while the matching preparation is active', async () => {
    const { workspace, project, label } = await createSessionRequest(workspaceRoots[0]!, 'owner');
    const { sessionId, modRoot } = project.manifest;
    const target = { sessionId, modRoot };
    const paths = [modRoot + '/mod_info.json'];
    const main = { onmessage: vi.fn<(message: T.WindowSaveMessage) => void>() };
    const code = { onmessage: vi.fn<(message: T.WindowSaveMessage) => void>() };
    const primary = await workspace.invoke('main', 'register_window_save_receiver', { channel: main });
    const caller = await workspace.invoke(label, 'register_window_save_receiver', { channel: code });
    try {
      const pending = workspace.invoke(label, 'request_window_save', {
        receiver: 'main',
        request: { target, action: { kind: 'prepare', preparation: { purpose: 'navigate', paths } } },
      });
      const [{ requestId, owner }] = main.onmessage.mock.lastCall!;
      expect(owner).toBe(label);
      const confirm = (purpose: string, receiver = label) =>
        workspace.invoke('main', 'request_window_save', {
          receiver,
          request: { target, action: { kind: 'confirm', preparation: requestId, purpose, paths } },
        });
      await expect(confirm('build')).rejects.toThrow('保存请求不属于主窗口');
      await expect(confirm('navigate', 'main')).rejects.toThrow('保存请求不属于主窗口');
      const result = confirm('navigate');
      expect(code.onmessage).toHaveBeenCalledOnce();
      const [message] = code.onmessage.mock.lastCall!;
      await workspace.invoke(label, 'reply_window_save', {
        requestId: message.requestId,
        generation: caller,
        result: { kind: 'decision', accepted: false },
      });
      await expect(result).resolves.toEqual({ kind: 'decision', accepted: false });
      await workspace.invoke('main', 'reply_window_save', { requestId, generation: primary, result: { kind: 'results', items: [] } });
      await pending;
      await expect(confirm('navigate')).rejects.toThrow('保存请求不属于主窗口');
    } finally {
      await workspace.invoke(label, 'unregister_window_save_receiver', { generation: caller });
      await workspace.invoke('main', 'unregister_window_save_receiver', { generation: primary });
    }
  });
  it('releases pending saves on replacement and ignores replies and releases from stale generations', async () => {
    const { workspace, project, label } = await createSessionRequest(workspaceRoots[0]!, 'owner');
    const { sessionId, modRoot } = project.manifest;
    const target = { sessionId, modRoot };
    const channel = { onmessage: vi.fn<(message: T.WindowSaveMessage) => void>() };
    const register = () => workspace.invoke(label, 'register_window_save_receiver', { channel });
    const first = await register();
    const list = () => workspace.invoke('main', 'request_window_save', { receiver: label, request: { target, action: { kind: 'list' } } });
    const pending = expect(list()).rejects.toThrow('处理保存的窗口已关闭');
    const generation = await register();
    await pending;
    expect(generation).not.toBe(first);
    await workspace.invoke(label, 'unregister_window_save_receiver', { generation: first });
    const save = workspace.invoke('main', 'request_window_save', {
      receiver: label,
      request: {
        target,
        action: {
          kind: 'save',
          participant: {
            handle: { receiver: label, generation: first, id: 1, targetKey: 'file' },
            label: 'file',
            paths: [modRoot + '/file'],
          },
        },
      },
    });
    await expect(save).rejects.toThrow('保存窗口已变化');
    expect(channel.onmessage).toHaveBeenCalledTimes(1);
    const result = list();
    const [{ requestId, receiverGeneration }] = channel.onmessage.mock.lastCall!;
    try {
      expect(receiverGeneration).toBe(generation);
      await workspace.invoke(label, 'reply_window_save', { requestId, generation: first, diagnostic: new Error('stale') });
      await workspace.invoke('main', 'reply_window_save', { requestId, generation, diagnostic: new Error('owner') });
      await workspace.invoke(label, 'reply_window_save', { requestId, generation, result: { kind: 'participants', participants: [] } });
      await expect(result).resolves.toEqual({ kind: 'participants', participants: [] });
    } finally {
      await workspace.invoke(label, 'unregister_window_save_receiver', { generation });
      await Promise.allSettled([result]);
    }
  });
  it('matches directory and scoped search metadata using the current UTF-8 text bytes', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const { sessionId, modRoot } = project.manifest;
    const directory = 'fixture/inside',
      relPath = directory + '/船.txt';
    project.textFiles.set(modRoot + '/' + relPath, '中文\r\n');
    project.textFiles.set(modRoot + '/fixture/船.txt', 'outside');
    const list = async () =>
      (await workspace.invoke('main', 'query_file_directory', { payload: { sessionId, directory } })) as T.FileDirectory;
    const search = async (query: string) =>
      (await workspace.invoke('main', 'query_file_search', { payload: { sessionId, directory, query } })) as T.FileSearch;
    const result = await search('船');
    expect(result.matchedPaths).toEqual([relPath]);
    expect(result.entries.map((entry) => entry.relPath).sort()).toEqual(['fixture', directory, relPath]);
    expect(result.entries.find((entry) => entry.relPath === relPath)).toEqual((await list()).entries[0]);
    expect((await list()).entries[0]!.sizeBytes).toBe(8);
    expect((await search('fixture')).matchedPaths).toEqual([]);
    expect((await search('inside')).matchedPaths).toEqual([]);
    project.textFiles.set(modRoot + '/' + relPath, 'edited');
    expect((await search('TXT')).entries.find((entry) => entry.relPath === relPath)!.sizeBytes).toBe(6);
  });
  it('projects only selected physical fields from one source and preserves duplicate rows and weapon slots', async () => {
    const local = workspaceRoots[0]!;
    const files = new Map([[local + '/mod_info.json', '{"id":"local"}']]);
    for (const root of [local, coreRoot]) {
      const cost = root === local ? '1.5' : '13';
      files.set(
        root + '/data/weapons/weapon_data.csv',
        'id,name,OPs,custom\n#gun,Comment,0,keep\n,Empty,0,keep\ngun,First,' + cost + ',keep\ngun,Second,2,keep\n',
      );
      files.set(root + '/data/weapons/gun.wpn', '{"id":"gun","projectileSpecId":"shot","turretSprite":"image.png"}');
      files.set(
        root + '/data/variants/sample.variant',
        '{"variantId":"sample","hullId":"ship","weaponGroups":[{"weapons":{"A":"gun","B":"gun"}}]}',
      );
    }
    const workspace = createBrowserWorkspace('light', () =>
      [coreRoot, local].map((root, index) => createWorkspaceProject(root, index, files)),
    );
    const sessionId = workspace.projects[1]!.manifest.sessionId;
    for (const core of [false, true]) {
      const selection = {
        core,
        tables: { weapons: ['OPs'], hullmods: ['cost_frigate'] },
        files: { variant: ['weaponGroups'], weapon: ['projectileSpecId'] },
      } satisfies T.EntityRecordSelection;
      const query = (id?: string) =>
        workspace.invoke('main', 'query_entity_records', { payload: { sessionId, ...selection, id } }) as Promise<T.EntityRecord[]>;
      const records = await query();
      expect(records).toHaveLength(4);
      expect(records[0]!.data).toEqual({ OPs: core ? '13' : '1.5' });
      const rows = records.filter((record) => record.kind === 'table');
      expect(rows).toHaveLength(2);
      expect(rows[0]!.rowKey).not.toBe(rows[1]!.rowKey);
      expect(records).toContainEqual({
        kind: 'file',
        entityKind: 'weapon',
        relPath: 'data/weapons/gun.wpn',
        name: '',
        id: 'gun',
        data: { projectileSpecId: 'shot' },
      });
      const groups = records.find((entry) => entry.id === 'sample')!.data;
      expect(groups).toEqual({ weaponGroups: [{ weapons: { A: 'gun', B: 'gun' } }] });
      expect(await query('gun')).toHaveLength(3);
      groups.weaponGroups = [];
      expect((await query('sample'))[0]!.data.weaponGroups).toHaveLength(1);
    }
  });
  it('projects coordinates only for the requested physical cell with duplicate headers and multiline values', async () => {
    const root = workspaceRoots[0]!;
    const files = new Map([
      [root + '/mod_info.json', '{"id":"local"}'],
      [root + '/data/weapons/weapon_data.csv', 'id,OPs,name,OPs\r\n#one,1,Ignore,2\r\ngun,1,"a\r\n星🚀","1.50"\r\ngun,12.5\r\n'],
    ]);
    const workspace = createBrowserWorkspace('light', () => [coreRoot, root].map((path, i) => createWorkspaceProject(path, i, files)));
    const sessionId = workspace.projects[1]!.manifest.sessionId;
    const query = async (rowKey?: string, column = 'OPs') =>
      (
        (await workspace.invoke('main', 'query_entity_records', {
          payload: {
            sessionId,
            id: 'gun',
            core: false,
            tables: { weapons: ['OPs'] },
            files: {},
            locate: rowKey ? { rowKey, column } : undefined,
          },
        })) as T.EntityRecord[]
      ).filter((item) => item.kind === 'table');
    const items = await query();
    expect(items.map((row) => [row.data.OPs, row.cell])).toEqual([
      ['1.50', undefined],
      ['12.5', undefined],
    ]);
    expect((await query(items[0]!.rowKey)).map((row) => row.cell)).toEqual([{ line: 4, column: 6, raw: '"1.50"' }, undefined]);
    expect((await query(items[1]!.rowKey)).map((row) => row.cell)).toEqual([undefined, { line: 5, column: 5, raw: '12.5' }]);
    expect((await query(items[0]!.rowKey, 'name'))[0]!.cell).toBeUndefined();
  });
  it('locates local CSV rows and JSON files by the identities owned by the sample session', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const entries = (await workspace.invoke('main', 'query_entity_locations', {
      payload: { sessionId: project.manifest.sessionId },
    })) as T.EntityLocationEntry[];
    const ship = project.tables.get('ships')!.rows.find((row) => row.data.id)!;
    expect(entries).toContainEqual({ kind: 'table', table: 'ships', id: ship.data.id, name: ship.data.name, rowKey: ship.rowKey });
    for (const item of entries) if (item.kind !== 'table') expect(project.entities.has(project.entityKey(item.kind, item.id))).toBe(true);
  });
  it.each(
    Object.values(JSON_DOCUMENT_DEFINITIONS).flatMap<{ kind: JsonDocumentKind; misc: MiscConfigDefinition | null; name: string }>(
      (definition) =>
        definition.kind === 'misc-config'
          ? MISC_CONFIG_DEFINITIONS.map((file) => ({ kind: definition.kind, misc: file, name: file.schema }))
          : [{ kind: definition.kind, misc: null, name: definition.kind }],
    ),
  )('reads and refreshes $name documents from current files with their versions', async ({ kind: documentKind, misc }) => {
    const kind = documentKind === 'mod-info' ? 'modInfo' : documentKind === 'misc-config' ? 'miscConfig' : documentKind;
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[2]!;
    if (misc) project.textFiles.set(project.manifest.modRoot + '/' + misc.path, JSON.stringify(miscConfigFixture(misc.kind)));
    const entity = [...project.entities.values()].find((entry) => entry.kind === kind);
    const origin: T.JsonDocumentOrigin =
      kind === 'modInfo'
        ? { kind }
        : kind === 'miscConfig'
          ? { kind, file: misc!.kind }
          : { kind: 'entity', target: { kind, id: entity!.id, relPath: entity!.target.write.relPath } };
    const relPath =
      kind === 'modInfo'
        ? 'mod_info.json'
        : kind === 'miscConfig'
          ? misc!.path
          : entity!.target.write.relPath + (kind === 'mission' ? '/descriptor.json' : '');
    const path = project.manifest.modRoot + '/' + relPath,
      key = kind === 'mission' ? 'descriptor' : 'file';
    const payload = { sessionId: project.manifest.sessionId, modRoot: project.manifest.modRoot, origin };
    const read = () =>
      workspace.invoke('main', 'read_json_document', { payload: { ...payload, relPath } }) as Promise<T.JsonDocumentFile | null>;
    const refresh = () => workspace.invoke('main', 'prepare_json_source_recovery', { payload }) as Promise<T.JsonRecoveryPlan>;
    const file = (await read())!;
    expect(file.document.source).toBe(project.textFiles.get(path));
    expect(projectJsonValue(file.document.content)).toEqual(JSON.parse(project.textFiles.get(path)!));
    expect(file.baseVersions).toEqual([project.version(path)]);
    const changed = { ...(projectJsonValue(file.document.content) as T.RowData), fixtureRefresh: true };
    project.textFiles.set(path, JSON.stringify(changed));
    project.versions.set(path, 'external');
    if (entity && kind !== 'mission') entity.composition = { layers: [], excluded: ['inherited'], replace: true };
    const plan = await refresh();
    const composition = misc ? project.model.miscFiles.find((entry) => entry.kind === misc.kind)?.composition : entity?.composition;
    expect(plan.composition).toEqual(composition ?? null);
    expect(plan.documents[key]!.source).toBe(project.textFiles.get(path));
    expect(projectJsonValue(plan.documents[key]!.content)).toEqual(changed);
    expect(plan.currentSources[key]).toEqual(changed);
    expect(plan.baseVersions).toEqual([project.version(path)]);
    expect(plan.missingPaths).toEqual([]);
    if (kind === 'mission') {
      expect(plan.currentSources.text).toBe((entity!.data as T.RowData).text);
      expect(plan.currentSources.index).toEqual({ rows: [{ data: (entity!.data as T.RowData).list, isComment: false }] });
    }
    project.textFiles.delete(path);
    expect(await read()).toBeNull();
    expect(await refresh()).toMatchObject({
      documents: {},
      currentSources: {},
      missingPaths: [path],
      baseVersions: [{ path, fingerprint: null }],
    });
  });
  it('saves and refreshes miscellaneous JSON through the document protocol', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const data = { fixtureSaved: true },
      relPath = 'data/config/settings.json';
    const payload = {
      sessionId: project.manifest.sessionId,
      modRoot: project.manifest.modRoot,
      kind: 'settings',
      document: jsonWriteFixture(data),
    };
    const result = (await workspace.invoke('main', 'save_misc_config', { payload })) as T.WriteResult<T.JsonFileContent>;
    expect(projectJsonValue(result.content!.value.content)).toEqual(data);
    const file = (await workspace.invoke('main', 'read_json_document', {
      payload: { sessionId: payload.sessionId, relPath },
    })) as T.JsonDocumentFile;
    expect(projectJsonValue(file.document.content)).toEqual(data);
    expect(file.baseVersions).toEqual(result.baseVersions);
  });
  it('uses all enabled catalogs but only earlier saved JSON layers, including after reordering and a write', async () => {
    const workspace = createBrowserWorkspace();
    const core = workspace.projects[0]!,
      first = workspace.projects[1]!,
      owner = workspace.projects[2]!,
      last = workspace.projects[3]!;
    const settings = 'data/config/settings.json';
    const ship = [...owner.entities.values()].find((entry) => entry.kind === 'ship')!;
    const rel = ship.target.write.relPath;
    for (const [entry, label] of [
      [core, 'base'],
      [first, 'before'],
      [last, 'after'],
    ] as const) {
      entry.textFiles.set(
        entry.manifest.modRoot + '/' + settings,
        JSON.stringify({ fps: label, colors: [label], enabled: false, zero: 0, none: null }),
      );
      entry.textFiles.set(entry.manifest.modRoot + '/' + rel, JSON.stringify({ hullId: ship.id, inherited: label }));
    }
    const receiver = owner.manifest.sessionId,
      a = first.manifest.sessionId,
      b = last.manifest.sessionId;
    const snapshots: T.ReferenceSources[] = [];
    await workspace.invoke('main', 'register_save_window', {
      channel: {
        onmessage: (event: T.ProjectSyncDelivery) => {
          if (event.kind === 'references') snapshots.push(event.snapshot);
        },
      },
    });
    const set = (sessionIds: string[], order: string[]) => workspace.invoke('main', 'set_reference_sources', { sessionIds, order });
    const read = async () => {
      const file = (await workspace.invoke('main', 'query_misc_config_file', {
        payload: { sessionId: receiver, kind: 'settings' },
      })) as T.MiscConfigFile;
      expect(file.composition.excluded).toHaveLength(30);
      const roots = (await workspace.invoke('main', 'code_editor_sources', { sessionId: receiver })) as T.CodeEditorSources;
      expect(roots.coreRoot).toBe(coreRoot);
      expect(roots.fileRoots.map((root) => root.modRoot)).toEqual(owner.sources().map((source) => source.manifest.modRoot));
      expect(Object.fromEntries(roots.tables)).toEqual(
        Object.fromEntries(TABLE_KEYS.map((table) => [table, owner.manifest.tableSummaries[table].path])),
      );
      expect(roots.compositionRoots).toEqual(file.composition.layers.map((layer) => layer.source.root));
      const obj = composeJson(file.data as T.RowData, file.composition);
      const record = (await workspace.invoke('main', 'query_entity', {
        payload: { sessionId: receiver, kind: 'ship', id: ship.id },
      })) as T.EntityData;
      return {
        settings: obj,
        spec: composeJson(record.data as T.RowData, record.composition!),
        sources: file.composition.layers.map((l) => l.source.root),
      };
    };
    await set([a, receiver, b], [a, receiver, b]);
    expect(snapshots.at(-1)!.order).toEqual([a, receiver, b]);
    expect(owner.sources()).toEqual([owner, first, last, core]);
    expect(await read()).toMatchObject({
      settings: { colors: ['base', 'before'], enabled: false, zero: 0, none: null, fps: 'base' },
      spec: { inherited: 'before' },
      sources: [coreRoot, first.manifest.modRoot],
    });
    await set([b, a], [b, a, receiver]);
    expect(owner.sources()).toEqual([owner, last, first, core]);
    expect(await read()).toMatchObject({ settings: { colors: ['base', 'after', 'before'] }, spec: { inherited: 'before' } });
    await workspace.invoke('main', 'save_project', {
      request: {
        id: 'write-settings',
        edits: [],
        action: {
          kind: 'save_misc_config',
          input: {
            sessionId: a,
            modRoot: first.manifest.modRoot,
            kind: 'settings',
            document: jsonWriteFixture({ colors: ['written'], fps: 9 }),
          },
        },
      },
    });
    expect(await read()).toMatchObject({ settings: { colors: ['base', 'after', 'written'], fps: 'base' } });
    expect(snapshots.at(-1)!.order).toEqual([b, a, receiver]);
    first.manifest.modInfo!.replace = [rel.replaceAll('/', '\\'), settings];
    await set([a, b], [a, b, receiver]);
    expect((await read()).spec).toEqual({ hullId: ship.id, inherited: 'before' });
    expect((await read()).settings.colors).toEqual(['base', 'written', 'after']);
    await set([], [receiver, b, a]);
    expect(await read()).toMatchObject({ settings: { colors: ['base'] }, spec: { inherited: 'base' }, sources: [coreRoot] });
  });
  it('retains the source input revision across consecutive saves and late window registration', async () => {
    const { workspace, project, label } = await createSessionRequest(workspaceRoots[0]!, 'owner');
    const updates: T.ReferenceSources[] = [];
    const channel = {
      onmessage: (value: T.ProjectSyncDelivery) => {
        if (value.kind === 'references') updates.push(value.snapshot);
      },
    };
    await workspace.invoke('main', 'register_save_window', { channel });
    const { sessionId } = project.manifest;
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [sessionId] });
    const revision = updates.at(-1)!.revision;
    workspace.externalUpdate();
    workspace.externalUpdate();
    await workspace.invoke(label, 'register_save_window', { channel });
    expect(updates).toHaveLength(5);
    expect(updates[2]!.revision).toBeGreaterThan(revision);
    expect(updates[3]!.revision).toBeGreaterThan(updates[2]!.revision);
    expect(updates[4]).toEqual(updates[3]);
    for (const snapshot of updates.slice(2)) expect(snapshot.retainedScope).toEqual({ sessionId, revision });
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [] });
    expect(updates.at(-1)!.retainedScope).toBeUndefined();
    expect(updates.at(-1)!.revision).toBeGreaterThan(updates[3]!.revision);
  });
  it('routes saved Java sources, retained drafts and reference removal to their code windows', async () => {
    const workspace = createBrowserWorkspace();
    const [owner, reference] = workspace.projects.slice(1, 3).map((project) => project.manifest);
    const open = async (manifest: T.ProjectManifest) => {
      const result = (await workspace.invoke('main', 'request_window', {
        payload: {
          identity: { type: 'code-editor', sessionId: manifest.sessionId, modRoot: manifest.modRoot },
          input: { kind: 'code-editor' },
          title: 'Code',
          width: 1120,
          height: 780,
          minWidth: 800,
          minHeight: 520,
        },
      })) as T.WindowRequestReceipt;
      const deliveries: T.ProjectSyncDelivery[] = [];
      await workspace.invoke(result.label, 'register_save_window', {
        channel: { onmessage: (value: T.ProjectSyncDelivery) => deliveries.push(value) },
      });
      return { deliveries, java: (action: Record<string, unknown>) => workspace.invoke(result.label, 'java_editor', { action }) };
    };
    const source = reference!.modRoot + '/src/pkg/Sample.java',
      note = reference!.modRoot + '/README.md';
    workspace.projects[2]!.textFiles.set(source, 'class Sample {}');
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [reference!.sessionId] });
    const first = await open(owner!),
      second = await open(reference!);
    await first.java({ kind: 'start' });
    await second.java({ kind: 'start' });
    const inspect = { kind: 'inspect', file: source, offset: 0, purpose: 'source' };
    const save = (path: string, text: string) =>
      workspace.invoke('main', 'save_project', {
        request: {
          id: 'save-fixture',
          edits: [],
          action: {
            kind: 'save_text_file',
            input: {
              sessionId: reference!.sessionId,
              modRoot: reference!.modRoot,
              path,
              text,
              baseVersions: [workspace.projects[2]!.version(path)],
            },
          },
        },
      });
    await expect(first.java(inspect)).resolves.toMatchObject({ result: { source: 'class Sample {}' } });
    await second.java({ kind: 'sync', documents: [{ file: source, source: 'class Draft {}', version: 2, edits: [] }] });
    first.deliveries.length = second.deliveries.length = 0;
    const main: T.ProjectSyncDelivery[] = [];
    await workspace.invoke('main', 'register_save_window', { channel: { onmessage: (value: T.ProjectSyncDelivery) => main.push(value) } });
    const direct = await save(source, 'class Updated {}');
    expect(direct).toMatchObject({ changes: [{ afterText: 'class Updated {}' }] });
    expect(second.deliveries[0]).toMatchObject({ kind: 'saved', event: { result: { changes: [{ afterText: 'class Updated {}' }] } } });
    expect(main.find((item) => item.kind === 'saved')).toMatchObject({
      event: { result: { fileTextOmitted: true, changes: [{ afterText: null, afterPath: source }] } },
    });
    const change = { modRoot: reference!.modRoot, sessions: [reference!.sessionId], sourcePaths: [source], configuration: false };
    expect(first.deliveries).toMatchObject([{ kind: 'references', event: { modRoot: '', result: { javaProjectChange: change } } }]);
    expect(second.deliveries).toMatchObject([{ kind: 'saved', event: { result: { javaProjectChange: change } } }, { kind: 'references' }]);
    await first.java({ kind: 'refreshSources', paths: [source], retained: [] });
    await second.java({ kind: 'refreshSources', paths: [source], retained: [source] });
    await expect(first.java(inspect)).resolves.toMatchObject({ result: { source: 'class Updated {}' } });
    await expect(second.java(inspect)).resolves.toMatchObject({ result: { source: 'class Draft {}' } });
    first.deliveries.length = second.deliveries.length = 0;
    await save(note, 'ordinary text');
    expect(first.deliveries).toMatchObject([{ kind: 'references' }]);
    for (const delivery of [...first.deliveries, ...second.deliveries])
      if (delivery.kind === 'saved' || delivery.kind === 'references') expect(delivery.event?.result.javaProjectChange).toBeUndefined();
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [] });
    expect(first.deliveries.at(-1)).toMatchObject({
      kind: 'references',
      event: { modRoot: '', result: { javaProjectChange: { configuration: true, sourcePaths: [], sessions: [], modRoot: null } } },
    });
    await first.java({ kind: 'configure' });
    await expect(first.java(inspect)).rejects.toMatchObject({ code: 'engine.source_unavailable' });
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [reference!.sessionId] });
    await first.java({ kind: 'configure' });
    await expect(first.java(inspect)).resolves.toMatchObject({ result: { source: 'class Updated {}' } });
    await workspace.invoke('main', 'close_project_session', { payload: { sessionId: reference!.sessionId } });
    expect(workspace.references).toEqual([]);
    expect(first.deliveries.at(-1)).toMatchObject({
      kind: 'references',
      snapshot: { sources: [] },
      event: { result: { javaProjectChange: { configuration: true } } },
    });
    await first.java({ kind: 'configure' });
    await expect(first.java(inspect)).rejects.toMatchObject({ code: 'engine.source_unavailable' });
  });
  it('delivers a text write with its own path, version and reusable receipt', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const path = project.manifest.modRoot + '/sample-text.txt';
    project.textFiles.set(path, 'baseline');
    project.write(null, null, [path]);
    const result = (await workspace.invoke('main', 'save_project', {
      request: {
        id: 'scope',
        edits: [],
        action: {
          kind: 'save_text_file',
          input: {
            sessionId: project.manifest.sessionId,
            modRoot: project.manifest.modRoot,
            path,
            text: 'saved',
            baseVersions: [project.version(path)],
          },
        },
      },
    })) as T.WriteResult;
    expect(result.invalidation.session).toBe(false);
    expect(result.invalidation.paths).toEqual([path]);
    expect(result.sessionUpdates[0]!.content.invalidation).toBe(result.invalidation);
    expect(result.changes).toMatchObject([{ afterPath: path, afterText: 'saved' }]);
    expect(result.baseVersions).toEqual([project.version(path)]);
  });
  it.each((['variant', 'skin'] as const).flatMap((kind) => (['create', 'save', 'rename'] as const).map((action) => ({ kind, action }))))(
    'delivers $kind identity and its actual path after $action',
    async ({ kind, action }) => {
      const workspace = createBrowserWorkspace();
      const project = workspace.projects.find(
        (owner) => owner.manifest.modRoot !== coreRoot && [...owner.entities.values()].some((entity) => entity.kind === kind),
      )!;
      const source = [...project.entities.values()].find((entity) => entity.kind === kind)!;
      const original = project.textFiles.get(source.target.write.path)!;
      const id = action === 'save' ? source.id : 'identity_fixture';
      const data = { ...(source.data as T.RowData), [kind === 'variant' ? 'variantId' : 'skinHullId']: id, displayName: 'Edited fixture' };
      const input: T.JsonFileSave = {
        sessionId: project.manifest.sessionId,
        modRoot: project.manifest.modRoot,
        previousId: action === 'rename' ? source.id : null,
        nextId: id,
        document: jsonWriteFixture(data),
        jsonWrite: {},
        relPath: action === 'save' ? source.target.write.relPath : null,
        baseVersions: action === 'create' ? [] : source.baseVersions,
      };
      const result = (await workspace.invoke('main', 'save_project', {
        request: {
          id: 'identity-fixture',
          edits: [],
          action: { kind: `${action === 'create' ? 'create' : 'save'}_${kind}_entity`, input },
        },
      })) as T.WriteResult<T.VariantFile | T.SkinFile>;
      const saved = jsonEntitySavedData(result);
      expect(result.identityChanges).toHaveLength(1);
      expect(saved).toMatchObject({ id, data, target: { state: 'existing', id } });
      expect(result.identityChanges[0]!.before.state).toBe(action === 'create' ? 'create' : 'existing');
      expect(saved.baseVersions).toEqual(
        action === 'rename' ? [project.version(source.target.write.path), project.version(saved.path)] : [project.version(saved.path)],
      );
      expect(JSON.parse(project.textFiles.get(saved.path)!)).toEqual(data);
      expect(project.history.undoStack).toHaveLength(1);
      if (action === 'save') expect(saved.path).toBe(source.target.write.path);
      else expect(project.textFiles.has(source.target.write.path)).toBe(action === 'create');
      project.undo();
      expect(project.textFiles.get(source.target.write.path)).toBe(original);
      if (action !== 'save') expect(project.textFiles.has(saved.path)).toBe(false);
    },
  );
  it('keeps browser faction lists, details and inherited media aligned', async () => {
    const workspace = createBrowserWorkspace(),
      local = workspace.projects[1]!,
      core = workspace.projects[0]!;
    const faction = [...local.entities.values()].find((entity) => entity.kind === 'faction')!;
    const source = [...core.entities.values()].find((entity) => entity.kind === 'faction')!;
    const id = faction.id;
    source.data = {
      ...(source.data as T.RowData),
      id,
      displayName: 'Inherited faction',
      logo: 'graphics/factions/inherited-logo.png',
      crest: 'graphics/factions/inherited-crest.png',
      color: [31, 97, 151, 255],
    };
    source.resourceRefs = core.resources('faction', id, source.data as T.RowData);
    source.document = jsonFileFixture(source.data);
    const layer = {
      source: { ...source.target.write, source: 'core' as const },
      version: { path: source.target.write.path, fingerprint: 'core-fixture' },
      data: source.data as T.RowData,
      replace: false,
    };
    faction.data = { id, localFlag: 'retained' };
    faction.document = jsonFileFixture(faction.data);
    faction.resourceRefs = {};
    faction.composition = { layers: [layer], excluded: [], replace: false };
    const query = (command: string, id: string) =>
      workspace.invoke('main', command, { payload: { sessionId: local.manifest.sessionId, kind: 'faction', id } });
    const list = await query('query_entity_list', '');
    const row = (list as T.EntityData[]).find((entity) => entity.id === id)!;
    const detail = (await query('query_entity', id)) as T.EntityData;
    expect(row.data).toEqual(detail.data);
    expect(row.data).toMatchObject({ id, localFlag: 'retained' });
    expect(row.composition).toEqual(detail.composition);
    expect(row.resourceRefs).toEqual(detail.resourceRefs);
    expect(row.resourceRefs.crest).toMatchObject({ source: 'core', relPath: 'graphics/factions/inherited-crest.png' });
    const summary = jsonDocumentSummary(
      { kind: 'faction', label: 'Faction', directory: 'data/world/factions', idField: 'id', icon: '' },
      jsonDocumentRecord(local.manifest.sessionId, local.manifest.modRoot, row),
    );
    expect(summary).toMatchObject({ title: 'Inherited faction', color: 'rgba(31, 97, 151, 1)' });
    expect(jsonDocumentMedia(jsonDocumentRecord(local.manifest.sessionId, local.manifest.modRoot, row))).toMatchObject({
      source: 'core',
      relPath: 'graphics/factions/inherited-crest.png',
    });
    expect(composeJson(faction.data as T.RowData, row.composition ?? undefined)).toEqual({
      ...(source.data as T.RowData),
      id,
      localFlag: 'retained',
    });
  });
  it.each(['read', 'overwrite', 'csv'] as const)(
    'handles invalid original content and rejects stale files in browser mode %s',
    async (mode) => {
      const workspace = createBrowserWorkspace(),
        project = workspace.projects[1]!;
      const root = project.manifest.modRoot,
        source = root + '/data/hulls/previous.ship',
        target = root + '/data/hulls/next.ship';
      project.textFiles.set(source, '{broken');
      const text = '{"hullId":"next","custom":true}';
      project.textFiles.set(target, text);
      project.write(null, { kind: 'csv', table: 'ships' }, [source, target]);
      const change: T.AssociatedSpecChange = {
        action: 'rename',
        previousId: 'previous',
        create: { kind: 'ship', id: 'next', hullName: 'CSV name' },
      };
      const plan = (
        (await workspace.invoke('main', 'prepare_csv_associated_specs', {
          payload: { sessionId: project.manifest.sessionId, table: 'ships', changes: [change] },
        })) as T.AssociatedSpecPreparation[]
      )[0]!;
      expect(plan.original!.problem).toBeTruthy();
      const resolution = {
        mode: mode === 'read' ? ('read' as const) : ('overwrite' as const),
        original: plan.original,
        destination: plan.destination,
      };
      const input = {
        sessionId: project.manifest.sessionId,
        table: 'ships',
        patches: [
          {
            rowKey: 'ships:new:0',
            action: 'upsert',
            row: { id: 'next', name: 'CSV name' },
            isComment: false,
            columns: ['id', 'name'],
            commentChanged: true,
          },
        ],
        associatedSpecs: mode === 'csv' ? [] : [{ change, target: plan.target, resolution }],
      };
      const before = project.history.undoStack.length;
      await workspace.invoke('main', 'save_csv_patch', { payload: input });
      expect(project.history.undoStack).toHaveLength(before + 1);
      expect(project.textFiles.has(source)).toBe(mode === 'csv');
      if (mode !== 'overwrite') expect(project.textFiles.get(target)).toBe(text);
      else expect(JSON.parse(project.textFiles.get(target)!).custom).toBeUndefined();
      project.undo();
      project.textFiles.set(target, '{"hullId":"next","changed":true}');
      const rows = structuredClone(project.tables.get('ships')!.rows);
      await expect(
        workspace.invoke('main', 'save_csv_patch', {
          payload: { ...input, associatedSpecs: [{ change, target: plan.target, resolution }] },
        }),
      ).rejects.toThrow('关联文件已变化');
      expect(project.tables.get('ships')!.rows).toEqual(rows);
    },
  );
  it.each(
    TABLE_KEYS.filter((table) => associatedSpecKind(table)).flatMap((table) =>
      [false, true].flatMap((rename) => (['read', 'overwrite'] as const).map((mode) => ({ table, rename, mode }))),
    ),
  )('prepares and replays $table files, rename=$rename, mode=$mode', async ({ table, rename, mode }) => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const kind = associatedSpecKind(table)!;
    const extension = { ship: 'ship', weapon: 'wpn', skill: 'skill', system: 'system' }[kind];
    const directory = { ship: 'data/hulls', weapon: 'data/weapons', skill: 'data/characters/skills', system: 'data/shipsystems' }[kind];
    const field = kind === 'ship' ? 'hullId' : 'id';
    const destination = project.manifest.modRoot + '/' + directory + '/nested/prepared.' + extension;
    const targetText = JSON.stringify({ [field]: 'prepared', custom: 'preserve destination' }, null, 4) + '\n';
    const old = project.manifest.modRoot + '/' + directory + '/original.' + extension;
    project.textFiles.set(destination, targetText);
    if (rename) project.textFiles.set(old, JSON.stringify({ [field]: 'original', custom: 'preserve source', specClass: 'beam' }));
    project.write(null, { kind: 'csv', table }, [destination, ...(rename ? [old] : [])]);
    const create: T.AssociatedSpecCreateParams =
      kind === 'ship'
        ? { kind, id: 'prepared', hullName: 'CSV name' }
        : kind === 'weapon'
          ? { kind, id: 'prepared', specClass: 'beam' as const }
          : { kind, id: 'prepared' };
    const change: T.AssociatedSpecChange = rename ? { action: 'rename', previousId: 'original', create } : { action: 'create', create };
    const input = { sessionId: project.manifest.sessionId, table, changes: [change] };
    const plans = (await workspace.invoke('main', 'prepare_csv_associated_specs', {
      payload: input,
    })) as T.AssociatedSpecPreparation[];
    const plan = plans[0]!;
    const beforeHistory = project.history.undoStack.length;
    const saved = (await workspace.invoke('main', 'save_csv_patch', {
      payload: {
        sessionId: project.manifest.sessionId,
        table,
        patches: [
          {
            rowKey: table + ':new:0',
            action: 'upsert',
            row: { id: 'prepared', name: 'CSV name' },
            isComment: false,
            columns: ['id', 'name'],
            commentChanged: true,
          },
        ],
        associatedSpecs: [{ change, target: plan.target, resolution: { mode, original: plan.original, destination: plan.destination } }],
      },
    })) as T.WriteResult;
    expect(saved.history.undoStack).toHaveLength(beforeHistory + 1);
    expect(saved.content).toMatchObject({
      target: { kind: 'csv', table },
      value: { table, baseVersions: [saved.baseVersions[0]], rows: [project.tables.get(table)!.rows.at(-1)] },
    });
    if (mode === 'read') expect(project.textFiles.get(destination)).toBe(targetText);
    else expect(JSON.parse(project.textFiles.get(destination)!)[field]).toBe('prepared');
    if (rename) expect(project.textFiles.has(old)).toBe(false);
    expect(workspace.calls.filter((call) => call.command === 'prepare_csv_associated_specs')).toHaveLength(1);
    project.undo();
    expect(project.textFiles.get(destination)).toBe(targetText);
    if (rename) expect(project.textFiles.has(old)).toBe(true);
    project.undo('redo');
    if (rename) expect(project.textFiles.has(old)).toBe(false);
  });
  it('round trips the physical CSV records and returns only submitted rows in saved order', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const { sessionId, modRoot } = project.manifest;
    const path = modRoot + '/data/weapons/weapon_data.csv';
    const id = String(project.tables.get('weapons')!.rows[0]!.data.id);
    const original =
      'name,id,notes\r\n#"disabled, name",' +
      id +
      ',hold\r\n\r\n,,\r\n"#literal",literal,"with\r\n\r\nlines"\r\nActive,' +
      id +
      ',before\r\n';
    const literal = modRoot + '/data/weapons/literal.wpn';
    project.textFiles.set(literal, JSON.stringify({ id: 'literal' }));
    project.textFiles.set(path, original);
    project.write(null, { kind: 'csv', table: 'weapons' }, [path, literal]);
    const read = async () =>
      workspace.invoke('main', 'query_csv_table_index', {
        payload: { sessionId, table: 'weapons', validationColumns: ['name', 'id'], initialCount: 15, search: null, searchField: 'id-name' },
      }) as Promise<T.CsvTableIndex>;
    const before = await read();
    expect(before.totalRows).toBe(5);
    expect(before.rows.map(({ data, isComment }) => [data, isComment])).toEqual([
      [{ name: '#disabled, name', id, notes: 'hold' }, true],
      [{}, false],
      [{ name: '', id: '', notes: '' }, false],
      [{ name: '#literal', id: 'literal', notes: 'with\n\nlines' }, false],
      [{ name: 'Active', id, notes: 'before' }, false],
    ]);
    expect(before.validationRows[1]!.data).toEqual({});
    expect(project.manifest.tableEntitySummaries.weapons).toBe(project.manifest.entitySummaries.weapons);
    const active = before.rows[4]!;
    const input: T.CsvSave = {
      sessionId,
      modRoot,
      table: 'weapons',
      baseVersions: before.baseVersions,
      associatedSpecs: [],
      patches: [
        {
          action: 'upsert',
          rowKey: active.rowKey,
          columns: ['notes'],
          row: { name: 'stale', notes: 'after' },
          commentChanged: false,
          isComment: false,
        },
        {
          action: 'upsert',
          rowKey: 'weapons:new:0',
          columns: ['name', 'id', 'notes'],
          row: { name: '#disabled', id: 'off', notes: 'side' },
          commentChanged: true,
          isComment: true,
        },
        { action: 'upsert', rowKey: 'weapons:new:1', columns: [], row: {}, commentChanged: true, isComment: false },
      ],
      rowOrder: ['weapons:new:0', ...before.rowKeys, 'weapons:new:1'],
    };
    const saved = (await workspace.invoke('main', 'save_project', {
      request: { id: 'physical-rows', edits: [], action: { kind: 'save_csv_patch', input } },
    })) as T.WriteResult<T.CsvSavedRows>;
    const expected = original.replace('\r\n', '\r\n#disabled,off,side\r\n').replace('before\r\n', 'after\r\n,,\r\n');
    expect(project.textFiles.get(path)).toBe(expected);
    const current = await read();
    expect(current.totalRows).toBe(7);
    expect(current.rowKeys.slice(1, -1)).toEqual(before.rowKeys);
    expect(saved.keyMap).toEqual([
      { previousKey: 'weapons:new:0', nextKey: current.rowKeys[0], rowIndex: 0 },
      { previousKey: 'weapons:new:1', nextKey: current.rowKeys[6], rowIndex: 6 },
    ]);
    expect(saved.content!.value).toEqual({
      table: 'weapons',
      previousVersion: before.baseVersions[0],
      rows: [current.rows[0], current.rows[5], current.rows[6]],
      baseVersions: [project.version(path)],
    });
    expect(current.rows[0]!.isComment).toBe(true);
    expect(current.rows[5]!.data).toEqual({ name: 'Active', id, notes: 'after' });
    expect(current.rows[6]!.data).toEqual({ name: '', id: '', notes: '' });
    const catalog = project.model.catalog('weapons').filter((entry) => entry.source.root === modRoot);
    expect(catalog.map((item) => item.id)).toEqual(['literal', id]);
    const options = (await workspace.invoke('main', 'query_csv_source_options', {
      payload: { sessionId, source: 'csv:weapons.id' },
    })) as T.SourceOptionGroup[];
    expect(options.find((group) => group.origin === 'mod')!.options.map((option) => option.value)).toEqual(['literal', id]);
    const snapshot = project.graph('weapon', id);
    const key = snapshot.bindings.csv!;
    const record = snapshot.records.find((row) => row.key === key)!;
    expect(jointObject(record.value)).toEqual(current.rows[5]!.data);
    expect(record.target).toMatchObject({ rowKey: active.rowKey });
    expect(project.entities.get(project.entityKey('weapon', id))!.target.linkedRecord).toMatchObject({ rowKey: active.rowKey });
    project.saveJoint({
      snapshot,
      values: { [key]: { state: 'present', value: { id, notes: 'joint' } } },
      documents: {},
      csvColumns: { [key]: ['notes'] },
      baseVersions: snapshot.baseVersions,
      jsonWrite: {},
      createOverrides: [],
    });
    expect(project.textFiles.get(path)).toBe(expected.replace('after', 'joint'));
    project.undo();
    expect(project.textFiles.get(path)).toBe(expected);
    project.undo();
    expect(project.textFiles.get(path)).toBe(original);
    project.undo('redo');
    expect(project.textFiles.get(path)).toBe(expected);
    expect((await read()).rows.map(({ data, isComment }) => [data, isComment])).toEqual(
      current.rows.map(({ data, isComment }) => [data, isComment]),
    );
  });
  it('keeps duplicate headers, short records and extra cells while changing comment state', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const { sessionId, modRoot } = project.manifest;
    const path = modRoot + '/data/hulls/wing_data.csv';
    const original = 'name,"id",value,value,,\n"#entry",first,001,2.0,extra\n#short\n #spaced,second,""\nplain,third,3.0,4.0';
    project.textFiles.set(path, original);
    project.write(null, { kind: 'csv', table: 'wings' }, [path]);
    const { header, rows } = project.tables.get('wings')!;
    expect(header).toEqual(['name', 'id', 'value', 'value']);
    expect(rows.map(({ data, isComment }) => [data, isComment])).toEqual([
      [{ name: '#entry', id: 'first', value: '2.0' }, false],
      [{ name: '#short' }, true],
      [{ name: ' #spaced', id: 'second', value: '"' }, false],
      [{ name: 'plain', id: 'third', value: '4.0' }, false],
    ]);
    expect(project.manifest.tableEntitySummaries.wings).toBe(3);
    const input: T.CsvSave = {
      sessionId,
      modRoot,
      table: 'wings',
      baseVersions: [project.version(path)],
      rowOrder: null,
      associatedSpecs: [],
      patches: [
        { action: 'upsert', rowKey: rows[0]!.rowKey, columns: ['value'], row: { value: '7.0' }, commentChanged: false, isComment: false },
        {
          action: 'upsert',
          rowKey: rows[3]!.rowKey,
          columns: ['name'],
          row: { name: '#disabled, third' },
          commentChanged: true,
          isComment: true,
        },
      ],
    };
    await workspace.invoke('main', 'save_csv_patch', { payload: input });
    expect(project.textFiles.get(path)).toBe(original.replace('2.0', '7.0').replace('plain', '#"disabled, third"'));
    expect(project.manifest.tableEntitySummaries.wings).toBe(2);
    const next = project.tables.get('wings')!.rows;
    expect(next[3]).toMatchObject({ rowKey: rows[3]!.rowKey, isComment: true, data: { name: '#disabled, third' } });
    await workspace.invoke('main', 'save_csv_patch', {
      payload: {
        ...input,
        patches: [
          {
            action: 'upsert',
            rowKey: next[3]!.rowKey,
            columns: ['name'],
            row: { name: '#literal' },
            commentChanged: true,
            isComment: false,
          },
        ],
      },
    });
    expect(project.textFiles.get(path)).toBe(original.replace('2.0', '7.0').replace('plain', '"#literal"'));
    expect(project.manifest.tableEntitySummaries.wings).toBe(3);
  });
  it('edits the last present duplicate and retains its value when a later column extends the row', () => {
    const text =
      'id,field,field,notes\r\none,first\r\ntwo,first,second\r\nthree,first,,end\r\nfour,first,""\r\n#off,original\r\n\r\n,,,\r\n';
    const file = readGameCsv(text);
    expect(file.render()).toBe(text);
    expect(file.rows.map((row) => row.data.field)).toEqual(['first', 'second', '', '"', 'original', undefined, '']);
    file.rows[0]!.data.field = 'edited';
    file.rows[4]!.data.field = 'comment';
    const changed = text.replace('#off,original', '#off,comment');
    expect(file.render()).toBe(changed.replace('one,first', 'one,edited'));
    file.rows[0]!.data.notes = 'end';
    expect(file.render()).toBe(changed.replace('one,first', 'one,first,edited,end'));
    expect(readGameCsv(file.render()).rows).toEqual(file.rows);
    file.rows[0]!.data.notes = 'with\rcarriage';
    expect(() => file.render()).toThrow('CSV 单元格无法保留回车字符');
  });
  it('restores the missing table header and keeps source keys separate from local rows', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const table = 'weapons';
    const { sessionId, modRoot } = project.manifest;
    const core = workspace.projects[0]!;
    const relative = core.manifest.tableSummaries.weapons.path;
    const path = modRoot + '/' + relative;
    project.textFiles.delete(path);
    project.write(null, { kind: 'csv', table }, [path]);
    expect(project.manifest.associatedSpecTables).toContain(table);
    const options = { sessionId, table, initialCount: 1, validationColumns: ['id'], search: null, searchField: 'id' };
    const local = (await workspace.invoke('main', 'query_csv_table_index', { payload: options })) as T.CsvTableIndex;
    expect(local.rows).toEqual([]);
    expect(local.header).toEqual(core.tables.get(table)!.header);
    const source = (await workspace.invoke('main', 'query_csv_table_index', {
      payload: { ...options, source: { source: 'core', root: coreRoot, path: coreRoot + '/' + relative, relPath: relative } },
    })) as T.CsvTableIndex;
    expect(source.rows).toEqual([]);
    expect(source.rowKeys[0]).toBe('weapons:source:0');
    expect(source.validationRows[0]).toEqual({
      rowKey: 'weapons:source:0',
      isComment: false,
      data: { id: core.tables.get(table)!.rows[0]!.data.id },
    });
    const payload: T.CsvSave = {
      sessionId,
      modRoot,
      table,
      baseVersions: local.baseVersions,
      associatedSpecs: [],
      rowOrder: null,
      patches: [
        {
          action: 'upsert',
          rowKey: 'weapons:new:0',
          columns: ['name', 'id'],
          row: { name: 'First', id: 'first' },
          isComment: false,
          commentChanged: true,
        },
      ],
    };
    const result = (await workspace.invoke('main', 'save_csv_patch', { payload })) as T.WriteResult<T.CsvSavedRows>;
    expect(result.content!.value.previousVersion).toEqual({ path, fingerprint: null });
    const created = (await workspace.invoke('main', 'query_csv_table_index', { payload: options })) as T.CsvTableIndex;
    expect(created.rows[0]).toMatchObject({ data: { id: 'first', name: 'First' }, rowKey: result.keyMap[0]!.nextKey });
    expect(created.rows).toEqual(result.content!.value.rows);
    project.undo();
    expect(project.textFiles.has(path)).toBe(false);
  });
  it('returns an empty preview for draft and comment rows', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const payload = { sessionId: project.manifest.sessionId, table: 'ships' };
    expect(await workspace.invoke('main', 'query_csv_row_preview', { payload: { ...payload, rowKey: 'ships:new:0' } })).toEqual({
      resourceRef: null,
    });
    const row = project.tables.get('ships')!.rows[0]!;
    row.isComment = true;
    expect(await workspace.invoke('main', 'query_csv_row_preview', { payload: { ...payload, rowKey: row.rowKey } })).toEqual({
      resourceRef: null,
    });
  });
  it('preserves independent duplicate row identities through consecutive saves and reloads', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const original = structuredClone(project.tables.get('ships')!.rows);
    const save = async (rowKey: string, data: T.RowData, order: string[]) =>
      workspace.invoke('main', 'save_csv_patch', {
        payload: {
          sessionId: project.manifest.sessionId,
          table: 'ships',
          patches: [{ rowKey, action: 'upsert', row: data, isComment: false, columns: Object.keys(data), commentChanged: true }],
          rowOrder: order,
          associatedSpecs: [],
        },
      }) as Promise<T.WriteResult<null>>;
    const result = await save('ships:new:0', { ...original[0]!.data }, [
      original[0]!.rowKey,
      'ships:new:0',
      ...original.slice(1).map((row) => row.rowKey),
    ]);
    const saved = project.tables.get('ships')!.rows;
    expect(result.keyMap).toEqual([{ previousKey: 'ships:new:0', nextKey: saved[1]!.rowKey, rowIndex: 1 }]);
    expect(new Set(saved.map((row) => row.rowKey)).size).toBe(original.length + 1);
    expect(saved[0]!.data).toEqual(saved[1]!.data);
    const copiedKey = saved[1]!.rowKey;
    await save(
      copiedKey,
      { ...saved[1]!.data, name: 'Independent copy' },
      saved.map((row) => row.rowKey),
    );
    project.write(null, { kind: 'csv', table: 'ships' }, []);
    const reloaded = project.tables.get('ships')!.rows;
    expect(reloaded.map((row) => row.rowKey)).toEqual(saved.map((row) => row.rowKey));
    expect(reloaded[0]!.data).toEqual(original[0]!.data);
    expect(reloaded[1]!.data.name).toBe('Independent copy');
  });
  it('preserves the exact source of every unedited sample CSV', () => {
    const workspace = createBrowserWorkspace();
    const paths: string[] = [];
    for (const project of workspace.projects)
      for (const [path, text] of project.textFiles)
        if (path.endsWith('.csv')) {
          expect(readGameCsv(text).render(), path).toBe(text);
          paths.push(path);
        }
    expect(paths).toHaveLength(56);
  });
  it('registers every image in the sample directories', () => {
    const paths = Object.keys(import.meta.glob('../game/**/*.{png,jpg,jpeg}'));
    expect(new Set(gameImages.keys())).toEqual(new Set(paths.map((path) => gameRoot + path.slice('../game'.length))));
  });
  it('resolves the actual effect textures of every sampled beam and projectile through both query paths', async () => {
    const workspace = createBrowserWorkspace();
    const counts = { beam: 0, ballisticAsBeam: 0, ballistic: 0, missile: 0 };
    const paths = new Set<string>();
    let loaded = 0;
    for (const project of workspace.projects) {
      const { sessionId, modRoot } = project.manifest;
      for (const entity of project.entities.values()) {
        if (entity.kind !== 'weapon' && entity.kind !== 'projectile') continue;
        const draft = entity.kind === 'weapon' ? ((entity.data as T.RowData).spec as T.RowData) : (entity.data as T.RowData);
        if (entity.kind === 'weapon' && draft.specClass !== 'beam') continue;
        const group =
          entity.kind === 'weapon'
            ? 'beam'
            : draft.spawnType === 'BALLISTIC_AS_BEAM'
              ? 'ballisticAsBeam'
              : draft.specClass === 'missile'
                ? 'missile'
                : 'ballistic';
        counts[group]++;
        const keys = [
          'hitGlow',
          ...(group === 'missile'
            ? ['contrailTexture']
            : group === 'ballistic'
              ? ['projectileTrail', 'projectileBody']
              : ['fringeTexture', 'coreTexture']),
        ];
        const payload = { sessionId, kind: entity.kind, id: entity.id };
        const saved = (await workspace.invoke('main', 'query_entity', { payload })) as T.EntityData;
        const current = (await workspace.invoke('main', 'query_draft_resources', { payload: { ...payload, draft } })) as Record<
          string,
          T.ResourceRef
        >;
        const resources = keys.map((key) => {
          const resource = saved.resourceRefs[key]!;
          expect(resource).toMatchObject({ ownerId: entity.id, key, ownerKind: 'weapon' });
          expect(current[key]).toEqual(resource);
          if (resource.source === 'core') paths.add(resource.relPath);
          return resource;
        });
        const result = (await workspace.invoke('main', 'query_resource_data_urls', {
          payload: { sessionId, resources },
        })) as T.ResourceDataUrlBatchResult;
        expect(result.entries).toHaveLength(keys.length);
        for (const entry of result.entries) {
          expect(entry.dataUrl, entity.id + ' ' + entry.relPath).toBeTruthy();
          expect(entry.dataUrl).toBe(gameImages.get((entry.source === 'core' ? coreRoot : modRoot) + '/' + entry.relPath));
          loaded++;
        }
      }
    }
    expect(counts).toEqual({ beam: 11, ballisticAsBeam: 19, ballistic: 17, missile: 19 });
    expect(loaded).toBe(179);
    expect(paths).toEqual(
      new Set(
        [
          'hit_glow',
          'beamcore',
          'beamfringe',
          'beamcoreb',
          'beamfringeb',
          'beam_laser_core',
          'beam_laser_fringe',
          'beam_rough2_core',
          'beam_rough2_fringe',
          'contrail64b',
          'projbody',
          'projtrail',
        ].map((name) => 'graphics/fx/' + name + '.png'),
      ),
    );
  });
  it('delivers both field and render keys for every explicit beam texture pair', async () => {
    const workspace = createBrowserWorkspace();
    const tested = new Set<string>();
    for (const project of workspace.projects) {
      const sessionId = project.manifest.sessionId;
      for (const entity of project.entities.values()) {
        if (entity.kind !== 'weapon') continue;
        const draft = (entity.data as T.RowData).spec as T.RowData;
        if (!Array.isArray(draft.textureType)) continue;
        tested.add(entity.id);
        const query = async (kind: 'weapon' | 'projectile', draft: T.RowData) =>
          (await workspace.invoke('main', 'query_draft_resources', { payload: { sessionId, kind, id: entity.id, draft } })) as Record<
            string,
            T.ResourceRef
          >;
        for (const resources of [
          entity.resourceRefs,
          await query('weapon', draft),
          await query('projectile', { textureType: draft.textureType, spawnType: 'BALLISTIC_AS_BEAM' }),
        ]) {
          for (const [index, key] of ['fringeTexture', 'coreTexture'].entries()) {
            const ref = resources[key]!;
            expect(ref).toMatchObject({ ownerId: entity.id, source: 'mod', relPath: draft.textureType[index], key });
            const field = 'textureType[' + index + ']';
            expect(resources[field]).toEqual({ ...ref, key: field });
          }
          const result = (await workspace.invoke('main', 'query_resource_data_urls', {
            payload: { sessionId, resources: [resources.fringeTexture, resources.coreTexture] },
          })) as T.ResourceDataUrlBatchResult;
          expect(result.entries.map((entry) => entry.dataUrl)).toEqual(
            draft.textureType.map((item) => gameImages.get(project.manifest.modRoot + '/' + String(item))),
          );
          expect(result.entries.every((entry) => entry.dataUrl)).toBe(true);
        }
      }
    }
    expect(tested.size).toBe(4);
  });
  it('delivers preview-only weapon frame references with stable numbering', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[0]!,
      payload = {
        sessionId: project.manifest.sessionId,
        kind: 'weapon',
        id: 'animation_fixture',
        draft: { specClass: 'beam', numFrames: 4, turretSprite: 'graphics/example00.png', hardpointSprite: 'graphics/single.png' },
      };
    const read = (query: T.DraftResourcesPayload) => workspace.invoke('main', 'query_draft_resources', { payload: query });
    const base = (await read({ ...payload, kind: 'weapon' })) as Record<string, T.ResourceRef>;
    expect(Object.entries(base).map(([key, resource]) => [key, resource.relPath, resource.source])).toEqual([
      ['turretSprite', 'graphics/example00.png', 'core'],
      ['hardpointSprite', 'graphics/single.png', 'core'],
      ['hitGlow', 'graphics/fx/hit_glow.png', 'core'],
      ['fringeTexture', 'graphics/fx/beamfringeb.png', 'core'],
      ['coreTexture', 'graphics/fx/beamcoreb.png', 'core'],
    ]);
    const frames = (await read({ ...payload, kind: 'weapon', weaponAnimationFrames: true })) as Record<string, T.ResourceRef>;
    expect(Object.entries(frames).map(([key, resource]) => [key, resource.relPath, resource.source])).toEqual([
      ['turretSprite[1]', 'graphics/example01.png', 'core'],
      ['turretSprite[2]', 'graphics/example02.png', 'core'],
      ['turretSprite[3]', 'graphics/example03.png', 'core'],
    ]);
  });
  it('pages texture directories by actual path and hands off the owning resource to the media query', async () => {
    const workspace = createBrowserWorkspace();
    const { sessionId } = workspace.projects.find(({ manifest }) => manifest.modRoot.endsWith('/Polaris_Prime'))!.manifest;
    const ref = workspace.projects.find(({ manifest }) => manifest.modRoot.endsWith('/Kratogen_TA'))!.manifest;
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [ref.sessionId] });
    const read = async (directory: string, children = true) =>
      (
        (await workspace.invoke('main', 'query_image_source_options', {
          payload: { sessionId, directories: [directory], children, missionId: null },
        })) as T.SourceOptionGroup[]
      ).flatMap((g) => g.options);
    const top = await read('.');
    expect(top.filter((o) => o.value === 'graphics/')).toEqual([expect.objectContaining({ label: 'graphics', resourceRef: null })]);
    expect(top.some((o) => o.value.startsWith('graphics/portraits'))).toBe(false);
    const path = 'graphics/portraits/Kratogen_m_1.png';
    const resource = (await read('graphics/portraits')).find((o) => o.value === path)!.resourceRef!;
    expect(resource).toMatchObject({
      source: 'reference',
      ownerKind: 'texture',
      relPath: path,
      reference: { sessionId: ref.sessionId, modRoot: ref.modRoot },
    });
    const media = (await workspace.invoke('main', 'query_resource_data_urls', {
      payload: { sessionId, resources: [resource] },
    })) as T.ResourceDataUrlBatchResult;
    expect(media.entries[0]!.dataUrl).toBe(gameImages.get(ref.modRoot + '/' + path));
    expect((await read('graphics', false)).find((o) => o.value === path)!.resourceRef).toBeNull();
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [] });
    expect((await read('graphics/portraits')).some((o) => o.value === path)).toBe(false);
  });
  it('delivers resource failures per item and withdraws closed reference sources', async () => {
    const workspace = createBrowserWorkspace(),
      owner = workspace.projects[0]!,
      external = workspace.projects[1]!;
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [external.manifest.sessionId] });
    const resource = Object.values(
      [...external.entities.values()].find((entity) => Object.keys(entity.resourceRefs).length)!.resourceRefs,
    )[0]!;
    const reference: T.ResourceRef = {
      ...resource,
      source: 'reference',
      reference: {
        sessionId: external.manifest.sessionId,
        modRoot: external.manifest.modRoot,
      },
    };
    const read = (resources: T.ResourceRef[]) =>
      workspace.invoke('main', 'query_resource_data_urls', {
        payload: { sessionId: owner.manifest.sessionId, resources },
      }) as Promise<T.ResourceDataUrlBatchResult>;
    const mixed = await read([reference, { ...reference, reference: undefined }]);
    expect(mixed.entries[0]!.error).toBeUndefined();
    expect(mixed.entries[1]).toMatchObject({ dataUrl: null, error: { code: 'reference.unavailable' } });
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [] });
    expect((await read([reference])).entries[0]!.error?.code).toBe('reference.unavailable');
  });
  it('scans Mod metadata from its files through saves and sample restoration', async () => {
    const workspace = createBrowserWorkspace(),
      owner = workspace.projects[1]!,
      original = structuredClone(owner.manifest.modInfo!);
    const scan = async () => (await workspace.invoke('main', 'scan_game_overview')) as T.GameOverviewData;
    const read = async () =>
      (await workspace.invoke('main', 'read_json_document', {
        payload: { sessionId: owner.manifest.sessionId, relPath: 'mod_info.json' },
      })) as T.JsonDocumentFile;
    expect(projectJsonValue((await read()).document.content)).toEqual(original);
    expect((await scan()).mods[0]).toMatchObject({
      id: original.id,
      name: original.name,
      version: formatModVersion(original.version),
      description: original.description,
    });
    await workspace.invoke('main', 'save_mod_info', {
      payload: {
        sessionId: owner.manifest.sessionId,
        document: jsonWriteFixture({ ...original, name: 'Edited metadata', version: '2.4', description: 'Saved description' }),
      },
    });
    workspace.reopen();
    expect((await scan()).mods[0]).toMatchObject({ name: 'Edited metadata', version: '2.4', description: 'Saved description' });
    expect(projectJsonValue((await read()).document.content)).toMatchObject({ name: 'Edited metadata', version: '2.4' });
    workspace.restoreSample();
    expect((await scan()).mods[0]).toMatchObject({
      name: original.name,
      version: formatModVersion(original.version),
      description: original.description,
    });
    expect(workspace.state.mods[0]!.version).toBe(formatModVersion(original.version));
  });

  it('reads each distinct validation identity once per source and follows composed weapon and skin references', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const core = workspace.projects[0]!;
    const local = [...project.entities.values()].find(({ kind }) => kind === 'weapon')!;
    const shot = [...core.entities.values()].find(
      ({ kind, id }) => kind === 'projectile' && !project.entities.has(project.entityKey(kind, id)),
    )!;
    const path = coreRoot + '/' + local.target.write.relPath;
    const layer = {
      source: { ...local.target.write, source: 'core' as const, root: coreRoot, path },
      version: { path, fingerprint: '1' },
      data: { projectileSpecId: shot.id },
      replace: false,
    };
    (local.data as T.RowData).spec = { id: local.id };
    local.composition = { layers: [layer], excluded: [], replace: false };
    const skin = core.entities.get(core.entityKey('skin', 'wolf_d_pirates'))!;
    const variant = [...project.entities.values()].find(({ kind }) => kind === 'variant')!;
    variant.data = { variantId: variant.id, hullId: skin.id };
    const { sessionId, modRoot } = project.manifest;
    project.textFiles.set(modRoot + '/src/test/Outer.java', 'class Outer {}');
    project.textFiles.set(modRoot + '/test/Binary.class', '');
    const entities = [local, variant, local].map(({ kind, id }) => ({ kind, id }));
    const scans = project.sources().map((source) => vi.spyOn(source.entities, 'values'));
    const reads = project.sources().map((source) => vi.spyOn(source.entities, 'get'));
    const context = (await workspace.invoke('main', 'query_csv_validation', {
      payload: {
        sessionId,
        entities,
        sources: [],
        files: ['__proto__'],
        classes: ['__proto__', 'test.Outer$Nested', 'test.Binary', 'test.Missing'],
      },
    })) as T.CsvValidationContext;
    expect(context.entities).toEqual({
      ['weapon:' + local.id]: { id: local.id, projectileSpecId: shot.id },
      ['projectile:' + shot.id]: shot.data,
      ['variant:' + variant.id]: variant.data,
      ['skin:' + skin.id]: skin.data,
      'ship:wolf': core.entities.get(core.entityKey('ship', 'wolf'))!.data,
    });
    expect(scans.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    expect(reads[0]!.mock.calls.map(([key]) => key)).toEqual([
      'weapon:' + local.id,
      'variant:' + variant.id,
      'projectile:' + shot.id,
      'ship:' + skin.id,
      'skin:' + skin.id,
      'ship:wolf',
    ]);
    expect(Object.entries(context.files)).toEqual([['__proto__', false]]);
    expect(Object.entries(context.classes)).toEqual([
      ['__proto__', false],
      ['test.Outer$Nested', true],
      ['test.Binary', true],
      ['test.Missing', false],
    ]);
    expect(entities).toHaveLength(3);
  });

  it('keeps the first source and row for each literal ID and resolves catalog tokens separately', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const core = workspace.projects[0]!,
      other = workspace.projects[2]!;
    const { sessionId } = project.manifest;
    await workspace.invoke('main', 'set_reference_sources', { sessionIds: [other.manifest.sessionId] });
    const rows = (...data: T.RowData[]) => data.map((data, i) => ({ rowKey: String(i), data, isComment: data.name === '#disabled' }));
    let reads = 0;
    project.tables.get('industries')!.rows = rows(
      { name: '#disabled', id: 'comment', tags: 'disabled' },
      {
        get id() {
          reads++;
          return 'first';
        },
        name: '第一项',
        image: 'graphics/a.png',
        tags: 'new_tag, command, , farming, command',
      },
      { id: 'first', name: 'duplicate', image: 'graphics/b.png', tags: 'extra' },
      { id: 'music', name: 'music' },
      { id: '  exact, value ', displayName: '保留原文' },
      { id: '   ' },
    );
    other.tables.get('industries')!.rows = rows(
      { id: 'first', tags: 'extra' },
      { id: 'other', name: '引用', image: 'graphics/c.png', tags: 'new_tag, added' },
    );
    core.tables.get('industries')!.rows = rows(
      { id: 'other' },
      { id: 'core', name: '原版', tags: 'added, last' },
      { name: '#disabled', id: 'comment' },
    );
    const read = async (source: string) =>
      (await workspace.invoke('main', 'query_csv_source_options', { payload: { sessionId, source } })) as T.SourceOptionGroup[];
    expect(reads).toBe(0);
    const groups = await read('csv:industries.id');
    expect(reads).toBe(1);
    expect(groups.map(({ origin, options }) => [origin, options.map(({ value, label }) => [value, label])])).toEqual([
      [
        'mod',
        [
          ['first', '第一项 (first)'],
          ['music', 'music'],
          ['  exact, value ', '保留原文 (  exact, value )'],
        ],
      ],
      ['reference', [['other', '引用 (other)']]],
      ['core', [['core', '原版 (core)']]],
    ]);
    expect(groups[0]!.options[0]!.resourceRef).toMatchObject({ key: 'icon', relPath: 'graphics/a.png', source: 'mod' });
    expect(groups[1]!.options[0]!.resourceRef).toMatchObject({
      key: 'icon',
      relPath: 'graphics/c.png',
      source: 'reference',
      reference: groups[1]!.reference,
    });
    const tags = await read('industries.tags');
    expect(tags[0]!.options.map(({ value }) => value)).toEqual(['command', 'farming', 'new_tag', 'extra']);
    expect(tags[1]!.options.map(({ value }) => value)).toEqual(['added']);
    expect(tags[2]!.options[0]).toMatchObject({
      value: 'codex_unlockable',
      label: 'codex_unlockable (数据百科待解锁)',
      description: expect.any(String),
    });
    expect(tags[2]!.options.at(-1)!.value).toBe('last');
    const all = tags.flatMap((group) => group.options);
    expect(new Set(all.map((option) => option.value)).size).toBe(all.length);
    expect(all.every((option) => option.resourceRef === null && option.value !== 'disabled')).toBe(true);
    const context = (await workspace.invoke('main', 'query_csv_validation', {
      payload: {
        sessionId,
        entities: [],
        files: [],
        classes: [],
        sources: ['csv:industries.id'],
      },
    })) as T.CsvValidationContext;
    expect(context.sources).toEqual({
      'csv:industries.id': ['first', 'music', '  exact, value ', 'other', 'core'],
      'external:csv:industries.id': ['core', 'first', 'other'],
    });
  });

  it('preserves concrete tag values beside numbered templates, blueprint descriptions and skin options', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const { sessionId } = project.manifest;
    const read = async (source: string) =>
      ((await workspace.invoke('main', 'query_csv_source_options', { payload: { sessionId, source } })) as T.SourceOptionGroup[]).flatMap(
        (group) => group.options,
      );
    const row = project.tables.get('weapons')!.rows[0]!;
    row.data.tags = 'kinetic07, kinetic100, substrate_2147483647, package_tag';
    project.tables.get('specialItems')!.rows.push({
      rowKey: 'sample',
      isComment: false,
      data: { id: 'package', tags: 'x, package_bp', 'plugin params': 'package_tag', name: '工业包', desc: '蓝图说明' },
    });
    const tags = await read('csv:weapons.tags');
    const tag = (value: string) => tags.find((option) => option.value === value);
    expect(tag('kinetic07')).toMatchObject({ label: 'kinetic07 (动能 7)', description: expect.any(String) });
    expect(tag('kinetic100')).toMatchObject({ label: 'kinetic100', description: null });
    expect(tag('substrate_2147483647')!.label).toContain('2147483647)');
    expect(tag('package_tag')).toMatchObject({ label: 'package_tag (工业包)', description: '蓝图说明' });
    expect(tag('kinetic*')).toMatchObject({ origin: 'core', templateValue: 'kinetic0', templateMax: 99 });
    expect(tags.filter((option) => option.templateValue)).toHaveLength(11);
    const core = workspace.projects[0]!,
      skin = core.entities.get(core.entityKey('skin', 'wolf_d_pirates'))!;
    (skin.data as T.RowData).tags = [' extra_skin '];
    expect((await read('ships.tags')).find((option) => option.value === 'extra_skin')).toMatchObject({ origin: 'core', resourceRef: null });
    expect((await read('csv:ships.id')).find((option) => option.value === skin.id)).toMatchObject({
      label: '野狼 (P) (wolf_d_pirates)',
      resourceRef: { key: 'thumbnail', ownerKind: 'skin', ownerId: skin.id, source: 'core' },
    });
    const factions = await read('csv:factions.id');
    expect(factions.find((option) => option.origin === 'core')!.resourceRef).toMatchObject({ ownerKind: 'faction', key: 'crest' });
    expect(await read('projectiles.id')).toEqual(await read('csv:projectiles.id'));
  });

  it('limits row previews to their own table and shares native thumbnail order with the weapon picker', async () => {
    const { workspace, project } = await createSessionRequest(workspaceRoots[0]!, 'main');
    const { sessionId } = project.manifest;
    const read = async (table: T.CsvTableKey, rowKey: string) =>
      ((await workspace.invoke('main', 'query_csv_row_preview', { payload: { sessionId, table, rowKey } })) as T.CsvRowPreview).resourceRef;
    const weapons = project.tables.get('weapons')!.rows;
    const row = weapons[0]!,
      id = String(row.data.id);
    const weapon = project.entities.get(project.entityKey('weapon', id))!;
    const sprite = { ownerKind: 'weapon' as const, ownerId: id, source: 'mod' as const };
    weapon.resourceRefs = {
      hardpointSprite: { ...sprite, key: 'hardpointSprite', relPath: 'body.png' },
      turretGunSprite: { ...sprite, key: 'turretGunSprite', relPath: 'gun.png' },
    };
    expect(await read('weapons', row.rowKey)).toEqual({ ...sprite, key: 'sprite', relPath: 'body.png' });
    expect(project.model.catalog('weapons').find((option) => option.id === id)!.resourceRefs.icon).toEqual(
      await read('weapons', row.rowKey),
    );
    weapons.push({ rowKey: 'extra', isComment: false, data: { id: 'missing-weapon' } });
    const groups = (await workspace.invoke('main', 'query_csv_source_options', {
      payload: { sessionId, source: 'weapons.id' },
    })) as T.SourceOptionGroup[];
    const options = groups.flatMap((group) => group.options);
    expect(options.some((option) => option.value === 'missing-weapon')).toBe(false);
    const selected = options.find((option) => option.value === id)!;
    expect(selected.label).toBe(String(row.data.name) + ' (' + id + ')');
    expect(selected.resourceRef).toEqual(await read('weapons', row.rowKey));
    for (const table of ['descriptions', 'wings', 'simOpponents'] as const) {
      project.tables
        .get(table)!
        .rows.push({ rowKey: 'extra', isComment: false, data: { id, type: 'WEAPON', 'variant id': 'missing', variant: 'missing' } });
      expect(await read(table, 'extra')).toBeNull();
    }
    project.tables.get('hullmods')!.rows.push({ rowKey: 'extra', isComment: false, data: { id, sprite: '  ' } });
    expect(await read('hullmods', 'extra')).toMatchObject({
      ownerKind: 'hullmods',
      ownerId: id,
      key: 'icon',
      relPath: 'graphics/hullmods/generic_mod.png',
    });
  });

  it('resolves variant options from the current hull names and the actual thumbnail owners', async () => {
    const workspace = createBrowserWorkspace(),
      local = workspace.projects[1]!;
    const { sessionId, modRoot } = local.manifest;
    const read = async (source = 'csv:variants.variantId') =>
      (await workspace.invoke('main', 'query_csv_source_options', { payload: { sessionId, source } })) as T.SourceOptionGroup[];
    await workspace.invoke('main', 'set_reference_sources', {
      sessionIds: workspace.projects.slice(2).map((entry) => entry.manifest.sessionId),
    });
    const groups = await read();
    expect(groups.map(({ origin, options }) => [origin, options.length])).toEqual([
      ['mod', 4],
      ['reference', 5],
      ['reference', 5],
      ['core', 10],
    ]);
    expect(await read('variants.variantId')).toEqual(groups);
    const options = groups.flatMap((group) => group.options);
    expect(new Set(options.map(({ value }) => value)).size).toBe(24);
    for (const [value, label, source] of [
      ['Kratogen_fighter_sinter_variant', '泉华(Sinter) (拦截机)', 'mod'],
      ['PLSP_nutation_variant', '章动(Nutation) (战机)', 'reference'],
      ['Idoneus_flashghast_module_Standard', '闪灵机库', 'reference'],
      ['sarissa_Fighter', '希腊矛 (支援战斗机)', 'core'],
    ])
      expect(options.find((entry) => entry.value === value)).toMatchObject({
        label,
        origin: source,
        resourceRef: { source, key: 'thumbnail' },
      });
    const media = (await workspace.invoke('main', 'query_resource_data_urls', {
      payload: { sessionId, resources: options.map((entry) => entry.resourceRef) },
    })) as T.ResourceDataUrlBatchResult;
    expect(media.entries).toHaveLength(24);
    for (const entry of media.entries) expect(entry.dataUrl).toBeTruthy();
    const path = modRoot + '/data/hulls/ship_data.csv';
    local.textFiles.set(path, local.textFiles.get(path)!.replace('泉华(Sinter)', '舰船新名'));
    local.write(null, { kind: 'csv', table: 'ships' }, [path]);
    const label = async () =>
      (await read()).flatMap((group) => group.options).find((entry) => entry.value === 'Kratogen_fighter_sinter_variant')!.label;
    expect(await label()).toBe('舰船新名 (拦截机)');
    local.undo();
    expect(await label()).toBe('泉华(Sinter) (拦截机)');
  });

  it('preserves the source of a skin thumbnail and keeps Core options independent of same-ID local hulls', async () => {
    const workspace = createBrowserWorkspace(),
      local = workspace.projects[1]!;
    const { sessionId, modRoot } = local.manifest;
    const paths = new Map<string, T.RowData>([
      [
        'data/hulls/wolf.ship',
        { hullId: 'wolf', hullName: '本地替换', spriteName: 'graphics/ships/Kratogen_fighter_sinter/spriteName.png' },
      ],
      ['data/variants/paint.variant', { variantId: 'paint', hullId: 'wolf_d_pirates', displayName: '皮肤' }],
      ['data/variants/base.variant', { variantId: 'base', hullId: 'wolf', displayName: '本地' }],
      ['data/variants/alias.variant', { variantId: 'alias', hullId: 'hammerhead', displayName: '训练' }],
    ]);
    for (const [path, data] of paths) local.textFiles.set(modRoot + '/' + path, JSON.stringify(data));
    const table = modRoot + '/data/hulls/ship_data.csv';
    local.textFiles.set(table, local.textFiles.get(table)!.trimEnd() + '\n训练舰,hammerhead\n');
    local.write(null, null, [table, ...Array.from(paths.keys(), (path) => modRoot + '/' + path)]);
    const groups = (await workspace.invoke('main', 'query_csv_source_options', {
      payload: { sessionId, source: 'csv:variants.variantId' },
    })) as T.SourceOptionGroup[];
    const option = (id: string) => groups.flatMap((group) => group.options).find((entry) => entry.value === id);
    expect(option('paint')).toMatchObject({
      origin: 'mod',
      label: '野狼 (P) (皮肤)',
      resourceRef: { source: 'core', ownerKind: 'skin', ownerId: 'wolf_d_pirates', relPath: 'graphics/ships/wolf/wolf_pirates.png' },
    });
    expect(option('base')).toMatchObject({
      origin: 'mod',
      label: '本地替换 (本地)',
      resourceRef: { source: 'mod', ownerKind: 'ship', ownerId: 'wolf' },
    });
    expect(option('wolf_Assault')).toMatchObject({
      origin: 'core',
      label: '野狼 (突击)',
      resourceRef: { source: 'core', ownerKind: 'ship', ownerId: 'wolf' },
    });
    const sprite = { source: 'core', ownerKind: 'ship', ownerId: 'hammerhead', relPath: 'graphics/ships/hammerhead/hammerhead_base.png' };
    expect(option('alias')).toMatchObject({ origin: 'mod', label: '训练舰 (训练)', resourceRef: sprite });
    expect(option('hammerhead_Balanced')).toMatchObject({ origin: 'core', label: '锤头 (平衡)', resourceRef: sprite });
  });

  it('exposes sampled entities, distinct faction artwork, table images and existing simulator variants', async () => {
    const workspace = createBrowserWorkspace();
    expect(workspace.projects[0]!.manifest.entitySummaries).toMatchObject({ factions: 3, missions: 2, skins: 3 });
    for (const project of workspace.projects) {
      const payload = { sessionId: project.manifest.sessionId };
      const entries = [...project.entities.values()];
      const faction = entries.find((entry) => entry.kind === 'faction')!;
      expect(faction.resourceRefs.crest!.relPath).not.toBe(faction.resourceRefs.logo!.relPath);
      for (const kind of ['faction', 'mission', 'skin'] as const) {
        const entity = entries.find((entry) => entry.kind === kind);
        if (!entity) continue;
        const resource = entity.resourceRefs[kind === 'faction' ? 'crest' : kind === 'mission' ? 'icon' : 'sprite']!;
        expect(gameImages.has(project.manifest.modRoot + '/' + resource.relPath)).toBe(true);
      }
      const sim = project.tables.get('simOpponents')!;
      expect(sim.rows).toHaveLength(project === workspace.projects[0] ? 3 : 2);
      for (const row of sim.rows) expect(project.entities.has('variant:' + row.data['variant id'])).toBe(true);
      for (const table of ['industries', 'simOpponents'] as const)
        for (const row of project.tables.get(table)!.rows) {
          const { resourceRef } = (await workspace.invoke('main', 'query_csv_row_preview', {
            payload: { ...payload, table, rowKey: row.rowKey },
          })) as T.CsvRowPreview;
          expect(resourceRef).not.toBeNull();
          const result = (await workspace.invoke('main', 'query_resource_data_urls', {
            payload: { ...payload, resources: [resourceRef!] },
          })) as T.ResourceDataUrlBatchResult;
          expect(result.entries[0]!.dataUrl).toBeTruthy();
        }
    }
    const core = workspace.projects[0]!,
      skin = core.graph('skin', 'wolf_d_pirates').hull!;
    expect(skin.slots.some((slot) => ['WS 002', 'WS 003'].includes(String((slot as T.RowData).id)))).toBe(false);
    expect(skin.spec.hullName).toBe('野狼 (P)');
  });

  it('provides Core, three independent Mods, linked entities, all navigation entries and real hull slots', () => {
    const workspace = createBrowserWorkspace();
    expect(workspace.projects.map(({ manifest }) => manifest.modRoot)).toEqual([coreRoot, ...workspaceRoots]);
    expect(workspace.navigation).toEqual(buildModNavigationSections(workspace.projects[1]!.manifest).flatMap((section) => section.items));
    for (const project of workspace.projects.slice(1)) {
      const ship = [...project.entities.values()].find((entity) => entity.kind === 'ship')!;
      const variant = [...project.entities.values()].find((entity) => entity.kind === 'variant')!;
      expect(project.manifest.starsectorRoot).toBe(gameRoot);
      expect((ship.data as { weaponSlots: unknown[] }).weaponSlots.length).toBeGreaterThan(3);
      expect(
        workspace.projects.some((source) => source.entities.has(source.entityKey('ship', (variant.data as { hullId: string }).hullId))),
      ).toBe(true);
      expect(project.tables.get('ships')!.header).toContain('flux dissipation');
      expect(project.tables.get('weapons')!.header).toContain('damage/shot');
      expect(project.tables.get('ships')!.header).not.toEqual(project.tables.get('weapons')!.header);
      expect(project.tables.size).toBe(15);
    }
    expect(workspace.navigation).toHaveLength(24);
    expect(workspace.navigation.at(-1)!.id).toBe('code-editor');
    expect(new Set(workspace.projects.map(({ manifest }) => manifest.sessionId)).size).toBe(4);
  });

  it('keeps query and save identity attached to the selected browser project', async () => {
    const workspace = createBrowserWorkspace();
    const main = workspace.projects[1]!;
    const other = workspace.projects[2]!;
    const entity = [...main.entities.values()].find((entry) => entry.kind === 'ship')!;
    const result = await workspace.invoke('main', 'query_entity', {
      payload: { sessionId: main.manifest.sessionId, kind: 'ship', id: entity.id },
    });
    expect(result).toMatchObject({ id: entity.id, target: { write: { root: main.manifest.modRoot } } });
    expect(workspace.calls.at(-1)).toMatchObject({ sessionId: main.manifest.sessionId });
    expect(other.entities.has(other.entityKey('ship', entity.id))).toBe(false);
    expect(other.manifest.modRoot).not.toBe(main.manifest.modRoot);
  });

  it('opens the same Core session when the path separator style differs', async () => {
    const workspace = createBrowserWorkspace();
    const manifest = (await workspace.invoke('main', 'open_project_session', {
      payload: { modRoot: gameRoot + '\\starsector-core' },
    })) as { modRoot: string; sessionId: string };
    expect(manifest).toMatchObject({ modRoot: gameRoot + '\\starsector-core', sessionId: workspace.projects[0]!.manifest.sessionId });
    const messages: T.ProjectSyncDelivery[] = [];
    await workspace.invoke('main', 'register_save_window', {
      channel: { onmessage: (item: T.ProjectSyncDelivery) => messages.push(item) },
    });
    const revision = await workspace.invoke('main', 'set_reference_sources', { sessionIds: [manifest.sessionId] });
    const delivery = messages.at(-1)!;
    const source = { sessionId: manifest.sessionId, modRoot: manifest.modRoot };
    expect(delivery).toMatchObject({ kind: 'references', snapshot: { revision, sources: [source] } });
    if (delivery.kind !== 'references') throw new Error(delivery.kind);
    const update = delivery.event!.result.sessionUpdates.find((item) => item.sessionId === manifest.sessionId)!;
    expect(update).toMatchObject({ ...source, content: { manifest } });
  });

  it.each((['ships', 'weapons', 'wings'] as const).flatMap((table) => workspaceRoots.map((modRoot) => ({ table, modRoot }))))(
    'opens immersive $table rows in $modRoot',
    async ({ table, modRoot }) => {
      const workspace = createBrowserWorkspace(),
        project = workspace.projects.find((entry) => entry.manifest.modRoot === modRoot)!,
        row = project.tables.get(table)!.rows[0]!;
      const kind = table === 'ships' ? 'ship' : table === 'weapons' ? 'weapon' : 'wing';
      const payload: T.JointEditQuery = {
        root: { sessionId: project.manifest.sessionId, modRoot, kind, id: '' },
        rowKey: row.rowKey,
        values: null,
        newSources: [],
        catalog: null,
      };
      const captured = (await workspace.invoke('main', 'query_joint_edit', { payload })) as T.JointEditSnapshot;
      const root = { ...payload.root, id: String(row.data.id) };
      expect(captured.root).toEqual(root);
      const csv = captured.records.find((record) => record.key === captured.bindings.csv)!;
      expect(csv.target).toMatchObject({ kind: 'csv', table, rowKey: row.rowKey });
      expect(csv.value).toEqual({ state: 'present', value: row.data });
      const query = { ...payload, root: captured.root, rowKey: null };
      const snapshot = (await workspace.invoke('main', 'query_joint_edit', { payload: query })) as T.JointEditSnapshot;
      expect(snapshot).toEqual(captured);
      const identity: T.WindowIdentity = { type: 'immersive', ...snapshot.root };
      const opened = (await workspace.invoke('main', 'request_window', {
        payload: {
          identity,
          input: { kind: 'immersive-editor', rowKey: kind === 'wing' ? row.rowKey : null },
          title: 'Fixture immersive editor',
          width: 830,
          height: 700,
          minWidth: 430,
          minHeight: 480,
        },
      })) as T.WindowRequestReceipt;
      const bootstrap = await workspace.invoke(opened.label, 'get_window_bootstrap');
      expect(bootstrap).toMatchObject({ kind: 'managed', modName: project.manifest.modInfo!.name, context: { identity } });
      expect(await workspace.invoke(opened.label, 'query_joint_edit', { payload: query })).toEqual(snapshot);
      expect(workspace.calls.filter((call) => call.command === 'query_joint_edit').map((call) => call.sessionId)).toEqual([
        root.sessionId,
        root.sessionId,
        root.sessionId,
      ]);
    },
  );

  it.each(sessionRequestCases)('reads engine resources for $modRoot from $caller', async ({ modRoot, caller }) => {
    const { workspace, project, label } = await createSessionRequest(modRoot, caller);
    const path = modRoot + '/data/config/engine_styles.json';
    const style = { engineColor: [31, 97, 151, 255], glowSprite: 'graphics/fx/engineglow32.png' };
    const styles = JSON.parse(project.textFiles.get(path) ?? '{}') as T.RowData;
    project.textFiles.set(path, JSON.stringify({ ...styles, session_fixture: style }));
    const assets = (await workspace.invoke(label, 'query_engine_render_assets', {
      sessionId: project.manifest.sessionId,
      inlineStyles: [],
    })) as T.EngineRenderAssets;
    expect(assets.styles.session_fixture).toEqual(style);
    expect(assets.resources[style.glowSprite]).toMatchObject({ relPath: style.glowSprite });
    expect(workspace.calls.at(-1)).toMatchObject({ sessionId: project.manifest.sessionId });
  });

  it.each(sessionRequestCases)('prepares joint edits for $modRoot from $caller', async ({ modRoot, caller }) => {
    const { workspace, project, label } = await createSessionRequest(modRoot, caller);
    const baseline = project.graph('ship'),
      key = baseline.bindings.spec!,
      record = baseline.records.find((entry) => entry.key === key)!;
    const draft: T.JointEditDraft = {
      baseline,
      values: { [key]: { state: 'present', value: { ...jointObject(record.value), hullName: 'Session fixture hull' } } },
    };
    const prepared = (await workspace.invoke(label, 'prepare_joint_edit', { payload: draft })) as T.JointEditPrepared;
    expect(prepared.snapshot).toEqual(baseline);
    expect(prepared.values).toEqual(draft.values);
    expect(prepared.conflicts).toEqual([]);
    expect(workspace.calls.at(-1)).toMatchObject({ sessionId: project.manifest.sessionId });
  });

  it.each(['core', 'reference'] as const)('creates just the selected CSV override from a %s source and edits its saved value', (origin) => {
    const local = workspaceRoots[0]!,
      source = origin === 'core' ? coreRoot : workspaceRoots[1]!;
    const csv = '/data/hulls/ship_data.csv';
    const original = 'id,name,mass,custom\nsample,Source,1.00,007\n';
    const files = new Map([
      [local + '/mod_info.json', '{"id":"local"}'],
      [source + '/mod_info.json', '{"id":"source"}'],
      [local + csv, 'id,name,local\nother,Existing,old\n'],
      [source + csv, original],
      [source + '/data/hulls/sample.ship', '{"hullId":"sample","hullName":"Source","weaponSlots":[]}'],
    ]);
    const project = createWorkspaceProject(local, 1, files),
      other = createWorkspaceProject(source, 2, files);
    project.setSources(() => [project, other]);
    const snapshot = project.graph('ship', 'sample'),
      key = snapshot.bindings.csv!;
    const record = snapshot.records.find((item) => item.key === key)!;
    expect(record.source?.source).toBe(origin);
    expect(record.target).toMatchObject({ write: { source: 'mod', path: local + csv } });
    expect(record.baseVersions).toEqual([project.version(local + csv)]);
    const submission = {
      snapshot,
      values: Object.fromEntries(snapshot.records.map((record) => [record.key, record.value])),
      documents: {},
      csvColumns: { [key]: [] },
      baseVersions: snapshot.baseVersions,
      jsonWrite: {},
      createOverrides: [key],
    };
    const copied = project.saveJoint(submission);
    expect(copied.changes.map((item) => item.afterPath)).toEqual([local + csv]);
    expect(copied.keyMap).toHaveLength(1);
    const saved = copied.content.value.records.find((item) => item.key === key)!;
    expect(saved.source?.source).toBe('mod');
    expect(saved.value).toMatchObject({ value: { id: 'sample', name: 'Source', mass: '1.00', custom: '007' } });
    const values = { [key]: { state: 'present' as const, value: { ...jointObject(saved.value), name: 'Edited', custom: 'ignored' } } };
    const edited = project.saveJoint({
      ...submission,
      snapshot: copied.content.value,
      createOverrides: [],
      csvColumns: { [key]: ['name'] },
      values,
    });
    expect(edited.keyMap).toEqual([]);
    expect(edited.content.value.records.find((item) => item.key === key)!.value).toMatchObject({
      value: { id: 'sample', name: 'Edited', mass: '1.00', custom: '007' },
    });
    expect(project.tables.get('ships')!.rows[0]!.data.local).toBe('old');
    expect(other.textFiles.get(source + csv)).toBe(original);
  });
  it.each(sessionRequestCases)('saves joint edits for $modRoot from $caller', async ({ modRoot, caller }) => {
    const { workspace, project, label } = await createSessionRequest(modRoot, caller);
    const entity = [...project.entities.values()].find((entry) => entry.kind === 'ship')!,
      snapshot = project.graph('ship', entity.id),
      key = snapshot.bindings.spec!,
      record = snapshot.records.find((entry) => entry.key === key)!;
    const others = workspace.projects
      .filter((entry) => entry !== project)
      .map((source) => ({
        source,
        files: new Map(source.textFiles),
        history: structuredClone(source.history),
      }));
    const deliveries: T.ProjectSyncDelivery[] = [];
    await workspace.invoke('main', 'register_save_window', {
      channel: { onmessage: (delivery: T.ProjectSyncDelivery) => deliveries.push(delivery) },
    });
    const value: T.JointValue = { state: 'present', value: { ...jointObject(record.value), hullName: 'Session fixture hull' } };
    const input: T.SaveJointEditPayload = {
      snapshot,
      values: { [key]: value },
      documents: {},
      csvColumns: {},
      baseVersions: snapshot.baseVersions,
      jsonWrite: {},
      createOverrides: [],
    };
    const result = (await workspace.invoke(label, 'save_project', {
      request: { id: 'session-fixture-save', edits: [], action: { kind: 'save_joint_edit', input } },
    })) as T.JointEditWriteResult;
    expect(result.content.target).toEqual({ kind: 'joint', root: snapshot.root });
    expect(result.content.value.root).toEqual(snapshot.root);
    expect(result.content.value.records.find((entry) => entry.key === key)!.value).toEqual(value);
    expect(JSON.parse(project.textFiles.get(entity.target.write.path)!).hullName).toBe('Session fixture hull');
    expect(result.changes.map((change) => change.afterPath)).toEqual([entity.target.write.path]);
    expect(result.baseVersions).toEqual([project.version(entity.target.write.path)]);
    expect(result.history.undoStack).toHaveLength(1);
    expect(result.sessionUpdates).toMatchObject([{ sessionId: project.manifest.sessionId, modRoot }]);
    expect(deliveries.find((delivery) => delivery.kind === 'saved')).toMatchObject({
      requestId: 'session-fixture-save',
      event: { originWindowLabel: label, sessionId: project.manifest.sessionId, modRoot },
    });
    expect(workspace.calls.at(-1)).toMatchObject({ sessionId: project.manifest.sessionId });
    for (const other of others) {
      expect(other.source.textFiles).toEqual(other.files);
      expect(other.source.history).toEqual(other.history);
    }
  });

  it('provides the variant list thumbnail from its referenced hull image', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[0]!,
      variant = [...project.entities.values()].find((entity) => entity.kind === 'variant')!;
    const result = (await workspace.invoke('main', 'query_entity_list', {
      payload: { sessionId: project.manifest.sessionId, kind: 'variant' },
    })) as T.EntityData[];
    expect(result.find((entity) => entity.id === variant.id)!.resourceRefs.sprite).toMatchObject({
      source: 'core',
      relPath: expect.stringMatching(/^graphics\/ships\//),
      ownerKind: 'variant',
      ownerId: variant.id,
      key: 'sprite',
    });
  });

  it('delivers new preview input to the same window and retains accepted input across failures', async () => {
    const workspace = createBrowserWorkspace();
    const { label, requestId } = (await workspace.openSampleWindow('weapon-fire-preview')) as T.WindowRequestReceipt;
    const editor = workspace.windows.get(label)!;
    const initial = editor.context!;
    const received = vi.fn();
    const stop = workspace.listen(label, 'managed-window-request-available', received);
    const waiting: Promise<unknown>[] = [];
    onTestFinished(async () => {
      stop();
      workspace.reopen();
      await Promise.allSettled(waiting);
    });
    const deliver = (source: T.WeaponFirePreviewSource) => {
      const result = workspace.invoke('main', 'request_window', {
        payload: { identity: initial.identity, title: initial.title, input: { kind: 'weapon-fire-preview', source } },
      });
      waiting.push(result);
      return result;
    };
    const claim = () => workspace.invoke(label, 'get_current_window_request') as Promise<T.WindowContextFor<'weapon-fire-preview'>>;
    const draft = { id: 'fixture', turretOffsets: [1, 2] };
    const inFlight = deliver({ kind: 'draft', weapon: draft });
    draft.turretOffsets[1] = 3;
    const active = await claim();
    expect(active.requestId).toBeGreaterThan(requestId);
    expect(active.input.source).toEqual({ kind: 'draft', weapon: { id: 'fixture', turretOffsets: [1, 2] } });
    expect(editor.context!.input).toMatchObject({ source: { kind: 'saved' } });
    const skipped = deliver({ kind: 'draft', weapon: draft });
    const next = deliver({ kind: 'saved' });
    await expect(skipped).resolves.toMatchObject({ label, status: 'superseded' });
    expect(await claim()).toBeNull();
    const accept = (requestId: number, receiverGeneration: number) =>
      workspace.invoke(label, 'accept_window_request', { requestId, receiverGeneration });
    expect(await accept(active.requestId, 0)).toBe(false);
    expect(await accept(active.requestId, active.receiverGeneration)).toBe(true);
    await expect(inFlight).resolves.toEqual({ label, status: 'accepted', requestId: active.requestId });
    expect(editor.context!.input).toEqual(active.input);
    const saved = await claim();
    expect(saved.input.source.kind).toBe('saved');
    expect(await accept(active.requestId, active.receiverGeneration)).toBe(false);
    expect(await accept(saved.requestId, saved.receiverGeneration)).toBe(true);
    await expect(next).resolves.toEqual({ label, status: 'accepted', requestId: saved.requestId });
    expect(editor.context!.input).toEqual(saved.input);
    const diagnostic = { code: 'fixture.invalid', message: 'Input failed', location: null };
    const rejected = expect(deliver({ kind: 'draft', weapon: draft })).rejects.toEqual(diagnostic);
    const failed = await claim();
    await workspace.invoke(label, 'fail_window_request', { ...failed, diagnostic });
    await rejected;
    expect(editor.context!.input).toEqual(saved.input);
    const pending = deliver({ kind: 'draft', weapon: draft });
    const claimed = await claim();
    const latest = deliver({ kind: 'saved' });
    expect(received).toHaveBeenCalledTimes(6);
    expect(workspace.windows.size).toBe(2);
    workspace.reopen();
    await expect(pending).resolves.toEqual({ label, status: 'cancelled', requestId: claimed.requestId });
    await expect(latest).resolves.toMatchObject({ label, status: 'cancelled' });
  });
  it('routes fixture appearance requests to the main settings owner', async () => {
    const workspace = createBrowserWorkspace();
    const child = (await workspace.openSampleWindow('text-editor')) as { label: string };
    const mainRequests: unknown[] = [];
    const childRequests: unknown[] = [];
    workspace.listen('main', 'browser-appearance-request', ({ payload }) => {
      mainRequests.push(payload);
    });
    workspace.listen(child.label, 'browser-appearance-request', ({ payload }) => {
      childRequests.push(payload);
    });
    await workspace.setAppearance({ theme: 'dark', accent: 'orange' });
    expect(mainRequests).toEqual([{ theme: 'dark', accent: 'orange' }]);
    expect(childRequests).toEqual([]);
  });

  it('reopens the saved reference order and widths independently of the previous window', async () => {
    const workspace = createBrowserWorkspace();
    const saved = structuredClone(workspace.state);
    saved.mods.reverse();
    saved.mods[0]!.referenceable = true;
    const root = saved.mods[0]!.modRoot;
    saved.columnWidths[root] = { ships: { id: 144 } };
    const state = reactive(structuredClone(saved));
    await workspace.invoke('main', 'save_workspace', { payload: { state } });
    state.mods.reverse();
    state.columnWidths[root]!.ships!.id = 200;
    workspace.reopen();
    expect(structuredClone(await workspace.invoke('main', 'load_workspace'))).toEqual(saved);
  });

  it('captures close handshakes and restores a clean fixed workspace', async () => {
    const workspace = createBrowserWorkspace();
    workspace.state.mods[0]!.referenceable = true;
    const window = (await workspace.openSampleWindow('text-editor')) as { label: string };
    expect(workspace.windows.has(window.label)).toBe(true);
    workspace.restoreSample();
    expect([...workspace.windows.keys()]).toEqual(['main']);
    expect(workspace.state.mods.map((mod) => mod.referenceable)).toEqual([false, false, false]);
  });

  it('waits for each close reply and resumes a cancelled window', async () => {
    const workspace = createBrowserWorkspace();
    const child = (await workspace.openSampleWindow('text-editor')) as { label: string };
    const phases: string[] = [];
    workspace.listen(child.label, 'window-lifecycle-close-requested', async ({ payload }) => {
      const intent = payload as { operationId: number; phase: string };
      await Promise.resolve();
      phases.push(intent.phase);
      await workspace.invoke(child.label, 'reply_close', { ...intent, accepted: intent.phase !== 'confirm' });
    });
    expect(await workspace.invoke(child.label, 'request_close', { scope: { kind: 'window' } })).toMatchObject({
      status: 'cancelled',
      destroyedWindows: [],
    });
    expect(phases).toEqual(['hold', 'settle', 'prepare', 'confirm', 'resume']);
    expect(workspace.windows.has(child.label)).toBe(true);
  });

  it('releases a closed browser window location and restores the main destination', async () => {
    const workspace = createBrowserWorkspace();
    const child = (await workspace.openSampleWindow('text-editor')) as T.WindowRequestReceipt;
    const publish = vi.fn();
    workspace.locations.listen(publish);
    workspace.locations.connect('main', { open: async () => {}, read: () => ({ view: 'workspace' }) });
    workspace.locations.connect(child.label, { open: async () => {}, read: () => ({ view: 'text', mod: 'fixture', path: 'file.txt' }) });
    workspace.listen(child.label, 'window-lifecycle-close-requested', async ({ payload }) => {
      const request = payload as { operationId: number; phase: string };
      await workspace.invoke(child.label, 'reply_close', { ...request, accepted: true });
    });
    let released!: () => void;
    const closed = new Promise<void>((resolve) => {
      released = resolve;
    });
    workspace.setWindowListener(() => {
      if (!workspace.windows.has(child.label)) released();
    });
    expect(await workspace.invoke(child.label, 'request_close', { scope: { kind: 'window' } })).toMatchObject({ status: 'closed' });
    await closed;
    expect(workspace.locations.clients.has(child.label)).toBe(false);
    expect(publish).toHaveBeenLastCalledWith('main', { view: 'workspace' }, true);
    workspace.reopen();
    expect(workspace.locations.clients.size).toBe(0);
  });

  it('uses the text editor source for entity positions before and after a write and replay', () => {
    const workspace = createBrowserWorkspace();
    const project = workspace.projects.find((item) => item.entities.has(item.entityKey('weapon', 'Kratogen_flint')))!;
    const current = () => project.entities.get(project.entityKey('weapon', 'Kratogen_flint'))!;
    const path = current().target.write.path;
    function check() {
      const file = current().document!;
      const source = project.textFiles.get(path)!;
      expect(file.source).toBe(source);
      const pos = jsonSourceField(file, ['projectileSpecId'])!;
      const line = source.split(/\r\n?|\n/)[pos.line - 1]!;
      expect(pos.line).toBeGreaterThan(1);
      expect(line.slice(pos.column - 1)).toMatch(/^"Kratogen_flint_shot"/);
      expect(pos.raw).toBe('"Kratogen_flint_shot"');
    }
    check();
    const data = current().data as T.RowData;
    project.saveEntity(current().target, { ...data, spec: { label: '中文🚀', ...(data.spec as T.RowData) } });
    check();
    project.undo();
    check();
  });
  it('retains numeric keys, escaped literals and exact byte spans from a formatted file', () => {
    const source = '{\r\n "星🚀": [1, {"a\\"b": -1.50e+2}], "5": true,\n "0": "\\u0061" } \n';
    const file = jsonFileFixture(JSON.parse(source), source);
    expect(jsonSourceField(file, ['星🚀', '1', 'a"b'])).toEqual({
      line: 2,
      column: source.split('\n')[1]!.indexOf('-1.50') + 1,
      raw: '-1.50e+2',
    });
    expect(jsonSourceField(file, ['5'])!.raw).toBe('true');
    expect(jsonSourceField(file, ['0'])!.raw).toBe('"\\u0061"');
    expect(jsonSourceField(file, [])!.raw).toBe(source.trim());
  });
  it('uses the registered weapon role and falls back only to the matching description type', () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const row = project.tables.get('weapons')!.rows[0]!;
    const { id } = row.data;
    const descriptions = project.tables.get('descriptions')!;
    descriptions.rows.unshift(
      { rowKey: 'other', data: { id: id!, type: 'SHIP', text2: 'Other role' }, isComment: false },
      { rowKey: 'comment', data: { id: id!, type: 'WEAPON', text2: 'Disabled role' }, isComment: true },
      { rowKey: 'active', data: { id: id!, type: 'WEAPON', text2: 'Description role' }, isComment: false },
    );
    const read = () => project.model.catalog('weapons').find((entry) => entry.id === id)!.primaryRole;
    row.data.primaryRoleStr = 'Declared role';
    expect(read()).toBe('Declared role');
    row.data.primaryRoleStr = '';
    expect(read()).toBe('Description role');
  });
  it('isolates weapon previews without reading the editable source nodes', async () => {
    const workspace = createBrowserWorkspace(),
      project = workspace.projects[1]!;
    const id = String(project.tables.get('weapons')!.rows[0]!.data.id);
    const entity = project.entities.get(project.entityKey('weapon', id))!;
    const nodes = entity.document!.original.nodes;
    const read = vi.fn(() => nodes);
    Object.defineProperty(entity.document!.original, 'nodes', { enumerable: true, configurable: true, get: read });
    const preview = () => project.model.catalog('weapons').find((entry) => entry.id === id)!;
    const first = preview();
    const saved = structuredClone(first);
    (first.spec as T.RowData).id = 'edited';
    first.specSource!.path = 'edited';
    first.specVersion!.fingerprint = 'edited';
    const icon = first.resourceRefs.icon!;
    first.resourceRefs.icon = { ...icon, relPath: 'edited.png' };
    const second = preview();
    expect(second).toEqual(saved);
    expect(second.resourceRefs.icon).not.toBe(icon);
    expect(second.resourceRefs.turretSprite).not.toBe(entity.resourceRefs.turretSprite);
    expect(entity.resourceRefs.icon).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const detail = (await workspace.invoke('main', 'query_entity', {
      payload: { sessionId: project.manifest.sessionId, kind: 'weapon', id },
    })) as T.EntityData;
    expect(detail.document!.original.nodes).toEqual(nodes);
    expect(detail.document!.original.nodes).not.toBe(nodes);
    expect((detail.data as T.RowData).spec).toEqual(saved.spec);
  });
  it('keeps the weapon, inherited image and loaded projectile with their own sources', async () => {
    const workspace = createBrowserWorkspace(),
      local = workspace.projects[1]!,
      core = workspace.projects[0]!;
    const rows = local.tables.get('weapons')!.rows;
    const id = String(rows[0]!.data.id);
    const entity = local.entities.get(local.entityKey('weapon', id))!;
    const weapon = entity.data as T.RowData;
    const shot = [...core.entities.values()].find((entry) => entry.kind === 'projectile')!;
    const layer = {
      source: { ...entity.target.write, source: 'core' as const, root: coreRoot, path: coreRoot + '/' + entity.target.write.relPath },
      version: { path: coreRoot + '/' + entity.target.write.relPath, fingerprint: '1' },
      data: {
        id,
        specClass: 'projectile',
        type: 'MISSILE',
        turretSprite: 'graphics/inherited.png',
        projectileSpecId: shot.id,
        renderHints: ['RENDER_LOADED_MISSILES'],
      },
      replace: false,
    };
    weapon.spec = { id, size: 'MEDIUM' };
    entity.composition = { layers: [layer], excluded: [], replace: false };
    const read = async () => {
      const response = (await workspace.invoke('main', 'query_joint_edit', {
        payload: { root: local.graph('variant').root, catalog: 'weapons' },
      })) as T.JointVariantCatalogResult;
      return response.catalog.entries.find((entry) => entry.id === id)!;
    };
    const current = await read();
    expect(current.spec).toMatchObject({ id, size: 'MEDIUM', type: 'MISSILE' });
    expect(current.resourceRefs.icon).toMatchObject({ source: 'core', relPath: 'graphics/inherited.png' });
    expect(current.projectile).toMatchObject({ id: shot.id, source: { source: 'core' }, data: shot.data });
    expect(current.specSource!.source).toBe('mod');
    expect(weapon.spec).toEqual({ id, size: 'MEDIUM' });
    entity.composition.replace = true;
    const replaced = await read();
    expect(replaced.spec).toEqual({ id, size: 'MEDIUM' });
    expect(replaced.projectile).toBeNull();
    expect(replaced.resourceRefs.icon).toBeUndefined();
  });
  it('uses an unwrapped projectile for queries, joint references and save round trips', async () => {
    const workspace = createBrowserWorkspace();
    const project = workspace.projects.find((source) => [...source.entities.values()].some((entity) => entity.kind === 'projectile'))!;
    const projectile = [...project.entities.values()].find((entity) => entity.kind === 'projectile')!;
    const { id, target } = projectile,
      { sessionId } = project.manifest;
    const query = async () =>
      (await workspace.invoke('main', 'query_entity', { payload: { sessionId, id, kind: 'projectile' } })) as T.EntityData;
    const original = JSON.parse(project.textFiles.get(target.write.path)!) as T.RowData;
    expect((await query()).data).toEqual(original);
    const changed = { ...original, glowRadius: 37 };
    await workspace.invoke('main', 'save_editor_spec', { payload: { sessionId, target, document: jsonWriteFixture(changed) } });
    expect((await query()).data).toEqual(changed);
    expect(JSON.parse(project.textFiles.get(target.write.path)!)).toEqual(changed);
    project.undo();
    expect((await query()).data).toEqual(original);
    let count = 0;
    for (const source of workspace.projects)
      for (const entity of source.entities.values()) {
        if (entity.kind !== 'weapon') continue;
        const spec = (entity.data as T.RowData).spec as T.RowData;
        const id = spec.projectileSpecId;
        if (typeof id !== 'string' || !source.entities.has(source.entityKey('projectile', id))) continue;
        const graph = source.graph('weapon', entity.id);
        const record = graph.records.find((item) => item.key === graph.bindings.projectile)!;
        expect(jointObject(record.value)).toEqual(source.entities.get(source.entityKey('projectile', id))!.data);
        count++;
      }
    expect(count).toBeGreaterThan(0);
  });
  it('writes and undoes an entity in its owning Mod session', () => {
    const project = createWorkspaceProject(workspaceRoots[0]!, 1);
    const ship = [...project.entities.values()].find((entry) => entry.kind === 'ship')!;
    const originalName = (ship.data as Record<string, unknown>).hullName;
    const changed = { ...(ship.data as Record<string, unknown>), hullName: 'Updated sample' };
    project.saveEntity(ship.target, changed);
    expect((project.entities.get(project.entityKey('ship', ship.id))!.data as Record<string, unknown>).hullName).toBe('Updated sample');
    project.undo();
    expect((project.entities.get(project.entityKey('ship', ship.id))!.data as Record<string, unknown>).hullName).toBe(originalName);
  });

  it('lists the receiver content before other sources and delivers all editor target identities', async () => {
    const workspace = createBrowserWorkspace(),
      receiver = workspace.projects[1]!;
    const entity = [...receiver.entities.values()].find(({ kind }) => kind === 'variant')!;
    entity.data = { ...(entity.data as Record<string, unknown>), displayName: 'Receiver variant' };
    const list = (await workspace.invoke('main', 'query_entity_list', {
      payload: { sessionId: receiver.manifest.sessionId, kind: 'variant' },
    })) as { id: string; data: { displayName: string } }[];
    expect(list.find(({ id }) => id === entity.id)!.data.displayName).toBe('Receiver variant');
    for (const kind of SPEC_EDITOR_KINDS) {
      const window = (await workspace.openSampleWindow('editor', kind)) as { label: string };
      expect(workspace.windows.get(window.label)!.context!.identity).toMatchObject({
        type: 'spec',
        kind,
        sessionId: receiver.manifest.sessionId,
      });
    }
    for (const kind of JOINT_EDIT_KINDS) {
      const window = (await workspace.openSampleWindow('immersive-editor', kind)) as { label: string };
      expect(workspace.windows.get(window.label)!.context!.identity).toMatchObject({
        type: 'immersive',
        kind,
        sessionId: kind === 'skin' ? workspace.projects[2]!.manifest.sessionId : receiver.manifest.sessionId,
      });
    }
  });

  it.each(workspaceRoots)('opens the first active wing sample by its current row in %s', async (modRoot) => {
    const workspace = createBrowserWorkspace();
    const project = workspace.projects.find((source) => source.manifest.modRoot === modRoot)!;
    for (const other of workspace.projects.slice(1, workspace.projects.indexOf(project)))
      for (const row of other.tables.get('wings')!.rows) row.isComment = true;
    const rows = project.tables.get('wings')!.rows;
    const row = rows[0]!;
    row.rowKey = 'wings:row:moved';
    rows.unshift(
      { rowKey: 'wings:row:0', isComment: true, data: { id: 'disabled' } },
      { rowKey: 'wings:row:empty', isComment: false, data: {} },
    );
    const opened = (await workspace.openSampleWindow('immersive-editor', 'wing')) as T.WindowRequestReceipt;
    const context = workspace.windows.get(opened.label)!.context as T.WindowContextFor<'immersive-editor'>;
    const root = { kind: 'wing', sessionId: project.manifest.sessionId, modRoot, id: row.data.id };
    expect(context.identity).toEqual({ type: 'immersive', ...root });
    expect(context.input).toEqual({ kind: 'immersive-editor', rowKey: row.rowKey });
    const snapshot = (await workspace.invoke(opened.label, 'query_joint_edit', {
      payload: { root: { ...root, id: '' }, rowKey: context.input.rowKey, values: null, newSources: [], catalog: null },
    })) as T.JointEditSnapshot;
    expect(snapshot.root).toEqual(root);
    expect(snapshot.bindings.variant).toBe('variant:' + row.data.variant);
    expect(snapshot.records.find((item) => item.key === snapshot.bindings.csv)!.target).toMatchObject({ rowKey: row.rowKey });
  });
  it('isolates JSON document lists while reference catalogues retain enabled sources', async () => {
    const workspace = createBrowserWorkspace();
    await workspace.invoke('main', 'set_reference_sources', {
      sessionIds: workspace.projects.slice(1).map(({ manifest }) => manifest.sessionId),
    });
    for (const project of workspace.projects)
      for (const kind of Object.values(JSON_DOCUMENT_DEFINITIONS)
        .map((definition) => definition.kind)
        .filter((kind) => kind !== 'mod-info' && kind !== 'misc-config')) {
        const list = (await workspace.invoke('main', 'query_entity_list', {
          payload: { sessionId: project.manifest.sessionId, kind },
        })) as T.EntityData[];
        expect(list.map(({ id }) => id).sort()).toEqual(
          [...project.entities.values()]
            .filter((entity) => entity.kind === kind)
            .map(({ id }) => id)
            .sort(),
        );
        expect(list.every(({ target }) => target.write.root === project.manifest.modRoot)).toBe(true);
      }
    const owner = workspace.projects[1]!;
    const catalogue = (await workspace.invoke('main', 'query_joint_edit', {
      payload: { root: owner.graph('variant').root, catalog: 'variants' },
    })) as T.JointVariantCatalogResult;
    expect(new Set(catalogue.catalog.entries.map(({ source }) => source.source))).toEqual(new Set(['mod', 'reference', 'core']));
    expect(catalogue.catalog.wingPreviews).toEqual({});
    expect(catalogue.coreRoot).toBe(coreRoot);
    const wings = (await workspace.invoke('main', 'query_joint_edit', {
      payload: { root: owner.graph('variant').root, catalog: 'wings' },
    })) as T.JointVariantCatalogResult;
    const fighter = wings.catalog.entries.find((entry) => entry.id === 'sarissa_wing')!;
    expect(fighter.label).toBe('希腊矛 支援战斗机');
    expect(fighter).not.toHaveProperty('preview');
    expect(fighter.specSource).toMatchObject({ source: 'core', relPath: 'data/variants/fighters/sarissa_Fighter.variant' });
    expect(fighter.specVersion!.path).toBe(fighter.specSource!.path);
    expect(wings.catalog.wingPreviews.sarissa_Fighter!.hull.spec.hullId).toBe('sarissa');
    expect(catalogue.referenceMods).toEqual(
      owner
        .sources()
        .filter((source) => source !== owner && source.manifest.modRoot !== coreRoot)
        .map(({ manifest }) => ({ modRoot: manifest.modRoot, name: manifest.modInfo!.name })),
    );
    const local = (await workspace.invoke('main', 'query_joint_edit', {
      payload: { root: owner.graph('variant').root, catalog: 'variants', catalogSource: 'mod' },
    })) as T.JointVariantCatalogResult;
    expect(new Set(local.catalog.entries.map(({ source }) => source.source))).toEqual(new Set(['mod', 'reference']));
  });

  it('renders and filters complete slot metadata while retaining raw IDs', async () => {
    const workspace = createBrowserWorkspace();
    const atlas = workspace.projects[1]!;
    const ship = [...atlas.entities.values()].find((entity) => entity.kind === 'ship')!;
    const response = (await workspace.invoke('main', 'query_hull_references', {
      payload: { sessionId: atlas.manifest.sessionId, referenceIds: [ship.id] },
    })) as { weaponSlots: Record<string, { id: string; type?: string; size?: string; mount?: string }[]> };
    expect(response).not.toHaveProperty('slotLayouts');
    const hull = atlas.graph('ship', ship.id).hull!;
    const layout = (await workspace.invoke('main', 'query_hull_references', {
      payload: { sessionId: atlas.manifest.sessionId, referenceIds: [ship.id, 'missing'], slotLayout: true },
    })) as T.HullReferencesResult;
    expect(layout.groups).toEqual([]);
    expect(layout.slotLayouts).not.toHaveProperty('missing');
    const physical = (ship.data as { weaponSlots: { id: string; type: string; size: string; mount: string }[] }).weaponSlots;
    expect(layout.slotLayouts?.[ship.id]?.map((s) => s.id)).toEqual(physical.map((s) => s.id));
    expect(layout.builtInWeaponSlots[ship.id]?.map((s) => s.id)).toEqual(Object.keys(hull.builtInWeapons).sort());
    const slots = physical.filter(
      (slot) =>
        !['STATION_MODULE', 'DECORATIVE', 'SYSTEM', 'BUILT_IN', 'LAUNCH_BAY'].includes(slot.type) &&
        !Object.hasOwn(hull.builtInWeapons, slot.id),
    );
    expect(layout.weaponSlots[ship.id]).toEqual(response.weaponSlots[ship.id]);
    expect(response.weaponSlots[ship.id]).toEqual(
      slots.map(({ id, type, size, mount }) => expect.objectContaining({ id, type, size, mount })),
    );
  });
});
