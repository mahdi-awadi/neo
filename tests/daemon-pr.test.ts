// WCCA W3 T21 (ADR-0097): the daemon's PR wiring. Behaviour tests with fakes for the pieces `daemon.ts` hands
// the gate and the boot (R.4 crash half, N.1 boot half), plus source checks that the daemon wires them, in the
// style of daemon-w2-wiring.test.ts (the full daemon is never started).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import { bootPrReconcile, causeOfThread, noticePost, submitRoundVia } from "../src/engine/pr-wiring";
import type { RoundSubmit } from "../src/engine/pr-reactions";
import type { TodoQueue } from "../src/engine/todo-queue";

const daemon = readFileSync(new URL("../src/daemon.ts", import.meta.url), "utf8");
const telegram = readFileSync(new URL("../src/frontends/telegram.ts", import.meta.url), "utf8");
const web = readFileSync(new URL("../src/frontends/web.ts", import.meta.url), "utf8");
const webChannel = readFileSync(new URL("../src/engine/web-channel.ts", import.meta.url), "utf8");

const on: PrCfg = { ...DEFAULT_PR_CFG, links: { ...DEFAULT_PR_CFG.links, enabled: true } };

function fixture() {
  const ledger = openLedger(":memory:");
  const link = ledger.upsertPrLink({ repo: "acme/gold", number: 7, project: "gold", folder: "/work/gold", origin: "agent", title: "Fix it", url: "u", headBranch: "feat/x", baseBranch: "main" }, 1);
  return { ledger, link };
}
/** A link whose round 1 was queued (events marked) but whose submit never happened: the crash. */
function crashed(ledger: Ledger, linkId: number): void {
  ledger.insertPrEvents(linkId, [{ key: "ci:abc:1", kind: "ci", headSha: "abc", state: "new" }], 2);
  expect(ledger.queueRound(linkId, 3, 0)).toEqual({ round: 1 });
}
const noticeDeps = (ledger: Ledger, posts: string[] = []) => ({ ledger, cfg: () => on, post: async (t: string) => { posts.push(t); return true; }, now: () => 100 });

describe("causeOfThread", () => {
  test("a known thread gives its Cause (the root message is the thread id); an unknown one gives none", () => {
    const { ledger } = fixture();
    ledger.insertThread({ id: 41, origin: "loop", title: "PR", state: "done", createdAt: 1 });
    expect(causeOfThread(ledger)(41)).toEqual({ msgId: 41, threadId: 41 });
    expect(causeOfThread(ledger)(99)).toBeUndefined();
  });
});

describe("submitRoundVia", () => {
  const fakeTodo = (launcher: unknown) => {
    const calls: Array<{ p: Record<string, unknown>; deps: unknown; chat: number }> = [];
    const todo = { launcher: () => launcher, submit: async (p: Record<string, unknown>, deps: unknown, chat: number) => { calls.push({ p, deps, chat }); return "queued"; } } as unknown as TodoQueue;
    return { todo, calls };
  };
  const round = (link: RoundSubmit["link"], where: RoundSubmit["where"], extra: Partial<RoundSubmit> = {}): RoundSubmit =>
    ({ link, round: 2, brief: "do it", where, workKind: "bug", size: "standard", ...extra });

  test("a PR lane round is a side-lane todo of kind pr, carrying its link, round, size and cause", async () => {
    const { link } = fixture();
    const { todo, calls } = fakeTodo({ deps: { d: 1 }, replyChat: 5 });
    const cause = { msgId: 4, threadId: 4 };
    const reply = await submitRoundVia(todo)(round(link, { kind: "pr", remote: "origin" }, { cause, threadId: 4 }));
    expect(reply).toBe("queued");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.p).toMatchObject({ project: "/work/gold", brief: "do it", workClass: "background", workKind: "bug", engineSize: "standard", prLinkId: link.id, prRound: 2, lane: "side", kind: "pr", cause });
    expect(calls[0]!.deps).toEqual({ d: 1 });
    expect(calls[0]!.chat).toBe(5);
  });
  test("a main-queue round has no lane", async () => {
    const { link } = fixture();
    const { todo, calls } = fakeTodo({ deps: {}, replyChat: 5 });
    await submitRoundVia(todo)(round(link, { kind: "main", remote: "origin" }));
    expect(calls[0]!.p).toMatchObject({ prLinkId: link.id, prRound: 2 });
    expect("lane" in calls[0]!.p).toBe(false);
    expect("kind" in calls[0]!.p).toBe(false);
    expect("cause" in calls[0]!.p).toBe(false);
  });
  test("with no launcher yet it throws, so the round stays pending for the next fire", async () => {
    const { link } = fixture();
    const { todo, calls } = fakeTodo(undefined);
    await expect(submitRoundVia(todo)(round(link, { kind: "main", remote: "origin" }))).rejects.toThrow(/launcher/);
    expect(calls).toHaveLength(0);
  });
});

describe("noticePost", () => {
  const send = () => { const sent: Array<[number, string]> = []; return { sent, fn: async (chat: number, text: string) => { sent.push([chat, text]); } }; };
  test("result and alert priorities go to the Decisions chat, progress to the admin DM", async () => {
    const s = send();
    const post = noticePost({ decisionsChatId: () => -100, adminId: () => 7, send: s.fn });
    expect(await post("a", "result")).toBe(true);
    expect(await post("b", "progress")).toBe(true);
    expect(s.sent).toEqual([[-100, "a"], [7, "b"]]);
  });
  test("with no Decisions chat the admin DM serves; with no chat at all, or a failed send, it is not sent (false)", async () => {
    const s = send();
    expect(await noticePost({ decisionsChatId: () => undefined, adminId: () => 7, send: s.fn })("a", "result")).toBe(true);
    expect(s.sent).toEqual([[7, "a"]]);
    expect(await noticePost({ decisionsChatId: () => undefined, adminId: () => undefined, send: s.fn })("a", "result")).toBe(false);
    expect(await noticePost({ decisionsChatId: () => 1, adminId: () => 1, send: undefined })("a", "result")).toBe(false);
    expect(await noticePost({ decisionsChatId: () => 1, adminId: () => 1, send: async () => { throw new Error("429"); } })("a", "result")).toBe(false);
  });
});

describe("bootPrReconcile", () => {
  const where = { checkedOut: () => undefined, remoteFor: () => "origin", ownWork: () => "claude" };
  test("R.4 crash half: a round with queued events and no todo is submitted once at boot", async () => {
    const { ledger, link } = fixture();
    crashed(ledger, link.id);
    ledger.insertThread({ id: 9, origin: "loop", title: "t", state: "done", createdAt: 1 });
    ledger.updatePrLink(link.id, { }, 3);
    const subs: RoundSubmit[] = [];
    const r = await bootPrReconcile({ ledger, cfg: () => on, submitRound: async (s) => { subs.push(s); return "ok"; }, cause: () => undefined, ...where, notice: noticeDeps(ledger) });
    expect(r.submitted).toBe(1);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ round: 1, where: { kind: "pr", remote: "origin" }, size: on.reactions.size });
    expect(subs[0]!.link.id).toBe(link.id);
    expect(subs[0]!.brief).toContain("PR round 1 for acme/gold#7");
  });
  test("a round that already has its todo is not submitted again", async () => {
    const { ledger, link } = fixture();
    crashed(ledger, link.id);
    ledger.addTodo({ project: "gold", folder: "/work/gold", brief: "b", workClass: "background", createdBy: "engine", prLinkId: link.id, prRound: 1 } as never, 4);
    let n = 0;
    const r = await bootPrReconcile({ ledger, cfg: () => on, submitRound: async () => { n++; return "ok"; }, cause: () => undefined, ...where, notice: noticeDeps(ledger) });
    expect([r.submitted, n]).toEqual([0, 0]);
  });
  test("a blocked round (no remote) and a paused link are left to the gate; a submit that throws is contained", async () => {
    const a = fixture();
    crashed(a.ledger, a.link.id);
    let n = 0;
    const blocked = await bootPrReconcile({ ledger: a.ledger, cfg: () => on, submitRound: async () => { n++; return ""; }, cause: () => undefined, ...where, remoteFor: () => undefined, notice: noticeDeps(a.ledger) });
    expect([blocked.submitted, n]).toEqual([0, 0]);
    const b = fixture();
    crashed(b.ledger, b.link.id);
    b.ledger.updatePrLink(b.link.id, { state: "paused", pausedReason: "operator" }, 5);
    expect((await bootPrReconcile({ ledger: b.ledger, cfg: () => on, submitRound: async () => { n++; return ""; }, cause: () => undefined, ...where, notice: noticeDeps(b.ledger) })).submitted).toBe(0);
    const c = fixture();
    crashed(c.ledger, c.link.id);
    const thrown = await bootPrReconcile({ ledger: c.ledger, cfg: () => on, submitRound: async () => { throw new Error("no launcher"); }, cause: () => undefined, ...where, notice: noticeDeps(c.ledger) });
    expect(thrown.submitted).toBe(0);
  });
  test("with links off nothing is submitted", async () => {
    const { ledger, link } = fixture();
    crashed(ledger, link.id);
    let n = 0;
    await bootPrReconcile({ ledger, cfg: () => DEFAULT_PR_CFG, submitRound: async () => { n++; return ""; }, cause: () => undefined, ...where, notice: noticeDeps(ledger) });
    expect(n).toBe(0);
  });
  test("N.1 boot half: a claimed, unsent notice is re-sent once", async () => {
    const { ledger, link } = fixture();
    ledger.updatePrLink(link.id, { state: "merged", mergedAt: 50 }, 6);
    expect(ledger.claimNotice(link.id, 60)).toBe(true);
    const posts: string[] = [];
    const d = { ledger, cfg: () => on, submitRound: async () => "", cause: () => undefined, ...where, notice: noticeDeps(ledger, posts) };
    expect((await bootPrReconcile(d)).resent).toBe(1);
    expect(posts).toHaveLength(1);
    expect((await bootPrReconcile(d)).resent).toBe(0);
  });
});

describe("daemon wiring (source)", () => {
  test("configureLoopBuiltins gets read, pr and the gate extras", () => {
    expect(daemon.match(/configureLoopBuiltins\(\{/g)?.length).toBe(1);
    const at = daemon.indexOf("configureLoopBuiltins({");
    const call = daemon.slice(at, at + 900);
    for (const k of ["read:", "pr: prCfg", "prExtras", "submitRound", "notice:", "engine:", "cause:", "run: runCommand", "checkedOut", "remoteFor"]) expect(call).toContain(k);
  });
  test("both PR loops resolve their trigger from the pr config", () => {
    expect(daemon).toMatch(/const resolveLoop = \(l: LoopDef\): LoopDef => prLoopFor\(/);
  });
  test("the todo queue reads the pr config", () => {
    const at = daemon.indexOf("createTodoQueue({");
    expect(daemon.slice(at, at + 2000)).toContain("pr: prCfg");
  });
  test("the scan gets pr, notice and allowed", () => {
    const at = daemon.indexOf("runScan({");
    const call = daemon.slice(at, at + 700);
    for (const k of ["pr: prCfg", "notice:", "allowed"]) expect(call).toContain(k);
  });
  test("the deps handler is registered once with the ledger, cfg, todo, clock and branch", () => {
    expect(daemon.match(/registerEngineHandler\("deps"/g)?.length).toBe(1);
    const at = daemon.indexOf('registerEngineHandler("deps"');
    const call = daemon.slice(at, at + 260);
    expect(call).toContain("depsHandler(");
    for (const k of ["ledger", "cfg: prCfg", "todo", "now", "depsBranch"]) expect(call).toContain(k);
  });
  test("both frontends get pr wiring and answer an engine decision through answerEngineDecision", () => {
    expect(daemon).toMatch(/pr: prWiring/);
    expect(daemon.match(/pr: prWiring/g)?.length).toBe(2); // telegram reload + web deps
    expect(web).toMatch(/pr: deps\.pr/);
    expect(telegram).toContain("answerEngineDecision(");
    expect(webChannel).toContain("answerEngineDecision(");
  });
  test("boot: resendClaimed and the pending-round submit run through bootPrReconcile, contained", () => {
    expect(daemon.match(/bootPrReconcile\(/g)?.length).toBe(1);
    const at = daemon.indexOf("bootPrReconcile(");
    expect(daemon.slice(Math.max(0, at - 120), at)).toContain("faults.contain(");
  });
});
