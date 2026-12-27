import type { EditorView } from '@codemirror/view';
import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { onMounted, watch } from 'vue';
import { displayOffset } from '@/shared/runtime/text-content';
import { AppError } from '@/shared/lib/errors';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';
import { useCodeLanguage } from './use-code-language';
import { useCodeReading, type CodeReadingView } from './use-code-reading';
import { useCodeFileRequests } from './use-code-file-requests';
import { useCodeAnalysisSync } from './use-code-analysis-sync';
import { useTextFiles } from '@/app/composables/text-file-editing/use-text-files';
import { useJavaEditor } from '@/app/composables/java-analysis/use-java-editor';
import { useJavaActions } from '@/app/composables/java-analysis/use-java-actions';
import { useCodeSnapshots } from './use-code-snapshots';
import { useCodeFileActions } from './use-code-file-actions';
import { useGameAssistance } from './use-game-assistance';
import { useCodeProject } from './use-code-project';
import { useWindowContext } from '@/windows/window-context.window';
import { useManagedWindowRequests } from '@/app/composables/use-managed-window-requests';
import { useWindowCloseParticipant, useWindowCloseState } from '@/app/composables/use-window-close-state';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useJavaProject } from '@/app/composables/java-project/use-java-project';
import { pendingCodePaths, prepareCodeSave } from './code-save';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import { beginSavedWrite, settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { deployJavaArtifact } from '@/services/java-project.service';

export function useCodeEditorWindow(view: () => EditorView | undefined, layout: CodeReadingView) {
  const context = useWindowContext('code-editor').value;
  const host = useTextFiles(context.identity);
  const project = useCodeProject(async (path, readOnly, temporary) => {
    if (readOnly) return analysis.openSource(path, temporary);
    for (const result of await host.openFiles([{ path }], temporary))
      if (result.diagnostic) feedback.error(result.diagnostic, '打开文件失败');
  });
  const language = useCodeLanguage({ active: host.active, documents: host.documents, project });
  const game = useGameAssistance({ documents: host.documents, project }, (location) => analysis.visit(location));
  const analysis: ReturnType<typeof useJavaEditor> = useJavaEditor(
    host,
    context.identity.modRoot,
    project.analysisRoots,
    view,
    project.catalog.readReference,
    project.catalog.scripts,
  );
  const fileActions = useCodeFileActions(
    host,
    project,
    () => pendingCodePaths(context.identity),
    () => settleSavedContent(context.identity.modRoot),
    analysis,
  );
  useCodeSnapshots(host, project.catalog, { supports: analysis.registered });
  const engineering = useJavaProject({
    dirtyPaths: () => host.documents.filter((file) => file.dirty.value).map((file) => file.path.value),
    changed: async () => {
      await project.refreshSources();
      if (analysis.isStarted()) await analysis.refreshSources([], 'configure');
    },
    open: (file, line, column) => analysis.visit({ file, line, column }),
    prepare: (operation) =>
      prepareCodeSave(context.identity, {
        purpose: operation.kind === 'build' ? 'build' : 'sync',
        paths: operation.kind === 'build' ? null : (engineering.snapshot.value?.buildFiles ?? []),
      }),
    deploy: async (input) =>
      withFileTargets(
        [{ sessionId: context.identity.sessionId, modRoot: context.identity.modRoot, path: input.baseVersions[0]!.path }],
        async () => {
          await beginSavedWrite(
            (request) => deployJavaArtifact(input, request),
            () => [],
          ).result;
          await settleSavedContent(input.modRoot);
        },
      ),
  });
  useCodeAnalysisSync(
    context.identity,
    () => project.analysisRoots.value,
    engineering.read,
    project.refreshSources,
    analysis.refreshSources,
    project.catalog.invalidate,
    (session) => project.catalog.roots.value.some((root) => root.sessionId === session),
  );
  const batch = useTextFileBatch(host, context.identity);
  const actions = useJavaActions(host, analysis, batch.apply);
  const feedback = useAppFeedback();
  const closing = useWindowCloseState();
  const reading = useCodeReading(host, project, layout, (file) => analysis.archives.has(file), view);
  const ready = useCodeFileRequests(
    host,
    reading.ready,
    async (name) => {
      await project.ready;
      await analysis.openType(name);
    },
    async (request) => {
      await project.ready;
      return fileActions.createScript(request);
    },
    async ({ path, field, readOnly }) => {
      await project.ready;
      const local = pathBelongsToRoot(path, context.identity.modRoot);
      if (readOnly ? local || !project.catalog.reference(path) : !local) throw new AppError('配置已不在当前工程的指定来源中，' + path);
      await analysis.visit({ file: path });
      if (!field.length || host.isDisposed()) return;
      const file = host.active.value;
      if (!file || normalizeFsPath(file.path.value) !== normalizeFsPath(path) || file.readOnly !== readOnly) return;
      const content = file.document.content.value;
      const doc = await language.read();
      if (host.isDisposed() || file !== host.active.value || content !== file.document.content.value) return;
      if (host.modified(file) || file.problem.value || file.pendingPath.value || file.session.hasPendingExternalValue.value)
        throw new AppError('请先处理原文的修改或外部变化');
      const fields = doc && language.snapshot.value === doc && doc.content === content ? doc.fields : undefined;
      const range = fields?.kind === 'csv' ? fields.indexCell(field) : fields?.positions.field(field);
      if (!range) throw new AppError('已打开文件，未能在原文中定位字段 ' + field.join('.'));
      const offset = displayOffset(content, range.start),
        line = file.document.state.value.doc.lineAt(offset);
      file.document.locate(line.number, offset - line.from + 1);
    },
  );
  useManagedWindowRequests(() => ready);
  let requested = false;
  watch(
    () => host.documents.some((file) => analysis.supports(file) && (!file.readOnly || analysis.script(file))),
    (needed) => {
      if (needed && !requested) {
        requested = true;
        void analysis.ensureStarted();
      }
    },
    { immediate: true },
  );
  const participant = useWindowCloseParticipant({
    activePath: () => host.active.value?.path.value,
    dirty: host.dirty,
    flush: reading.flush,
    settle: async () => {
      await reading.ready;
      await fileActions.settle();
      await project.settle();
      await engineering.settle();
      await host.settle();
      await analysis.settle();
    },
    title: '关闭代码编辑器？',
    content: '这些文件有未保存修改，关闭后将丢弃修改。',
  });
  onMounted(() => {
    void participant.install().catch((error) => feedback.error(error, '代码编辑器操作失败'));
  });
  return { ...host, ready, language, fileActions, analysis, game, actions, closing, project, engineering, batch };
}
