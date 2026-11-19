// Plan v2 Q.4 (ADR-0120): best of N for hard orders only. Who may run N attempts (a big order that hits a risk rule,
// verify enforce, the week on pace, W8 able to place N worktrees), which attempt is kept (the verdict, then the
// reviewer's kept findings, a tie to attempt 1), and the wait for a sibling that ends by itself or alerts once.
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_BEST_OF_N, bestOfNPlan, pickAttempt, riskHitsBeforeLaunch, runBestOfN, type AttemptFacts, type BestOfNCfg,
} from "../src/engine/best-of-n";
import { compileSizeRules, DEFAULT_SIZES_CFG } from "../src/engine/order-size";
import { readProofCfg } from "../src/engine/proof-cfg";

const ON: BestOfNCfg = { ...DEFAULT_BEST_OF_N, enabled: true };
const facts = (over: Partial<Parameters<typeof bestOfNPlan>[1]> = {}): Parameters<typeof bestOfNPlan>[1] => ({
  size: "big", verifyMode: "enforce", riskHits: ["auth"], pace: { ok: true, reason: "on pace" }, slots: { configured: 2, placeable: 2 }, ...over,
});

describe("Q.4 who may run N attempts", () => {
  test("defaults: off, n = 2, the vote's risk rules", () => {
    expect(DEFAULT_BEST_OF_N).toEqual({ enabled: false, n: 2, rules: ["auth", "money", "migration"], siblingWaitMs: 7_200_000 });
    expect(readProofCfg({}).bestOfN).toEqual(DEFAULT_BEST_OF_N);
    const warns: string[] = [];
    expect(readProofCfg({ bestOfN: { enabled: true, n: 1 } }, (m) => warns.push(m)).bestOfN).toEqual({ ...DEFAULT_BEST_OF_N, enabled: true });
    expect(warns[0]).toContain("bestOfN.n");
  });

  test("on, big, risky, enforce, on pace and two worktrees placeable: n = 2", () => {
    expect(bestOfNPlan(ON, facts())).toEqual({ n: 2, reason: "risk rule auth" });
  });

  test("every missing fact fails closed to one attempt, with the reason", () => {
    expect(bestOfNPlan(DEFAULT_BEST_OF_N, facts())).toEqual({ n: 1, reason: "best of N is off" });
    expect(bestOfNPlan(ON, facts({ size: "standard" })).n).toBe(1);
    expect(bestOfNPlan(ON, facts({ riskHits: [] })).reason).toBe("no risk rule hit");
    expect(bestOfNPlan(ON, facts({ riskHits: ["docs"] })).reason).toBe("no risk rule hit");
    expect(bestOfNPlan(ON, facts({ verifyMode: "observe" })).reason).toBe("verify is not enforce");
    expect(bestOfNPlan(ON, facts({ pace: undefined })).reason).toBe("the weekly pace is unknown");
    expect(bestOfNPlan(ON, facts({ pace: { ok: false, reason: "ahead of pace" } })).reason).toBe("not on pace: ahead of pace");
    expect(bestOfNPlan(ON, facts({ slots: { configured: 1, placeable: 1 } })).reason).toBe("W8 cannot place 2 worktrees");
    expect(bestOfNPlan(ON, facts({ slots: { configured: 2, placeable: 1 } })).reason).toBe("W8 cannot place 2 worktrees");
  });

  test("risk is read before launch: the order's size-up rule, or a path its plan names", () => {
    const rules = compileSizeRules(DEFAULT_SIZES_CFG, "proj", []);
    expect(riskHitsBeforeLaunch({ sizeUp: { from: "standard", to: "big", rule: "auth", at: 1 } }, [], rules, ON.rules)).toEqual(["auth"]);
    expect(riskHitsBeforeLaunch({}, ["db/migrations/0042_add_index.sql"], rules, ON.rules)).toEqual(["migration"]);
    expect(riskHitsBeforeLaunch({ sizeUp: { from: "standard", to: "big", rule: "files", at: 1 } }, ["README.md"], rules, ON.rules)).toEqual([]);
  });
});

const att = (attempt: number, over: Partial<AttemptFacts> = {}): AttemptFacts => ({
  attempt, ended: "ok", verdict: "ready", verification: "pass", kept: { blocker: 0, major: 0 }, costUsd: 1, ...over,
});

describe("Q.4 which attempt is kept", () => {
  test("a verified attempt beats one that is not", () => {
    expect(pickAttempt([att(1, { verdict: "failed", verification: "fail" }), att(2)])).toMatchObject({ winner: 2, discard: [1] });
  });
  test("between verified attempts: fewer kept blockers, then fewer majors", () => {
    expect(pickAttempt([att(1, { kept: { blocker: 1, major: 0 } }), att(2, { kept: { blocker: 0, major: 3 } })]).winner).toBe(2);
    expect(pickAttempt([att(1, { kept: { blocker: 0, major: 2 } }), att(2, { kept: { blocker: 0, major: 1 } })]).winner).toBe(2);
  });
  test("a tie goes to attempt 1", () => {
    expect(pickAttempt([att(1), att(2)])).toEqual({ winner: 1, discard: [2], reason: "both verified with the same findings: attempt 1 is kept" });
  });
  test("ADR-0120 amendment: same findings, then fewer measured tokens, then fewer changed lines, then attempt 1", () => {
    expect(pickAttempt([att(1, { tokens: 900 }), att(2, { tokens: 400 })])).toEqual({ winner: 2, discard: [1], reason: "both verified with the same findings: attempt 2 used fewer tokens (400)" });
    expect(pickAttempt([att(1, { tokens: 400, changedLines: 80 }), att(2, { tokens: 400, changedLines: 30 })])).toEqual({ winner: 2, discard: [1], reason: "both verified with the same findings and tokens: attempt 2 changed fewer lines (30)" });
    // Findings still come first: fewer tokens never beats fewer blockers.
    expect(pickAttempt([att(1, { tokens: 9000 }), att(2, { tokens: 10, kept: { blocker: 1, major: 0 } })]).winner).toBe(1);
    // An unmeasured signal is skipped, never guessed: one side missing tokens falls to the next signal.
    expect(pickAttempt([att(1, { changedLines: 50 }), att(2, { tokens: 10, changedLines: 20 })]).winner).toBe(2);
    expect(pickAttempt([att(1, { tokens: 5 }), att(2, { tokens: 5 })]).winner).toBe(1);
  });
  test("none verified: an attempt that ran to its end beats one that crashed or was stopped", () => {
    expect(pickAttempt([att(1, { ended: "aborted", verdict: undefined }), att(2, { ended: "failed", verdict: "failed" })])).toMatchObject({ winner: 2, discard: [1] });
    expect(pickAttempt([att(1, { ended: "crashed" }), att(2, { ended: "ok", verdict: "failed", verification: "fail" })])).toMatchObject({ winner: 2 });
  });
  test("none verified: attempt 1's result stands (as today with one attempt)", () => {
    expect(pickAttempt([att(1, { ended: "failed", verdict: "failed" }), att(2, { ended: "crashed" })])).toEqual({ winner: 1, discard: [2], reason: "no attempt was verified: attempt 1's result stands" });
  });
});

describe("Q.4 the wait for a sibling ends by itself (plan v2 §3 rule 2)", () => {
  /** A controllable attempt: resolve, reject, or never settle. */
  function harness(n = 2, waitMs = 1000) {
    const settle: Array<{ ok: (f: AttemptFacts) => void; fail: (e: unknown) => void }> = [];
    const aborted: number[] = [];
    const kept: number[] = [];
    const discarded: number[] = [];
    const alerts: string[] = [];
    let timer: (() => void) | undefined;
    const run = runBestOfN(n, {
      start: (i) => ({
        done: new Promise<AttemptFacts>((ok, fail) => settle[i - 1] = { ok, fail }),
        abort: () => void aborted.push(i),
      }),
      keep: async (i) => void kept.push(i),
      discard: async (i) => void discarded.push(i),
      alert: (t) => void alerts.push(t),
    }, { ...ON, siblingWaitMs: waitMs }, { setTimer: (fn) => { timer = fn; return () => { timer = undefined; }; } });
    return { settle, aborted, kept, discarded, alerts, run, fire: () => timer?.() };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test("both end: the pick keeps one and discards the other", async () => {
    const h = harness();
    await tick();
    h.settle[0]!.ok(att(1, { kept: { blocker: 1, major: 0 } }));
    h.settle[1]!.ok(att(2));
    const r = await h.run;
    expect(r.winner).toBe(2);
    expect(h.kept).toEqual([2]);
    expect(h.discarded).toEqual([1]);
    expect(h.alerts).toEqual([]);
  });

  test("a sibling that crashes (throws) ends the wait: it counts as crashed", async () => {
    const h = harness();
    await tick();
    h.settle[1]!.fail(new Error("worker died"));
    h.settle[0]!.ok(att(1));
    const r = await h.run;
    expect(r.winner).toBe(1);
    expect(r.facts.find((f) => f.attempt === 2)!.ended).toBe("crashed");
    expect(h.discarded).toEqual([2]);
  });

  test("a sibling that never ends: after siblingWaitMs it is aborted and discarded, and ONE alert names the cause", async () => {
    const h = harness();
    await tick();
    h.settle[0]!.ok(att(1));
    await tick();
    h.fire();
    const r = await h.run;
    expect(r.winner).toBe(1);
    expect(h.aborted).toEqual([2]);
    expect(h.discarded).toEqual([2]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toContain("attempt 2 did not end within");
  });

  test("attempt 2 ends unverified, attempt 1 never ends: the stopped attempt 1 is never kept", async () => {
    const h = harness();
    await tick();
    h.settle[1]!.ok(att(2, { ended: "failed", verdict: "failed", verification: "fail" }));
    await tick();
    h.fire();
    const r = await h.run;
    expect(r.winner).toBe(2);
    expect(h.kept).toEqual([2]);
    expect(h.discarded).toEqual([1]);
  });

  test("a discard that fails is one alert, never a throw; the winner is still kept", async () => {
    const settle: Array<(f: AttemptFacts) => void> = [];
    const alerts: string[] = [];
    const kept: number[] = [];
    const run = runBestOfN(2, {
      start: (i) => ({ done: new Promise<AttemptFacts>((ok) => settle[i - 1] = ok), abort: () => {} }),
      keep: async (i) => void kept.push(i),
      discard: async () => { throw new Error("workspace busy"); },
      alert: (t) => void alerts.push(t),
    }, ON);
    await tick();
    settle[0]!(att(1)); settle[1]!(att(2, { verdict: "failed" }));
    expect((await run).winner).toBe(1);
    expect(kept).toEqual([1]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("workspace busy");
  });
});
