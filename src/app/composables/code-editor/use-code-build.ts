import { computed, watch, type Ref } from 'vue';
import type { useCodeEditorWindow } from './use-code-editor-window';
import { normalizeFsPath, pathBelongsToRoot } from '@/shared/lib/paths';

export type BuildView = 'output' | 'tasks' | 'deploy' | 'log';
export function useCodeBuild(
  host: ReturnType<typeof useCodeEditorWindow>,
  overview: Readonly<Ref<boolean>>,
  reveal: (view: BuildView) => void,
) {
  const project = host.engineering;
  const enabled = computed(() => !!project?.snapshot.value && project.snapshot.value.mode !== 'core');
  function execute() {
    if (!enabled.value || project.busy.value) return;
    if (project.runner.available.value) void project.runner.execute();
    else reveal('tasks');
  }
  const options = computed(() => {
    if (!enabled.value) return [];
    const items: { name: string; run: () => unknown }[] = [];
    const value = project.snapshot.value!;
    if (project.executing.value) items.push({ name: '取消工程任务', run: project.cancel });
    if (!project.busy.value && value.mode === 'gradle' && value.gradle) items.push({ name: '同步项目配置', run: () => project.sync() });
    if (!overview.value)
      items.push(
        { name: '选择构建任务', run: () => reveal('tasks') },
        { name: '查看构建输出', run: () => reveal('output') },
        { name: '产物与部署', run: () => reveal('deploy') },
        { name: '查看游戏日志', run: () => reveal('log') },
      );
    return items;
  });
  if (project) {
    let unchanged: (() => boolean) | undefined;
    watch(
      project.executing,
      (kind, previous) => {
        if (kind && !previous) {
          const file = host.active.value,
            mode = overview.value;
          const selection = file?.document.state.value.selection,
            content = file?.document.content.value;
          const before = project.snapshot.value?.taskId;
          if (!mode) reveal('output');
          unchanged = () =>
            mode === overview.value &&
            file === host.active.value &&
            before !== project.snapshot.value?.taskId &&
            (!file || (!!selection?.eq(file.document.state.value.selection) && content === file.document.content.value)) &&
            !document.activeElement?.closest('input,textarea,select,[role=dialog]');
          return;
        }
        if (kind || !unchanged) return;
        const current = unchanged;
        unchanged = undefined;
        const result = project.snapshot.value;
        if (result?.phase !== 'failed' || host.isDisposed() || !current()) return;
        const local = result.locations.filter(
          (item) => pathBelongsToRoot(item.path, result.modRoot) && !/^(warning|note|警告|注)[:：]/i.test(item.message),
        );
        const error = local.find((item) => /^(error|错误)[:：]/i.test(item.message)) ?? local[0];
        if (!error || host.documents.some((file) => file.dirty.value && normalizeFsPath(file.path.value) === normalizeFsPath(error.path)))
          return;
        void project.open(error.path, error.line, error.column).then(() => {
          if (!host.isDisposed()) reveal('output');
        });
      },
      { flush: 'sync' },
    );
  }
  return { enabled, execute, options };
}
