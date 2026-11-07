/**
 * Neo's commit trailers (ADR-0099, spec §8). T2 seeds the type the ledger's `run_commits` row stores; the pure
 * trailer set, lines, section and check land here in T9.
 */

import { msgRef } from "./trace";
import type { TrailersCfg } from "./history/defaults";
import { verifyModeFor, type VerifyCfg } from "./verify-cfg";

/** The trailer values of a commit as git parsed them (`git interpret-trailers --parse`): one list per key. */
export interface TrailerValues { trace: string[]; todo: string[]; order: string[]; plan: string[] }

/** `history.trailers.mode` (spec §2): `ask` = a section and a trailer finish, `require` = also W1 evidence `trailers`. */
export type TrailerMode = "off" | "ask" | "require";
export const TRAILER_MODES: readonly TrailerMode[] = ["off", "ask", "require"];

// ---- T9 (spec §3.4, §8.2-8.4): the pure part. Values come from the order, never from the worker. ----


/** The trailer keys: a commit format (like a column name), not config. */
export const TRAILER_KEYS = { trace: "Neo-Trace", todo: "Neo-Todo", order: "Neo-Order", plan: "Neo-Plan" } as const;

/** The values one order asks its commits to carry. `todo` and `order` are alternatives (todo wins). */
export interface TrailerSet { trace: string /* m-ref */; todo?: number; order?: string /* 8 hex */; plan: number | "none" }

/** Length of the order id prefix used by `Neo-Order`. */
const ORDER_HEX_LEN = 8;
/** Value used when the order has no thread to point at. */
const NO_VALUE = "none";

/** The set for an order (§8.2): trace = the thread's message ref; todo when there is one, else the order's first 8 hex. */
export function trailerSetFor(o: { threadId?: number; todoId?: number; orderId: string; planId?: number }): TrailerSet {
  const trace = o.threadId === undefined ? NO_VALUE : msgRef(o.threadId);
  const plan = o.planId === undefined ? NO_VALUE : o.planId;
  if (o.todoId !== undefined) return { trace, todo: o.todoId, plan };
  return { trace, order: o.orderId.slice(0, ORDER_HEX_LEN).toLowerCase(), plan };
}

/** The exact trailer lines, in the order git should read them. */
export function trailerLines(s: TrailerSet): string[] {
  const id = s.todo !== undefined ? `${TRAILER_KEYS.todo}: ${s.todo}` : `${TRAILER_KEYS.order}: ${s.order ?? ""}`;
  return [`${TRAILER_KEYS.trace}: ${s.trace}`, id, `${TRAILER_KEYS.plan}: ${s.plan}`];
}

/** `git commit`'s `--trailer` flags for the lines (the worker copies them, never edits them). */
function trailerFlags(s: TrailerSet): string {
  return trailerLines(s).map((l) => `--trailer "${l}"`).join(" ");
}

export const TRAILERS_START = "## Commit trailers (Neo)";
export const TRAILERS_END = "(end of Neo's commit trailers)";
const REQUIRE_SENTENCE = "Neo checks every commit of this run; a commit without them is not done.";

/** The per-order section appended after the brief (§8.3), for modes `ask` and `require`. */
export function trailersSection(s: TrailerSet, mode: Exclude<TrailerMode, "off">): string {
  return [
    TRAILERS_START,
    "End every commit message of this order with exactly these lines (git trailers, last paragraph):",
    ...trailerLines(s),
    `For example: git commit -m "<message>" ${trailerFlags(s)}`,
    ...(mode === "require" ? [REQUIRE_SENTENCE] : []),
    TRAILERS_END,
  ].join("\n");
}

export type TrailerVerdict = "ok" | "carried" | "missing";

const ONE_REF = /^(m[0-9a-z]+|none)$/; // "none": an order with no thread (trailerSetFor)
const ONE_ID = /^\d+$/;
const ONE_ORDER = /^[0-9a-f]{8}$/;
const ONE_PLAN = /^(\d+|none)$/;

/** The only value of a key, or undefined when it has none or more than one. */
const single = (v: string[]): string | undefined => (v.length === 1 ? v[0]!.trim() : undefined);

/** Classify one commit's parsed trailers against the expected set (§8.4). */
function verdictOf(t: TrailerValues, expect: TrailerSet): TrailerVerdict {
  const trace = single(t.trace);
  const plan = single(t.plan);
  const todo = single(t.todo);
  const order = single(t.order);
  const [traceLine, idLine, planLine] = trailerLines(expect).map((l) => l.slice(l.indexOf(":") + 1).trim());
  // Exactly one identity key may be present, with one value.
  const hasTodo = t.todo.length > 0;
  const hasOrder = t.order.length > 0;
  if (trace === undefined || plan === undefined || hasTodo === hasOrder) return "missing";
  const idOk = hasTodo ? todo !== undefined && ONE_ID.test(todo) : order !== undefined && ONE_ORDER.test(order);
  if (!ONE_REF.test(trace) || !ONE_PLAN.test(plan) || !idOk) return "missing";
  const sameKind = expect.todo !== undefined ? hasTodo : hasOrder;
  const id = hasTodo ? todo : order;
  return trace === traceLine && plan === planLine && sameKind && id === idLine ? "ok" : "carried";
}

/**
 * Check the run's own commits (the caller leaves out merges and commits a remote branch holds).
 * ok = the exact set; carried = a full, well-formed set naming other Neo work (accepted); missing = anything else.
 */
export function checkTrailers(
  commits: Array<{ sha: string; trailers: TrailerValues }>,
  expect: TrailerSet,
): { ok: string[]; carried: string[]; missing: string[] } {
  const out = { ok: [] as string[], carried: [] as string[], missing: [] as string[] };
  for (const c of commits) out[verdictOf(c.trailers, expect)].push(c.sha);
  return out;
}

const SHA_SHORT = 7;

/** The one follow-up that asks the worker to amend its local commits (§8.4). */
export function trailerFinishBrief(missing: string[], s: TrailerSet, startSha: string): string {
  return [
    `These commits of yours lack Neo's trailers: ${missing.map((m) => m.slice(0, SHA_SHORT)).join(", ")}. They are local and not pushed. Amend only these commits so each`,
    "message ends with exactly:",
    ...trailerLines(s),
    "Change nothing else (no file, no other commit). For example, when all of the run's commits need them and there is no",
    `merge: git rebase --exec 'git commit --amend --no-edit ${trailerFlags(s)}' ${startSha}`,
    "Then end.",
  ].join("\n");
}

/** The trailer mode of one project: its own entry wins over the global mode (the one resolver dispatch and run commits share). */
export function trailerModeFor(cfg: Readonly<TrailersCfg>, project: string): TrailerMode {
  return cfg.projects[project] ?? cfg.mode;
}

/** Wildcard name for the global defaults when no project is named (spec §8.5). */
export const ALL_PROJECTS = "*";

/** Projects whose trailer mode is `require` while verification is `off` (spec §8.5): they behave as `ask`; boot warns. */
export function requireWithoutVerify(trailers: Readonly<TrailersCfg>, verify: VerifyCfg): string[] {
  const named = [...new Set([...Object.keys(trailers.projects), ...Object.keys(verify.projects)])].sort();
  const hits = named.filter((p) => trailerModeFor(trailers, p) === "require" && verifyModeFor(verify, p) === "off");
  return trailers.mode === "require" && verify.mode === "off" ? [ALL_PROJECTS, ...hits] : hits;
}
