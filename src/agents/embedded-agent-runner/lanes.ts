/**
 * Resolves command queue lane names for embedded-agent sessions and global work.
 */
import { CommandLane } from "../../process/lanes.js";

export function resolveSessionLane(key: string) {
  const cleaned = key.trim() || CommandLane.Main;
  return cleaned.startsWith("session:") ? cleaned : `session:${cleaned}`;
}

export function resolveGlobalLane(lane?: string) {
  const cleaned = lane?.trim();
  // Cron jobs hold the cron lane slot; inner operations need a dedicated lane
  // to avoid deadlock without widening shared nested flows.
  if (cleaned === CommandLane.Cron) {
    return CommandLane.CronNested;
  }
  return cleaned ? cleaned : CommandLane.Main;
}

export function resolveEmbeddedSessionLane(key: string) {
  return resolveSessionLane(key);
}

/** Prefix for per-agent foreground lanes derived from a server-validated id. */
export const FOREGROUND_AGENT_LANE_PREFIX = "main:agent:";

/**
 * Foreground lane for a single agent. When per-agent isolation is enabled a
 * slow agent only fills its own `main:agent:<id>` lane instead of monopolizing
 * the shared `main` lane.
 *
 * SECURITY: the id MUST be the server-validated agent id. The client-supplied
 * `lane` RPC field may never reach this function -- letting untrusted input
 * create or select a `main:agent:*` lane is the CWE-400 (unbounded lanes + cap
 * bypass) the gateway security review flagged. There is deliberately no `lane`
 * parameter here: the lane is a pure function of the trusted agent id.
 */
export function resolveForegroundAgentLane(agentId: string | undefined, enabled: boolean) {
  if (!enabled) {
    return CommandLane.Main;
  }
  const cleaned = agentId?.trim();
  if (!cleaned) {
    return CommandLane.Main;
  }
  return `${FOREGROUND_AGENT_LANE_PREFIX}${cleaned}`;
}
