/**
 * Cause domain (W2, spec 3.5; ADR-0086). A pure leaf: types, constants and one formatter.
 */
export const OBSERVATION_KINDS = ["log", "trace", "test", "repro"] as const;
export interface Observation { kind: (typeof OBSERVATION_KINDS)[number]; ref: string; excerpt: string }
export interface SuspectedCause {
  status: "suspected";
  file: string; line: number; // relative to the run folder (or to `project`'s folder)
  project?: string; // another project's name when the cause lives there (cross-service)
  condition: string; firstWrongState: string; whyUpstream: string;
  observations: Observation[]; distinguishingExperiment: string; rejected: string[];
}
export interface NoDefectFound { noDefectFound: { summary: string; observations: Observation[] } }
export type CauseInput = SuspectedCause | NoDefectFound;
export type CauseStatus = "suspected" | "supported" | "no_defect";
export interface CauseRow {
  id: number; orderId: string; todoId?: number; project: string; folder: string; revision: number;
  kind: "suspected" | "no_defect"; status: CauseStatus; file?: string; line?: number; causeProject?: string;
  body: CauseInput; headSha?: string; recordedAt: number; supportedAt?: number; supportedBy?: number;
}
export const CAUSE_LIMITS = {
  file: 300, ref: 300, excerpt: 400, condition: 300, firstWrongState: 300,
  whyUpstream: 400, experiment: 300, rejected: 10, rejectedChars: 200, observations: 10, summary: 240,
} as const;
/** What the governor needs for one bug run (built in dispatch, carried in RunDeps.causeGate). */
export interface CauseGateCtx {
  mode: "observe" | "enforce";
  root: string; // the run folder; allow globs match paths relative to it
  allow: string[]; // test globs + docs globs + verify.scratchGlobs
  open(): boolean; // a suspected (or supported) cause exists for this brief
  onBlock?(tool: string, path: string): void; // records a cause_gate event (deduped by the caller)
}

const CONDITION_CUT = 120;

/** "suspected #2 src/cart.ts:41 — the total is read before the discount" */
export function causeLine(c: CauseRow): string {
  if (c.kind === "no_defect") {
    const summary = "noDefectFound" in c.body ? c.body.noDefectFound.summary : "";
    return `no defect #${c.revision} — ${summary}`;
  }
  const s = "noDefectFound" in c.body ? undefined : c.body;
  const cond = s?.condition ?? "";
  const cut = cond.length > CONDITION_CUT ? `${cond.slice(0, CONDITION_CUT)}…` : cond;
  const where = `${c.causeProject ? `${c.causeProject}:` : ""}${c.file ?? s?.file ?? ""}:${c.line ?? s?.line ?? ""}`;
  return `${c.status} #${c.revision} ${where} — ${cut}`;
}
