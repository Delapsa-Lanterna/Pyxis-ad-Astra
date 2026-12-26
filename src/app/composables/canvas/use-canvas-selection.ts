import type { CanvasRuntime } from './use-canvas-runtime';
import type { CanvasTarget, EditorTarget } from '@/domain/editors/editor-types';

export function useCanvasSelection<T extends CanvasTarget>(
  state: Pick<CanvasRuntime<unknown>, 'select' | 'clear' | 'inspectorLock'>,
  targets: (x: number, y: number) => T[],
  radius: (target: T) => number,
  nearestFallback = true,
) {
  const matches = (target: CanvasTarget | null, identity: EditorTarget | null) =>
    Boolean(target && identity && target.kind === identity.kind && target.i === identity.i && target.port === identity.port);
  function nearest(x: number, y: number) {
    const items = targets(x, y);
    const lock = state.inspectorLock.value;
    let locked: CanvasTarget | null = null,
      nearby: CanvasTarget | null = null,
      nearest: CanvasTarget | null = null;
    // Strict comparison retains the painter's target order for equal distances.
    for (const item of items) {
      if (matches(item, lock)) {
        locked = item;
        continue;
      }
      if (item.distance <= radius(item) && (!nearby || item.distance < nearby.distance)) nearby = item;
      if (nearestFallback && !lock && (!nearest || item.distance < nearest.distance)) nearest = item;
    }
    return nearby ?? locked ?? nearest;
  }
  function select(target: CanvasTarget) {
    state.select({ kind: target.kind, i: target.i, port: target.port });
  }
  function clear() {
    state.clear();
  }
  function byPointer(x: number, y: number) {
    const target = nearest(x, y);
    if (target) select(target);
    else clear();
    return target;
  }
  function byIdentity(identity: EditorTarget | null, x: number, y: number) {
    const target = identity ? (targets(x, y).find((target) => matches(target, identity)) ?? null) : null;
    if (target) select(target);
    return target;
  }
  return { nearest, select, clear, byPointer, byIdentity };
}
