// ADR-0114 T12 (spec §9, G9): the nightly golden loop's gate, its budget, the rotation and the daemon wiring.
// An in-memory ledger; a fake runner records what the gate starts. daemon.ts is read as text for what it wires
// (the daemon-w4 pattern); the wiring builder is called the way the daemon calls it.
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { readFileSync } from "node:fs";
import { openLedger, type ReplayRun } from "../src/engine/ledger";
import { entryToGoldenRow, harnessKey, type GoldenEntry } from "../src/engine/golden";
import { readReplayCfg, type ReplayCfg } from "../src/engine/efficiency-cfg";
import { goldenBudget, goldenReplayGate, hermesBudget, hermesRaceGate, pickRotation, type GoldenGateDeps, type PaceSignal } from "../src/engine/golden-loop";
import { goldenRunnerWiring } from "../src/engine/golden-wiring";
import { configureLoopBuiltins, runGate } from "../src/engine/loop-gate";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { effectiveLoops, goldenLoopFor } from "../src/engine/loops";
import type { ReplayRunOpts } from "../src/engine/replay-runner";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const SHA = "a".repeat(40);
const CFG = "b".repeat(64);
const KEY = harnessKey(SHA, CFG);

afterEach(() => configureLoopBuiltins(undefined));

const gEntry = (todoId: number): GoldenEntry => ({
  cohort: "golden-v1", todoId, label: "bug", project: "p", folder: "/f", workKind: "bug", size: "standard", brief: "b", baseSha: "abc", headSha: "def",
  policyHash: "h", verifyMode: "observe", orderIds: ["o1"], how: "named",
  overlay: { key: `${todoId}-aaaaaaaaaaaa`, files: [{ path: "t.test.ts", sha256: "a".repeat(64), bytes: 1 }], deleted: [], run: ["t"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
});

const LOOP = effectiveLoops().find((l) => l.name === "golden-replay")!;
const on = (golden: Record<string, unknown> = {}, enabled = true): ReplayCfg =>
  readReplayCfg({ enabled, golden: { enabled: true, nightTokens: 1000, weekTokens: 5000, paceSource: "guard", ...golden } });

function world(o: { cfg?: ReplayCfg; spend?: (since: number) => number; pace?: PaceSignal; guardHeld?: boolean; entries?: number[] } = {}) {
  const ledger = openLedger(":memory:");
  for (const id of o.entries ?? [1, 2, 3, 4, 5]) ledger.putGoldenEntry(entryToGoldenRow(gEntry(id), 1));
  const started: Array<{ cohort: string; label?: string; opts?: ReplayRunOpts }> = [];
  const runner = { run: (cohort: string, label?: string, opts?: ReplayRunOpts) => (started.push({ cohort, ...(label ? { label } : {}), ...(opts ? { opts } : {}) }), { batch: "golden-v1-x" }) };
  const harnessAsked: Array<string | undefined> = [];
  const deps: GoldenGateDeps = {
    replay: () => o.cfg ?? on(),
    ledger: { goldenEntries: (c) => ledger.goldenEntries(c), replayRunsByHarness: (c) => ledger.replayRunsByHarness(c), replaySpendSince: o.spend ?? (() => 0) },
    runner: () => runner,
    harness: (c) => (harnessAsked.push(c), { sha: SHA, cfgHash: CFG }),
    ...(o.pace ? { pace: o.pace } : {}),
    guardHeld: () => o.guardHeld ?? false,
    now: () => T0,
  };
  return { ledger, deps, started, harnessAsked };
}
const LIVE = { observe: false, how: "scheduled" as const };

describe("the golden-replay gate (spec §9)", () => {
  test("gate holds when replay is off", async () => {
    const w = world({ cfg: on({}, false) });
    const g = await goldenReplayGate(LOOP, LIVE, w.deps);
    expect(g).toEqual({ fire: false, detail: expect.stringContaining("replay.enabled") });
    expect(w.started).toEqual([]);
  });

  test("… when golden is off", async () => {
    const w = world({ cfg: on({ enabled: false }) });
    const g = await goldenReplayGate(LOOP, LIVE, w.deps);
    expect(g).toEqual({ fire: false, detail: expect.stringContaining("replay.golden.enabled") });
    expect(w.started).toEqual([]);
  });

  test("… when a cap is 0", async () => {
    for (const caps of [{ nightTokens: 0 }, { weekTokens: 0 }]) {
      const w = world({ cfg: on(caps) });
      const g = await goldenReplayGate(LOOP, LIVE, w.deps);
      expect(g.fire).toBe(false);
      expect((g as { detail: string }).detail).toContain("cap");
      expect(w.started).toEqual([]);
    }
    expect(goldenBudget({ night: 0, week: 0 }, on({ nightTokens: 0 }).golden).ok).toBe(false);
  });

  test("… when the night or week cap is spent", async () => {
    const night = world({ spend: (since) => (since >= T0 - DAY ? 1000 : 0) });
    expect((await goldenReplayGate(LOOP, LIVE, night.deps)).fire).toBe(false);
    const week = world({ spend: (since) => (since >= T0 - DAY ? 0 : 5000) });
    const g = await goldenReplayGate(LOOP, LIVE, week.deps);
    expect(g.fire).toBe(false);
    expect((g as { detail: string }).detail).toContain("week");
    expect([...night.started, ...week.started]).toEqual([]);
    expect(goldenBudget({ night: 999, week: 4999 }, on().golden)).toEqual({ ok: true, reason: expect.any(String) });
  });

  test("… with no pace signal and paceSource pace", async () => {
    const w = world({ cfg: on({ paceSource: "pace" }) });
    const g = await goldenReplayGate(LOOP, LIVE, w.deps);
    expect(g).toEqual({ fire: false, detail: expect.stringContaining("no pace signal") });
    expect(w.started).toEqual([]);
    // A wired signal answers instead.
    const said: number[] = [];
    const p = world({ cfg: on({ paceSource: "pace" }), pace: { paceAllowsBackground: (now) => (said.push(now), { ok: false, reason: "weekly pace ahead" }) } });
    expect(await goldenReplayGate(LOOP, LIVE, p.deps)).toEqual({ fire: false, detail: expect.stringContaining("weekly pace ahead") });
    expect(said).toEqual([T0]);
  });

  test("uses the guard with paceSource guard", async () => {
    const held = world({ guardHeld: true });
    expect(await goldenReplayGate(LOOP, LIVE, held.deps)).toEqual({ fire: false, detail: expect.stringContaining("guard") });
    expect(held.started).toEqual([]);
    const free = world({ guardHeld: false });
    expect((await goldenReplayGate(LOOP, LIVE, free.deps)).fire).toBe(true);
  });

  test("pickRotation prefers fewest graded runs under the current harness", () => {
    const run = (id: number, todoId: number, o: Partial<ReplayRun> = {}): ReplayRun => ({
      id, batch: "b", cohort: "golden-v1", todoId, harnessSha: SHA, harnessCfg: CFG, state: "done", startedAt: id * 10, grade: "pass", ...o,
    });
    const entries = [1, 2, 3, 4].map(gEntry);
    const runs = [
      run(1, 1), run(2, 1), // todo 1: 2 graded
      run(3, 2), // todo 2: 1 graded, last at 30
      run(4, 3), // todo 3: 1 graded, last at 40
      run(5, 4, { harnessSha: "c".repeat(40) }), run(6, 4, { grade: undefined }), // todo 4: none under KEY graded
    ];
    expect(pickRotation(entries, runs, KEY, 3)).toEqual([4, 2, 3]);
    // Ties on count and time fall back to todo id; an unavailable grade counts as graded (as in the report).
    expect(pickRotation([gEntry(9), gEntry(7)], [], KEY, 2)).toEqual([7, 9]);
    expect(pickRotation([gEntry(1), gEntry(2)], [run(1, 1, { grade: "unavailable" })], KEY, 1)).toEqual([2]);
  });

  test("fires with only and repeat 3", async () => {
    const w = world();
    const g = await goldenReplayGate(LOOP, LIVE, w.deps);
    expect(g).toEqual({ fire: true, context: "golden batch golden-v1-x: 4 entries × 3 runs" });
    expect(w.started).toHaveLength(1);
    const s = w.started[0]!;
    expect(s.cohort).toBe("golden-v1");
    expect(s.label).toBeUndefined();
    expect(s.opts!.only).toEqual([1, 2, 3, 4]);
    expect(s.opts!.repeat).toBe(3);
    expect(s.opts!.candidate).toBeUndefined();
    expect(s.opts!.allowNext!()).toEqual({ ok: true, reason: expect.any(String) });
  });

  test("allowNext asks pace and budget again; a candidate is passed and picks its own harness", async () => {
    let spent = 0;
    const w = world({ cfg: on({ candidate: "lean" }), spend: () => spent });
    expect((await goldenReplayGate(LOOP, LIVE, w.deps)).fire).toBe(true);
    expect(w.harnessAsked).toEqual(["lean"]);
    expect(w.started[0]!.opts!.candidate).toBe("lean");
    spent = 1000;
    expect(w.started[0]!.opts!.allowNext!().ok).toBe(false);
  });

  test("an observe fire starts nothing and reports the plan", async () => {
    const w = world();
    const g = await goldenReplayGate(LOOP, { observe: true, how: "scheduled" }, w.deps);
    expect(g.fire).toBe(true);
    const text = (g as { context: string }).context;
    expect(text).toContain("observe");
    expect(text).toContain("4 entries × 3 runs");
    expect(text).toContain("#1");
    expect(w.started).toEqual([]);
  });

  test("a refused batch and an unknown candidate do not fire", async () => {
    const w = world();
    w.deps.runner = () => ({ run: () => ({ refused: "another replay batch is running" }) });
    expect(await goldenReplayGate(LOOP, LIVE, w.deps)).toEqual({ fire: false, detail: expect.stringContaining("another replay batch") });
    const c = world({ cfg: on({ candidate: "nope" }) });
    c.deps.harness = () => ({ error: 'unknown candidate "nope"' });
    const g = await goldenReplayGate(LOOP, LIVE, c.deps);
    expect(g).toEqual({ fire: false, error: true, detail: expect.stringContaining("unknown candidate") });
    expect(c.started).toEqual([]);
  });

  test("the built-in is reached through runGate; unwired it is a gate error", async () => {
    const ledger = openLedger(":memory:");
    expect(await runGate(LOOP, LIVE, { loops: DEFAULT_LOOPS_CFG })).toEqual({ fire: false, error: true, detail: expect.stringContaining("golden-replay") });
    const w = world();
    configureLoopBuiltins({ cfg: () => ({}) as never, ledger, now: () => T0, golden: w.deps });
    expect((await runGate(LOOP, LIVE, { loops: DEFAULT_LOOPS_CFG })).fire).toBe(true);
  });
});

describe("the loop's cron and the daemon wiring", () => {
  test("the cron comes from replay.golden.cron", () => {
    expect(goldenLoopFor(LOOP, readReplayCfg({ golden: { cron: "5 1 * * *" } })).trigger).toEqual({ kind: "cron", expr: "5 1 * * *" });
    expect(goldenLoopFor(LOOP, undefined)).toBe(LOOP);
    const other = effectiveLoops().find((l) => l.name === "docs-audit")!;
    expect(goldenLoopFor(other, readReplayCfg({}))).toBe(other);
    expect(daemon).toMatch(/goldenLoopFor\(/);
  });

  test("the wiring builds golden deps from the frozen base policy and a candidate from applyCandidate", () => {
    const ledger = openLedger(":memory:");
    const base = { replay: { candidates: { lean: { models: { worker: "x" } }, bad: { budget: 1 } } }, models: { worker: "y" } };
    const built: Array<Record<string, unknown>> = [];
    const w = goldenRunnerWiring({
      cfg: () => base as never,
      replay: () => readReplayCfg({ worktreeRoot: "/tmp/neo-rr", golden: { projectChecks: false } }),
      ledger,
      verify: { cfg: () => ({ ...DEFAULT_VERIFY_CFG, heldOut: { root: "/tmp/ho" }, gitTimeoutMs: 1, gitMaxBytes: 1 }), modeFor: (p) => (p === "p" ? "enforce" : "off") },
      memoryDir: (f) => `${f}-mem`,
      dispatchDepsFor: (cfg) => (built.push(cfg as never), { tag: "deps" }) as never,
      harnessSha: () => SHA, home: "/h",
    });
    expect(w.golden.verifyMode("p")).toBe("enforce");
    // Neo's own golden run is fenced from the held-out store exactly like the baseline (a fair race, 19 Nov).
    expect(w.golden.fence!(gEntry(1))).toEqual(["/f-mem", "/tmp/ho"]);
    const g = w.golden.gradeDeps(gEntry(1));
    expect(g.gradeRoot).toBe("/tmp/neo-rr/golden-grade");
    expect(g.overlayRoot).toBe("/tmp/ho");
    expect(g.policy).toBeUndefined(); // no stored body for hash "h": grades unavailable, never a guess
    expect(g.projectChecks).toBe(false);
    const c = w.forCandidate("lean");
    if ("error" in c) throw new Error(c.error);
    c.dispatchDeps();
    expect((built[0]!.models as { worker: string }).worker).toBe("x");
    expect(c.harness().sha).toBe(SHA);
    expect(c.harness().cfgHash).toHaveLength(64);
    expect(w.forCandidate("nope")).toEqual({ error: expect.stringContaining("unknown candidate") });
    expect(w.forCandidate("bad")).toEqual({ error: expect.stringContaining("not a harness section") });
  });

  test("solo mode refuses both direct baselines before probing or running, even for a previously admitted batch", async () => {
    const base = { solo: { enabled: false }, workers: {}, workerEnv: {}, replay: { candidates: { lean: { models: { worker: "x" } } } } };
    const probes: string[] = [];
    const w = goldenRunnerWiring({
      cfg: () => base as never,
      replay: () => readReplayCfg({ hermes: { enabled: true, weekTokens: 10, models: { sonnet: "claude-sonnet-4-6", opus: "claude-opus-4-6" } } }),
      ledger: openLedger(":memory:"),
      verify: { cfg: () => ({ heldOut: { root: "/tmp/ho" } }) as never, modeFor: () => "observe" },
      memoryDir: () => undefined, dispatchDepsFor: () => ({}) as never, harnessSha: () => SHA, home: "/h",
      claudeCodeSeams: {
        version: () => (probes.push("version"), "2.1.328"),
        sandboxMissing: () => (probes.push("sandbox"), base.solo.enabled ? "no external processes" : undefined),
      },
      hermesSeams: {
        apiKey: () => (probes.push("key"), "fixture"),
        image: () => (probes.push("image"), { id: `sha256:${"e".repeat(64)}`, version: "0.23.2" }),
        run: async () => (probes.push("run"), { state: "failed", detail: "unexpected launch" }),
      },
    });
    const baselines = [w.claudeCode, w.hermes];
    for (const b of baselines) expect(b.harness()).toHaveProperty("sha");
    expect(probes).toEqual(["sandbox", "version", "key", "image"]);
    probes.length = 0;
    base.solo.enabled = true;
    for (const b of baselines) {
      expect(b.harness()).toEqual({ error: expect.stringContaining("solo") });
      const outcome = await b.run(gEntry(1), { path: "/unused", branch: "test", fence: [] }, { runId: 1, batch: "test" });
      expect(outcome).toEqual({ state: "failed", detail: expect.stringMatching(/^not started: .*solo/) });
    }
    expect(probes).toEqual([]);
    expect(w.forCandidate("lean")).toHaveProperty("dispatchDeps");
  });

  test("the wiring builds the claude-code baseline: CLI version, Neo's model per size, the overlay root fenced, spend booked", async () => {
    const ledger = openLedger(":memory:");
    const base = { workers: {}, workerEnv: {}, models: { default: "claude-sonnet-4-6" }, replay: {} };
    let missing: string | undefined = "bwrap and socat not installed";
    let version: string | undefined = "2.1.328 (Claude Code)";
    const w = goldenRunnerWiring({
      cfg: () => base as never,
      replay: () => readReplayCfg({ worktreeRoot: "/tmp/neo-rr", claudeCode: { cli: "/bin/false" } }),
      ledger,
      verify: { cfg: () => ({ ...DEFAULT_VERIFY_CFG, heldOut: { root: "/tmp/ho" }, gitTimeoutMs: 1, gitMaxBytes: 1 }), modeFor: () => "observe" },
      memoryDir: () => undefined,
      dispatchDepsFor: () => ({}) as never,
      harnessSha: () => SHA,
      home: "/home/op",
      claudeCodeSeams: { version: () => version, sandboxMissing: () => missing },
    });
    expect(w.claudeCode.harness()).toEqual({ error: expect.stringContaining("bwrap") });
    missing = undefined;
    const h = w.claudeCode.harness();
    if ("error" in h) throw new Error(h.error);
    expect(h.sha).toBe("cc-2_1_328");
    expect(h.cfgHash).toHaveLength(64);
    version = undefined;
    expect(w.claudeCode.harness()).toEqual({ error: expect.stringContaining("version") });
    expect(w.forCandidate("claude-code")).toEqual({ error: expect.stringContaining("reserved") });
  });

  test("the claude-code model follows Neo's dispatch profile; a Codex worker SDK has none", () => {
    const ledger = openLedger(":memory:");
    const mk = (cfg: Record<string, unknown>) => goldenRunnerWiring({
      cfg: () => cfg as never, replay: () => readReplayCfg({}), ledger,
      verify: { cfg: () => ({ heldOut: { root: "/tmp/ho" } }) as never, modeFor: () => "observe" },
      memoryDir: () => undefined, dispatchDepsFor: () => ({}) as never, harnessSha: () => SHA, home: "/h",
      claudeCodeSeams: { version: () => "2.1.328", sandboxMissing: () => undefined },
    });
    const sized = { workers: { dispatch: { bySize: { big: { model: "claude-opus-4-6", effort: "max" } } } }, workerEnv: {}, models: { default: "claude-sonnet-4-6" } };
    const m = mk(sized).claudeCodeModel;
    expect(m("big")).toEqual({ model: "claude-opus-4-6", effort: "max" });
    expect(m("quick")).toMatchObject({ effort: "medium" });
    const codex = mk({ ...sized, providers: { ownWork: "codex" } }).claudeCode.harness();
    expect(codex).toEqual({ error: expect.stringContaining("Claude model") });
  });

  test("daemon.ts passes golden and forCandidate to the runner, wires the gate and sweeps both clone folders at boot", () => {
    expect(daemon).toMatch(/goldenRunnerWiring\(/);
    const runner = daemon.slice(daemon.indexOf("createReplayRunner({"));
    const block = runner.slice(0, runner.indexOf("});"));
    expect(block).toMatch(/golden: goldenWiring\.golden/);
    expect(block).toMatch(/forCandidate: goldenWiring\.forCandidate/);
    expect(block).toMatch(/claudeCode: goldenWiring\.claudeCode/);
    // The nightly gate keys the baseline like the runner does.
    expect(daemon).toMatch(/candidate === CLAUDE_CODE_HARNESS/);
    expect(daemon).toMatch(/sweepSealedClones\(join\(replayCfg\(\)\.worktreeRoot, "golden"\)/);
    expect(daemon).toMatch(/sweepSealedClones\(join\(replayCfg\(\)\.worktreeRoot, "golden-grade"\)/);
    expect(daemon).toMatch(/heldByReserve\("background", meter\) \|\| cooldown\.activeAt/);
    expect(daemon).toMatch(/pace: spend\.paceSignal/);
  });
});

describe("the weekly Hermes race (ADR-0123)", () => {
  const HLOOP = effectiveLoops().find((l) => l.name === "hermes-race")!;
  const HSHA = "hermes-0_23_2";
  const hon = (hermes: Record<string, unknown> = {}): ReplayCfg =>
    readReplayCfg({ enabled: true, golden: { enabled: true, entriesPerNight: 2, runsPerEntry: 3 }, hermes: { enabled: true, weekTokens: 1000, ...hermes } });
  function hworld(cfg: ReplayCfg, harness: () => { sha: string; cfgHash: string } | { error: string } = () => ({ sha: HSHA, cfgHash: CFG })) {
    const w = world({ cfg });
    w.deps.harness = (c) => (w.harnessAsked.push(c), harness());
    return w;
  }
  const spendRun = (w: ReturnType<typeof world>, sha: string, at: number, tokens: number) => {
    const id = w.ledger.startReplayRun({ batch: "b", cohort: "golden-v1", todoId: 1, label: "bug", harnessSha: sha, harnessCfg: CFG, startedAt: at });
    w.ledger.endReplayRun(id, { state: "unavailable", tokens, endedAt: at });
  };

  test("a built-in loop, off and observed by default, weekly cron from replay.hermes.cron", () => {
    expect(HLOOP).toMatchObject({ enabledByDefault: false, observe: true, gate: { kind: "builtin", name: "hermes-race" }, trigger: { kind: "cron", expr: "45 3 * * 0" } });
    expect(goldenLoopFor(HLOOP, readReplayCfg({ hermes: { cron: "0 4 * * 6" } })).trigger).toEqual({ kind: "cron", expr: "0 4 * * 6" });
  });

  test("off unless replay, golden and hermes are all on; a zero cap holds", async () => {
    expect(await hermesRaceGate(HLOOP, LIVE, hworld(readReplayCfg({ enabled: true, golden: { enabled: true } })).deps)).toEqual({ fire: false, detail: expect.stringContaining("replay.hermes.enabled") });
    expect(await hermesRaceGate(HLOOP, LIVE, hworld(hon({ weekTokens: 0 })).deps)).toEqual({ fire: false, detail: expect.stringContaining("held: the Hermes week cap is 0") });
  });

  test("a harness refusal (no key) is a quiet skip that names the reason", async () => {
    const w = hworld(hon(), () => ({ error: "unavailable: NEO_CLAUDE_API_KEY is not set" }));
    expect(await hermesRaceGate(HLOOP, LIVE, w.deps)).toEqual({ fire: false, detail: "hermes race: unavailable: NEO_CLAUDE_API_KEY is not set" });
    expect(w.started).toEqual([]);
  });

  test("starts one batch under the reserved candidate, the cap asked again before each run; only hermes runs count", async () => {
    const w = hworld(hon());
    spendRun(w, "cc-2_1_328", T0 - DAY, 5000); // the baseline's spend is not Hermes's
    spendRun(w, HSHA, T0 - 8 * DAY, 5000); // older than a week
    spendRun(w, HSHA, T0 - DAY, 400);
    const g = await hermesRaceGate(HLOOP, LIVE, w.deps);
    expect(g).toEqual({ fire: true, context: expect.stringContaining("Hermes race batch") });
    expect(w.harnessAsked).toEqual(["hermes"]);
    expect(w.started[0]!.opts).toMatchObject({ candidate: "hermes", repeat: 3 });
    expect(w.started[0]!.opts!.only).toHaveLength(2);
    expect(w.started[0]!.opts!.allowNext!()).toEqual({ ok: true, reason: expect.stringContaining("400 of 1000") });
    spendRun(w, HSHA, T0 - 1, 600);
    expect(hermesBudget(w.deps)).toEqual({ ok: false, reason: expect.stringContaining("spent (1000 of 1000") });
    // A timed-out Hermes run (no token count) holds the cap: its spend is unknown (fail closed).
    const w2 = hworld(hon());
    const id = w2.ledger.startReplayRun({ batch: "b", cohort: "golden-v1", todoId: 1, label: "bug", harnessSha: HSHA, harnessCfg: CFG, startedAt: T0 - DAY });
    w2.ledger.endReplayRun(id, { state: "unavailable", endedAt: T0 - DAY, detail: "timed out after 60 min (tokens unknown)" });
    expect(hermesBudget(w2.deps)).toEqual({ ok: false, reason: expect.stringContaining("timed out with unknown spend") });
    expect(await hermesRaceGate(HLOOP, LIVE, w.deps)).toEqual({ fire: false, detail: expect.stringContaining("held") });
  });

  test("observe starts nothing", async () => {
    const w = hworld(hon());
    expect(await hermesRaceGate(HLOOP, { observe: true, how: "scheduled" }, w.deps)).toEqual({ fire: true, context: expect.stringContaining("observe: would start a Hermes race batch") });
    expect(w.started).toEqual([]);
  });

  test("the wiring: the key by name only, the image facts, Neo's model mapped to an API id, the reserved name", () => {
    const ledger = openLedger(":memory:");
    let key: string | undefined;
    const mk = (hermes: Record<string, unknown>) => goldenRunnerWiring({
      cfg: () => ({ workers: {}, workerEnv: {}, models: { default: "claude-sonnet-4-6" } }) as never,
      replay: () => readReplayCfg({ hermes: { enabled: true, weekTokens: 10, ...hermes } }), ledger,
      verify: { cfg: () => ({ heldOut: { root: "/tmp/ho" } }) as never, modeFor: () => "observe" },
      memoryDir: () => undefined, dispatchDepsFor: () => ({}) as never, harnessSha: () => SHA, home: "/h",
      hermesSeams: { apiKey: () => key, image: () => ({ id: `sha256:${"e".repeat(64)}`, version: "0.23.2" }) },
    });
    expect(mk({}).hermes.harness()).toEqual({ error: expect.stringContaining("unavailable: NEO_CLAUDE_API_KEY is not set") });
    key = "k";
    expect(mk({ enabled: false }).hermes.harness()).toEqual({ error: expect.stringContaining("replay.hermes.enabled") });
    // An alias (the default profile's `sonnet` for a quick order) needs replay.hermes.models: refused, never guessed.
    expect(mk({}).claudeCodeModel("quick")).toMatchObject({ model: "sonnet" });
    expect(mk({}).hermes.harness()).toEqual({ error: expect.stringContaining("replay.hermes.models.sonnet") });
    const h = mk({ models: { sonnet: "claude-sonnet-4-6", opus: "claude-opus-4-6" } }).hermes.harness();
    if ("error" in h) throw new Error(h.error);
    expect(h.sha).toBe("hermes-0_23_2");
    expect(h.cfgHash).toHaveLength(64);
    expect(mk({}).forCandidate("hermes")).toEqual({ error: expect.stringContaining("reserved") });
  });

  test("daemon.ts gives the runner the hermes harness and keys the weekly gate with it", () => {
    const runner = daemon.slice(daemon.indexOf("createReplayRunner({"));
    expect(runner.slice(0, runner.indexOf("});"))).toMatch(/hermes: goldenWiring\.hermes/);
    expect(daemon).toMatch(/candidate === HERMES_HARNESS\) return goldenLate\.wiring\?\.hermes\.harness\(\)/);
  });
});
