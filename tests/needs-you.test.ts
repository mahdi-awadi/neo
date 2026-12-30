// ADR-0065: "needs you" is classed by kind in code (unknown kinds fail closed to needs-you), and one read
// model — needsYou() — joins the operator-owned waiting work, failed todos, needs-you attention items and
// the operator's pins. The badge, its count and the pinned strip all read it.
import { test, expect } from "bun:test";
import { openLedger, type AttentionDraft } from "../src/engine/ledger";
import { DEFAULT_KEEP_PATTERNS } from "../src/engine/decision-settle";
import { GITHUB_KINDS } from "../src/engine/producers/github";
import { GIT_KINDS } from "../src/engine/producers/git";
import { ENGINE_KINDS } from "../src/engine/producers/engine";
import { RESTART_KINDS } from "../src/engine/producers/restart";
import { SKILLIFY_KINDS } from "../src/engine/producers/skillify";
import { attentionClass, CLASSED_KINDS, needsYou, pin } from "../src/engine/needs-you";
import { reconcile } from "../src/engine/attention";

const KEEP = DEFAULT_KEEP_PATTERNS;
const NOTE_KINDS = ["note_fyi", "note_finding", "note_request", "note_question"];

function item(over: Partial<AttentionDraft> & Pick<AttentionDraft, "kind" | "key">): AttentionDraft {
  return { project: "p", folder: "/home/p", source: "git", title: `${over.kind} ${over.key}`, severity: "high", ...over };
}

test("every kind a producer raises is classed in the table (a new kind must be classed)", () => {
  for (const k of [...GITHUB_KINDS, ...GIT_KINDS, ...ENGINE_KINDS, ...RESTART_KINDS, ...SKILLIFY_KINDS, ...NOTE_KINDS]) {
    expect(CLASSED_KINDS.has(k)).toBe(true);
  }
});

test("the class is the kind's, never the producer's severity; an unknown kind fails closed to needs-you", () => {
  for (const k of ["note_fyi", "note_finding", "note_request", "dirty", "ci_failed", "pr_open", "stale_branch", "restart_gated", "thread_waiting"]) {
    expect(attentionClass(k)).toBe("housekeeping");
  }
  for (const k of ["thread_failed", "approval_stuck", "queue_paused", "secret_scanning", "code_scanning", "note_question", "decision_stale"]) {
    expect(attentionClass(k)).toBe("needs_you");
  }
  expect(attentionClass("something_new")).toBe("needs_you");
});

test("the live mix (notes, dirty, ci_failed, PRs, stale branches, merge-waiting) needs nothing from the operator", () => {
  const led = openLedger(":memory:");
  led.insertAttention(item({ source: "note", kind: "note_fyi", key: "n1" }), 1);
  led.insertAttention(item({ kind: "dirty", key: "todo:903" }), 1);
  led.insertAttention(item({ source: "github", kind: "ci_failed", key: "main:ci" }), 1);
  led.insertAttention(item({ source: "github", kind: "pr_open", key: "31", severity: "normal" }), 1);
  led.insertAttention(item({ kind: "stale_branch", key: "feat/x", severity: "normal" }), 1);
  led.insertAttention(item({ source: "restart", kind: "restart_gated", key: "merge:chore/agent-sdk-0.3.312", severity: "normal" }), 1);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
});

test("a plan card, a decision, an alert, a failed todo and an unknown-kind item each need the operator", () => {
  const led = openLedger(":memory:");
  const card = led.openDecision({ kind: "decision", question: "Plan waiting for your approval: docs/p.md — P", folder: "/home/p", project: "p" }, 1);
  const plan = led.upsertPlan({ project: "p", folder: "/home/p", path: "docs/p.md", title: "P", sha256: "x", stepsTotal: 1, stepsDone: 0, status: "sent", gate: "approval", decisionId: card } as never);
  const dec = led.openDecision({ kind: "decision", question: "Which bank?", folder: "/home/q", project: "q", orderId: "o1" }, 2);
  const esc = led.openDecision({ kind: "decision", question: "risky shell command: git push", project: "q" }, 3);
  const alert = led.openDecision({ kind: "alert", question: "Disk 95% full", project: "ops" }, 4);
  const t = led.addTodo({ project: "p", folder: "/home/p", brief: "Fix the wallet refund", workClass: "interactive", createdBy: "operator" }, 4);
  led.updateTodo(t.id, { status: "failed", endedAt: 5 });
  const att = led.insertAttention(item({ kind: "brand_new_kind", key: "k", title: "something new" }), 6);
  const got = needsYou({ ledger: led, keepPatterns: KEEP }, 10);
  expect(got.map((i) => [i.ref, i.kind, i.action])).toEqual([
    [`dec:${card}`, "plan", "review"], // ADR-0071: read the plan first, never a blind approve
    [`dec:${dec}`, "decision", "answer"],
    [`dec:${esc}`, "escalation", "open"], // ADR-0102: a waiting tool call is its own kind and opens its card
    [`dec:${alert}`, "alert", "acknowledge"],
    [`todo:${t.id}`, "todo", "retry"],
    [`att:${att}`, "attention", "open"],
  ]);
  expect(got[0]).toMatchObject({ project: "p", plan: { id: plan.id, version: plan.version }, why: "Plan waiting for your approval: docs/p.md — P" });
  expect(got[0]!.stamp).toBe("awaiting"); // the plan card's stamp: where the plan is
  expect(got[1]!.stamp).toBeUndefined();
  expect(got[4]).toMatchObject({ project: "p", why: "Fix the wallet refund", todoId: t.id });
  expect(got[5]!.stamp).toBe("o.0"); // an attention item's stamp: open, no card action yet
  expect(got.every((i) => i.pinned === false)).toBe(true);
});

test("a pin adds any open item; an unpin hides a needs-you item; clearing restores the default", () => {
  const led = openLedger(":memory:");
  const pr = led.insertAttention(item({ source: "github", kind: "pr_open", key: "31", severity: "normal", title: "PR #31: add refunds" }), 1);
  const failed = led.insertAttention(item({ source: "engine", kind: "thread_failed", key: "t9" }), 1);
  expect(pin(led, `att:${pr}`, "pinned", 2)).toMatchObject({ ok: true });
  expect(pin(led, `att:${failed}`, "unpinned", 3)).toMatchObject({ ok: true });
  let got = needsYou({ ledger: led, keepPatterns: KEEP }, 10);
  expect(got.map((i) => [i.ref, i.pinned])).toEqual([[`att:${pr}`, true]]);
  expect(pin(led, `att:${failed}`, null, 4)).toMatchObject({ ok: true });
  got = needsYou({ ledger: led, keepPatterns: KEEP }, 10);
  expect(got.map((i) => i.ref).sort()).toEqual([`att:${failed}`, `att:${pr}`].sort());
});

test("a pin on a resolved, unknown or malformed target is refused with a reason; a pinned item that resolves leaves", () => {
  const led = openLedger(":memory:");
  const a = led.insertAttention(item({ kind: "stale_branch", key: "feat/x" }), 1);
  led.updateAttention(a, { resolvedAt: 2 });
  expect(pin(led, `att:${a}`, "pinned", 3)).toMatchObject({ ok: false });
  expect(pin(led, "att:999", "pinned", 3)).toMatchObject({ ok: false });
  expect(pin(led, "todo:abc", "pinned", 3)).toMatchObject({ ok: false });
  expect(pin(led, "rm -rf", "pinned", 3)).toMatchObject({ ok: false });
  const b = led.insertAttention(item({ kind: "stale_branch", key: "feat/y" }), 1);
  pin(led, `att:${b}`, "pinned", 4);
  led.updateAttention(b, { resolvedAt: 5 });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
});

test("a pinned todo shows while it is active; a done one leaves; a retried failed todo leaves", () => {
  const led = openLedger(":memory:");
  const q = led.addTodo({ project: "p", folder: "/home/p", brief: "Write the docs", workClass: "interactive", createdBy: "operator" }, 1);
  pin(led, `todo:${q.id}`, "pinned", 2);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10).map((i) => [i.ref, i.action])).toEqual([[`todo:${q.id}`, "open"]]);
  led.updateTodo(q.id, { status: "done", endedAt: 3 });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
  const f = led.addTodo({ project: "p", folder: "/home/p", brief: "x", workClass: "interactive", createdBy: "operator" }, 4);
  led.updateTodo(f.id, { status: "failed", endedAt: 5 });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toHaveLength(1);
  led.updateTodo(f.id, { status: "queued" });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
});

test("a snoozed needs-you item is off the list until its snooze ends", () => {
  const led = openLedger(":memory:");
  const a = led.insertAttention(item({ source: "engine", kind: "thread_failed", key: "t1" }), 1);
  led.updateAttention(a, { snoozedUntil: 100 });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 50)).toEqual([]);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 150)).toHaveLength(1);
});

// Review finding 1: a hide applies to the occurrence it was made on — a todo that fails again, or an item
// that resolves and comes back, returns to the list.
test("a hidden failed todo comes back when it fails again", () => {
  const led = openLedger(":memory:");
  const t = led.addTodo({ project: "p", folder: "/home/p", brief: "x", workClass: "interactive", createdBy: "operator" }, 1);
  led.updateTodo(t.id, { status: "failed", endedAt: 5 });
  pin(led, `todo:${t.id}`, "unpinned", 10);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 11)).toEqual([]);
  led.updateTodo(t.id, { status: "failed", endedAt: 20 }); // retried, failed again
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 21).map((i) => i.ref)).toEqual([`todo:${t.id}`]);
});

test("a hidden needs-you item that resolves and comes back is on the list again", () => {
  const led = openLedger(":memory:");
  const draft = item({ source: "engine", kind: "thread_failed", key: "t1" });
  const [id] = reconcile(led, "engine", "p", [draft], 1).opened;
  pin(led, `att:${id}`, "unpinned", 2);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 3)).toEqual([]);
  reconcile(led, "engine", "p", [], 4); // gone
  reconcile(led, "engine", "p", [draft], 5); // back: a new occurrence
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 6).map((i) => i.ref)).toEqual([`att:${id}`]);
});

// ── WCCA W1 T23 (ADR-0085, AC 1.9.6): the four verification kinds need the operator ────────────────
import { VERIFY_KINDS } from "../src/engine/needs-you";

test("the four verification kinds are classed needs-you, in the table, and each shows in the list with its project", () => {
  expect([...VERIFY_KINDS].sort()).toEqual(["acceptance", "policy_changed", "verdict_stale", "verify_unavailable"]);
  const led = openLedger(":memory:");
  const ids = VERIFY_KINDS.map((k) => {
    expect(CLASSED_KINDS.has(k)).toBe(true);
    expect(attentionClass(k)).toBe("needs_you");
    return led.insertAttention(item({ source: "verify", kind: k, key: `todo:${k}`, title: `${k} item` }), 1);
  });
  const got = needsYou({ ledger: led, keepPatterns: KEEP }, 10);
  expect(got.map((i) => i.attentionId).sort()).toEqual([...ids].sort());
  expect(got.every((i) => i.kind === "attention" && i.action === "open" && i.project === "p")).toBe(true);
});

test("a todo waiting for your check can be pinned (it is in the active set) and stays out of the list until pinned", () => {
  const led = openLedger(":memory:");
  const t = led.addTodo({ project: "p", folder: "/home/p", brief: "ship it", workClass: "interactive", createdBy: "operator" }, 1);
  led.updateTodo(t.id, { status: "awaiting-acceptance", endedAt: 5 });
  expect(pin(led, `todo:${t.id}`, "pinned", 6)).toMatchObject({ ok: true });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10).map((i) => i.ref)).toEqual([`todo:${t.id}`]);
});

// ── WCCA W2 T26 (ADR-0086, spec 8.2): loop and incident kinds need the operator ─────────────────────
import { LOOP_KINDS, INCIDENT_KINDS } from "../src/engine/needs-you";

test("T26: the loop and incident kinds are classed needs-you and listed", () => {
  expect([...LOOP_KINDS]).toEqual(["loop_observing"]);
  expect([...INCIDENT_KINDS].sort()).toEqual(["incident_no_test", "incident_no_todo", "incident_reopened", "incident_source_refused", "incident_stuck", "incident_undeployed"]);
  const led = openLedger(":memory:");
  const ids = [...LOOP_KINDS, ...INCIDENT_KINDS].map((k) => {
    expect(CLASSED_KINDS.has(k)).toBe(true);
    expect(attentionClass(k)).toBe("needs_you");
    return led.insertAttention(item({ source: k === "loop_observing" ? "loop" : "incident", kind: k, key: `k:${k}`, title: `${k} item` }), 1);
  });
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10).map((i) => i.attentionId).sort()).toEqual([...ids].sort());
});

// ── WCCA W3 T19 (ADR-0097, spec 10.2): the PR kinds are classed; grouped dependency rows stay out ───
import { PR_KINDS, visibleRow } from "../src/engine/needs-you";

test("T19 S.2: the PR kinds are classed in the table, needs-you ones listed with their project", () => {
  expect([...PR_KINDS].sort()).toEqual(["pr_comment_withheld", "pr_diverged", "pr_paused", "pr_round_blocked"]);
  for (const k of PR_KINDS) expect(CLASSED_KINDS.has(k)).toBe(true);
  expect(attentionClass("pr_comment_withheld")).toBe("housekeeping");
  expect(attentionClass("dep_updates")).toBe("housekeeping");
  for (const k of ["pr_paused", "pr_round_blocked", "pr_diverged"]) expect(attentionClass(k)).toBe("needs_you");
  const led = openLedger(":memory:");
  const ids = PR_KINDS.map((k) => led.insertAttention(item({ source: "loop", kind: k, key: `link:${k}`, title: `${k} item` }), 1));
  const got = needsYou({ ledger: led, keepPatterns: KEEP }, 10);
  expect(got.map((i) => i.attentionId).sort()).toEqual([ids[PR_KINDS.indexOf("pr_diverged")], ids[PR_KINDS.indexOf("pr_paused")], ids[PR_KINDS.indexOf("pr_round_blocked")]].sort());
});

test("T19 D.2: visibleRow hides a grouped row; needs-you never lists one", () => {
  expect(visibleRow({ facts: { grouped: 1 } })).toBe(false);
  expect(visibleRow({ facts: { grouped: 0 } })).toBe(true);
  expect(visibleRow({})).toBe(true);
  const led = openLedger(":memory:");
  led.insertAttention(item({ source: "loop", kind: "pr_paused", key: "link:1", title: "grouped", facts: { grouped: 1 } }), 1);
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
});

// ── WCCA W4 T22 (spec 11.4, AC U.4): the six docs finding kinds are classed housekeeping ──────────
import { DOCS_ATTENTION_KINDS } from "../src/engine/needs-you";

test("T22 U.4: each docs_* kind is in the table as housekeeping, and none reaches the needs-you strip", () => {
  expect([...DOCS_ATTENTION_KINDS]).toEqual(["docs_claude_md_long", "docs_rule_unscoped", "docs_adr_supersede_unmarked", "docs_adr_number_duplicate", "docs_link_missing"]);
  const led = openLedger(":memory:");
  for (const k of DOCS_ATTENTION_KINDS) {
    expect(CLASSED_KINDS.has(k), k).toBe(true);
    expect(attentionClass(k), k).toBe("housekeeping");
    led.insertAttention(item({ source: "docs", kind: k, key: `${k}:CLAUDE.md`, title: `${k} item`, facts: { path: "CLAUDE.md" } }), 1);
  }
  expect(needsYou({ ledger: led, keepPatterns: KEEP }, 10)).toEqual([]);
});

test("a todo the operator stopped needs no attention (ADR-0167); a failed one still does", () => {
  const ledger = openLedger(":memory:");
  const stopped = ledger.addTodo({ project: "p", folder: "/home/p", brief: "a", workClass: "interactive", createdBy: "company" });
  const failed = ledger.addTodo({ project: "p", folder: "/home/p", brief: "b", workClass: "interactive", createdBy: "company" });
  ledger.updateTodo(stopped.id, { status: "failed", failure: "stopped_by_operator", endedAt: 2 });
  ledger.updateTodo(failed.id, { status: "failed", failure: "launch", endedAt: 2 });
  expect(needsYou({ ledger, keepPatterns: KEEP }, 10).map((i) => i.ref)).toEqual([`todo:${failed.id}`]);
});
