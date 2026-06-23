// Shared scheduler model for the per-agent-lanes / global-admission prototype.
//
// It drives the REAL command-queue.ts + global-admission.ts with modeled task
// latency (a "model call" is a timer; no network, no LLM). The point is to
// reproduce the TOP-LEVEL acquisition order run.ts uses -- the session lane is
// HELD while the foreground (per-agent) lane and the admission slot are
// acquired -- so the deadlock / cap / starvation behaviors are real, not
// artifacts of a simplified promise graph. (The nested subagent path is
// modeled at the admission level only; see runChild's fidelity note.)
//
// Three configs are compared throughout:
//   TODAY  -- single `main` lane, no admission (current behavior)
//   NAIVE  -- per-agent lanes, additive (no global cap) OR a global slot
//             acquired at EVERY nesting level (the deadlock shape)
//   SAFE   -- per-agent lanes + a single admit-once global slot per top-level
//             turn; nested/subagent work skips admission
import {
  resolveForegroundAgentLane,
  resolveSessionLane,
} from "../agents/embedded-agent-runner/lanes.js";
import { enqueueCommandInLane, setCommandLaneConcurrency } from "./command-queue.js";
import { acquireGlobalAdmissionSlot, setGlobalAdmissionLimit } from "./global-admission.js";
import { CommandLane } from "./lanes.js";

/** How admission is applied for a config. */
export type AdmissionMode =
  | "off" // TODAY and NAIVE-additive: no admission semaphore
  | "admit-once" // SAFE: acquire once per top-level turn, children skip
  | "admit-every-level"; // NAIVE-deadlock: every level acquires (hold-and-wait)

export type HarnessConfig = {
  /** false => shared `main` lane (TODAY); true => `main:agent:<id>` lanes. */
  perAgentLanes: boolean;
  admission: AdmissionMode;
};

export const CONFIG_TODAY: HarnessConfig = { perAgentLanes: false, admission: "off" };
export const CONFIG_NAIVE_ADDITIVE: HarnessConfig = { perAgentLanes: true, admission: "off" };
export const CONFIG_NAIVE_DEADLOCK: HarnessConfig = {
  perAgentLanes: true,
  admission: "admit-every-level",
};
export const CONFIG_SAFE: HarnessConfig = { perAgentLanes: true, admission: "admit-once" };

export type WireOptions = {
  /** Known, server-validated agent ids. Per-agent lane caps are wired only for these. */
  agentIds: string[];
  /** TODAY `main` lane cap; also the intended global ceiling. */
  mainCap: number;
  /** Per-agent foreground lane cap (the existing `maxConcurrent`). */
  perAgentCap: number;
  /** Admission cap when admission is enabled. */
  globalCap: number;
  /** Subagent lane cap (defaults high, like production's separate subagent cap). */
  subagentCap?: number;
};

const noopRelease = () => {};
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Wire command-lane concurrency + admission for a config. Mirrors
 * applyGatewayLaneConcurrency: per-agent lanes are created on demand with a
 * default cap of 1, so we MUST set each known agent's lane cap explicitly or
 * every agent silently runs at concurrency 1 (worse than today).
 */
export function wireConfig(config: HarnessConfig, opts: WireOptions): void {
  setCommandLaneConcurrency(CommandLane.Main, opts.mainCap);
  setCommandLaneConcurrency(CommandLane.Subagent, opts.subagentCap ?? Math.max(opts.mainCap, 8));
  if (config.perAgentLanes) {
    for (const id of opts.agentIds) {
      // Bounded: only KNOWN agent ids get a lane cap. Unknown / request-supplied
      // ids never reach lane derivation, so no unbounded lane creation.
      setCommandLaneConcurrency(resolveForegroundAgentLane(id, true), opts.perAgentCap);
    }
  }
  // Admission cap: off => 0 (passthrough), otherwise the global ceiling.
  setGlobalAdmissionLimit(config.admission === "off" ? 0 : opts.globalCap);
}

export type Metrics = {
  /** Live count of top-level work bodies currently running. */
  topLevelActive: number;
  /** Max observed `topLevelActive` -- "peak concurrent admitted top-level turns". */
  peakTopLevel: number;
  /** Top-level turns that ran their work body to completion. */
  completed: number;
  /** Per-turn queue wait (enqueue -> work-body start), ms. */
  waitsMs: number[];
  /** Per-turn wait tagged by class (e.g. "light" vs "heavy") for grouped p95. */
  records: Array<{ tag: string; waitMs: number }>;
  /** Live count of running top-level work bodies, keyed by tag (default: agent id). */
  activeByTag: Record<string, number>;
  /** Max observed concurrent top-level work bodies per tag -- proves per-agent bounding. */
  peakByTag: Record<string, number>;
};

export function createMetrics(): Metrics {
  return {
    topLevelActive: 0,
    peakTopLevel: 0,
    completed: 0,
    waitsMs: [],
    records: [],
    activeByTag: {},
    peakByTag: {},
  };
}

/** Queue waits for turns tagged with `tag` (see {@link TurnSpec.tag}). */
export function waitsForTag(metrics: Metrics, tag: string): number[] {
  return metrics.records.filter((r) => r.tag === tag).map((r) => r.waitMs);
}

export type TurnSpec = {
  config: HarnessConfig;
  metrics: Metrics;
  agentId: string;
  sessionKey: string;
  workMs: number;
  /** Subagent fan-out: each child runs on the subagent lane. */
  children?: Array<{ workMs: number }>;
  globalCap: number;
  /** Optional class tag for grouped metrics (defaults to the agent id). */
  tag?: string;
};

/**
 * Run one top-level foreground turn through the real lane stack.
 *
 * Hold order (faithful to run.ts): the session lane is held while the
 * foreground lane is entered; admission is acquired as the FIRST step INSIDE
 * the foreground lane (the design correction -- NOT around it), so a single
 * agent can hold at most `perAgentCap` admission slots and cannot starve other
 * agents.
 */
export function runTurn(spec: TurnSpec): Promise<void> {
  const foregroundLane = spec.config.perAgentLanes
    ? resolveForegroundAgentLane(spec.agentId, true)
    : CommandLane.Main;
  const sessionLane = resolveSessionLane(spec.sessionKey);
  const enqueuedAt = Date.now();

  return enqueueCommandInLane(sessionLane, () =>
    enqueueCommandInLane(foregroundLane, async () => {
      const release =
        spec.config.admission === "off" ? noopRelease : await acquireGlobalAdmissionSlot();
      try {
        const m = spec.metrics;
        const tag = spec.tag ?? spec.agentId;
        const waitMs = Date.now() - enqueuedAt;
        m.waitsMs.push(waitMs);
        m.records.push({ tag, waitMs });
        m.topLevelActive += 1;
        m.peakTopLevel = Math.max(m.peakTopLevel, m.topLevelActive);
        m.activeByTag[tag] = (m.activeByTag[tag] ?? 0) + 1;
        m.peakByTag[tag] = Math.max(m.peakByTag[tag] ?? 0, m.activeByTag[tag]);
        await sleep(spec.workMs);
        if (spec.children?.length) {
          await Promise.all(spec.children.map((child) => runChild(spec, child)));
        }
        m.activeByTag[tag] -= 1;
        m.topLevelActive -= 1;
        m.completed += 1;
      } finally {
        release();
      }
    }),
  );
}

/**
 * Run a subagent/nested child on the dedicated subagent lane.
 *
 * FIDELITY NOTE: this models only the subagent-lane + admission interaction.
 * The real subagent path (subagent-spawn.ts -> run.ts) also acquires a child
 * session lane before the subagent global lane; that step is NOT modeled here.
 * It does not change the admission deadlock argument (the child still needs an
 * admission slot the parent holds), but it means this is the admission shape,
 * not the full nested acquisition order.
 *
 * SAFE / TODAY: children skip admission (they already run under the parent's
 * slot) -- deadlock-free.
 * NAIVE-deadlock: children ALSO acquire admission, reproducing hold-and-wait
 * (the parent holds a slot while waiting on a child that needs its own).
 */
function runChild(spec: TurnSpec, child: { workMs: number }): Promise<void> {
  return enqueueCommandInLane(CommandLane.Subagent, async () => {
    const release =
      spec.config.admission === "admit-every-level"
        ? await acquireGlobalAdmissionSlot()
        : noopRelease;
    try {
      await sleep(child.workMs);
    } finally {
      release();
    }
  });
}

export type ScenarioResult = {
  metrics: Metrics;
  /** True if not all turns completed within the timeout (hold-and-wait deadlock). */
  deadlocked: boolean;
};

/**
 * Run a batch of turns and detect deadlock via timeout. When deadlocked, the
 * pending turn promises stay parked until the test's reset drains them; callers
 * must reset queue + admission state afterward.
 */
export async function runScenario(
  turns: TurnSpec[],
  opts: { timeoutMs: number },
): Promise<ScenarioResult> {
  const metrics = turns[0]?.metrics ?? createMetrics();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), opts.timeoutMs);
  });
  const all = Promise.all(
    // Swallow rejections from parked/aborted turns so a deadlock detection does
    // not surface as an unhandled rejection after the scenario returns.
    turns.map((turn) => runTurn(turn).catch(() => {})),
  ).then(() => "done" as const);

  const outcome = await Promise.race([all, timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  return { metrics, deadlocked: outcome === "timeout" };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].toSorted((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}
