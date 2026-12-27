import { onScopeDispose, ref, shallowRef, watch } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { inspectJavaDeployment } from '@/services/java-project.service';
import type { JavaDeployState } from '@/shared/types';
import { errorMessageOf } from '@/shared/lib/errors';
import type { JavaProjectModel } from './use-java-project';

export function useDeploymentCheck(project: Pick<JavaProjectModel, 'runner' | 'snapshot' | 'busy'>, visible: () => boolean) {
  const reads = useQueryReadOwner(),
    state = shallowRef<JavaDeployState | null>(null),
    problem = ref(''),
    checking = ref(false);
  const { target } = project.runner;
  let displayed: string | null = null;
  function refresh() {
    reads.revoke();
    const selected = target.value;
    // Keep the row height while rechecking the same target so the browser preserves the scroll position on return.
    if (selected !== displayed) state.value = null;
    displayed = selected;
    problem.value = '';
    checking.value = false;
    if (!visible() || !selected || project.busy.value || project.snapshot.value?.active) return;
    checking.value = true;
    reads.schedule(
      'deployment',
      () =>
        void reads.consume('deployment', { target: selected }, () => inspectJavaDeployment(selected), {
          ready(value) {
            state.value = value;
          },
          error(error) {
            state.value = null;
            problem.value = errorMessageOf(error);
          },
          settled() {
            checking.value = false;
          },
        }),
    );
  }
  onScopeDispose(() => {
    state.value = null;
  });
  watch([visible, target, project.busy, () => project.snapshot.value?.revision, () => project.snapshot.value?.active], refresh, {
    immediate: true,
  });
  return { state, problem, checking, refresh };
}
