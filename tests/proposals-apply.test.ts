// WCCA W7 T32 (ADR-0100, spec §10.5, §10.6, C.6, C.7): apply and reject of rule proposals. Apply is the operator's tap
// only; it re-checks the stored body against its hash and queues ONE operator-caused quick todo (rule_line, check) or
// writes one governor rule row (policy_rule). Reject settles the evidence rows. Nothing is written into the repo here.
import { test, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basename } from "node:path";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createTrace } from "../src/engine/trace";
import { AUTO_MEMORY_DEFAULTS, CORRECTIONS_DEFAULTS } from "../src/engine/learn-cfg";
import { groupKey } from "../src/engine/corrections";
import { listOpen, type AttentionRow } from "../src/engine/attention";
import { attentionActions, applyAttentionAction } from "../src/engine/attention-actions";
import { attentionClass } from "../src/engine/needs-you";
import { CORRECTIONS_REVIEW_RUN_KEY, applyProposal, raiseRuleProposal, rejectProposal, type ProposalDeps, type RuleDeps } from "../src/engine/proposals";
import type { TodoQueue } from "../src/engine/todo-queue";

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;
const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

interface Rig { ledger: Ledger; folder: string; deps: ProposalDeps; briefs: string[]; remembered: string[]; ids: number[] }

function rig(rules: Partial<RuleDeps> = {}): Rig {
  const root = mkdtempSync(join(tmpdir(), "proposal-apply-"));
  roots.push(root);
  const folder = join(root, "gold");
  mkdirSync(folder, { recursive: true });
  const ledger = openLedger(":memory:");
  const briefs: string[] = [];
  const remembered: string[] = [];
  const ids = [1, 2, 3].map((i) =>
    ledger.recordCorrection({ kind: "deny", project: "gold", tool: "Bash", pattern: "git push", groupKey: groupKey({ kind: "deny", project: "gold", tool: "Bash", pattern: "git push" }), at: T0 - i * DAY }));
  ledger.setMeta(CORRECTIONS_REVIEW_RUN_KEY, { at: T0, ids, raised: 0 }, T0);
  const deps: ProposalDeps = {
    ledger, cfg: AUTO_MEMORY_DEFAULTS, root, now: () => T0, targets: () => [{ project: "gold", folder }],
    rules: {
      cfg: { ...CORRECTIONS_DEFAULTS, verifyChecks: false }, policyRules: false,
      queueTodo: async (req) => { briefs.push(req.brief); return { ok: true, todoId: 41 }; },
      remember: (text) => { remembered.push(text); return { ok: true, ref: "mem:9" }; },
      ...rules,
    },
  };
  return { ledger, folder, deps, briefs, remembered, ids };
}

const ruleLine = (r: Rig) => raiseRuleProposal(r.deps, { project: "gold", kind: "rule_line", rule: { file: ".claude/rules/git.md", text: "Never push without asking.", paths: ["src/**"] }, why: "pushed 3 times", evidence: r.ids });
const rowOf = (r: Rig, id: number): AttentionRow => listOpen(r.ledger, { now: T0 }).find((x) => x.id === id)!;
const rawRow = (r: Rig, id: number): AttentionRow => r.ledger.attentionRows("gold", "loop").find((x) => x.id === id)!;
const outcomes = (r: Rig) => r.ledger.correctionsSince(0).map((c) => c.outcome);

test("a proposal item is needs-you and offers apply, reject, snooze", () => {
  expect(attentionClass("proposal")).toBe("needs_you");
  expect(attentionActions({ kind: "proposal" })).toEqual(["apply", "reject", "snooze"]);
});

test("C.6 rule_line: one operator-caused quick todo with the exact text; item resolves; rows applied; remembered; event", async () => {
  const r = rig();
  const p = await ruleLine(r);
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(true);
  expect(res.text).toContain("#41");
  expect(r.briefs).toHaveLength(1);
  expect(r.briefs[0]).toContain(".claude/rules/git.md");
  expect(r.briefs[0]).toContain("Never push without asking.");
  expect(r.briefs[0]).toContain('paths: ["src/**"]');
  expect(r.briefs[0]).toContain("Change nothing else. Commit it.");
  expect(rawRow(r, p.id!).resolvedAt).toBe(T0 + 1);
  expect(outcomes(r)).toEqual(["applied", "applied", "applied"]);
  expect(r.remembered).toHaveLength(1);
  expect(r.remembered[0]).toContain("Never push without asking.");
  expect(r.remembered[0]).toContain(".claude/rules/git.md");
  expect(r.remembered[0]).toContain(`#${r.ids[0]}`);
  expect(r.ledger.listEvents({ kind: "proposal_applied" })).toHaveLength(1);
});

test("C.6 check: a quick todo that adds exactly this check to .neo/checks.json", async () => {
  const r = rig();
  const p = await raiseRuleProposal(r.deps, { project: "gold", kind: "check", check: { name: "no-push", run: ["bun", "test"] }, why: "w", evidence: r.ids });
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(true);
  expect(r.briefs[0]).toContain(".neo/checks.json");
  expect(r.briefs[0]).toContain(JSON.stringify({ name: "no-push", run: ["bun", "test"] }));
  expect(r.briefs[0]).toContain("Run it. Commit.");
  expect(outcomes(r)).toEqual(["applied", "applied", "applied"]);
});

test("C.6 policy_rule: one rule row with created_by proposal:att:<id>; no store = refused", async () => {
  const rows: unknown[] = [];
  const r = rig({ policyRules: true, addPolicyRule: (x) => { rows.push(x); return 7; } });
  const p = await raiseRuleProposal(r.deps, { project: "gold", kind: "policy_rule", policy: { tool: "Bash", pattern: "git push", effect: "ask" }, why: "w", evidence: r.ids });
  expect(p.ok).toBe(true);
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(true);
  expect(rows).toEqual([{ folder: r.folder, tool: "Bash", pattern: "git push", effect: "ask", createdBy: `proposal:att:${p.id}` }]);
  expect(r.briefs).toHaveLength(0);
  // Plan v2 L.3: the applied event names the rule row, so the golden probation can remove it.
  expect(r.ledger.listEvents({ kind: "proposal_applied" })[0]!.data).toMatchObject({ kind: "policy_rule", rule: "op-7" });

  const r2 = rig({ policyRules: true });
  const p2 = await raiseRuleProposal(r2.deps, { project: "gold", kind: "policy_rule", policy: { tool: "Bash", pattern: "rm", effect: "deny" }, why: "w", evidence: r2.ids });
  const res2 = await applyProposal(r2.deps, rowOf(r2, p2.id!), T0 + 1);
  expect(res2.ok).toBe(false);
  expect(res2.text).toContain("governor rules are not available");
  expect(rawRow(r2, p2.id!).resolvedAt).toBeUndefined();
});

test("C.6 policy_rule: a rule store that throws keeps the item open with the reason (fail closed, never a crash)", async () => {
  const r = rig({ policyRules: true, addPolicyRule: () => { throw new Error("/x is not a project folder under the work root"); } });
  const p = await raiseRuleProposal(r.deps, { project: "gold", kind: "policy_rule", policy: { tool: "Bash", pattern: "git push", effect: "ask" }, why: "w", evidence: r.ids });
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(false);
  expect(res.text).toContain("not a project folder");
  expect(rawRow(r, p.id!).resolvedAt).toBeUndefined();
  expect(outcomes(r)).not.toContain("applied");
});

test("C.6 a stale hash refuses and writes nothing; a resolved item refuses", async () => {
  const r = rig();
  const p = await ruleLine(r);
  const row = rowOf(r, p.id!);
  const forged = { ...row, facts: { ...row.facts, body: JSON.stringify({ kind: "rule_line", file: ".claude/rules/git.md", text: "Always push." }) } };
  const bad = await applyProposal(r.deps, forged, T0 + 1);
  expect(bad.ok).toBe(false);
  expect(bad.text).toContain("changed");
  expect(r.briefs).toHaveLength(0);
  expect(outcomes(r)).toEqual([undefined, undefined, undefined]);
  expect((await applyProposal(r.deps, row, T0 + 2)).ok).toBe(true);
  const again = await applyProposal(r.deps, rawRow(r, p.id!), T0 + 3);
  expect(again.ok).toBe(false);
  expect(again.text).toContain("already resolved");
  expect(r.briefs).toHaveLength(1);
});

test("a rule file outside .claude/rules is refused even with a matching hash", async () => {
  const r = rig();
  const p = await ruleLine(r);
  const row = rowOf(r, p.id!);
  const body = JSON.stringify({ kind: "rule_line", file: "CLAUDE.md", text: "x" });
  const { createHash } = await import("node:crypto");
  const res = await applyProposal(r.deps, { ...row, facts: { ...row.facts, body, hash: createHash("sha256").update(body).digest("hex") } }, T0 + 1);
  expect(res.ok).toBe(false);
  expect(r.briefs).toHaveLength(0);
});

test("a refused or failed todo queue leaves the item open and the rows unsettled", async () => {
  const r = rig({ queueTodo: async () => ({ ok: false, text: "held: the interactive reserve" }) });
  const p = await ruleLine(r);
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(false);
  expect(res.text).toContain("held");
  expect(rawRow(r, p.id!).resolvedAt).toBeUndefined();
  expect(outcomes(r)).toEqual([undefined, undefined, undefined]);
  const none = rig({ queueTodo: undefined });
  const q = await ruleLine(none);
  expect((await applyProposal(none.deps, rowOf(none, q.id!), T0 + 1)).ok).toBe(false);
});

test("a failing remember does not undo the apply", async () => {
  const r = rig({ remember: () => { throw new Error("boom"); } });
  const p = await ruleLine(r);
  const res = await applyProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(true);
  expect(outcomes(r)).toEqual(["applied", "applied", "applied"]);
});

test("C.7 reject: rows rejected, item resolved, the same body is refused in the cooldown", async () => {
  const r = rig();
  const p = await ruleLine(r);
  const res = rejectProposal(r.deps, rowOf(r, p.id!), T0 + 1);
  expect(res.ok).toBe(true);
  expect(rawRow(r, p.id!).resolvedAt).toBe(T0 + 1);
  expect(outcomes(r)).toEqual(["rejected", "rejected", "rejected"]);
  const again = await ruleLine(r);
  expect(again.ok).toBe(false);
  expect(again.text).toContain("rejected proposal already exists");
});

test("the apply tap queues through the todo queue as an operator-caused quick todo (attention action path)", async () => {
  const r = rig({ queueTodo: undefined });
  const registry = createRegistry();
  const trace = createTrace({ ledger: r.ledger, registry });
  const seen: Array<{ engineSize?: string; brief: string; project: string }> = [];
  const q = {
    launcher: () => ({ deps: {} as never, replyChat: 1 }),
    submit: async (p: { project: string; brief: string; workClass: "interactive"; engineSize?: string; cause?: { msgId: number; threadId: number } }) => {
      seen.push(p);
      const t = r.ledger.addTodo({ project: basename(p.project), folder: p.project, brief: p.brief, workClass: p.workClass, createdBy: "operator", cause: p.cause }, 1000);
      return `queued #${t.id}`;
    },
  } as unknown as TodoQueue;
  const p = await ruleLine(r);
  const out = await applyAttentionAction({ ledger: r.ledger, todo: q, trace, snoozeMs: 1000, proposals: r.deps }, p.id!, "apply", T0 + 1);
  expect(out.ok).toBe(true);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.engineSize).toBe("quick");
  expect(seen[0]!.project).toBe(r.folder);
  expect(seen[0]!.brief).toContain("Never push without asking.");
  expect(outcomes(r)).toEqual(["applied", "applied", "applied"]);
});
