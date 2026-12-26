import type { EditorView } from '@codemirror/view';
import { useTextFileBatch } from '@/app/composables/text-file-editing/use-text-file-batch';
import { onMounted, watch } from 'vue';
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
import { requestWindowSave } from '@/services/window.service';
import { withFileTargets } from '@/orchestrators/window-identity.orchestrator';
import { beginSavedWrite, settleSavedContent } from '@/orchestrators/project-sync.orchestrator';
import { deployJavaArtifact } from '@/services/java-project.service';
import { AppError } from '@/shared/lib/errors';

export function useCodeEditorWindow(view?: () => EditorView | undefined) {
  const context = useWindowContext('code-editor').value;
  const host = useTextFiles(context.identity);
  const project = useCodeProject(async (path, readOnly, temporary) => {
    if (readOnly) return analysis.openSource(path, temporary);
    for (const result of await host.openFiles([{ path }], temporary))
      if (result.diagnostic) feedback.error(result.diagnostic, '打开文件失败');
  });
  const game = useGameAssistance({ documents: host.documents, project }, (location) => analysis.visit(location));
  const analysis: ReturnType<typeof useJavaEditor> = useJavaEditor(
    host,
    context.identity.modRoot,
    project.analysisRoots,
    view,
    project.catalog.readReference,
    project.catalog.scripts,
    game,
  );
  const fileActions = useCodeFileActions(
    host,
    project,
    async () => {
      const reply = await requestWindowSave('main', { target: context.identity, action: { kind: 'list' } });
      if (reply.kind !== 'participants') throw new AppError('文件操作收到无效的文档清单');
      return reply.participants.flatMap((item) => item.paths);
    },
    () => settleSavedContent(context.identity.modRoot),
    analysis.browse,
  );
  useCodeSnapshots(host, project.catalog, { supports: analysis.registered });
  const engineering = useJavaProject({
    changed: async () => {
      await project.refreshSources();
      if (analysis.isStarted()) await analysis.refreshSources([], 'configure');
    },
    open: async (path, line) => host.openFiles([{ path, line }]),
    prepare: async (operation) => {
      const reply = await requestWindowSave('main', {
        target: context.identity,
        action: {
          kind: 'prepare',
          preparation: {
            purpose: operation.kind === 'build' ? 'build' : 'sync',
            paths: operation.kind === 'build' ? null : (engineering.snapshot.value?.buildFiles ?? []),
          },
        },
      });
      if (reply.kind !== 'results') throw new AppError('保存回执类型错误', { action: 'java-build' });
      const failed = reply.items.find((item) => item.status === 'failed');
      if (failed) throw new AppError(failed.diagnostic?.message ?? '构建前保存失败', { cause: failed.diagnostic });
      if (!reply.items.every((item) => item.status === 'saved' || item.status === 'noop')) return false;
      await settleSavedContent(context.identity.modRoot);
      return true;
    },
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
  const ready = useCodeFileRequests(
    host,
    host.ready,
    async (name) => {
      await project.ready;
      await analysis.openType(name);
    },
    async (request) => {
      await project.ready;
      return fileActions.createScript(request);
    },
  );
  useManagedWindowRequests(() => ready);
  let requested = false;
  watch(
    () => host.documents.some((file) => analysis.supports(file) && (!file.readOnly || analysis.script(file))),
    (needed) => {
      if (needed && !requested) {
        requested = true;
        if (!analysis.isStarted()) void analysis.start();
      }
    },
    { immediate: true },
  );
  const participant = useWindowCloseParticipant({
    dirty: host.dirty,
    settle: async () => {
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
  return { ...host, ready, fileActions, analysis, game, actions, closing, project, engineering, batch };
}
