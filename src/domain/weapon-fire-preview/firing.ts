import type { WeaponFirePreviewDefinition } from './preview-definition';

export function createFiringState() {
  return { phase: 'idle', elapsed: 0, excess: 0, remaining: 0, shot: 0, barrel: 0, spread: 0, fired: 0 };
}
export type FiringState = ReturnType<typeof createFiringState>;
export interface ShotEvent {
  time: number;
  barrel: number;
  angle: number;
}

// The game's projectile tracker carries overshoot to the next update. Active and
// cooldown occupy separate updates even when both configured durations are zero.
function advanceTrigger(state: FiringState, p: WeaponFirePreviewDefinition, dt: number, firing: boolean) {
  const amount = Math.fround(Math.fround(dt) + state.excess);
  state.excess = 0;
  if (state.phase === 'active') {
    state.phase = 'cooldown';
    state.elapsed = 0;
  } else if (state.shot && !firing && p.interruptible) {
    state.shot = 0;
  }
  if (state.phase === 'idle') {
    if (!firing && !state.shot) return false;
    state.phase = 'chargeup';
    state.elapsed = 0;
  }
  const charging = state.phase === 'chargeup';
  if (charging && !firing && !p.autoCharge && !state.shot) {
    state.phase = 'idle';
    state.remaining = 0;
    return false;
  }
  const duration = charging ? (state.shot ? 0 : p.chargeup) : state.shot ? p.burstDelay : p.chargedown;
  state.elapsed = Math.fround(state.elapsed + amount);
  const remaining = Math.fround(Math.fround(duration) - state.elapsed);
  state.remaining = Math.max(0, remaining);
  if (remaining > 0) return false;
  state.excess = -remaining;
  state.phase = charging ? 'active' : 'idle';
  return charging;
}

export function scheduleShots(
  state: FiringState,
  definition: WeaponFirePreviewDefinition,
  dt: number,
  firing: boolean,
  random: () => number,
): ShotEvent[] {
  const events: ShotEvent[] = [];
  // Long display frames and fast playback span multiple game updates.
  const ticks = dt > 1 / 30 ? Math.ceil(dt * 60) : 1;
  const step = dt / ticks;
  let elapsed = 0;
  for (let tick = 1; tick <= ticks; tick++) {
    if (!advanceTrigger(state, definition, step, firing)) continue;
    const time = Math.max(elapsed, Math.min(dt, tick * step - state.excess));
    state.spread = Math.max(definition.minSpread, state.spread - (time - elapsed) * definition.spreadDecay);
    elapsed = time;
    const count = definition.barrels.length,
      mode = definition.barrelMode;
    if (definition.resetBarrel && !state.shot && definition.burstSize > 1) state.barrel = 0;
    const barrels =
      mode === 'LINKED'
        ? definition.barrels.map((_, i) => i)
        : mode === 'DUAL'
          ? [state.barrel % count, (state.barrel + 1) % count]
          : [state.barrel % count];
    for (const barrel of barrels) {
      const angle = definition.barrels[barrel]!.angle + (random() - 0.5) * Math.max(definition.minSpread, state.spread);
      events.push({ time, barrel, angle });
      state.spread = Math.min(definition.maxSpread, Math.max(definition.minSpread, state.spread) + definition.spreadPerShot);
    }
    state.fired += barrels.length;
    state.shot++;
    if (mode === 'ALTERNATING' || mode === 'DUAL' || (mode === 'ALTERNATING_BURST' && state.shot === definition.burstSize))
      state.barrel = (state.barrel + barrels.length) % count;
    if (state.shot >= definition.burstSize) state.shot = 0;
  }
  state.spread = Math.max(definition.minSpread, state.spread - (dt - elapsed) * definition.spreadDecay);
  return events;
}
