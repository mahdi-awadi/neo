// W3 T22 (ADR-0097): the end-to-end check. Fakes for `gh` and the todo queue, real temp git repos for the PR lane,
// a scratch ledger. No GitHub write anywhere: the fake `gh` answers reads only and every call is recorded and checked.
//   1. a dependency set -> one card -> "test minor" -> one todo per group
//   2. an agent PR -> link -> a failed check -> one round todo -> a `pr` lane worktree -> the lane's push escalates
//      -> the PR ends -> one notice
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { answerEngineDecision, registerEngineHandler, type EngineDecisionDeps } from "../src/engine/engine-decisions";
import { depUpdatesGate, depsHandler, type DepsHandlerDeps } from "../src/engine/deps-loop";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import { prReactionsGate, type PrGateExtras, type RoundSubmit } from "../src/engine/pr-reactions";
import { syncLinks } from "../src/engine/pr-links";
import { createPrWorktree } from "../src/engine/lane-worktree";
import { decide, type GovernorCtx } from "../src/engine/governor";
import { laneVerdict, type SessionLane } from "../src/engine/lanes";
import { publicationAction } from "../src/engine/github-actions-policy";
import { LOOPS } from "../src/engine/loops";
import type { BuiltinGateArgs } from "../src/engine/loop-gate";
import type { GitRead, GitResult } from "../src/engine/git-read";
import type { RunCommandResult } from "../src/engine/run-command";
import type { PrFacts, PrLink } from "../src/engine/pr-types";

const T0 = Date.UTC(2026, 10, 2, 9);
const tick = () => new Promise((r) => setTimeout(r, 0));
const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
const commit = (dir: string, file: string, text: string, msg: string) => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", "-A");
  sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", msg);
};
/** Every `gh` call a fake saw. A GitHub write would be a `publicationAction`; none may appear. */
function assertReadOnly(calls: string[]) {
  for (const c of calls) expect(publicationAction(`gh ${c}`, "/tmp"), c).toBeUndefined();
}

describe("1. dependency updates: one set, one card, one todo per group", () => {
  test("two projects with open bot PRs -> one card -> test minor -> one todo for the group that has a minor update", async () => {
    const led: Ledger = openLedger(":memory:");
    const pr: PrCfg = { ...DEFAULT_PR_CFG, deps: { ...DEFAULT_PR_CFG.deps, enabled: true } };
    const subs: { project: string; brief: string; workKind?: string }[] = [];
    const todo = {
      launcher: () => ({ deps: {} as never, replyChat: 1 }),
      submit: async (p: { project: string; brief: string; workClass: string; workKind?: string }) => {
        subs.push(p);
        const t = led.addTodo({ project: p.project.split("/").pop()!, folder: p.project, brief: p.brief, workClass: "background", createdBy: "operator" }, T0);
        return `Queued todo #${t.id}`;
      },
    };
    const engine: EngineDecisionDeps = {
      ledger: led, chatId: 5, now: () => T0, raise: (p) => raiseOperatorDecision({ ledger: led }, p), say: () => {},
    };
    const hd: DepsHandlerDeps = { ledger: led, cfg: () => pr, todo: () => todo as never, now: () => T0 };
    registerEngineHandler("deps", depsHandler(hd));
    const add = (project: string, n: number, f: Record<string, string | number>) =>
      led.insertAttention({
        project, folder: `/home/${project}`, source: "github", kind: "pr_open", key: String(n), title: `PR #${n}`, severity: "low", url: `u${n}`,
        facts: { pr: n, bot: 1, base: "main", ci: "success", grouped: 1, ...f },
      }, T0);
    add("shop", 1, { dep: "lodash", from: "1.0.0", to: "1.1.0", jump: "minor" });
    add("shop", 2, { dep: "react", from: "18.0.0", to: "19.0.0", jump: "major" });
    add("blog", 3, { dep: "left-pad", from: "1.0.0", to: "2.0.0", jump: "major" });
    for (const p of ["shop", "blog"]) led.insertAttention({ project: p, folder: `/home/${p}`, source: "github", kind: "dep_updates", key: "main", title: "deps", severity: "low" }, T0);

    const loop = LOOPS.find((l) => l.name === "dep-updates")!;
    const args: BuiltinGateArgs = { ledger: led as never, now: () => T0, pr, prExtras: { engine } };
    expect((await depUpdatesGate(loop, { observe: false, how: "scheduled" }, args)).fire).toBe(true);
    await depUpdatesGate(loop, { observe: false, how: "scheduled" }, args);
    const cards = led.listOpenDecisions().filter((d) => d.orderId?.startsWith("engine:deps:"));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toBe("Dependency updates: 3 waiting in 2 projects");

    answerEngineDecision(engine, led.decisionById(cards[0]!.id)!, "Test minor and patch here");
    await tick();
    expect(subs).toHaveLength(1); // blog has only a major: nothing to test there
    expect(subs[0]!.project).toBe("/home/shop");
    expect(subs[0]!.workKind).toBe("chore");
    expect(subs[0]!.brief).toContain("lodash 1.0.0 → 1.1.0 (minor)");
    expect(subs[0]!.brief).not.toContain("react");
    expect(subs[0]!.brief).toContain("Do not merge or pull the bot branches");
    expect(led.todoById(1)).toBeDefined();
  });
});

describe("2. an agent PR end to end", () => {
  test("link -> failed check -> one round todo -> pr lane worktree -> push escalates -> PR ends -> one notice", async () => {
    // real repos: a bare origin with feat/x, the project clone on dev
    const base = mkdtempSync(join(tmpdir(), "neo-w3e2e-"));
    const origin = join(base, "origin.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "dev", origin]);
    const project = join(base, "proj");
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
    const HEAD = sh(other, "rev-parse", "HEAD");

    const REPO = "acme/proj";
    const led: Ledger = openLedger(":memory:");
    const t = led.addTodo({ project: "proj", folder: project, brief: "make fees", workClass: "background", createdBy: "operator", summary: "Fix the fees page" }, 1);
    led.recordOrder({ id: "o1", source: "neo", folder: project, task: "t", chatId: -2, createdAt: 10 } as never, {});
    led.recordOutcome("o1", "done", "s", 11);
    led.setOrderStart("o1", { baseSha: "b0", todoId: t.id });
    led.setOrderEnd("o1", { headSha: HEAD });

    const cfg: PrCfg = { ...DEFAULT_PR_CFG, links: { enabled: true } };
    const calls: string[] = [];
    const failing = {
      __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE",
      detailsUrl: `https://github.com/${REPO}/actions/runs/5/job/9`, completedAt: "2026-11-06T10:00:00Z",
    };
    const view = (extra: object) => JSON.stringify({
      number: 12, title: "Fix fees", url: `https://github.com/${REPO}/pull/12`, headRefName: "feat/x", headRefOid: HEAD, baseRefName: "dev",
      author: { login: "mahdi" }, isCrossRepository: false, statusCheckRollup: [failing], state: "OPEN", reviews: [], comments: [], ...extra,
    });
    const read: GitRead = {
      git: async (_f, a): Promise<GitResult> => {
        if (a[0] === "rev-parse") return { ok: true, out: `${HEAD}\n` };
        if (a[0] === "log" && a[1] === "--no-merges") return { ok: true, out: `${HEAD} 99999999999\n` }; // the order's own commit
        if (a[0] === "log") return { ok: true, out: "c1 feat\n" };
        return { ok: false, out: "" };
      },
      gh: async (_f, a): Promise<GitResult> => {
        calls.push(a.join(" "));
        const k = a.join(" ");
        if (k === "pr view 12 --json commits") return { ok: true, out: JSON.stringify({ commits: [{ oid: HEAD }] }) };
        if (k === "pr view 12 --json state,mergedAt,closedAt,mergeCommit") {
          return { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-07T10:00:00Z", mergeCommit: { oid: "m1" } }) };
        }
        if (a[0] === "pr" && a[1] === "view") return { ok: true, out: view({}) };
        if (a[0] === "api") return { ok: true, out: "[]" };
        return { ok: false, out: "", err: "unexpected gh" };
      },
    };
    const notices: PrLink[] = [];
    const sync = (open: PrFacts[]) => syncLinks(
      { ledger: led, read, cfg: () => cfg, now: () => 1000, notice: async (l) => { notices.push(l); return true; } },
      { folder: project, project: "proj", repo: REPO, open },
    );
    const facts: PrFacts = {
      repo: REPO, number: 12, title: "Fix fees", url: `https://github.com/${REPO}/pull/12`, isDraft: false, isFork: false,
      author: { login: "mahdi", isBot: false }, headBranch: "feat/x", headSha: HEAD, baseBranch: "dev", labels: [], checks: [],
      createdAt: "", updatedAt: "",
    };

    // link
    const linked = await sync([facts]);
    expect(linked.errors).toEqual([]);
    const link = led.prLinkByPr(REPO, 12)!;
    expect(linked.linked).toEqual([link.id]);
    expect(link).toMatchObject({ origin: "agent", state: "open", orderId: "o1", todoId: t.id, project: "proj" });

    // a failed check -> exactly one round todo
    const submits: RoundSubmit[] = [];
    const extras: PrGateExtras = {
      run: (async (): Promise<RunCommandResult> => ({ exit: 0, stdout: "build\tstep\tError: expected 1 got 2\n", stderr: "", timedOut: false, truncated: false, durationMs: 1 })) as never,
      submitRound: async (r) => {
        submits.push(r);
        led.addTodo({ project: "proj", folder: project, brief: r.brief, workClass: "background", createdBy: "operator", prLinkId: r.link.id, prRound: r.round }, 2);
        return "ok";
      },
      notice: async (l) => { notices.push(l); return true; },
      checkedOut: () => undefined,
      remoteFor: () => "origin",
    };
    const gateArgs: BuiltinGateArgs = {
      ledger: led as never, now: () => 1_000_000, read, pr: cfg, prExtras: extras,
      cfg: { providers: { ownWork: "subscription", customerWork: "gemini" } } as never,
    };
    const loop = LOOPS.find((l) => l.name === "pr-reactions")!;
    expect((await prReactionsGate(loop, { observe: false, how: "scheduled" }, gateArgs)).fire).toBe(true);
    await prReactionsGate(loop, { observe: false, how: "scheduled" }, gateArgs);
    expect(submits).toHaveLength(1);
    expect(submits[0]!.round).toBe(1);
    expect(submits[0]!.where).toEqual({ kind: "pr", remote: "origin" });
    expect(submits[0]!.brief).toContain("Error: expected 1 got 2");
    expect(led.prLinkById(link.id)!.rounds).toBe(1);

    // the round runs in a pr lane worktree on the PR's branch; its push is the one allowed form and it escalates
    const wt = createPrWorktree(project, "feat/x", "origin", join(base, "lanes"), "proj-pr-12");
    if ("error" in wt) throw new Error(wt.error);
    expect(sh(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(sh(project, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev"); // the main folder is untouched
    const lane: SessionLane = { kind: "pr", projectFolder: project, pr: { branch: "feat/x", remote: "origin", linkId: link.id } };
    expect(laneVerdict("Bash", { command: "git push origin feat/x" }, { folder: wt.path, lane })).toBeUndefined();
    const ctx = { folder: wt.path, outOfFolderWrites: "allow", projectFence: { root: base }, lane } as GovernorCtx;
    expect("escalate" in decide("Bash", { command: "git push origin feat/x" }, ctx)).toBe(true);
    expect(decide("Bash", { command: "git push -f origin feat/x" }, ctx)).toHaveProperty("deny");

    // the PR ends -> one notice, and a later sync sends none
    const ended = await sync([]);
    expect(ended.ended).toEqual([link.id]);
    expect(led.prLinkById(link.id)).toMatchObject({ state: "merged" });
    await sync([]);
    expect(notices.filter((n) => n.id === link.id)).toHaveLength(1);

    // Neo wrote nothing to GitHub
    assertReadOnly(calls);
  });
});
