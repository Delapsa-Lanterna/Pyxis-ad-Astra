import { ref, shallowRef, watch } from 'vue';
import { useQueryReadOwner } from '@/app/composables/use-query-read-owner';
import { inspectJavaDeployment } from '@/services/java-project.service';
import type { JavaDeployState } from '@/shared/types';
import { errorMessageOf } from '@/shared/lib/errors';
import type { JavaProjectModel } from './use-java-project';

export function useDeploymentCheck(project: Pick<JavaProjectModel, 'runner' | 'snapshot' | 'busy'>) {
  const reads = useQueryReadOwner(),
    state = shallowRef<JavaDeployState | null>(null),
    problem = ref(''),
    checking = ref(false);
  const { target } = project.runner;
  function refresh() {
    reads.revoke();
    state.value = null;
    problem.value = '';
    const selected = target.value;
    checking.value = false;
    if (!selected || project.busy.value || project.snapshot.value?.active) return;
    checking.value = true;
    reads.schedule(
      'deployment',
      () =>
        void reads.consume('deployment', { target: selected }, () => inspectJavaDeployment(selected), {
          ready(value) {
            state.value = value;
          },
          error(error) {
            problem.value = errorMessageOf(error);
          },
          settled() {
            checking.value = false;
          },
        }),
    );
  }
  watch([target, project.busy, () => project.snapshot.value?.revision, () => project.snapshot.value?.active], refresh, { immediate: true });
  return { state, problem, checking, refresh };
}
