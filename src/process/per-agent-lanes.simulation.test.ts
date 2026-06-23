// Simulation tests: run the #43235 deployment shapes under TODAY/NAIVE/SAFE and
// lock the SAFE column's shape. The before/after tables themselves are printed
// by scripts/per-agent-lanes-sim-report.mts; here we assert the invariants.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCommandQueueStateForTest } from "./command-queue.js";
import { resetGlobalAdmissionForTest } from "./global-admission.js";
import { CONFIG_NAIVE_ADDITIVE, CONFIG_SAFE, CONFIG_TODAY } from "./per-agent-lanes.harness.js";
import { runS1, runS2 } from "./per-agent-lanes.scenarios.js";

const CAP = 4;

describe("per-agent lanes simulations", () => {
  beforeEach(() => {
    resetCommandQueueStateForTest();
    resetGlobalAdmissionForTest();
  });
  afterEach(() => {
    resetCommandQueueStateForTest();
    resetGlobalAdmissionForTest();
  });

  it("S1: NAIVE overshoots the cap, TODAY and SAFE hold it", async () => {
    const today = await runS1(CONFIG_TODAY);
    const naive = await runS1(CONFIG_NAIVE_ADDITIVE);
    const safe = await runS1(CONFIG_SAFE);

    expect(today.peakTopLevel).toBe(CAP);
    // 8 bots, per-agent lanes, no global cap -> all 8 admitted at once.
    expect(naive.peakTopLevel).toBe(8);
    expect(safe.peakTopLevel).toBe(CAP);
    expect(safe.completed).toBe(8);
  });

  it("S2: SAFE isolates the heavy agent so light-agent p95 drops vs TODAY", async () => {
    const today = await runS2(CONFIG_TODAY);
    const safe = await runS2(CONFIG_SAFE);

    // Both keep the global cap.
    expect(today.peakTopLevel).toBeLessThanOrEqual(CAP);
    expect(safe.peakTopLevel).toBeLessThanOrEqual(CAP);
    // The win: light traffic no longer queues behind the heavy agent.
    expect(safe.focusP95Ms).toBeLessThan(today.focusP95Ms);
    expect(safe.completed).toBe(today.completed);
  });
});
