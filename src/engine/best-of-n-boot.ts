/**
 * Plan v2 Q.4 (ADR-0120 amendment 3): the daemon's `bestOfN` seam for the todo queue. Off (`bestOfN.enabled` false at
 * boot, the default): no seam at all, so the queue reads nothing more (today's path). On: the seam reads the facts known
 * before launch, live at each launch, and reads as absent again when the live config turns the knob off.
 *
 * - size: the todo's own size.
 * - verify mode: `verifyModeFor(cfg.verify, project)`, as the verify hub reads it.
 * - risk hits: `riskHitsBeforeLaunch` with the todo's size-up and the paths its approved plan names
 *   (`approvedPlanPaths`: the plan the todo executes, approved or executing, read only when its file still matches the
 *   plan row's registered hash; else no paths: fewer hits = run once, fail closed).
 * - pace: P0's `paceAllowsBackground(now)`; no pace signal yet = unknown = run once.
 * - configured slots: `parallelSlots[project] ?? 1`, the expression W8's boot admission uses.
 * - changed lines: W8's private numstat (`main-workspace-compose.ts`), passed only when the daemon composed W8
 *   (some project has `parallelSlots` > 1); else no reader and that tie-break is skipped.
 */
import type { NeoConfig } from "../config";
import { riskHitsBeforeLaunch } from "./best-of-n";
import type { BestOfNQueueSeam } from "./best-of-n-queue";
import type { Ledger, TodoRow } from "./ledger";
import { readPlanText } from "./plan-execute";
import { reviewHash } from "./plans";
import type { PaceSignal } from "./golden-loop";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "./order-size";
import { DEFAULT_VERIFY_CFG, verifyModeFor } from "./verify-cfg";

export interface BestOfNBootDeps {
  cfg(): Pick<NeoConfig, "bestOfN" | "verify" | "parallelSlots" | "sizes">;
  /** The P0 pace signal once the spend journal exists (it is built after the queue); undefined = pace unknown. */
  pace(): PaceSignal | undefined;
  now(): number;
  /** The repo-relative paths the todo's approved plan names (`approvedPlanPaths`); absent = none. */
  planPaths?(t: TodoRow): string[];
  /** W8's private numstat measure, only when W8 is composed. */
  changedLines?: BestOfNQueueSeam["changedLines"];
}

/** Repo-relative file paths a plan names in backticks (`src/a.ts`, `db/migrations/x.sql`, `package.json`). Absolute
 *  paths, `..` segments, globs, URLs and commands are not paths. Pure. */
export function planNamedPaths(md: string): string[] {
  const out = new Set<string>();
  for (const m of md.matchAll(/`([^`\n]+)`/g)) {
    const p = m[1]!.trim().replace(/^\.\//, "");
    if (!/^[\w@-][\w.@-]*(?:\/[\w.@-]+)*$/.test(p) || p.split("/").includes("..")) continue;
    if (p.includes("/") || /\.[A-Za-z0-9]+$/.test(p)) out.add(p);
  }
  return [...out];
}

/** The paths the plan a todo executes names, when that plan is approved (or executing) and its file still matches the
 *  row's registered hash (`reviewHash`; an approved plan edited later keeps its status with the new hash, so this is
 *  the latest registered text, not an approval record). Anything else (no plan, not approved, gone, over `maxBytes`,
 *  changed since registration): no paths. */
export function approvedPlanPaths(ledger: Pick<Ledger, "planById">, t: Pick<TodoRow, "planId">, maxBytes: number): string[] {
  if (t.planId === undefined) return [];
  const plan = ledger.planById(t.planId);
  if (!plan || (plan.status !== "approved" && plan.status !== "executing")) return [];
  const text = readPlanText(plan.folder, plan.path, maxBytes);
  return text !== undefined && reviewHash(text) === plan.sha256 ? planNamedPaths(text) : [];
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
          riskHits: riskHitsBeforeLaunch(t, d.planPaths?.(t) ?? [], compileSizeRules(c.sizes ?? DEFAULT_SIZES_CFG, t.project, []), b.rules),
          pace: d.pace()?.paceAllowsBackground(d.now()),
          configuredSlots: c.parallelSlots?.[t.project] ?? 1,
        }),
        ...(d.changedLines ? { changedLines: d.changedLines } : {}),
      };
    },
  };
}
