// Prototype regression tests for deadlock-safe per-agent lanes + admit-once
// global cap (the design for #43235).
//
//   A1/A2 fail on the NAIVE approaches (additive overshoot / hold-and-wait
//         deadlock) -- they prove we are fixing something real.
//   B1/B2 pass on the SAFE design (cap held + cross-agent isolation; nesting
//         completes without deadlock).
//   C1/C2/C3 lock the three gaps Codex flagged (security derivation, cap
//         wiring, bounded lane creation). C1/C3 are design-intent locks.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FOREGROUND_AGENT_LANE_PREFIX,
  resolveForegroundAgentLane,
} from "../agents/embedded-agent-runner/lanes.js";
import {
  getCommandLaneSnapshot,
  getCommandLaneSnapshots,
  resetCommandQueueStateForTest,
} from "./command-queue.js";
import { resetGlobalAdmissionForTest } from "./global-admission.js";
import {
  CONFIG_NAIVE_ADDITIVE,
  CONFIG_NAIVE_DEADLOCK,
  CONFIG_SAFE,
  createMetrics,
  type Metrics,
  runScenario,
  type TurnSpec,
  wireConfig,
} from "./per-agent-lanes.harness.js";

const AGENTS_3 = ["agent-a", "agent-b", "agent-c"];

function turn(metrics: Metrics, spec: Omit<TurnSpec, "metrics">): TurnSpec {
  return { ...spec, metrics };
}

describe("per-agent lanes prototype", () => {
  beforeEach(() => {
    resetCommandQueueStateForTest();
    resetGlobalAdmissionForTest();
  });
  afterEach(() => {
    resetCommandQueueStateForTest();
    resetGlobalAdmissionForTest();
  });

  it("A1 (naive additive): per-agent lanes with no global cap overshoot the intended ceiling", async () => {
    const metrics = createMetrics();
    wireConfig(CONFIG_NAIVE_ADDITIVE, {
      agentIds: AGENTS_3,
      mainCap: 4,
      perAgentCap: 4,
      globalCap: 4,
    });
    // 4 concurrent turns per agent (distinct sessions), 3 agents.
    const turns: TurnSpec[] = [];
    for (const agentId of AGENTS_3) {
      for (let i = 0; i < 4; i += 1) {
        turns.push(
          turn(metrics, {
            config: CONFIG_NAIVE_ADDITIVE,
            agentId,
            sessionKey: `${agentId}:s${i}`,
            workMs: 60,
            globalCap: 4,
          }),
        );
      }
    }
    await runScenario(turns, { timeoutMs: 2_000 });
    // Additive: each agent's lane runs 4, three agents => 12 concurrent, blowing
    // past the intended global cap of 4. This IS the #43235 risk.
    expect(metrics.peakTopLevel).toBe(12);
  });

  it("A2 (naive deadlock): a global slot acquired at every nesting level deadlocks", async () => {
    const metrics = createMetrics();
    const N = 3;
    wireConfig(CONFIG_NAIVE_DEADLOCK, {
      agentIds: AGENTS_3,
      mainCap: N,
      perAgentCap: 2,
      globalCap: N,
    });
    // N parents each fill a slot, then each spawns a child that must ALSO
    // acquire a slot -> hold-and-wait, no slot ever frees.
    const turns: TurnSpec[] = AGENTS_3.map((agentId) =>
      turn(metrics, {
        config: CONFIG_NAIVE_DEADLOCK,
        agentId,
        sessionKey: `${agentId}:s0`,
        workMs: 20,
        children: [{ workMs: 20 }],
        globalCap: N,
      }),
    );
    const result = await runScenario(turns, { timeoutMs: 400 });
    expect(result.deadlocked).toBe(true);
    expect(metrics.completed).toBe(0);
  });

  it("B1 (safe): admit-once holds the global cap while isolating agents", async () => {
    const metrics = createMetrics();
    const G = 4;
    const agents = ["a", "b", "c", "d", "e", "f", "g", "h"];
    wireConfig(CONFIG_SAFE, { agentIds: agents, mainCap: G, perAgentCap: 4, globalCap: G });
    // One long turn per agent (8 distinct agents). The global cap must hold...
    const turns: TurnSpec[] = agents.map((agentId) =>
      turn(metrics, {
        config: CONFIG_SAFE,
        agentId,
        sessionKey: `${agentId}:s0`,
        workMs: 60,
        globalCap: G,
      }),
    );
    await runScenario(turns, { timeoutMs: 2_000 });
    // ...at exactly G (never overshoots), and G DIFFERENT agents run at once
    // (no single agent monopolizes -> cross-agent isolation, not starvation).
    expect(metrics.peakTopLevel).toBe(G);
    expect(metrics.completed).toBe(agents.length);
  });

  it("B2 (safe): subagent fan-out under a full cap completes (no deadlock)", async () => {
    const metrics = createMetrics();
    const G = 3;
    wireConfig(CONFIG_SAFE, { agentIds: AGENTS_3, mainCap: G, perAgentCap: 2, globalCap: G });
    // G parents each fill the cap, then each spawns a child. Children skip
    // admission (run on the subagent lane), so everything completes.
    const turns: TurnSpec[] = AGENTS_3.map((agentId) =>
      turn(metrics, {
        config: CONFIG_SAFE,
        agentId,
        sessionKey: `${agentId}:s0`,
        workMs: 20,
        children: [{ workMs: 20 }, { workMs: 20 }],
        globalCap: G,
      }),
    );
    const result = await runScenario(turns, { timeoutMs: 1_000 });
    expect(result.deadlocked).toBe(false);
    expect(metrics.completed).toBe(G);
    expect(metrics.peakTopLevel).toBeLessThanOrEqual(G);
  });

  it("C1 (security): the foreground lane derives only from the trusted agent id", () => {
    // Design-intent lock: there is no `lane` parameter, so a client-supplied
    // `lane` RPC field cannot create or select a `main:agent:*` lane.
    expect(resolveForegroundAgentLane("agent-a", true)).toBe(
      `${FOREGROUND_AGENT_LANE_PREFIX}agent-a`,
    );
    // Disabled or empty id falls back to the shared main lane (today's behavior).
    expect(resolveForegroundAgentLane("agent-a", false)).toBe("main");
    expect(resolveForegroundAgentLane(undefined, true)).toBe("main");
    expect(resolveForegroundAgentLane("   ", true)).toBe("main");
    // A would-be injected lane string is only ever honored if it IS the
    // validated agent id; it can never select another agent's lane via a side
    // channel, because the lane is a pure function of the id argument.
    expect(resolveForegroundAgentLane("main:agent:victim", true)).toBe(
      `${FOREGROUND_AGENT_LANE_PREFIX}main:agent:victim`,
    );
  });

  it("C2 (cap wiring): per-agent lanes are wired above the default of 1", () => {
    wireConfig(CONFIG_SAFE, { agentIds: AGENTS_3, mainCap: 4, perAgentCap: 4, globalCap: 4 });
    for (const agentId of AGENTS_3) {
      const lane = resolveForegroundAgentLane(agentId, true);
      // Without explicit wiring these lanes would default to maxConcurrent 1,
      // which is worse than today. Assert the configured cap stuck.
      expect(getCommandLaneSnapshot(lane).maxConcurrent).toBe(4);
    }
  });

  it("C3 (bounded creation): driving K known agents creates exactly K per-agent lanes", async () => {
    const metrics = createMetrics();
    wireConfig(CONFIG_SAFE, { agentIds: AGENTS_3, mainCap: 4, perAgentCap: 2, globalCap: 4 });
    const turns: TurnSpec[] = AGENTS_3.map((agentId) =>
      turn(metrics, {
        config: CONFIG_SAFE,
        agentId,
        sessionKey: `${agentId}:s0`,
        workMs: 20,
        globalCap: 4,
      }),
    );
    await runScenario(turns, { timeoutMs: 1_000 });
    const perAgentLanes = getCommandLaneSnapshots().filter((s) =>
      s.lane.startsWith(FOREGROUND_AGENT_LANE_PREFIX),
    );
    // Exactly K=3, one per known agent. No unbounded growth from request input.
    expect(perAgentLanes).toHaveLength(AGENTS_3.length);
  });
});
