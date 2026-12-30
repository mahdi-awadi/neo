// WCCA W4 T25 (AC R.6, the boot halves of A.11, C.10 and D.2): the daemon's efficiency wiring, with fakes. The full
// daemon is never started; the boot module is called the way the daemon calls it, and daemon.ts is read for what it wires.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMeter } from "../src/engine/budget";
import { SPEND_DEFAULTS, type SpendCfg, type TranscriptsCfg } from "../src/engine/efficiency-cfg";
import { bootArchive, bootReplay, bootSpend, createDailyPrune, harnessCfgHash, SPEND_SINCE_KEY, taskFactsOf } from "../src/engine/efficiency-boot";
import { openLedger } from "../src/engine/ledger";
import { createReplayRunner, replayDispatcher } from "../src/engine/replay-runner";
import { configureRateLimitSamples, configureSpend, rateLimitSampleSink, spendSink } from "../src/engine/spend-book";
import type { RateLimitInfo } from "../src/engine/usage";
import { readTranscriptsCfg, readReplayCfg } from "../src/engine/efficiency-cfg";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const T0 = Date.UTC(2026, 10, 7, 10, 0, 0);

afterEach(() => {
  configureSpend(undefined);
  configureRateLimitSamples(undefined);
});

const BASE_CFG = { budgetWindowUsd: 10, subscriptionInteractiveReservePct: 0.2, budgetWindowMs: 3_600_000 };

function fakeUsage(limits: RateLimitInfo[] = []) {
  const seeded: RateLimitInfo[][] = [];
  return { seeded, usage: { seed: (s: RateLimitInfo[]) => void seeded.push(s), rateLimits: () => limits } };
}

describe("boot: the spend book, the journal meter and the seeded limits", () => {
  test("the sink is configured and the meter is the journal meter (it reads the journal, has no note)", () => {
    const ledger = openLedger(":memory:");
    const { usage } = fakeUsage();
    const out = bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG, spend: { ...SPEND_DEFAULTS } }), now: () => T0 });
    expect(spendSink()).toBe(out.book);
    expect("note" in out.meter).toBe(false);
    expect(typeof out.meter.hold).toBe("function");
    expect(out.meter.allowance()).toBe(8);
    expect(out.meter.spent(T0)).toBe(0); // the empty journal
    expect(out.meter.shouldThrottleBackground(T0)).toBe(false);
  });

  test("the meter reads the journal: spend booked there is spent here, and a read failure holds background work", () => {
    const rows = { usd: 9 };
    const ledger = { ...openLedger(":memory:"), costUsdIn: () => rows.usd } as never;
    const { usage } = fakeUsage();
    const out = bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 });
    expect(out.meter.spent(T0)).toBe(9);
    expect(out.meter.shouldThrottleBackground(T0)).toBe(true); // over the $8 allowance
    const broken = { ...openLedger(":memory:"), costUsdIn: () => { throw new Error("db"); } } as never;
    const b = bootSpend({ ledger: broken, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 });
    expect(b.meter.shouldThrottleBackground(T0)).toBe(true); // fail closed
  });

  test("the window guard follows the live config", () => {
    const ledger = openLedger(":memory:");
    const limits: RateLimitInfo[] = [{ status: "allowed", rateLimitType: "five_hour", utilization: 0.95, resetsAt: T0 / 1000 + 3600 }];
    const { usage } = fakeUsage(limits);
    let spend: SpendCfg = { ...SPEND_DEFAULTS, windowGuard: "off" };
    const out = bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG, spend }), now: () => T0 });
    expect(out.meter.shouldThrottleBackground(T0)).toBe(false);
    spend = { ...SPEND_DEFAULTS, windowGuard: "enforce" };
    expect(out.meter.shouldThrottleBackground(T0)).toBe(true);
    spend = { ...SPEND_DEFAULTS, windowGuard: "observe" };
    expect(out.meter.shouldThrottleBackground(T0)).toBe(false);
    expect(ledger.countEvents({ kind: "window_guard_would_hold", since: 0 })).toBe(1); // observe records once
  });

  test("the limits are seeded from the persisted samples", () => {
    const sample: RateLimitInfo = { status: "allowed", rateLimitType: "seven_day", utilization: 0.4, resetsAt: T0 / 1000 + 86_400 };
    const ledger = { ...openLedger(":memory:"), latestRateLimitSamples: () => [sample] } as never;
    const { usage, seeded } = fakeUsage();
    bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 });
    expect(seeded).toEqual([[sample], []]); // then the newest shares (ADR-0113 §5): none in an empty ledger
  });

  test("the first journal boot is remembered and kept", () => {
    const ledger = openLedger(":memory:");
    const { usage } = fakeUsage();
    expect(bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 }).since).toBe(T0);
    expect(ledger.getMeta(SPEND_SINCE_KEY)?.value).toBe(T0);
    expect(bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 + 5 }).since).toBe(T0);
  });
});

describe("boot: replay", () => {
  test("a running replay row becomes unavailable and the replay root is swept", () => {
    const ledger = openLedger(":memory:");
    const id = ledger.startReplayRun({ batch: "b", cohort: "c", todoId: 1, harnessSha: "s", harnessCfg: "h", startedAt: T0 - 1000 });
    const swept: Array<readonly string[]> = [];
    const cut = bootReplay({ ledger, now: () => T0, worktreeRoot: "/tmp/neo-replay-x", sweep: (r) => void swept.push(r) });
    expect(cut).toBe(1);
    const run = ledger.replayRuns("c").find((r) => r.id === id)!;
    expect(run.state).toBe("unavailable");
    expect(swept).toEqual([["/tmp/neo-replay-x"]]);
  });

  test("W4 review 13: a cut replay's replay/* branches go in the boot sweep, other branches stay", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const { mkdtempSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "neo-boot-replay-"));
    const sh = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" }).stdout.trim();
    sh("init", "-q", "-b", "main");
    sh("config", "user.email", "t@t");
    sh("config", "user.name", "t");
    writeFileSync(join(dir, "a"), "a");
    sh("add", ".");
    sh("commit", "-qm", "i");
    sh("branch", "replay/b-1");
    sh("branch", "keep/me");
    const ledger = openLedger(":memory:");
    ledger.putReplayEntry({
      cohort: "c", todoId: 1, label: "bug", project: "p", folder: dir, workKind: "bug", size: "big", brief: "b", baseSha: "x", policyHash: "h", verifyMode: "off",
      recorded: { verdict: "ready", tokens: 1, tokensSource: "journal", interventions: 0, minutes: 1, orderIds: [] }, addedAt: 1,
    } as never);
    bootReplay({ ledger, now: () => T0, worktreeRoot: "/tmp/neo-replay-x", sweep: () => {} });
    expect(sh("branch", "--list", "replay/*")).toBe("");
    expect(sh("branch", "--list", "keep/*")).toContain("keep/me");
  });

  test("a failing sweep never stops the boot", () => {
    const ledger = openLedger(":memory:");
    expect(bootReplay({ ledger, now: () => T0, worktreeRoot: "/x", sweep: () => { throw new Error("git"); } })).toBe(0);
  });
});

describe("pruning runs once per local day", () => {
  function archiveFake(keepDays: number) {
    const calls: number[] = [];
    const cfg: TranscriptsCfg = { ...readTranscriptsCfg(undefined, "/neo").cfg, archive: { enabled: true, dir: "/a", keepDays } };
    const archive = bootArchive({
      ledger: { archivesBefore: (at: number) => (calls.push(at), []), insertArchive: () => 1, updateArchive: () => {}, recordEvent: () => 0 } as never,
      transcripts: () => cfg, now: () => 0, facts: () => ({ dirty: 0, dirtySample: [], openDecisions: 0 }),
    });
    return { archive, calls };
  }

  test("archives and (with keepDays) spend rows are pruned on the first call of a day, not on the next", () => {
    const { archive, calls } = archiveFake(30);
    let now = T0;
    const spendCuts: number[] = [];
    const prune = createDailyPrune({ now: () => now, archive: { ...archive, now: () => now }, ledger: { pruneSpend: (b: number) => (spendCuts.push(b), 0) }, spend: () => ({ ...SPEND_DEFAULTS, keepDays: 14 }) });
    expect(prune()).toBe(true);
    expect(prune()).toBe(false);
    now = T0 + 3_600_000; // the same local day
    expect(prune()).toBe(false);
    expect(calls).toHaveLength(1);
    expect(spendCuts).toEqual([T0 - 14 * 86_400_000]);
    now = T0 + 2 * 86_400_000; // two days later
    expect(prune()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(spendCuts).toHaveLength(2);
  });

  test("spend.keepDays 0 keeps every row", () => {
    const { archive } = archiveFake(30);
    const spendCuts: number[] = [];
    createDailyPrune({ now: () => T0, archive, ledger: { pruneSpend: (b: number) => (spendCuts.push(b), 0) }, spend: () => ({ ...SPEND_DEFAULTS, keepDays: 0 }) })();
    expect(spendCuts).toEqual([]);
  });

  test("a failing prune is contained and still spends the day", () => {
    const { archive } = archiveFake(30);
    let n = 0;
    const prune = createDailyPrune({ now: () => T0, archive, ledger: { pruneSpend: () => { n++; throw new Error("disk"); } }, spend: () => ({ ...SPEND_DEFAULTS, keepDays: 3 }) });
    expect(prune()).toBe(true);
    expect(prune()).toBe(false);
    expect(n).toBe(1);
  });
});

describe("task facts and the harness hash", () => {
  test("facts come from bounded reads; a failed read is left out", () => {
    const tc = readTranscriptsCfg({ factsDirtySample: 2 }, "/neo").cfg;
    const run = (_f: string, a: string[]) => {
      if (a[0] === "status") return " M a.ts\n M b.ts\n?? c.ts\n";
      if (a[0] === "rev-parse" && a[1] === "HEAD") return "0123456789abcdef0123\n";
      return undefined; // the branch read fails
    };
    const ledger = {
      openPlans: () => [{ path: "docs/plan.md", stepsDone: 2, stepsTotal: 5 }],
      openDecisionsFor: () => [{}, {}],
    } as never;
    const f = taskFactsOf({ ledger, transcripts: () => tc, verifyMode: () => "enforce", run })({ sessionId: "s", folder: "/p", project: "p", todoId: 9, source: "dispatch" });
    expect(f).toEqual({ head: "0123456789ab", dirty: 3, dirtySample: ["a.ts", "b.ts"], plan: { path: "docs/plan.md", done: 2, total: 5 }, todoId: 9, openDecisions: 2, verifyMode: "enforce" });
  });

  test("the harness hash covers the harness sections and nothing else", () => {
    const a = harnessCfgHash({ models: { m: 1 }, port: 1 });
    expect(harnessCfgHash({ models: { m: 1 }, port: 2 })).toBe(a);
    expect(harnessCfgHash({ models: { m: 2 }, port: 1 })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the replay runner", () => {
  function runnerWith(over: Partial<Parameters<typeof createReplayRunner>[0]> = {}) {
    const lines: string[] = [];
    const ledger = {
      replayEntries: () => [{ todoId: 1, label: "bug" }],
      orderTokens: () => undefined,
    } as never;
    const r = createReplayRunner({
      ledger, dispatchDeps: () => ({ ledger: {} }) as never, cfg: () => readReplayCfg({ enabled: true, worktreeRoot: "/tmp/r" }), harness: () => ({ sha: "s", cfgHash: "h" }),
      now: () => T0, heldByReserve: () => false, holdPollMs: () => 1, announce: (l) => void lines.push(l), report: () => {}, sleep: async () => {}, ...over,
    });
    return { r, lines };
  }

  test("off: refused with the reason; and the command's enabled reads the config", () => {
    const { r } = runnerWith({ cfg: () => readReplayCfg({ enabled: false, worktreeRoot: "/tmp/r" }) });
    expect(r.enabled()).toBe(false);
    expect(r.run("c")).toEqual({ refused: "replay is off (set replay.enabled)" });
  });

  test("an empty cohort is refused; with no batch running stop says false", () => {
    const { r } = runnerWith({ ledger: { replayEntries: () => [], orderTokens: () => undefined } as never });
    expect(r.run("c")).toEqual({ refused: 'no entries in cohort "c"' });
    expect(r.stop()).toBe(false);
  });

  test("one batch at a time, stop is accepted, and the end is announced", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const started: string[] = [];
    const dispatch = (async (_p: string, _b: string, _d: unknown, _c: number, o: { hooks: { onLaunched: (id: string, m: string) => void; onEnd: (e: unknown) => void } }) => {
      started.push("go");
      o.hooks.onLaunched("o1", "run");
      void gate.then(() => o.hooks.onEnd({ orderId: "o1", ok: true, summary: "", verdict: { verdict: "ready", reason: "" } }));
      return "started";
    }) as never;
    const entryRow = {
      cohort: "c", todoId: 1, label: "bug", project: "p", folder: "/p", workKind: "bug", size: "standard", brief: "fix", baseSha: "abc", policyHash: "ph",
      verifyMode: "enforce", addedAt: 0, recorded: { verdict: "ready", tokens: 10, tokensSource: "journal", interventions: 0, minutes: 1, orderIds: ["x"] },
    };
    const ended: unknown[] = [];
    const ledger = {
      replayEntries: () => [entryRow],
      orderTokens: () => ({ input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }),
      startReplayRun: () => 7,
      endReplayRun: (_id: number, e: unknown) => void ended.push(e),
    } as never;
    const { r, lines } = runnerWith({ ledger, dispatch });
    const first = r.run("c");
    expect("batch" in first).toBe(true);
    expect(r.run("c")).toEqual({ refused: "another replay batch is running" });
    expect(r.stop()).toBe(true);
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(started).toEqual(["go"]);
    expect(ended).toHaveLength(1);
    expect((ended[0] as { state: string; verdict: string }).verdict).toBe("ready");
    expect(lines.join("\n")).toContain("Replay c");
    expect(r.stop()).toBe(false); // finished
  });

  test("a refused launch is a failed run with the reason, never a pass", async () => {
    const dispatch = (async (_p: string, _b: string, _d: unknown, _c: number, o: { hooks: { onRefused: (r: string) => void } }) => {
      o.hooks.onRefused("replay_worktree");
      return "Not started";
    }) as never;
    const out = await replayDispatcher({
      ledger: { orderTokens: () => undefined } as never, dispatchDeps: () => ({ ledger: {} }) as never, cfg: () => readReplayCfg({ enabled: true, worktreeRoot: "/r" }), harness: () => ({ sha: "", cfgHash: "" }),
      now: () => T0, heldByReserve: () => false, holdPollMs: () => 1, announce: () => {}, report: () => {}, dispatch,
    })!({ project: "p", brief: "b", size: "standard", workKind: "bug", acceptance: [], todoId: 1, baseSha: "a", policyHash: "p", verifyMode: "enforce" } as never, { runId: 1, batch: "b" });
    expect(out).toEqual({
      state: "failed",
      detail: "not started: replay_worktree",
      usageReceipt: JSON.stringify({
        bookings: 0,
        tokenGaps: ["no provider usage receipt"],
        costGaps: ["no provider usage receipt"],
      }),
    });
  });
});

describe("daemon.ts wires it", () => {
  test("the journal meter replaces the in-memory meter, and nothing notes the meter any more", () => {
    expect(daemon).not.toContain("createMeter(");
    expect(daemon).not.toContain(".note?.(");
    expect(daemon).not.toContain("noteCost");
    expect(daemon).toMatch(/const spend = bootSpend\(\{ ledger, usage, cfg: \(\) => cfg, now: Date\.now \}\);\s+const meter = spend\.meter;/);
  });

  test("the remaining sessionContext call sites measure through the journal", () => {
    expect(daemon).not.toContain("sessionContext(");
    expect(daemon.match(/measureContext\(/g)?.length).toBe(2);
  });

  test("every loop start gets the spend book", () => {
    expect(daemon.match(/startScheduledLoop\(/g)?.length).toBe(3);
    expect(daemon.match(/spendBook: spend\.book/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("the surfaces and the run paths get the archive, the spend book and the replay runner", () => {
    expect(daemon).toMatch(/pr: prWiring, efficiency \}, bus\)/);
    expect(daemon).toContain("archive, spendBook: spend.book, contextCfg }, requestReload");
    expect(daemon).toMatch(/memory: memoryView, efficiency \}/);
    expect(daemon).toContain("createReplayRunner({");
  });

  test("the daily prune is a heartbeat step before the scheduler, and the docs gate keeps the ledger and cfg", () => {
    const step = daemon.indexOf('["efficiency.prune", () => void dailyPrune()]');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(daemon.indexOf('["scheduler"'));
    expect(daemon).toMatch(/configureLoopBuiltins\(\{\s+cfg: \(\) => cfg, ledger, now: Date\.now, todo, trace,/);
  });

  test("the in-memory meter stays only as the test double", () => {
    expect(createMeter({ windowBudgetUsd: 10, reservePct: 0.2 }).note).toBeDefined();
  });
});


describe("review follow-ups: boot wiring", () => {
  test("bootSpend sets the rate-limit sample sink: a sample becomes a rate_limit_sample event", () => {
    const ledger = openLedger(":memory:");
    const { usage } = fakeUsage();
    bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG }), now: () => T0 });
    const sink = rateLimitSampleSink();
    expect(sink).toBeDefined();
    sink!({ type: "five_hour", utilization: 0.5, resetsAt: null, status: "allowed" } as never);
    expect(ledger.countEvents({ kind: "rate_limit_sample", since: 0 })).toBe(1);
  });

  test("spend.sinkFailureHold sets the hold, and a failing booking holds background work through the meter", () => {
    const ledger = { ...openLedger(":memory:"), bookSpend: () => { throw new Error("db"); } } as never;
    const { usage } = fakeUsage();
    const out = bootSpend({ ledger, usage, cfg: () => ({ ...BASE_CFG, spend: { ...SPEND_DEFAULTS, sinkFailureHold: 2 } }), now: () => T0 });
    const input = { at: T0, provider: "claude", sessionId: "s", runKey: "r", seq: 1, first: false, labels: { source: "dispatch", workClass: "interactive" }, span: { streamed: undefined, apiCalls: 0, subagentCalls: 0 } } as never;
    out.book.book(input);
    expect(out.book.failing()).toBe(false); // 1 of 2
    expect(out.meter.shouldThrottleBackground(T0)).toBe(false);
    out.book.book(input);
    expect(out.book.failing()).toBe(true);
    expect(out.meter.shouldThrottleBackground(T0)).toBe(true);
  });

  test("daemon.ts records config refusals after the ledger opens and gives every loop call site the archive", () => {
    expect(daemon).toContain("recordConfigRefusals(cfg, ledger)");
    const sites = daemon.split("startScheduledLoop(").slice(1);
    expect(sites).toHaveLength(3);
    for (const site of sites) expect(site.slice(0, 900)).toMatch(/\barchive,/);
  });
});
