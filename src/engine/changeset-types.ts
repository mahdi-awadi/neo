// W6 domain types (ADR-0103, spec 3.1): the closed sets and shapes of a change-set. Pure leaf: type-only imports,
// no I/O. The ledger (v25), the planner, the runner and the cards all read the same words from here.
import type { AcceptanceItem } from "./acceptance";
import type { Environment } from "./deploy-types";
import type { OrderSize } from "./order-size";
import type { WorkKind } from "./verdict";

export const CHANGESET_KINDS = ["additive", "breaking"] as const;
export type ChangesetKind = (typeof CHANGESET_KINDS)[number];
export const LEG_ROLES = ["provider", "expand", "consumer", "contract"] as const;
export type LegRole = (typeof LEG_ROLES)[number];
export const CHANGESET_STATES = ["proposed", "running", "needs_operator", "done", "cancelled", "rejected", "expired", "superseded"] as const;
export type ChangesetState = (typeof CHANGESET_STATES)[number];
export const FINAL_CHANGESET_STATES: readonly ChangesetState[] = ["done", "cancelled", "rejected", "expired", "superseded"];
export const LEG_STATES = ["held", "queued", "running", "checking", "ready", "live", "failed", "paused", "skipped", "cancelled"] as const;
export type LegState = (typeof LEG_STATES)[number];
/** How the engine knows a leg runs in an environment (§5.7). `none`: the project does not run there. */
export const LIVE_SOURCES = ["belief", "probe", "release", "remote", "confirm", "none"] as const;
export type LiveSource = (typeof LIVE_SOURCES)[number];
export interface LiveFact {
  env: Environment; source: LiveSource; state: "live" | "not_live" | "unknown" | "not_applicable";
  sha?: string; at?: number;               // what the source shows
  by?: string; ref?: string;               // a confirmation: who, and the tap or command ref
}
export type LegDecisionWhy = "failed" | "confirm" | "coverage" | "regressed" | "split";
export interface PlannedLeg {
  key: string;                             // "provider" | "expand" | "contract" | "consumer:<project>"
  seq: 1 | 2 | 3; project: string; folder: string; role: LegRole; after: string[];   // after: derived, never given
  task: string; size: OrderSize; workKind: WorkKind; touches: string[]; acceptance: AcceptanceItem[];
}
export interface ChangesetPlan {
  v: 1; title: string; kind: ChangesetKind; provider: string; apis: string[]; envs: Environment[];
  legs: PlannedLeg[];
  catalog: Record<string, string>;         // project → accepted catalogue hash the plan was checked against
  policies: Record<string, string>;        // project → accepted verification policy hash
}
export interface GateRecord {              // a provider leg's leg gate (§5.10, §7.7)
  cells: Array<{ consumer: string; env: Environment; sha?: string; result: "pass" | "fail" | "unavailable" | "unchecked"
    | "not_applicable"; reason?: string }>;
  confirmed: Array<{ consumer: string; env: Environment; by: string; ref: string; at: number }>;
}
