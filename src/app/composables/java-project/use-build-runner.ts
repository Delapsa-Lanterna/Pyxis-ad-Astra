import { computed, ref, shallowRef, watch, type Ref } from 'vue';
import type { JavaProjectSnapshot, JavaProjectOperation } from '@/shared/types';
import { stableDeepEqual } from '@/shared/lib/stable-compare';

type BuildAction = Extract<JavaProjectOperation, { kind: 'build' }>;
type Selection = Pick<BuildAction, 'tasks' | 'arguments'>;
export function useBuildRunner(
  snapshot: Readonly<Ref<JavaProjectSnapshot | null>>,
  busy: Readonly<Ref<boolean>>,
  run: (action: BuildAction) => Promise<void>,
) {
  const tasks = ref<string[]>([]),
    argumentsText = ref(''),
    target = ref<string | null>(null);
  const targets = computed(() => snapshot.value?.deployTargets ?? []);
  watch(
    targets,
    (values) => {
      if (!target.value || !values.includes(target.value)) target.value = values.length === 1 ? values[0]! : null;
    },
    { immediate: true },
  );
  const available = computed(() => {
    const project = snapshot.value;
    return (
      !busy.value &&
      !project?.active &&
      (project?.mode === 'manual' ||
        (project?.mode === 'gradle' && !!project.gradle && !!(tasks.value.length || argumentsText.value.trim())))
    );
  });
  function execute() {
    if (!available.value) return Promise.resolve();
    const gradle = snapshot.value!.mode === 'gradle';
    return run({
      kind: 'build',
      tasks: gradle ? tasks.value : [],
      arguments: gradle ? argumentsText.value.split(/\r?\n/).filter((value) => value.trim()) : [],
      online: false,
    });
  }
  // Build history is local to this window. Recalling tasks and arguments must never grant permission to download.
  const recent = shallowRef<Selection[]>([]);
  function remember(action: BuildAction) {
    const selection = { tasks: action.tasks, arguments: action.arguments };
    recent.value = [selection, ...recent.value.filter((item) => !stableDeepEqual(item, selection)).slice(0, 7)];
  }
  function recall(entry: Selection) {
    tasks.value = [...entry.tasks];
    argumentsText.value = entry.arguments.join('\n');
  }
  return { tasks, argumentsText, target, targets, available, execute, recent, remember, recall };
}
