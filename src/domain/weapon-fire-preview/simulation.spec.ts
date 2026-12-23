import { describe, expect, it } from 'vitest';
import { createWeaponFirePreviewDefinition } from './preview-definition';
import {
  createWeaponFirePreviewState,
  cloneWeaponFirePreviewState,
  startWeaponFirePreview,
  startWeaponFireTrial,
  trialRandom,
  stopWeaponFirePreview,
  advanceWeaponFirePreview,
  weaponGlowLevel,
} from './simulation';
import { createFiringState, scheduleShots } from './firing';
const random = () => 0.5;
const definition = () =>
  createWeaponFirePreviewDefinition(
    { range: 1000, 'proj speed': 20, chargeup: 0.5, chargedown: 1, 'burst size': 2, 'burst delay': 0.25 },
    { specClass: 'projectile', turretOffsets: [0, 10, 0, -10] },
    { fadeTime: 0.5 },
    'turret',
  );

describe('preview definition and simulation', () => {
  it('preserves the Java double sequence across independent trial frames', () => {
    const state = startWeaponFireTrial('hardpoint', 2);
    expect(trialRandom(state.trial!)).toBe(0.730967787376657);
    const copy = cloneWeaponFirePreviewState(state);
    for (const record of [copy, state]) {
      expect(trialRandom(record.trial!)).toBe(0.24053641567148587);
      expect(trialRandom(record.trial!)).toBe(0.6374174253501083);
      expect(trialRandom(record.trial!)).toBe(0.5504370051176339);
    }
    stopWeaponFirePreview(state);
    expect(state.trial).toBeNull();
    expect(copy.trial).not.toBeNull();
  });
  it.each(['projectile', 'beam'])('loops %s body frames while firing and finishes its turn after release', (specClass) => {
    const p = createWeaponFirePreviewDefinition({ range: 1000, chargeup: 1 }, { specClass, numFrames: 4, frameRate: 20 }, {}, 'turret'),
      state = createWeaponFirePreviewState();
    advanceWeaponFirePreview(state, p, 0.05, random);
    expect(state.weaponFrame).toBe(0);
    startWeaponFirePreview(state);
    for (const frame of [1, 2, 3, 0, 1]) {
      advanceWeaponFirePreview(state, p, 0.05, random);
      expect(state.weaponFrame).toBe(frame);
    }
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.15, random);
    expect(state.weaponFrame).toBe(0);
    advanceWeaponFirePreview(state, p, 0.1, random);
    expect(state.weaponFrame).toBe(0);
  });
  it.each(['projectile', 'beam'])('supports %s continuous, slowed firing, paused and zero-rate animation', (specClass) => {
    const weapon = { specClass, numFrames: '4', frameRate: 20, alwaysAnimate: 'true', animateWhileFiring: false },
      p = createWeaponFirePreviewDefinition({ chargeup: 1 }, weapon, {}, 'turret'),
      state = createWeaponFirePreviewState();
    advanceWeaponFirePreview(state, p, 0.05, random);
    expect(state.weaponFrame).toBe(1);
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.05, random);
    expect(state.weaponFrame).toBeCloseTo(1.001);
    state.running = false;
    advanceWeaponFirePreview(state, p, 0.05, random);
    expect(state.weaponFrame).toBeCloseTo(1.001);
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, createWeaponFirePreviewDefinition({}, { ...weapon, frameRate: 0 }, {}, 'turret'), 0.01, random);
    expect(state.weaponFrame).toBe(0);
  });
  it.each(['projectile', 'missile', 'beam'])('clones %s state independently while sharing born definitions and styles', (kind) => {
    const p = createWeaponFirePreviewDefinition(
        { range: 2, 'proj speed': 10, 'launch speed': 10, 'flight time': 0.2, 'beam speed': 100, chargedown: 10 },
        { specClass: kind === 'beam' ? 'beam' : 'projectile' },
        {
          specClass: kind,
          fadeTime: 0.1,
          flameoutTime: 0,
          engineSlots: [{ loc: [0, 0], width: 2, styleSpec: { contrailDuration: 1, mode: 'QUAD_STRIP' } }],
          behaviorSpec: {
            behavior: 'PROXIMITY_FUSE',
            explosionSpec: { duration: 0.5, radius: 20, particleCount: 2, particleDuration: 0.5 },
          },
        },
        'turret',
      ),
      state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.1, random);
    const snapshot = cloneWeaponFirePreviewState(state),
      serialized = JSON.stringify(snapshot);
    expect(snapshot).toEqual(state);
    expect(snapshot.firingState).not.toBe(state.firingState);
    expect(snapshot.beam).not.toBe(state.beam);
    if (kind !== 'beam') expect(snapshot.projectiles[0]!.definition).toBe(p);
    if (kind === 'missile') {
      expect(snapshot.projectiles[0]!.trails[0]!.style).toBe(state.projectiles[0]!.trails[0]!.style);
      expect(snapshot.projectiles[0]!.trails[0]!.points).not.toBe(state.projectiles[0]!.trails[0]!.points);
      expect(snapshot.projectiles[0]!.trails[0]!.points.length).toBeGreaterThan(0);
    }
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.15, random);
    expect(JSON.stringify(snapshot)).toBe(serialized);
    if (kind !== 'beam') {
      expect(state.projectiles).toHaveLength(0);
      expect(state.effects).toHaveLength(1);
      const effect = cloneWeaponFirePreviewState(state);
      expect(effect.effects[0]!.definition).toBe(p);
      effect.effects[0]!.particles[0]!.x++;
      expect(effect.effects[0]!.particles).not.toEqual(state.effects[0]!.particles);
    }
    const restored = cloneWeaponFirePreviewState(snapshot);
    advanceWeaponFirePreview(restored, p, 0.4, random);
    expect(JSON.stringify(snapshot)).toBe(serialized);
  });
  it('uses game numeric literals for CSV flight and firing parameters', () => {
    const preview = createWeaponFirePreviewDefinition(
      { 'proj speed': '0x1p8', range: '0x1p9', chargeup: '0x1p-1', 'burst size': '0x1p1' },
      { specClass: 'projectile' },
      {},
      'turret',
    );
    expect([preview.speed, preview.flightTime, preview.chargeup, preview.burstSize]).toEqual([256, 2, 0.5, 2]);
  });
  it('releases stationary ballistic shots after their fade time', () => {
    const preview = createWeaponFirePreviewDefinition(
      { 'proj speed': '0', chargedown: '0.25' },
      { specClass: 'projectile' },
      { fadeTime: 0.5 },
      'turret',
    );
    const state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    for (let frame = 0; frame < 3600; frame++) advanceWeaponFirePreview(state, preview, 1 / 60, random);
    expect(state.projectiles.length).toBeGreaterThan(0);
    expect(state.projectiles.length).toBeLessThanOrEqual(3);
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, preview, 1, random);
    expect(state.projectiles).toHaveLength(0);
  });
  it('uses CSV missile launch speed, maximum speed and flight time', () => {
    const p = createWeaponFirePreviewDefinition(
      { 'launch speed': 10, 'proj speed': 100, 'flight time': 2 },
      {},
      { specClass: 'missile', engineSpec: { acc: 10, maxSpeed: 999 }, maxFlightTime: 99 },
      'turret',
    );
    expect([p.launchSpeed, p.speed, p.flightTime]).toEqual([10, 100, 2]);
    expect(createWeaponFirePreviewDefinition({ 'burst size': 0.3 }, { specClass: 'beam' }, {}, 'turret').burstSize).toBe(0.3);
    expect(createWeaponFirePreviewDefinition({}, {}, {}, 'hardpoint').appearance.fringe).toEqual([255, 255, 255, 255]);
  });
  it.each([
    [30, 0, 1, 0, 75, 148],
    [60, 0, 1, 0, 150, 298],
    [144, 0, 1, 0, 360, 718],
    [144, 0.1, 1, 0, 50, 706],
    [30, 0.4, 5, 0.01, 57, 148],
    [60, 0.4, 5, 0.1, 32, 294],
    [144, 0.4, 5, 0.1, 32, 706],
  ])('matches the game tracker at %i Hz with refire %f and burst %i spaced by %f', (hz, chargedown, burstSize, burstDelay, shots, last) => {
    const p = { ...definition(), chargeup: 0, chargedown, burstSize, burstDelay };
    const state = createFiringState();
    const fired = [];
    for (let tick = 0; tick < hz * 5; tick++)
      for (const event of scheduleShots(state, p, 1 / hz, true, random)) fired.push({ tick, event });
    expect(fired).toHaveLength(shots);
    expect(fired.at(-1)?.tick).toBe(last);
    expect(state.fired).toBe(shots);
  });
  it('restarts the barrel sequence at the first shot of every hinted burst', () => {
    const p = createWeaponFirePreviewDefinition(
      { chargedown: 0.2, 'burst size': 3, 'burst delay': 0.1, hints: 'PD, RESET_BARREL_INDEX_ON_BURST' },
      { specClass: 'projectile', turretOffsets: [2, 0, 4, 1] },
      {},
      'turret',
    );
    expect(scheduleShots(createFiringState(), p, 0.75, true, random).map((event) => event.barrel)).toEqual([0, 1, 0, 0, 1, 0]);
  });
  it('charges the first shot and accounts for multiple events within one frame', () => {
    const p = definition(),
      state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.49, random);
    expect(state.projectiles).toHaveLength(0);
    advanceWeaponFirePreview(state, p, 0.51, random);
    expect(state.projectiles.map((o) => [o.y, o.age])).toEqual([
      [10, expect.closeTo(0.5, 6)],
      [-10, expect.closeTo(0.25, 6)],
    ]);
    expect(state.projectiles[0]!.x).toBeCloseTo(10, 5);
    expect(state.projectiles[1]!.x).toBeCloseTo(5, 5);
  });
  it.each(['LINKED', 'DUAL', 'ALTERNATING', 'ALTERNATING_BURST'])('schedules %s barrels in order', (mode) => {
    const p = definition();
    p.barrelMode = mode;
    p.chargeup = 0;
    const state = createFiringState(),
      events = scheduleShots(state, p, 0.3, true, random);
    expect(events.map((e) => e.barrel)).toEqual(
      mode === 'LINKED' || mode === 'DUAL' ? [0, 1, 0, 1] : mode === 'ALTERNATING_BURST' ? [0, 0] : [0, 1],
    );
  });
  it('keeps born definitions while new shots consume changed parameters', () => {
    const p = definition();
    p.chargeup = 0;
    const state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.1, random);
    const next = { ...p, speed: 100 };
    advanceWeaponFirePreview(state, next, 0.2, random);
    expect(state.projectiles.map((o) => o.definition.speed)).toEqual([20, 100]);
    expect(state.projectiles[0]!.x).toBeCloseTo(6);
  });
  it('retains a noninterruptible burst after ceasefire and cancels an interruptible burst', () => {
    for (const interruptible of [false, true]) {
      const p = definition();
      p.chargeup = 0;
      p.interruptible = interruptible;
      const state = createWeaponFirePreviewState();
      startWeaponFirePreview(state);
      advanceWeaponFirePreview(state, p, 0.1, random);
      stopWeaponFirePreview(state);
      advanceWeaponFirePreview(state, p, 0.3, random);
      expect(state.projectiles).toHaveLength(interruptible ? 1 : 2);
    }
  });
  it('integrates missile acceleration and lifetime independently of frame rate', () => {
    const p = createWeaponFirePreviewDefinition(
      { 'launch speed': 10, 'proj speed': 20, 'flight time': 1, chargedown: 10 },
      {},
      { specClass: 'missile', missileType: 'ROCKET', engineSpec: { acc: 20 }, flameoutTime: 0.5, fadeTime: 0.2 },
      'turret',
    );
    const simulate = (step: number) => {
      const state = createWeaponFirePreviewState();
      startWeaponFirePreview(state);
      for (let i = 0; i < 1 / step; i++) advanceWeaponFirePreview(state, p, step, random);
      return state;
    };
    const coarse = simulate(0.25),
      fine = simulate(0.05);
    expect(coarse.projectiles[0]!.x).toBeCloseTo(fine.projectiles[0]!.x);
    expect(coarse.projectiles[0]!.x).toBeCloseTo(27.5);
    stopWeaponFirePreview(coarse);
    advanceWeaponFirePreview(coarse, p, 0.6, random);
    expect(coarse.projectiles).toHaveLength(0);
  });
  it('fades a projectile after range and freezes the complete paused state', () => {
    const p = definition();
    p.range = 2;
    p.flightTime = 0.1;
    p.chargeup = 0;
    p.burstSize = 1;
    const state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.35, random);
    expect(state.projectiles[0]!.alpha).toBeCloseTo(0.5);
    state.running = false;
    const before = JSON.stringify(state);
    advanceWeaponFirePreview(state, p, 1, random);
    expect(JSON.stringify(state)).toBe(before);
    state.running = true;
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.3, random);
    expect(state.projectiles).toHaveLength(0);
  });
  it('charges, extends, discharges and restarts continuous beams', () => {
    const p = createWeaponFirePreviewDefinition(
        { chargeup: 1, chargedown: 0.5, 'beam speed': 100, range: 1000 },
        { specClass: 'beam' },
        {},
        'turret',
      ),
      state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.5, random);
    expect(state.beam.alpha).toBe(0.5);
    expect(state.beam.length).toBe(50);
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.125, random);
    expect(state.beam.alpha).toBe(0.25);
    advanceWeaponFirePreview(state, p, 0.125, random);
    expect(state.beam.alpha).toBe(0);
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 1, random);
    expect(state.beam.alpha).toBe(1);
  });
  it('keeps fractional pulse durations and zero-delay cycles finite', () => {
    const p = createWeaponFirePreviewDefinition(
        { 'burst size': 0.2, 'burst delay': 0, chargeup: 0, chargedown: 0 },
        { specClass: 'beam', skipIdleFrameIfZeroBurstDelay: true },
        {},
        'turret',
      ),
      state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.55, random);
    expect(state.beam.phase).toBe('burst');
    expect(state.beam.timer).toBeCloseTo(0.05);
    p.skipIdle = false;
    advanceWeaponFirePreview(state, p, 0.1, random);
    expect(state.beam.phase).toBe('cooldown');
    expect(state.beam.alpha).toBe(0);
  });
  it('captures an automatic explosion at the expiration position', () => {
    const p = createWeaponFirePreviewDefinition(
        { range: 2, 'proj speed': 10, chargedown: 10 },
        {},
        {
          fadeTime: 0.1,
          behaviorSpec: {
            behavior: 'PROXIMITY_FUSE',
            explosionSpec: { duration: 0.5, radius: 20, particleCount: 2, particleDuration: 0.5 },
          },
        },
        'turret',
      ),
      state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.1, random);
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.15, random);
    expect(state.projectiles).toHaveLength(0);
    expect(state.effects).toHaveLength(1);
    const x = state.effects[0]!.x;
    expect(x).toBeCloseTo(p.barrels[0]!.x + 2);
    expect(state.effects[0]!.age).toBeCloseTo(0.05);
    advanceWeaponFirePreview(state, p, 0.2, random);
    expect(state.effects[0]!.x).toBe(x);
  });
  it.each([
    { release: 0.0625, autocharge: true, interruptibleBurst: false, after: [0.0625, 0.3125, 0.5625] },
    { release: 0.0625, autocharge: false, interruptibleBurst: false, after: [] },
    { release: 0.0625, autocharge: true, interruptibleBurst: true, after: [0.0625] },
    { release: 0.1875, autocharge: true, interruptibleBurst: false, after: [0.1875, 0.4375] },
    { release: 0.1875, autocharge: true, interruptibleBurst: true, after: [] },
    { release: 0.8125, autocharge: true, interruptibleBurst: false, after: [] },
    { release: 0.9375, autocharge: true, interruptibleBurst: false, after: [0.0625, 0.3125, 0.5625] },
  ])('finishes only a committed burst when released at $release ($autocharge, $interruptibleBurst)', (test) => {
    const p = createWeaponFirePreviewDefinition(
        { chargeup: 0.125, chargedown: 0.25, 'burst delay': 0.25, 'burst size': 3 },
        { specClass: 'projectile', autocharge: test.autocharge, interruptibleBurst: test.interruptibleBurst },
        {},
        'turret',
      ),
      state = createFiringState();
    scheduleShots(state, p, test.release, true, random);
    expect(scheduleShots(state, p, 2, false, random).map((event) => event.time)).toEqual(test.after.map((time) => expect.closeTo(time, 6)));
    expect(state).toMatchObject({ phase: 'idle', remaining: 0, shot: 0 });
    expect(scheduleShots(state, p, 1, false, random)).toEqual([]);
    expect(scheduleShots(state, p, 0.125, true, random).map((event) => event.time)).toEqual([expect.closeTo(0.125, 6)]);
  });
  it('decays spread on the original idle updates within a burst and after ceasefire', () => {
    const p = definition();
    Object.assign(p, { chargeup: 0, minSpread: 0, maxSpread: 10, spreadPerShot: 4, spreadDecay: 2 });
    const state = createFiringState();
    scheduleShots(state, p, 0.3, true, random);
    expect(state.spread).toBe(Math.fround(7.9666667));
    scheduleShots(state, p, 1, false, random);
    expect(state.spread).toBe(Math.fround(7.866667));
  });
  it.each([
    ['turret', [0.5, 1, 4.75, 8.916667, 10, 10, 9.916667]],
    ['hardpoint', [0.25, 0.5, 1.9999996, 3.666667, 5, 5, 4.9166665]],
  ] as const)('matches the original spread tracker for a 30-shot burst in %s mode', (mode, expected) => {
    const p = createWeaponFirePreviewDefinition(
      {
        chargedown: 4.55,
        'burst size': 30,
        'burst delay': 0.05,
        'min spread': 1,
        'max spread': 10,
        'spread/shot': 0.5,
        'spread decay/sec': 5,
      },
      { specClass: 'projectile' },
      {},
      mode,
    );
    const state = createFiringState(),
      values: number[] = [];
    for (let tick = 1; tick <= 360; tick++) {
      scheduleShots(state, p, 1 / 60, true, random);
      if ([1, 3, 30, 60, 90, 300, 360].includes(tick)) values.push(state.spread);
    }
    expect(values).toEqual(expected.map(Math.fround));
    expect(state.fired).toBe(30);
  });
  it.each([
    ['LINKED', false, [4, -4, 1, -7]],
    ['LINKED', true, [4, -2.5, 1, 0]],
    ['DUAL', false, [4, -2.5, 1, 0]],
    ['ALTERNATING', false, [4, -2.5]],
  ] as const)('uses pre-shot deviation for %s and separate recoil=%s', (barrelMode, separate, expected) => {
    const p = createWeaponFirePreviewDefinition(
      { 'min spread': 2, 'max spread': 8, 'spread/shot': 3, 'spread decay/sec': 0 },
      {
        specClass: 'projectile',
        turretOffsets: [1, 0, 2, 0],
        turretAngleOffsets: [4, -4],
        barrelMode,
        separateRecoilForLinkedBarrels: separate,
      },
      {},
      'turret',
    );
    const state = createFiringState();
    let rolls = 0;
    const events = scheduleShots(state, p, 3 / 60, true, () => (rolls++ % 2 ? 0 : 1));
    expect(events.map((event) => event.angle)).toEqual(expected);
    expect(rolls).toBe(events.length);
    expect(state.deviation).toBe(-state.spread / 2);
  });
  it('clamps a stored offset before firing after a long idle period', () => {
    const p = { ...definition(), chargeup: 0, chargedown: 0, burstSize: 1, minSpread: 2, maxSpread: 10, spreadPerShot: 8, spreadDecay: 10 };
    const state = createFiringState();
    expect(scheduleShots(state, p, 1 / 60, true, () => 0)[0]!.angle).toBe(0);
    expect(state.deviation).toBe(-4);
    scheduleShots(state, p, 1, false, random);
    expect(state.deviation).toBe(-1);
    expect(scheduleShots(state, p, 1 / 60, true, random)[0]!.angle).toBe(-1);
  });
  it('preserves the beam phase fraction when accepting changed timing', () => {
    const p = createWeaponFirePreviewDefinition({ chargeup: 1, range: 1000, 'beam speed': 100 }, { specClass: 'beam' }, {}, 'turret');
    const state = createWeaponFirePreviewState();
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.5, random);
    const next = { ...p, chargeup: 2 };
    advanceWeaponFirePreview(state, next, 0, random);
    expect(state.beam.alpha).toBe(0.5);
    expect(state.beam.timer).toBe(1);
    expect(state.beam.length).toBe(50);
    advanceWeaponFirePreview(state, next, 0.5, random);
    expect(state.beam.alpha).toBe(0.75);
  });
  it('drives weapon glow through idle, charging, burst and cooldown', () => {
    const p = definition(),
      state = createWeaponFirePreviewState();
    expect(weaponGlowLevel(state, p)).toBe(0);
    startWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.25, random);
    expect(weaponGlowLevel(state, p)).toBe(0.5);
    advanceWeaponFirePreview(state, p, 0.25, random);
    expect(weaponGlowLevel(state, p)).toBe(1);
    advanceWeaponFirePreview(state, p, 0.75, random);
    expect(weaponGlowLevel(state, p)).toBeCloseTo(0.5, 6);
    stopWeaponFirePreview(state);
    advanceWeaponFirePreview(state, p, 0.5, random);
    expect(weaponGlowLevel(state, p)).toBeCloseTo(0, 6);
    advanceWeaponFirePreview(state, p, 1 / 60, random);
    expect(weaponGlowLevel(state, p)).toBe(0);
    p.beam = true;
    state.beam.alpha = 0.3;
    expect(weaponGlowLevel(state, p)).toBe(0.3);
  });
});
