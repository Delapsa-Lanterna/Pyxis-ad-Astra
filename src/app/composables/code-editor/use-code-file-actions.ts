import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue';
import type { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import type { useCodeProject } from './use-code-project';
import type { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import type { CodeFileOperation, CodeFilePreview, CodeEditorSource, CodeEditorResult, CodeScriptRequest } from '@/shared/types';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { beginSavedWrite } from '@/orchestrators/project-sync.orchestrator';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import { previewCodeFiles, changeCodeFiles, revealCodePath, queryCodeDocuments } from '@/services/code-editor.service';
import { writeClipboardText } from '@/shared/runtime/clipboard.runtime';
import {
  closestRootForPath,
  joinRootRelativePath,
  normalizeFsPath,
  normalizeRelPath,
  pathBelongsToRoot,
  relativePathFromRoot,
} from '@/shared/lib/paths';
import { AppError, formatError } from '@/shared/lib/errors';
import { javaQualifiedName, javaTemplate, javaTarget, type GameTemplate, type JavaTemplate } from './java-templates';

const labels = {
  createFile: '新建文件',
  createDirectory: '新建目录',
  java: '新建 Java 类型',
  move: '移动或重命名',
  copy: '复制到',
  delete: '删除',
};
type Action = keyof typeof labels;
type ScriptPlan = { kind: 'script'; template: GameTemplate; target: string; name: string };
type Host = ReturnType<typeof useTextFiles>;
type Project = ReturnType<typeof useCodeProject>;
export const codeFileParent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export function codeFileIssue(file: Host['documents'][number], modified = false) {
  const path = file.path.value;
  if (file.problem.value) return (file.problem.value.code === 'text.missing' ? '找不到文件：' : '文件读取失败：') + path;
  if (file.session.hasPendingExternalValue.value) return '文件已在外部修改，请先核对内容：' + path;
  if (file.pendingPath.value) return '新路径尚未保存，请先保存或撤销：' + path;
  return modified ? '有未保存的修改，请先保存或撤销：' + path : '';
}
export function useCodeFileActions(
  host: Host,
  project: Project,
  mainPendingPaths: () => Promise<string[]>,
  settle: () => Promise<void>,
  analysis: Pick<ReturnType<typeof useJavaEditor>, 'browse' | 'problem' | 'isStarting'>,
) {
  const editing = shallowRef<{ kind: Action; source: string; title: string } | null>(null);
  const link = shallowRef<CodeScriptRequest>();
  let reply: ((results: CodeEditorResult[]) => void) | undefined;
  const input = ref(''),
    template = ref<JavaTemplate>('class'),
    message = ref(''),
    reading = ref(false),
    applying = ref(false);
  const preview = shallowRef<CodeFilePreview>();
  const feedback = useAppFeedback(),
    reads = useQueryReadOwner();
  const absolute = (path: string) => normalizeRelPath(joinRootRelativePath(host.root, path));
  const owner = computed(() => project.branches.find((entry) => !entry.source.readOnly)?.source);
  const roots = computed(() => project.analysisRoots.value.filter((root) => pathBelongsToRoot(root, host.root)));
  const retry = ref(0);
  function begin(kind: Action, path = '', directory = false, proposal?: string) {
    if (!owner.value || applying.value || link.value) return;
    let parent = directory ? path : codeFileParent(path);
    if (kind === 'java' && !closestRootForPath(roots.value, absolute(parent)) && roots.value.length) {
      parent = relativePathFromRoot(host.root, roots.value[0]!);
    }
    const prefix = parent ? parent + '/' : '';
    template.value = 'class';
    input.value = proposal ?? (kind === 'move' || kind === 'copy' ? path : prefix);
    editing.value = { kind, source: path, title: labels[kind] };
  }
  function createScript(request: CodeScriptRequest) {
    if (editing.value || applying.value) throw new AppError('请先完成代码窗口中正在进行的文件操作');
    if (host.isDisposed() || !owner.value) throw new AppError('当前项目不可编辑');
    if (!roots.value.length) throw new AppError('请先在代码总览的工程配置中设置 Java 源码目录');
    begin('java');
    template.value = request.template;
    link.value = request;
    return new Promise<CodeEditorResult[]>((resolve) => {
      reply = resolve;
    });
  }
  function complete(results: CodeEditorResult[]) {
    link.value = undefined;
    reply?.(results);
    reply = undefined;
  }
  onScopeDispose(() => complete([]));
  function dismiss() {
    if (applying.value) return;
    editing.value = null;
    complete([]);
  }
  function scriptPlan(target: string, template: GameTemplate): ScriptPlan {
    return { kind: 'script', target, template, name: javaTarget(absolute(target), roots.value).qualified };
  }
  function operation(): CodeFileOperation | ScriptPlan | undefined {
    if (!editing.value) return;
    const { kind, source } = editing.value;
    if (kind === 'delete') return { kind, source };
    let target = normalizeRelPath(input.value);
    if (!target || target.endsWith('/') || ((kind === 'move' || kind === 'copy') && target === source)) return;
    if (kind === 'java') {
      if (!target.endsWith('.java')) target += '.java';
      const type = template.value;
      if (type === 'class' || type === 'interface' || type === 'enum')
        return { kind: 'createFile', target, text: javaTemplate(absolute(target), roots.value, type) };
      return scriptPlan(target, type);
    }
    if (kind === 'createDirectory') return { kind, target };
    if (kind === 'createFile') return { kind, target, text: '' };
    return { kind, source, target };
  }
  async function generate(plan: ScriptPlan, current: () => boolean, restart = false) {
    const result = await analysis.browse({ purpose: 'template', name: plan.template, query: plan.name }, current, restart);
    const entry = result?.entries[0];
    if (!result) throw new AppError('Java 工程已变化，请重新预览');
    if (!result.template || !entry) throw new AppError('此工程无法生成该脚本，请检查 Java 分析组件和游戏 API 依赖');
    return { ...plan, origin: entry.origin, base: entry.typeName, text: result.template };
  }
  const generated = shallowRef<Awaited<ReturnType<typeof generate>>>();
  async function readPreview(plan: CodeFileOperation | ScriptPlan, signal: AbortSignal, restart: boolean) {
    if (plan.kind !== 'script') return { preview: await previewCodeFiles(plan) };
    const script = await generate(plan, () => !signal.aborted, restart);
    signal.throwIfAborted();
    return { preview: await previewCodeFiles({ kind: 'createFile', target: script.target, text: script.text }), script };
  }
  watch(
    [editing, input, template, retry, roots],
    (values, previous, cleanup) => {
      const restart = values[3] !== previous[3];
      preview.value = undefined;
      generated.value = undefined;
      reading.value = false;
      reads.revoke();
      let operationInput;
      try {
        operationInput = operation();
      } catch (error) {
        message.value = formatError(error);
        return;
      }
      // A failed launch belongs to the analysis session. Editing a valid name
      // cannot fix it. Keep the alert and retry control mounted while the user types.
      message.value = operationInput?.kind === 'script' ? analysis.problem.value : '';
      if (!operationInput || (message.value && !restart && !analysis.isStarting())) return;
      const captured = operationInput;
      reading.value = true;
      const timer = setTimeout(
        () =>
          reads.schedule(
            'preview',
            () =>
              void reads.consume('preview', captured, (signal) => readPreview(captured, signal, restart), {
                ready(value) {
                  message.value = '';
                  preview.value = value.preview;
                  generated.value = value.script;
                },
                error(error) {
                  message.value = formatError(error);
                },
                settled() {
                  reading.value = false;
                },
              }),
          ),
        captured.kind === 'delete' || (restart && captured.kind === 'script') ? 0 : 160,
      );
      cleanup(() => clearTimeout(timer));
    },
    { flush: 'sync' },
  );

  function conflicts(item: CodeFilePreview) {
    const { operation } = item.request;
    const paths = new Set<string>();
    if ('source' in operation) paths.add(absolute(operation.source));
    if ('target' in operation) paths.add(absolute(operation.target));
    return [...paths];
  }
  const overlaps = (paths: string[], file: string) => paths.some((path) => pathBelongsToRoot(file, path) || pathBelongsToRoot(path, file));
  function affected(paths: string[]) {
    return host.documents.filter(
      (file) => !file.readOnly && (overlaps(paths, file.path.value) || overlaps(paths, file.session.currentTarget.value!.path)),
    );
  }
  function localIssue(item: CodeFilePreview) {
    const { operation } = item.request;
    for (const file of affected(conflicts(item))) {
      if (file.session.savingStatus.value) return '正在保存，请稍候：' + file.path.value;
      const problem = codeFileIssue(file, host.modified(file));
      if (problem) return problem;
      if (
        'target' in operation &&
        pathBelongsToRoot(file.path.value, absolute(operation.target)) &&
        !(operation.kind === 'move' && pathBelongsToRoot(file.path.value, absolute(operation.source)))
      )
        return '请先关闭已打开的目标文件：' + file.path.value;
    }
    return '';
  }
  const issue = computed(() => (preview.value ? localIssue(preview.value) : ''));
  const confirm = computed(() => !!preview.value && !applying.value && !issue.value);
  let saving: Promise<void> | undefined;
  async function submit(item: CodeFilePreview) {
    const { operation, sessionId, modRoot } = item.request;
    const paths = conflicts(item);
    const reservations = new Set(paths);
    if (operation.kind === 'move' || operation.kind === 'copy') {
      for (const source of item.files) {
        reservations.add(absolute(source));
        reservations.add(absolute(operation.target + source.slice(operation.source.length)));
      }
    } else for (const path of item.files) reservations.add(absolute(path));
    const script = generated.value;
    const done =
      operation.kind === 'move'
        ? codeFileParent(normalizeRelPath(operation.source)) === codeFileParent(normalizeRelPath(operation.target))
          ? '已重命名'
          : '已移动'
        : operation.kind === 'copy'
          ? '已复制'
          : '已' + labels[operation.kind];
    let committed = false;
    try {
      if (script) {
        const actual = await generate(scriptPlan(script.target, script.template), () => !host.isDisposed() && preview.value === item);
        if (actual.text !== script.text || actual.name !== script.name || actual.origin !== script.origin || actual.base !== script.base)
          throw new AppError('游戏 API 或脚本已变化，请重新预览');
      }
      await withFileTargets(
        [...reservations].map((path) => ({ sessionId, modRoot, path })),
        async () => {
          const pending = (await mainPendingPaths()).find((path) => overlaps(paths, path));
          if (pending) throw new AppError('主窗口中有未保存的修改，请先保存或撤销：' + pending);
          const problem = localIssue(item);
          if (problem || host.isDisposed() || preview.value !== item) throw new AppError(problem || '文件操作已失效，请重新预览');
          await beginSavedWrite(
            (request) => changeCodeFiles(item.request, request),
            () => [],
          ).result;
          committed = true;
          editing.value = null;
          await settle();
        },
      );
      if (host.isDisposed()) return;
      if (operation.kind === 'delete') {
        const deleted = affected([absolute(operation.source)]).filter((file) => !host.modified(file));
        if (deleted.length) await host.closeFiles(deleted, false);
      } else if (operation.kind === 'createFile') {
        const [opened] = await host.openFiles([{ path: absolute(operation.target) }]);
        if (opened?.diagnostic) feedback.error(opened.diagnostic, '已新建文件，打开失败');
        if (script && link.value) complete([{ path: absolute(script.target), javaType: script.name, diagnostic: null }]);
      } else await project.reveal(absolute(operation.target), true);
      feedback.success(done + '，可在文件历史中撤销');
    } catch (error) {
      if (committed) {
        if (script && link.value) complete([]);
        feedback.error(error, done + '，窗口刷新失败 · ' + (operation.kind === 'delete' ? operation.source : operation.target));
      } else {
        message.value = formatError(error);
        preview.value = undefined;
      }
    }
  }
  function apply() {
    if (!confirm.value) return;
    applying.value = true;
    saving = submit(preview.value!).finally(() => {
      applying.value = false;
      saving = undefined;
    });
    return saving;
  }
  async function copyName(source: CodeEditorSource, relative: string) {
    const path = joinRootRelativePath(source.modRoot, relative);
    const open = host.documents.find((file) => normalizeFsPath(file.path.value) === normalizeFsPath(path));
    if (open) return writeClipboardText(javaQualifiedName(path, open.document.state.value.doc.toString()));
    const [document] = await queryCodeDocuments(source.sessionId, [relative]);
    if (document?.kind === 'problem') throw new AppError(document.diagnostic.message, { cause: document.diagnostic });
    if (document?.kind !== 'text') throw new AppError('请先打开可读取的 Java 文件');
    await writeClipboardText(javaQualifiedName(path, document.text));
  }
  function menu(source: CodeEditorSource, path: string, directory: boolean) {
    const actions: { label: string; run: () => unknown }[] = [];
    function action(kind: Action) {
      actions.push({ label: labels[kind], run: () => begin(kind, path, directory) });
    }
    if (!source.readOnly) {
      if (directory) {
        action('createFile');
        action('createDirectory');
        action('java');
      }
      if (path) {
        action('move');
        action('copy');
      }
    }
    actions.push({ label: '在文件管理器中显示', run: () => revealCodePath(source.sessionId, path || null) });
    actions.push({ label: '复制路径', run: () => writeClipboardText(path ? joinRootRelativePath(source.modRoot, path) : source.modRoot) });
    if (path) actions.push({ label: '复制相对路径', run: () => writeClipboardText(path) });
    if (!directory && /\.java$/i.test(path)) actions.push({ label: '复制完整类名', run: () => copyName(source, path) });
    if (path && !source.readOnly) action('delete');
    return actions;
  }
  return {
    editing,
    link,
    createScript,
    input,
    template,
    generated,
    message,
    issue,
    preview,
    reading,
    applying,
    confirm,
    begin,
    apply,
    dismiss,
    menu,
    owner,
    refresh: () => retry.value++,
    settle: () => saving,
  };
}
