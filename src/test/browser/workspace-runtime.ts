import type * as T from '@/shared/types';
import { reactive } from 'vue';
import { weaponAnimationFrameCount } from '@/domain/weapon-fire-preview/preview-definition';
import { createLocationChannel } from './location-channel';
import { createWorkspaceProject } from './project';
import { workspaceRoots, coreRoot, gameRoot } from './sample-data';
import { dispatch as dispatchScene } from './runtime/commands';
import { createSettingsFixture } from '../fixtures/settings';
import { jsonFileFixture } from '../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import { entityTargetFixture } from '../fixtures/entity-target';
import { buildModNavigationSections } from '@/domain/workspace/mod-navigation';
import { gameQuery, gameCatalog, gameCatalogSources, matchesCatalogScope } from './queries';
import { gameImages, gameAudio } from './sample-data';
import { gameCommands } from './queries';
import { normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import { initializeWindowsPathCase } from '@/shared/lib/paths';
import { windowsPathCaseFixture } from '../fixtures/windows-path-case';
import { isCsvBusinessRow } from '@/domain/csv-editor/csv-rule-context';
import { cell, csvIdentityColumn, formatModVersion } from '@/shared/lib/starsector';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { nexerelinFactionPath } from '@/domain/json-editor/json-config-entities';
import { miscConfigDefinition } from '@/domain/misc-config';
import { composeJson } from '@/domain/json-composition';
import { isRowData } from '@/shared/lib/row-data';
import { createJavaComponentPreview } from './java-analysis';
import { createJavaQueryPreview } from './java-queries';
import { createCodeEditorPreview } from './code-editor';
import { createJavaProjectPreview } from './java-project';
import type { JavaProjectAction } from '@/shared/types/java-project.types';
import { gameFiles } from './sample-data';
import { savedWriteFixture, sessionUpdateFixture } from '../fixtures/write-result';

type Handler = (event: { event: string; id: number; payload: unknown }) => void | Promise<void>;
type DeliveryChannel = { onmessage: (delivery: T.ProjectSyncDelivery) => void };
export function createBrowserWorkspace(
  systemTheme: T.AppTheme = 'light',
  buildProjects = () => [coreRoot, ...workspaceRoots].map((root, index) => createWorkspaceProject(root, index)),
) {
  const javaAnalysis = createJavaComponentPreview();
  const locations = createLocationChannel();
  const javaQueries = createJavaQueryPreview((label) => {
    const identity = windows.get(label)!.context!.identity;
    if (identity.type !== 'code-editor') throw new Error('Java queries require a code editor');
    const receiver = project(identity.sessionId);
    const files = new Map<string, string>();
    for (const source of javaSources(receiver))
      for (const [file, text] of source.project.textFiles)
        if (file.endsWith('.java') && source.roots.some((root) => pathBelongsToRoot(file, root))) files.set(file, text);
    return files;
  });
  const javaProject = createJavaProjectPreview();
  const codeEditor = createCodeEditorPreview(
    (owner, request) => invoke(owner, 'request_window', { payload: request }) as Promise<T.WindowRequestReceipt>,
  );
  initializeWindowsPathCase(windowsPathCaseFixture);
  let references: T.ReferenceSource[] = [];
  let projects = buildProjects();
  function connectProjectSources() {
    projects.forEach((entry) => entry.setSources(() => sourceList(entry)));
  }
  connectProjectSources();
  const windows = new Map<
    string,
    { context: T.ManagedWindowContext | null; status: T.ManagedWindowStatus; ready: boolean; generation: number }
  >();
  const listeners = new Map<number, { label: string; event: string; handler: Handler; target?: string }>();
  const channels = new Map<string, DeliveryChannel>();
  type SaveChannel = { onmessage: (message: T.WindowSaveMessage) => void };
  const saveReceivers = new Map<string, { channel: SaveChannel; generation: number }>();
  const editTargets = new Map<string, T.EditWriteTarget[]>();
  const saveReplies = new Map<
    number,
    { owner: string; receiver: string; generation: number; resolve: (reply: T.WindowSaveReply) => void; reject: (error: unknown) => void }
  >();
  let nextId = 0,
    generation = 0,
    revision = 0,
    settings = createSettingsFixture({ starsectorRoot: gameRoot });
  const appearance = reactive({
    theme: (settings.theme ?? systemTheme) as T.AppTheme,
    accent: 'blue' as T.AccentPreset,
    customAccent: '#2563eb',
  });
  function updateAppearance() {
    Object.assign(appearance, {
      theme: settings.theme ?? systemTheme,
      accent: settings.accent,
      customAccent: settings.customAccent,
    });
  }
  let state: T.PersistedWorkspace = {
    mods: projects.slice(1).map(({ manifest }) => ({
      modRoot: manifest.modRoot,
      displayName: String(manifest.modInfo!.name),
      version: formatModVersion(manifest.modInfo!.version),
      referenceable: false,
    })),
    starsectorRoot: gameRoot,
    gameMods: [],
    gameWarnings: [],
    columnWidths: {},
  };
  const faults = { delay: 0, read: false, save: false };
  const diagnostics: { level: string; message: string; window: string }[] = [];
  const calls: { window: string; command: string; sessionId?: string }[] = [];
  const replies = new Map<string, (accepted: boolean) => void>();
  let onWindows = () => {};
  const project = (sessionId: string) => projects.find((entry) => entry.manifest.sessionId === sessionId)!;
  const roots = new Map<string, string>();
  function addWindow(label: string, context: T.ManagedWindowContext | null) {
    windows.set(label, { context, status: { dirty: false, saving: false }, ready: false, generation: ++generation });
    onWindows();
  }
  async function emit(event: string, payload: unknown, target?: string) {
    await Promise.all(
      [...listeners]
        .filter(([, entry]) => entry.event === event && (!target || entry.label === target || entry.target === target))
        .map(([id, entry]) => entry.handler({ event, id, payload })),
    );
  }
  function sourceList(receiver: ReturnType<typeof project>) {
    return [
      receiver,
      ...references.filter((source) => source.sessionId !== receiver.manifest.sessionId).map((source) => project(source.sessionId)),
      projects[0]!,
    ].filter((entry, index, all) => all.indexOf(entry) === index);
  }
  function presentEntity(receiver: ReturnType<typeof project>, entity: T.EntityData): T.EntityData {
    if (!entity.composition || !isRowData(entity.data)) return entity;
    const composition = entity.composition,
      data = entity.data;
    const result = structuredClone(entity);
    const local = entity.kind === 'mission' && isRowData(data.descriptor) ? data.descriptor : data;
    const effective = composeJson(local, composition);
    const resourceData: T.RowData =
      result.kind === 'mission' ? { icon: 'data/missions/' + result.id + '/' + String(effective.icon ?? '') } : effective;
    const references = receiver.resources(result.kind, result.id, resourceData);
    for (const [key, resource] of Object.entries(references)) {
      const field = key === 'sprite' && ['ship', 'skin'].includes(result.kind) ? 'spriteName' : key;
      if (Object.hasOwn(local, field)) continue;
      const layer = composition.layers.findLast((entry) => Object.hasOwn(entry.data, field));
      if (!layer) {
        delete references[key];
        continue;
      }
      const source = sourceList(receiver).find((entry) => normalizeFsPath(entry.manifest.modRoot) === normalizeFsPath(layer.source.root));
      const inherited = source?.entities.get(source.entityKey(result.kind, result.id))?.resourceRefs[key];
      if (inherited)
        references[key] = {
          ...inherited,
          source: layer.source.source,
          ...(layer.source.reference ? { reference: layer.source.reference } : {}),
        };
      else
        references[key] = {
          ...resource,
          source: layer.source.source,
          ...(layer.source.reference ? { reference: layer.source.reference } : {}),
        };
    }
    result.resourceRefs = references;
    return result;
  }
  function findEntity(receiver: ReturnType<typeof project>, kind: T.EntityKind, id: string) {
    for (const source of sourceList(receiver)) {
      const entity = source.entities.get(source.entityKey(kind, id));
      if (!entity) continue;
      const result = structuredClone(entity);
      if (source !== receiver) {
        result.target = entityTargetFixture(kind, id, 'create', receiver.manifest.modRoot);
        result.target.source = {
          ...entity.target.write,
          source: source === projects[0] ? 'core' : 'reference',
          ...(source === projects[0] ? {} : { reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } }),
        };
        result.resourceRefs = Object.fromEntries(
          Object.entries(result.resourceRefs).map(([key, resource]) => [
            key,
            resource.source === 'core'
              ? resource
              : { ...resource, source: 'reference', reference: { sessionId: source.manifest.sessionId, modRoot: source.manifest.modRoot } },
          ]),
        );
      }
      return presentEntity(receiver, result);
    }
    return null;
  }
  function javaSources(receiver: ReturnType<typeof project>) {
    return [
      receiver,
      ...references.filter(({ sessionId }) => sessionId !== receiver.manifest.sessionId).map(({ sessionId }) => project(sessionId)),
    ].map((source) => ({
      project: source,
      roots: javaProject
        .run(source, { kind: 'read' })
        .sources.filter((root) => [...source.textFiles.keys()].some((path) => pathBelongsToRoot(path, root))),
    }));
  }
  function publishReferences(change?: T.JavaProjectChange) {
    const result = savedWriteFixture();
    if (change) result.javaProjectChange = change;
    result.sessionUpdates = projects.map((entry) => ({
      ...sessionUpdateFixture(entry.manifest.sessionId, entry.manifest.modRoot),
      content: { manifest: structuredClone(entry.manifest), invalidation: { ...result.invalidation, session: true } },
    }));
    revision++;
    for (const channel of channels.values())
      channel.onmessage({
        kind: 'references',
        snapshot: { revision, sources: references },
        event: { originWindowLabel: 'main', sessionId: null, modRoot: '', reason: 'refresh', result: structuredClone(result) },
      });
  }
  function removeReferenceSessions(ids: string[]) {
    const next = references.filter(({ sessionId }) => !ids.includes(sessionId));
    if (next.length === references.length) return;
    references = next;
    publishReferences({ modRoot: null, sessions: [], sourcePaths: [], configuration: true });
  }
  function notify(
    label: string,
    receiver: ReturnType<typeof project>,
    result: T.WriteResult,
    reason: 'save' | 'refresh' = 'save',
    requestId = 'external-' + ++revision,
  ) {
    const { sessionId, modRoot } = receiver.manifest;
    const change = javaProject.changed(receiver, result.invalidation.paths);
    if (change) result.javaProjectChange = change;
    for (const [window, channel] of channels) {
      const scope = windows.get(window)?.context?.identity.modRoot;
      if (scope && normalizeFsPath(scope) !== normalizeFsPath(modRoot)) continue;
      channel.onmessage({
        kind: 'saved',
        requestId,
        event: { originWindowLabel: label, sessionId, modRoot, reason, result: structuredClone(result) },
      });
    }
    if (references.some((source) => source.sessionId === sessionId)) publishReferences(change);
  }
  function releaseSaveReceiver(label: string) {
    saveReceivers.delete(label);
    for (const [id, pending] of saveReplies) {
      if (pending.receiver !== label && pending.owner !== label) continue;
      saveReplies.delete(id);
      pending.reject(new Error('保存窗口已释放'));
    }
  }
  async function close(label: string, scope: T.CloseScope) {
    const targets = [...windows]
      .filter(
        ([key, entry]) =>
          scope.kind === 'application' ||
          (scope.kind === 'window'
            ? key === label
            : entry.context && 'sessionId' in entry.context.identity && scope.sessionIds.includes(entry.context.identity.sessionId)),
      )
      .map(([key]) => key);
    const operationId = ++nextId;
    async function deliver(target: string, phase: T.ClosePhase) {
      const key = JSON.stringify([target, operationId, phase]);
      const reply = new Promise<boolean>((resolve) => replies.set(key, resolve));
      await emit('window-lifecycle-close-requested', { operationId, phase, scope, onlyIfClean: false, releasedSessions: [] }, target);
      const accepted = await reply;
      replies.delete(key);
      return accepted;
    }
    for (const phase of ['hold', 'settle', 'prepare', 'confirm', 'flush'] as const) {
      for (const target of targets) {
        if (!(await deliver(target, phase))) {
          for (const key of targets) await deliver(key, 'resume');
          return { status: 'cancelled', destroyedWindows: [], releasedSessions: [], diagnostic: null };
        }
      }
    }
    const releasedSessions =
      scope.kind === 'sessions' ? scope.sessionIds : scope.kind === 'application' ? projects.map((entry) => entry.manifest.sessionId) : [];
    removeReferenceSessions(releasedSessions);
    setTimeout(() => {
      targets.forEach((key) => {
        codeEditor.release(key);
        javaQueries.release(key);
        windows.delete(key);
        locations.release(key);
        channels.delete(key);
        releaseSaveReceiver(key);
        editTargets.delete(key);
        for (const [id, listener] of listeners) if (listener.label === key) listeners.delete(id);
      });
      onWindows();
    }, 0);
    return { status: 'closed', destroyedWindows: targets, releasedSessions, diagnostic: null };
  }
  async function invoke(label: string, command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    calls.push({ window: label, command });
    if (command === 'java_editor') {
      return javaQueries.invoke(label, args.action as Parameters<typeof javaQueries.invoke>[1]);
    }
    if (javaAnalysis.commands.has(command)) return javaAnalysis.invoke(command, args);
    if (codeEditor.commands.has(command)) return codeEditor.invoke(label, command, args);
    const request = command === 'save_project' ? (args.request as T.SaveRequest) : null;
    if (request) {
      command = request.action.kind;
      args = { payload: request.action.input };
    }
    const payload = (args.payload ?? args) as Record<string, unknown>;
    const current = windows.get(label)!;
    let requestedSession = payload.sessionId;
    switch (command) {
      case 'query_joint_edit':
        requestedSession = (payload.root as T.JointEditRoot).sessionId;
        break;
      case 'prepare_joint_edit':
        requestedSession = (payload.baseline as T.JointEditSnapshot).root.sessionId;
        break;
      case 'save_joint_edit':
        requestedSession = (payload.snapshot as T.JointEditSnapshot).root.sessionId;
        break;
    }
    const sessionId = String(
      requestedSession ??
        (current.context && 'sessionId' in current.context.identity ? current.context.identity.sessionId : projects[1]!.manifest.sessionId),
    );
    const receiver = project(sessionId);
    calls[calls.length - 1]!.sessionId = sessionId;
    if (/^(query|load|scan)_/.test(command)) {
      if (faults.delay) await new Promise((resolve) => setTimeout(resolve, faults.delay));
      if (faults.read) {
        faults.read = false;
        throw new Error('测试工作区读取失败');
      }
    }
    if (request && faults.save) {
      faults.save = false;
      throw new Error('测试工作区保存失败');
    }
    let result: unknown;
    switch (command) {
      case 'code_editor_sources': {
        const selected = javaSources(receiver);
        return {
          revision,
          analysisRoots: selected.flatMap((source) => source.roots),
          sources: selected.flatMap(({ project: { manifest }, roots }, index) =>
            (index ? roots.map((root) => relativePathFromRoot(manifest.modRoot, root)) : [null]).map((directory) => ({
              sessionId: manifest.sessionId,
              modRoot: manifest.modRoot,
              label: String(manifest.modInfo?.name ?? 'Core') + (index && roots.length > 1 ? ' / ' + directory : ''),
              directory,
              readOnly: index > 0,
            })),
          ),
        };
      }
      case 'java_project':
        return javaProject.run(receiver, args.action as JavaProjectAction);
      case 'preview_java_deployment':
        return javaProject.preview(receiver, String(args.artifact), String(args.target));
      case 'get_window_bootstrap':
        return current.context
          ? {
              kind: 'managed',
              context: current.context,
              restoring: true,
              modName: String(receiver.manifest.modInfo!.name),
              windowsPathCaseMap: windowsPathCaseFixture,
            }
          : { kind: 'main', windowsPathCaseMap: windowsPathCaseFixture };
      case 'get_current_window_context':
        return current.context;
      case 'get_current_window_request':
        return null;
      case 'accept_window_request':
        return true;
      case 'ready_close':
        current.ready = true;
        return;
      case 'reply_close':
        replies.get(JSON.stringify([label, args.operationId, args.phase]))!(Boolean(args.accepted));
        return;
      case 'request_close':
        return close(label, (args.scope ?? payload.scope) as T.CloseScope);
      case 'update_managed_window_status':
        current.status = args.payload as T.ManagedWindowStatus;
        return;
      case 'request_window': {
        const input = args.payload as T.NativeWindowRequest;
        const existing = [...windows].find(([, entry]) => stableDeepEqual(entry.context?.identity, input.identity));
        if (existing) {
          focus(existing[0]);
          return { label: existing[0], requestId: existing[1].context!.requestId, status: 'accepted' };
        }
        const key = 'window-' + ++nextId;
        const kind = input.input.kind === 'editor' ? 'editor' : input.input.kind === 'text-editor' ? 'text-editor' : input.input.kind;
        addWindow(key, {
          label: key,
          revision: 1,
          receiverGeneration: 1,
          requestId: nextId,
          title: input.title,
          kind,
          identity: input.identity,
          input: input.input,
        } as T.ManagedWindowContext);
        return { label: key, requestId: nextId, status: 'accepted' };
      }
      case 'focus_managed_window': {
        const found = [...windows].find(([, entry]) => stableDeepEqual(entry.context?.identity, args.identity));
        if (found) focus(found[0]);
        return Boolean(found);
      }
      case 'retarget_managed_window':
        current.context = {
          ...current.context!,
          identity: args.identity,
          input: args.input ?? current.context!.input,
          title: args.title,
          revision: current.context!.revision + 1,
        } as T.ManagedWindowContext;
        return current.context;
      case 'register_save_window':
        channels.set(label, args.channel as DeliveryChannel);
        channels.get(label)!.onmessage({ kind: 'references', snapshot: { revision, sources: references }, event: null });
        return;
      case 'register_window_save_receiver': {
        releaseSaveReceiver(label);
        const generation = ++nextId;
        saveReceivers.set(label, { channel: args.channel as SaveChannel, generation });
        return generation;
      }
      case 'unregister_window_save_receiver':
        if (saveReceivers.get(label)?.generation === args.generation) releaseSaveReceiver(label);
        return;
      case 'request_window_save': {
        const recipient = String(args.receiver);
        const registration = saveReceivers.get(recipient);
        const request = args.request as T.WindowSaveRequest;
        if (!registration) throw new Error('保存窗口尚未就绪');
        const { generation, channel } = registration;
        if (request.action.kind === 'save') {
          const { handle } = request.action.participant;
          if (handle.receiver !== recipient || handle.generation !== generation) throw new Error('保存窗口已变化，请重新保存');
        }
        return new Promise<T.WindowSaveReply>((resolve, reject) => {
          const requestId = ++nextId;
          saveReplies.set(requestId, { owner: label, receiver: recipient, generation, resolve, reject });
          channel.onmessage({ requestId, receiverGeneration: generation, request });
        });
      }
      case 'reply_window_save': {
        const pending = saveReplies.get(Number(args.requestId));
        if (!pending || pending.receiver !== label || pending.generation !== args.generation) return;
        saveReplies.delete(Number(args.requestId));
        if (args.diagnostic) pending.reject(args.diagnostic);
        else pending.resolve(args.result as T.WindowSaveReply);
        return;
      }
      case 'update_edit_target_registration':
        editTargets.set(label, args.targets as T.EditWriteTarget[]);
        return;
      case 'query_edit_target_owners':
        return [...editTargets]
          .filter(
            ([owner, targets]) =>
              windows.has(owner) &&
              targets.some((target) =>
                (args.targets as T.EditWriteTarget[]).some((own) => own.sessionId === target.sessionId && own.modRoot === target.modRoot),
              ),
          )
          .map(([owner]) => owner);
      case 'unregister_save_window':
        channels.delete(label);
        return;
      case 'set_reference_sources':
        references = (args.sessionIds as string[]).map((id) => {
          const { sessionId, modRoot } = project(id).manifest;
          return { sessionId, modRoot };
        });
        publishReferences({ modRoot: null, sessions: [], sourcePaths: [], configuration: true });
        return;
      case 'read_settings':
        return { revision, value: settings, performanceMonitorActive: false };
      case 'save_settings':
        settings = (args.payload as { settings: T.AppSettings }).settings;
        updateAppearance();
        revision++;
        await emit('app-settings-changed', { revision, value: settings, performanceMonitorActive: false });
        return { revision, value: settings, performanceMonitorActive: false };
      case 'load_workspace':
        return state;
      case 'save_workspace':
        state = (args.payload as T.SaveWorkspacePayload).state;
        return;
      case 'open_project_session': {
        const target = projects.find((entry) => normalizeFsPath(entry.manifest.modRoot) === normalizeFsPath(String(payload.modRoot)))!;
        roots.set(target.manifest.sessionId, String(payload.modRoot));
        return {
          ...target.manifest,
          modRoot: String(payload.modRoot),
        };
      }
      case 'close_project_session':
        removeReferenceSessions([sessionId]);
        return;
      case 'scan_game_overview':
        return {
          starsectorRoot: gameRoot,
          coreAvailable: true,
          modsDir: gameRoot + '/mods',
          mods: projects.slice(1).map(({ manifest }) => ({
            modRoot: manifest.modRoot,
            id: manifest.modInfo!.id,
            name: manifest.modInfo!.name,
            version: formatModVersion(manifest.modInfo!.version),
            description: cell(manifest.modInfo!.description),
            hasModInfo: true,
          })),
          warnings: [],
        };
      case 'detect_directory':
        return {
          kind: 'mod-in-game',
          selectedPath: payload.path,
          starsectorRoot: gameRoot,
          modRoot: payload.path,
          overview: null,
          warnings: [],
        };
      case 'query_entity_locations': {
        const entries: T.EntityLocationEntry[] = [];
        for (const [table, value] of receiver.tables) {
          if (table === 'corvusSpawnpoints') continue;
          for (const row of value.rows) {
            if (!isCsvBusinessRow(row, table)) continue;
            entries.push({
              kind: 'table',
              table,
              rowKey: row.rowKey,
              id: cell(row.data[csvIdentityColumn(table)]),
              name: cell(row.data.name),
            });
          }
        }
        for (const { kind, id, data } of receiver.entities.values()) {
          if (kind === 'skin' || kind === 'variant' || kind === 'faction' || kind === 'mission' || kind === 'projectile') {
            const value = isRowData(data) ? data : {};
            const name = kind === 'mission' && isRowData(value.list) ? value.list.name : (value.displayName ?? value.hullName);
            entries.push({ kind, id, name: cell(name) });
          }
        }
        return entries;
      }
      case 'query_entity_list':
        return [...receiver.entities.values()]
          .filter((entity) => entity.kind === payload.kind)
          .map((entity) => presentEntity(receiver, structuredClone(entity)));
      case 'query_entity':
        return findEntity(receiver, payload.kind as T.EntityKind, String(payload.id));
      case 'query_draft_resources': {
        const kind = payload.kind as T.EntityKind;
        const id = String(payload.id);
        const draft = payload.draft as T.RowData;
        const resources = receiver.resources(
          kind,
          id,
          kind === 'mission' ? { icon: `data/missions/${id}/${(draft.descriptor as T.RowData).icon}` } : draft,
        );
        if (kind !== 'weapon' || !payload.weaponAnimationFrames) return resources;
        const count = weaponAnimationFrameCount(draft);
        const saved = findEntity(receiver, kind, id)?.resourceRefs;
        const frames: Record<string, T.ResourceRef> = {};
        for (const field of ['turretSprite', 'hardpointSprite']) {
          const current = resources[field];
          const base = saved?.[field]?.relPath === current?.relPath ? saved?.[field] : current;
          if (!base?.relPath.endsWith('00.png')) continue;
          for (let frame = 1; frame < count; frame++) {
            const key = `${field}[${frame}]`;
            frames[key] = { ...base, key, relPath: base.relPath.slice(0, -6) + String(frame).padStart(2, '0') + '.png' };
          }
        }
        return frames;
      }
      case 'query_entity_edit_target': {
        const entity = findEntity(receiver, payload.kind as T.EntityKind, String(payload.id));
        const target =
          entity?.target ?? entityTargetFixture(payload.kind as T.EntityKind, String(payload.id), 'create', receiver.manifest.modRoot);
        return { target, baseVersions: entity?.baseVersions ?? [receiver.version(target.write.path)] };
      }
      case 'query_entity_identity_intent': {
        const source = payload.source as T.EntityEditTarget;
        const nextWrite = entityTargetFixture(source.kind, String(payload.nextId), 'create', receiver.manifest.modRoot).write;
        return { source, nextId: String(payload.nextId), nextWrite, destinationVersion: { path: nextWrite.path, fingerprint: null } };
      }
      case 'get_app_log_status':
        return {
          path: 'M:/browser-logs/sample.log',
          sizeBytes: 0,
          recording: 'active',
          level: settings.logLevel,
          lastError: null,
          dropped: 0,
          pending: 0,
        };
      case 'append_app_logs':
      case 'flush_app_logs':
      case 'stop_app_log':
        return;
      case 'query_core_root':
        return gameRoot;
      case 'scan_core_fields':
        return Object.fromEntries(
          [...projects[0]!.tables].map(([table, { header, rows }]) => [
            table,
            header.map((key) => ({
              key,
              type: typeof rows[0]?.data[key] === 'number' ? 'float' : typeof rows[0]?.data[key] === 'boolean' ? 'boolean' : 'string',
              origin: 'core',
            })),
          ]),
        );
      case 'scan_core_graphics':
        return [...gameImages.keys()]
          .filter((path) => path.startsWith(coreRoot + '/'))
          .map((path) => path.slice(coreRoot.length + 1))
          .concat(
            [...projects[0]!.textFiles.keys()]
              .filter((path) => /graphics\/fonts\/[^/]+\.fnt$/.test(path))
              .map((path) => path.slice(coreRoot.length + 1)),
          );
      case 'invalidate_core_cache':
      case 'set_window_core_subscription':
      case 'retry_source_watch':
        return;
      case 'query_csv_table_index':
      case 'query_csv_validation':
      case 'query_csv_table_rows':
      case 'prepare_csv_associated_specs':
      case 'create_csv_table':
      case 'save_csv_patch':
        result = gameQuery(receiver, command, payload);
        break;
      case 'prepare_json_source_recovery': {
        const input = args.payload as T.JsonRecoveryRequest;
        const origin = input.origin,
          mission = origin.kind === 'entity' && origin.target.kind === 'mission';
        const relPath =
          origin.kind === 'modInfo'
            ? 'mod_info.json'
            : origin.kind === 'miscConfig'
              ? miscConfigDefinition(origin.file).path
              : origin.target.relPath + (mission ? '/descriptor.json' : '');
        const path = receiver.manifest.modRoot + '/' + relPath;
        const file = gameQuery(receiver, 'read_json_document', { relPath }) as T.JsonDocumentFile | null;
        const entity = origin.kind === 'entity' ? findEntity(receiver, origin.target.kind, origin.target.id) : null;
        const companion =
          origin.kind === 'entity' && origin.target.kind === 'faction'
            ? (gameQuery(receiver, 'read_json_document', { relPath: nexerelinFactionPath(origin.target.id) }) as T.JsonDocumentFile | null)
            : null;
        const currentSources: T.JsonRecoveryPlan['currentSources'] = file
          ? { [mission ? 'descriptor' : 'file']: projectJsonValue(file.document.content) }
          : {};
        if (file && mission) {
          const data = entity!.data as T.RowData;
          Object.assign(currentSources, {
            text: receiver.textFiles.get(path.replace(/descriptor\.json$/, 'mission_text.txt'))!,
            index: { rows: [{ data: data.list, isComment: false }] },
          });
        }
        return {
          request: input,
          documents: {
            ...(file ? { [mission ? 'descriptor' : 'file']: file.document } : {}),
            ...(companion ? { nexerelin: companion.document } : {}),
          },
          missingPaths: file ? [] : [path],
          currentSources,
          baseVersions: [...(file?.baseVersions ?? [receiver.version(path)]), ...(companion?.baseVersions ?? [])],
          resourceRefs: entity?.resourceRefs ?? {},
        } satisfies T.JsonRecoveryPlan;
      }
      case 'recreate_json_sources': {
        const input = payload as unknown as T.JsonSourceRestore,
          origin = input.plan.request.origin,
          baseline = input.baseline;
        if (origin.kind === 'miscConfig') gameQuery(receiver, 'save_misc_config', { kind: origin.file, document: input.documents.file });
        else if (origin.kind === 'modInfo') {
          const path = receiver.manifest.modRoot + '/mod_info.json';
          receiver.textFiles.set(path, JSON.stringify(baseline.file, null, 2));
          receiver.write(null, { kind: 'json', origin }, [path]);
        } else
          receiver.document(
            origin.target.kind === 'variant'
              ? 'create_variant_entity'
              : origin.target.kind === 'skin'
                ? 'create_skin_entity'
                : 'create_indexed_config_entity',
            {
              kind: origin.target.kind,
              nextId: origin.target.id,
              previousId: null,
              relPath: origin.target.relPath,
              document: input.documents[origin.target.kind === 'mission' ? 'descriptor' : 'file'],
              text: origin.target.kind === 'mission' ? (baseline.text as T.RowData).content : undefined,
              indexRow: baseline.list,
            } as unknown as Parameters<typeof receiver.document>[1],
          );
        result = receiver.write(
          await invoke(label, 'prepare_json_source_recovery', { payload: input.plan.request }),
          { kind: 'recovery', origin },
          [],
        );
        break;
      }
      case 'save_variant_entity':
      case 'create_variant_entity':
      case 'delete_variant_entity':
      case 'save_skin_entity':
      case 'create_skin_entity':
      case 'delete_skin_entity':
      case 'save_indexed_config_entity':
      case 'create_indexed_config_entity':
      case 'delete_indexed_config_entity': {
        result = receiver.document(command, payload as unknown as Parameters<typeof receiver.document>[1]);
        break;
      }
      case 'save_editor_spec': {
        const input = args.payload as T.SpecSave;
        const entity = receiver.entities.get(receiver.entityKey(input.target.kind, input.target.id));
        const spec = projectJsonValue(input.document.content) as T.RowData;
        const data = input.target.kind === 'weapon' || input.target.kind === 'projectile' ? { ...(entity!.data as T.RowData), spec } : spec;
        const saved = receiver.saveEntity(input.target, data);
        result = { ...saved, content: { target: { kind: 'spec', target: input.target }, value: jsonFileFixture(spec) } };
        break;
      }
      case 'save_mod_info': {
        const input = args.payload as T.ModInfoSave;
        const modInfo = projectJsonValue(input.document.content) as T.RowData;
        receiver.textFiles.set(receiver.manifest.modRoot + '/mod_info.json', JSON.stringify(modInfo, null, 2) + '\n');
        result = receiver.write(jsonFileFixture(modInfo), { kind: 'json', origin: { kind: 'modInfo' } }, [
          receiver.manifest.modRoot + '/mod_info.json',
        ]);
        break;
      }
      case 'query_hull_references': {
        return gameQuery(receiver, command, payload);
      }
      case 'query_file_history':
        return receiver.history;
      case 'clear_file_history':
        receiver.snapshots.length = 0;
        receiver.redos.length = 0;
        receiver.history.undoStack = [];
        receiver.history.redoStack = [];
        receiver.history.revision++;
        return receiver.history;
      case 'apply_file_change_set':
        result = receiver.undo(payload.direction as 'undo' | 'redo');
        break;
      case 'refresh_project_sources':
        result = receiver.write(
          null,
          { kind: 'json', origin: { kind: 'modInfo' } },
          (payload.sources as T.InvalidatedResourceScope[]).map(
            (source) => (source.source === 'core' ? coreRoot : receiver.manifest.modRoot) + '/' + source.relPath,
          ),
        );
        break;
      case 'query_file_search': {
        const query = String(payload.query).trim();
        const files = [...new Set([...receiver.textFiles.keys(), ...gameImages.keys(), ...gameAudio.keys()])]
          .filter(
            (path) =>
              path.startsWith(receiver.manifest.modRoot + '/') &&
              (!payload.directory || path.startsWith(receiver.manifest.modRoot + '/' + String(payload.directory) + '/')),
          )
          .map((path) => path.slice(receiver.manifest.modRoot.length + 1));
        const paths = new Set<string>(),
          matchedPaths: string[] = [];
        for (const file of files) {
          const parts = file.split('/');
          for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
        }
        const entries = new Map<string, T.FileEntry>();
        for (const path of paths)
          if (path.split('/').at(-1)!.toLowerCase().includes(query.toLowerCase())) {
            matchedPaths.push(path);
            const parts = path.split('/');
            for (let i = 1; i <= parts.length; i++) {
              const relPath = parts.slice(0, i).join('/');
              entries.set(relPath, {
                name: parts[i - 1]!,
                relPath,
                kind: files.includes(relPath) ? 'file' : 'directory',
                sizeBytes: null,
                modifiedAt: null,
              });
            }
          }
        return { query, entries: [...entries.values()], matchedPaths };
      }
      case 'query_file_directory': {
        const directory = payload.directory as string | null;
        const prefix = directory ? directory + '/' : '';
        const assets = [...gameImages.keys(), ...gameAudio.keys()]
          .filter((path) => path.startsWith(receiver.manifest.modRoot + '/'))
          .map((path) => [path, null] as const);
        const files = [...new Map([...[...receiver.textFiles].map(([path, text]) => [path, text.length] as const), ...assets]).entries()];
        return {
          directory,
          entries: [
            ...new Map(
              files
                .map(([path, sizeBytes]) => [path.slice(receiver.manifest.modRoot.length + 1), sizeBytes] as const)
                .filter(([path]) => path.startsWith(prefix))
                .map(([path, sizeBytes]) => {
                  const name = path.slice(prefix.length).split('/')[0]!;
                  const relPath = prefix + name;
                  return [
                    name,
                    {
                      name,
                      relPath,
                      kind: path === relPath ? 'file' : 'directory',
                      sizeBytes: path === relPath ? sizeBytes : null,
                      modifiedAt: null,
                    },
                  ];
                }),
            ).values(),
          ],
        };
      }
      case 'query_file_text_target':
        return receiver.textFiles.has(receiver.manifest.modRoot + '/' + payload.relPath)
          ? { sessionId, modRoot: receiver.manifest.modRoot, path: receiver.manifest.modRoot + '/' + payload.relPath }
          : null;
      case 'load_text_file': {
        const path = [...receiver.textFiles.keys()].find((path) => normalizeFsPath(path) === normalizeFsPath(String(payload.path)))!;
        return {
          path,
          text: receiver.textFiles.get(path),
          encoding: 'UTF-8',
          writable: true,
          baseVersions: [{ path, fingerprint: receiver.versions.get(path) ?? '1' }],
        };
      }
      case 'save_text_file': {
        const path = String(payload.path);
        receiver.textFiles.set(path, String(payload.text));
        result = receiver.write(null, null, [path]);
        break;
      }
      case 'save_text_batch': {
        const input = payload as unknown as T.TextBatchSave;
        const changes: T.CommittedFileChange[] = input.files.map((file) => ({
          kind: 'file',
          beforePath: file.path,
          afterPath: file.target ?? file.path,
          beforeExists: true,
          afterExists: true,
          afterText: file.text,
          beforeBinary: false,
          afterBinary: false,
          beforeFiles: [],
          afterFiles: [],
        }));
        for (const change of changes) {
          receiver.textFiles.delete(change.beforePath);
          receiver.textFiles.set(change.afterPath, change.afterText!);
        }
        const saved = receiver.write(
          null,
          null,
          changes.map((change) => change.afterPath),
        );
        saved.changes = changes;
        saved.invalidation.renames = changes
          .filter((change) => change.beforePath !== change.afterPath)
          .map((change) => [change.beforePath, change.afterPath]);
        result = saved;
        break;
      }
      case 'query_joint_edit': {
        const input = payload as unknown as T.JointEditQuery;
        if (input.catalog)
          return {
            root: input.root,
            ...gameCatalogSources(receiver),
            referenceSettings: { values: {}, versions: [], resources: {} },
            catalog: {
              kind: input.catalog,
              entries: gameCatalog(receiver, input.catalog).filter((entry) => matchesCatalogScope(entry, input.catalogSource)),
            },
          } satisfies T.JointVariantCatalogRead;
        return receiver.queryJoint(input);
      }
      case 'prepare_joint_edit':
        return {
          snapshot: receiver.model.project((payload as unknown as T.JointEditDraft).baseline.root),
          values: (payload as unknown as T.JointEditDraft).values,
          conflicts: [],
        };
      case 'save_joint_edit': {
        const joint = payload as unknown as T.SaveJointEditPayload;
        result = receiver.model.saveJoint(joint);
        break;
      }
      case 'query_weapon_spec_data': {
        const found = findEntity(receiver, 'weapon', String(payload.id));
        if (!found) return null;
        const data = found.data as T.RowData;
        return { ...found, weapon: data.spec, weaponCsvRow: data.csvRow, resourceRefs: Object.values(found.resourceRefs), isNew: false };
      }
      case 'query_engine_render_assets':
      case 'query_resource_data_urls':
      case 'query_csv_row_preview':
      case 'query_csv_row_resources':
      case 'query_csv_source_options':
      case 'query_image_source_options':
        result = gameQuery(receiver, command, payload);
        break;
      default:
        result = gameCommands.has(command) ? gameQuery(receiver, command, payload) : await dispatchScene(command, args, receiver.model);
    }
    if (request) {
      const saved = result as T.WriteResult;
      saved.sessionUpdates.forEach((update) => {
        update.sessionId = sessionId;
        update.modRoot = roots.get(sessionId) ?? receiver.manifest.modRoot;
        update.content.manifest = { ...receiver.manifest, modRoot: update.modRoot };
      });
      notify(label, receiver, saved, command === 'refresh_project_sources' ? 'refresh' : 'save', request.id);
    }
    return result;
  }
  function focus(label: string) {
    document.querySelector<HTMLIFrameElement>(`iframe[data-window="${label}"]`)?.focus();
  }
  addWindow('main', null);
  return {
    javaQueries,
    locations,
    get projects() {
      return projects;
    },
    windows,
    javaAnalysis,
    codeEditor,
    faults,
    diagnostics,
    calls,
    appearance,
    invoke,
    emit,
    focus,
    notify,
    findEntity,
    sourceList,
    get state() {
      return state;
    },
    get references() {
      return references;
    },
    navigation: buildModNavigationSections(projects[1]!.manifest).flatMap((section) => section.items),
    setWindowListener(callback: () => void) {
      onWindows = callback;
      return () => {
        onWindows = () => {};
      };
    },
    listen(label: string, event: string, handler: Handler, target?: string) {
      const id = ++nextId;
      listeners.set(id, { label, event, handler, target });
      return () => listeners.delete(id);
    },
    openSampleWindow(
      kind: 'editor' | 'text-editor' | 'immersive-editor' | 'weapon-fire-preview' | 'code-editor',
      targetKind: T.SpecEditorKind | T.JointEditKind = kind === 'immersive-editor' ? 'variant' : 'ship',
    ) {
      if (kind === 'code-editor') {
        const root = gameRoot + '/mods/code_sample';
        let sample = projects.find((project) => project.manifest.modRoot === root);
        if (!sample) {
          gameFiles.set(root + '/mod_info.json', JSON.stringify({ id: 'code_sample', name: 'Code sample', version: '1' }));
          sample = createWorkspaceProject(root, projects.length);
          sample.setSources(() => [sample!, projects[0]!]);
          projects.push(sample);
          for (const [index, path] of ['src/alpha/Entry.java', 'src/beta/Entry.java', 'src/Third.java'].entries())
            sample.textFiles.set(root + '/' + path, 'class Sample' + index + ' {}\r\n');
        }
        return invoke('main', 'open_code_editor', {
          key: crypto.randomUUID(),
          input: {
            sessionId: sample.manifest.sessionId,
            modRoot: root,
            files: [...sample.textFiles.keys()]
              .filter((path) => path.endsWith('.java'))
              .slice(0, 3)
              .map((path) => ({ path })),
          },
        });
      }
      const receiver =
        targetKind === 'wing'
          ? projects[1]!
          : projects.slice(1).find((source) => [...source.entities.values()].some((entity) => entity.kind === targetKind))!;
      const targetId =
        targetKind === 'wing'
          ? receiver.model.graph('wing').root.id
          : [...receiver.entities.values()].find((entity) => entity.kind === targetKind)!.id;
      const weapon = [...receiver.entities.values()].find((entity) => entity.kind === 'weapon')!;
      const identity: T.WindowIdentity =
        kind === 'editor'
          ? {
              type: 'spec',
              sessionId: receiver.manifest.sessionId,
              modRoot: receiver.manifest.modRoot,
              kind: targetKind as T.SpecEditorKind,
              id: targetId,
            }
          : kind === 'text-editor'
            ? {
                type: 'text-editor',
                sessionId: receiver.manifest.sessionId,
                modRoot: receiver.manifest.modRoot,
                path: receiver.manifest.modRoot + '/mod_info.json',
              }
            : kind === 'immersive-editor'
              ? {
                  type: 'immersive',
                  sessionId: receiver.manifest.sessionId,
                  modRoot: receiver.manifest.modRoot,
                  kind: targetKind as T.JointEditKind,
                  id: targetId,
                }
              : { type: 'weapon-fire-preview', sessionId: receiver.manifest.sessionId, modRoot: receiver.manifest.modRoot, id: weapon.id };
      const input: T.ManagedWindowInput =
        kind === 'editor'
          ? { kind: 'editor', starsectorRoot: gameRoot }
          : kind === 'text-editor'
            ? { kind: 'text-editor', location: { contextLabel: null, contextSeverity: null, message: null, line: null, column: null } }
            : kind === 'immersive-editor'
              ? { kind: 'immersive-editor', rowKey: null }
              : { kind: 'weapon-fire-preview', source: { kind: 'saved' } };
      return invoke('main', 'request_window', {
        payload: { identity, input, title: kind, width: 1000, height: 700, minWidth: 500, minHeight: 400 },
      });
    },
    replayExternalUpdates() {
      return this.externalUpdate();
    },
    async closeApplication() {
      return close('main', { kind: 'application' });
    },
    setAppearance(patch: Partial<Pick<T.AppSettings, 'theme' | 'accent' | 'customAccent'>>) {
      return emit('browser-appearance-request', patch, 'main');
    },
    reopen() {
      for (const label of saveReceivers.keys()) releaseSaveReceiver(label);
      editTargets.clear();
      windows.clear();
      locations.clients.clear();
      channels.clear();
      listeners.clear();
      addWindow('main', null);
    },
    restoreSample() {
      projects = buildProjects();
      references = [];
      connectProjectSources();
      state = {
        mods: projects.slice(1).map(({ manifest }) => ({
          modRoot: manifest.modRoot,
          displayName: String(manifest.modInfo!.name),
          version: formatModVersion(manifest.modInfo!.version),
          referenceable: false,
        })),
        starsectorRoot: gameRoot,
        gameMods: [],
        gameWarnings: [],
        columnWidths: {},
      };
      settings = createSettingsFixture({ starsectorRoot: gameRoot });
      updateAppearance();
      this.reopen();
    },
    externalUpdate() {
      const receiver = projects[1]!;
      const current = JSON.parse(receiver.textFiles.get(receiver.manifest.modRoot + '/mod_info.json')!) as T.RowData;
      const modInfo = { ...current, description: String(current.description ?? '') + '\nExternal update' };
      receiver.textFiles.set(receiver.manifest.modRoot + '/mod_info.json', JSON.stringify(modInfo, null, 2) + '\n');
      const result = receiver.write({ file: modInfo }, { kind: 'json', origin: { kind: 'modInfo' } }, [
        receiver.manifest.modRoot + '/mod_info.json',
      ]);
      notify('external', receiver, result, 'refresh');
    },
  };
}
export type BrowserWorkspace = ReturnType<typeof createBrowserWorkspace>;
export { workspaceClient, clientWindowLabel } from './workspace-client';
