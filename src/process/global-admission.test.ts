// Unit tests for the process-wide admit-once concurrency semaphore.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireGlobalAdmissionSlot,
  getGlobalAdmissionSnapshot,
  resetGlobalAdmissionForTest,
  setGlobalAdmissionLimit,
} from "./global-admission.js";

// Resolve on the next macrotask so a parked acquire has a chance to settle.
const tick = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe("global admission semaphore", () => {
  beforeEach(() => {
    resetGlobalAdmissionForTest();
  });
  afterEach(() => {
    resetGlobalAdmissionForTest();
  });

  it("is a no-op passthrough when disabled (limit 0)", async () => {
    // Default limit is 0. Acquiring never touches `active` and never parks.
    const r1 = await acquireGlobalAdmissionSlot();
    const r2 = await acquireGlobalAdmissionSlot();
    expect(getGlobalAdmissionSnapshot()).toEqual({ limit: 0, active: 0, waiting: 0 });
    r1();
    r2();
    expect(getGlobalAdmissionSnapshot().active).toBe(0);
  });

  it("admits up to the limit and parks the overflow", async () => {
    setGlobalAdmissionLimit(2);
    const r1 = await acquireGlobalAdmissionSlot();
    const r2 = await acquireGlobalAdmissionSlot();
    expect(getGlobalAdmissionSnapshot()).toEqual({ limit: 2, active: 2, waiting: 0 });

    let thirdGranted = false;
    const third = acquireGlobalAdmissionSlot().then((release) => {
      thirdGranted = true;
      return release;
    });
    await tick();
    expect(thirdGranted).toBe(false);
    expect(getGlobalAdmissionSnapshot()).toEqual({ limit: 2, active: 2, waiting: 1 });

    r1();
    const r3 = await third;
    expect(thirdGranted).toBe(true);
    expect(getGlobalAdmissionSnapshot()).toEqual({ limit: 2, active: 2, waiting: 0 });
    r2();
    r3();
    expect(getGlobalAdmissionSnapshot().active).toBe(0);
  });

  it("grants parked waiters in FIFO order", async () => {
    setGlobalAdmissionLimit(1);
    const r1 = await acquireGlobalAdmissionSlot();
    const order: number[] = [];
    const w2 = acquireGlobalAdmissionSlot().then((release) => {
      order.push(2);
      return release;
    });
    const w3 = acquireGlobalAdmissionSlot().then((release) => {
      order.push(3);
      return release;
    });
    await tick();
    expect(getGlobalAdmissionSnapshot().waiting).toBe(2);

    r1();
    const r2 = await w2;
    r2();
    const r3 = await w3;
    expect(order).toEqual([2, 3]);
    r3();
  });

  it("release is idempotent (double-release decrements only once)", async () => {
    setGlobalAdmissionLimit(2);
    const r1 = await acquireGlobalAdmissionSlot();
    await acquireGlobalAdmissionSlot();
    expect(getGlobalAdmissionSnapshot().active).toBe(2);
    r1();
    r1();
    r1();
    // Three calls, one real decrement -> active 1, never negative.
    expect(getGlobalAdmissionSnapshot().active).toBe(1);
  });

  it("raising the limit grants parked waiters", async () => {
    setGlobalAdmissionLimit(1);
    await acquireGlobalAdmissionSlot();
    let granted = false;
    const parked = acquireGlobalAdmissionSlot().then((release) => {
      granted = true;
      return release;
    });
    await tick();
    expect(granted).toBe(false);

    setGlobalAdmissionLimit(2);
    await parked;
    expect(granted).toBe(true);
    expect(getGlobalAdmissionSnapshot()).toMatchObject({ limit: 2, active: 2, waiting: 0 });
  });

  it("disabling while waiters are parked drains them as passthrough with no phantom slot", async () => {
    setGlobalAdmissionLimit(1);
    const held = await acquireGlobalAdmissionSlot();
    const parked = acquireGlobalAdmissionSlot();
    await tick();
    expect(getGlobalAdmissionSnapshot()).toMatchObject({ active: 1, waiting: 1 });

    // Disable: the parked waiter must resolve as passthrough, not consume a slot.
    setGlobalAdmissionLimit(0);
    const drainedRelease = await parked;
    expect(getGlobalAdmissionSnapshot()).toMatchObject({ limit: 0, waiting: 0 });

    // Releasing the passthrough handle must NOT drive `active` below the one
    // real slot still held (no phantom slot inflated `active`).
    drainedRelease();
    expect(getGlobalAdmissionSnapshot().active).toBe(1);
    held();
    expect(getGlobalAdmissionSnapshot().active).toBe(0);

    // Re-enabling after the drain still works cleanly.
    setGlobalAdmissionLimit(2);
    const again = await acquireGlobalAdmissionSlot();
    expect(getGlobalAdmissionSnapshot().active).toBe(1);
    again();
  });

  it("a release handle issued before a reset is a no-op (generation guard)", async () => {
    // Models a task still unwinding from a previous test (e.g. a deadlock
    // scenario) whose release fires after the next test has reset + re-armed.
    setGlobalAdmissionLimit(2);
    const stale = await acquireGlobalAdmissionSlot();

    resetGlobalAdmissionForTest();
    setGlobalAdmissionLimit(2);
    await acquireGlobalAdmissionSlot();
    expect(getGlobalAdmissionSnapshot().active).toBe(1);

    // The stale handle must NOT decrement the fresh count.
    stale();
    expect(getGlobalAdmissionSnapshot().active).toBe(1);
  });
});
