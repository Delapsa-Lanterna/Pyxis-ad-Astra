import type * as T from '@/shared/types';
import { reactive } from 'vue';
import { weaponAnimationFrameCount } from '@/domain/weapon-fire-preview/preview-definition';
import { createLocationChannel } from './location-channel';
import { createWorkspaceProject } from './project';
import { workspaceRoots, coreRoot, gameRoot, gameTablePaths } from './sample-data';
import { readGameCsv } from './format';
import { inspectBrowserDraft } from './inspection';
import { dispatch as dispatchScene } from './runtime/commands';
import { createSettingsFixture } from '../fixtures/settings';
import { jsonFileFixture } from '../fixtures/json-file';
import { projectJsonValue } from '@/domain/json-document';
import { entityTargetFixture } from '../fixtures/entity-target';
import { buildModNavigationSections } from '@/domain/workspace/mod-navigation';
import { gameQuery, gameCatalog, gameCatalogSources, catalogResult, presentEntity, findEntity } from './queries';
import { gameImages, gameAudio } from './sample-data';
import { gameCommands } from './queries';
import { normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import { initializeWindowsPathCase } from '@/shared/lib/paths';
import { windowsPathCaseFixture } from '../fixtures/windows-path-case';
import { cell, csvIdentityColumn, deepClone, formatModVersion, isCsvBusinessRow } from '@/shared/lib/starsector';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { nexerelinFactionPath } from '@/domain/json-editor/json-config-entities';
import { miscConfigDefinition } from '@/domain/misc-config';
import { isRowData } from '@/shared/lib/row-data';
import { createJavaComponentPreview } from './java-analysis';
import { createJavaQueryPreview } from './java-queries';
import { changeBrowserFiles, previewBrowserFiles } from './code-files';
import { createCodeEditorPreview } from './code-editor';
import { createJavaProjectPreview } from './java-project';
import type { JavaProjectAction } from '@/shared/types/java-project.types';
import { gameFiles } from './sample-data';
import { savedWriteFixture, sessionUpdateFixture } from '../fixtures/write-result';

interface WindowDelivery {
  context: T.ManagedWindowContext;
  finish: (status: T.WindowRequestReceipt['status']) => void;
  fail: (diagnostic: unknown) => void;
}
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
  const codeLayouts = new Map<string, T.CodeLayout>();
  const codeEditor = createCodeEditorPreview(
    (owner, request) => invoke(owner, 'request_window', { payload: request }) as Promise<T.WindowRequestReceipt>,
  );
  initializeWindowsPathCase(windowsPathCaseFixture);
  let references: T.ReferenceSource[] = [];
  let referenceSnapshot: T.ReferenceSources = { revision: 0, sources: references };
  let projects = buildProjects();
  function connectProjectSources() {
    projects.forEach((entry) =>
      entry.setSources(
        () => sourceList(entry),
        () => compositionSources(entry),
      ),
    );
  }
  connectProjectSources();
  const windows = new Map<
    string,
    {
      context: T.ManagedWindowContext | null;
      status: T.ManagedWindowStatus;
      ready: boolean;
      generation: number;
      active?: WindowDelivery;
      pending?: WindowDelivery;
    }
  >();
  const listeners = new Map<number, { label: string; event: string; handler: Handler; target?: string }>();
  const channels = new Map<string, DeliveryChannel>();
  type SaveChannel = { onmessage: (message: T.WindowSaveMessage) => void };
  const saveReceivers = new Map<string, { channel: SaveChannel; generation: number }>();
  const editTargets = new Map<string, T.EditWriteTarget[]>();
  const saveReplies = new Map<
    number,
    {
      owner: string;
      receiver: string;
      generation: number;
      request: T.WindowSaveRequest;
      resolve: (reply: T.WindowSaveReply) => void;
      reject: (error: unknown) => void;
    }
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
  type CloseReply = { accepted: boolean; decision?: T.CloseDecision; diagnostic?: T.ErrorDiagnostic | null };
  const replies = new Map<string, (response: CloseReply) => void>();
  const closing = new Map<number, { scope: T.CloseScope; targets: string[]; writer?: string }>();
  let onWindows = () => {};
  const project = (sessionId: string) => projects.find((entry) => entry.manifest.sessionId === sessionId)!;
  const roots = new Map<string, string>();
  function sessionRoot({ sessionId, modRoot }: T.ReferenceSource) {
    return roots.get(sessionId) ?? modRoot;
  }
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
  function compositionSources(receiver: ReturnType<typeof project>) {
    const { order = [] } = referenceSnapshot;
    const index = order.indexOf(receiver.manifest.sessionId);
    const preceding = references.filter(({ sessionId }) => {
      const position = order.indexOf(sessionId);
      return sessionId !== receiver.manifest.sessionId && (index < 0 || position < 0 || position < index);
    });
    return [projects[0]!, ...preceding.map(({ sessionId }) => project(sessionId))].filter(
      (source, i, all) => source !== receiver && all.indexOf(source) === i,
    );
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
  function publishReferences(change?: T.JavaProjectChange, publisher?: string, order = referenceSnapshot.order) {
    const result = savedWriteFixture();
    if (change) result.javaProjectChange = change;
    result.sessionUpdates = projects.map(({ manifest }) => {
      const modRoot = sessionRoot(manifest);
      return {
        ...sessionUpdateFixture(manifest.sessionId, modRoot),
        content: { manifest: { ...manifest, modRoot }, invalidation: { ...result.invalidation, session: true } },
      };
    });
    const previous = referenceSnapshot;
    referenceSnapshot = { revision: ++revision, sources: references, order };
    for (const receiver of projects) if (receiver.manifest.sessionId !== publisher) receiver.refreshLayers();
    if (publisher) {
      const scope = previous.retainedScope;
      referenceSnapshot.retainedScope = scope?.sessionId === publisher ? scope : { sessionId: publisher, revision: previous.revision };
    }
    for (const channel of channels.values())
      channel.onmessage({
        kind: 'references',
        snapshot: referenceSnapshot,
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
    reason: 'save' | 'refresh' | 'undo' | 'redo' = 'save',
    requestId = 'external-' + ++revision,
  ) {
    const { sessionId } = receiver.manifest,
      modRoot = sessionRoot(receiver.manifest);
    const change = javaProject.changed(receiver, result.invalidation.paths);
    if (change) result.javaProjectChange = change;
    for (const [window, channel] of channels) {
      const identity = windows.get(window)?.context?.identity;
      if (identity?.modRoot && normalizeFsPath(identity.modRoot) !== normalizeFsPath(modRoot)) continue;
      const receipt = structuredClone(result);
      if (identity?.type !== 'code-editor' && identity?.type !== 'text-editor' && identity?.type !== 'recovery') {
        for (const change of receipt.changes) {
          if (change.afterText !== null) receipt.fileTextOmitted = true;
          change.afterText = null;
          for (const file of change.afterFiles) {
            if (file.text !== null) receipt.fileTextOmitted = true;
            file.text = null;
          }
        }
      }
      channel.onmessage({
        kind: 'saved',
        requestId,
        event: { originWindowLabel: label, sessionId, modRoot, reason, result: receipt },
      });
    }
    if (references.some((source) => source.sessionId === sessionId)) publishReferences(change, sessionId);
  }
  function releaseWindowRequests(label: string) {
    const entry = windows.get(label)!;
    entry.active?.finish('cancelled');
    entry.pending?.finish('cancelled');
  }
  function releaseSaveReceiver(label: string) {
    saveReceivers.delete(label);
    for (const [id, pending] of saveReplies) {
      if (pending.receiver !== label && pending.owner !== label) continue;
      saveReplies.delete(id);
      pending.reject(new Error('处理保存的窗口已关闭'));
    }
  }
  async function close(label: string, requested: T.CloseScope): Promise<T.CloseResult> {
    const scope: T.CloseScope = label === 'main' && requested.kind === 'window' ? { kind: 'application' } : requested;
    const targets = [...windows]
      .filter(
        ([key, entry]) =>
          scope.kind === 'application' ||
          (scope.kind === 'window'
            ? key === label
            : key === 'main' ||
              (entry.context && 'sessionId' in entry.context.identity && scope.sessionIds.includes(entry.context.identity.sessionId))),
      )
      .map(([key]) => key);
    const children = targets.filter((key) => key !== 'main');
    const operationId = ++nextId;
    const task: { scope: T.CloseScope; targets: string[]; writer?: string } = { scope, targets };
    const changes = new Map<string, T.CloseDocument[]>();
    let saving = false;
    let diagnostic: T.ErrorDiagnostic | null = null;
    let restore = label;
    async function deliver(target: string, phase: T.ClosePhase, releasedSessions: string[] = []) {
      const key = JSON.stringify([target, operationId, phase]);
      const reply = new Promise<CloseReply>((resolve) => replies.set(key, resolve));
      try {
        const documents = phase === 'confirm' ? [...changes.values()].flat() : [];
        if (documents.length || phase === 'save') focus(target);
        await emit(
          'window-lifecycle-close-requested',
          { operationId, phase, scope, onlyIfClean: false, releasedSessions, ...(documents.length && { documents }) },
          target,
        );
        const response = await reply;
        diagnostic ??= response.diagnostic ?? null;
        if (!response.accepted || response.diagnostic) {
          if (phase === 'save' || phase === 'verify') restore = target;
          return false;
        }
        const choice = response.decision;
        if (phase === 'prepare' && choice?.kind === 'changes') changes.set(target, choice.documents);
        if (phase === 'confirm' && documents.length) {
          if (choice?.kind !== 'save' && choice?.kind !== 'discard') return false;
          saving = choice.kind === 'save';
        }
        return true;
      } finally {
        replies.delete(key);
      }
    }
    async function all(phase: T.ClosePhase) {
      const accepted = await Promise.all(targets.map((target) => deliver(target, phase)));
      return accepted.every(Boolean);
    }
    async function approve() {
      for (const phase of ['hold', 'settle', 'prepare'] as const) if (!(await all(phase))) return false;
      if (!(await deliver(label, 'confirm'))) return false;
      if (saving) {
        if (!(await all('beginSave'))) return false;
        for (const target of [...children, 'main']) {
          if (!changes.has(target)) continue;
          task.writer = target;
          try {
            if (!(await deliver(target, 'save'))) return false;
          } finally {
            delete task.writer;
          }
        }
      }
      if (!(await all('verify'))) return false;
      for (const target of children) if (!(await deliver(target, 'flush'))) return false;
      return scope.kind !== 'application' || deliver('main', 'flush');
    }
    closing.set(operationId, task);
    try {
      if (!(await approve())) {
        await all('resume');
        focus(restore);
        return { status: diagnostic ? 'failed' : 'cancelled', destroyedWindows: [], releasedSessions: [], diagnostic };
      }
      const releasedSessions =
        scope.kind === 'sessions'
          ? scope.sessionIds
          : scope.kind === 'application'
            ? projects.map((entry) => entry.manifest.sessionId)
            : [];
      const destroyedWindows = scope.kind === 'sessions' ? children : targets;
      removeReferenceSessions(releasedSessions);
      if (scope.kind === 'sessions') await deliver('main', 'resume', releasedSessions);
      setTimeout(() => {
        destroyedWindows.forEach((key) => {
          codeEditor.release(key);
          javaQueries.release(key);
          releaseWindowRequests(key);
          windows.delete(key);
          locations.release(key);
          channels.delete(key);
          releaseSaveReceiver(key);
          editTargets.delete(key);
          for (const [id, listener] of listeners) if (listener.label === key) listeners.delete(id);
        });
        onWindows();
      }, 0);
      return { status: diagnostic ? 'failed' : 'closed', destroyedWindows, releasedSessions, diagnostic };
    } finally {
      closing.delete(operationId);
    }
  }
  async function invoke(label: string, command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    calls.push({ window: label, command });
    if (command === 'recovery_status' || command === 'recovery_acknowledge') {
      // Preview projects never own a native record, so no prior review can still be current.
      if (command === 'recovery_status' && !(args.input as T.WriteRecoveryQuery).reviewId) return { pending: false };
      throw Object.assign(new Error('核对结果已失效'), { code: 'recovery.stale' });
    }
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
    if (request) {
      const id = request.closeOperationId;
      const task = id === undefined ? undefined : closing.get(id);
      const affects = (entry: { scope: T.CloseScope; targets: string[] }) =>
        entry.scope.kind === 'sessions' ? entry.scope.sessionIds.includes(sessionId) : entry.targets.includes(label);
      if (id === undefined ? [...closing.values()].some(affects) : !task || task.writer !== label || !affects(task))
        throw new Error('所属窗口或项目正在关闭');
    }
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
      case 'preview_code_files':
      case 'read_code_layout':
      case 'save_code_layout':
      case 'read_game_log':
      case 'inspect_java_deployment':
      case 'preview_java_deployment':
      case 'deploy_java_artifact':
      case 'change_code_files': {
        const identity = current.context?.identity;
        if (identity?.type !== 'code-editor' || identity.sessionId !== sessionId) throw new Error('文件操作仅适用于当前项目');
        if (command === 'preview_code_files') return previewBrowserFiles(receiver, args.operation as T.CodeFileOperation);
        if (command === 'read_code_layout') return structuredClone(codeLayouts.get(receiver.manifest.modRoot) ?? null);
        if (command === 'save_code_layout') {
          codeLayouts.set(receiver.manifest.modRoot, structuredClone(args.layout as T.CodeLayout));
          return;
        }
        if (command === 'read_game_log') return javaProject.gameLog(receiver, args.cursor as T.GameLogCursor | null);
        if (command === 'inspect_java_deployment') return javaProject.inspect(receiver, String(args.target));
        if (command === 'preview_java_deployment')
          return javaProject.preview(receiver, args.artifact as T.JavaDeploy['artifact'], String(args.target));
        result =
          command === 'deploy_java_artifact'
            ? javaProject.deploy(receiver, payload as unknown as T.JavaDeploy)
            : changeBrowserFiles(receiver, payload as unknown as T.CodeFileChange);
        break;
      }
      case 'locate_code_record': {
        if (current.context?.kind !== 'code-editor') throw new Error('仅代码窗口可以交付定位请求');
        const source = sourceList(receiver).find((entry) =>
          args.source === null ? entry === projects[0] : entry.manifest.sessionId === args.source,
        );
        if (!source) throw new Error('这个 Mod 不在当前项目的引用列表中');
        const { sessionId, modRoot } = (args.source === null ? receiver : source).manifest;
        await emit(
          'code-record-requested',
          {
            sessionId,
            modRoot,
            core: args.source === null,
            target: args.target as T.CodeDestination,
            field: args.field as string | null,
          } satisfies T.CodeLocation,
          'main',
        );
        return;
      }
      case 'reveal_code_path':
        throw new Error('在桌面版中可使用系统文件管理器');
      case 'inspect_code_document':
        return inspectBrowserDraft(String(args.format), String(args.text));
      case 'code_editor_documents': {
        const source = sourceList(receiver).find((entry) =>
          args.source === null ? entry === projects[0] : entry.manifest.sessionId === args.source,
        );
        if (!source) throw new Error('这个 Mod 不在当前项目的引用列表中');
        const result: T.CodeDocument[] = [];
        const encoder = new TextEncoder();
        let size = 0;
        for (const relative of args.paths as string[]) {
          const path = source.manifest.modRoot + '/' + relative;
          const text = source.textFiles.get(path);
          if (text === undefined) {
            if (gameImages.has(path) || gameAudio.has(path)) result.push({ kind: 'binary' });
            else
              result.push({
                kind: 'problem',
                diagnostic: { code: 'text.missing', message: '找不到文件，可能已删除或移动。' + path, location: null },
              });
          } else {
            const length = encoder.encode(text).length;
            if (length > 4 * 1024 * 1024) result.push({ kind: 'large' });
            else {
              result.push({ kind: 'text', text });
              size += length;
              if (size >= 4 * 1024 * 1024) break;
            }
          }
        }
        return result;
      }
      case 'code_editor_sources': {
        const selected = javaSources(receiver);
        return {
          revision,
          tables: Object.entries(receiver.manifest.tableSummaries).map(([table, summary]) => [table, summary.path]),
          coreRoot: receiver.manifest.coreAvailable ? coreRoot : null,
          compositionRoots: compositionSources(receiver).map((source) => source.manifest.modRoot),
          fileRoots: sourceList(receiver).map(({ manifest }, index) => ({
            sessionId:
              index && manifest.modRoot === coreRoot && !selected.some((item) => item.project.manifest.modRoot === coreRoot)
                ? null
                : manifest.sessionId,
            modRoot: manifest.modRoot,
            label: String(manifest.modInfo?.name ?? 'Core'),
            readOnly: index > 0,
          })),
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
        if (current.active || !current.pending) return null;
        current.active = current.pending;
        current.pending = undefined;
        return current.active.context;
      case 'accept_window_request':
      case 'fail_window_request': {
        const delivery = current.active;
        if (!delivery || delivery.context.requestId !== args.requestId || current.context!.receiverGeneration !== args.receiverGeneration)
          return false;
        current.active = undefined;
        if (command === 'fail_window_request') {
          delivery.fail(args.diagnostic);
          return;
        }
        current.context = {
          ...current.context!,
          requestId: delivery.context.requestId,
          input: delivery.context.input,
        } as T.ManagedWindowContext;
        delivery.finish('accepted');
        return true;
      }
      case 'fail_window_startup':
        current.active?.fail(args.diagnostic);
        current.pending?.fail(args.diagnostic);
        current.active = current.pending = undefined;
        return;
      case 'ready_close':
        current.ready = true;
        return;
      case 'reply_close':
        replies.get(JSON.stringify([label, args.operationId, args.phase]))?.({
          accepted: Boolean(args.accepted),
          decision: args.decision as T.CloseDecision | undefined,
          diagnostic: args.diagnostic as T.ErrorDiagnostic | null,
        });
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
          const [receiver, entry] = existing,
            requestId = ++nextId;
          focus(receiver);
          // A mounted editor keeps its active handoff. Only the latest unclaimed request survives.
          entry.pending?.finish('superseded');
          const context = entry.context!;
          context.revision++;
          const result = new Promise<T.WindowRequestReceipt>((resolve, reject) => {
            entry.pending = {
              context: deepClone({ ...context, requestId, input: input.input } as T.ManagedWindowContext),
              finish: (status) => resolve({ label: receiver, requestId, status }),
              fail: reject,
            };
          });
          await emit('managed-window-request-available', requestId, receiver);
          return result;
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
        channels.get(label)!.onmessage({ kind: 'references', snapshot: referenceSnapshot, event: null });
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
        const kind = request.action.kind;
        const allowed =
          kind === 'batch' || kind === 'retry' || kind === 'prepare'
            ? recipient === 'main'
            : kind === 'pendingPaths'
              ? recipient === 'main' && current.context?.identity.type === 'code-editor'
              : label === 'main';
        if (!allowed) throw new Error('保存请求不属于主窗口');
        if (request.action.kind === 'confirm') {
          const active = saveReplies.get(request.action.preparation);
          if (
            !active ||
            active.owner !== recipient ||
            active.receiver !== label ||
            active.request.target.sessionId !== request.target.sessionId ||
            active.request.target.modRoot !== request.target.modRoot ||
            active.request.action.kind !== 'prepare' ||
            active.request.action.preparation.purpose !== request.action.purpose
          )
            throw new Error('保存请求不属于主窗口');
        }
        for (const key of [label, recipient]) {
          if (key === 'main') continue;
          const identity = windows.get(key)?.context?.identity;
          if (
            !identity ||
            !('sessionId' in identity) ||
            identity.sessionId !== request.target.sessionId ||
            normalizeFsPath(identity.modRoot) !== normalizeFsPath(request.target.modRoot)
          )
            throw new Error('保存窗口的项目已变化');
        }

        if (!registration) throw new Error('保存窗口尚未就绪');
        const { generation, channel } = registration;
        if (request.action.kind === 'save') {
          const { handle } = request.action.participant;
          if (handle.receiver !== recipient || handle.generation !== generation) throw new Error('保存窗口已变化，请重新保存');
        }
        return new Promise<T.WindowSaveReply>((resolve, reject) => {
          const requestId = ++nextId;
          saveReplies.set(requestId, { owner: label, receiver: recipient, generation, request, resolve, reject });
          if (kind === 'confirm' || kind === 'save') focus(recipient);
          channel.onmessage({ owner: label, requestId, receiverGeneration: generation, request });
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
          const { manifest } = project(id);
          return { sessionId: id, modRoot: sessionRoot(manifest) };
        });
        publishReferences(
          { modRoot: null, sessions: [], sourcePaths: [], configuration: true },
          undefined,
          (args.order ?? args.sessionIds) as string[],
        );
        return referenceSnapshot.revision;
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
        // Keep the saved snapshot independent of the outgoing window's reactive state.
        state = deepClone((args.payload as T.SaveWorkspacePayload).state);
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
      case 'query_entity_records': {
        const input = payload as unknown as T.EntityRecordSelection;
        const source = input.core ? projects[0]! : receiver;
        const records: T.EntityRecord[] = [];
        function select(data: T.RowData, keys: string[]) {
          return Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]!]));
        }
        for (const [table, value] of source.tables) {
          const keys = input.tables[table];
          if (!keys) continue;
          for (const [index, row] of value.rows.entries()) {
            if (!isCsvBusinessRow(row, table)) continue;
            const id = cell(row.data[csvIdentityColumn(table)]).trim();
            if (!id || (input.id !== undefined && id !== input.id)) continue;
            const rowKey = input.core ? table + ':source:' + index : row.rowKey;
            const entry: T.EntityRecord = {
              kind: 'table',
              table,
              rowKey,
              id,
              name: cell(row.data.name).trim(),
              data: select(row.data, keys),
            };
            const request = input.locate;
            if (!input.core && request?.rowKey === rowKey && keys.includes(request.column)) {
              const text = source.textFiles.get(source.manifest.modRoot + '/' + gameTablePaths[table])!;
              const position = readGameCsv(text).locate(index, request.column);
              if (position) entry.cell = position;
            }
            records.push(entry);
          }
        }
        for (const { kind, id, target, document } of source.entities.values()) {
          if (kind === 'mission' || (input.id !== undefined && id !== input.id)) continue;
          const keys = input.files[kind];
          if (!keys) continue;
          const data = projectJsonValue(document!.content) as T.RowData;
          const name =
            kind === 'ship' || kind === 'skin' ? data.hullName : kind === 'faction' || kind === 'variant' ? data.displayName : data.name;
          records.push({
            kind: 'file',
            entityKind: kind,
            relPath: target.write.relPath,
            id,
            name: cell(name).trim(),
            data: select(data, keys),
          });
        }
        return structuredClone(records);
      }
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
          composition:
            origin.kind === 'miscConfig'
              ? (receiver.model.miscFiles.find((entry) => entry.kind === origin.file)?.composition ?? null)
              : (entity?.composition ?? null),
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
        const data = input.target.kind === 'weapon' ? { ...(entity!.data as T.RowData), spec } : spec;
        const saved = receiver.saveEntity(input.target, data);
        result = {
          ...saved,
          content: {
            target: { kind: 'spec', target: input.target },
            value: jsonFileFixture(spec, receiver.textFiles.get(input.target.write.path)!),
          },
        };
        break;
      }
      case 'save_mod_info': {
        const input = args.payload as T.ModInfoSave;
        const modInfo = projectJsonValue(input.document.content) as T.RowData;
        receiver.textFiles.set(receiver.manifest.modRoot + '/mod_info.json', JSON.stringify(modInfo, null, 2) + '\n');
        result = receiver.write(
          jsonFileFixture(modInfo, receiver.textFiles.get(receiver.manifest.modRoot + '/mod_info.json')!),
          { kind: 'json', origin: { kind: 'modInfo' } },
          [receiver.manifest.modRoot + '/mod_info.json'],
        );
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
      case 'code_editor_core_files':
      case 'query_file_directory':
      case 'query_file_search': {
        const source = command === 'code_editor_core_files' ? projects[0]! : receiver;
        const directory = command === 'code_editor_core_files' ? null : (payload.directory as string | null);
        const prefix = directory ? directory + '/' : '';
        const root = source.manifest.modRoot + '/';
        const files = new Set([...source.textFiles.keys(), ...source.jars.keys(), ...gameImages.keys(), ...gameAudio.keys()]);
        const query = command === 'query_file_search' ? String(payload.query).trim() : null;
        const needle = query?.toLowerCase();
        const candidates = new Set<string>();
        for (const file of [...files, ...source.directories]) {
          if (!file.startsWith(root + prefix)) continue;
          const path = file.slice(root.length);
          let end = path.indexOf('/', prefix.length);
          while (end >= 0) {
            candidates.add(path.slice(0, end));
            if (query === null && command !== 'code_editor_core_files') break;
            end = path.indexOf('/', end + 1);
          }
          if (end < 0) candidates.add(path);
        }
        const entries = new Map<string, T.FileEntry>(),
          matchedPaths: string[] = [];
        const encoder = new TextEncoder();
        for (const candidate of candidates) {
          if (
            needle &&
            !candidate
              .slice(candidate.lastIndexOf('/') + 1)
              .toLowerCase()
              .includes(needle)
          )
            continue;
          if (query !== null) matchedPaths.push(candidate);
          let relPath = candidate;
          while (!entries.has(relPath)) {
            const path = root + relPath,
              text = source.textFiles.get(path),
              slash = relPath.lastIndexOf('/');
            entries.set(relPath, {
              relPath,
              name: relPath.slice(slash + 1),
              kind: files.has(path) ? 'file' : 'directory',
              sizeBytes: text === undefined ? (source.jars.get(path)?.bytes ?? null) : encoder.encode(text).byteLength,
              modifiedAt: null,
            });
            if (query === null || slash < 0) break;
            relPath = relPath.slice(0, slash);
          }
        }
        if (command === 'code_editor_core_files') return [...entries.values()].filter((entry) => entry.kind === 'file');
        return query === null ? { directory, entries: [...entries.values()] } : { query, entries: [...entries.values()], matchedPaths };
      }
      case 'query_file_text_target':
        return receiver.textFiles.has(receiver.manifest.modRoot + '/' + payload.relPath)
          ? { sessionId, modRoot: receiver.manifest.modRoot, path: receiver.manifest.modRoot + '/' + payload.relPath }
          : null;
      case 'load_text_file': {
        const requested = String(payload.path);
        let path: string | undefined = requested;
        if (!receiver.textFiles.has(requested)) {
          const key = normalizeFsPath(requested);
          path = [...receiver.textFiles.keys()].find((candidate) => normalizeFsPath(candidate) === key);
        }
        if (!path) {
          const binary = receiver.jars.has(requested) || gameImages.has(requested) || gameAudio.has(requested);
          throw Object.assign(new Error(binary ? '该文件为二进制内容' : '找不到文件，可能已删除或移动。' + requested), {
            code: binary ? 'text.binary' : 'text.missing',
            location: null,
          });
        }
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
            catalog: catalogResult(input.catalog, gameCatalog(receiver, input.catalog), input.catalogSource),
          } satisfies T.JointVariantCatalogResult;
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
        update.modRoot = sessionRoot(receiver.manifest);
        update.content.manifest = { ...receiver.manifest, modRoot: update.modRoot };
      });
      notify(
        label,
        receiver,
        saved,
        command === 'apply_file_change_set'
          ? (payload.direction as 'undo' | 'redo')
          : command === 'refresh_project_sources'
            ? 'refresh'
            : 'save',
        request.id,
      );
    }
    return result;
  }
  function sampleTarget(kind: T.SpecEditorKind | T.JointEditKind) {
    for (const receiver of projects.slice(1)) {
      if (kind === 'wing') {
        const row = receiver.tables.get('wings')!.rows.find((entry) => isCsvBusinessRow(entry, 'wings'));
        if (row) return { receiver, id: cell(row.data.id), rowKey: row.rowKey };
      } else {
        const entity = [...receiver.entities.values()].find((entry) => entry.kind === kind);
        if (entity) return { receiver, id: entity.id, rowKey: null };
      }
    }
    throw Error('工作区内没有可打开的样本：' + kind);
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
      const { receiver, id, rowKey } =
        kind === 'text-editor'
          ? { receiver: projects[1]!, id: '', rowKey: null }
          : sampleTarget(kind === 'weapon-fire-preview' ? 'weapon' : targetKind);
      const { sessionId, modRoot } = receiver.manifest;
      const identity: T.WindowIdentity =
        kind === 'editor'
          ? { type: 'spec', sessionId, modRoot, kind: targetKind as T.SpecEditorKind, id }
          : kind === 'text-editor'
            ? { type: 'text-editor', sessionId, modRoot, path: modRoot + '/mod_info.json' }
            : kind === 'immersive-editor'
              ? { type: 'immersive', sessionId, modRoot, kind: targetKind as T.JointEditKind, id }
              : { type: 'weapon-fire-preview', sessionId, modRoot, id };
      const input: T.ManagedWindowInput =
        kind === 'editor'
          ? { kind: 'editor', starsectorRoot: gameRoot }
          : kind === 'text-editor'
            ? { kind: 'text-editor', location: { contextLabel: null, contextSeverity: null, message: null, line: null, column: null } }
            : kind === 'immersive-editor'
              ? { kind: 'immersive-editor', rowKey }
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
      for (const label of windows.keys()) releaseWindowRequests(label);
      windows.clear();
      locations.clients.clear();
      channels.clear();
      listeners.clear();
      addWindow('main', null);
    },
    restoreSample() {
      codeLayouts.clear();
      projects = buildProjects();
      references = [];
      referenceSnapshot = { revision: ++revision, sources: references };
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
