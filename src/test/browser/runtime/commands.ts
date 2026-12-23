import type {
  JointEditQuery,
  JointEditDraft,
  JointEditPrepared,
  SaveJointEditPayload,
  CsvSave,
  AppSettings,
  CsvTableIndex,
  CsvTableRowsRead,
  CsvTableIndexPayload,
  CsvTableRowsPayload,
  CsvValidationRequest,
  AppendAppLogsPayload,
  EngineRenderAssets,
  ManagedWindowContext,
  AppLogStatus,
  MiscConfigWrite,
  JsonRecoveryRequest,
  JsonRecoveryPlan,
  ProjectSyncDelivery,
  SaveRequest,
  WriteResult,
  SourceRefresh,
} from '@/shared/types';
import { csvIdentityColumn } from '@/shared/lib/starsector';
import { createSettingsFixture } from '../../fixtures/settings';
import { jsonFileFixture } from '../../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import { windowsPathCaseFixture } from '../../fixtures/windows-path-case';
import { sessionUpdateFixture, savedWriteFixture } from '../../fixtures/write-result';
import { matchesCatalogScope } from '../queries';
import { createBrowserModel, type BrowserModel } from '../model';
import { emit } from './events';
import { MISC_CONFIG_FILES, miscConfigDefinition } from '@/domain/misc-config';
import { CONFIG_FIELD_SOURCES, isConfigFieldSource } from '@/domain/schema/schema-source-definitions';
import type { RowData } from '@/shared/types';

let model: BrowserModel;
const modelQueries = new WeakMap<BrowserModel, (command: string, payload: Record<string, unknown>) => unknown>();
export function installModelQueries(model: BrowserModel, query: (command: string, payload: Record<string, unknown>) => unknown) {
  modelQueries.set(model, query);
}
let saveChannel: { onmessage: (delivery: ProjectSyncDelivery) => void } | null = null;
export function installBrowserModel(next: BrowserModel) {
  model = next;
}
export function browserModel() {
  return model;
}
export function browserWindowLabel() {
  return model.context?.label ?? 'main';
}

export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const request = command === 'save_project' ? (args.request as SaveRequest) : null;
  if (request) {
    command = request.action.kind;
    args = { payload: request.action.input };
  }
  if (command === 'query_joint_edit') {
    const delay = Number(new URLSearchParams(location.search).get('readDelay') ?? 0);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  const failure = model.failures.get(command);
  if (failure) {
    model.failures.delete(command);
    throw typeof failure === 'string' ? Error(failure) : failure;
  }
  const result = await dispatch(command, args);
  if (request) {
    const { id } = request;
    saveChannel!.onmessage({ kind: 'waiting', modRoot: model.manifest.modRoot, waiting: true });
    saveChannel!.onmessage({
      kind: 'saved',
      requestId: id,
      event: {
        originWindowLabel: browserWindowLabel(),
        sessionId: model.sessionId,
        modRoot: model.manifest.modRoot,
        reason: command === 'refresh_project_sources' ? 'refresh' : 'save',
        result: structuredClone(result) as WriteResult,
      },
    });
    saveChannel!.onmessage({ kind: 'waiting', modRoot: model.manifest.modRoot, waiting: false });
  }
  return structuredClone(result) as T;
}
export async function dispatch(command: string, args: Record<string, unknown>, model = browserModel()): Promise<unknown> {
  const value = modelQueries.get(model)?.(command, (args.payload ?? {}) as Record<string, unknown>);
  if (value !== undefined) return value;
  switch (command) {
    case 'register_window_save_receiver':
      return 1;
    case 'unregister_window_save_receiver':
      return;
    case 'request_window_save':
      throw Error('请在完整工作区中保存 Mod');
    case 'register_save_window':
      saveChannel = args.channel as typeof saveChannel;
      saveChannel!.onmessage({ kind: 'references', snapshot: { revision: 0, sources: [] }, event: null });
      return;
    case 'unregister_save_window':
      saveChannel = null;
      return;
    case 'resolve_save_sources':
    case 'abandon_project_saves':
    case 'retry_project_save':
    case 'wait_project_saves':
      return;
    case 'read_settings':
      return model.settingsSnapshot();
    case 'read_default_settings':
      return createSettingsFixture();
    case 'save_settings': {
      const snapshot = model.saveSettings((args.payload as { settings: AppSettings }).settings);
      await emit('app-settings-changed', snapshot);
      return snapshot;
    }
    case 'query_system_fonts':
      return ['Arial', 'Consolas', 'Courier New', 'Microsoft YaHei'];
    case 'scan_core_fields':
      return {};
    case 'query_core_root':
      return (args.payload as { sessionId: string | null }).sessionId
        ? model.manifest.starsectorRoot
        : (model.settingsSnapshot().value.starsectorRoot ?? (args.payload as { starsectorRoot: string | null }).starsectorRoot);
    case 'scan_core_graphics':
      return ['graphics/sample.svg'];
    case 'invalidate_core_cache':
    case 'set_window_core_subscription':
    case 'retry_source_watch':
      return;
    case 'get_app_log_status':
      return {
        path: (model.settings.logDirectory ?? 'M:/tool-data') + '/sample.log',
        sizeBytes: model.logEntries * 80,
        recording: 'active',
        level: model.settings.logLevel,
        lastError: null,
        dropped: 0,
        pending: 0,
      } satisfies AppLogStatus;
    case 'append_app_logs':
      model.logEntries += (args.payload as AppendAppLogsPayload).entries.length;
      return;
    case 'stop_app_log':
      return;
    case 'clear_app_log_file':
      model.logEntries = 0;
      return dispatch('get_app_log_status', {}, model);
    case 'open_config_dir':
      return;
    case 'performance_monitor_batch':
      model.monitor.records += (args.batch as { samples: unknown[] }).samples.length;
      return;
    case 'performance_monitor_report': {
      const action = args.action;
      if (action === 'reset') {
        model.monitor.records = 0;
        model.monitor.overwritten = 0;
        model.monitor.startedAt = Date.now();
      }
      if (action === 'export') model.monitor.path = 'M:/tool-data/performance-monitor/sample.json';
      if (action === 'traceStart') {
        model.monitor.traceState = 'recording';
        model.monitor.traceStartedAt = Date.now();
        model.monitor.traceSeconds = Number(args.traceSeconds ?? 15);
      }
      if (
        action === 'traceStop' ||
        (model.monitor.traceState === 'recording' && Date.now() >= model.monitor.traceStartedAt + model.monitor.traceSeconds * 1000)
      )
        model.monitor.traceState = 'ready';
      return model.monitor;
    }
    case 'query_csv_validation': {
      const request = args.payload as CsvValidationRequest;
      return {
        complete: false,
        entities: Object.fromEntries(request.entities.map(({ kind, id }) => [`${kind}:${id}`, { hullSize: 'CRUISER', weaponSlots: [] }])),
        sources: Object.fromEntries(request.sources.map((source) => [source, []])),
        files: Object.fromEntries(request.files.map((path) => [path, true])),
        classes: Object.fromEntries(request.classes.map((name) => [name, true])),
      };
    }
    case 'query_csv_table_index': {
      model.readRows();
      const payload = args.payload as CsvTableIndexPayload;
      const search = payload.search?.trim().toLowerCase() ?? '';
      const id = csvIdentityColumn(payload.table);
      const keys = payload.searchField === 'id-name' ? [id, 'name'] : [payload.searchField === 'id' ? id : payload.searchField];
      const rows = model.rows.filter((row) =>
        keys.some((key) =>
          String(row.data[key] ?? '')
            .toLowerCase()
            .includes(search),
        ),
      );
      return {
        table: payload.table,
        header: model.header,
        totalRows: model.rows.length,
        rowKeys: rows.map((r) => r.rowKey),
        rows: rows.slice(0, payload.initialCount),
        validationRows: payload.validationColumns.length
          ? model.rows.map((row) => ({
              rowKey: row.rowKey,
              isComment: row.isComment,
              data: Object.fromEntries(payload.validationColumns.map((key) => [key, row.data[key] ?? ''])),
            }))
          : [],
        baseVersions: [{ path: model.manifest.tableSummaries.ships.path, fingerprint: String(model.saveCount) }],
      } satisfies CsvTableIndex;
    }
    case 'query_csv_table_rows': {
      model.readRows();
      const payload = args.payload as CsvTableRowsPayload;
      const byKey = new Map(model.rows.map((row) => [row.rowKey, row]));
      return {
        table: payload.table,
        rows: payload.rowKeys.map((key) => byKey.get(key)!),
        baseVersions: [{ path: model.manifest.tableSummaries.ships.path, fingerprint: String(model.saveCount) }],
      } satisfies CsvTableRowsRead;
    }
    case 'save_csv_patch':
      return model.saveCsv(args.payload as CsvSave);
    case 'query_misc_config_files':
      return MISC_CONFIG_FILES.map(({ kind, path }) => ({
        kind,
        path: model.manifest.modRoot + '/' + path,
        relPath: path,
        state: (
          kind === 'corvusSpawnpoints' ? model.manifest.tableSummaries[kind].available : model.miscFiles.some((file) => file.kind === kind)
        )
          ? 'present'
          : 'missing',
        error: null,
      }));
    case 'query_misc_config_file':
      return model.miscFiles.find((file) => file.kind === (args.payload as { kind: string }).kind) ?? null;
    case 'prepare_json_source_recovery': {
      const request = args.payload as JsonRecoveryRequest;
      if (request.origin.kind !== 'miscConfig') throw new Error('Browser fixture expects misc config recovery');
      const definition = miscConfigDefinition(request.origin.file);
      const file = model.miscFiles.find((file) => file.kind === definition.kind);
      return {
        request,
        documents: file ? { file: file.document } : {},
        baseVersions: file?.baseVersions ?? [{ path: model.manifest.modRoot + '/' + definition.path, fingerprint: null }],
        missingPaths: file ? [] : [definition.path],
        currentSources: file ? { file: file.data } : {},
        resourceRefs: {},
      } satisfies JsonRecoveryPlan;
    }
    case 'save_misc_config':
    case 'delete_misc_config': {
      const payload = args.payload as MiscConfigWrite;
      const data = command === 'save_misc_config' ? projectJsonValue(payload.document.content) : null;
      const document = data === null ? null : jsonFileFixture(data);
      const result = model.receipt(document, {
        kind: 'json',
        origin: { kind: 'miscConfig', file: payload.kind },
      });
      const definition = miscConfigDefinition(payload.kind);
      const path = model.manifest.modRoot + '/' + definition.path;
      result.baseVersions = [{ path, fingerprint: command === 'save_misc_config' ? String(model.saveCount) : null }];
      result.invalidation.paths = [path];
      result.invalidation.resources = [{ source: 'mod', relPath: definition.path }];
      result.sessionUpdates[0]!.content.invalidation = result.invalidation;
      const index = model.miscFiles.findIndex((file) => file.kind === payload.kind);
      if (index !== -1) model.miscFiles.splice(index, 1);
      if (command === 'save_misc_config')
        model.miscFiles.push({
          kind: payload.kind,
          path,
          relPath: definition.path,
          data: data!,
          document: document!,
          composition: { layers: [], excluded: [], replace: false },
          baseVersions: result.baseVersions,
        });
      return result;
    }
    case 'query_csv_row_preview':
      return { resourceRef: null };
    case 'query_csv_row_resources': {
      const payload = args.payload as { rowKeys: string[]; drafts: typeof model.rows },
        byKey = new Map([...model.rows, ...payload.drafts].map((row) => [row.rowKey, row]));
      return Object.fromEntries(
        payload.rowKeys.map((rowKey) => {
          const row = byKey.get(rowKey);
          if (!row) throw new Error(`CSV row key does not exist: ${rowKey}`);
          return [rowKey, !row.isComment ? (model.rowResources.get(rowKey) ?? null) : null];
        }),
      );
    }
    case 'query_csv_source_options': {
      const source = (args.payload as { source: string }).source;
      if (isConfigFieldSource(source)) {
        const data = model.miscFiles.find((file) => file.relPath === CONFIG_FIELD_SOURCES[source])?.data as RowData | undefined;
        const values = Object.keys((source === 'config:designTypes' ? data?.designTypeColors : data) ?? {}).filter(
          (key) => source !== 'config:sounds' || key !== 'music',
        );
        const core = {
          'config:sounds': ['sample_core_effect'],
          'config:designTypes': ['Low Tech'],
          'config:hullStyles': ['LOW_TECH'],
          'config:engineStyles': ['LOW_TECH'],
          'config:shipRoleGroups': ['combatSmall'],
        }[source];
        return (
          [
            ['mod', values],
            ['core', core.filter((key) => !values.includes(key))],
          ] as const
        ).map(([origin, ids]) => ({
          origin,
          options: ids.map((value) => ({ value, label: value, description: null, resourceRef: null, origin })),
        }));
      }
      const values =
        source === 'csv:shipSystems.id'
          ? ['ammofeed', 'sample_system']
          : source === 'hull:ids'
            ? ['aurora', 'sample_hull']
            : source.startsWith('csv:wings.')
              ? model.catalog('wings').map((entry) => entry.id)
              : source.startsWith('csv:weapons.')
                ? model.catalog('weapons').map((entry) => entry.id)
                : ['sample', 'browser'];
      return [
        {
          origin: 'mod',
          options: values.map((value) => ({ value, label: value, description: '浏览器样本', origin: 'mod', resourceRef: null })),
        },
      ];
    }
    case 'query_hull_references':
      return {
        groups: [
          {
            origin: 'mod',
            kind: 'ship',
            options: ['aurora', 'sample_hull'].map((value) => ({ label: value, value, origin: 'mod', kind: 'ship', resourceRef: null })),
          },
        ],
        hullNames: { aurora: 'Aurora', sample_hull: 'Sample hull' },
        sprites: {},
        builtInWeaponSlots: {},
        weaponSlots: {
          sample_hull: [
            { id: 'S1', type: 'BALLISTIC', size: 'SMALL', mount: 'HARDPOINT', origin: 'mod' },
            { id: 'S2', type: 'ENERGY', size: 'MEDIUM', mount: 'TURRET', origin: 'mod' },
            { id: 'S3', type: 'MISSILE', size: 'LARGE', mount: 'HIDDEN', origin: 'mod' },
          ],
        },
        moduleSlots: { sample_hull: [{ id: 'MODULE', type: 'STATION_MODULE', size: 'LARGE', mount: 'TURRET', origin: 'mod' }] },
      };
    case 'query_joint_edit': {
      const payload = args.payload as JointEditQuery;
      if (payload.catalog)
        return {
          root: payload.root,
          ...model.catalogSources(),
          catalog: {
            kind: payload.catalog,
            entries: model.catalog(payload.catalog).filter((entry) => matchesCatalogScope(entry, payload.catalogSource)),
          },
          referenceSettings: model.graph(payload.root.kind).referenceSettings,
        };
      if (payload.root.kind === 'wing' && !payload.root.id) payload.root.id = model.graph('wing').root.id;
      return model.project(payload.root, payload.values);
    }
    case 'prepare_joint_edit': {
      const payload = args.payload as JointEditDraft;
      return { snapshot: model.project(payload.baseline.root), values: payload.values, conflicts: [] } satisfies JointEditPrepared;
    }
    case 'save_joint_edit':
      return model.saveJoint(args.payload as SaveJointEditPayload);
    case 'query_engine_render_assets':
      return { styles: {}, resources: {}, versions: [] } satisfies EngineRenderAssets;
    case 'query_resource_data_urls':
      if (model.resourceDelay) await new Promise((resolve) => setTimeout(resolve, model.resourceDelay));
      return {
        entries: (args.payload as { resources: { relPath: string }[] }).resources.map((resource) => ({
          ...resource,
          dataUrl: model.resourceDataUrl(resource.relPath),
        })),
      };
    case 'query_image_source_options': {
      const { directories, missionId } = args.payload as { directories: string[]; missionId: string | null };
      return [
        {
          origin: 'mod',
          options: directories.map((directory) => {
            const value = directory === '.' ? 'sample.png' : directory + '/sample.png';
            return { label: 'sample.png', value, description: missionId, resourceRef: null, origin: 'mod' };
          }),
        },
      ];
    }
    case 'query_original_font':
      return fontResult((args.payload as { fontId: string }).fontId);
    case 'query_edit_target_owners':
      return [];
    case 'get_current_window_context':
      return model.context;
    case 'get_current_window_request':
      return null;
    case 'get_window_bootstrap':
      return model.context
        ? { kind: 'managed', context: model.context, restoring: true, modName: '浏览器样本', windowsPathCaseMap: windowsPathCaseFixture }
        : { kind: 'main', windowsPathCaseMap: windowsPathCaseFixture };
    case 'accept_window_request':
      return true;
    case 'retarget_managed_window':
      model.context = {
        ...model.context,
        identity: args.identity,
        input: args.input,
        revision: model.context.revision + 1,
      } as ManagedWindowContext;
      return model.context;
    case 'query_file_history':
      return { revision: 1, undoStack: [], redoStack: [] };
    case 'refresh_project_sources': {
      const update = sessionUpdateFixture(model.sessionId, model.manifest.modRoot).content;
      const result = {
        ...update,
        manifest: model.manifest,
        invalidation: {
          ...update.invalidation,
          resources: (args.payload as SourceRefresh).sources,
        },
      };
      return {
        ...savedWriteFixture(),
        changes: [],
        identityChanges: [],
        keyMap: [],
        content: null,
        baseVersions: [],

        history: { revision: 0, undoStack: [], redoStack: [] },
        invalidation: result.invalidation,
        sessionUpdates: [{ sessionId: model.sessionId, modRoot: model.manifest.modRoot, content: result }],
      };
    }
    case 'update_edit_target_registration':
    case 'reserve_edit_targets':
    case 'reserve_window_targets':
    case 'release_window_targets':
    case 'update_managed_window_status':
    case 'ready_close':
    case 'reply_close':
    case 'fail_window_request':
    case 'fail_window_startup':
      return;
    case 'focus_managed_window':
      return false;
    case 'request_window':
      return { label: 'browser-window', requestId: 1, status: 'accepted' };
    case 'request_close':
      await emit('browser-close', null);
      return { status: 'closed', destroyedWindows: [], releasedSessions: [], diagnostic: null };
    default:
      throw Error('浏览器样本未实现命令：' + command);
  }
}
let fontImage: string, fontDefinition: string;
function fontResult(fontId: string) {
  if (!fontImage) {
    const characters = Array.from(__BROWSER_FONT_CHARS__);
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = Math.ceil(characters.length / 32) * 16;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.font = '14px "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'top';
    const lines = characters.map((character, i) => {
      const x = (i % 32) * 16,
        y = Math.floor(i / 32) * 16;
      ctx.fillText(character, x, y);
      return `char id=${character.codePointAt(0)} x=${x} y=${y} width=16 height=16 xoffset=0 yoffset=0 xadvance=${Math.ceil(ctx.measureText(character).width)} page=0`;
    });
    fontDefinition = [
      `common lineHeight=16 base=14 scaleW=512 scaleH=${canvas.height} pages=1 packed=0`,
      'page id=0 file="sample.png"',
      ...lines,
    ].join('\n');
    fontImage = canvas.toDataURL();
  }
  return {
    status: 'available',
    root: 'M:/game',
    fontId,
    path: 'sample.fnt',
    definition: fontDefinition,
    pages: [{ id: 0, path: 'sample.png', dataUrl: fontImage }],
  };
}
export function resetBrowserModel(scene = model.scene, count?: number) {
  installBrowserModel(createBrowserModel(scene, count));
  return model;
}
