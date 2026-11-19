// Plan v2 Q.3: the measured reviewer on every PR of a project the operator names (`review.prProjects`). A new PR head
// is reviewed once in a detached worktree, the findings go to `review_findings` (fix rate), and ONE card per PR
// carries them. Nothing is posted to GitHub unless the operator taps Post: the post is a fake here.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { raiseOperatorDecision } from "../src/engine/dispatch";
import { answerEngineDecision, registerEngineHandler, type EngineDecisionDeps } from "../src/engine/engine-decisions";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import { DEFAULT_PROOF_CFG } from "../src/engine/proof-cfg";
import { prReviewBody, prReviewHandler, prReviewPass, PR_REVIEW_KIND, type PrReviewSeam } from "../src/engine/pr-review";
import type { ReviewInput, ReviewResult, Deficiency } from "../src/engine/review";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import { LOOPS } from "../src/engine/loops";
import type { NeoConfig } from "../src/config";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const tick = () => new Promise((r) => setTimeout(r, 20));

function repo() {
  const root = mkdtempSync(join(tmpdir(), "neo-prr-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "one\ntwo\nthree\nfour\nfive\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  sh(dir, "checkout", "-qb", "feature");
  writeFileSync(join(dir, "a.ts"), "one\nTWO\nthree\nfour\nfive\n");
  sh(dir, "commit", "-qam", "change two");
  const head = sh(dir, "rev-parse", "HEAD");
  sh(dir, "checkout", "-q", "main");
  return { root, dir, head };
}

const def = (over: Partial<Deficiency> = {}): Deficiency => ({ severity: "major", file: "a.ts", line: 2, text: "TWO is not tested", ...over });

function rig(o: { projects?: string[]; answers?: Deficiency[][]; called?: boolean } = {}) {
  const { root, dir, head } = repo();
  const led: Ledger = openLedger(":memory:");
  let clock = 1_000_000;
  const link = led.upsertPrLink({
    repo: "me/proj", number: 12, project: "proj", folder: dir, origin: "agent", title: "Change two", url: "https://github.com/me/proj/pull/12",
    headBranch: "feature", baseBranch: "main", headSha: head,
  }, clock);
  const inputs: ReviewInput[] = [];
  let n = 0;
  const seam: PrReviewSeam = {
    review: async (i: ReviewInput): Promise<ReviewResult> => {
      inputs.push(i);
      const list = o.answers?.[Math.min(n++, (o.answers?.length ?? 1) - 1)] ?? [def()];
      return o.called === false ? { called: false, deficiencies: [], costUsd: 0, error: "down" } : { called: true, deficiencies: list, costUsd: 0.1 };
    },
  };
  const said: string[] = [];
  const engine: EngineDecisionDeps = {
    ledger: led, chatId: 5, now: () => clock, raise: (p) => raiseOperatorDecision({ ledger: led }, p), say: (_c, t) => void said.push(t),
  };
  const wtRoot = join(root, "wt");
  const cfg = {
    verify: { ...DEFAULT_VERIFY_CFG, worktreeRoot: wtRoot },
    review: { ...DEFAULT_PROOF_CFG.review, prProjects: o.projects ?? ["proj"] },
  } as unknown as NeoConfig;
  const posts: Array<{ folder: string; repo: string; number: number; body: string }> = [];
  registerEngineHandler(PR_REVIEW_KIND, prReviewHandler({ ledger: led, post: async (p) => { posts.push(p); return true; } }));
  const pass = (observe = false) => prReviewPass({ ledger: led, cfg, now: clock, seam: { ...seam, engine }, observe });
  const cards = () => led.listOpenDecisions().filter((d) => d.orderId?.startsWith(`engine:${PR_REVIEW_KIND}:`));
  const move = (text: string) => {
    sh(dir, "checkout", "-q", "feature");
    writeFileSync(join(dir, "a.ts"), text);
    sh(dir, "commit", "-qam", "next");
    const h = sh(dir, "rev-parse", "HEAD");
    sh(dir, "checkout", "-q", "main");
    led.updatePrLink(link.id, { headSha: h }, clock);
    return h;
  };
  return { led, link, inputs, said, posts, pass, cards, move, dir, head, wtRoot, advance: (ms: number) => { clock += ms; } };
}

describe("Q.3 the review pass", () => {
  test("off by default: no project named, nothing reviewed", async () => {
    const r = rig({ projects: [] });
    expect(await r.pass()).toEqual({ lines: [], notes: [] });
    expect(r.inputs).toHaveLength(0);
  }, 60_000);

  test("a new head is reviewed once, in a detached worktree that is removed; one card names the findings", async () => {
    const r = rig();
    const out = await r.pass();
    expect(out.lines[0]).toContain("reviewed proj#12");
    expect(r.inputs).toHaveLength(1);
    expect(r.inputs[0]!.diff).toContain("+TWO");
    expect(r.inputs[0]!.orderId).toBe(`pr:${r.link.id}`);
    expect(r.inputs[0]!.brief).not.toContain("Change two"); // third-party PR text never reaches the reviewer brief
    expect(existsSync(r.wtRoot) ? readdirSync(r.wtRoot) : []).toEqual([]);
    const v = r.led.verificationsForOrder(`pr:${r.link.id}`);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ trigger: "pr_review", headSha: r.head, result: "fail" });
    expect(r.led.openFindings({ orderId: `pr:${r.link.id}` })).toHaveLength(1);
    expect(r.cards()).toHaveLength(1);
    expect(r.said.join("\n")).toContain("- [major] a.ts:2: TWO is not tested"); // the list goes in the line before the card
    // The same head is not reviewed again.
    await r.pass();
    expect(r.inputs).toHaveLength(1);
    expect(r.cards()).toHaveLength(1);
  }, 60_000);

  test("observe: says what it would review and reviews nothing", async () => {
    const r = rig();
    const out = await r.pass(true);
    expect(out.lines[0]).toContain("observe · would review proj#12");
    expect(r.inputs).toHaveLength(0);
  }, 60_000);

  test("a clean review raises no card", async () => {
    const r = rig({ answers: [[]] });
    await r.pass();
    expect(r.cards()).toHaveLength(0);
    expect(r.led.verificationsForOrder(`pr:${r.link.id}`)[0]!.result).toBe("pass");
  }, 60_000);

  test("the reviewer did not run: recorded unavailable, no card, the head is not retried", async () => {
    const r = rig({ called: false });
    await r.pass();
    expect(r.led.verificationsForOrder(`pr:${r.link.id}`)[0]!.result).toBe("unavailable");
    expect(r.cards()).toHaveLength(0);
    await r.pass();
    expect(r.inputs).toHaveLength(1);
  }, 60_000);

  test("a new head: the old finding is resolved (fixed) by the diff, and the one card is replaced", async () => {
    const r = rig({ answers: [[def()], [def({ file: "b.ts", line: 40, text: "the error path has no test" })]] });
    await r.pass();
    const first = r.cards()[0]!;
    r.move("one\nTwo\nthree\nfour\nfive\n");
    await r.pass();
    expect(r.inputs).toHaveLength(2);
    const stats = r.led.findingStats({ since: 0, until: Number.MAX_SAFE_INTEGER });
    expect(stats.map((s) => s.status).sort()).toEqual(["fixed", "open"]);
    const open = r.cards();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first.id);
  }, 60_000);

  test("held by the budget reserve: nothing is reviewed; the next fire reviews", async () => {
    const r = rig();
    let held = true;
    const { prReviewPass: pass } = await import("../src/engine/pr-review");
    const args = (h: boolean) => ({ ledger: r.led, cfg: { verify: { ...DEFAULT_VERIFY_CFG, worktreeRoot: r.wtRoot }, review: { prProjects: ["proj"] } } as unknown as NeoConfig, now: 1, observe: false,
      seam: { review: async () => ({ called: true, deficiencies: [], costUsd: 0 }), held: () => h } });
    expect((await pass(args(held))).notes[0]).toContain("budget reserve");
    expect(r.led.verificationsForOrder(`pr:${r.link.id}`)).toHaveLength(0);
    held = false;
    await pass(args(held));
    expect(r.led.verificationsForOrder(`pr:${r.link.id}`)).toHaveLength(1);
  }, 60_000);

  test("a head that is not in the local clone is skipped (no fetch), with a note", async () => {
    const r = rig();
    r.led.updatePrLink(r.link.id, { headSha: "f".repeat(40) }, 1);
    const out = await r.pass();
    expect(out.notes[0]).toContain("not in the local clone");
    expect(r.inputs).toHaveLength(0);
  }, 60_000);

  test("the loop is script-only, observed and off by default", () => {
    const loop = LOOPS.find((l) => l.name === "pr-review")!;
    expect(loop.gate).toEqual({ kind: "builtin", name: "pr-review" });
    expect(loop.enabledByDefault).toBe(false);
    expect(loop.observe).toBe(true);
    expect(loop.trigger).toEqual({ kind: "interval", everyMs: DEFAULT_PR_CFG.reactions.everyMs });
  });
});

describe("Q.3 the card: nothing is posted without the operator's tap", () => {
  const post = "Post as a PR comment";
  const skip = "Do not post";
  const tap = (r: ReturnType<typeof rig>, label: string, via: "telegram" | "web" | "engine" | "company") => {
    const dec = r.cards()[0]!;
    expect(r.led.claimDecision(dec.id, label, { via }).won).toBe(true);
    answerEngineDecision({ ledger: r.led, chatId: 5, raise: async () => "", say: (_c, t) => void r.said.push(t) }, r.led.decisionById(dec.id)!, label);
    return dec.id;
  };

  test("a tap on Post posts ONE comment with the findings; a second answer posts nothing", async () => {
    const r = rig();
    await r.pass();
    const id = tap(r, post, "telegram");
    await tick();
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]).toMatchObject({ folder: r.dir, repo: "me/proj", number: 12 });
    expect(r.posts[0]!.body).toContain("TWO is not tested");
    expect(r.posts[0]!.body).toContain(r.head.slice(0, 12));
    // A replay of the same answer (a double tap that reached the handler twice) posts nothing more.
    answerEngineDecision({ ledger: r.led, chatId: 5, raise: async () => "" }, r.led.decisionById(id)!, post);
    await tick();
    expect(r.posts).toHaveLength(1);
  }, 60_000);

  test("Do not post, a typed answer, or an answer not made by the operator posts nothing", async () => {
    for (const [label, via] of [[skip, "telegram"], ["later maybe", "web"], [post, "engine"], [post, "company"]] as const) {
      const r = rig();
      await r.pass();
      tap(r, label, via);
      await tick();
      expect(r.posts).toHaveLength(0);
    }
  }, 60_000);

  test("a tap after the head moved posts nothing and says so", async () => {
    const r = rig();
    await r.pass();
    r.move("one\nTwo\nthree\nfour\nfive\n");
    tap(r, post, "telegram");
    await tick();
    expect(r.posts).toHaveLength(0);
    expect(r.said.join("\n")).toContain("moved");
  }, 60_000);

  test("the comment body: the head and one line per finding", () => {
    expect(prReviewBody("abcdef0123456789", [{ severity: "blocker", file: "x.ts", line: 4, text: "wrong" }, { severity: "major", text: "no test" }]))
      .toBe("Neo review at abcdef012345: 2 findings\n\n- **blocker** `x.ts:4`: wrong\n- **major**: no test");
  });
});
