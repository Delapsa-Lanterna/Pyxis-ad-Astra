import {
  defineAsyncComponent,
  getCurrentInstance,
  inject,
  nextTick,
  onUnmounted,
  onUpdated,
  provide,
  type Component,
  type InjectionKey,
} from 'vue';

const pendingControls: InjectionKey<Set<Promise<void>>> = Symbol('pending-controls');

export function defineAsyncControl(loader: () => Promise<Component>) {
  const waiting = new Set<() => void>();
  const control = defineAsyncComponent({
    loader,
    delay: 0,
    onError(_error, _retry, fail) {
      for (const release of waiting) release();
      fail();
    },
  });

  // Vue forwards template refs to loading components. Keep the ref empty until the actual control mounts.
  return Object.assign(control, {
    mounted() {
      const instance = getCurrentInstance()!;
      if (instance.subTree.component) return;
      const pending = inject(pendingControls, null);
      if (!pending) return;

      let finish!: () => void;
      const ready = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const release = () => {
        if (!waiting.delete(release)) return;
        pending.delete(ready);
        finish();
      };
      waiting.add(release);
      // Props can change during the import. Only an update with a mounted child completes the handoff.
      onUpdated(() => {
        if (instance.subTree.component) release();
      });
      onUnmounted(release);
      pending.add(ready);
    },
  });
}

export function useControlReadiness() {
  const pending = new Set<Promise<void>>();
  provide(pendingControls, pending);
  return async () => {
    await nextTick();
    while (pending.size) await Promise.all(pending);
  };
}
