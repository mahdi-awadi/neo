// W3 T15 (spec §9, N.1): the merge notice text, the send (claim → post → mark) and the boot re-send.
import { describe, expect, test } from "bun:test";
import EN from "../src/frontends/web/locales/en/console.json";
import AR from "../src/frontends/web/locales/ar/console.json";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { ltrIsolate } from "../src/engine/bidi";
import { DEFAULT_PR_CFG, type PrCfg } from "../src/engine/pr-cfg";
import type { Catalogue } from "../src/engine/engine-decisions";
import { noticeText, resendClaimed, sendNotice, type NoticeDeps } from "../src/engine/pr-notice";
import { applyEnd, syncLinks, type LinkSyncDeps } from "../src/engine/pr-links";
import type { GitRead } from "../src/engine/git-read";
import type { PrFacts, PrLink } from "../src/engine/pr-types";
import type { Priority } from "../src/engine/priority";

const H = 3_600_000;
const en = EN as Catalogue;
const link = (o: Partial<PrLink> = {}): PrLink => ({
  id: 1, repo: "acme/mirshad", number: 12, project: "mirshad", folder: "/f", origin: "agent", title: "Fix fees", url: "u",
  headBranch: "h", baseBranch: "main", state: "merged", rounds: 0, deliveredRound: 0, roundsBase: 0, createdAt: 1, updatedAt: 1, ...o,
});

describe("noticeText", () => {
  test("merged: the project#number, the title, the todo, the rounds and the hours from ready to merge", () => {
    const t = noticeText(link({ todoId: 456, rounds: 2, mergedAt: 10 * H }), { readyAt: 5 * H, rounds: 2 }, en);
    expect(t).toBe('PR merged: mirshad#12 "Fix fees" — todo #456 (ready), 2 rounds, 5 h from ready to merge.');
  });
  test("closed: no merge time; one round reads singular; no todo for an adopted link", () => {
    expect(noticeText(link({ state: "closed", todoId: 456 }), { rounds: 0 }, en)).toBe('PR closed: mirshad#12 "Fix fees" — todo #456.');
    expect(noticeText(link({ origin: "adopted" }), { rounds: 1 }, en)).toBe('PR merged: mirshad#12 "Fix fees" — 1 round.');
    expect(noticeText(link({ origin: "adopted" }), { rounds: 0 }, en)).toBe('PR merged: mirshad#12 "Fix fees".');
  });
  test("the Arabic text isolates every number as LTR", () => {
    const t = noticeText(link({ todoId: 456, rounds: 2, mergedAt: 10 * H }), { readyAt: 5 * H, rounds: 2 }, AR as Catalogue, { isolate: true });
    for (const v of ["mirshad#12", "456", "2", "5"]) expect(t).toContain(ltrIsolate(v));
    expect(t).not.toContain("PR merged");
  });
});

const cfg = (): PrCfg => DEFAULT_PR_CFG;
function fx(post: NoticeDeps["post"]): { led: Ledger; d: NoticeDeps } {
  const led = openLedger(":memory:");
  return { led, d: { ledger: led, cfg, post, now: () => 50 * H } };
}
function merged(led: Ledger, o: { readyAt?: number } = {}): PrLink {
  const t = led.addTodo({ project: "mirshad", folder: "/f", brief: "b", workClass: "background", createdBy: "operator" }, 1);
  if (o.readyAt !== undefined) led.updateTodo(t.id, { status: "done", endedAt: o.readyAt });
  const l = led.upsertPrLink({ repo: "acme/mirshad", number: 12, project: "mirshad", folder: "/f", origin: "agent", title: "Fix fees", url: "u", headBranch: "h", baseBranch: "main", todoId: t.id }, 1);
  led.updatePrLink(l.id, { state: "merged", mergedAt: 30 * H }, 2);
  return led.prLinkById(l.id)!;
}

describe("sendNotice / resendClaimed", () => {
  test("posts the line with the configured priority and marks it sent", async () => {
    const posts: Array<[string, Priority]> = [];
    const { led, d } = fx(async (t, p) => { posts.push([t, p]); return true; });
    const l = merged(led, { readyAt: 25 * H });
    expect(led.claimNotice(l.id, 40 * H)).toBe(true);
    expect(await sendNotice(d, l)).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]![1]).toBe("result");
    expect(posts[0]![0]).toBe(`PR merged: mirshad#12 "Fix fees" — todo #${l.todoId} (ready), 5 h from ready to merge.`);
    expect(led.prLinkById(l.id)!.noticeSentAt).toBe(50 * H);
  });
  test("a failed or thrown post releases the claim and marks nothing", async () => {
    for (const post of [async () => false, async () => { throw new Error("down"); }]) {
      const { led, d } = fx(post);
      const l = merged(led);
      led.claimNotice(l.id, 40 * H);
      expect(await sendNotice(d, l)).toBe(false);
      const after = led.prLinkById(l.id)!;
      expect(after.noticeSentAt).toBeUndefined();
      expect(after.noticeClaimedAt).toBeUndefined();
    }
  });
  test("resendClaimed re-sends a claim with no sent mark (the boot) and counts the sent ones", async () => {
    const posts: string[] = [];
    const { led, d } = fx(async (t) => { posts.push(t); return true; });
    const a = merged(led);
    led.claimNotice(a.id, 40 * H);
    expect(await resendClaimed(d)).toBe(1);
    expect(posts).toHaveLength(1);
    expect(led.unsentNotices()).toEqual([]);
    expect(await resendClaimed(d)).toBe(0);
  });
});

describe("N.1 the notice through the link sync", () => {
  const FOLDER = "/f";
  const pr = (n: number): PrFacts => ({
    repo: "acme/mirshad", number: n, title: `T${n}`, url: "u", isDraft: false, isFork: false, author: { login: "m", isBot: false },
    headBranch: `b${n}`, headSha: `s${n}`, baseBranch: "main", labels: [], checks: [], createdAt: "", updatedAt: "",
  });
  const read = (world: { state: "OPEN" | "MERGED" | "CLOSED" }): GitRead => ({
    git: async () => ({ ok: false, out: "" }),
    gh: async (_f, args) => (args.join(" ") === "pr view 12 --json state,mergedAt,closedAt,mergeCommit"
      ? { ok: true, out: JSON.stringify({ state: world.state, mergedAt: new Date(30 * H).toISOString(), closedAt: new Date(30 * H).toISOString(), mergeCommit: { oid: "m1" } }) }
      : { ok: false, out: "", err: "no" }),
  });
  function setup(post: NoticeDeps["post"], st: "MERGED" | "CLOSED" = "MERGED") {
    const led = openLedger(":memory:");
    const world: { state: "OPEN" | "MERGED" | "CLOSED" } = { state: st };
    const nd: NoticeDeps = { ledger: led, cfg: () => ({ ...DEFAULT_PR_CFG, links: { enabled: true } }), post, now: () => 50 * H };
    const sd: LinkSyncDeps = { ledger: led, read: read(world), cfg: nd.cfg, now: () => 50 * H, notice: (l) => sendNotice(nd, l) };
    const l = led.upsertPrLink({ repo: "acme/mirshad", number: 12, project: "mirshad", folder: FOLDER, origin: "adopted", title: "Fix fees", url: "u", headBranch: "b12", baseBranch: "main" }, 1);
    return { led, sd, l, world };
  }
  const ID = { folder: FOLDER, project: "mirshad", repo: "acme/mirshad" };

  test("a link that ends sends exactly one notice; the next sync sends none", async () => {
    const posts: string[] = [];
    const { sd } = setup(async (t) => { posts.push(t); return true; });
    await syncLinks(sd, { ...ID, open: [] });
    await syncLinks(sd, { ...ID, open: [] });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toStartWith('PR merged: mirshad#12 "Fix fees"');
  });
  test("a failed send is retried by the next sync", async () => {
    let ok = false;
    const posts: string[] = [];
    const { sd, led, l } = setup(async (t) => { posts.push(t); return ok; });
    await syncLinks(sd, { ...ID, open: [] });
    expect(led.prLinkById(l.id)!.noticeSentAt).toBeUndefined();
    const failedPosts = posts.length;
    expect(failedPosts).toBeGreaterThan(0);
    ok = true;
    await syncLinks(sd, { ...ID, open: [] });
    expect(posts).toHaveLength(failedPosts + 1);
    expect(led.prLinkById(l.id)!.noticeSentAt).toBe(50 * H);
    await syncLinks(sd, { ...ID, open: [] });
    expect(posts).toHaveLength(failedPosts + 1); // sent: never again
  });
  test("a crash between claim and send is re-sent at boot, once", async () => {
    const posts: string[] = [];
    const { sd, led, l } = setup(async (t) => { posts.push(t); return true; });
    led.updatePrLink(l.id, { state: "merged", mergedAt: 30 * H }, 2);
    led.claimNotice(l.id, 40 * H); // the process died before the send
    expect(await resendClaimed({ ledger: led, cfg: sd.cfg, post: async (t) => { posts.push(t); return true; }, now: () => 50 * H })).toBe(1);
    expect(posts).toHaveLength(1);
    await syncLinks(sd, { ...ID, open: [] });
    expect(posts).toHaveLength(1);
  });
  test("a reopened and merged-again link sends one new notice; a closed link says closed", async () => {
    const posts: string[] = [];
    const { sd, led, world } = setup(async (t) => { posts.push(t); return true; });
    await syncLinks(sd, { ...ID, open: [] });
    world.state = "OPEN";
    await syncLinks(sd, { ...ID, open: [pr(12)] }); // open again
    world.state = "MERGED";
    await syncLinks(sd, { ...ID, open: [] }); // merged again
    expect(posts).toHaveLength(2);
    const c = setup(async (t) => { posts.push(t); return true; }, "CLOSED");
    await syncLinks(c.sd, { ...ID, open: [] });
    expect(posts[2]).toStartWith('PR closed: mirshad#12 "Fix fees"');
    void led;
  });
  test("applyEnd claims once even when called twice", async () => {
    const posts: string[] = [];
    const { sd, l } = setup(async (t) => { posts.push(t); return true; });
    await applyEnd(sd, l, { state: "MERGED", mergedAt: new Date(30 * H).toISOString() });
    await applyEnd(sd, l, { state: "MERGED", mergedAt: new Date(30 * H).toISOString() });
    expect(posts).toHaveLength(1);
  });
});
