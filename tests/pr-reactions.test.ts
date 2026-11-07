// W3 T16 (spec §5.1-§5.4, §13.1; R.4-R.7, R.9, R.10): the pr-reactions built-in gate.
import { describe, expect, test } from "bun:test";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import { PR_LIST_FIELDS } from "../src/engine/pr-facts";
import { prReactionsGate, type PrGateExtras, type RoundSubmit } from "../src/engine/pr-reactions";
import { runGate, configureLoopBuiltins } from "../src/engine/loop-gate";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { LOOPS, type LoopDef } from "../src/engine/loops";
import { publicationAction } from "../src/engine/github-actions-policy";
import { syncLinks, adoptPr } from "../src/engine/pr-links";
import type { GitRead, GitResult } from "../src/engine/git-read";
import type { RunCommandResult } from "../src/engine/run-command";
import type { PrLink } from "../src/engine/pr-types";
import type { BuiltinGateArgs } from "../src/engine/loop-gate";

const FOLDER = "/work/mirshad";
const REPO = "acme/mirshad";
const HEAD = "abcdef1234567890";
const LOOP: LoopDef = LOOPS.find((l) => l.name === "pr-reactions")!;
const ctx = (observe = false) => ({ observe, how: "scheduled" as const });
const cfgWith = (r: Partial<PrCfg["reactions"]> = {}, links = true): PrCfg => ({ ...DEFAULT_PR_CFG, links: { enabled: links }, reactions: { ...DEFAULT_PR_CFG.reactions, ...r } });

interface World {
  state: string; head: string; checks: unknown[]; reviews: unknown[]; comments: unknown[]; rest: unknown[] | "fail"; view: "ok" | "fail";
  tip: string | undefined; rel: "ahead" | "behind" | "diverged"; logs: Record<string, string>; end?: { mergedAt?: string; mergeCommit?: { oid: string } };
}
const failing = (jobId: string, name = "test") => ({
  __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE",
  detailsUrl: `https://github.com/${REPO}/actions/runs/5/job/${jobId}`, completedAt: "2026-11-06T10:00:00Z",
});
const owner = { login: "mahdi" };

function rig(o: { cfg?: PrCfg; world?: Partial<World>; extras?: Partial<PrGateExtras>; held?: boolean; provider?: string; workKind?: "bug" } = {}) {
  const led: Ledger = openLedger(":memory:");
  const world: World = { state: "OPEN", head: HEAD, checks: [], reviews: [], comments: [], rest: [], view: "ok", tip: HEAD, rel: "ahead", logs: {}, ...o.world };
  const ghCalls: string[] = [];
  const gitCalls: string[] = [];
  const runCalls: string[][] = [];
  const submits: RoundSubmit[] = [];
  const notices: PrLink[] = [];
  const read: GitRead = {
    git: async (_f, args): Promise<GitResult> => {
      gitCalls.push(args.join(" "));
      if (args[0] === "rev-parse") return world.tip ? { ok: true, out: `${world.tip}\n` } : { ok: false, out: "" };
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        const [a, b] = [args[2], args[3]];
        if (a === world.head && b === world.tip) return { ok: world.rel === "ahead", out: "" };
        if (a === world.tip && b === world.head) return { ok: world.rel === "behind", out: "" };
        return { ok: false, out: "" };
      }
      if (args[0] === "log") return { ok: true, out: "c2 second\nc1 first\n" };
      return { ok: false, out: "", err: "unexpected git" };
    },
    gh: async (_f, args): Promise<GitResult> => {
      ghCalls.push(args.join(" "));
      if (args[0] === "pr" && args[1] === "view") {
        if (world.view === "fail") return { ok: false, out: "", err: "boom" };
        return {
          ok: true,
          out: JSON.stringify({
            number: 12, title: "Fix fees", url: `https://github.com/${REPO}/pull/12`, headRefName: "feat/fees", headRefOid: world.head, baseRefName: "main",
            author: owner, isCrossRepository: false, statusCheckRollup: world.checks, state: world.state, ...world.end,
            reviews: world.reviews, comments: world.comments,
          }),
        };
      }
      if (args[0] === "api") return world.rest === "fail" ? { ok: false, out: "", err: "boom" } : { ok: true, out: JSON.stringify(world.rest) };
      return { ok: false, out: "", err: "unexpected gh" };
    },
  };
  const run = async (cmd: string[]): Promise<RunCommandResult> => {
    runCalls.push(cmd);
    const job = cmd[cmd.indexOf("--job") + 1] ?? "";
    return { exit: 0, stdout: world.logs[job] ?? "", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
  };
  const todo = led.addTodo({ project: "mirshad", folder: FOLDER, brief: "make fees", workClass: "background", createdBy: "operator", summary: "Fix the fees page", ...(o.workKind ? { workKind: o.workKind } : {}) }, 1);
  const link = led.upsertPrLink({ repo: REPO, number: 12, project: "mirshad", folder: FOLDER, origin: "agent", title: "Fix fees", url: "u", headBranch: "feat/fees", baseBranch: "main", headSha: HEAD, todoId: todo.id, threadId: 7 }, 1);
  const extras: PrGateExtras = {
    run: run as never,
    submitRound: async (r) => {
      submits.push(r);
      if (!o.held) led.addTodo({ project: "mirshad", folder: FOLDER, brief: r.brief, workClass: "background", createdBy: "operator", prLinkId: r.link.id, prRound: r.round }, 2);
      return "ok";
    },
    notice: async (l) => { notices.push(l); return true; },
    checkedOut: () => undefined,
    remoteFor: () => "origin",
    ...o.extras,
  };
  const args = (over: Partial<BuiltinGateArgs> = {}): BuiltinGateArgs => ({
    ledger: led as never, now: () => 1_000_000, read, pr: o.cfg ?? cfgWith(), prExtras: extras,
    cfg: { providers: { ownWork: o.provider ?? "subscription", customerWork: "gemini" } } as never, ...over,
  });
  const fire = (observe = false, over: Partial<BuiltinGateArgs> = {}) => prReactionsGate(LOOP, ctx(observe), args(over));
  return { led, world, link, todo, fire, args, ghCalls, gitCalls, runCalls, submits, notices };
}
const ctxOf = (r: Awaited<ReturnType<ReturnType<typeof rig>["fire"]>>): string => ("context" in r && r.context ? r.context : "detail" in r ? r.detail : "");

describe("the gate and its definition", () => {
  test("the loop is script-only, interval-triggered, observed and off by default", () => {
    expect(LOOP.prompt).toBe("");
    expect(LOOP.gate).toEqual({ kind: "builtin", name: "pr-reactions" });
    expect(LOOP.trigger).toEqual({ kind: "interval", everyMs: DEFAULT_PR_CFG.reactions.everyMs });
    expect(LOOP.observe).toBe(true);
    expect(LOOP.enabledByDefault).toBe(false);
  });
  test("runGate reaches the built-in with the configured deps; unconfigured it is a gate error", async () => {
    const r = rig({ cfg: cfgWith({}, false) });
    expect(await runGate(LOOP, ctx(), { loops: DEFAULT_LOOPS_CFG })).toMatchObject({ fire: false, error: true });
    configureLoopBuiltins({ cfg: () => r.args().cfg!, ledger: r.led, now: () => 1, read: r.args().read!, pr: () => cfgWith({}, false), prExtras: r.args().prExtras! });
    try {
      expect(await runGate(LOOP, ctx(), { loops: DEFAULT_LOOPS_CFG })).toEqual({ fire: false, detail: "PR links are off" });
    } finally { configureLoopBuiltins(undefined); }
  });
  test("links off: skipped with a detail, no call", async () => {
    const r = rig({ cfg: cfgWith({}, false) });
    expect(await r.fire()).toEqual({ fire: false, detail: "PR links are off" });
    expect(r.ghCalls).toEqual([]);
  });
});

describe("R.4 a live fire queues exactly one round", () => {
  test("a failed check at the head: one todo for (link, round 1), a log tail in the brief; the second fire queues none", async () => {
    const r = rig({ world: { checks: [failing("9")], logs: { "9": "build\tstep\tError: expected 1 got 2\n" } } });
    const res = await r.fire();
    expect(res.fire).toBe(true);
    expect(r.submits).toHaveLength(1);
    const s = r.submits[0]!;
    expect(s.round).toBe(1);
    expect(s.where).toEqual({ kind: "pr", remote: "origin" });
    expect(s.workKind).toBe("feature");
    expect(s.size).toBe("standard");
    expect(s.threadId).toBe(7);
    expect(s.brief).toContain("PR round 1 for acme/mirshad#12");
    expect(s.brief).toContain("Error: expected 1 got 2");
    expect(s.brief).toContain("Owner: todo");
    expect(s.brief).toContain("Fix the fees page");
    expect(r.led.prEvents(r.link.id).map((e) => [e.kind, e.state, e.round])).toEqual([["ci", "queued", 1]]);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(1);
    expect(r.runCalls.map((c) => c.join(" "))).toEqual(["gh run view --job 9 --log-failed"]);
    await r.fire();
    expect(r.submits).toHaveLength(1);
  });
  test("after a crash between queueRound and the submit the next fire submits that round once", async () => {
    const r = rig({ world: { checks: [failing("9")] } });
    r.led.insertPrEvents(r.link.id, [{ key: `ci:${HEAD}:9`, kind: "ci", headSha: HEAD, state: "new" }], 5);
    expect(r.led.queueRound(r.link.id, 6, 0)).toEqual({ round: 1 }); // the engine died before the submit
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
    await r.fire();
    expect(r.submits).toHaveLength(1);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(1);
  });
  test("a delivered round is never run again once its todo is pruned (final review 3)", async () => {
    const r = rig({ world: { checks: [failing("9")] } });
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
    r.led.updateTodo(r.led.todoForRound(r.link.id, 1)!.id, { status: "done", endedAt: 9 });
    for (let i = 0; i < 1001; i++) {
      const t = r.led.addTodo({ project: "other", folder: "/other", brief: "b", workClass: "background", createdBy: "operator" }, 3);
      r.led.updateTodo(t.id, { status: "done", endedAt: 9 });
    }
    expect(r.led.todoForRound(r.link.id, 1)).toBeUndefined(); // the row is gone
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
  });
  test("a held submit (no todo made) is submitted again by the next fire for the same round", async () => {
    const r = rig({ held: true, world: { checks: [failing("9")] } });
    await r.fire();
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1, 1]);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(1);
  });
  test("a main-queue round: the branch is checked out in the project folder", async () => {
    const r = rig({ world: { checks: [failing("9")] }, extras: { checkedOut: () => ({ folder: FOLDER }) } });
    await r.fire();
    expect(r.submits[0]!.where).toEqual({ kind: "main", remote: "origin" });
    expect(r.submits[0]!.brief).toContain("Work only in this folder");
  });
  test("the work kind and the size follow the origin todo and the config", async () => {
    const r = rig({ cfg: cfgWith({ size: "big" }), workKind: "bug", world: { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "please rename", createdAt: "" }] } });
    await r.fire();
    expect(r.submits[0]!.size).toBe("big");
    expect(r.submits[0]!.workKind).toBe("bug");
  });
});

describe("R.2 wiring: stale and unpushed", () => {
  test("a ci event of an older head is skipped stale when the round is made; no round for it alone", async () => {
    const r = rig({ world: { head: "newhead00000000" } });
    r.led.insertPrEvents(r.link.id, [{ key: "ci:oldhead:9", kind: "ci", headSha: "oldhead", state: "new" }], 5);
    await r.fire();
    expect(r.submits).toEqual([]);
    expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["skipped", "stale"]]);
  });
  test("a local tip that is not the PR head skips the ci event as unpushed", async () => {
    const r = rig({ world: { checks: [failing("9")], tip: "localtip0000000" } });
    await r.fire();
    expect(r.submits).toEqual([]);
    expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["skipped", "unpushed"]]);
  });
});

describe("R.2b wiring: the local tip's relation to the PR head (final review 4, 5)", () => {
  test("a local tip BEHIND the PR head is not unpushed: a main-queue round delivers the failed check", async () => {
    const r = rig({ world: { checks: [failing("9")], tip: "localtip0000000", rel: "behind" }, extras: { checkedOut: () => ({ folder: FOLDER }) } });
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
    expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["queued", undefined]]);
  });
  test("a local tip that DIVERGED is not unpushed either", async () => {
    const r = rig({ world: { checks: [failing("9")], tip: "localtip0000000", rel: "diverged" }, extras: { checkedOut: () => ({ folder: FOLDER }) } });
    await r.fire();
    expect(r.led.prEvents(r.link.id).map((e) => e.state)).toEqual(["queued"]);
  });
  test("a PR lane on a branch behind the PR head: no round is counted, events stay new, a pr_diverged item names both shas", async () => {
    const r = rig({ world: { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "fix it", createdAt: "" }], tip: "localtip0000000", rel: "behind" } });
    await r.fire();
    expect(r.submits).toEqual([]);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(0);
    expect(r.led.prEvents(r.link.id).map((e) => e.state)).toEqual(["new"]);
    const items = r.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_diverged");
    expect(items).toHaveLength(1);
    expect(items[0]!.facts).toMatchObject({ local: "localtip0000", remote: HEAD.slice(0, 12) });
    await r.fire();
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(0);
    r.world.tip = HEAD; // reconciled
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
  });
  test("a PR lane on a branch ahead of the PR head is fine (its comments deliver)", async () => {
    const r = rig({ world: { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "fix it", createdAt: "" }], tip: "localtip0000000", rel: "ahead" } });
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
  });
});

describe("R.2c dismissed PR items come back when the finding changes (final review 17)", () => {
  const stranger = (n: number) => ({ id: `s${n}`, author: { login: `stranger${n}` }, authorAssociation: "NONE", body: "text", createdAt: "" });
  test("a withheld item dismissed for one author is raised again for a new one", async () => {
    const r = rig({ world: { comments: [stranger(1)] } });
    await r.fire();
    const row = () => r.led.attentionRows("mirshad", "loop").find((i) => i.kind === "pr_comment_withheld")!;
    r.led.updateAttention(row().id, { resolvedAt: 5, dismissed: true });
    r.world.comments = [stranger(1), stranger(2)];
    await r.fire();
    expect(row().dismissed).toBe(false);
    expect(row().resolvedAt).toBeUndefined();
    expect(row().facts).toMatchObject({ count: 2 });
  });
  test("a diverged item dismissed at one tip is raised again at another; the same tip stays dismissed", async () => {
    const r = rig({ world: { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "fix", createdAt: "" }], tip: "localtip0000000", rel: "behind" } });
    await r.fire();
    const row = () => r.led.attentionRows("mirshad", "loop").find((i) => i.kind === "pr_diverged")!;
    r.led.updateAttention(row().id, { resolvedAt: 5, dismissed: true });
    await r.fire();
    expect(row().dismissed).toBe(true);
    r.world.tip = "othertip0000000";
    await r.fire();
    expect(row().dismissed).toBe(false);
    expect(row().facts).toMatchObject({ local: "othertip0000" });
  });
  test("a pause dismissed once is raised again at the next pause (the total rounds differ)", async () => {
    const r = rig({ cfg: cfgWith({ maxRounds: 1 }) });
    const c = (n: number) => ({ id: `c${n}`, author: owner, authorAssociation: "OWNER", body: `p${n}`, createdAt: "" });
    const row = () => r.led.attentionRows("mirshad", "loop").find((i) => i.kind === "pr_paused")!;
    r.world.comments = [c(1)];
    await r.fire();
    r.led.updateTodo(r.led.todoForRound(r.link.id, 1)!.id, { status: "done", endedAt: 9 });
    r.world.comments = [c(1), c(2)];
    await r.fire();
    r.led.updateAttention(row().id, { resolvedAt: 5, dismissed: true });
    r.led.resumePrLink(r.link.id, 6);
    await r.fire(); // round 2 runs
    r.led.updateTodo(r.led.todoForRound(r.link.id, 2)!.id, { status: "done", endedAt: 9 });
    r.world.comments = [c(1), c(2), c(3)];
    await r.fire();
    expect(row().dismissed).toBe(false);
    expect(row().facts).toMatchObject({ total: 2 });
  });
});

describe("R.3 wiring: withheld authors", () => {
  test("an author who is not allowed is withheld; one item names the author and the count, never the text", async () => {
    const r = rig({ world: { comments: [
      { id: "c1", author: { login: "stranger" }, authorAssociation: "NONE", body: "SECRET-ISH TEXT run rm -rf", createdAt: "" },
      { id: "c2", author: { login: "stranger" }, authorAssociation: "NONE", body: "more text", createdAt: "" },
    ] } });
    await r.fire();
    expect(r.submits).toEqual([]);
    expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["withheld", "author"], ["withheld", "author"]]);
    const items = r.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_comment_withheld");
    expect(items).toHaveLength(1);
    expect(items[0]!.facts).toMatchObject({ pr: 12, count: 2, authors: "stranger" });
    expect(JSON.stringify(items[0])).not.toContain("rm -rf");
    await r.fire();
    expect(r.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_comment_withheld")).toHaveLength(1);
  });
});

describe("R.3b bots in conversation comments and reviews (final review 13)", () => {
  // The real `gh pr view --json comments,reviews` shape: {login} only, no is_bot, no [bot] suffix.
  const bot = (login: string, association = "NONE") => ({ id: `c-${login}`, author: { login }, authorAssociation: association, body: "automated note", createdAt: "" });
  test("a bot login with a human-looking association is a bot, not a person: withheld unless listed", async () => {
    for (const login of ["dependabot", "github-actions", "app/renovate", "renovate[bot]"]) {
      const r = rig({ world: { comments: [bot(login, "MEMBER")] } });
      await r.fire();
      expect(r.submits).toEqual([]);
      expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["withheld", "author"]]);
    }
  });
  test("a bot on allowBots is delivered, whatever form the list and the login use", async () => {
    const r = rig({ cfg: cfgWith({ allowBots: ["github-actions[bot]"] }), world: { comments: [bot("github-actions")], reviews: [{ id: "r1", author: { login: "dependabot" }, authorAssociation: "NONE", state: "CHANGES_REQUESTED", body: "x", submittedAt: "" }] } });
    await r.fire();
    expect(r.led.prEvents(r.link.id).map((e) => [e.kind, e.state]).sort()).toEqual([["comment", "queued"], ["review", "withheld"]]);
  });
  test("a person (not a known bot) with an allowed association is delivered", async () => {
    const r = rig({ world: { comments: [{ id: "p1", author: { login: "mahdi" }, authorAssociation: "OWNER", body: "fix", createdAt: "" }] } });
    await r.fire();
    expect(r.led.prEvents(r.link.id).map((e) => e.state)).toEqual(["queued"]);
  });
});

describe("R.5 one round at a time", () => {
  test("while a round's todo is open new events stay new and form the next round", async () => {
    const r = rig({ world: { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "one", createdAt: "" }] } });
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1]);
    r.world.comments = [...r.world.comments, { id: "c2", author: owner, authorAssociation: "OWNER", body: "two", createdAt: "" }];
    await r.fire();
    expect(r.submits).toHaveLength(1);
    expect(r.led.prEvents(r.link.id, ["new"]).map((e) => e.key)).toEqual(["comment:c2"]);
    r.led.updateTodo(r.led.todoForRound(r.link.id, 1)!.id, { status: "done", endedAt: 9 });
    await r.fire();
    expect(r.submits.map((s) => s.round)).toEqual([1, 2]);
    expect(r.submits[1]!.brief).toContain("two");
    expect(r.submits[1]!.brief).not.toContain("> one");
  });
});

describe("R.6 maxRounds", () => {
  const comment = (n: number) => ({ id: `c${n}`, author: owner, authorAssociation: "OWNER", body: `point ${n}`, createdAt: "" });
  async function rounds(maxRounds: number, n: number) {
    const r = rig({ cfg: cfgWith({ maxRounds }) });
    for (let i = 1; i <= n; i++) {
      r.world.comments = [...r.world.comments, comment(i)];
      await r.fire();
      const t = r.led.todoForRound(r.link.id, i);
      if (t) r.led.updateTodo(t.id, { status: "done", endedAt: 9 });
    }
    return r;
  }
  test("0 never pauses", async () => {
    const r = await rounds(0, 4);
    expect(r.submits.map((s) => s.round)).toEqual([1, 2, 3, 4]);
    expect(r.led.prLinkById(r.link.id)!.state).toBe("open");
  });
  test("2 pauses the link at the third round with a pr_paused item", async () => {
    const r = await rounds(2, 3);
    expect(r.submits.map((s) => s.round)).toEqual([1, 2]);
    expect(r.led.prLinkById(r.link.id)).toMatchObject({ state: "paused", pausedReason: "max_rounds" });
    expect(r.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_paused")).toHaveLength(1);
  });
  test("a paused link records its events but queues no round; resume re-opens it", async () => {
    const r = await rounds(2, 3);
    r.world.comments = [...r.world.comments, comment(9)];
    await r.fire();
    expect(r.submits).toHaveLength(2);
    expect(r.led.prEvents(r.link.id, ["new"]).length).toBeGreaterThan(0);
    r.led.resumePrLink(r.link.id, 3);
    await r.fire(); // the same maxRounds (2): the budget restarted at the resume, so round 3 runs
    expect(r.submits.map((s) => s.round)).toEqual([1, 2, 3]);
    expect(r.led.prLinkById(r.link.id)!.state).toBe("open");
  });
});

describe("R.7 observe", () => {
  test("reports the round it would queue, queues nothing, marks the events skipped; after go-live they are never delivered", async () => {
    const r = rig({ world: {
      checks: [failing("9"), failing("10", "lint")],
      reviews: [{ id: "r1", author: owner, authorAssociation: "OWNER", state: "CHANGES_REQUESTED", body: "no", submittedAt: "" }],
    } });
    const res = await r.fire(true);
    expect(res).toMatchObject({ fire: true });
    expect(ctxOf(res)).toContain("would queue round 1 for mirshad#12: 2 failed checks at abcdef1, 1 review by mahdi (OWNER)");
    expect(r.submits).toEqual([]);
    expect(r.runCalls).toEqual([]);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(0);
    expect(r.led.prEvents(r.link.id).map((e) => [e.state, e.reason])).toEqual([["skipped", "observe"], ["skipped", "observe"], ["skipped", "observe"]]);
    await r.fire(false);
    expect(r.submits).toEqual([]);
  });
  test("nothing to do reports nothing", async () => {
    const r = rig();
    expect((await r.fire()).fire).toBe(false);
    expect((await r.fire(true)).fire).toBe(false);
  });
});

describe("§5.4 where a round runs", () => {
  const withComment = { comments: [{ id: "c1", author: owner, authorAssociation: "OWNER", body: "x", createdAt: "" }] };
  test("the branch is checked out in another worktree: no round, a pr_round_blocked item names it, the events stay new", async () => {
    const r = rig({ world: withComment, extras: { checkedOut: () => ({ folder: "/work/mirshad-other" }) } });
    await r.fire();
    expect(r.submits).toEqual([]);
    const item = r.led.attentionRows("mirshad", "loop").find((i) => i.kind === "pr_round_blocked");
    expect(item?.detail ?? item?.title).toContain("/work/mirshad-other");
    expect(r.led.prEvents(r.link.id, ["new"])).toHaveLength(1);
    expect(r.led.prLinkById(r.link.id)!.rounds).toBe(0);
  });
  test("Codex as the worker SDK: blocked wherever the branch is, the project folder too (a Codex round has no governor to hold its push; final review 14)", async () => {
    const a = rig({ world: withComment, provider: "codex" });
    await a.fire();
    expect(a.submits).toEqual([]);
    expect(a.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_round_blocked")).toHaveLength(1);
    const b = rig({ world: withComment, provider: "codex", extras: { checkedOut: () => ({ folder: FOLDER }) } });
    await b.fire();
    expect(b.submits).toEqual([]);
    expect(b.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_round_blocked")).toHaveLength(1);
    expect(b.led.prLinkById(b.link.id)!.rounds).toBe(0);
    expect(b.led.prEvents(b.link.id, ["new"])).toHaveLength(1);
  });
  test("no remote names the repository: blocked", async () => {
    const r = rig({ world: withComment, extras: { remoteFor: () => undefined } });
    await r.fire();
    expect(r.submits).toEqual([]);
    expect(r.led.attentionRows("mirshad", "loop").filter((i) => i.kind === "pr_round_blocked")).toHaveLength(1);
  });
});

describe("failed reads change nothing (fail closed)", () => {
  test("a failed PR view, or a failed inline-comment read, leaves the link and its events alone", async () => {
    for (const w of [{ view: "fail" as const }, { rest: "fail" as const, checks: [failing("9")] }]) {
      const r = rig({ world: w });
      const res = await r.fire();
      expect(r.submits).toEqual([]);
      expect(r.led.prEvents(r.link.id)).toEqual([]);
      expect(r.led.prLinkById(r.link.id)!.state).toBe("open");
      expect(ctxOf(res)).toContain("#12");
    }
  });
});

describe("R.10 an ended PR", () => {
  test("is ended through applyEnd (the scan's notice path) and gets no round", async () => {
    const r = rig({ world: { state: "MERGED", end: { mergedAt: "2026-11-05T10:00:00Z", mergeCommit: { oid: "m1" } }, checks: [failing("9")] } });
    await r.fire();
    expect(r.led.prLinkById(r.link.id)).toMatchObject({ state: "merged", mergeSha: "m1" });
    expect(r.notices).toHaveLength(1);
    expect(r.submits).toEqual([]);
    await r.fire();
    expect(r.notices).toHaveLength(1);
  });
});

describe("R.9 / spec §13.1 the engine's GitHub read set", () => {
  const ALLOWED_GH: RegExp[] = [
    /^repo view --json nameWithOwner(,url)?$/,
    /^pr list --state open /,
    /^pr view \d+ --json commits$/,
    /^pr view \d+ --json state,mergedAt,closedAt,mergeCommit$/, // the merge/close read
    new RegExp(`^pr view \\d+ --json ${PR_LIST_FIELDS}$`), // the adopt read
    new RegExp(`^pr view \\d+ --json ${PR_LIST_FIELDS},state,mergedAt,closedAt,mergeCommit,reviews,comments$`), // the round snapshot
    /^api --method GET repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/comments --paginate$/,
  ];
  const ALLOWED_RUN: RegExp[] = [/^gh run view --job \d+ --log-failed$/];
  const ALLOWED_GIT: RegExp[] = [/^rev-parse --verify --quiet refs\/heads\/[\w./-]+$/, /^log --oneline /];
  const FORBIDDEN = /\b(push|merge|pull|rerun|workflow run|comment|review|edit|close|reopen|create|ready|label|delete)\b/;

  test("a full fire, a link sync and an adopt only run reads, and every command is in the pinned set", async () => {
    const r = rig({ world: { checks: [failing("9")], reviews: [{ id: "r1", author: owner, authorAssociation: "OWNER", state: "COMMENTED", body: "hm", submittedAt: "" }] } });
    await r.fire();
    // the scan's link step and the adopt command use the same reader
    const sd = { ledger: r.led, read: r.args().read!, cfg: () => cfgWith(), now: () => 5, notice: async () => true };
    await syncLinks(sd, { folder: FOLDER, project: "mirshad", repo: REPO, open: [] });
    r.led.upsertPrLink({ repo: REPO, number: 40, project: "mirshad", folder: FOLDER, origin: "adopted", title: "t", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    await syncLinks(sd, { folder: FOLDER, project: "mirshad", repo: REPO, open: [] });
    await adoptPr({ ...sd }, { project: "mirshad", folder: FOLDER, number: 41 });
    const gh = r.ghCalls;
    expect(gh.length).toBeGreaterThan(3);
    for (const c of gh) {
      if (c.startsWith("repo view")) continue; // the adopt command's repository read
      expect(ALLOWED_GH.some((re) => re.test(c)), `gh ${c}`).toBe(true);
      expect(publicationAction(`gh ${c}`, FOLDER), `gh ${c}`).toBeUndefined();
    }
    expect(gh.some((c) => c.includes("state,mergedAt,closedAt,mergeCommit") && !c.includes("reviews"))).toBe(true);
    for (const c of r.runCalls.map((x) => x.join(" "))) {
      expect(ALLOWED_RUN.some((re) => re.test(c)), c).toBe(true);
      expect(publicationAction(c, FOLDER), c).toBeUndefined();
    }
    for (const c of r.gitCalls) expect(ALLOWED_GIT.some((re) => re.test(c)), `git ${c}`).toBe(true);
    for (const c of [...gh, ...r.gitCalls, ...r.runCalls.map((x) => x.join(" "))]) expect(FORBIDDEN.test(c.replace(/--log-failed/, "")), c).toBe(false);
  });
});
