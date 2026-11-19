/**
 * Plan v2 Q.4 (ADR-0120): best of N for hard orders only. A big order that hits a risk rule (auth, money, migration)
 * may run N attempts, each in its own main worktree (W8); the engine verdict and the reviewer's kept findings pick
 * one, and the others are discarded. Three parts, all engine code with no model call:
 *
 * - `bestOfNPlan`: who may run N, from facts known before launch. Every missing fact fails closed to one attempt.
 * - `pickAttempt`: which attempt is kept. Verified first, then fewer kept blockers, then fewer majors, then fewer
 *   measured tokens, then fewer measured changed lines; a tie goes to attempt 1 (ADR-0120 amendment). When none is verified, the first attempt that ran to its end stands (as today with one attempt); a
 *   crashed or stopped attempt is kept only when no attempt ended.
 * - `runBestOfN`: starts the attempts, waits for them, keeps the pick, discards the rest through the caller's seam
 *   (W8's own settle path; no new delete code here). The wait for a sibling ends by itself: an attempt that throws
 *   counts as crashed, and one still running `siblingWaitMs` after the first ended is aborted and discarded with ONE
 *   alert that names the cause and the action (plan v2 §3 rule 2).
 *
 * The todo queue runs it (`todo-queue.ts` `forkBestOfN`/`runGroup`, ADR-0120 amendment 2). The daemon passes the
 * queue's `bestOfN` seam when the knob is on (`best-of-n-boot.ts`, amendment 3), but it does not attach W8 workspace
 * resources, so no order is placed in a worktree and every order still runs once.
 */
import type { OrderSize, SizeRules, SizeUp } from "./order-size";
import { riskRulesHit } from "./order-size";
import type { OrderVerdict, VerificationResult } from "./verdict";
import type { VerifyMode } from "./verify-cfg";

export interface BestOfNCfg {
  enabled: boolean;
  /** Attempts per eligible order (at least 2). */
  n: number;
  /** The order-size rule names that make an order hard (the review vote's names). */
  rules: string[];
  /** How long the run waits for a sibling after the first attempt ended (ms, at least 1000). */
  siblingWaitMs: number;
}
export const DEFAULT_BEST_OF_N: BestOfNCfg = { enabled: false, n: 2, rules: ["auth", "money", "migration"], siblingWaitMs: 7_200_000 };

export interface BestOfNFacts {
  size: OrderSize;
  verifyMode: VerifyMode;
  /** Risk rule names hit before launch (`riskHitsBeforeLaunch`). */
  riskHits: string[];
  /** P0's `paceSignal.paceAllowsBackground(now)`; absent = unknown. */
  pace: { ok: boolean; reason: string } | undefined;
  /** W8: the project's configured main slots and how many worktrees placement could give now. */
  slots: { configured: number; placeable: number };
}

/** How many attempts an order runs, and why. Pure. */
export function bestOfNPlan(cfg: BestOfNCfg, f: BestOfNFacts): { n: number; reason: string } {
  const one = (reason: string) => ({ n: 1, reason });
  if (!cfg.enabled) return one("best of N is off");
  if (f.size !== "big") return one("not a big order");
  const hit = f.riskHits.filter((r) => cfg.rules.includes(r));
  if (hit.length === 0) return one("no risk rule hit");
  if (f.verifyMode !== "enforce") return one("verify is not enforce");
  if (!f.pace) return one("the weekly pace is unknown");
  if (!f.pace.ok) return one(`not on pace: ${f.pace.reason}`);
  if (f.slots.configured < cfg.n || f.slots.placeable < cfg.n) return one(`W8 cannot place ${cfg.n} worktrees`);
  return { n: cfg.n, reason: `risk rule ${hit.join(", ")}` };
}

/** The risk rules an order hits before it runs: the rule that moved it up (its size-up), and the rules the paths its
 *  approved plan names hit. Never the end-of-run diff (that is known only after both attempts ran). Pure. */
export function riskHitsBeforeLaunch(todo: { sizeUp?: SizeUp }, planPaths: string[], rules: SizeRules, names: string[]): string[] {
  const hit = new Set(riskRulesHit(planPaths, rules, names));
  if (todo.sizeUp && names.includes(todo.sizeUp.rule)) hit.add(todo.sizeUp.rule);
  return names.filter((n) => hit.has(n));
}

export interface AttemptFacts {
  attempt: number;
  ended: "ok" | "failed" | "crashed" | "aborted";
  verdict?: OrderVerdict;
  verification?: VerificationResult;
  /** The reviewer's kept findings at the attempt's head. */
  kept: { blocker: number; major: number };
  costUsd: number;
  /** Measured tokens the attempt's order spent (the spend journal); absent = not measured. */
  tokens?: number;
  /** Measured lines the attempt changed (added + deleted) against its base; absent = not measured. */
  changedLines?: number;
}

const verified = (a: AttemptFacts): boolean => a.ended === "ok" && a.verdict === "ready" && a.verification === "pass";

/** The attempt to keep, the ones to discard, and why. Pure. */
export function pickAttempt(all: AttemptFacts[]): { winner: number; discard: number[]; reason: string } {
  const byNo = [...all].sort((a, b) => a.attempt - b.attempt);
  const good = byNo.filter(verified);
  const others = (w: number) => byNo.map((a) => a.attempt).filter((n) => n !== w);
  if (good.length === 0) {
    // An attempt that ran to its end (ok or failed) beats one that crashed or was stopped; then the lowest number.
    const w = (byNo.find((a) => a.ended === "ok" || a.ended === "failed") ?? byNo[0])?.attempt ?? 1;
    return { winner: w, discard: others(w), reason: `no attempt was verified: attempt ${w}'s result stands` };
  }
  const findings = (a: AttemptFacts, b: AttemptFacts): number => a.kept.blocker - b.kept.blocker || a.kept.major - b.kept.major;
  // ADR-0120 amendment: the measured tie-breaks. A signal decides only when both attempts measured it.
  const measured = (k: "tokens" | "changedLines") => (a: AttemptFacts, b: AttemptFacts): number =>
    a[k] !== undefined && b[k] !== undefined ? a[k]! - b[k]! : 0;
  const order = [findings, measured("tokens"), measured("changedLines")];
  const cmp = (a: AttemptFacts, b: AttemptFacts): number => { for (const f of order) { const d = f(a, b); if (d) return d; } return a.attempt - b.attempt; };
  const ranked = [...good].sort(cmp), best = ranked[0]!, next = ranked[1];
  const by = next ? order.findIndex((f) => f(best, next) !== 0) : -1;
  const reason = good.length === 1
    ? `only attempt ${best.attempt} was verified`
    : by === 0 ? `attempt ${best.attempt} was verified with fewer review findings (${best.kept.blocker} blockers, ${best.kept.major} majors)`
      : by === 1 ? `both verified with the same findings: attempt ${best.attempt} used fewer tokens (${best.tokens})`
        : by === 2 ? `both verified with the same findings and tokens: attempt ${best.attempt} changed fewer lines (${best.changedLines})`
          : `both verified with the same findings: attempt ${best.attempt} is kept`;
  return { winner: best.attempt, discard: others(best.attempt), reason };
}

export interface AttemptRunner {
  /** Launch attempt `i` (1-based) in its own main worktree. `done` resolves when its run and verification end. */
  start(i: number): { done: Promise<AttemptFacts>; abort(): void };
  /** Settle the kept attempt's workspace as today's single attempt would. */
  keep(i: number): Promise<void>;
  /** Settle a discarded attempt's workspace through W8's own settle path (nothing is merged). */
  discard(i: number): Promise<void>;
  /** One operator alert (the cause and the action). */
  alert(text: string): void;
}

/** Run `n` attempts and keep one. Never throws for an attempt or a discard; a keep failure propagates. */
export async function runBestOfN(
  n: number, r: AttemptRunner, cfg: Pick<BestOfNCfg, "siblingWaitMs">,
  t: { setTimer?: (fn: () => void, ms: number) => () => void } = {},
): Promise<{ winner: number; reason: string; facts: AttemptFacts[] }> {
  const setTimer = t.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); return () => clearTimeout(h); });
  const runs = Array.from({ length: n }, (_, k) => ({ i: k + 1, ...r.start(k + 1) }));
  const facts = new Map<number, AttemptFacts>();
  const none = (i: number, ended: AttemptFacts["ended"]): AttemptFacts => ({ attempt: i, ended, kept: { blocker: 0, major: 0 }, costUsd: 0 });
  await new Promise<void>((allDone) => {
    let cancel: (() => void) | undefined;
    const finish = (i: number, f: AttemptFacts): void => {
      if (facts.has(i)) return;
      facts.set(i, f);
      if (facts.size === n) { cancel?.(); allDone(); return; }
      if (!cancel) {
        cancel = setTimer(() => {
          for (const x of runs) {
            if (facts.has(x.i)) continue;
            try { x.abort(); } catch { /* an abort that throws still ends the wait */ }
            facts.set(x.i, none(x.i, "aborted"));
            r.alert(`best of ${n}: attempt ${x.i} did not end within ${Math.round(cfg.siblingWaitMs / 60_000)} min after attempt ${i}; it was stopped and discarded. Check its worktree if it was doing real work.`);
          }
          allDone();
        }, cfg.siblingWaitMs);
      }
    };
    for (const x of runs) x.done.then((f) => finish(x.i, { ...f, attempt: x.i }), () => finish(x.i, none(x.i, "crashed")));
  });
  const all = [...facts.values()];
  const pick = pickAttempt(all);
  await r.keep(pick.winner);
  for (const i of pick.discard) {
    try { await r.discard(i); } catch (e) { r.alert(`best of ${n}: attempt ${i} could not be discarded (${e instanceof Error ? e.message : String(e)}); its worktree is kept for you to remove.`); }
  }
  return { winner: pick.winner, reason: pick.reason, facts: all.sort((a, b) => a.attempt - b.attempt) };
}
