import { describe, it, expect } from 'vitest';
import { createCanvasRuntime } from './use-canvas-runtime';
import { useCanvasSelection } from './use-canvas-selection';

describe('canvas hit order', () => {
  it('resolves distance ties by drawing order and falls back to the exact locked port', () => {
    const state = createCanvasRuntime<null>();
    const port = (index: number, distance: number) => ({ kind: 'launchBayPort', i: 1, port: index, distance });
    const targets = [port(2, 8), port(0, 4), port(1, 4)];
    let radius = 4;
    const selection = useCanvasSelection(
      state,
      () => targets,
      () => radius,
    );
    expect(selection.nearest(0, 0)?.port).toBe(0);
    state.lock(targets[1]!);
    expect(selection.nearest(0, 0)?.port).toBe(1);
    radius = 2;
    expect(selection.nearest(0, 0)?.port).toBe(0);
    state.lock(port(3, 0));
    expect(selection.nearest(0, 0)).toBeNull();
    state.lock(null);
    expect(selection.byPointer(0, 0)?.port).toBe(0);
    expect(state.selectedPort.value).toBe(0);
    expect(targets.map((target) => target.port)).toEqual([2, 0, 1]);
  });
  it('keeps strict radius selection separate from nearest fallback', () => {
    const state = createCanvasRuntime<null>();
    const target = { kind: 'weapon', i: 3, distance: 11 };
    const selection = useCanvasSelection(
      state,
      () => [target],
      () => 10,
      false,
    );
    expect(selection.nearest(0, 0)).toBeNull();
    expect(selection.byIdentity(target, 0, 0)).toBe(target);
    state.lock(target);
    expect(selection.nearest(0, 0)).toBe(target);
  });
});
