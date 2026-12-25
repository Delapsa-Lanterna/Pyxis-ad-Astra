import { defineAsyncComponent, inject, nextTick, onUnmounted, provide, type Component, type InjectionKey } from 'vue';

const pendingControls: InjectionKey<Set<Promise<void>>> = Symbol('pending-controls');

// The loading component leaves in the same render that mounts the actual control.
const loadingComponent = {
  setup() {
    const pending = inject(pendingControls, null);
    if (pending) {
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => {
        finish = resolve;
      });
      pending.add(ready);
      onUnmounted(() => {
        pending.delete(ready);
        finish();
      });
    }
    return () => null;
  },
};

export function defineAsyncControl(loader: () => Promise<Component>) {
  return defineAsyncComponent({ loader, delay: 0, loadingComponent });
}

export function useControlReadiness() {
  const pending = new Set<Promise<void>>();
  provide(pendingControls, pending);
  return async () => {
    await nextTick();
    while (pending.size) await Promise.all(pending);
  };
}
