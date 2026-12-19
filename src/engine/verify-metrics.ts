// Tokens per verified-solved task (WCCA W1, ADR-0085, spec §6.9).
//
// A task is a todo. The cohort is the orders with a todo id that were CREATED in [since, until).
// Tokens per order = the outcome's tokens + the tokens of its verifications (reviewer, diagnosis).
// Token rule: `totalTokens` (input + output + cache read + cache creation), the same sum
// `tools/metrics-snapshot.ts` uses, so the two reports agree.
import { ltrIsolate } from "./bidi";
import { basename } from "node:path";
import type { Ledger } from "./ledger";
import { verifyModeFor, type VerifyCfg } from "./verify-cfg";
import { totalTokens, type RunTokens } from "./session-runner";

export interface Cohort { folder?: string; since: number; until: number }
export interface VerifiedStats {
  todos: number; solved: number; unreported: number; claimMismatch: number; orders: number;
  totalTokens: number;
  tokensPerSolved: number | null;
  solvedOnlyTokensPerSolved: number | null;
  /** Orders counted from `outcomes.tokens` (no journal rows) while other orders in the cohort come from the journal.
   *  Written only when > 0. A cohort with no journal rows at all is the old figure and reports none (spec A.14). */
  uncorrected?: number;
  /** Distinct tasks without any verdict across all attempts in this cohort. Omitted at zero. */
  withoutVerdict?: number;
}

const SOLVED = new Set(["ready", "no_change_needed"]);

/** The shared token total (input + output + cache read + cache creation, spec §6.9). */
const sum = (t: RunTokens | undefined): number => totalTokens(t);

/** The reads the stats need: the ledger, or the read-only metrics tool's thin handle on the same SQL. `orderTokens`
 *  (the spend journal's sum for an order, reviews included) is optional: without it every order is counted as before. */
export type VerifiedReader = Pick<Ledger, "verifiedRows" | "verificationsForOrder"> & Partial<Pick<Ledger, "orderTokens">>;

export function verifiedStats(ledger: VerifiedReader, c: Cohort): VerifiedStats {
  // An order ends after it is created, so `endedAt >= since` holds for every cohort order; the
  // upper bound is open and the creation time is filtered here.
  const rows = ledger
    .verifiedRows({ ...(c.folder !== undefined ? { folder: c.folder } : {}), since: c.since, until: Number.MAX_SAFE_INTEGER })
    .filter((r) => r.todoId !== undefined && r.createdAt >= c.since && r.createdAt < c.until);

  const tokensByTodo = new Map<number, number>();
  const solved = new Set<number>();
  const withVerdict = new Set<number>();
  const unreportedTodos = new Set<number>();
  const todos = new Set<number>();
  let claimMismatch = 0;
  let totalTokens = 0;
  let journalOrders = 0;
  let rawOrders = 0;

  for (const r of rows) {
    const todo = r.todoId!;
    todos.add(todo);
    // An order with journal rows takes its tokens from the journal. Its reviews are booked there under the reviewed
    // order's id (`ReviewInput.orderId`); a verification run that carries no order label is not in it. Any other
    // order keeps the outcome's tokens plus its verifications'.
    const booked = ledger.orderTokens?.(r.orderId);
    if (booked) journalOrders++;
    else rawOrders++;
    const t = booked ? sum(booked) : sum(r.tokens) + ledger.verificationsForOrder(r.orderId).reduce((a, v) => a + sum(v.tokens), 0);
    totalTokens += t;
    tokensByTodo.set(todo, (tokensByTodo.get(todo) ?? 0) + t);
    if (r.verdict) withVerdict.add(todo);
    if (r.verdict && SOLVED.has(r.verdict)) solved.add(todo);
    if (r.verdict === "unreported") unreportedTodos.add(todo);
    if (r.claimStatus && r.verdict && r.claimStatus !== r.verdict) claimMismatch++;
  }

  // Unreported counts as unsolved: a todo later solved on a retry is not unreported.
  let unreported = 0;
  for (const todo of unreportedTodos) if (!solved.has(todo)) unreported++;
  let solvedTokens = 0;
  for (const todo of solved) solvedTokens += tokensByTodo.get(todo) ?? 0;

  return {
    ...(todos.size > withVerdict.size ? { withoutVerdict: todos.size - withVerdict.size } : {}),
    todos: todos.size, solved: solved.size, unreported, claimMismatch, orders: rows.length, totalTokens,
    tokensPerSolved: solved.size ? totalTokens / solved.size : null,
    solvedOnlyTokensPerSolved: solved.size ? solvedTokens / solved.size : null,
    ...(journalOrders > 0 && rawOrders > 0 ? { uncorrected: rawOrders } : {}),
  };
}

// Numbers stay left-to-right inside RTL text: wrap each in an LTR isolate.
const ltr = ltrIsolate;
const tok = (n: number | null): string => (n === null ? "n/a" : ltr(Math.round(n)));

export function verifiedLine(s: VerifiedStats): string {
  return [
    `verified ${ltr(`${s.solved}/${s.todos}`)}`,
    `${tok(s.tokensPerSolved)} tokens per solved`,
    `${tok(s.solvedOnlyTokensPerSolved)} solved-only`,
    ...(s.withoutVerdict ? [`${ltr(s.withoutVerdict)} without verdict`] : []),
    `${ltr(s.unreported)} unreported`,
    `${ltr(s.claimMismatch)} claim mismatches`,
    ...(s.uncorrected ? [`${ltr(s.uncorrected)} uncorrected`] : []),
  ].join(" · ");
}

/** The window `/usage` and the project dashboard report (spec §6.9: the last 7 days). */
export const VERIFIED_WINDOW_DAYS = 7;

/**
 * One `<project>: verified …` line per project that has todo orders in the window and verification on
 * (mode not `off`). The project name is the folder's last segment, as everywhere a folder is shown. `under` adds one
 * indented line under a project's line (the scorecard, ADR-0115); it returns nothing to add none.
 */
export function verifiedProjectLines(ledger: Ledger, cfg: VerifyCfg, now: number, days: number = VERIFIED_WINDOW_DAYS, under?: (folder: string) => string | undefined): string[] {
  const since = now - days * 86_400_000;
  const folders = new Set(ledger.verifiedRows({ since, until: Number.MAX_SAFE_INTEGER }).filter((r) => r.todoId !== undefined && r.createdAt >= since && r.createdAt < now + 1).map((r) => r.folder));
  const lines: string[] = [];
  for (const folder of [...folders].sort()) {
    const project = basename(folder);
    if (verifyModeFor(cfg, project) === "off") continue;
    lines.push(`${project}: ${verifiedLine(verifiedStats(ledger, { folder, since, until: now + 1 }))}`);
    const extra = under?.(folder);
    if (extra) lines.push(`  ${extra}`);
  }
  return lines;
}
