// P4 Task 4.6 (ADR-0018, spec §7): /attention, the one-tap actions and the per-kind brief templates.
import { test, expect } from "bun:test";
import { basename } from "node:path";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createTrace } from "../src/engine/trace";
import { reconcile, listOpen, type AttentionDraft } from "../src/engine/attention";
import { applyAttentionAction, renderAttention } from "../src/engine/attention-actions";
import { ATTENTION_BRIEFS, attentionBrief } from "../src/engine/attention-briefs";
import { ENGINE_KINDS } from "../src/engine/producers/engine";
import { RESTART_KINDS } from "../src/engine/producers/restart";
import { SKILLIFY_KINDS } from "../src/engine/producers/skillify";
import { GITHUB_KINDS } from "../src/engine/producers/github";
import { GIT_KINDS } from "../src/engine/producers/git";
import { DIRTY_KINDS } from "../src/engine/todo-queue";
import type { TodoQueue } from "../src/engine/todo-queue";
import { handleCommand } from "../src/engine/commands";
import { openTrustStore } from "../src/engine/trust";

const H = 3_600_000;
const draft = (over: Partial<AttentionDraft> = {}): AttentionDraft => ({
  project: "gold", folder: "/home/gold", source: "engine", kind: "queue_paused", key: "/home/gold", title: "todo queue paused 7h: #3 failed", severity: "normal", ...over,
});

function fakeQueue(ledger: Ledger, refuse = false) {
  const submitted: string[] = [];
  const q = {
    launcher: () => ({ deps: {} as never, replyChat: 1 }),
    submit: async (p: { project: string; brief: string; workClass: "interactive"; cause?: { msgId: number; threadId: number } }) => {
      submitted.push(p.brief);
      if (refuse) return "held: the interactive reserve";
      const t = ledger.addTodo({ project: basename(p.project), folder: p.project, brief: p.brief, workClass: p.workClass, createdBy: "operator", cause: p.cause }, 1000);
      return `queued #${t.id}`;
    },
    retry: (id: number) => {
      ledger.updateTodo(id, { status: "queued", attempts: 0 });
      return `↻ #${id} re-queued`;
    },
  } as unknown as TodoQueue;
  return { q, submitted };
}

function rig(refuse = false) {
  const ledger = openLedger(":memory:");
  const trace = createTrace({ ledger, registry: createRegistry() });
  const { q, submitted } = fakeQueue(ledger, refuse);
  return { ledger, trace, submitted, deps: { ledger, todo: q, trace, snoozeMs: 24 * H } };
}

test("every kind a producer raises has a brief template (facts, link, done-when)", () => {
  // ADR-0059: every kind a producer raises has a brief — GitHub and git too, so → todo never answers
  // "no brief template".
  for (const kind of [...ENGINE_KINDS, ...RESTART_KINDS, ...DIRTY_KINDS, ...SKILLIFY_KINDS, ...GITHUB_KINDS, ...GIT_KINDS]) expect(ATTENTION_BRIEFS[kind]).toBeDefined();
  const b = attentionBrief({ kind: "dirty", title: "3 uncommitted files after todo #4", detail: "files: a.ts", url: "https://x", project: "gold" })!;
  expect(b).toContain("3 uncommitted files after todo #4");
  expect(b).toContain("Facts: files: a.ts");
  expect(b).toContain("Link: https://x");
  expect(b).toContain("Done when:");
});

test("→ todo queues the brief once in its own attention thread; a second tap shows the todo", async () => {
  const r = rig();
  const [id] = reconcile(r.ledger, "engine", "gold", [draft()], 100).opened;
  const a = await applyAttentionAction(r.deps, id!, "todo", 200);
  expect(a.ok).toBe(true);
  const row = r.ledger.attentionById(id!)!;
  expect(a.text).toBe(`queued as todo #${row.todoId}`);
  const todo = r.ledger.todoById(row.todoId!)!;
  expect(todo).toMatchObject({ folder: "/home/gold", createdBy: "operator", workClass: "interactive" });
  expect(r.ledger.threadById(todo.cause!.threadId)).toMatchObject({ origin: "attention" });
  const b = await applyAttentionAction(r.deps, id!, "todo", 300);
  expect(b.text).toContain(`already todo #${row.todoId}`);
  expect(r.submitted).toHaveLength(1);
});

test("→ todo that the queue refuses links nothing; snooze hides the item for a day; dismiss closes it", async () => {
  const r = rig(true);
  const [id] = reconcile(r.ledger, "engine", "gold", [draft()], 100).opened;
  expect(await applyAttentionAction(r.deps, id!, "todo", 200)).toEqual({ ok: false, text: "held: the interactive reserve" });
  expect(r.ledger.attentionById(id!)!.todoId).toBeUndefined();
  await applyAttentionAction(r.deps, id!, "snooze", 1000);
  expect(listOpen(r.ledger, { now: 1000 + 23 * H })).toEqual([]);
  expect(listOpen(r.ledger, { now: 1000 + 25 * H }).map((x) => x.id)).toEqual([id!]);
  expect((await applyAttentionAction(r.deps, id!, "dismiss", 2000)).ok).toBe(true);
  expect((await applyAttentionAction(r.deps, id!, "snooze", 3000)).text).toContain("already resolved");
  expect((await applyAttentionAction(r.deps, 999, "dismiss", 3000)).ok).toBe(false);
});

test("renderAttention: grouped by project, severity first, bounded lines, buttons for the first items, console link", () => {
  const l = openLedger(":memory:");
  reconcile(l, "engine", "gold", [draft({ key: "a", title: "gold normal" }), draft({ key: "b", kind: "approval_stuck", title: "gold high", severity: "high" })], 100);
  reconcile(l, "engine", "acme", [draft({ project: "acme", folder: "/home/acme", key: "c", title: "acme normal" })], 100);
  const r = renderAttention(l, { now: 200, maxLines: 30, maxButtons: 2, consoleUrl: "https://neo.example/" });
  // ADR-0059: each line is [badge] plain title.
  expect(r.text.split("\n")).toEqual(["⚠ attention: 3 open", "gold:", "  🔴 #2 [Stuck approval] gold high", "  🟡 #1 [Paused queue] gold normal", "acme:", "  🟡 #3 [Paused queue] acme normal", "https://neo.example/"]);
  expect(r.buttons.map((b) => b.id)).toEqual([2, 1]);
  const short = renderAttention(l, { now: 200, maxLines: 3, maxButtons: 10 });
  expect(short.text.split("\n")).toEqual(["⚠ attention: 3 open", "gold:", "  🔴 #2 [Stuck approval] gold high", "… +2 more"]);
  expect(renderAttention(l, { project: "zzz", now: 200, maxLines: 30, maxButtons: 10 }).text).toBe("✓ nothing needs attention in zzz");
});

test("/attention [project] answers with the list and its one-tap items", () => {
  const ledger = openLedger(":memory:");
  reconcile(ledger, "engine", "gold", [draft()], 100);
  const deps = { registry: createRegistry(), ledger, trust: openTrustStore(":memory:"), now: () => 200 };
  const r = handleCommand("/attention gold", 1, deps)!;
  expect(r.text).toContain("#1 [Paused queue] #3 failed"); // ADR-0059: badge + plain title (the pause reason)
  expect(r.attention?.map((a) => [a.id, a.actions])).toEqual([[1, ["todo", "snooze", "dismiss"]]]);
  expect(handleCommand("/attention", 1, deps)!.text).toContain("gold:");
});

test("an item that comes back can be queued again; a failed todo can be retried; a live one is not doubled", async () => {
  const r = rig();
  const [id] = reconcile(r.ledger, "engine", "gold", [draft()], 100).opened;
  await applyAttentionAction(r.deps, id!, "todo", 200);
  const first = r.ledger.attentionById(id!)!.todoId!;
  expect((await applyAttentionAction(r.deps, id!, "todo", 250)).text).toContain(`already todo #${first} (queued)`);
  r.ledger.updateTodo(first, { status: "failed", endedAt: 300 });
  // ADR-0027: a failed linked todo is re-run as the SAME row, never copied
  expect((await applyAttentionAction(r.deps, id!, "todo", 310)).text).toBe(`↻ #${first} re-queued`);
  const second = r.ledger.attentionById(id!)!.todoId!;
  expect(second).toBe(first);
  expect(r.ledger.todoById(first)?.status).toBe("queued");
  r.ledger.updateTodo(second, { status: "done", endedAt: 400 });
  reconcile(r.ledger, "engine", "gold", [], 500); // resolved
  reconcile(r.ledger, "engine", "gold", [draft()], 600); // back: the same row reopens, its old todo is not its todo
  expect(r.ledger.attentionById(id!)!.todoId).toBeUndefined();
  expect((await applyAttentionAction(r.deps, id!, "todo", 700)).ok).toBe(true);
  expect(r.submitted).toHaveLength(2); // the retry re-used the row: two briefs, not three
});

test("a → todo whose queue throws answers with the failure, never throws", async () => {
  const r = rig();
  const [id] = reconcile(r.ledger, "engine", "gold", [draft()], 100).opened;
  const broken = { ...r.deps, todo: { launcher: () => ({ deps: {} as never, replyChat: 1 }), submit: async () => { throw new Error("ledger is locked"); } } as unknown as TodoQueue };
  const a = await applyAttentionAction(broken, id!, "todo", 200);
  expect(a.ok).toBe(false);
  expect(a.text).toContain("ledger is locked");
});

test("renderAttention keeps every item to one bounded line (a multi-line, long title never breaks the list)", () => {
  const l = openLedger(":memory:");
  reconcile(l, "engine", "gold", [draft({ kind: "decision_stale", key: "d1", title: `decision open 2d: ${"x".repeat(500)}\nsecond line\nthird` })], 100);
  const lines = renderAttention(l, { now: 200, maxLines: 30, maxButtons: 10 }).text.split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[2]!.length).toBeLessThan(160);
});

test("a double tap where the todo is done at once (delivered into an open session) still makes one todo", async () => {
  const r = rig();
  const [id] = reconcile(r.ledger, "engine", "gold", [draft()], 100).opened;
  await applyAttentionAction(r.deps, id!, "todo", 200);
  r.ledger.updateTodo(r.ledger.attentionById(id!)!.todoId!, { status: "done", endedAt: 201 });
  expect((await applyAttentionAction(r.deps, id!, "todo", 202)).text).toContain("(done)");
  expect(r.submitted).toHaveLength(1);
});


test("ADR-0059: a brief is filled from the item's facts; an old row's facts come from its key and title", () => {
  const stored = attentionBrief({ kind: "stale_branch", key: "feat/x", title: "t", project: "adminli", facts: { branch: "feat/x", days: 26, base: "main" } })!;
  expect(stored).toContain("Branch feat/x has had no commit for 26 days and is not merged into main.");
  expect(stored).not.toContain("?");
  // The live row #321 had no facts: they come from its title.
  const old = attentionBrief({ kind: "stale_branch", key: "feat/multi-project-ui", title: "feat/multi-project-ui: no commit for 26 days, not merged into main", project: "adminli" })!;
  expect(old).toContain("Branch feat/multi-project-ui has had no commit for 26 days and is not merged into main.");
  const pr = attentionBrief({ kind: "pr_open", key: "31", title: "PR #31: chore(deps)(deps): bump expo-localization from 57.0.1 to 58.0.5", project: "adminli", url: "https://github.com/x/y/pull/31" })!;
  expect(pr).toContain("Review PR #31");
  expect(pr).toContain("merge it when CI is green");
  expect(pr).toContain("Link: https://github.com/x/y/pull/31");
  // A fact the item lacks reads "?" rather than a raw placeholder.
  expect(attentionBrief({ kind: "unpushed", key: "b", title: "weird", project: "p" })!).not.toContain("{");
});
test("ADR-0059: → todo on a PR or a stale branch queues its brief (before: \"no brief template\")", async () => {
  const r = rig();
  const [pr, branch] = reconcile(r.ledger, "github", "adminli", [
    draft({ project: "adminli", folder: "/home/adminli", source: "github", kind: "pr_open", key: "31", title: "PR #31: chore(deps)(deps): bump expo-localization from 57.0.1 to 58.0.5", url: "https://github.com/x/adminli/pull/31", facts: { pr: 31, prTitle: "chore(deps)(deps): bump expo-localization from 57.0.1 to 58.0.5", draft: 0 } }),
    draft({ project: "adminli", folder: "/home/adminli", source: "github", kind: "stale_branch", key: "feat/multi-project-ui", title: "feat/multi-project-ui: no commit for 26 days, not merged into main" }),
  ], 100).opened;
  for (const id of [pr!, branch!]) expect((await applyAttentionAction(r.deps, id, "todo", 200)).ok).toBe(true);
  expect(r.submitted[0]).toContain("Review PR #31");
  expect(r.submitted[1]).toContain("Branch feat/multi-project-ui has had no commit for 26 days");
});

test("ADR-0059: Telegram's /attention line is [badge] plain title, from the EN catalogue", () => {
  const r = rig();
  reconcile(r.ledger, "git", "adminli", [draft({ project: "adminli", folder: "/home/adminli", source: "git", kind: "stale_branch", key: "feat/x", title: "feat/x: no commit for 26 days, not merged into main" })], 100);
  reconcile(r.ledger, "github", "adminli", [draft({ project: "adminli", folder: "/home/adminli", source: "github", kind: "pr_open", key: "31", title: "PR #31: chore(deps)(deps): bump next from 15.5.15 to 16.4.3" })], 100);
  const { text } = renderAttention(r.ledger, { now: 200, maxLines: 20, maxButtons: 5 });
  expect(text).toContain("[Stale branch] feat/x");
  expect(text).toContain("[Dependency update PR] next 15.5.15 → 16.4.3");
  expect(text).not.toContain("(deps)(deps)");
});

// ADR-0072 (spec §9, AC 22): an attention todo gets its size by rule — its brief's size, over which
// `sizes.attention` wins; an unknown kind is big. The queue stores it `by: "engine"`.
test("every brief kind has a size; the spec's defaults hold", async () => {
  const { isOrderSize } = await import("../src/engine/order-size");
  for (const [kind, b] of Object.entries(ATTENTION_BRIEFS)) expect(isOrderSize(b.size), kind).toBe(true);
  const want: Record<string, string[]> = {
    quick: ["dirty", "stale_branch", "worktree", "unpushed", "no_upstream", "decision_stale", "thread_waiting"],
    standard: ["ci_failed", "dependabot", "pr_open", "pr_review_requested", "thread_failed", "dispatch_spinning", "queue_paused", "approval_stuck", "skillify_repeat", "ctx_window_suspect", "note_finding", "note_fyi", "drift"],
    big: ["code_scanning", "secret_scanning", "note_request", "issue_open", "history_off", "history_degraded", "backup_failed", "restart_gated"],
  };
  for (const [size, kinds] of Object.entries(want)) for (const k of kinds) expect(ATTENTION_BRIEFS[k]?.size, k).toBe(size as never);
});

test("attentionSize: the brief's size, sizes.attention over it, an unknown kind big", async () => {
  const { attentionSize } = await import("../src/engine/attention-actions");
  const { DEFAULT_SIZES_CFG } = await import("../src/engine/order-size");
  expect(attentionSize("dirty", DEFAULT_SIZES_CFG)).toBe("quick");
  expect(attentionSize("dirty", { ...DEFAULT_SIZES_CFG, attention: { dirty: "standard" } })).toBe("standard");
  expect(attentionSize("no_such_kind", DEFAULT_SIZES_CFG)).toBe("big");
});

test("→ todo on a dirty item submits it as an engine size: quick by default, the config's size when set", async () => {
  const { DEFAULT_SIZES_CFG } = await import("../src/engine/order-size");
  for (const [sizes, want] of [[undefined, "quick"], [{ ...DEFAULT_SIZES_CFG, attention: { dirty: "standard" } }, "standard"]] as const) {
    const r = rig();
    const seen: unknown[] = [];
    const q = r.deps.todo as unknown as { submit: (p: unknown) => Promise<string>; launcher: () => unknown };
    const inner = q.submit;
    q.submit = (p) => (seen.push(p), inner(p));
    q.launcher = () => ({ deps: sizes ? { sizes } : {}, replyChat: 1 });
    const [id] = reconcile(r.ledger, "engine", "gold", [draft({ kind: "dirty", key: "dirty:1", title: "3 uncommitted files" })], 100).opened;
    expect((await applyAttentionAction(r.deps, id!, "todo", 200)).ok).toBe(true);
    expect(seen[0]).toMatchObject({ engineSize: want });
  }
});

// ── WCCA W1 T23 (ADR-0085): the verification kinds' taps ──────────────────────────────────────────
import { attentionActions, attentionLabel, isAttentionAction } from "../src/engine/attention-actions";
import { raise } from "../src/engine/attention";

function verifyRig() {
  const ledger = openLedger(":memory:");
  const calls: string[] = [];
  const todo = {
    acceptTodo: async (id: number, at: number) => (calls.push(`accept:${id}:${at}`), `#${id} accepted: done.`),
    rejectTodo: async (id: number, at: number) => (calls.push(`reject:${id}:${at}`), `#${id} rejected.`),
    reverify: async (id: number, by: string) => (calls.push(`reverify:${id}:${by}`), "re-verify is not built yet"),
    launcher: () => undefined,
  } as unknown as TodoQueue;
  const item = (kind: string, key: string, facts: Record<string, string | number> = {}) =>
    raise(ledger, { project: "gold", folder: "/home/gold", source: "verify", kind, key, title: `${kind} ${key}`, severity: "high", facts }, 1000);
  return { ledger, calls, item, deps: { ledger, todo, snoozeMs: 24 * H } };
}

test("the verification kinds offer their own taps, in order, and no → todo (T23, spec 7.2)", () => {
  const acts = (kind: string) => attentionActions({ kind, detail: undefined });
  expect(acts("policy_changed")).toEqual(["accept", "snooze", "dismiss"]);
  expect(acts("acceptance")).toEqual(["accept", "reject", "snooze"]);
  expect(acts("verify_unavailable")).toEqual(["reverify", "snooze", "dismiss"]);
  expect(acts("verdict_stale")).toEqual(["reverify", "snooze", "dismiss"]);
  for (const a of ["accept", "reject", "reverify"]) expect(isAttentionAction(a)).toBe(true);
  expect(attentionLabel("accept", 24)).toBe("accept");
  expect(attentionLabel("reject", 24)).toBe("reject");
  expect(attentionLabel("reverify", 24)).toBe("re-verify");
});

test("accept / reject on an acceptance item call the todo queue and drop the buttons", async () => {
  const r = verifyRig();
  const id = r.item("acceptance", "todo:7", { todo: 7 });
  const a = await applyAttentionAction(r.deps, id, "accept", 5000);
  expect(a).toMatchObject({ ok: true, drop: true });
  expect(r.calls).toEqual(["accept:7:5000"]);
  const id2 = r.item("acceptance", "todo:8", { todo: 8 });
  await applyAttentionAction(r.deps, id2, "reject", 6000);
  expect(r.calls).toEqual(["accept:7:5000", "reject:8:6000"]);
});

test("a tap the item's kind does not offer is refused (accept on a stale-verdict item, reject on a policy item)", async () => {
  const r = verifyRig();
  const stale = r.item("verdict_stale", "todo:3", { todo: 3 });
  expect(await applyAttentionAction(r.deps, stale, "accept", 1)).toMatchObject({ ok: false });
  const pol = r.item("policy_changed", "/home/gold", { hash: "h1" });
  expect(await applyAttentionAction(r.deps, pol, "reject", 1)).toMatchObject({ ok: false });
  expect(r.calls).toEqual([]);
});

test("reverify calls the todo queue as the operator and keeps the item (placeholder text until T24)", async () => {
  const r = verifyRig();
  const id = r.item("verify_unavailable", "todo:9", { todo: 9, reason: "no runner" });
  const out = await applyAttentionAction(r.deps, id, "reverify", 1);
  expect(r.calls).toEqual(["reverify:9:operator"]);
  expect(out.text).toContain("not built yet");
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeUndefined();
});

test("a todo-side tap without a todo id fact or without a queue is refused, never thrown", async () => {
  const r = verifyRig();
  const noFact = r.item("acceptance", "todo:oops", {});
  expect(await applyAttentionAction(r.deps, noFact, "accept", 1)).toMatchObject({ ok: false });
  const id = r.item("acceptance", "todo:4", { todo: 4 });
  expect(await applyAttentionAction({ ledger: r.ledger, snoozeMs: H }, id, "accept", 1)).toMatchObject({ ok: false });
});

test("accept on policy_changed accepts the hash in the item's facts, records policy_accepted, resolves the item (AC 1.2.7 tap half)", async () => {
  const r = verifyRig();
  r.ledger.savePolicy("/home/gold", "h-new", { checks: [] }, 10);
  const id = r.item("policy_changed", "/home/gold", { hash: "h-new", from: "h-old", lines: "checks: +lint" });
  expect(r.ledger.acceptedPolicy("/home/gold")).toBeUndefined();
  const out = await applyAttentionAction(r.deps, id, "accept", 2000);
  expect(out).toMatchObject({ ok: true, drop: true });
  expect(r.ledger.acceptedPolicy("/home/gold")?.hash).toBe("h-new");
  expect(r.ledger.listEvents({ kind: "policy_accepted", limit: 5 })[0]?.data).toMatchObject({ folder: "/home/gold", hash: "h-new", by: "operator" });
  expect(r.ledger.attentionById(id)!.resolvedAt).toBe(2000);
});

test("accept on policy_changed refuses a hash the ledger no longer knows (the item refreshes, nothing is accepted)", async () => {
  const r = verifyRig();
  const id = r.item("policy_changed", "/home/gold", { hash: "gone" });
  const out = await applyAttentionAction(r.deps, id, "accept", 1);
  expect(out.ok).toBe(false);
  expect(out.text).toContain("/verify policy");
  expect(r.ledger.acceptedPolicy("/home/gold")).toBeUndefined();
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeUndefined();
});

test("accept on a stale policy_changed card (a newer policy was resolved since) accepts nothing and points to /verify policy (spec 7.2)", async () => {
  const r = verifyRig();
  r.ledger.savePolicy("/home/gold", "h-old", { checks: [] }, 10);
  r.ledger.savePolicy("/home/gold", "h-new", { checks: ["lint"] }, 20);
  const id = r.item("policy_changed", "/home/gold", { hash: "h-old" });
  const out = await applyAttentionAction(r.deps, id, "accept", 2000);
  expect(out.ok).toBe(false);
  expect(out.text).toContain("/verify policy");
  expect(r.ledger.acceptedPolicy("/home/gold")).toBeUndefined();
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeUndefined();
  // The current card still accepts.
  const cur = r.item("policy_changed", "/home/gold", { hash: "h-new" });
  expect(await applyAttentionAction(r.deps, cur, "accept", 2001)).toMatchObject({ ok: true });
  expect(r.ledger.acceptedPolicy("/home/gold")?.hash).toBe("h-new");
});

test("accept on a policy seen before (older row, but the hash resolved at the folder's HEAD now) accepts with a tap", async () => {
  const r = verifyRig();
  r.ledger.savePolicy("/home/gold", "h-a", { checks: [] }, 10);
  r.ledger.savePolicy("/home/gold", "h-b", { checks: ["lint"] }, 20); // newer row, but HEAD is back at h-a
  const id = r.item("policy_changed", "/home/gold", { hash: "h-a" });
  const deps = { ...r.deps, currentPolicyHash: () => "h-a" };
  expect(await applyAttentionAction(deps, id, "accept", 3000)).toMatchObject({ ok: true });
  expect(r.ledger.acceptedPolicy("/home/gold")?.hash).toBe("h-a");
  // A hash that HEAD no longer resolves to is refused, even when it is the newest row.
  const id2 = r.item("policy_changed", "/home/other", { hash: "h-b" });
  const bad = await applyAttentionAction({ ...r.deps, currentPolicyHash: () => "h-zzz" }, id2, "accept", 3001);
  expect(bad.ok).toBe(false);
});

test("ledger.newestPolicy is the newest saved row of the folder by created_at", () => {
  const r = verifyRig();
  expect(r.ledger.newestPolicy("/home/gold")).toBeUndefined();
  r.ledger.savePolicy("/home/gold", "a", {}, 10);
  r.ledger.savePolicy("/home/gold", "b", {}, 30);
  r.ledger.savePolicy("/home/gold", "c", {}, 20);
  r.ledger.savePolicy("/home/other", "z", {}, 99);
  expect(r.ledger.newestPolicy("/home/gold")?.hash).toBe("b");
});

// ── WCCA W2 T26 (ADR-0086, spec 8.2): loop and incident items and their taps ─────────────────────────
import { LOOPS } from "../src/engine/loops";
import { LOOP_KINDS, INCIDENT_KINDS } from "../src/engine/needs-you";

function w2Rig(opts: { queue?: boolean } = {}) {
  const ledger = openLedger(":memory:");
  const trace = createTrace({ ledger, registry: createRegistry() });
  const { q, submitted } = fakeQueue(ledger);
  const submits: Array<Record<string, unknown>> = [];
  const todo = { ...(q as object), submit: async (p: Record<string, unknown> & { project: string; brief: string; cause?: { msgId: number; threadId: number } }) => {
    submits.push(p);
    submitted.push(p.brief);
    const t = ledger.addTodo({ project: basename(p.project), folder: p.project, brief: p.brief, workClass: "interactive", createdBy: "operator", cause: p.cause }, 1000);
    return `queued #${t.id}`;
  } } as unknown as TodoQueue;
  const inc = (state: "open" | "fix_verified" | "resolved" = "open") => {
    const row = ledger.upsertIncidentFromSource({ project: "gold", folder: "/home/gold", source: "command", env: "dev", fingerprint: "fp", title: "boom", count: 14, firstSeen: 100, lastSeen: 200 }, 1000).row;
    if (state !== "open") ledger.updateIncident(row.id, { state, ...(state === "fix_verified" ? { fixVerifiedAt: 1100 } : {}) }, 1100);
    return row;
  };
  const item = (kind: string, key: string, facts: Record<string, string | number>, source: "incident" | "loop" = "incident") =>
    raise(ledger, { project: "gold", folder: "/home/gold", source, kind, key, title: `${kind} ${key}`, severity: "normal", facts }, 1000);
  return { ledger, submits, submitted, inc, item, deps: { ledger, todo: opts.queue === false ? undefined : todo, trace, snoozeMs: 24 * H } };
}

test("T26: each loop and incident kind offers exactly its spec 8.2 actions, with labels", () => {
  const acts = (kind: string) => attentionActions({ kind, detail: undefined });
  expect(acts("loop_observing")).toEqual(["golive", "snooze", "dismiss"]);
  expect(acts("incident_reopened")).toEqual(["todo", "resolve", "snooze"]);
  expect(acts("incident_no_todo")).toEqual(["todo", "resolve", "snooze", "dismiss"]);
  expect(acts("incident_stuck")).toEqual(["todo", "resolve", "snooze"]);
  expect(acts("incident_no_test")).toEqual(["snooze", "dismiss"]);
  expect(acts("incident_undeployed")).toEqual(["deployed", "resolve", "snooze"]);
  expect(acts("incident_source_refused")).toEqual(["snooze", "dismiss"]);
  for (const k of [...LOOP_KINDS, ...INCIDENT_KINDS]) expect(acts(k).length).toBeGreaterThan(0);
  for (const a of ["golive", "resolve", "deployed"]) expect(isAttentionAction(a)).toBe(true);
  expect(attentionLabel("golive", 24)).toBe("go live");
  expect(attentionLabel("resolve", 24)).toBe("resolve");
  expect(attentionLabel("deployed", 24)).toBe("deployed");
});

test("T26: golive sets the loop's observe override off, records it and resolves the item", async () => {
  const r = w2Rig();
  const name = LOOPS[0]!.name;
  r.ledger.setObserve(name, true);
  const id = r.item("loop_observing", name, { loop: name }, "loop");
  const out = await applyAttentionAction(r.deps, id, "golive", 5000);
  expect(out).toMatchObject({ ok: true, drop: true });
  expect(r.ledger.getObserve(name)).toBe(false);
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeDefined();
});

test("T26: golive on an unknown loop is refused and keeps the buttons; a tap the kind does not offer is refused", async () => {
  const r = w2Rig();
  const id = r.item("loop_observing", "no-such-loop", { loop: "no-such-loop" }, "loop");
  expect(await applyAttentionAction(r.deps, id, "golive", 1)).toMatchObject({ ok: false });
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeUndefined();
  const other = r.item("incident_no_test", "incident:1", { incident: 1 });
  expect(await applyAttentionAction(r.deps, other, "golive", 1)).toMatchObject({ ok: false });
  expect(await applyAttentionAction(r.deps, other, "resolve", 1)).toMatchObject({ ok: false });
});

test("T26: resolve moves the incident to resolved by the operator, records incident_state and resolves the item", async () => {
  const r = w2Rig();
  const inc = r.inc();
  const id = r.item("incident_no_todo", `incident:${inc.id}`, { incident: inc.id });
  const out = await applyAttentionAction(r.deps, id, "resolve", 7000);
  expect(out).toMatchObject({ ok: true, drop: true });
  expect(r.ledger.incidentById(inc.id)).toMatchObject({ state: "resolved", resolvedBy: "operator", resolvedAt: 7000 });
  expect(r.ledger.attentionById(id)!.resolvedAt).toBeDefined();
  expect(r.ledger.listEvents({ kind: "incident_state" }).map((e) => e.data)).toEqual([expect.objectContaining({ id: inc.id, from: "open", to: "resolved" })]);
});

test("T26: deployed on a fix_verified incident moves it to deployed; on an open incident it is refused and keeps the buttons", async () => {
  const r = w2Rig();
  const ok = r.inc("fix_verified");
  const id = r.item("incident_undeployed", `incident:${ok.id}`, { incident: ok.id });
  expect(await applyAttentionAction(r.deps, id, "deployed", 9000)).toMatchObject({ ok: true, drop: true });
  expect(r.ledger.incidentById(ok.id)).toMatchObject({ state: "deployed", deployedBy: "operator", deployedAt: 9000 });
  expect(r.ledger.incidentById(ok.id)!.observedUntil).toBeGreaterThan(9000);
  const r2 = w2Rig();
  const open = r2.inc();
  const id2 = r2.item("incident_undeployed", `incident:${open.id}`, { incident: open.id });
  const out = await applyAttentionAction(r2.deps, id2, "deployed", 9000);
  expect(out.ok).toBe(false);
  expect(out.drop).toBeUndefined();
  expect(r2.ledger.incidentById(open.id)!.state).toBe("open");
  expect(r2.ledger.attentionById(id2)!.resolvedAt).toBeUndefined();
});

test("T26: resolve with a missing incident is refused; observeDays comes from the deps config", async () => {
  const r = w2Rig();
  const id = r.item("incident_stuck", "incident:999", { incident: 999 });
  expect(await applyAttentionAction(r.deps, id, "resolve", 1)).toMatchObject({ ok: false });
  const inc = r.inc("fix_verified");
  const id2 = r.item("incident_undeployed", `incident:${inc.id}`, { incident: inc.id });
  await applyAttentionAction({ ...r.deps, incidentsCfg: () => ({ observeDays: 2 }) }, id2, "deployed", 1000);
  expect(r.ledger.incidentById(inc.id)!.observedUntil).toBe(1000 + 2 * 86_400_000);
});

test("T26: → todo on incident_no_todo queues a bug todo with the incident id; a second tap shows the existing todo", async () => {
  const r = w2Rig();
  const inc = r.inc();
  const id = r.item("incident_no_todo", `incident:${inc.id}`, { incident: inc.id });
  const first = await applyAttentionAction(r.deps, id, "todo", 2000);
  expect(first.ok).toBe(true);
  expect(r.submits).toHaveLength(1);
  expect(r.submits[0]).toMatchObject({ workKind: "bug", incidentId: inc.id });
  expect(r.submitted[0]).toContain(`incident #${inc.id}`);
  expect(r.submitted[0]).toContain('"boom"');
  const second = await applyAttentionAction(r.deps, id, "todo", 3000);
  expect(second.text).toContain("already todo #");
  expect(r.submits).toHaveLength(1);
});

test("T26: → todo on an incident item whose incident is gone is refused", async () => {
  const r = w2Rig();
  const id = r.item("incident_stuck", "incident:42", { incident: 42 });
  expect(await applyAttentionAction(r.deps, id, "todo", 1)).toMatchObject({ ok: false });
  expect(r.submits).toHaveLength(0);
});

// ── WCCA W2 T24: the three incident kinds have a brief template ───────────────────────────────────
test("T24: incident_no_todo, incident_reopened and incident_stuck have a standard brief that finds the cause first", () => {
  for (const kind of ["incident_no_todo", "incident_reopened", "incident_stuck"]) {
    const b = ATTENTION_BRIEFS[kind];
    expect(b, kind).toBeDefined();
    expect(b!.size).toBe("standard");
    expect(b!.task).toContain("{title}");
    expect(b!.task.toLowerCase()).toContain("cause");
    expect(b!.doneWhen).toContain("regression test");
  }
});

// ── WCCA W3 T19 (ADR-0097, spec 10.2 and 6.4; S.2, D.2, D.8) ────────────────────────────────────────
import { renderDigest, visibleRow } from "../src/engine/attention-actions";
import { PR_KINDS } from "../src/engine/needs-you";
import { DEFAULT_PR_CFG } from "../src/engine/pr-cfg";
import type { DepsHandlerDeps } from "../src/engine/deps-loop";
import type { LinkSyncDeps } from "../src/engine/pr-links";

test("S.2: each W3 kind offers the actions of the spec table", () => {
  const acts = (kind: string, facts?: Record<string, string | number>) => attentionActions({ kind, facts });
  expect(acts("dep_updates", { count: 3 })).toEqual(["deps_test", "deps_test_all", "deps_handled", "snooze"]);
  expect(acts("dep_updates", { count: 3, alerts: 1 })).toEqual(["deps_test", "deps_test_all", "deps_security", "deps_handled", "snooze"]);
  expect(acts("pr_comment_withheld")).toEqual(["dismiss"]);
  expect(acts("pr_round_blocked")).toEqual(["dismiss"]);
  expect(acts("pr_diverged")).toEqual(["dismiss"]);
  expect(acts("pr_paused")).toEqual(["resume", "dismiss"]);
  expect(acts("pr_open", { pr: 7 })).toEqual(["watch", "todo", "snooze", "dismiss"]);
  expect(acts("pr_open", { pr: 7, bot: 1 })).toEqual(["todo", "snooze", "dismiss"]);
  expect(PR_KINDS.length).toBe(4);
});

test("D.2: /attention and the digest never show or count a grouped row; the group item stands for them", () => {
  const r = rig();
  const base = { project: "shop", folder: "/home/shop", source: "github" as const };
  reconcile(r.ledger, "github", "shop", [
    draft({ ...base, kind: "pr_open", key: "1", title: "PR #1", severity: "low", facts: { pr: 1, bot: 1, grouped: 1 } }),
    draft({ ...base, kind: "pr_open", key: "2", title: "PR #2", severity: "low", facts: { pr: 2, bot: 1, grouped: 1 } }),
    draft({ ...base, kind: "dep_updates", key: "main", title: "2 dependency updates (0 major, 0 failing checks)", severity: "low", facts: { count: 2, major: 0, failing: 0, base: "main" } }),
  ], 100);
  const list = renderAttention(r.ledger, { now: 200, maxLines: 30, maxButtons: 10 });
  expect(list.text).toContain("attention: 1 open");
  expect(list.text).not.toContain("PR #1");
  expect(list.buttons.map((b) => b.kind)).toEqual(["dep_updates"]);
  const dg = renderDigest(r.ledger, { now: 200, prevIds: [], maxLines: 30 });
  expect(dg.text).toContain("1 open");
  expect(dg.ids).toHaveLength(1);
  expect(visibleRow({ facts: { grouped: 1 } })).toBe(false);
  // Only grouped rows: the list reads as empty.
  reconcile(r.ledger, "github", "solo", [draft({ ...base, project: "solo", kind: "pr_open", key: "9", title: "PR #9", severity: "low", facts: { pr: 9, grouped: 1 } })], 100);
  expect(renderAttention(r.ledger, { project: "solo", now: 200, maxLines: 30, maxButtons: 10 }).text).toBe("✓ nothing needs attention in solo");
});

function depsRig() {
  const r = rig();
  const subs: string[] = [];
  const todo = {
    launcher: () => ({ deps: {} as never, replyChat: 1 }),
    submit: async (p: { project: string; brief: string }) => {
      subs.push(p.project);
      const t = r.ledger.addTodo({ project: basename(p.project), folder: p.project, brief: p.brief, workClass: "background", createdBy: "operator" }, 1000);
      return `queued #${t.id}`;
    },
  } as unknown as TodoQueue;
  const hd: DepsHandlerDeps = { ledger: r.ledger, cfg: () => ({ ...DEFAULT_PR_CFG, deps: { ...DEFAULT_PR_CFG.deps, enabled: true } }), todo: () => todo, now: () => 1000 };
  const add = (project: string, n: number, jump = "minor") =>
    reconcile(r.ledger, "github", project, [
      ...listOpen(r.ledger, { project, now: 1 }).map((x) => draft({ project, folder: `/home/${project}`, source: "github", kind: x.kind, key: x.key, title: x.title, severity: "low", facts: x.facts })),
      draft({ project, folder: `/home/${project}`, source: "github", kind: "pr_open", key: String(n), title: `PR #${n}`, severity: "low", facts: { pr: n, bot: 1, base: "main", ci: "success", grouped: 1, dep: `pkg${n}`, from: "1.0.0", to: "1.1.0", jump } }),
    ], 100);
  return { ...r, subs, hd, add };
}

test("D.8: the group item's button queues one update for ITS project and base only, and a second tap shows the todo", async () => {
  const r = depsRig();
  r.add("shop", 1); r.add("blog", 2);
  for (const p of ["shop", "blog"]) reconcile(r.ledger, "github", p, [
    ...r.ledger.attentionRows(p, "github").filter((x) => x.kind === "pr_open").map((x) => draft({ project: p, folder: `/home/${p}`, source: "github", kind: "pr_open", key: x.key, title: x.title, severity: "low", facts: x.facts })),
    draft({ project: p, folder: `/home/${p}`, source: "github", kind: "dep_updates", key: "main", title: "1 dependency updates", severity: "low", facts: { count: 1, major: 0, failing: 0, base: "main" } }),
  ], 101);
  const item = r.ledger.attentionRows("shop", "github").find((x) => x.kind === "dep_updates")!;
  const res = await applyAttentionAction({ ...r.deps, deps: r.hd }, item.id, "deps_test", 1000);
  expect(res.ok).toBe(true);
  expect(res.text).toContain("shop");
  expect(r.subs).toEqual(["/home/shop"]);
  expect(r.ledger.attentionById(item.id)?.todoId).toBeDefined();
  const again = await applyAttentionAction({ ...r.deps, deps: r.hd }, item.id, "deps_test", 1001);
  expect(r.subs).toHaveLength(1);
  expect(again.text).toContain("todo #");
});

test("D.8: deps_handled dismisses the group item and queues nothing; the deps taps refuse on other kinds and without the deps wiring", async () => {
  const r = depsRig();
  reconcile(r.ledger, "github", "shop", [draft({ project: "shop", folder: "/home/shop", source: "github", kind: "dep_updates", key: "main", title: "d", severity: "low", facts: { count: 1, base: "main" } })], 100);
  const item = r.ledger.attentionRows("shop", "github")[0]!;
  const res = await applyAttentionAction({ ...r.deps, deps: r.hd }, item.id, "deps_handled", 1000);
  expect(res.ok).toBe(true);
  expect(r.subs).toEqual([]);
  expect(r.ledger.attentionById(item.id)?.dismissed).toBe(true);
  const other = r.ledger.insertAttention(draft(), 1);
  expect((await applyAttentionAction({ ...r.deps, deps: r.hd }, other, "deps_test", 1000)).ok).toBe(false);
  reconcile(r.ledger, "github", "blog", [draft({ project: "blog", folder: "/home/blog", source: "github", kind: "dep_updates", key: "main", title: "d", severity: "low", facts: { count: 1, base: "main" } })], 100);
  const blog = r.ledger.attentionRows("blog", "github")[0]!;
  expect(await applyAttentionAction(r.deps, blog.id, "deps_test", 1000)).toMatchObject({ ok: false, text: expect.stringContaining("unavailable") });
});

test("resume: a paused link opens again with no reason and its item resolves; other states refuse", async () => {
  const r = rig();
  const link = r.ledger.upsertPrLink({ repo: "o/mirshad", number: 12, project: "mirshad", folder: "/home/mirshad", origin: "agent", title: "t", url: "u", headBranch: "b", baseBranch: "main" }, 1);
  r.ledger.updatePrLink(link.id, { state: "paused", pausedReason: "max_rounds", rounds: 3 }, 2);
  const id = r.ledger.insertAttention(draft({ project: "mirshad", folder: "/home/mirshad", source: "loop", kind: "pr_paused", key: `link:${link.id}`, title: "paused", facts: { pr: 12, rounds: 3 } }), 3);
  const res = await applyAttentionAction(r.deps, id, "resume", 10);
  expect(res.ok).toBe(true);
  expect(r.ledger.prLinkById(link.id)).toMatchObject({ state: "open" });
  expect(r.ledger.prLinkById(link.id)?.pausedReason).toBeUndefined();
  expect(r.ledger.prLinkById(link.id)?.roundsBase).toBe(3); // the round budget restarts (final review 11)
  expect(r.ledger.attentionById(id)?.resolvedAt).toBe(10);
  const wrong = r.ledger.insertAttention(draft({ source: "loop", kind: "pr_comment_withheld", key: "link:1" }), 3);
  expect((await applyAttentionAction(r.deps, wrong, "resume", 10)).ok).toBe(false);
});

test("watch: adopts the PR of a pr_open item through adoptPr; a refusal is the tap's answer", async () => {
  const r = rig();
  const calls: string[][] = [];
  const reply = (args: string[]) => {
    calls.push(args);
    if (args[0] === "repo") return { ok: true, out: JSON.stringify({ nameWithOwner: "o/shop" }) };
    return { ok: true, out: JSON.stringify({ number: 7, title: "Fix cart", url: "https://github.com/o/shop/pull/7", headRefName: "fix/cart", baseRefName: "main", headRefOid: "abc", isDraft: false, isCrossRepository: false, author: { login: "neo", is_bot: false }, labels: [], statusCheckRollup: [] }) };
  };
  const links: LinkSyncDeps = {
    ledger: r.ledger, cfg: () => ({ ...DEFAULT_PR_CFG, links: { ...DEFAULT_PR_CFG.links, enabled: true } }), now: () => 50, notice: async () => false,
    read: { gh: async (_f: string, a: string[]) => ({ ...reply(a), err: "" }), git: async () => ({ ok: false, out: "", err: "" }) } as never,
  };
  const id = r.ledger.insertAttention(draft({ project: "shop", folder: "/home/shop", source: "github", kind: "pr_open", key: "7", title: "PR #7: Fix cart", facts: { pr: 7, prTitle: "Fix cart" } }), 1);
  const res = await applyAttentionAction({ ...r.deps, links }, id, "watch", 60);
  expect(res.ok).toBe(true);
  expect(r.ledger.prLinkByPr("o/shop", 7)).toMatchObject({ origin: "adopted", project: "shop" });
  expect((await applyAttentionAction(r.deps, id, "watch", 60)).ok).toBe(false); // no wiring -> unavailable
  const off = await applyAttentionAction({ ...r.deps, links: { ...links, cfg: () => DEFAULT_PR_CFG } }, id, "watch", 60);
  expect(off).toMatchObject({ ok: false });
  expect(off.text).toContain("links");
});
