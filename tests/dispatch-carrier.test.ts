// W4 T18: the dispatch brief carrier (ADR-0091, AC P.4, P.5, P.8). `brief` is today's bytes; `system` moves the rules
// block into the cached system prompt; Codex gets the block in front of the input on a new thread only.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { briefForSize } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createLedgerMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { orderBody } from "../src/engine/brief-sections";
import { standingRulesBlock, BIG_HEAD } from "../src/engine/standing-rules";
import type { BriefsCfg } from "../src/engine/efficiency-cfg";
import type { Order } from "../src/types";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";

const TASK = "Fix the login redirect.";
const NOTES = "[PROJECT NOTES]\n\n";
const SYSTEM: BriefsCfg = { carrier: "system", excludeDynamicSections: true };
const BRIEF: BriefsCfg = { carrier: "brief", excludeDynamicSections: true };

function makeDeps(extra: Partial<DispatchDeps> = {}): DispatchDeps {
  return {
    ledger: openLedger(":memory:"), registry: createRegistry(), trust: openTrustStore(":memory:"),
    meter: createLedgerMeter({ costUsdIn: () => 0, windowBudgetUsd: 100, reservePct: 0.2, windowMs: 3_600_000, guard: () => "off", limits: () => [], now: () => 0 }),
    reply: () => {}, askApproval: async () => "deny", notes: { block: () => NOTES } as never, ...extra,
  };
}

function run(d: DispatchDeps, o: { resume?: boolean; provider?: "subscription" | "codex" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "neo-carrier-"));
  mkdirSync(join(root, "p1"));
  const seen: { task: string; deps?: RunDeps }[] = [];
  const start = (order: Order, _h: RunHandlers, dd?: RunDeps) => {
    seen.push({ task: order.task, deps: dd });
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, done: new Promise<RunResult>(() => {}) };
  };
  if (o.resume) {
    const prior: Order = { id: "prior", source: "neo", folder: join(root, "p1"), task: "prior", chatId: SUB_CHAT, createdAt: 0 };
    const s = d.registry.add(prior, 0);
    d.registry.setSdkSessionId(s.id, "sdk-existing", o.provider);
    d.registry.setStatus(s.id, "idle");
  }
  return { root, seen, go: async () => { await dispatchToProject("p1", TASK, d, 1, { start: start as never, now: () => 1, root }); await new Promise((r) => setTimeout(r, 0)); } };
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

test("P.4 brief mode: the recorded order and the worker's task are today's bytes, with no system prompt", async () => {
  for (const briefs of [undefined, BRIEF]) {
    const d = makeDeps({ ...(briefs ? { briefs } : {}) });
    const r = run(d);
    await r.go();
    expect(r.seen[0]!.task).toBe(NOTES + briefForSize("big", TASK));
    expect(r.seen[0]!.deps?.systemPrompt).toBeUndefined();
    expect(d.ledger.listRecent(5).find((o) => o.task.includes(TASK))!.task).toBe(r.seen[0]!.task);
  }
});

test("P.4 system mode: the run carries the rules append, the prompt holds no rules and follows the body order", async () => {
  const d = makeDeps({ briefs: SYSTEM });
  const r = run(d);
  await r.go();
  const t = r.seen[0]!;
  expect(t.deps?.systemPrompt).toEqual({ append: standingRulesBlock(), excludeDynamicSections: true });
  expect(t.task).toBe(`${orderBody("big", TASK)}\n\n${NOTES.trimEnd()}`);
  expect(t.task).not.toContain("REQUIRED — engineering baseline");
  expect(t.task.startsWith(BIG_HEAD)).toBe(true);
  expect(d.ledger.listRecent(5).find((o) => o.task.includes(TASK))!.task).toBe(t.task);
});

test("P.4 system mode passes the excludeDynamicSections knob through", async () => {
  const d = makeDeps({ briefs: { carrier: "system", excludeDynamicSections: false } });
  const r = run(d);
  await r.go();
  expect(r.seen[0]!.deps?.systemPrompt?.excludeDynamicSections).toBe(false);
});

test("P.5 Codex, new thread: the block leads the input; no system prompt is set", async () => {
  const d = makeDeps({ briefs: SYSTEM, providers: { ownWork: "codex" } as never });
  const r = run(d);
  await r.go();
  expect(r.seen[0]!.deps?.systemPrompt).toBeUndefined();
  expect(r.seen[0]!.task.startsWith(`${standingRulesBlock()}\n\n`)).toBe(true);
  expect(r.seen[0]!.task).toContain(TASK);
});

test("P.5 Codex, resumed thread that holds the rules: the body only", async () => {
  const d = makeDeps({ briefs: SYSTEM, providers: { ownWork: "codex" } as never });
  d.notes = undefined;
  d.ledger.recordEvent("codex_rules_in_thread", { data: { sessionId: "sdk-existing", rulesHash: hash(standingRulesBlock()) } });
  const r = run(d, { resume: true, provider: "codex" });
  await r.go();
  const t = r.seen[0]!;
  expect(t.deps?.resume).toBe("sdk-existing");
  expect(t.task).not.toContain("REQUIRED — engineering baseline");
  expect(t.task).toContain(TASK);
});

test("W4 review 20: a resumed Codex thread no system-mode dispatch started gets the rules block once", async () => {
  const d = makeDeps({ briefs: SYSTEM, providers: { ownWork: "codex" } as never });
  d.notes = undefined;
  const r = run(d, { resume: true, provider: "codex" });
  await r.go();
  expect(r.seen[0]!.deps?.resume).toBe("sdk-existing");
  expect(r.seen[0]!.task.startsWith(`${standingRulesBlock()}\n\n`)).toBe(true);
});

test("W4 review 20: a thread holding an older rules block gets the new one", async () => {
  const d = makeDeps({ briefs: SYSTEM, providers: { ownWork: "codex" } as never });
  d.notes = undefined;
  d.ledger.recordEvent("codex_rules_in_thread", { data: { sessionId: "sdk-existing", rulesHash: "old-hash" } });
  const r = run(d, { resume: true, provider: "codex" });
  await r.go();
  expect(r.seen[0]!.task.startsWith(`${standingRulesBlock()}\n\n`)).toBe(true);
});

test("W4 review 11: a customer dispatch never takes the carrier change", async () => {
  const d = makeDeps({ briefs: SYSTEM, customerSandboxCheck: () => undefined });
  const root = mkdtempSync(join(tmpdir(), "neo-carrier-"));
  mkdirSync(join(root, "p1"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: join(root, "p1") });
  const seen: { task: string; deps?: RunDeps }[] = [];
  const start = (order: Order, _h: RunHandlers, dd?: RunDeps) => {
    seen.push({ task: order.task, deps: dd });
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, done: new Promise<RunResult>(() => {}) };
  };
  const said = await dispatchToProject("p1", TASK, d, -3, { start: start as never, now: () => 1, root, lane: { kind: "read-only" } });
  if (!seen.length) throw new Error(said);
  await new Promise((r) => setTimeout(r, 0));
  expect(seen[0]!.deps?.systemPrompt).toBeUndefined();
  expect(seen[0]!.task).toContain("REQUIRED — engineering baseline");
  expect(d.ledger.listEvents({ kind: "dispatch_start" })[0]!.data).toMatchObject({ carrier: "brief" });
  const labels = (seen[0]!.deps as { spend?: { labels?: { source?: string } } }).spend?.labels;
  expect(labels?.source).toBe("ingress");
});

test("P.8 dispatch_start holds the carrier and the rules hash", async () => {
  for (const [briefs, carrier] of [[undefined, "brief"], [SYSTEM, "system"]] as const) {
    const d = makeDeps({ ...(briefs ? { briefs } : {}) });
    const r = run(d);
    await r.go();
    expect(d.ledger.listEvents({ kind: "dispatch_start" })[0]!.data).toMatchObject({ carrier, rulesHash: hash(standingRulesBlock()) });
  }
});

test("the pipeline hands the config's briefs section to dispatched work", async () => {
  const { dispatchDepsFrom } = await import("../src/engine/pipeline");
  const briefs = { carrier: "system" } as never;
  expect(dispatchDepsFrom({ cfg: { briefs } } as never).briefs).toBe(briefs);
});

test("W4 review 9: dispatchDepsFrom passes the planner, implementer and handoff notes folder to dispatch", async () => {
  const { dispatchDepsFrom } = await import("../src/engine/pipeline");
  const planner = { model: "opus", effort: "max" } as never;
  const implementer = { model: "sonnet", effort: "high" } as never;
  const d = dispatchDepsFrom({ cfg: { planner, implementer, handoffNotesDir: "/notes", workRoot: "/home" } } as never);
  expect(d.planner).toBe(planner);
  expect(d.implementer).toBe(implementer);
  expect(d.handoffNotesDir).toBe("/notes");
  expect(d.workRoot).toBe("/home");
});

// ---- Plan P2 2.1 and 2.3: the knobs on, end to end through dispatchToProject ----
import { readSubagentsCfg } from "../src/engine/efficiency-cfg";
import { SEARCHER_SENTENCE, WAIT_LINE_CLAUDE, EXPLORE_SENTENCE } from "../src/engine/standing-rules";
import { rulesHash } from "../src/engine/dispatch";

test("P2 knobs on: the dispatched order carries the Claude waiting line and the searcher sentence; the start hash is the sent block's", async () => {
  for (const carrier of ["brief", "system"] as const) {
    const d = makeDeps({ briefs: { carrier, excludeDynamicSections: true, waitRule: "per-provider", sleepPollHintAfter: 3 }, subagents: readSubagentsCfg({ searcher: { enabled: true } }) });
    const r = run(d);
    await r.go();
    const t = r.seen[0]!;
    expect(t.task).toContain(WAIT_LINE_CLAUDE);
    expect(t.task).toContain(SEARCHER_SENTENCE);
    expect(t.task).not.toContain(EXPLORE_SENTENCE);
    expect(t.task).not.toContain("POLL in FOREGROUND");
    if (carrier === "system") expect(t.deps?.systemPrompt?.append).toBe(standingRulesBlock({ wait: "claude" }));
    expect(t.deps?.sleepPollHintAfter).toBe(3);
    expect(t.deps?.agents?.searcher).toBeDefined();
    const start = d.ledger.listEvents({ kind: "dispatch_start", limit: 5 })[0];
    expect(start?.data?.rulesHash).toBe(rulesHash({ wait: "claude" }));
  }
});
