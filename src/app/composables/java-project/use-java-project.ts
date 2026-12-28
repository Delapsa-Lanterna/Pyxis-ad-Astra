import { computed, onScopeDispose, ref, watch } from 'vue';
import { useBuildRunner } from './use-build-runner';
import { javaProject, previewJavaDeployment } from '@/services/java-project.service';
import { useAppFeedback } from '@/app/composables/use-app-feedback';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { useSettingsStore } from '@/stores/settings.store';
import { pickFileDialog } from '@/shared/runtime/dialog.runtime';
import { normalizeFsPath, pathBelongsToRoot, relativePathFromRoot } from '@/shared/lib/paths';
import { stableDeepEqual } from '@/shared/lib/stable-compare';
import { cloneQuerySnapshot } from '@/shared/lib/query-snapshot';
import { AppError, formatError } from '@/shared/lib/errors';
import type {
  ChooseOptions,
  JavaProjectAction,
  JavaBuildLocation,
  JavaProjectOperation,
  JavaProjectSettings,
  JavaProjectSnapshot,
  JavaDeploy,
} from '@/shared/types';

export interface JavaProjectHost {
  dirtyPaths?: () => string[];
  changed: () => Promise<void>;
  open: (path: string, line?: number, column?: number) => Promise<unknown>;
  prepare: (operation: Exclude<JavaProjectOperation, { kind: 'detect' }>) => Promise<boolean>;
  deploy: (input: JavaDeploy) => Promise<void>;
}
export function useJavaProject(host: JavaProjectHost) {
  const feedback = useAppFeedback(),
    reads = useQueryReadOwner(),
    snapshot = ref<JavaProjectSnapshot | null>(null),
    busy = ref(false),
    polling = ref(false),
    executing = ref<'build' | 'sync' | null>(null),
    outputShown = ref(false);
  let alive = true,
    cancelled = false,
    reading: Promise<void> | undefined;
  let pending: Promise<void> = Promise.resolve(),
    cancelWaiting = () => {};
  let settingsTail = Promise.resolve(true);
  let runningAction: JavaProjectAction['kind'] | 'deploy' | undefined;
  function save(settings: JavaProjectSettings) {
    settings = cloneQuerySnapshot(settings);
    settingsTail = settingsTail.then(async () => {
      await pending;
      if (stableDeepEqual(snapshot.value?.settings, settings)) return true;
      await run({ kind: 'save', settings });
      return stableDeepEqual(snapshot.value?.settings, settings);
    });
    return settingsTail;
  }
  let interrupted: Promise<null>;
  function accept(value: JavaProjectSnapshot) {
    reads.revoke('consumer', 'snapshot');
    reading = undefined;
    if (alive) snapshot.value = value;
  }
  function read() {
    if (reading) return reading;
    const work = reads
      .consume('snapshot', {}, () => javaProject({ kind: 'read' }), {
        ready(value) {
          if (!snapshot.value || value.revision >= snapshot.value.revision) snapshot.value = value;
        },
      })
      .then(() => {})
      .finally(() => {
        if (reading === work) reading = undefined;
      });
    reading = work;
    return work;
  }
  // A reopened window may discover a running task. It can follow progress, but only the initiating window may cancel it.
  watch(
    () => polling.value || snapshot.value?.active,
    (needed, _, onCleanup) => {
      if (!needed) return;
      const timer = setInterval(() => {
        if (reading) return;
        void read().catch((error) => {
          if (alive) feedback.error(error, '读取工程进度失败');
        });
      }, 250);
      onCleanup(() => clearInterval(timer));
    },
  );
  function choose(options: ChooseOptions) {
    return Promise.race([feedback.choose(options), interrupted]);
  }
  function begin(action: JavaProjectAction['kind'] | 'deploy') {
    runningAction = action;
    busy.value = true;
    cancelled = false;
    interrupted = new Promise((resolve) => {
      cancelWaiting = () => resolve(null);
    });
  }
  function finish() {
    runningAction = undefined;
    executing.value = null;
    polling.value = false;
    busy.value = false;
  }
  function show(value: JavaProjectSnapshot) {
    accept(value);
    if (value.error) {
      outputShown.value = true;
      feedback.error(value.error, 'Java 工程任务失败');
    } else if (value.configurationError) {
      feedback.warning({ userMessage: formatError(value.configurationError), diagnostic: value.configurationError });
    }
  }
  function run(request: Exclude<JavaProjectAction, { kind: 'build' }> | JavaProjectOperation) {
    const action = cloneQuerySnapshot(request);
    if (busy.value) return pending;
    begin(action.kind);
    pending = (async () => {
      try {
        const prepare = action.kind === 'sync' || action.kind === 'build';
        if (prepare && !(await Promise.race([host.prepare(action), interrupted.then(() => false)]))) return;
        if (cancelled) return;
        polling.value = true;
        let prepared = snapshot.value;
        if (prepare) {
          prepared = await javaProject({ kind: 'refresh' });
          if (cancelled) return;
          if (action.kind === 'build' && prepared.stale) {
            executing.value = 'sync';
            prepared = await javaProject({ kind: 'sync', online: action.online });
            if (cancelled) return;
            if (prepared.error) {
              show(prepared);
              return;
            }
          }
          accept(prepared);
        }
        if (action.kind === 'build' && prepared?.mode === 'gradle') {
          const targets = prepared.artifacts.filter((path) =>
            prepared.deployTargets.some((target) => normalizeFsPath(path) === normalizeFsPath(prepared.modRoot + '/' + target)),
          );
          if (
            targets.length &&
            !(await choose({
              title: '构建可能覆盖游戏加载的 JAR',
              content: '以下路径也是构建输出位置。继续构建可能直接覆盖这些文件。\n' + targets.join('\n'),
              choices: [{ label: '继续构建', value: 'build', type: 'primary' }],
              cancelText: '返回',
            }))
          )
            return;
        }
        if (cancelled) return;
        if (prepare) executing.value = action.kind;
        const result = await javaProject(action.kind === 'build' ? { ...action, configuration: prepared!.configuration } : action);
        if (!alive) return;
        if (action.kind === 'build' && result.taskMode === 'gradle' && result.taskId && result.operation?.kind === 'build')
          runner.remember(action);
        if (action.kind === 'save' || action.kind === 'locate') accept(result);
        else show(result);
        if (!result.configurationError && (action.kind === 'save' || (result.phase === 'succeeded' && prepare))) await host.changed();
      } catch (error) {
        if (alive) feedback.error(error, 'Java 工程操作失败');
      } finally {
        finish();
      }
    })();
    return pending;
  }
  const buildWarning = computed(() => {
    const value = snapshot.value;
    if (!value?.build || value.build.mode !== value.mode) return '';
    const pending = host
      .dirtyPaths?.()
      .some(
        (path) =>
          (/\.java$/i.test(path) && value.sources.some((root) => pathBelongsToRoot(path, root))) ||
          value.buildFiles.some((file) => normalizeFsPath(path) === normalizeFsPath(file)),
      );
    return [
      value.build.inputsChanged ? '上次构建使用的文件或设置已变化。' : '',
      pending ? '源码或构建文件还有未保存的修改。' : '',
      pending ? '要使用最新修改，请先保存再重新构建。' : value.build.inputsChanged ? '请重新构建后再部署。' : '',
    ].join('');
  });
  const runner = useBuildRunner(snapshot, busy, run);
  const ready = read().catch((error) => feedback.error(error, '读取 Java 工程失败'));
  watch(
    () => useSettingsStore().javaExecutable,
    () => void read().catch((error) => feedback.error(error, '读取 Java 路径失败')),
  );
  async function cancel() {
    cancelled = true;
    cancelWaiting();
    accept(await javaProject({ kind: 'cancel' }));
  }
  onScopeDispose(() => {
    alive = false;
    reads.revoke();
    if (busy.value) void cancel().catch((error) => feedback.error(error, '停止 Java 工程任务失败'));
  });
  return {
    snapshot,
    busy,
    outputShown,
    executing,
    runner,
    buildWarning,
    ready,
    read,
    run,
    cancel,
    locations: computed(() => {
      const groups = new Map<string, { label: string; entries: JavaBuildLocation[] }>();
      const value = snapshot.value;
      if (!value) return groups;
      const seen = new Set<string>();
      function add(entry: JavaBuildLocation) {
        if (!pathBelongsToRoot(entry.path, value!.modRoot)) return;
        const path = normalizeFsPath(entry.path);
        const key = path + ':' + entry.line + ':' + entry.column;
        if (seen.has(key)) return;
        seen.add(key);
        const group = groups.get(path) ?? { label: relativePathFromRoot(value!.modRoot, entry.path), entries: [] as JavaBuildLocation[] };
        group.entries.push(entry);
        groups.set(path, group);
      }
      for (const entry of value.locations) add(entry);
      const fallback = value.error?.location;
      if (
        fallback?.path &&
        !value.locations.some(
          (other) =>
            normalizeFsPath(other.path) === normalizeFsPath(fallback.path!) &&
            other.line === (fallback.line ?? 1) &&
            (!fallback.column || other.column === fallback.column),
        )
      ) {
        add({ path: fallback.path, line: fallback.line ?? 1, column: fallback.column, message: formatError(value.error!) });
      }
      return groups;
    }),
    toggleOutput: () => {
      outputShown.value = !outputShown.value;
    },
    save,
    sync: (online = false) => run({ kind: 'sync', online }),
    retry: () => {
      const operation = snapshot.value?.operation;
      return operation && operation.kind !== 'detect' ? run({ ...operation, online: true }) : Promise.resolve();
    },
    build: (tasks: string[] = [], args: string[] = []) => run({ kind: 'build', tasks, arguments: args, online: false }),
    locate: (artifact: string) => run({ kind: 'locate', artifact }),
    deploy(artifact: JavaDeploy['artifact'], target: string) {
      if (busy.value) return pending;
      begin('deploy');
      pending = (async () => {
        try {
          const preview = await previewJavaDeployment(artifact, target);
          if (cancelled) return;
          const restoring = typeof artifact !== 'string';
          const file = preview.request.baseVersions[0]!;
          const choice = await choose({
            title: restoring ? '恢复上一版 Java 产物？' : '部署 Java 产物？',
            content: [
              restoring ? '文件历史 #' + artifact.entryId + ' 的替换前内容' : preview.source.path,
              preview.source.bytes + ' 字节 · ' + preview.source.fingerprint,
              (preview.exists ? '当前文件 ' : '新文件 ') + file.path,
              preview.exists ? '覆盖 ' + preview.targetBytes + ' 字节 · ' + file.fingerprint : '新建文件',
              preview.declared
                ? 'mod_info.json 已列出这个 JAR。'
                : '当前主 JAR 未列入 mod_info.json 的 jars 数组。此操作不会改动加载列表。',
              !restoring ? buildWarning.value : '',
              '这次操作会记入文件历史，关闭项目后历史会清空。',
            ]
              .filter(Boolean)
              .join('\n'),
            choices: [{ label: restoring ? '恢复上一版' : '部署', value: 'deploy', type: 'primary' }],
            cancelText: '返回',
          });
          // Deploy through the save queue so the project and its analysis inputs see the same path change.
          if (choice && !cancelled) await host.deploy(preview.request);
        } catch (error) {
          if (alive) feedback.error(error, typeof artifact === 'string' ? '部署 Java 产物失败' : '恢复上一版 Java 产物失败');
        } finally {
          finish();
        }
      })();
      return pending;
    },
    detect: () => run({ kind: 'detect' }),
    async pickGradle() {
      const path = await pickFileDialog({ title: '选择 Gradle 可执行文件' });
      if (path && snapshot.value) {
        if (await save({ ...snapshot.value.settings, gradle: path })) await run({ kind: 'detect' });
      }
    },
    async open(path: string, line?: number, column?: number | null) {
      try {
        await host.open(path, line, column ?? undefined);
      } catch (error) {
        feedback.error(error, '打开工程文件失败');
      }
    },
    async settle() {
      if (busy.value && runningAction !== 'save') await cancel();
      await pending;
      if (!(await settingsTail)) throw new AppError('工程设置尚未保存，请先修正设置', { action: 'java-project-settings' });
    },
  };
}
export type JavaProjectModel = ReturnType<typeof useJavaProject>;
