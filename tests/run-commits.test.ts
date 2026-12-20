// W7 T20 (spec §8.1; acceptance T.1-T.3, T.10): run commits are recorded at a dispatch run's end and at each
// operator-session turn end, under the repository's main folder, and never get in the run's way.
import { describe, expect, test } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createRunCommitsRecorder, ownCommits, runCommitsEnv, type RunCommitsEnv } from "../src/engine/run-commits";
import { createGitRead, type GitRead } from "../src/engine/git-read";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { handleMessage } from "../src/engine/pipeline";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { loadConfig } from "../src/config";
import { RUN_COMMITS_DEFAULTS } from "../src/engine/history/defaults";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "all done", costUsd: 0 };
const read = createGitRead({ timeoutMs: 5000 });

function project(): { root: string; dir: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-rc-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir, head: sh(dir, "rev-parse", "HEAD") };
}
let n = 0;
const commit = (dir: string, msg = "work", env: Record<string, string> = {}, file = "a.txt"): string => {
  writeFileSync(join(dir, file), `v${++n}\n`);
  sh(dir, "add", ".");
  const r = spawnSync("git", ["commit", "-qm", msg], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(r.stderr);
  return sh(dir, "rev-parse", "HEAD");
};
const env = (over: Partial<RunCommitsEnv> = {}): RunCommitsEnv => ({ read, cfg: RUN_COMMITS_DEFAULTS, trailerMode: "off", now: Date.now, ...over });
const failing: GitRead = { git: async () => ({ ok: false, out: "", err: "boom" }), gh: async () => ({ ok: false, out: "" }) };

describe("ownCommits", () => {
  test("lists non-merge commits since the time, with trailers, and refuses a non-sha range", async () => {
    const { dir, head } = project();
    const a = commit(dir, "one\n\nNeo-Todo: 5");
    const got = await ownCommits(read, dir, { start: head, end: a, since: 0 });
    expect(got).toHaveLength(1);
    expect(got![0]).toMatchObject({ sha: a, trailers: { todo: ["5"] } });
    expect(await ownCommits(read, dir, { start: "--all", end: a, since: 0 })).toBeUndefined();
    expect(await ownCommits(failing, dir, { start: head, end: a, since: 0 })).toBeUndefined();
    expect(await ownCommits(read, dir, { start: head, end: a, since: Date.now() + 60_000 })).toEqual([]);
  });
});

describe("recorder", () => {
  test("T.1 two commits record two rows with order, todo, thread; a merge and an older merged-in commit do not", async () => {
    const { dir } = project();
    // an older branch (committed long before the run), merged in during the run
    const old = "2020-01-01T00:00:00";
    sh(dir, "checkout", "-q", "-b", "old");
    commit(dir, "ancient", { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old }, "old.txt");
    sh(dir, "checkout", "-q", "main");
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env(), { orderId: "o1", folder: dir, todoId: 7 });
    const c1 = commit(dir, "first");
    const c2 = commit(dir, "second");
    sh(dir, "merge", "-q", "--no-ff", "-m", "merge old", "old");
    await rec.mark({ threadId: 40, msgId: 41 });
    const rows = led.runCommitsForOrder("o1");
    expect(rows.map((r) => r.sha).sort()).toEqual([c1, c2].sort());
    expect(rows[0]).toMatchObject({ folder: dir, orderId: "o1", todoId: 7, threadId: 40, msgId: 41 });
    expect(rows[0]!.trailersOk).toBeUndefined();
  });

  test("T.1 no commit records nothing, and a second mark does not record twice", async () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env(), { orderId: "o1", folder: dir });
    await rec.mark();
    expect(led.runCommitsForOrder("o1")).toEqual([]);
    expect(led.listEvents({ kind: "run_commits_unreadable" })).toEqual([]);
    commit(dir);
    rec.mark();
    await rec.mark();
    expect(led.runCommitsForOrder("o1")).toHaveLength(1);
  });

  test("T.2 each turn's mark records its own commits under that turn's thread and message", async () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env(), { orderId: "o2", folder: dir });
    const a = commit(dir);
    await rec.mark({ threadId: 1, msgId: 2 });
    const b = commit(dir);
    await rec.mark({ threadId: 3, msgId: 4 });
    const rows = Object.fromEntries(led.runCommitsForOrder("o2").map((r) => [r.sha, r]));
    expect(rows[a]).toMatchObject({ threadId: 1, msgId: 2 });
    expect(rows[b]).toMatchObject({ threadId: 3, msgId: 4 });
  });

  test("trailers: mode ask stores them and trailers_ok", async () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env({ trailerMode: "ask" }), { orderId: "o3", folder: dir, todoId: 9 });
    const bad = commit(dir, "no trailers");
    const good1 = commit(dir, "yes\n\nNeo-Trace: m1\nNeo-Todo: 9\nNeo-Plan: none");
    await rec.mark({ threadId: 1, msgId: 2 });
    const rows = Object.fromEntries(led.runCommitsForOrder("o3").map((r) => [r.sha, r]));
    expect(rows[bad]!.trailersOk).toBe(false);
    expect(rows[good1]!.trailersOk).toBe(true);
  });

  test("T.3 a side-lane worktree records under the repository's main folder", async () => {
    const { dir, root } = project();
    const wt = join(root, "wt");
    sh(dir, "worktree", "add", "-q", "-b", "side/x", wt);
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env(), { orderId: "o4", folder: wt });
    const c = commit(wt);
    await rec.mark();
    expect(led.runCommitsForOrder("o4").map((r) => [r.folder, r.sha])).toEqual([[dir, c]]);
  });

  test("T.10 a failing git read records run_commits_unreadable and nothing else; the call never throws", async () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env({ read: failing }), { orderId: "o5", folder: dir });
    commit(dir);
    expect(() => rec.mark()).not.toThrow();
    await rec.drain();
    expect(led.runCommitsForOrder("o5")).toEqual([]);
    expect(led.listEvents({ kind: "run_commits_unreadable" })[0]).toMatchObject({ orderId: "o5" });
  });

  test("T.10 a start that is not a commit (not a git folder) records the event; a throwing ledger never reaches the run", async () => {
    const plain = mkdtempSync(join(tmpdir(), "neo-rc-plain-"));
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env(), { orderId: "o6", folder: plain });
    await rec.mark();
    expect(led.listEvents({ kind: "run_commits_unreadable" })).toHaveLength(1);
    const { dir } = project();
    const boom = { recordRunCommits: () => { throw new Error("locked"); }, recordEvent: () => { throw new Error("locked"); }, todoById: () => { throw new Error("locked"); } };
    const rec2 = createRunCommitsRecorder(boom as never, env(), { orderId: "o7", folder: dir, todoId: 1 });
    commit(dir);
    expect(() => rec2.mark()).not.toThrow();
    await rec2.drain();
  });

  test("disabled by config: nothing is read or recorded", async () => {
    const { dir } = project();
    const led = openLedger(":memory:");
    const rec = createRunCommitsRecorder(led, env({ cfg: { enabled: false, clockSkewMs: 0 } }), { orderId: "o8", folder: dir });
    commit(dir);
    await rec.mark();
    expect(led.runCommitsForOrder("o8")).toEqual([]);
  });

  test("runCommitsEnv: per-project trailer mode wins; absent config is the defaults", () => {
    expect(runCommitsEnv(undefined, "p")).toMatchObject({ cfg: RUN_COMMITS_DEFAULTS, trailerMode: "off" });
    const h = loadConfig(mkdtempSync(join(tmpdir(), "neo-rc-cfg-"))).history!;
    const e = runCommitsEnv({ ...h, trailers: { mode: "ask", projects: { p: "require" } } }, "p");
    expect(e.trailerMode).toBe("require");
    expect(runCommitsEnv({ ...h, trailers: { mode: "ask", projects: { p: "require" } } }, "q").trailerMode).toBe("ask");
  });
});

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", ...over,
  };
  return d;
}

describe("wiring", () => {
  test("T.1 a dispatch run's commits are recorded at its end with its order, todo and thread", async () => {
    const { root, dir } = project();
    const d = makeDeps();
    const ctl: { order?: Order; resolve?: (r: RunResult) => void } = {};
    const start = (o: Order, _h: RunHandlers) => {
      ctl.order = { ...o };
      return { followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false, done: new Promise<RunResult>((res) => (ctl.resolve = res)) };
    };
    const cause = { msgId: 11, threadId: 10 };
    await dispatchToProject("proj", "build it", d, 1, { start: start as never, root, todoId: 7, cause });
    await waitForObservation("dispatch worker start", () => !!ctl.resolve);
    const c1 = commit(dir);
    const c2 = commit(dir);
    ctl.resolve!(good);
    await waitForObservation("dispatch commit recording", () => d.ledger.runCommitsForOrder(ctl.order!.id).length > 0);
    const rows = d.ledger.runCommitsForOrder(ctl.order!.id);
    expect(rows.map((r) => r.sha).sort()).toEqual([c1, c2].sort());
    expect(rows[0]).toMatchObject({ folder: dir, todoId: 7, threadId: 10, msgId: 11 });
  });

  test("T.2 an operator-session turn records its commits", async () => {
    const { dir } = project();
    const ledger = openLedger(":memory:");
    const cfgDir = mkdtempSync(join(tmpdir(), "neo-rc-cfg-"));
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    let handlers!: RunHandlers;
    const start = (_o: Order, h: RunHandlers) => {
      handlers = h;
      return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done };
    };
    const deps = {
      cfg: loadConfig(cfgDir), ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
      trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "allow" as const, start,
    };
    const run = await handleMessage(`/open ${dir} do the thing`, 9, deps as never);
    const id = ledger.listRecent()[0]!.id;
    const c = commit(dir);
    handlers.onTurnEnd?.();
    await waitForObservation("turn commit recording", () => ledger.runCommitsForOrder(id).length > 0);
    expect(ledger.runCommitsForOrder(id).map((r) => r.sha)).toEqual([c]);
    finish(good);
    await run!.done;
    await wait(300);
    expect(ledger.runCommitsForOrder(id)).toHaveLength(1); // the run's end re-marks nothing new
  });

  test("an operator-session turn never checks trailers, even when the project's mode is require (trailers_ok stays unset)", async () => {
    const { dir } = project();
    const ledger = openLedger(":memory:");
    const cfg = loadConfig(mkdtempSync(join(tmpdir(), "neo-rc-cfg-")));
    cfg.history = { ...cfg.history!, trailers: { mode: "require", projects: {} } };
    let handlers!: RunHandlers;
    const done = new Promise<RunResult>(() => {});
    const start = (_o: Order, h: RunHandlers) => {
      handlers = h;
      return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done };
    };
    const deps = {
      cfg, ledger, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
      trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "allow" as const, start,
    };
    await handleMessage(`/open ${dir} do the thing`, 9, deps as never);
    const id = ledger.listRecent()[0]!.id;
    const c = commit(dir);
    handlers.onTurnEnd?.();
    await waitForObservation("turn commit recording", () => ledger.runCommitsForOrder(id).length > 0);
    const rows = ledger.runCommitsForOrder(id);
    expect(rows.map((r) => r.sha)).toEqual([c]);
    expect(rows[0]!.trailersOk).toBeUndefined();
  });
});

test("the pipeline hands the config's history section to dispatched work (run commits and trailers)", async () => {
  const { dispatchDepsFrom } = await import("../src/engine/pipeline");
  const history = { trailers: { mode: "require", projects: {} } } as never;
  expect(dispatchDepsFrom({ cfg: { history } } as never).historyCfg).toBe(history);
});

test("awaitable source drains delayed reads and append, preserving canonical identity", async () => {
  const { dir, head } = project();
  let tip = head;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const led = openLedger(":memory:");
  const rec = createRunCommitsRecorder({ ...led, todoById: led.todoById, recordEvent: led.recordEvent,
    recordRunCommits: async rows => { await gate; return led.recordRunCommits(rows); },
  }, env({ source: { read, head: () => tip, repoKey: () => "/canonical/project", isCurrent: () => true } }), { orderId: "async", folder: dir });
  tip = commit(dir);
  const pending = rec.mark();
  let drained = false;
  const drain = rec.drain().then(() => { drained = true; });
  await wait(30);
  expect(drained).toBe(false);
  release();
  await pending; await drain; await rec.drain();
  expect(led.runCommitsForOrder("async")[0]).toMatchObject({ folder: "/canonical/project", sha: tip });
});

test("canonical fire-and-forget mark survives immediate side-lane worktree retirement", async () => {
  const { dir, root } = project();
  const wt = join(root, "retired-lane");
  sh(dir, "worktree", "add", "-q", "-b", "side/retired", wt);
  const ledger = openLedger(":memory:");
  const recorder = createRunCommitsRecorder(ledger, env(), { orderId: "retired", folder: wt });
  const sha = commit(wt);
  const observation = recorder.mark({ threadId: 3, msgId: 4 });
  sh(dir, "worktree", "remove", "--force", wt);
  await observation;
  await recorder.drain();
  expect(ledger.runCommitsForOrder("retired")).toMatchObject([{ folder: dir, sha, threadId: 3, msgId: 4 }]);
  expect(ledger.listEvents({ kind: "run_commits_unreadable" })).toEqual([]);
});

test("owner authority failures stay contained at mark and asynchronous completion", async () => {
  for (const during of ["mark", "head", "log"] as const) {
    const { dir, head } = project();
    const ledger = openLedger(":memory:");
    let broken = false, tip = head;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const source = {
      read: { ...read, async git(folder: string, args: string[]) { if (during === "log") await gate; return read.git(folder, args); } },
      head: () => during === "head" && tip !== head ? gate.then(() => tip) : tip,
      repoKey: () => dir,
      isCurrent() { if (broken) throw Error("owner database unavailable"); return true; },
    };
    const recorder = createRunCommitsRecorder(ledger, env({ source }), { orderId: `owner-${during}`, folder: dir });
    await recorder.drain();
    tip = commit(dir);
    if (during === "mark") broken = true;
    let marked!: Promise<void>;
    expect(() => { marked = recorder.mark(); }).not.toThrow();
    if (during === "log") await wait(10);
    broken = true;
    release();
    await marked;
    await recorder.drain();
    await recorder.dispose();
    expect(ledger.runCommitsForOrder(`owner-${during}`)).toEqual([]);
  }
});
