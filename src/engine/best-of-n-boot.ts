/**
 * Plan v2 Q.4 (ADR-0120 amendment 3): the daemon's `bestOfN` seam for the todo queue. Off (`bestOfN.enabled` false at
 * boot, the default): no seam at all, so the queue reads nothing more (today's path). On: the seam reads the facts known
 * before launch, live at each launch, and reads as absent again when the live config turns the knob off.
 *
 * - size: the todo's own size.
 * - verify mode: `verifyModeFor(cfg.verify, project)`, as the verify hub reads it.
 * - risk hits: `riskHitsBeforeLaunch` with the todo's size-up only. No reader extracts the paths an approved plan
 *   names yet, so they are not passed (fewer hits = run once: fail closed).
 * - pace: P0's `paceAllowsBackground(now)`; no pace signal yet = unknown = run once.
 * - configured slots: `parallelSlots[project] ?? 1`, the expression W8's boot admission uses.
 * - changed lines: no reader until W8 workspace resources are composed (only W8's private numstat may read an
 *   owned worktree), so that tie-break is skipped.
 */
import type { NeoConfig } from "../config";
import { riskHitsBeforeLaunch } from "./best-of-n";
import type { BestOfNQueueSeam } from "./best-of-n-queue";
import type { PaceSignal } from "./golden-loop";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "./order-size";
import { DEFAULT_VERIFY_CFG, verifyModeFor } from "./verify-cfg";

export interface BestOfNBootDeps {
  cfg(): Pick<NeoConfig, "bestOfN" | "verify" | "parallelSlots" | "sizes">;
  /** The P0 pace signal once the spend journal exists (it is built after the queue); undefined = pace unknown. */
  pace(): PaceSignal | undefined;
  now(): number;
}

/** The queue deps for best of N: `{}` when the knob is off at boot, so the daemon passes no seam. */
export function bestOfNQueueDeps(d: BestOfNBootDeps): { bestOfN?: () => BestOfNQueueSeam | undefined } {
  if (d.cfg().bestOfN?.enabled !== true) return {};
  return {
    bestOfN: () => {
      const c = d.cfg(), b = c.bestOfN;
      if (b?.enabled !== true) return undefined;
      return {
        cfg: b,
        facts: (t) => ({
          size: t.size,
          verifyMode: verifyModeFor(c.verify ?? DEFAULT_VERIFY_CFG, t.project),
          riskHits: riskHitsBeforeLaunch(t, [], compileSizeRules(c.sizes ?? DEFAULT_SIZES_CFG, t.project, []), b.rules),
          pace: d.pace()?.paceAllowsBackground(d.now()),
          configuredSlots: c.parallelSlots?.[t.project] ?? 1,
        }),
      };
    },
  };
}
