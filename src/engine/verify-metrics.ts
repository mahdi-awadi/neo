// Tokens per verified-solved task (WCCA W1, ADR-0085, spec §6.9).
//
// A task is a todo. The cohort is the orders with a todo id that were CREATED in [since, until).
// Tokens per order = the outcome's tokens + the tokens of its verifications (reviewer, diagnosis).
// Token rule: `totalTokens` (input + output + cache read + cache creation), the same sum
// `tools/metrics-snapshot.ts` uses, so the two reports agree.
import type { Ledger } from "./ledger";
import { totalTokens, type RunTokens } from "./session-runner";

export interface Cohort { folder?: string; since: number; until: number }
export interface VerifiedStats {
  todos: number; solved: number; unreported: number; claimMismatch: number; orders: number;
  totalTokens: number;
  tokensPerSolved: number | null;
  solvedOnlyTokensPerSolved: number | null;
}

const SOLVED = new Set(["ready", "no_change_needed"]);

/** The shared token total (input + output + cache read + cache creation, spec §6.9). */
const sum = (t: RunTokens | undefined): number => totalTokens(t);

export function verifiedStats(ledger: Ledger, c: Cohort): VerifiedStats {
  // An order ends after it is created, so `endedAt >= since` holds for every cohort order; the
  // upper bound is open and the creation time is filtered here.
  const rows = ledger
    .verifiedRows({ ...(c.folder !== undefined ? { folder: c.folder } : {}), since: c.since, until: Number.MAX_SAFE_INTEGER })
    .filter((r) => r.todoId !== undefined && r.createdAt >= c.since && r.createdAt < c.until);

  const tokensByTodo = new Map<number, number>();
  const solved = new Set<number>();
  const unreportedTodos = new Set<number>();
  const todos = new Set<number>();
  let claimMismatch = 0;
  let totalTokens = 0;

  for (const r of rows) {
    const todo = r.todoId!;
    todos.add(todo);
    const t = sum(r.tokens) + ledger.verificationsForOrder(r.orderId).reduce((a, v) => a + sum(v.tokens), 0);
    totalTokens += t;
    tokensByTodo.set(todo, (tokensByTodo.get(todo) ?? 0) + t);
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
    todos: todos.size, solved: solved.size, unreported, claimMismatch, orders: rows.length, totalTokens,
    tokensPerSolved: solved.size ? totalTokens / solved.size : null,
    solvedOnlyTokensPerSolved: solved.size ? solvedTokens / solved.size : null,
  };
}

// Numbers stay left-to-right inside RTL text: wrap each in an LTR isolate.
const ltr = (s: string | number): string => `⁦${s}⁩`;
const tok = (n: number | null): string => (n === null ? "n/a" : ltr(Math.round(n)));

export function verifiedLine(s: VerifiedStats): string {
  return [
    `verified ${ltr(`${s.solved}/${s.todos}`)}`,
    `${tok(s.tokensPerSolved)} tokens per solved`,
    `${tok(s.solvedOnlyTokensPerSolved)} solved-only`,
    `${ltr(s.unreported)} unreported`,
    `${ltr(s.claimMismatch)} claim mismatches`,
  ].join(" · ");
}
