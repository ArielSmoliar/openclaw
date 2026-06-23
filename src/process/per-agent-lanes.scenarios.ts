// Deployment-shaped scenarios from #43235's own evidence, run under TODAY /
// NAIVE / SAFE. Shared by per-agent-lanes.simulation.test.ts (assertions) and
// scripts/per-agent-lanes-sim-report.mts (printed before/after tables).
//
// Durations are modeled timers, scaled down for CI (e.g. 180s -> 90ms). The
// numbers are timing-based and vary by machine; the assertions lock the SHAPE
// (peak <= cap, no starvation, deadlock vs complete), not exact ms.
import { resetCommandQueueStateForTest } from "./command-queue.js";
import { resetGlobalAdmissionForTest } from "./global-admission.js";
import {
  CONFIG_NAIVE_ADDITIVE,
  CONFIG_SAFE,
  CONFIG_TODAY,
  createMetrics,
  type HarnessConfig,
  percentile,
  runScenario,
  type TurnSpec,
  waitsForTag,
  wireConfig,
} from "./per-agent-lanes.harness.js";

export type ScenarioMetrics = {
  config: "TODAY" | "NAIVE" | "SAFE";
  peakTopLevel: number;
  p95WaitMs: number;
  /** Scenario-specific focus metric (e.g. light-agent p95 for S2). */
  focusP95Ms: number;
  completed: number;
  deadlocked: boolean;
};

const HEAVY_MS = 120; // long PPT-style task, scaled down
const LIGHT_MS = 10;
const CAP = 4; // global ceiling (and TODAY main-lane cap)
// Per-agent cap is intentionally BELOW the global cap: that is the design
// correction -- a single agent can hold at most `perAgentCap` admission slots,
// so the heavy agent cannot monopolize the global cap and starve light traffic.
const PER_AGENT_CAP = 2;
const LIGHT_AGENTS = 12;

function configLabel(config: HarnessConfig): ScenarioMetrics["config"] {
  if (!config.perAgentLanes) {
    return "TODAY";
  }
  return config.admission === "off" ? "NAIVE" : "SAFE";
}

/**
 * S1 -- Feishu @all, 8 bots, cap 4 (uniform load). One simultaneous message per
 * bot. TODAY admits 4 (peak 4); NAIVE overshoots to 8 (additive, no global
 * cap); SAFE holds peak at 4.
 */
export async function runS1(config: HarnessConfig): Promise<ScenarioMetrics> {
  resetCommandQueueStateForTest();
  resetGlobalAdmissionForTest();
  const agents = Array.from({ length: 8 }, (_, i) => `bot-${i}`);
  // Uniform load: one message per bot, so the per-agent cap never binds here.
  wireConfig(config, { agentIds: agents, mainCap: CAP, perAgentCap: CAP, globalCap: CAP });
  const metrics = createMetrics();
  const turns: TurnSpec[] = agents.map((agentId) => ({
    config,
    metrics,
    agentId,
    sessionKey: `${agentId}:s0`,
    workMs: HEAVY_MS,
    globalCap: CAP,
  }));
  const result = await runScenario(turns, { timeoutMs: 5_000 });
  return {
    config: configLabel(config),
    peakTopLevel: metrics.peakTopLevel,
    p95WaitMs: percentile(metrics.waitsMs, 95),
    focusP95Ms: percentile(metrics.waitsMs, 95),
    completed: metrics.completed,
    deadlocked: result.deadlocked,
  };
}

/**
 * S2 -- 12 light agents + 1 heavy agent running cap-many concurrent sessions,
 * cap 4 (light-agent wait). TODAY: the heavy agent fills the shared main lane,
 * so light traffic queues behind it (high light p95). SAFE: the heavy agent is
 * isolated to its own lane, the global cap still holds, light p95 drops.
 *
 * NOTE (disclose in any public writeup): the heavy agent runs N=cap concurrent
 * sessions -- the maximally dramatic case that fills the entire main lane under
 * TODAY. With one heavy session the gap is smaller.
 */
export async function runS2(config: HarnessConfig): Promise<ScenarioMetrics> {
  resetCommandQueueStateForTest();
  resetGlobalAdmissionForTest();
  const lightAgents = Array.from({ length: LIGHT_AGENTS }, (_, i) => `light-${i}`);
  const heavyAgent = "heavy-ppt";
  wireConfig(config, {
    agentIds: [...lightAgents, heavyAgent],
    mainCap: CAP,
    perAgentCap: PER_AGENT_CAP,
    globalCap: CAP,
  });
  const metrics = createMetrics();
  const turns: TurnSpec[] = [];
  // Heavy agent: cap-many concurrent sessions, each a long task.
  for (let i = 0; i < CAP; i += 1) {
    turns.push({
      config,
      metrics,
      agentId: heavyAgent,
      sessionKey: `${heavyAgent}:s${i}`,
      workMs: HEAVY_MS,
      globalCap: CAP,
      tag: "heavy",
    });
  }
  // Light agents: one short turn each, all arriving together.
  for (const agentId of lightAgents) {
    turns.push({
      config,
      metrics,
      agentId,
      sessionKey: `${agentId}:s0`,
      workMs: LIGHT_MS,
      globalCap: CAP,
      tag: "light",
    });
  }
  const result = await runScenario(turns, { timeoutMs: 10_000 });
  return {
    config: configLabel(config),
    peakTopLevel: metrics.peakTopLevel,
    p95WaitMs: percentile(metrics.waitsMs, 95),
    focusP95Ms: percentile(waitsForTag(metrics, "light"), 95),
    completed: metrics.completed,
    deadlocked: result.deadlocked,
  };
}

export const SCENARIO_CONFIGS: HarnessConfig[] = [CONFIG_TODAY, CONFIG_NAIVE_ADDITIVE, CONFIG_SAFE];
