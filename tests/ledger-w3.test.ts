import { test, expect, describe } from "bun:test";
import { openLedger, type Ledger } from "../src/engine/ledger";
import type { Claim } from "../src/engine/verdict";

const mem = (): Ledger => openLedger(":memory:");
const base = { repo: "o/r", number: 7, project: "p", folder: "/f", origin: "agent" as const, title: "T", url: "https://x/7", headBranch: "feat/x", baseBranch: "main" };
const claim = (): Claim => ({ status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] });
const order = (led: Ledger, id: string, o: { at?: number; folder?: string; base?: string; head?: string; verdict?: "ready"; todoId?: number } = {}) => {
  led.recordOrder({ id, source: "neo", folder: o.folder ?? "/f", task: "t", chatId: -2, createdAt: o.at ?? 1 });
  led.recordOutcome(id, "done", "s", (o.at ?? 1) + 1);
  led.setOrderStart(id, { ...(o.base ? { baseSha: o.base } : {}), ...(o.todoId !== undefined ? { todoId: o.todoId } : {}) });
  led.setOrderEnd(id, { ...(o.head ? { headSha: o.head } : {}), ...(o.verdict ? { verdict: o.verdict } : {}) });
};
const todo = (led: Ledger, extra: Record<string, unknown> = {}) =>
  led.addTodo({ project: "p", folder: "/f", brief: "b", workClass: "background", createdBy: "operator", ...extra });

describe("F.2 pr links", () => {
  test("upsert keeps one row per (repo, number) and never changes origin or owner", () => {
    const led = mem();
    const a = led.upsertPrLink({ ...base, todoId: 3, orderId: "o1", sdkSessionId: "s1", sdkProvider: "subscription", threadId: 9, headSha: "h1" }, 100);
    expect(a).toMatchObject({ id: 1, state: "open", rounds: 0, origin: "agent", todoId: 3, orderId: "o1", sdkSessionId: "s1", sdkProvider: "subscription", threadId: 9, headSha: "h1", createdAt: 100, updatedAt: 100 });
    expect(a.pausedReason).toBeUndefined();
    expect("mergedAt" in a).toBe(false);
    const b = led.upsertPrLink({ ...base, origin: "adopted", todoId: 99, title: "T2", headBranch: "feat/y", baseBranch: "dev", url: "https://x/7b", headSha: "h2" }, 200);
    expect(b.id).toBe(1);
    expect(b).toMatchObject({ title: "T2", headBranch: "feat/y", baseBranch: "dev", url: "https://x/7b", headSha: "h2", updatedAt: 200, createdAt: 100, origin: "agent", todoId: 3 });
    expect(led.prLinks({}).length).toBe(1);
  });
  test("readers: by id, by PR, by state and project", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.upsertPrLink({ ...base, number: 8, project: "q" }, 2);
    expect(led.prLinkById(2)?.number).toBe(8);
    expect(led.prLinkById(99)).toBeUndefined();
    expect(led.prLinkByPr("o/r", 7)?.id).toBe(1);
    expect(led.prLinkByPr("o/r", 70)).toBeUndefined();
    led.updatePrLink(1, { state: "merged", mergedAt: 5, mergeSha: "m" }, 6);
    expect(led.prLinks({ state: "open" }).map((l) => l.id)).toEqual([2]);
    expect(led.prLinks({ project: "p" }).map((l) => l.id)).toEqual([1]);
    expect(led.prLinks({ state: "merged", project: "p" })[0]).toMatchObject({ mergedAt: 5, mergeSha: "m", updatedAt: 6 });
  });
  test("updatePrLink writes given fields; null clears; an unknown id changes nothing", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.updatePrLink(1, { state: "paused", pausedReason: "operator", lastRoundVerdict: "ready" }, 2);
    expect(led.prLinkById(1)).toMatchObject({ state: "paused", pausedReason: "operator", lastRoundVerdict: "ready" });
    led.updatePrLink(1, { state: "open", pausedReason: null, noticeSentAt: null }, 3);
    const l = led.prLinkById(1)!;
    expect(l.state).toBe("open");
    expect("pausedReason" in l).toBe(false);
    expect(() => led.updatePrLink(99, { state: "closed" }, 3)).not.toThrow();
    led.updatePrLink(1, {}, 9);
    expect(led.prLinkById(1)?.updatedAt).toBe(3);
  });
});

describe("F.3 pr events and rounds", () => {
  const ev = (key: string, over: Record<string, unknown> = {}) => ({ key, kind: "ci" as const, state: "new" as const, ...over });
  test("insertPrEvents ignores a known key and returns the new keys", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    expect(led.insertPrEvents(1, [ev("a", { headSha: "h", author: "bob", association: "OWNER" }), ev("b", { state: "withheld", reason: "author" })], 10)).toEqual(["a", "b"]);
    expect(led.insertPrEvents(1, [ev("a", { state: "skipped" }), ev("c")], 11)).toEqual(["c"]);
    const all = led.prEvents(1);
    expect(all.map((e) => e.key)).toEqual(["a", "b", "c"]);
    expect(all[0]).toMatchObject({ linkId: 1, key: "a", kind: "ci", headSha: "h", author: "bob", association: "OWNER", state: "new", seenAt: 10 });
    expect(all[1]).toMatchObject({ state: "withheld", reason: "author" });
    expect(led.prEvents(1, ["withheld"]).map((e) => e.key)).toEqual(["b"]);
    expect(led.prEvents(1, ["new", "withheld"]).length).toBe(3);
  });
  test("queueRound marks only new events, bumps rounds once, in one step", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a"), ev("b"), ev("w", { state: "withheld", reason: "author" }), ev("s", { state: "skipped", reason: "stale" })], 10);
    expect(led.queueRound(1, 20, 0)).toEqual({ round: 1 });
    expect(led.prLinkById(1)?.rounds).toBe(1);
    const byKey = Object.fromEntries(led.prEvents(1).map((e) => [e.key, e]));
    expect([byKey.a!.state, byKey.a!.round, byKey.b!.state, byKey.b!.round]).toEqual(["queued", 1, "queued", 1]);
    expect(byKey.w!.state).toBe("withheld");
    expect(byKey.s!.state).toBe("skipped");
    expect(led.queueRound(1, 21, 0)).toBeUndefined(); // no new event, nothing changes
    expect(led.prLinkById(1)?.rounds).toBe(1);
    led.insertPrEvents(1, [ev("c")], 22);
    expect(led.queueRound(1, 23, 0)).toEqual({ round: 2 });
  });
  test("queueRound refuses an unknown link and a link that is not open", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a")], 1);
    expect(led.queueRound(99, 2, 0)).toBeUndefined();
    led.updatePrLink(1, { state: "paused", pausedReason: "operator" }, 2);
    expect(led.queueRound(1, 3, 0)).toBeUndefined();
    expect(led.prEvents(1)[0]!.state).toBe("new");
  });
  test("maxRounds reached pauses the link and marks nothing; maxRounds 0 never pauses", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a")], 1);
    expect(led.queueRound(1, 2, 1)).toEqual({ round: 1 });
    led.insertPrEvents(1, [ev("b")], 3);
    expect(led.queueRound(1, 4, 1)).toEqual({ paused: true });
    expect(led.prLinkById(1)).toMatchObject({ state: "paused", pausedReason: "max_rounds", rounds: 1 });
    expect(led.prEvents(1, ["new"]).map((e) => e.key)).toEqual(["b"]);
    const l2 = mem();
    l2.upsertPrLink(base, 1);
    for (let i = 0; i < 5; i++) { l2.insertPrEvents(1, [ev(`k${i}`)], i); expect(l2.queueRound(1, i, 0)).toEqual({ round: i + 1 }); }
  });
  test("skipEvents moves new events with a reason", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a"), ev("b")], 1);
    led.skipEvents(1, ["a", "zzz"], "observe");
    expect(led.prEvents(1).map((e) => [e.key, e.state, e.reason])).toEqual([["a", "skipped", "observe"], ["b", "new", undefined]]);
    led.queueRound(1, 2, 0);
    led.skipEvents(1, ["b"], "stale"); // already queued: unchanged
    expect(led.prEvents(1, ["queued"]).map((e) => e.key)).toEqual(["b"]);
  });
});

describe("round budget and delivered rounds (final review 3, 11)", () => {
  const ev = (key: string) => ({ key, kind: "ci" as const, state: "new" as const });
  test("maxRounds counts the rounds since the last resume (roundsBase), not the total", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a")], 1);
    expect(led.queueRound(1, 2, 1)).toEqual({ round: 1 });
    led.insertPrEvents(1, [ev("b")], 3);
    expect(led.queueRound(1, 4, 1)).toEqual({ paused: true });
    led.resumePrLink(1, 5);
    expect(led.prLinkById(1)).toMatchObject({ state: "open", rounds: 1, roundsBase: 1 });
    expect(led.queueRound(1, 6, 1)).toEqual({ round: 2 });
    led.insertPrEvents(1, [ev("c")], 7);
    expect(led.queueRound(1, 8, 1)).toEqual({ paused: true });
  });
  test("a todo made for a round records it as delivered on the link, and it stays after the todo is gone", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    expect(led.prLinkById(1)?.deliveredRound).toBe(0);
    const t = todo(led, { prLinkId: 1, prRound: 1 });
    expect(led.prLinkById(1)?.deliveredRound).toBe(1);
    led.updateTodo(t.id, { status: "done" });
    expect(led.prLinkById(1)?.deliveredRound).toBe(1);
  });
});

describe("releasePrRound (final review 9)", () => {
  const ev = (key: string) => ({ key, kind: "ci" as const, state: "new" as const });
  test("a counted round whose todo could not start goes back: events new, rounds and delivered rolled back, the pair free again", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a")], 1);
    expect(led.queueRound(1, 2, 0)).toEqual({ round: 1 });
    const t = todo(led, { prLinkId: 1, prRound: 1 });
    led.updateTodo(t.id, { status: "failed" });
    led.releasePrRound(1, 1, 3);
    expect(led.prEvents(1).map((e) => [e.state, e.round])).toEqual([["new", undefined]]);
    expect(led.prLinkById(1)).toMatchObject({ rounds: 0, deliveredRound: 0 });
    expect(led.todoForRound(1, 1)).toBeUndefined();
    expect(led.queueRound(1, 4, 0)).toEqual({ round: 1 });
    expect(() => todo(led, { prLinkId: 1, prRound: 1 })).not.toThrow(); // the failed row no longer holds the pair
    expect(led.todoById(t.id)?.status).toBe("failed"); // and it is kept
  });
  test("a round that is not the newest only frees its events", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    led.insertPrEvents(1, [ev("a")], 1);
    led.queueRound(1, 2, 0);
    led.insertPrEvents(1, [ev("b")], 3);
    led.queueRound(1, 4, 0);
    led.releasePrRound(1, 1, 5);
    expect(led.prLinkById(1)?.rounds).toBe(2);
    expect(led.prEvents(1).map((e) => [e.key, e.state])).toEqual([["a", "new"], ["b", "queued"]]);
  });
});

describe("F.4 notice claims", () => {
  test("claim once, clear to claim again, unsent lists claimed-not-sent", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    expect(led.unsentNotices()).toEqual([]);
    expect(led.claimNotice(1, 10)).toBe(true);
    expect(led.claimNotice(1, 11)).toBe(false);
    expect(led.unsentNotices().map((l) => l.id)).toEqual([1]);
    led.clearNoticeClaim(1);
    expect(led.unsentNotices()).toEqual([]);
    expect(led.claimNotice(1, 12)).toBe(true);
    led.markNoticeSent(1, 13);
    expect(led.unsentNotices()).toEqual([]);
    expect(led.prLinkById(1)).toMatchObject({ noticeClaimedAt: 12, noticeSentAt: 13 });
    led.clearNoticeClaim(1); // a sent notice keeps its claim
    expect(led.claimNotice(1, 14)).toBe(false);
    expect(led.claimNotice(99, 1)).toBe(false);
  });
});

describe("todos carry the PR round", () => {
  test("a continuation of a round (prCont) may repeat the pair; todoForRound still names the first", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    const t = todo(led, { prLinkId: 1, prRound: 1 });
    const c = todo(led, { prLinkId: 1, prRound: 1, prCont: true });
    expect(c.id).not.toBe(t.id);
    expect(led.todoForRound(1, 1)?.id).toBe(t.id);
    expect(() => todo(led, { prLinkId: 1, prRound: 1 })).toThrow(/UNIQUE/);
  });
  test("openRoundTodo: a waiting continuation keeps the round open", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    const t = todo(led, { prLinkId: 1, prRound: 1 });
    led.updateTodo(t.id, { status: "done" });
    expect(led.openRoundTodo(1)).toBeUndefined();
    const c = todo(led, { prLinkId: 1, prRound: 1, prCont: true });
    led.updateTodo(c.id, { status: "waiting" });
    expect(led.openRoundTodo(1)?.id).toBe(c.id);
  });
  test("addTodo writes prLinkId and prRound; a duplicate (link, round) throws the constraint error", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    const t = todo(led, { prLinkId: 1, prRound: 1 });
    expect(t).toMatchObject({ prLinkId: 1, prRound: 1 });
    expect(todo(led).prLinkId).toBeUndefined();
    expect(() => todo(led, { prLinkId: 1, prRound: 1 })).toThrow(/UNIQUE/);
    expect(led.todoForRound(1, 1)?.id).toBe(t.id);
    expect(led.todoForRound(1, 2)).toBeUndefined();
  });
  test("openRoundTodo: queued, running, retry and awaiting-acceptance are open", () => {
    const led = mem();
    led.upsertPrLink(base, 1);
    expect(led.openRoundTodo(1)).toBeUndefined();
    const t1 = todo(led, { prLinkId: 1, prRound: 1 });
    expect(led.openRoundTodo(1)?.id).toBe(t1.id);
    for (const status of ["running", "retry", "awaiting-acceptance"] as const) {
      led.updateTodo(t1.id, { status });
      expect(led.openRoundTodo(1)?.id).toBe(t1.id);
    }
    for (const status of ["done", "failed", "cancelled"] as const) {
      led.updateTodo(t1.id, { status });
      expect(led.openRoundTodo(1)).toBeUndefined();
    }
    led.updateTodo(t1.id, { status: "running" });
    todo(led, { prLinkId: 1, prRound: 2 });
    expect(led.openRoundTodo(1)?.prRound).toBe(2); // the newest open round
  });
});

describe("F.5 ordersByHeads", () => {
  test("only orders that made commits, newest first, with todo, session, provider, thread and project", () => {
    const led = mem();
    const t = todo(led, { project: "proj" });
    order(led, "o-old", { at: 10, base: "b0", head: "h1", todoId: t.id });
    order(led, "o-new", { at: 20, base: "b1", head: "h1", todoId: t.id });
    order(led, "o-same", { at: 30, base: "h2", head: "h2" }); // no commits
    order(led, "o-nobase", { at: 40, head: "h3" });
    order(led, "o-nohead", { at: 50, base: "b4" });
    order(led, "o-other", { at: 60, base: "b5", head: "zz" });
    led.recordSession("o-new", "sess-1", "subscription");
    const r = led.ordersByHeads(["h1", "h2", "h3", "h4"]);
    expect(r.map((c) => c.orderId)).toEqual(["o-new", "o-old"]);
    expect(r[0]).toMatchObject({ orderId: "o-new", todoId: t.id, sdkSessionId: "sess-1", sdkProvider: "subscription", project: "proj", folder: "/f", headSha: "h1" });
    expect(r[0]!.at).toBe(21);
    expect(r[0]).toMatchObject({ baseSha: "b1", startedAt: 20 }); // the order's own start, for the "its own commits" check
    expect(led.ordersByHeads([])).toEqual([]);
  });
  test("an order with no todo reports project '' and its folder; the thread comes from the order", () => {
    const led = mem();
    led.recordOrder({ id: "o1", source: "neo", folder: "/g", task: "t", chatId: -2, createdAt: 1 }, { cause: { msgId: 5, threadId: 12 } });
    led.recordOutcome("o1", "done", "s", 2);
    led.setOrderStart("o1", { baseSha: "a" });
    led.setOrderEnd("o1", { headSha: "b" });
    expect(led.ordersByHeads(["b"])[0]).toMatchObject({ orderId: "o1", project: "", folder: "/g", threadId: 12 });
  });
  test("the result is bounded by the list length times a fixed factor", () => {
    const led = mem();
    for (let i = 0; i < 40; i++) order(led, `o${i}`, { at: i + 1, base: "b", head: "h" });
    const n = led.ordersByHeads(["h"]).length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(40);
  });
});

describe("readers of orders.base_sha and outcomes.head_sha keep their result for a row with heads but no verdict", () => {
  test("todoBaseSha: the earliest order with a base still wins", () => {
    const led = mem();
    const t = todo(led);
    order(led, "o1", { at: 1, base: "A", head: "x", todoId: t.id });
    order(led, "o2", { at: 2, base: "B", head: "y", todoId: t.id, verdict: "ready" });
    expect(led.todoBaseSha(t.id)).toBe("A");
    const t2 = todo(led);
    order(led, "o3", { at: 3, todoId: t2.id });
    expect(led.todoBaseSha(t2.id)).toBeUndefined();
  });
  test("orderFacts: heads read back with no verdict, and no verdict appears", () => {
    const led = mem();
    order(led, "o1", { base: "A", head: "B" });
    expect(led.orderFacts("o1")).toEqual({ baseSha: "A", headSha: "B" });
  });
  test("incidentFixFacts: a heads-only order is never a fix; a ready one is", () => {
    const led = mem();
    const inc = led.upsertIncidentFromSource({ project: "p", folder: "/f", source: "command", env: "dev", fingerprint: "fp", title: "t", count: 1, firstSeen: 1, lastSeen: 1 }, 1).row;
    const t = todo(led, { incidentId: inc.id });
    order(led, "o1", { at: 1, base: "A", head: "B", todoId: t.id });
    expect(led.incidentFixFacts(inc.id)).toBeUndefined();
    order(led, "o2", { at: 5, base: "B", head: "C", todoId: t.id, verdict: "ready" });
    expect(led.incidentFixFacts(inc.id)).toMatchObject({ orderId: "o2", headSha: "C" });
  });
  test("ordersInWindow: a heads-only order shows its head with no verdict", () => {
    const led = mem();
    order(led, "o1", { at: 5, base: "A", head: "B" });
    order(led, "o2", { at: 6, base: "A", head: "C", verdict: "ready" });
    const rows = led.ordersInWindow("/f", 0, 100, 10);
    expect(rows.find((r) => r.id === "o1")).toEqual({ id: "o1", createdAt: 5, headSha: "B" });
    expect(rows.find((r) => r.id === "o2")?.verdict).toBe("ready");
    expect(rows.filter((r) => r.verdict !== undefined).map((r) => r.id)).toEqual(["o2"]);
  });
  test("verifiedRows: a heads-only order has no verdict and its row is unchanged", () => {
    const led = mem();
    order(led, "o1", { at: 5, base: "A", head: "B" });
    const row = led.verifiedRows({ since: 0, until: 100 })[0]!;
    expect(row).toEqual({ orderId: "o1", folder: "/f", createdAt: 5, endedAt: 6 });
  });
});
