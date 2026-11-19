// Plan v2 Q.4 (ADR-0120 amendment 3): the daemon's side of best of N. With `bestOfN.enabled` off the daemon passes no
// seam at all; on, the seam reads the facts known before launch from the live config and the P0 pace signal. Also the
// measured facts of one ended attempt (`attemptFactsFor`) and the changed-lines count read from a numstat.
import { describe, expect, test } from "bun:test";
import { approvedPlanPaths, bestOfNQueueDeps, planNamedPaths } from "../src/engine/best-of-n-boot";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewHash } from "../src/engine/plans";
import type { PlanRow } from "../src/engine/ledger";
import { attemptFactsFor, changedLinesOf } from "../src/engine/best-of-n-queue";
import { DEFAULT_BEST_OF_N } from "../src/engine/best-of-n";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { TodoRow } from "../src/engine/ledger";
import type { TodoEnd } from "../src/engine/dispatch";

const todo = (over: Partial<TodoRow> = {}): TodoRow => ({ id: 5, project: "p", folder: "/p", size: "big", planId: 7, ...over } as TodoRow);
const cfgOf = (over: Record<string, unknown> = {}) => ({
  bestOfN: { ...DEFAULT_BEST_OF_N, enabled: true }, verify: { ...DEFAULT_VERIFY_CFG, mode: "enforce" as const }, parallelSlots: { p: 2 }, ...over,
});

describe("Q.4 daemon seam", () => {
  test("off (the default, or no section): the daemon passes nothing, and no fact is read", () => {
    let reads = 0;
    const pace = () => { reads++; return undefined; };
    expect(bestOfNQueueDeps({ cfg: () => cfgOf({ bestOfN: DEFAULT_BEST_OF_N }), pace, now: () => 1 })).toEqual({});
    expect(bestOfNQueueDeps({ cfg: () => cfgOf({ bestOfN: undefined }), pace, now: () => 1 })).toEqual({});
    expect(Object.hasOwn(bestOfNQueueDeps({ cfg: () => cfgOf({ bestOfN: DEFAULT_BEST_OF_N }), pace, now: () => 1 }), "bestOfN")).toBe(false);
    expect(reads).toBe(0);
  });

  test("on: the facts come from the live config, the size-up rule and the pace signal", () => {
    const seen: number[] = [];
    const d = bestOfNQueueDeps({ cfg: () => cfgOf(), pace: () => ({ paceAllowsBackground: (now) => { seen.push(now); return { ok: true, reason: "on pace" }; } }), now: () => 42 });
    const seam = d.bestOfN!()!;
    expect(seam.cfg.enabled).toBe(true);
    const up = { from: "standard" as const, to: "big" as const, rule: "auth", at: 1 };
    expect(seam.facts(todo({ sizeUp: up }))).toEqual({ size: "big", verifyMode: "enforce", riskHits: ["auth"], pace: { ok: true, reason: "on pace" }, configuredSlots: 2 });
    expect(seen).toEqual([42]);
    // No size-up and no plan-path reader: no risk hit, so the plan runs it once.
    expect(seam.facts(todo())?.riskHits).toEqual([]);
    // A project with no `parallelSlots` entry has one slot, as W8's admission reads it.
    expect(seam.facts(todo({ project: "other", sizeUp: up }))?.configuredSlots).toBe(1);
    // No changed-lines reader unless the daemon composed W8.
    expect(seam.changedLines).toBeUndefined();
  });

  test("on at boot, off later (a live config change): the seam reads as absent; unknown pace stays unknown", () => {
    let c = cfgOf();
    const d = bestOfNQueueDeps({ cfg: () => c, pace: () => undefined, now: () => 1 });
    expect(d.bestOfN!()!.facts(todo())?.pace).toBeUndefined();
    c = cfgOf({ bestOfN: DEFAULT_BEST_OF_N });
    expect(d.bestOfN!()).toBeUndefined();
  });

  test("a fact that throws reaches the queue's fault guard (which runs the order once and reports it)", () => {
    const d = bestOfNQueueDeps({ cfg: () => cfgOf(), pace: () => ({ paceAllowsBackground: () => { throw Error("journal"); } }), now: () => 1 });
    expect(() => d.bestOfN!()!.facts(todo())).toThrow("journal");
  });
});

describe("Q.4 risk hits from the approved plan's paths", () => {
  test("the paths a plan names in backticks; commands, globs, URLs, absolute and parent paths are not paths", () => {
    const md = "**Files:** modify `src/auth/login.ts`, `./db/migrations/0042_wallet.sql`, `package.json`; run `bun test`;\n"
      + "see `/etc/passwd`, `../x.ts`, `**/*.ts`, `https://a.b/c.ts`, `src/auth/login.ts` again, `README`";
    expect(planNamedPaths(md)).toEqual(["src/auth/login.ts", "db/migrations/0042_wallet.sql", "package.json"]);
  });

  test("read only from an approved (or executing) plan whose file still has the approved hash", () => {
    const folder = mkdtempSync(join(tmpdir(), "bon-plan-"));
    const md = "# Plan\n- [ ] edit `src/auth/session.ts`\n- [ ] add `db/migrations/0001_x.sql`\n";
    writeFileSync(join(folder, "plan.md"), md.replace("[ ]", "[x]"));
    const plan = (over: Partial<PlanRow> = {}) => ({ id: 7, folder, path: "plan.md", status: "approved", sha256: reviewHash(md), ...over } as PlanRow);
    const read = (p: PlanRow | undefined, planId: number | undefined = 7) => approvedPlanPaths({ planById: (id) => (id === p?.id ? p : undefined) }, { planId }, 1_000_000);
    // A ticked step does not change the reviewed hash.
    expect(read(plan())).toEqual(["src/auth/session.ts", "db/migrations/0001_x.sql"]);
    expect(read(plan({ status: "executing" }))).toHaveLength(2);
    for (const status of ["draft", "sent", "done", "abandoned"] as const) expect(read(plan({ status }))).toEqual([]);
    expect(read(plan({ sha256: "0".repeat(64) }))).toEqual([]);
    expect(read(plan({ path: "gone.md" }))).toEqual([]);
    expect(approvedPlanPaths({ planById: () => plan() }, { planId: undefined }, 1_000_000)).toEqual([]);
    expect(approvedPlanPaths({ planById: () => plan() }, { planId: 7 }, 10)).toEqual([]);
  });

  test("the seam passes the plan's paths to the risk rules, and the W8 changed-lines reader when given", async () => {
    const changedLines = async () => 12;
    const d = bestOfNQueueDeps({ cfg: () => cfgOf(), pace: () => undefined, now: () => 1,
      planPaths: (t) => (t.planId === 7 ? ["src/auth/session.ts", "db/migrations/0001_x.sql"] : []), changedLines });
    const seam = d.bestOfN!()!;
    expect(seam.facts(todo())?.riskHits).toEqual(["auth", "migration"]);
    expect(seam.facts(todo({ planId: undefined }))?.riskHits).toEqual([]);
    expect(seam.changedLines).toBe(changedLines);
  });
});

describe("Q.4 measured attempt facts", () => {
  const ledger = (o: { verdict?: "ready" | "failed"; vid?: number; result?: "pass" | "fail"; tokens?: boolean; kept?: Array<"blocker" | "major" | "minor"> } = {}) => ({
    orderFacts: () => ({ ...(o.verdict ? { verdict: o.verdict } : {}), ...(o.vid !== undefined ? { verificationId: o.vid } : {}) }),
    verificationById: (id: number) => (id === o.vid && o.result ? { result: o.result } : undefined),
    openFindings: () => (o.kept ?? []).map((severity) => ({ kept: true, severity })).concat([{ kept: false, severity: "blocker" }]),
    orderTokens: () => (o.tokens ? { input: 100, output: 20, cacheRead: 0, cacheCreation: 0 } : undefined),
  }) as never;
  const end = (ok: boolean): TodoEnd => ({ ok } as TodoEnd);

  test("no end, or no order: crashed, nothing measured", () => {
    expect(attemptFactsFor(ledger(), 2, "o", undefined)).toEqual({ attempt: 2, ended: "crashed", kept: { blocker: 0, major: 0 }, costUsd: 0 });
    expect(attemptFactsFor(ledger(), 2, undefined, end(true), 9)).toEqual({ attempt: 2, ended: "crashed", kept: { blocker: 0, major: 0 }, costUsd: 0 });
  });

  test("the recorded verdict, its verification, the kept findings only, tokens and the measured changed lines", () => {
    const f = attemptFactsFor(ledger({ verdict: "ready", vid: 3, result: "pass", tokens: true, kept: ["blocker", "major", "major", "minor"] }), 1, "o", end(true), 17);
    expect(f).toMatchObject({ attempt: 1, ended: "ok", verdict: "ready", verification: "pass", kept: { blocker: 1, major: 2 }, changedLines: 17 });
    expect(f.tokens).toBeGreaterThan(0);
  });

  test("not measured is absent, never 0", () => {
    const f = attemptFactsFor(ledger(), 1, "o", end(false), undefined);
    expect(f.ended).toBe("failed");
    expect("changedLines" in f).toBe(false);
    expect("tokens" in f).toBe(false);
    expect("verification" in f).toBe(false);
  });
});

describe("Q.4 changed lines from a numstat", () => {
  test("added plus deleted over every path; a rename counts once; binary rows add 0; the summary is ignored", () => {
    const out = "3\t1\tsrc/a.ts\0" + "10\t0\tnew.ts\0" + "2\t2\t\0old.ts\0moved.ts\0" + "-\t-\tlogo.png\0" + " create mode 100644 new.ts\n";
    expect(changedLinesOf(out)).toBe(3 + 1 + 10 + 4);
  });
  test("no change is 0", () => {
    expect(changedLinesOf("")).toBe(0);
  });
});
