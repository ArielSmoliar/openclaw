// Process-wide admit-once concurrency cap, independent of command lanes.
//
// Command lanes cannot express a cross-lane global ceiling without
// re-introducing hold-and-wait deadlock: a parent run holds its lane slot while
// a nested/subagent run needs its own slot on another lane. A standalone
// counting semaphore acquired EXACTLY ONCE per top-level foreground turn avoids
// that, because nested/subagent work never acquires it (it already runs on the
// dedicated subagent lane under the parent's admission).
//
// Limit 0 (the default) is a no-op passthrough, so behavior is byte-for-byte
// today's when the feature is off and there is zero overhead on the hot path.
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Idempotent handle returned by {@link acquireGlobalAdmissionSlot}. */
export type GlobalAdmissionRelease = () => void;

export type GlobalAdmissionSnapshot = {
  limit: number;
  active: number;
  waiting: number;
};

type Waiter = {
  resolve: (release: GlobalAdmissionRelease) => void;
};

type GlobalAdmissionState = {
  limit: number;
  active: number;
  waiters: Waiter[];
  // Bumped on a test reset so release handles issued before the reset become
  // no-ops, mirroring command-queue's lane `generation`. Without this a turn
  // that is still unwinding across a reset would decrement `active` out from
  // under the next caller and corrupt the counter.
  generation: number;
};

// Keep admission state on globalThis so every bundled entry/chunk shares the
// same counter, mirroring how command-queue.ts shares its lane state.
const GLOBAL_ADMISSION_STATE_KEY = Symbol.for("openclaw.globalAdmissionState");

function getState(): GlobalAdmissionState {
  return resolveGlobalSingleton(GLOBAL_ADMISSION_STATE_KEY, () => ({
    limit: 0,
    active: 0,
    waiters: [],
    generation: 0,
  }));
}

// Shared passthrough handle. Acquisitions made while the feature is off never
// touch `active`, so their release must be a no-op (never decrement).
const NOOP_RELEASE: GlobalAdmissionRelease = () => {};

function makeRelease(state: GlobalAdmissionState): GlobalAdmissionRelease {
  let released = false;
  const generation = state.generation;
  return () => {
    if (released || generation !== state.generation) {
      // Idempotent (a turn may release on both its success and error paths) and
      // generation-guarded (a handle issued before a reset is a no-op).
      return;
    }
    released = true;
    state.active -= 1;
    pump(state);
  };
}

// Hand parked waiters their slots while capacity is available. FIFO so the
// longest-waiting turn is admitted first.
function pump(state: GlobalAdmissionState): void {
  while (state.limit > 0 && state.active < state.limit && state.waiters.length > 0) {
    const waiter = state.waiters.shift() as Waiter;
    state.active += 1;
    waiter.resolve(makeRelease(state));
  }
}

/**
 * Set the process-wide admission cap. `0` (or any non-positive / non-finite
 * value) disables admission: subsequent acquires are passthrough.
 */
export function setGlobalAdmissionLimit(limit: number): void {
  const state = getState();
  const next = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  state.limit = next;
  if (next === 0) {
    // Disabling while waiters are parked: drain them as passthrough. They never
    // incremented `active`, so handing back a no-op release leaves no phantom
    // slot. (Handing back a real release here would drive `active` negative
    // once the drained work completed -- the bug this branch avoids.)
    const drained = state.waiters.splice(0);
    for (const waiter of drained) {
      waiter.resolve(NOOP_RELEASE);
    }
    return;
  }
  // Raising the cap (or enabling it) may have freed capacity for parked waiters.
  pump(state);
}

/**
 * Acquire one admission slot. Resolves immediately when capacity is available
 * or the feature is off; otherwise parks FIFO until a slot frees. The resolved
 * release handle is idempotent.
 */
export function acquireGlobalAdmissionSlot(): Promise<GlobalAdmissionRelease> {
  const state = getState();
  if (state.limit <= 0) {
    // Feature off: passthrough. Never touches `active`.
    return Promise.resolve(NOOP_RELEASE);
  }
  if (state.active < state.limit) {
    state.active += 1;
    return Promise.resolve(makeRelease(state));
  }
  return new Promise<GlobalAdmissionRelease>((resolve) => {
    state.waiters.push({ resolve });
  });
}

export function getGlobalAdmissionSnapshot(): GlobalAdmissionSnapshot {
  const state = getState();
  return { limit: state.limit, active: state.active, waiting: state.waiters.length };
}

export function resetGlobalAdmissionForTest(): void {
  const state = getState();
  // Invalidate any release handles still held by tasks unwinding from a prior
  // test (e.g. a deadlock scenario) so they cannot corrupt the next test's count.
  state.generation += 1;
  state.limit = 0;
  state.active = 0;
  // Release any stragglers as passthrough so awaiting callers do not hang.
  const drained = state.waiters.splice(0);
  for (const waiter of drained) {
    waiter.resolve(NOOP_RELEASE);
  }
}
