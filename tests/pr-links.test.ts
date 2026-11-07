import { test, expect, describe } from "bun:test";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { pickOwner, syncLinks, applyEnd, adoptPr, type LinkSyncDeps } from "../src/engine/pr-links";
import { PR_LIST_FIELDS } from "../src/engine/pr-facts";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import type { GitRead, GitResult } from "../src/engine/git-read";
import type { OwnerCandidate, PrFacts, PrLink } from "../src/engine/pr-types";
import { CUSTOMER_CHAT } from "../src/engine/chats";

const REPO = "o/r";
const FOLDER = "/f";
const cfgOn: PrCfg = { ...DEFAULT_PR_CFG, links: { enabled: true } };
const pr = (n: number, over: Partial<PrFacts> = {}): PrFacts => ({
  repo: REPO, number: n, title: `T${n}`, url: `https://x/${n}`, isDraft: false, isFork: false,
  author: { login: "mahdi", isBot: false }, headBranch: `feat/${n}`, headSha: `h${n}`, baseBranch: "main", labels: [], checks: [],
  createdAt: "", updatedAt: "", ...over,
});
const commits = (...shas: string[]) => JSON.stringify({ commits: shas.map((oid) => ({ oid })) });
const order = (led: Ledger, id: string, o: { at: number; base: string; head: string; folder?: string; todoId?: number; chatId?: number; source?: string; parent?: string }) => {
  led.recordOrder({ id, source: (o.source ?? "neo") as never, folder: o.folder ?? FOLDER, task: "t", chatId: o.chatId ?? -2, createdAt: o.at } as never, o.parent ? { parentOrderId: o.parent } : {});
  led.recordOutcome(id, "done", "s", o.at + 1);
  led.setOrderStart(id, { baseSha: o.base, ...(o.todoId !== undefined ? { todoId: o.todoId } : {}) });
  led.setOrderEnd(id, { headSha: o.head });
};
const todo = (led: Ledger, project = "p") => led.addTodo({ project, folder: FOLDER, brief: "b", workClass: "background", createdBy: "operator" });

/** A fake `gh`: replies keyed by the joined args; a missing key fails. Records every call. */
function fakeRead(replies: Record<string, string | GitResult>): GitRead & { calls: string[]; gitCalls: string[] } {
  const calls: string[] = [];
  const gitCalls: string[] = [];
  return {
    calls, gitCalls,
    git: async (_f, args) => {
      const k = args.join(" ");
      gitCalls.push(k);
      const r = replies[k];
      if (r !== undefined) return typeof r === "string" ? { ok: true, out: r } : r;
      // by default an order's range holds its head, made long after the order started
      const range = args[0] === "log" ? /^(.+)\.\.(.+)$/.exec(args[args.length - 1]!) : null;
      return range ? { ok: true, out: `${range[2]} 99999999999\n` } : { ok: false, out: "" };
    },
    gh: async (_f, args) => {
      const k = args.join(" ");
      calls.push(k);
      const r = replies[k];
      if (r === undefined) return { ok: false, out: "", err: "not found" };
      return typeof r === "string" ? { ok: true, out: r } : r;
    },
  };
}
function deps(led: Ledger, read: GitRead, over: Partial<LinkSyncDeps> = {}): LinkSyncDeps & { notices: PrLink[] } {
  const notices: PrLink[] = [];
  return { ledger: led, read, cfg: () => cfgOn, now: () => 1000, notice: async (l) => { notices.push(l); return true; }, notices, ...over };
}
const ID = { folder: FOLDER, project: "p", repo: REPO };

describe("pickOwner (pure)", () => {
  const c = (orderId: string, over: Partial<OwnerCandidate> = {}): OwnerCandidate => ({ orderId, project: "p", folder: FOLDER, headSha: "h", at: 1, baseSha: "b", startedAt: 0, ...over });
  test("the newest candidate of the project whose head is one of the PR's commits", () => {
    const list = [c("new", { at: 20, headSha: "a" }), c("old", { at: 10, headSha: "a" }), c("other", { at: 30, headSha: "zz" }), c("proj", { at: 40, headSha: "a", project: "q" })];
    expect(pickOwner(["a", "b"], list, "p")?.orderId).toBe("new");
    expect(pickOwner(["b"], list, "p")).toBeUndefined();
    expect(pickOwner([], list, "p")).toBeUndefined();
  });
  test("an order with no todo (project '') matches on the scanned folder", () => {
    const list = [c("op", { project: "", folder: "/f", headSha: "a" }), c("elsewhere", { project: "", folder: "/g", headSha: "a", at: 9 })];
    expect(pickOwner(["a"], list, "p", "/f")?.orderId).toBe("op");
    expect(pickOwner(["a"], list, "p", "/other")).toBeUndefined();
    expect(pickOwner(["a"], list, "p")).toBeUndefined();
  });
});

describe("L.1b the link rule needs the order's OWN commits (final review 18)", () => {
  const LOG = "log --no-merges --format=%H %ct b0..c2";
  async function link(gitReply: string | GitResult) {
    const led = openLedger(":memory:");
    const t = todo(led);
    order(led, "o1", { at: 10_000, base: "b0", head: "c2", todoId: t.id }); // started at 10 000 ms
    const read = fakeRead({ "pr view 7 --json commits": commits("c1", "c2"), [LOG]: gitReply });
    const r = await syncLinks(deps(led, read), { ...ID, open: [pr(7)] });
    return { led, r, read };
  }
  test("a commit made after the order started and in the PR links it", async () => {
    const { led, read } = await link("c2 11\n"); // 11 s = 11 000 ms
    expect(led.prLinkByPr(REPO, 7)?.orderId).toBe("o1");
    expect(read.gitCalls).toContain(LOG);
  });
  test("an order that only checked out an existing branch (its commits are older than the order) does not own the PR", async () => {
    const { led } = await link("c2 5\nc1 4\n");
    expect(led.prLinkByPr(REPO, 7)).toBeUndefined();
  });
  test("an order that only merged a branch (no commit of its own once merges are left out) does not own the PR", async () => {
    const { led } = await link("");
    expect(led.prLinkByPr(REPO, 7)).toBeUndefined();
  });
  test("its own commit that is not in the PR does not count", async () => {
    const { led } = await link("zz 11\n");
    expect(led.prLinkByPr(REPO, 7)).toBeUndefined();
  });
  test("an unreadable range fails closed: no link", async () => {
    const { led } = await link({ ok: false, out: "", err: "bad revision" });
    expect(led.prLinkByPr(REPO, 7)).toBeUndefined();
  });
});

describe("L.1 the link rule", () => {
  test("an open human PR whose commits include a Neo order's end HEAD gets one agent link with that order's owner facts; the newest wins", async () => {
    const led = openLedger(":memory:");
    const t1 = todo(led);
    const t2 = todo(led);
    order(led, "o-old", { at: 10, base: "b0", head: "c2", todoId: t1.id });
    order(led, "o-new", { at: 20, base: "b1", head: "c2", todoId: t2.id });
    led.recordSession("o-new", "sess-1", "subscription");
    const read = fakeRead({ "pr view 7 --json commits": commits("c1", "c2") });
    const r = await syncLinks(deps(led, read), { ...ID, open: [pr(7)] });
    expect(r.errors).toEqual([]);
    const l = led.prLinkByPr(REPO, 7)!;
    expect(r.linked).toEqual([l.id]);
    expect(l).toMatchObject({ origin: "agent", state: "open", project: "p", folder: FOLDER, todoId: t2.id, orderId: "o-new", sdkSessionId: "sess-1", sdkProvider: "subscription", headBranch: "feat/7", baseBranch: "main" });
    expect(led.prLinks({}).length).toBe(1);
  });
  test("an order with no todo links by the scanned folder", async () => {
    const led = openLedger(":memory:");
    order(led, "o-op", { at: 10, base: "b0", head: "c1" });
    await syncLinks(deps(led, fakeRead({ "pr view 7 --json commits": commits("c1") })), { ...ID, open: [pr(7)] });
    expect(led.prLinkByPr(REPO, 7)).toMatchObject({ orderId: "o-op", origin: "agent" });
    expect(led.prLinkByPr(REPO, 7)!.todoId).toBeUndefined();
  });
});

describe("L.2 never linked", () => {
  const setup = () => {
    const led = openLedger(":memory:");
    const t = todo(led);
    order(led, "o1", { at: 10, base: "b0", head: "c1", todoId: t.id });
    return led;
  };
  const commitsOk = (n: number) => ({ [`pr view ${n} --json commits`]: commits("c1") });
  test("a dependency PR, a fork PR and a PR matching no order", async () => {
    const led = setup();
    const read = fakeRead({ ...commitsOk(1), ...commitsOk(2), "pr view 3 --json commits": commits("zz") });
    await syncLinks(deps(led, read), { ...ID, open: [
      pr(1, { author: { login: "app/dependabot", isBot: true }, headBranch: "dependabot/npm_and_yarn/x" }),
      pr(2, { isFork: true }), pr(3),
    ] });
    expect(led.prLinks({})).toEqual([]);
    expect(read.calls).not.toContain("pr view 1 --json commits"); // no read for a PR that can never link
    expect(read.calls).not.toContain("pr view 2 --json commits");
  });
  test("a match only on an order of another project", async () => {
    const led = openLedger(":memory:");
    const t = todo(led, "other");
    order(led, "o1", { at: 10, base: "b0", head: "c1", todoId: t.id });
    await syncLinks(deps(led, fakeRead(commitsOk(1))), { ...ID, open: [pr(1)] });
    expect(led.prLinks({})).toEqual([]);
  });
  test("a match only on a customer-lineage order (the order itself, or its parent)", async () => {
    const led = openLedger(":memory:");
    const t = todo(led);
    order(led, "o-cust", { at: 10, base: "b0", head: "c1", todoId: t.id, chatId: CUSTOMER_CHAT });
    order(led, "o-child", { at: 20, base: "b1", head: "c2", todoId: t.id, parent: "o-cust" });
    await syncLinks(deps(led, fakeRead({ ...commitsOk(1), "pr view 2 --json commits": commits("c2") })), { ...ID, open: [pr(1), pr(2)] });
    expect(led.prLinks({})).toEqual([]);
  });
  test("a failed commit read links nothing now; the next scan links it", async () => {
    const led = setup();
    const bad = fakeRead({ "pr view 1 --json commits": { ok: false, out: "", err: "boom" } });
    const r = await syncLinks(deps(led, bad), { ...ID, open: [pr(1)] });
    expect(led.prLinks({})).toEqual([]);
    expect(r.errors.length).toBe(1);
    await syncLinks(deps(led, fakeRead(commitsOk(1))), { ...ID, open: [pr(1)] });
    expect(led.prLinkByPr(REPO, 1)).toBeDefined();
  });
  test("a malformed commit payload is a failed read", async () => {
    const led = setup();
    const r = await syncLinks(deps(led, fakeRead({ "pr view 1 --json commits": "not json" })), { ...ID, open: [pr(1)] });
    expect(led.prLinks({})).toEqual([]);
    expect(r.errors.length).toBe(1);
  });
  test("a forgotten link is never linked again, and is not read", async () => {
    const led = setup();
    const l = led.upsertPrLink({ repo: REPO, number: 1, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    led.updatePrLink(l.id, { state: "forgotten" }, 2);
    const read = fakeRead(commitsOk(1));
    await syncLinks(deps(led, read), { ...ID, open: [pr(1)] });
    expect(led.prLinkById(l.id)!.state).toBe("forgotten");
    expect(read.calls).toEqual([]);
  });
});

describe("L.3 adopt", () => {
  const view = (n: number, over: Record<string, unknown> = {}) => JSON.stringify({
    number: n, title: `T${n}`, url: `https://x/${n}`, isDraft: false, isCrossRepository: false, author: { login: "mahdi", is_bot: false },
    headRefName: `feat/${n}`, headRefOid: `h${n}`, baseRefName: "main", labels: [], statusCheckRollup: [], createdAt: "", updatedAt: "", ...over,
  });
  const repoView = { "repo view --json nameWithOwner": JSON.stringify({ nameWithOwner: REPO }) };
  const fields = (n: number) => `pr view ${n} --json ${PR_LIST_FIELDS}`;
  const A = { project: "p", folder: FOLDER };
  test("makes one adopted link (owner = the project only), a thread rooted when the dep is given; a second adopt returns the existing link", async () => {
    const led = openLedger(":memory:");
    const read = fakeRead({ ...repoView, [fields(5)]: view(5) });
    const roots: unknown[] = [];
    const d = deps(led, read, { rootThread: (p) => { roots.push(p); return 77; } });
    const a = await adoptPr(d, { ...A, number: 5 });
    expect(a.ok).toBe(true);
    const l = led.prLinkByPr(REPO, 5)!;
    expect(l).toMatchObject({ origin: "adopted", project: "p", folder: FOLDER, threadId: 77, state: "open" });
    expect(l.todoId).toBeUndefined();
    expect(l.sdkSessionId).toBeUndefined();
    expect(roots.length).toBe(1);
    const b = await adoptPr(d, { ...A, number: 5 });
    expect(b).toEqual({ ok: true, link: led.prLinkByPr(REPO, 5)! });
    expect(roots.length).toBe(1);
    expect(led.prLinks({}).length).toBe(1);
  });
  test("refused for a fork, a dependency PR, an unknown PR and when links are off", async () => {
    const led = openLedger(":memory:");
    const read = fakeRead({
      ...repoView, [fields(1)]: view(1, { isCrossRepository: true }),
      [fields(2)]: view(2, { author: { login: "app/dependabot", is_bot: true }, headRefName: "dependabot/npm_and_yarn/x" }),
    });
    expect(await adoptPr(deps(led, read), { ...A, number: 1 })).toMatchObject({ ok: false, reason: "fork" });
    expect(await adoptPr(deps(led, read), { ...A, number: 2 })).toMatchObject({ ok: false, reason: "dependency" });
    expect(await adoptPr(deps(led, read), { ...A, number: 3 })).toMatchObject({ ok: false, reason: "not_found" });
    const off = fakeRead({});
    expect(await adoptPr(deps(led, off, { cfg: () => DEFAULT_PR_CFG }), { ...A, number: 1 })).toMatchObject({ ok: false, reason: "links_off" });
    expect(off.calls).toEqual([]);
    expect(led.prLinks({})).toEqual([]);
  });
});

describe("L.4 / R.10 lifecycle", () => {
  const link = (led: Ledger, n = 7) => led.upsertPrLink({ repo: REPO, number: n, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
  const endCmd = (n: number) => `pr view ${n} --json state,mergedAt,closedAt,mergeCommit`;
  test("a linked PR missing from the open list is read once: MERGED, CLOSED, OPEN, failed", async () => {
    const led = openLedger(":memory:");
    link(led, 1); link(led, 2); link(led, 3); link(led, 4);
    const read = fakeRead({
      [endCmd(1)]: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-01T10:00:00Z", mergeCommit: { oid: "m1" } }),
      [endCmd(2)]: JSON.stringify({ state: "CLOSED", closedAt: "2026-11-02T10:00:00Z" }),
      [endCmd(3)]: JSON.stringify({ state: "OPEN" }),
      [endCmd(4)]: { ok: false, out: "", err: "boom" },
    });
    const d = deps(led, read);
    const r = await syncLinks(d, { ...ID, open: [] });
    expect(led.prLinkByPr(REPO, 1)).toMatchObject({ state: "merged", mergedAt: Date.parse("2026-11-01T10:00:00Z"), mergeSha: "m1" });
    expect(led.prLinkByPr(REPO, 2)).toMatchObject({ state: "closed", closedAt: Date.parse("2026-11-02T10:00:00Z") });
    expect(led.prLinkByPr(REPO, 3)!.state).toBe("open");
    expect(led.prLinkByPr(REPO, 4)!.state).toBe("open");
    expect(r.ended.sort()).toEqual([led.prLinkByPr(REPO, 1)!.id, led.prLinkByPr(REPO, 2)!.id].sort());
    expect(r.errors.length).toBe(1);
    expect(read.calls.filter((c) => c === endCmd(1)).length).toBe(1);
    expect(d.notices.map((n) => n.number).sort()).toEqual([1, 2]);
  });
  test("a link of another repo is not read", async () => {
    const led = openLedger(":memory:");
    led.upsertPrLink({ repo: "o/other", number: 1, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    const read = fakeRead({});
    await syncLinks(deps(led, read), { ...ID, open: [] });
    expect(read.calls).toEqual([]);
  });
  test("a linked PR in the open list refreshes title, branches and head; owner and origin stay", async () => {
    const led = openLedger(":memory:");
    const l = led.upsertPrLink({ repo: REPO, number: 7, project: "p", folder: FOLDER, origin: "agent", title: "old", url: "u", headBranch: "b", baseBranch: "main", todoId: 4, headSha: "h0" }, 1);
    await syncLinks(deps(led, fakeRead({})), { ...ID, open: [pr(7, { title: "new", headBranch: "feat/new", headSha: "h9" })] });
    expect(led.prLinkById(l.id)).toMatchObject({ title: "new", headBranch: "feat/new", headSha: "h9", todoId: 4, origin: "agent", updatedAt: 1000 });
  });
  test("applyEnd claims the notice in the state change, notices after it, marks sent; a failed send clears the claim", async () => {
    const led = openLedger(":memory:");
    const l = link(led);
    const seen: Array<{ state: string; claimed: boolean }> = [];
    const d = deps(led, fakeRead({}), { notice: async (x) => { seen.push({ state: led.prLinkById(x.id)!.state, claimed: led.prLinkById(x.id)!.noticeClaimedAt !== undefined }); return true; } });
    expect(await applyEnd(d, l, { state: "MERGED", mergedAt: "2026-11-01T10:00:00Z", mergeSha: "m" })).toBe(true);
    expect(seen).toEqual([{ state: "merged", claimed: true }]);
    expect(led.prLinkById(l.id)!.noticeSentAt).toBe(1000);
    // a second end of the same link changes nothing and sends nothing
    expect(await applyEnd(d, led.prLinkById(l.id)!, { state: "MERGED" })).toBe(false);
    expect(seen.length).toBe(1);
    // an OPEN end is not an end
    const l2 = link(led, 8);
    expect(await applyEnd(d, l2, { state: "OPEN" })).toBe(false);
    expect(led.prLinkById(l2.id)!.state).toBe("open");
    // a failed send clears the claim
    const l3 = link(led, 9);
    const bad = deps(led, fakeRead({}), { notice: async () => false });
    expect(await applyEnd(bad, l3, { state: "CLOSED", closedAt: "2026-11-01T10:00:00Z" })).toBe(true);
    expect(led.prLinkById(l3.id)).toMatchObject({ state: "closed" });
    expect(led.prLinkById(l3.id)!.noticeClaimedAt).toBeUndefined();
    expect(led.prLinkById(l3.id)!.noticeSentAt).toBeUndefined();
  });
  test("a throwing notice never throws out of applyEnd and clears the claim", async () => {
    const led = openLedger(":memory:");
    const l = link(led);
    const d = deps(led, fakeRead({}), { notice: async () => { throw new Error("tg down"); } });
    expect(await applyEnd(d, l, { state: "MERGED" })).toBe(true);
    expect(led.prLinkById(l.id)!.state).toBe("merged");
    expect(led.prLinkById(l.id)!.noticeClaimedAt).toBeUndefined();
  });
  test("a failed notice is retried by the next sync (ended, unclaimed, unsent)", async () => {
    const led = openLedger(":memory:");
    const l = link(led);
    await applyEnd(deps(led, fakeRead({}), { notice: async () => false }), l, { state: "MERGED" });
    const good = deps(led, fakeRead({}));
    await syncLinks(good, { ...ID, open: [] });
    expect(good.notices.map((n) => n.id)).toEqual([l.id]);
    expect(led.prLinkById(l.id)!.noticeSentAt).toBe(1000);
    await syncLinks(good, { ...ID, open: [] });
    expect(good.notices.length).toBe(1);
  });
});

const STATE_7 = "pr view 7 --json state,mergedAt,closedAt,mergeCommit";
describe("L.5b a stale open list never reopens an ended link (final review 16)", () => {
  async function ended(): Promise<{ led: Ledger; l: PrLink }> {
    const led = openLedger(":memory:");
    const l = led.upsertPrLink({ repo: REPO, number: 7, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    await applyEnd(deps(led, fakeRead({})), l, { state: "MERGED", mergedAt: "2026-11-01T10:00:00Z" });
    return { led, l };
  }
  test("the PR was in the open list but is merged now: not reopened, no second notice", async () => {
    const { led, l } = await ended();
    const d = deps(led, fakeRead({ [STATE_7]: JSON.stringify({ state: "MERGED", mergedAt: "2026-11-01T10:00:00Z" }) }));
    await syncLinks(d, { ...ID, open: [pr(7)] });
    expect(led.prLinkById(l.id)!.state).toBe("merged");
    expect(d.notices).toEqual([]);
  });
  test("the state cannot be read: the link stays ended and the error is reported", async () => {
    const { led, l } = await ended();
    const d = deps(led, fakeRead({}));
    const r = await syncLinks(d, { ...ID, open: [pr(7)] });
    expect(led.prLinkById(l.id)!.state).toBe("merged");
    expect(r.errors.join(" ")).toContain("#7");
  });
});

describe("L.5 reopened", () => {
  test("a closed link whose PR is open again goes back to open with its notice fields cleared", async () => {
    const led = openLedger(":memory:");
    const l = led.upsertPrLink({ repo: REPO, number: 7, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    await applyEnd(deps(led, fakeRead({})), l, { state: "CLOSED", closedAt: "2026-11-01T10:00:00Z" });
    expect(led.prLinkById(l.id)!.noticeSentAt).toBeDefined();
    const d = deps(led, fakeRead({ [STATE_7]: JSON.stringify({ state: "OPEN" }) }));
    await syncLinks(d, { ...ID, open: [pr(7)] });
    const back = led.prLinkById(l.id)!;
    expect(back.state).toBe("open");
    for (const k of ["noticeClaimedAt", "noticeSentAt", "closedAt", "mergedAt", "mergeSha"] as const) expect(back[k]).toBeUndefined();
    // it ends again: one new notice
    await applyEnd(d, back, { state: "MERGED" });
    expect(d.notices.length).toBe(1);
  });
});

describe("L.6 links off", () => {
  test("no link, no notice and no gh call", async () => {
    const led = openLedger(":memory:");
    const t = todo(led);
    order(led, "o1", { at: 10, base: "b0", head: "c1", todoId: t.id });
    led.upsertPrLink({ repo: REPO, number: 2, project: "p", folder: FOLDER, origin: "agent", title: "T", url: "u", headBranch: "b", baseBranch: "main" }, 1);
    const read = fakeRead({ "pr view 1 --json commits": commits("c1") });
    const d = deps(led, read, { cfg: () => DEFAULT_PR_CFG });
    const r = await syncLinks(d, { ...ID, open: [pr(1)] });
    expect(r).toEqual({ linked: [], ended: [], errors: [] });
    expect(read.calls).toEqual([]);
    expect(d.notices).toEqual([]);
    expect(led.prLinks({}).map((l) => l.number)).toEqual([2]);
  });
});
