/**
 * Verification profile (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.4 and §4.2): which evidence
 * an order needs, from its work kind, size, claim and the paths the diff touched. Pure: no I/O.
 *
 * The declared work kind and the kinds implied by the diff are UNIONED, so a wrong declared kind can only add
 * evidence, never remove it. Path matching uses `Bun.Glob`.
 */
import type { LaneKind } from "./lanes";
import { ORDER_SIZES, type OrderSize } from "./order-size";
import type { VerifyCfg } from "./verify-cfg";
import { isBeyondCodeKind, type ClaimStatus, type RequiredKind, type BeyondCodeKind, type WorkKind } from "./verdict";

/** What `dispatch` and `todo add` tell the chief of staff about `workKind` (spec §7.4). Declared kinds only add evidence. */
export const WORK_KIND_GUIDE =
  "`workKind` says what the work is, so Neo knows what proof it needs: feature (new behaviour, the default), bug (a fix), chore (upkeep), docs (documents only), ui (screens), migration (database change), contract (an API others rely on), investigate (read-only, nothing to prove). A wrong kind can only add checks, never remove them.";

/** The part of a resolved verification policy this module reads (`ResolvedPolicy` satisfies it). */
export interface ProfilePaths { tests: string[]; docs: string[]; ui: string[]; migration: string[]; contract: string[] }
export interface ProfilePolicy { paths: ProfilePaths; heldOut: boolean }

export interface ProfileInput {
  workKind: WorkKind; size: OrderSize; claim: ClaimStatus; laneKind?: LaneKind;
  touched: string[]; // repo-relative paths changed base..head
  /** The bug flow is on for the project (`verify.bug`, W2 §3.10): a declared `bug` order then needs `reproduction`. */
  bug?: boolean;
  /** The project's trailer mode is `require` (W7 §8.5): a non-investigate order then needs `trailers`. */
  trailers?: boolean;
  /** W5 §3.10: a deploy's revision check. Only `checks`, `migration` and `contract` apply; the rest never does. */
  revision?: boolean;
  /** W6 §7.7: a change-set leg's order also needs `contract` evidence (on top of its work kind's). */
  leg?: boolean;
  /** W6 §7.6: a compatibility cell proves `contract` only. */
  cell?: boolean;
  policy?: ProfilePolicy; heldOutAvailable: boolean; autoItems: number; cfg: VerifyCfg;
  /** ADR-0115: the order's `required-tester` items; with the tester on they need `tester` evidence. */
  testerItems?: number;
  /** The project's resolved tester switch (`testerFor`); absent = `cfg.tester.enabled`. */
  tester?: boolean;
}

/** True when `path` matches at least one glob. A malformed glob matches nothing (fail closed to "not a docs/test path"). */
export function matchesAny(path: string, globs: readonly string[]): boolean {
  for (const g of globs) {
    try {
      if (new Bun.Glob(g).match(path)) return true;
    } catch {
      // invalid pattern: ignore it
    }
  }
  return false;
}

const BASE: Record<WorkKind, RequiredKind[]> = {
  docs: ["checks"],
  chore: ["checks"],
  feature: ["checks", "review"],
  bug: ["checks", "review"],
  ui: ["checks", "review", "captures"],
  migration: ["checks", "review", "migration"],
  contract: ["checks", "review", "contract"],
  investigate: [],
  // ADR-0121: each kind beyond code has its own engine check (D7 a).
  research: ["research"],
  document: ["render"],
  slides: ["render"],
  sheet: ["render"],
  data: ["rerun"],
  browser: ["browse"],
};

/** ADR-0121: the files a kind beyond code delivers. A touched path that matches implies no code kind for that order. */
export const BEYOND_CODE_FILE_GLOBS: Record<BeyondCodeKind, string[]> = {
  research: ["**/*.md", "*.md"],
  document: ["**/*.{docx,odt,pdf,png}", "*.{docx,odt,pdf,png}"],
  slides: ["**/*.{pptx,odp,pdf,png}", "*.{pptx,odp,pdf,png}"],
  sheet: ["**/*.{xlsx,ods,csv,pdf,png}", "*.{xlsx,ods,csv,pdf,png}"],
  // A data script is code: it keeps the project's code checks; only its numbers and chart files are the kind's own.
  data: ["**/*.{csv,json,png,svg}", "*.{csv,json,png,svg}"],
  browser: [],
};

/** Work kinds the diff implies, from the project's accepted `paths` (§4.2 step 1). Sorted, unique. */
export function impliedKinds(touched: string[], paths: ProfilePaths | undefined, docsDefault: string[]): WorkKind[] {
  const out = new Set<WorkKind>();
  const docs = paths && paths.docs.length > 0 ? paths.docs : docsDefault;
  const tests = paths?.tests ?? [];
  let code = false;
  let doc = false;
  for (const p of touched) {
    if (paths) {
      if (matchesAny(p, paths.ui)) out.add("ui");
      if (matchesAny(p, paths.migration)) out.add("migration");
      if (matchesAny(p, paths.contract)) out.add("contract");
    }
    if (matchesAny(p, docs)) doc = true;
    else if (!matchesAny(p, tests)) code = true;
  }
  if (code) out.add("feature");
  else if (doc) out.add("docs");
  return [...out].sort();
}

/** W5 §3.10: a revision check always runs `checks`, plus `migration` / `contract` when the diff touches those paths. */
function revisionEvidence(i: ProfileInput): RequiredKind[] {
  const req = new Set<RequiredKind>(["checks"]);
  const implied = impliedKinds(i.touched, i.policy?.paths, i.cfg.pathKinds.docs);
  if (implied.includes("migration")) req.add("migration");
  if (implied.includes("contract")) req.add("contract");
  return [...req].sort();
}

/** The evidence an order needs (§4.2). Sorted, unique. */
export function requiredEvidence(i: ProfileInput): RequiredKind[] {
  if (i.cell === true) return ["contract"];
  const r = baseEvidence(i);
  return i.leg === true && !r.includes("contract") ? [...r, "contract"].sort() as RequiredKind[] : r;
}

function baseEvidence(i: ProfileInput): RequiredKind[] {
  if (i.revision === true) return revisionEvidence(i);
  const declared: WorkKind =
    i.laneKind === "read-only" || i.laneKind === "ops" || i.laneKind === "test" ? "investigate" : i.workKind;
  // ADR-0121: the own deliverables of a kind beyond code (its documents, office files, data files) are proved by its own check, so they
  // imply nothing; any other path it touches (code) still adds that kind's evidence.
  const own = isBeyondCodeKind(declared) ? i.touched.filter((p) => !matchesAny(p, BEYOND_CODE_FILE_GLOBS[declared])) : i.touched;
  const implied = impliedKinds(own, i.policy?.paths, i.cfg.pathKinds.docs).filter((k) => !(isBeyondCodeKind(declared) && k === "docs"));
  const kinds = new Set<WorkKind>([declared, ...implied]);
  const req = new Set<RequiredKind>();
  for (const k of kinds) for (const r of BASE[k]) req.add(r);

  const noChange = i.claim === "no_change_needed";
  // Step 2: an empty change still runs the frozen checks. A success claim ("ready" or "no_change_needed") is
  // never proved by an empty diff alone (spec AC 1.2.4); only an investigate order has nothing to check.
  // Step 3: review only at or above the configured size, when enabled; a no_change_needed claim always gets one.
  const bigEnough = ORDER_SIZES.indexOf(i.size) >= ORDER_SIZES.indexOf(i.cfg.review.minSize);
  if (req.has("review") && !(i.cfg.review.enabled && bigEnough)) req.delete("review");
  if (noChange) req.add("review");
  // Step 4: held-out suite.
  const tests = i.policy?.paths.tests ?? [];
  if (i.policy?.heldOut && i.heldOutAvailable && i.touched.some((p) => !matchesAny(p, tests))) req.add("heldout");
  // W2 §3.10: only the declared (not lane-forced, not implied) kind `bug` adds the reproduction.
  if (i.bug === true && declared === "bug") req.add("reproduction");
  // W7 §8.5: `require` mode. An investigate order (read-only lane, nothing to commit) has no trailers to check.
  if (i.trailers === true && declared !== "investigate") req.add("trailers");
  // Step 5: required-auto acceptance items.
  if (i.autoItems > 0) req.add("acceptance");
  // ADR-0115 1.8: required-tester items, checked in the running app, when the tester is on.
  // ADR-0121: the items of a kind beyond code are checked by its own check (the render look), never by the running-app tester.
  if ((i.testerItems ?? 0) > 0 && (i.tester ?? i.cfg.tester.enabled) && !isBeyondCodeKind(declared)) req.add("tester");
  return [...req].sort();
}
