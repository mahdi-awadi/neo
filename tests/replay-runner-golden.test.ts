// ADR-0114 T10 (spec §8): the runner's golden path. A golden cohort run makes a sealed clone per run, dispatches
// with `replay.sealed`, grades, writes the grade, and removes the clone in `finally`. A fake dispatch plays the worker;
// a fake grade stands in for gradeRun (tests/golden-grade.test.ts covers the grader). Real git, an in-memory ledger.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplayRunner, type ReplayRunnerDeps } from "../src/engine/replay-runner";
import { entryToGoldenRow, type GoldenEntry } from "../src/engine/golden";
import type { GoldenGrade } from "../src/engine/golden-grade";
import { openLedger } from "../src/engine/ledger";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import { REPLAY_CHAT } from "../src/engine/chats";
import { fixtureRepo } from "./fixtures/golden/repos";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

type Opts = { replay: { sealed?: { path: string; branch: string; fence: string[] }; runId?: number; verifyMode: string }; hooks: { onLaunched: (id: string, m: string) => void; onRefused: (r: string) => void; onEnd: (e: unknown) => void } };

function world(o: { refuse?: boolean; golden?: boolean } = {}) {
  const r = fixtureRepo("assertion");
  const tmp = mkdtempSync(join(tmpdir(), "neo-rrg-"));
  cleanups.push(r.cleanup, () => rmSync(tmp, { recursive: true, force: true }));
  const ledger = openLedger(":memory:");
  const e: GoldenEntry = {
    cohort: "g", todoId: 5, label: "bug", project: "fx", folder: r.dir, workKind: "bug", size: "quick", brief: "fix sum",
    baseSha: r.base, headSha: r.head, policyHash: "ph", verifyMode: "enforce", orderIds: ["o1"], how: "run_commits",
    overlay: { key: `5-${r.head.slice(0, 12)}`, files: [{ path: "tests/sum.test.ts", sha256: "0".repeat(64), bytes: 1 }], deleted: [], run: ["bun", "test", "{files}"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
  };
  if (o.golden !== false) ledger.putGoldenEntry(entryToGoldenRow(e, 1));
  const calls: Array<{ chat: number; opts: Opts; cloneExisted: boolean; deps: { codebaseMemory?: unknown; history?: { search(q: object): Promise<{ hits: Array<{ at?: number }> }> } } }> = [];
  const graded: string[] = [];
  const dispatch = (async (_p: string, _b: string, deps: never, chat: number, opts: Opts) => {
    calls.push({ chat, opts, deps, cloneExisted: !!opts.replay.sealed && existsSync(opts.replay.sealed.path) });
    if (o.refuse) { opts.hooks.onRefused("replay_worktree"); return "Not started"; }
    opts.hooks.onLaunched(`o${calls.length}`, "run");
    queueMicrotask(() => opts.hooks.onEnd({ orderId: `o${calls.length}`, ok: true, summary: "", verdict: { verdict: "ready", reason: "" } }));
    return "started";
  }) as never;
  const grade = async (_e: GoldenEntry, clonePath: string): Promise<GoldenGrade> => {
    graded.push(clonePath);
    return { grade: existsSync(clonePath) ? "pass" : "unavailable", tests: "pass", checks: [{ name: "lint", ok: true }], uncommitted: 0 };
  };
  // The fixture's base commit time is 1_700_000_000 s: a hit after it, one before it and one with no time.
  const history = { search: async () => ({ hits: [{ at: 1_700_000_000_000 - 1 }, { at: 1_700_000_000_000 + 1 }, {}] }) };
  let done!: (line: string) => void;
  const ended = new Promise<string>((res) => (done = res));
  const cfg = readReplayCfg({ enabled: true, worktreeRoot: join(tmp, "replays"), golden: { enabled: true } });
  const deps: ReplayRunnerDeps = {
    ledger, dispatchDeps: () => ({ ledger, workRoot: tmp, codebaseMemory: {}, history }) as never, cfg: () => cfg, harness: () => ({ sha: "s".repeat(40), cfgHash: "h".repeat(64) }),
    now: () => 1_800_000_000_000, heldByReserve: () => false, holdPollMs: () => 1, announce: (l) => done(l), report: () => {}, sleep: async () => {},
    dispatch,
    golden: { verifyMode: () => "observe", gradeDeps: () => ({}) as never, grade, fence: () => ["/mem/fx"] },
  };
  const cloneRoot = join(tmp, "replays", "golden");
  const clonesLeft = (): string[] => (existsSync(cloneRoot) ? readdirSync(cloneRoot) : []);
  return { r, e, ledger, deps, calls, graded, ended, cloneRoot, clonesLeft };
}

describe("the golden runner path", () => {
  test("a golden run grades and removes the clone", async () => {
    const w = world();
    const runner = createReplayRunner(w.deps);
    expect("batch" in runner.run("g")).toBe(true);
    await w.ended;
    expect(w.calls).toHaveLength(1);
    const c = w.calls[0]!;
    expect(c.chat).toBe(REPLAY_CHAT);
    expect(c.cloneExisted).toBe(true);
    expect(c.opts.replay.sealed!.path.startsWith(w.cloneRoot)).toBe(true);
    expect(c.opts.replay.sealed!.branch).toBe(`golden/${c.opts.replay.sealed!.path.split("/").at(-1)}`);
    expect(c.opts.replay.sealed!.fence).toEqual(expect.arrayContaining([w.r.dir, "/mem/fx"]));
    expect(c.opts.replay.verifyMode).toBe("observe");
    // T5 seams: no codebase-memory, history only up to the base time.
    expect(c.deps.codebaseMemory).toBeUndefined();
    expect((await c.deps.history!.search({ text: "x" })).hits).toEqual([{ at: 1_700_000_000_000 - 1 }]);
    const runs = w.ledger.replayRuns("g");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ state: "done", verdict: "ready", grade: "pass", label: "bug" });
    expect(JSON.parse(runs[0]!.gradeJson!).checks).toEqual([{ name: "lint", ok: true }]);
    expect(c.opts.replay.runId).toBe(runs[0]!.id);
    expect(w.clonesLeft()).toEqual([]);
  });

  test("a refused dispatch leaves no clone", async () => {
    const w = world({ refuse: true });
    createReplayRunner(w.deps).run("g");
    await w.ended;
    expect(w.calls).toHaveLength(1);
    expect(w.clonesLeft()).toEqual([]);
    expect(w.graded).toEqual([]);
    const runs = w.ledger.replayRuns("g");
    expect(runs[0]).toMatchObject({ state: "failed" });
    expect(runs[0]!.grade).toBeUndefined();
    expect(runs[0]!.detail).toContain("not started");
  });

  test("repeat 3 makes 3 runs", async () => {
    const w = world();
    createReplayRunner(w.deps).run("g", undefined, { repeat: 3 });
    await w.ended;
    const runs = w.ledger.replayRuns("g");
    expect(runs).toHaveLength(3);
    expect(runs.every((x) => x.grade === "pass")).toBe(true);
    expect(new Set(w.calls.map((c) => c.opts.replay.sealed!.path)).size).toBe(3);
    expect(w.clonesLeft()).toEqual([]);
  });

  test("allowNext no stops between runs", async () => {
    const w = world();
    let asked = 0;
    createReplayRunner(w.deps).run("g", undefined, { repeat: 3, allowNext: () => (++asked === 1 ? { ok: true, reason: "" } : { ok: false, reason: "night cap spent" }) });
    const line = await w.ended;
    expect(w.ledger.replayRuns("g")).toHaveLength(1);
    expect(line).toContain("(stopped)");
    expect(w.clonesLeft()).toEqual([]);
  });

  test("a recorded cohort runs as before", async () => {
    const w = world({ golden: false });
    w.ledger.putReplayEntry({
      cohort: "rec", todoId: 9, label: "bug", project: "p", folder: w.r.dir, workKind: "bug", size: "standard", brief: "fix", baseSha: w.r.base, policyHash: "ph",
      verifyMode: "enforce", addedAt: 0, recorded: { verdict: "ready", tokens: 10, tokensSource: "journal", interventions: 0, minutes: 1, orderIds: ["x"] },
    });
    createReplayRunner(w.deps).run("rec");
    await w.ended;
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.opts.replay.sealed).toBeUndefined();
    expect(w.calls[0]!.opts.replay.verifyMode).toBe("enforce");
    expect(w.calls[0]!.deps.codebaseMemory).toEqual({});
    const runs = w.ledger.replayRuns("rec");
    expect(runs[0]).toMatchObject({ state: "done", verdict: "ready" });
    expect(runs[0]!.grade).toBeUndefined();
    expect(w.graded).toEqual([]);
  });
});
