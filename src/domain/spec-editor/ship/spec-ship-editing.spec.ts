import { describe, it, expect } from 'vitest';
import {
  normalizeShipSpec,
  projectShipGeometry,
  shipOperationKind,
  previewShipOperation,
  beginShipOperation,
  updateShipOperation,
  shipTargetMove,
  moveShipCenter,
  deleteShipElement,
  addShipElement,
  removeShipPort,
  shipTargets,
} from '@/domain/spec-editor/ship/spec-ship-editing';

import { shipRelativeToAbsolute } from '@/domain/editors/lib/geometry';

import type { RowData } from '@/shared/types';
import type { CanvasInput } from '@/domain/editors/editor-types';

function ship() {
  return normalizeShipSpec({
    hullId: 'ship',
    center: [10, 20],
    shieldCenter: [5, 10],
    collisionRadius: 40,
    shieldRadius: 30,
    bounds: [0, 20, 10, 20, 10, -20],
    custom: { keep: true },
    weaponSlots: [
      {
        id: 'WS0001',
        type: 'BALLISTIC',
        size: 'MEDIUM',
        mount: 'TURRET',
        angle: 30,
        arc: 120,
        locations: [30, 40],
        custom: { name: 'source' },
      },
      { id: 'WS0002', type: 'BALLISTIC', size: 'MEDIUM', mount: 'TURRET', angle: 330, arc: 120, locations: [30, -40] },
      { id: 'LB 1', type: 'LAUNCH_BAY', size: 'LARGE', locations: [0, 0, 2, 3] },
    ],
    engineSlots: [
      { angle: 180, length: 30, width: 10, location: [7, 8] },
      { angle: 180, length: 30, width: 10, location: [7, -8] },
    ],
  });
}
const input = (patch: Partial<CanvasInput> = {}): CanvasInput => ({
  point: { x: 0, y: 0 },
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  ...patch,
});

describe('ship edit operations', () => {
  it('preserves other locations and unpaired values on a slot move and a center move', () => {
    const source = ship();
    const slots = source.weaponSlots as RowData[];
    slots[0]!.locations = [30, 40, 12, 14, 51];
    slots[1]!.locations = [30, -40, 12, -14, 52];
    slots[2]!.locations = [7, 8, 53];
    shipTargetMove(source, { kind: 'weapon', i: 0 }, true)!(2, 3);
    expect((slots[0]!.locations as number[]).slice(2)).toEqual([12, 14, 51]);
    expect((slots[1]!.locations as number[]).slice(2)).toEqual([12, -14, 52]);
    moveShipCenter(source, [11, 22]);
    expect((slots[0]!.locations as number[]).slice(2)).toEqual([10, 15, 51]);
    expect((slots[1]!.locations as number[]).slice(2)).toEqual([10, -13, 52]);
    expect(slots[2]!.locations).toEqual([5, 9, 53]);
    removeShipPort(source, 2, 0);
    expect(slots[2]!.locations).toEqual([53]);
  });
  it('draws and inserts only whole outline points without swallowing a damaged tail', () => {
    const source = ship();
    source.bounds = [1, 2, 3, 4, 5, 6, 77];
    const geometry = projectShipGeometry(source);
    const targets = shipTargets(geometry, 'bounds', ([x, y]) => ({ x: x!, y: y! }));
    expect(targets.map((t) => t.point)).toEqual([
      { x: 1, y: 2 },
      { x: 3, y: 4 },
      { x: 5, y: 6 },
    ]);
    const { target } = addShipElement(source, 'bound', [7, 8], false);
    expect(target.i).toBe(3);
    expect(source.bounds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 77]);
    moveShipCenter(source, [12, 22]);
    expect(source.bounds).toEqual([-1, 4, 1, 6, 3, 8, 5, 10, 77]);
  });
  it('avoids adopting unassigned builtins or colliding with a regular slot when choosing automatic IDs', () => {
    const source = ship();
    (source.weaponSlots as RowData[])[0]!.id = 'LB 2';
    source.builtInWeapons = { 'LB 3': 'keep', WS0001: 'previous', WS0000: 'old', 'LB 0': 'other' };
    addShipElement(source, 'launchBay', [0, 0], false);
    addShipElement(source, 'weapon', [0, 0], false);
    expect((source.weaponSlots as RowData[]).slice(-2).map((slot) => slot.id)).toEqual(['LB 4', 'WS0003']);
    expect(source.builtInWeapons).toEqual({ 'LB 3': 'keep', WS0001: 'previous', WS0000: 'old', 'LB 0': 'other' });
  });
  it('removes only weapons owned by deleted slots and preserves every other record', () => {
    const source = ship();
    source.builtInWeapons = { WS0001: 'left', WS0002: 'right', old: 'keep', 'LB 1': 'bay' };
    deleteShipElement(source, { kind: 'weapon', i: 0 }, true);
    expect(source.builtInWeapons).toEqual({ old: 'keep', 'LB 1': 'bay' });
    removeShipPort(source, 0, 1);
    expect(source.builtInWeapons).toEqual({ old: 'keep', 'LB 1': 'bay' });
    removeShipPort(source, 0, 0);
    expect(source.builtInWeapons).toEqual({ old: 'keep' });
    expect(source.weaponSlots).toEqual([]);
    const duplicate = ship();
    (duplicate.weaponSlots as RowData[])[1]!.id = 'WS0001';
    duplicate.builtInWeapons = { WS0001: 'shared' };
    deleteShipElement(duplicate, { kind: 'weapon', i: 0 }, false);
    expect(duplicate.builtInWeapons).toEqual({ WS0001: 'shared' });
  });
  it('translates a selected target and its geometric pair from a stable origin', () => {
    const source = ship();
    const move = shipTargetMove(source, { kind: 'engine', i: 0 }, true)!;
    move(0, -8);
    move(0, -8.5);
    expect((source.engineSlots as RowData[]).map((slot) => slot.location)).toEqual([
      [7, -0.5],
      [7, 0.5],
    ]);
    shipTargetMove(source, { kind: 'weapon', i: 1 }, true)!(0.5, 5);
    expect((source.weaponSlots as RowData[]).slice(0, 2).map((slot) => slot.locations)).toEqual([
      [30.5, 35],
      [30.5, -35],
    ]);
    expect((source.weaponSlots as RowData[])[0]!.custom).toEqual({ name: 'source' });
    shipTargetMove(source, { kind: 'bound', i: 1 }, true)!(-0.5, 0);
    expect(source.bounds).toEqual([0, 20, 9.5, 20, 9.5, -20]);
    shipTargetMove(source, { kind: 'launchBayPort', i: 2, port: 1 }, false)!(0, 0.5);
    expect((source.weaponSlots as RowData[])[2]!.locations).toEqual([0, 0, 2, 3.5]);
    expect(shipTargetMove(source, { kind: 'weapon', i: 2 }, false)).toBeNull();
  });
  it('moves shield and center along screen axes with the same relative compensation as dragging', () => {
    const source = ship();
    shipTargetMove(source, { kind: 'shield', i: 0 }, false)!(1, 2);
    expect(source.shieldCenter).toEqual([6, 12]);
    const move = shipTargetMove(source, { kind: 'center', i: 0 }, false)!;
    move(1, 2);
    move(2, 4);
    expect(source.center).toEqual([6, 22]);
    expect(source.shieldCenter).toEqual([4, 8]);
    expect((source.weaponSlots as RowData[])[2]!.locations).toEqual([-2, -4, 0, -1]);
  });
  it.each(['collisionRadius', 'shieldRadius'] as const)('previews and edits %s before a pointer target has been selected', (kind) => {
    const source = ship(),
      absolute = [20, 30],
      keys = input(kind === 'collisionRadius' ? { shiftKey: true } : { ctrlKey: true });
    const preview = previewShipOperation(source, 'ranges', null, keys, absolute, false);
    expect(preview?.kind).toBe(kind);
    const gesture = beginShipOperation(source, kind, null, absolute, false)!;
    updateShipOperation(source, gesture, absolute);
    if (preview?.kind === 'collisionRadius' || preview?.kind === 'shieldRadius') expect(source[kind]).toBe(preview.radius);
  });

  it.each([
    ['overview', null],
    ['ranges', 'center'],
    ['bounds', 'bound'],
    ['weapon', 'weaponAngle'],
    ['launchBay', 'launchBayPort'],
    ['engine', 'engineAngle'],
  ] as const)('resolves the ordinary %s operation', (mode, expected) => {
    const kind =
      mode === 'engine'
        ? 'engine'
        : mode === 'bounds'
          ? 'bound'
          : mode === 'launchBay'
            ? 'launchBayPort'
            : mode === 'weapon'
              ? 'weapon'
              : 'center';
    expect(shipOperationKind(mode, input(), { kind, i: 0, port: 0 })).toBe(expected);
  });
  it.each(['weapon', 'engine'] as const)('uses the same copy operation for a combined-key %s preview and gesture', (mode) => {
    const source = ship(),
      target = { kind: mode, i: 0 },
      keys = input({ shiftKey: true, ctrlKey: true, altKey: true });
    const absolute = shipRelativeToAbsolute([12, 18], [10, 20]),
      before = JSON.stringify(source);
    const preview = previewShipOperation(source, mode, target, keys, absolute, true)!;
    expect(preview.kind).toBe(mode === 'weapon' ? 'weaponCopy' : 'engineCopy');
    expect(JSON.stringify(source)).toBe(before);
    const operation = beginShipOperation(source, shipOperationKind(mode, keys, target)!, target, absolute, true)!;
    updateShipOperation(source, operation, absolute);
    const g = projectShipGeometry(source);
    expect(mode === 'weapon' ? g.slots[operation.target.i]!.locations : g.engines[operation.target.i]!.location).toEqual([12, 18]);
    if (mode === 'weapon') expect((source.weaponSlots as RowData[])[operation.target.i]!.custom).toEqual({ name: 'source' });
    if (preview.kind === 'weaponCopy') expect(projectShipGeometry(source).slots[operation.target.i]).toEqual(preview.slot);
    if (preview.kind === 'engineCopy') expect(projectShipGeometry(source).engines[operation.target.i]).toEqual(preview.engine);
    expect(mode === 'weapon' ? g.slots[operation.pair!.i]!.locations : g.engines[operation.pair!.i]!.location).toEqual([12, -18]);
  });
  it('preserves absolute geometry while moving the center and preserves relative geometry when setting its field', () => {
    const source = ship(),
      g = projectShipGeometry(source);
    const position = shipRelativeToAbsolute(g.slots[0]!.locations as number[], g.center);
    moveShipCenter(source, [15, 25]);
    const moved = projectShipGeometry(source);
    expect(shipRelativeToAbsolute(moved.slots[0]!.locations as number[], moved.center)).toEqual(position);
    expect(source.shieldCenter).toEqual([0, 15]);
    expect(source.custom).toEqual({ keep: true });
    const values = ship(),
      relative = (values.weaponSlots as RowData[])[0]!.locations;
    values.center = [15, 25];
    expect((values.weaponSlots as RowData[])[0]!.locations).toEqual(relative);
  });
  it('updates paired weapon position, angle and arc then deletes the current pair', () => {
    const source = ship(),
      target = { kind: 'weapon', i: 0 },
      absolute = shipRelativeToAbsolute([12, 18], [10, 20]);
    const move = beginShipOperation(source, 'weapon', target, absolute, true)!;
    updateShipOperation(source, move, absolute);
    expect((source.weaponSlots as RowData[]).slice(0, 2).map((x) => x.locations)).toEqual([
      [12, 18],
      [12, -18],
    ]);
    const rotate = beginShipOperation(source, 'weaponAngle', target, absolute, true)!;
    updateShipOperation(source, rotate, [-9, 32]);
    expect((source.weaponSlots as RowData[]).slice(0, 2).map((x) => x.angle)).toEqual([90, 270]);
    const arc = beginShipOperation(source, 'weaponArc', target, absolute, true)!;
    updateShipOperation(source, arc, [-8, 33]);
    const slots = source.weaponSlots as RowData[];
    expect(slots[1]!.arc).toBe(slots[0]!.arc);
    deleteShipElement(source, target, true);
    expect((source.weaponSlots as RowData[]).map((x) => x.id)).toEqual(['LB 1']);
  });
  const outline = [0, 10, 20, 10, 20, -10, 0, -10];
  it.each([
    ['boundAppend', [], [5, 2], true, [5, -2, 5, 2]],
    ['boundAppend', outline, [5, 12], true, [5, -12, ...outline, 5, 12]],
    ['boundAppend', outline, [5, 0], true, [...outline, 5, 0]],
    ['boundAppend', outline, [5, 12], false, [...outline, 5, 12]],
    ['boundInsert', [], [5, 2], false, [5, 2]],
    ['boundInsert', [], [5, 2], true, [5, -2, 5, 2]],
    ['boundInsert', [0, 10], [5, 2], false, [0, 10, 5, 2]],
    ['boundInsert', [0, 10], [5, 2], true, [5, -2, 0, 10, 5, 2]],
    ['boundInsert', [0, 10, 20, 10], [5, 2], false, [0, 10, 20, 10, 5, 2]],
    ['boundInsert', [0, 10, 20, 10], [5, 2], true, [5, -2, 0, 10, 20, 10, 5, 2]],
    ['boundInsert', [0, 10, 20, 10, 20, -10], [5, 12], false, [0, 10, 5, 12, 20, 10, 20, -10]],
    ['boundInsert', outline, [5, 12], false, [0, 10, 5, 12, 20, 10, 20, -10, 0, -10]],
    ['boundInsert', outline, [5, 12], true, [0, 10, 5, 12, 20, 10, 20, -10, 5, -12, 0, -10]],
    ['boundInsert', outline, [5, -12], true, [0, 10, 5, 12, 20, 10, 20, -10, 5, -12, 0, -10]],
    ['boundInsert', outline, [22, 2], true, [0, 10, 20, 10, 22, 2, 22, -2, 20, -10, 0, -10]],
    ['boundInsert', outline, [-2, 2], true, [...outline, -2, 2, -2, -2]],
    ['boundInsert', outline, [22, 0], true, [0, 10, 20, 10, 22, 0, 20, -10, 0, -10]],
    ['boundInsert', [0, 10, 20, 10, 20, 0, 0, 0], [5, 11], true, [0, 10, 5, 11, 20, 10, 20, 0, 5, -11, 0, 0]],
  ] as const)('applies %s to %j at %j with mirror %s', (kind, bounds, coord, mirror, expected) => {
    const source = { ...ship(), bounds: [...bounds] },
      keys = input(kind === 'boundAppend' ? { shiftKey: true } : { ctrlKey: true }),
      absolute = shipRelativeToAbsolute([...coord], [10, 20]);
    expect(shipOperationKind('bounds', keys, null)).toBe(kind);
    const preview = previewShipOperation(source, 'bounds', null, keys, absolute, mirror)!;
    expect(preview).toMatchObject({ kind, coord });
    expect(source.bounds).toEqual(bounds);
    const gesture = beginShipOperation(source, kind, null, absolute, mirror)!;
    updateShipOperation(source, gesture, absolute);
    expect(source.bounds).toEqual(expected);
    expect(source.bounds.slice(gesture.target.i * 2, gesture.target.i * 2 + 2)).toEqual(coord);
    if (preview.kind === 'boundInsert')
      expect(source.bounds.slice((preview.insertAfter + 1) * 2, (preview.insertAfter + 2) * 2)).toEqual(preview.coord);
    if (mirror && coord[1] !== 0) expect(source.bounds.slice(gesture.pair!.i * 2, gesture.pair!.i * 2 + 2)).toEqual([coord[0], -coord[1]]);
    else expect(gesture.pair).toBeNull();
  });
  it.each([false, true].flatMap((reverse) => [0, 1, 2, 3].flatMap((start) => [-1, 1].map((side) => ({ reverse, start, side })))))(
    'keeps mirrored corner insertion symmetric with reverse=$reverse start=$start side=$side',
    ({ reverse, start, side }) => {
      const points = [
          [0, 18],
          [32, 18],
          [32, -18],
          [0, -18],
        ],
        ordered = reverse ? points.reverse() : points,
        initial = [...ordered.slice(start), ...ordered.slice(0, start)].flat(),
        source = { ...ship(), bounds: [...initial] },
        coord = [35, side * 21],
        absolute = shipRelativeToAbsolute(coord, [10, 20]),
        preview = previewShipOperation(source, 'bounds', null, input({ ctrlKey: true }), absolute, true)!;
      expect(source.bounds).toEqual(initial);
      expect(preview).toMatchObject({ kind: 'boundInsert', coord });
      const gesture = beginShipOperation(source, 'boundInsert', null, absolute, true)!;
      updateShipOperation(source, gesture, absolute);
      expect(source.bounds).toHaveLength(12);
      expect(source.bounds.slice(gesture.target.i * 2, gesture.target.i * 2 + 2)).toEqual(coord);
      expect(source.bounds.slice(gesture.pair!.i * 2, gesture.pair!.i * 2 + 2)).toEqual([coord[0], -coord[1]!]);
      if (preview.kind === 'boundInsert') expect(preview.insertAfter + 1).toBe(gesture.target.i);
      const result = Array.from({ length: 6 }, (_, i) => source.bounds.slice(i * 2, i * 2 + 2)),
        edges = result.map((point, i) => [point, result[(i + 1) % result.length]!]);
      for (const [a, b] of edges)
        expect(edges).toContainEqual([
          [b![0], -b![1]!],
          [a![0], -a![1]!],
        ]);
    },
  );
  it.each([false, true].flatMap((reverse) => [0, 1, 2, 3, 4, 5].flatMap((start) => [-1, 1].map((side) => ({ reverse, start, side })))))(
    'inserts next to the closer opposite endpoint with reverse=$reverse start=$start side=$side',
    ({ reverse, start, side }) => {
      const points = [
          [54, 12],
          [30, 50],
          [22, 25],
          [22, -25],
          [30, -50],
          [54, -12],
        ],
        ordered = reverse ? points.reverse() : points,
        bounds = [...ordered.slice(start), ...ordered.slice(0, start)].flat(),
        source = { ...ship(), bounds },
        coord = [7, side * 64],
        absolute = shipRelativeToAbsolute(coord, [10, 20]),
        preview = previewShipOperation(source, 'bounds', null, input({ ctrlKey: true }), absolute, true)!,
        gesture = beginShipOperation(source, 'boundInsert', null, absolute, true)!;
      updateShipOperation(source, gesture, absolute);
      expect(preview).toMatchObject({ kind: 'boundInsert', coord, insertAfter: gesture.target.i - 1 });
      for (const target of [gesture.target, gesture.pair!]) {
        const i = target.i,
          side = source.bounds[i * 2 + 1]! > 0 ? 1 : -1,
          neighbors = [(i + 7) % 8, (i + 1) % 8].map((index) => source.bounds.slice(index * 2, index * 2 + 2));
        expect(neighbors).toContainEqual([30, side * 50]);
        expect(neighbors).toContainEqual([22, side * 25]);
      }
    },
  );
  it('adds paired ports inside one bay, addresses the exact port and removes the final bay', () => {
    const source = ship(),
      target = { kind: 'launchBayPort', i: 2, port: 1 },
      absolute = shipRelativeToAbsolute([8, 9], [10, 20]);
    const gesture = beginShipOperation(source, 'launchBayPortAdd', target, absolute, true)!;
    updateShipOperation(source, gesture, absolute);
    expect((source.weaponSlots as RowData[])[2]!.locations).toEqual([0, 0, 2, 3, 8, 9, 8, -9]);
    removeShipPort(source, 2, 3);
    removeShipPort(source, 2, 2);
    removeShipPort(source, 2, 1);
    expect(removeShipPort(source, 2, 0)).toBeNull();
    expect((source.weaponSlots as RowData[]).map((x) => x.id)).toEqual(['WS0001', 'WS0002']);
  });
  it('moves mirrored ports together across decks and inside a single deck', () => {
    const source = ship(),
      at = (point: number[]) => shipRelativeToAbsolute(point, [10, 20]);
    const created = beginShipOperation(source, 'launchBayAdd', null, at([8, 9]), true)!;
    updateShipOperation(source, created, at([12, 15]));
    const slots = source.weaponSlots as RowData[];
    expect(slots.slice(-2).map((slot) => slot.locations)).toEqual([
      [12, 15],
      [12, -15],
    ]);
    const moved = beginShipOperation(source, 'launchBayPort', created.target, at([12, 15]), true)!;
    updateShipOperation(source, moved, at([6, 2]));
    expect(slots.slice(-2).map((slot) => slot.locations)).toEqual([
      [6, 2],
      [6, -2],
    ]);
    const added = beginShipOperation(source, 'launchBayPortAdd', { kind: 'launchBayPort', i: 2, port: 0 }, at([8, 9]), true)!;
    updateShipOperation(source, added, at([12, 15]));
    expect(slots[2]!.locations).toEqual([0, 0, 2, 3, 12, 15, 12, -15]);
  });
  it('captures paired engines for size changes and keeps centerline additions single', () => {
    const source = ship(),
      target = { kind: 'engine', i: 0 },
      absolute = shipRelativeToAbsolute([-33, 14], [10, 20]);
    const gesture = beginShipOperation(source, 'engineSize', target, absolute, true)!;
    updateShipOperation(source, gesture, absolute);
    expect((source.engineSlots as RowData[]).map((x) => [x.length, x.width])).toEqual([
      [40, 12],
      [40, 12],
    ]);
    const added = addShipElement(source, 'weapon', [12, 0], true);
    expect(added.pair).toBeNull();
    expect((source.weaponSlots as RowData[]).length).toBe(4);
  });
  it('provides the existing target order for overlapping ports', () => {
    const g = projectShipGeometry(ship()),
      targets = shipTargets(g, 'launchBay', (p) => ({ x: p[0]!, y: p[1]! }));
    expect(targets.map((x) => x.port)).toEqual([1, 0]);
  });
});
