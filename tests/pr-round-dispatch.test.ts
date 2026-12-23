// ADR-0097 W3 T18: PR rounds through dispatch and the todo queue (W.1, W.2, W.5-W.7, F.7 at the dispatch level).
import { test, expect, describe, spyOn } from "bun:test";
import { waitForObservation } from "./helpers/observe";
import * as baselineReader from "../src/engine/commit-finish";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { dispatchToProject, SIDE_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { createTodoQueue } from "../src/engine/todo-queue";
import { DEFAULT_LANES_CFG, type LanesCfg } from "../src/engine/lanes";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import type { Provider } from "../src/types";

const ok = (): RunResult => ({ ok: true, sessionId: "s1", summary: "fixed it", costUsd: 0 });
const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const commit = (dir: string, file: string, text: string, msg: string): string => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", msg);
  return sh(dir, "rev-parse", "HEAD");
};

/** `root/eticket-v3` is a clone of `<base>/o/r.git` (so `remoteFor` finds "origin" for repo o/r); origin holds
 *  `dev` and `feat/x` (one commit ahead). The clone is on `dev`. */
function prepareHistory() {
  const base = mkdtempSync(join(tmpdir(), "neo-prrd-"));
  const origin = join(base, "o", "r.git");
  mkdirSync(join(base, "o"));
  spawnSync("git", ["init", "-q", "--bare", "-b", "dev", origin]);
  const root = join(base, "work");
  mkdirSync(root);
  const project = join(root, "eticket-v3");
  const other = join(base, "other");
  for (const d of [project, other]) {
    spawnSync("git", ["clone", "-q", origin, d]);
    sh(d, "config", "user.email", "t@t");
    sh(d, "config", "user.name", "t");
  }
  commit(other, "a.txt", "a\n", "init");
  sh(other, "branch", "-M", "dev");
  sh(other, "push", "-q", "origin", "dev");
  sh(other, "checkout", "-q", "-b", "feat/x");
  commit(other, "b.txt", "b\n", "feat");
  sh(other, "push", "-q", "origin", "feat/x");
  sh(project, "fetch", "-q", "origin");
  sh(project, "checkout", "-q", "dev");
  return base;
}

// Build the same two branches once. Give each test its own writable
// repositories, including the bare remote moved by the divergence test.
let historyDir: string | undefined;
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "neo-prrd-"));
  historyDir ??= prepareHistory();
  cpSync(historyDir, base, { recursive: true });
  const root = join(base, "work");
  const project = join(root, "eticket-v3");
  const other = join(base, "other");
  const origin = join(base, "o", "r.git");
  for (const dir of [project, other]) {
    const r = spawnSync("git", ["-C", dir, "remote", "set-url", "origin", origin], { encoding: "utf8" });
    if (r.status !== 0) throw r.error ?? new Error(r.stderr);
  }
  return { base, root, project, other };
}

function setup(over: { deps?: Partial<DispatchDeps>; pr?: typeof DEFAULT_PR_CFG } = {}) {
  const f = fixture();
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const wtRoot = mkdtempSync(join(tmpdir(), "neo-prrd-wt-"));
  const lanes: LanesCfg = { ...DEFAULT_LANES_CFG, worktreeRoot: wtRoot };
  const replies: string[] = [];
  const deps: DispatchDeps = {
    ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(":memory:"),
    reply: (_c, text) => void replies.push(text), askApproval: async () => "deny", workRoot: f.root, lanes, ...over.deps,
  };
  const runs: Array<{ task: string; folder: string; chatId: number; deps: RunDeps; handlers: RunHandlers; finish: (r: RunResult) => void }> = [];
  const start = (order: { task: string; folder: string; chatId: number }, handlers: RunHandlers, d: RunDeps) => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    runs.push({ task: order.task, folder: order.folder, chatId: order.chatId, deps: d, handlers, finish });
    return { followUp: () => {}, queued: () => 0, active: () => true, closed: () => false, close: () => {}, interrupt: async () => {}, done };
  };
  const queue = createTodoQueue({
    ledger, registry, onFailure: () => "continue", dispatchOpts: { start: start as never, now: () => 1_000 }, lanes: () => lanes,
    pr: () => over.pr ?? DEFAULT_PR_CFG,
  });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const link = ledger.upsertPrLink({
    repo: "o/r", number: 12, project: "eticket-v3", folder: f.project, origin: "agent", title: "fix a thing", url: "https://github.com/o/r/pull/12",
    headBranch: "feat/x", baseBranch: "dev", sdkSessionId: "owner-sess", sdkProvider: "subscription" as Provider,
  }, 10);
  // submit awaits launch or refusal. After the worker finishes, observe the actual ledger or worktree change.
  const round = (n: number, extra: Record<string, unknown> = {}) =>
    queue.submit({ project: "eticket-v3", brief: `round ${n}: fix CI`, workClass: "background", prLinkId: link.id, prRound: n, lane: "side", kind: "pr", ...extra } as never, deps, 1);
  return { ...f, ledger, registry, deps, queue, runs, replies, wtRoot, link, round, start };
}

describe("W.1 a PR lane", () => {
  test("runs in a worktree on the PR branch, under SIDE_CHAT, with the lane's pr facts; the main folder is untouched", async () => {
    const s = setup();
    await s.round(1);
    expect(s.runs).toHaveLength(1);
    const run = s.runs[0]!;
    expect(run.folder).toBe(join(s.wtRoot, "eticket-v3-pr-12"));
    expect(run.chatId).toBe(SIDE_CHAT);
    expect(sh(run.folder, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(existsSync(join(run.folder, "b.txt"))).toBe(true);
    expect(run.deps.lane).toMatchObject({ kind: "pr", pr: { branch: "feat/x", remote: "origin", linkId: s.link.id } });
    expect(run.deps.resume).toBeUndefined(); // a fresh session
    expect(run.task).toContain("git push origin feat/x"); // the lane preamble names the one push it may ask for
    expect(sh(s.project, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev");
    const t = s.ledger.listTodos({})[0]!;
    expect(t).toMatchObject({ status: "running", lane: "side", laneKind: "pr", prLinkId: s.link.id, prRound: 1 });
  });

  test("it runs beside a busy main task, which goes on", async () => {
    const s = setup();
    await s.queue.submit({ project: "eticket-v3", brief: "build the feature", workClass: "interactive" }, s.deps, 1);
    expect(s.runs).toHaveLength(1);
    await s.round(1);
    expect(s.runs).toHaveLength(2);
    expect(s.runs[1]!.folder).toBe(join(s.wtRoot, "eticket-v3-pr-12"));
    expect(s.ledger.listTodos({ lane: "main", statuses: ["running"] })).toHaveLength(1);
  });

  test("a round is an engine-started brief: its run gets the 'ask' instruction-file guard (ADR-0094)", async () => {
    const s = setup();
    await s.round(1);
    expect(s.runs[0]!.deps.instructionFiles?.mode).toBe("ask");
  });

  test("a second submit for the same (link, round) makes no new row", async () => {
    const s = setup();
    await s.round(1);
    const again = await s.round(1);
    expect(again).toContain("already queued");
    expect(s.ledger.listTodos({})).toHaveLength(1);
    expect(s.runs).toHaveLength(1);
  });

  test("a local branch behind the PR head: no run, the todo fails with the text, a pr_diverged item names both shas", async () => {
    const s = setup();
    for (const dir of [s.project, s.other]) expect(sh(dir, "remote", "get-url", "origin")).toBe(join(s.base, "o", "r.git"));
    sh(s.project, "branch", "feat/x", "origin/feat/x");
    commit(s.other, "d.txt", "d\n", "remote moves");
    sh(s.other, "push", "-q", "origin", "feat/x");
    const remoteTip = sh(s.other, "rev-parse", "HEAD");
    const localTip = sh(s.project, "rev-parse", "refs/heads/feat/x");
    await s.round(1);
    expect(s.runs).toHaveLength(0);
    const t = s.ledger.listTodos({})[0]!;
    expect(t.status).toBe("failed");
    expect(t.result).toContain("behind");
    const item = s.ledger.attentionRows("eticket-v3", "loop").find((r) => r.kind === "pr_diverged");
    expect(item).toMatchObject({ key: `link:${s.link.id}`, source: "loop" });
    expect(JSON.stringify(item)).toContain(localTip.slice(0, 12));
    expect(JSON.stringify(item)).toContain(remoteTip.slice(0, 12));
    expect(s.ledger.listEvents({ kind: "dispatch_refused" }).some((e) => (e.data as { reason?: string }).reason === "pr_worktree")).toBe(true);
  });
});

describe("W.1b a PR lane that asks the operator (final review 2)", () => {
  test("the parked continuation carries the link and round; the answer resumes the PR lane, not a refusal", async () => {
    const s = setup();
    await s.round(1);
    await waitForObservation("first PR worker", () => s.runs.length > 0);
    const t = s.ledger.listTodos({})[0]!;
    const dec = s.ledger.openDecision({ kind: "decision", question: "Keep the flag?", folder: t.folder, orderId: t.orderId! }, 1);
    s.runs[0]!.finish(ok());
    await waitForObservation("parked PR continuation", () => s.ledger.listTodos({ statuses: ["waiting"] }).length > 0);
    const parked = s.ledger.listTodos({ statuses: ["waiting"] })[0]!;
    expect(parked).toMatchObject({ laneKind: "pr", prLinkId: s.link.id, prRound: 1, waitingOn: dec });
    // the round stays open while its continuation waits: a second round is not queued
    expect(s.ledger.openRoundTodo(s.link.id)?.id).toBe(parked.id);
    expect(s.queue.decisionAnswered(dec, "Keep the flag?", "yes keep it")?.id).toBe(parked.id);
    await s.queue.pump();
    await waitForObservation("resumed PR worker", () => s.runs.length > 1);
    expect(s.ledger.todoById(parked.id)?.status).toBe("running");
    expect(s.runs).toHaveLength(2);
    expect(s.runs[1]!.task).toContain("yes keep it");
    expect(s.runs[1]!.deps.lane).toMatchObject({ kind: "pr", pr: { branch: "feat/x", linkId: s.link.id } });
    expect(s.ledger.todoForRound(s.link.id, 1)?.id).toBe(t.id);
  }, 30_000); // Two real Git worktrees and the transition between them.
});

describe("W.2 a main-queue round", () => {
  test("a round with no lane is a main-lane todo in the project folder, carrying its link and round", async () => {
    const s = setup();
    sh(s.project, "checkout", "-q", "-b", "feat/x", "origin/feat/x");
    await s.queue.submit({ project: "eticket-v3", brief: "round 1: fix CI", workClass: "background", prLinkId: s.link.id, prRound: 1 } as never, s.deps, 1);
    expect(s.runs[0]!.folder).toBe(s.project);
    expect(s.runs[0]!.deps.lane).toBeUndefined();
    expect(s.ledger.listTodos({})[0]).toMatchObject({ lane: "main", prLinkId: s.link.id, prRound: 1 });
  });
});

describe("W.2b a main-queue round re-checks the branch at launch (final review 9)", () => {
  test("a branch switch during Git inventory returns the PR round before any order starts", async () => {
    const s = setup();
    s.ledger.insertPrEvents(s.link.id, [{ key: "comment:c1", kind: "comment", state: "new" }], 5);
    expect(s.ledger.queueRound(s.link.id, 6, 0)).toEqual({ round: 1 });
    sh(s.project, "checkout", "-q", "-b", "feat/x", "origin/feat/x");
    const read = spyOn(baselineReader, "readRunBaselineAsync").mockImplementationOnce(async folder => {
      const state = baselineReader.readRunBaseline(folder);
      sh(folder, "checkout", "-q", "dev");
      return state;
    });
    try {
      await s.queue.submit({ project: "eticket-v3", brief: "round 1", workClass: "background", prLinkId: s.link.id, prRound: 1 }, s.deps, 1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(s.runs).toHaveLength(0);
      expect(s.ledger.listTodos({})[0]?.status).toBe("failed");
      expect(s.ledger.prEvents(s.link.id).map(e => e.state)).toEqual(["new"]);
      expect(s.ledger.listEvents({ kind: "todo_pr_round_failed" })).toHaveLength(1);
      expect(s.ledger.listEvents({ kind: "dispatch_start" })).toHaveLength(0);
    } finally { read.mockRestore(); }
  });
  test("the folder is on another branch: no run, the todo fails with the branch named, the round is released and its events are new again", async () => {
    const s = setup();
    s.ledger.insertPrEvents(s.link.id, [{ key: "comment:c1", kind: "comment", state: "new" }], 5);
    expect(s.ledger.queueRound(s.link.id, 6, 0)).toEqual({ round: 1 });
    // the folder is on dev (not feat/x), e.g. the operator switched it while the round waited
    await s.queue.submit({ project: "eticket-v3", brief: "round 1", workClass: "background", prLinkId: s.link.id, prRound: 1 } as never, s.deps, 1);
    expect(s.runs).toHaveLength(0);
    const t = s.ledger.listTodos({})[0]!;
    expect(t.status).toBe("failed");
    expect(t.result).toContain("feat/x");
    expect(t.result).toContain("dev");
    expect(s.ledger.prEvents(s.link.id).map((e) => e.state)).toEqual(["new"]);
    expect(s.ledger.prLinkById(s.link.id)).toMatchObject({ rounds: 0, deliveredRound: 0 });
    expect(sh(s.project, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev");
  });
  test("the folder is on the PR branch: the round runs as before", async () => {
    const s = setup();
    sh(s.project, "checkout", "-q", "-b", "feat/x", "origin/feat/x");
    await s.queue.submit({ project: "eticket-v3", brief: "round 1", workClass: "background", prLinkId: s.link.id, prRound: 1 } as never, s.deps, 1);
    expect(s.runs).toHaveLength(1);
  });
});

describe("W.5 a PR lane's end", () => {
  test("commits queue no merge todo and the local branch stays; the clean worktree is removed; the verdict is recorded", async () => {
    const s = setup();
    await s.round(1);
    const wt = s.runs[0]!.folder;
    commit(wt, "c.txt", "c\n", "round commit");
    s.runs[0]!.finish(ok());
    await waitForObservation("committed worktree release", () => !existsSync(wt) && s.ledger.todoForRound(s.link.id, 1)?.status === "done");
    expect(s.ledger.listTodos({}).filter((t) => t.lane === "main")).toHaveLength(0); // no merge todo
    expect(existsSync(wt)).toBe(false);
    expect(sh(s.project, "rev-parse", "--verify", "-q", "refs/heads/feat/x")).not.toBe("");
    expect(s.ledger.todoForRound(s.link.id, 1)?.status).toBe("done");
    expect(s.ledger.prLinkById(s.link.id)?.lastRoundVerdict).toBe("unverified");
  });

  test("a round with no commits never deletes the PR's local branch", async () => {
    const s = setup();
    await s.round(1);
    const wt = s.runs[0]!.folder;
    s.runs[0]!.finish(ok());
    await waitForObservation("empty worktree release", () => !existsSync(wt));
    expect(existsSync(wt)).toBe(false);
    expect(sh(s.project, "rev-parse", "--verify", "-q", "refs/heads/feat/x")).not.toBe("");
  });

  test("a dirty worktree is kept and raised", async () => {
    const s = setup();
    await s.round(1);
    const wt = s.runs[0]!.folder;
    writeFileSync(join(wt, "wip.txt"), "x\n");
    s.runs[0]!.finish(ok());
    const raised = () => s.ledger.attentionRows("eticket-v3", "git").some(r => r.kind === "worktree" || r.kind === "dirty");
    await waitForObservation("dirty worktree attention", raised);
    expect(existsSync(wt)).toBe(true);
    expect(raised()).toBe(true);
  });

  test("a failed round records its verdict as failed", async () => {
    const s = setup();
    await s.round(1);
    s.runs[0]!.finish({ ok: false, sessionId: "s", summary: "could not fix", costUsd: 0 });
    await waitForObservation("failed round verdict", () => s.ledger.prLinkById(s.link.id)?.lastRoundVerdict === "failed");
    expect(s.ledger.prLinkById(s.link.id)?.lastRoundVerdict).toBe("failed");
  });
});

describe("W.6 Codex", () => {
  const codex = { providers: { ownWork: "codex", customerWork: "gemini" } as never };
  test("a PR-lane round is not started and never joins the main queue", async () => {
    const s = setup({ deps: codex });
    const out = await s.round(1);
    expect(s.runs).toHaveLength(0);
    expect(out).toContain("Codex");
    expect(s.ledger.listTodos({}).filter((t) => t.status === "queued" || t.status === "running")).toHaveLength(0);
    expect(s.ledger.todoForRound(s.link.id, 1)).toBeUndefined();
  });
  test("a main-queue round is refused too: a Codex round has no governor to hold its push (final review 14)", async () => {
    const s = setup({ deps: codex });
    sh(s.project, "checkout", "-q", "-b", "feat/x", "origin/feat/x");
    const out = await s.queue.submit({ project: "eticket-v3", brief: "round 1", workClass: "background", prLinkId: s.link.id, prRound: 1 } as never, s.deps, 1);
    expect(out).toContain("Codex");
    expect(s.runs).toHaveLength(0);
    expect(s.ledger.listTodos({})).toHaveLength(0);
  });
});

describe("W.7 the owner's session", () => {
  const fork = { ...DEFAULT_PR_CFG, reactions: { ...DEFAULT_PR_CFG.reactions, forkOwner: true } };
  test("forkOwner on, same SDK: the run resumes the owner's session as a fork", async () => {
    const s = setup({ pr: fork, deps: { providers: { ownWork: "subscription", customerWork: "gemini" } as never } });
    await s.round(1);
    expect(s.runs[0]!.deps).toMatchObject({ resume: "owner-sess", forkSession: true });
  });
  test("forkOwner off: a fresh session", async () => {
    const s = setup();
    await s.round(1);
    expect(s.runs[0]!.deps.resume).toBeUndefined();
    expect(s.runs[0]!.deps.forkSession).toBeFalsy();
  });
  test("an owner session of another SDK is never resumed", async () => {
    const s = setup({ pr: fork, deps: { providers: { ownWork: "subscription", customerWork: "gemini" } as never } });
    s.ledger.updatePrLink(s.link.id, {});
    const other = s.ledger.upsertPrLink({
      repo: "o/r", number: 13, project: "eticket-v3", folder: s.project, origin: "agent", title: "t", url: "u", headBranch: "feat/x", baseBranch: "dev",
      sdkSessionId: "codex-thread", sdkProvider: "codex" as Provider,
    }, 10);
    await s.queue.submit({ project: "eticket-v3", brief: "r", workClass: "background", prLinkId: other.id, prRound: 1, lane: "side", kind: "pr" } as never, s.deps, 1);
    expect(s.runs[0]!.deps.resume).toBeUndefined();
  });
  test("a fork that fails with 'No conversation found' is retried cold, once", async () => {
    const s = setup({ pr: fork, deps: { providers: { ownWork: "subscription", customerWork: "gemini" } as never } });
    await s.round(1);
    await waitForObservation("PR fork", () => s.runs.length > 0);
    s.runs[0]!.finish({ ok: false, sessionId: "", summary: "No conversation found with session ID: owner-sess", costUsd: 0, resumeMissing: true });
    await waitForObservation("missing session queued for retry", () => s.ledger.todoForRound(s.link.id, 1)?.status === "retry");
    const t = s.ledger.todoForRound(s.link.id, 1)!;
    expect(t).toMatchObject({ status: "retry", failure: "resume_missing" });
    s.queue.retry(t.id, { by: "operator" });
    await s.queue.pump();
    await waitForObservation("cold PR retry", () => s.runs.length > 1);
    expect(s.runs).toHaveLength(2);
    expect(s.runs[1]!.deps.resume).toBeUndefined();
    expect(s.runs[1]!.deps.forkSession).toBeFalsy();
  }, 30_000); // Both attempts create real Git worktrees.
  for (const evidence of ["tool", "approval", "cold restart"] as const) {
    test(`a missing fork with evidence of prior work (${evidence}) is held for review`, async () => {
      const s = setup({ pr: fork, deps: { providers: { ownWork: "subscription", customerWork: "gemini" } as never } });
      await s.round(1);
      const run = s.runs[0]!;
      const t = s.ledger.todoForRound(s.link.id, 1)!;
      if (evidence === "tool") run.handlers.onToolUse?.("call", "Edit", {});
      if (evidence === "approval") s.ledger.recordAutoApproval(t.orderId!, "approved");
      if (evidence === "cold restart") run.handlers.onEvent?.("resume_missing", {});
      run.finish({ ok: false, sessionId: "", summary: "No conversation found", costUsd: 0, resumeMissing: true });
      await waitForObservation("missing fork held for review", () => s.ledger.todoById(t.id)?.status === "failed");
      expect(s.ledger.todoById(t.id)).toMatchObject({ status: "failed", failure: "effect_unknown", attempts: 0 });
      expect(s.ledger.pendingDispatcherReports().some((r) => r.text.includes("re-runs by itself"))).toBe(false);
      expect(s.runs).toHaveLength(1);
    });
  }
});

describe("F.7 dispatch level: a pr lane records heads from its worktree", () => {
  test("base at start, head at end, read before the worktree is removed", async () => {
    const s = setup();
    const tip = sh(s.project, "rev-parse", "origin/feat/x");
    await dispatchToProject("eticket-v3", "fix CI", s.deps, 1, {
      start: s.start as never, root: s.root, workClass: "background",
      lane: { kind: "pr", todoId: 77, pr: { branch: "feat/x", remote: "origin", linkId: s.link.id, number: 12 } },
    });
    const run = s.runs[0]!;
    const id = s.ledger.listRecent()[0]!.id;
    expect(run.folder).toBe(join(s.wtRoot, "eticket-v3-pr-12"));
    expect(s.ledger.orderFacts(id).baseSha).toBe(tip);
    const h2 = commit(run.folder, "c.txt", "c\n", "round");
    run.finish(ok());
    await waitForObservation("round worktree release", () => !existsSync(run.folder));
    expect(existsSync(run.folder)).toBe(false);
    expect(s.ledger.orderFacts(id)).toMatchObject({ baseSha: tip, headSha: h2 });
  });
});
