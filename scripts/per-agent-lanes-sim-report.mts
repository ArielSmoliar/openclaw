// Prints the before/after tables for the per-agent-lanes / global-admission
// prototype. Run: `node --import tsx scripts/per-agent-lanes-sim-report.mts`
//
// Modeled-latency simulation only -- the harness models the scheduler, not the
// LLM or the network. The numbers are timing-based and vary by machine; they
// reproduce the SHAPE of #43235's reported behavior, not exact production ms.
import {
  type ScenarioMetrics,
  runS1,
  runS2,
} from "../src/process/per-agent-lanes.scenarios.js";
import {
  CONFIG_NAIVE_ADDITIVE,
  CONFIG_SAFE,
  CONFIG_TODAY,
} from "../src/process/per-agent-lanes.harness.js";

function row(m: ScenarioMetrics, focusLabel: string): string {
  const cfg = m.config.padEnd(6);
  const peak = String(m.peakTopLevel).padStart(4);
  const focus = m.deadlocked ? "DEADLOCK" : `${m.focusP95Ms}ms`.padStart(8);
  const done = m.deadlocked ? "--" : String(m.completed);
  return `  ${cfg} | peak ${peak} | ${focusLabel} ${focus} | completed ${done}`;
}

async function main(): Promise<void> {
  console.log("\n=== S1: Feishu @all, 8 bots, cap 4 (uniform load) ===");
  console.log("  metric: peak concurrent top-level turns; p95 = queue wait");
  for (const config of [CONFIG_TODAY, CONFIG_NAIVE_ADDITIVE, CONFIG_SAFE]) {
    console.log(row(await runS1(config), "p95"));
  }
  console.log("  read: NAIVE overshoots the cap (additive); TODAY and SAFE hold it at 4.");

  console.log("\n=== S2: 12 light agents + 1 heavy agent (cap-many sessions), cap 4 ===");
  console.log("  metric: peak concurrent top-level turns; p95 = LIGHT-agent queue wait");
  for (const config of [CONFIG_TODAY, CONFIG_SAFE]) {
    console.log(row(await runS2(config), "light p95"));
  }
  console.log("  read: SAFE isolates the heavy agent, so light traffic stops queuing behind it.");
  console.log(
    "  disclose: the heavy agent runs cap-many concurrent sessions (the maximally",
  );
  console.log("  dramatic case); with one heavy session the gap is smaller.\n");
}

await main();
