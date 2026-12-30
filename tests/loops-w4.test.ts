// WCCA W4 T21 (G-γ): loop spend labels, the loop rules carrier, the docs-audit and docs-changed built-ins.
// Spec AC A.7, P.6, D.2, D.3, D.4 and the loop rows of A.12.
import { test, expect, afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { runProjectLoop } from "../src/engine/project-loop";
import { judgeGoal } from "../src/engine/goal";
import { configureLoopBuiltins, runGate } from "../src/engine/loop-gate";
import { BUILTIN_GATES, CUSTOM_BUILTIN_GATES, isScriptOnly } from "../src/engine/loop-types";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { DOCS_AUDIT_DEFAULTS, readReplayCfg } from "../src/engine/efficiency-cfg";
import { effectiveLoops, operatorLoopShouldStop, startScheduledLoop, type LoopDef } from "../src/engine/loops";
import { loopRulesBlock, standingRulesBlock, LOOP_PUSH_RULE, PUSH_RULE, BIG_TAIL } from "../src/engine/standing-rules";
import { orderBody } from "../src/engine/brief-sections";
import { applyLoopFile } from "../tools/create-loop";
import type { NeoConfig } from "../src/config";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import type { ArchiveDeps } from "../src/engine/transcript-archive";

const T0 = 1_800_000_000_000;
const roots: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
afterEach(() => {
  configureLoopBuiltins(undefined);
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const tok = (n: number) => ({ input: n / 2, output: n / 2, cacheRead: 0, cacheCreation: 0 });
const result = (id: string, tokens?: ReturnType<typeof tok>): RunResult => ({ ok: true, sessionId: id, summary: "", costUsd: 0, ...(tokens ? { tokens } : {}) });
const GOAL = { kind: "command" as const, command: ["false"] };

// ---------------------------------------------------------------------------------------------- A.7 tokens

test("A.7 three iterations of 100 tokens give 300 on the outcome and on the loop run", async () => {
  const out = await runProjectLoop(
    { folder: "/p/gold", prompt: "x", goal: GOAL, bounds: { maxIterations: 3 } },
    { run: async () => result("s", tok(100)), check: async () => ({ met: false, detail: "" }) },
  );
  expect(out.tokens).toEqual({ input: 150, output: 150, cacheRead: 0, cacheCreation: 0 });

  const ledger = openLedger(":memory:");
  const loop: LoopDef = { name: "tok", usage: "/loop tok", summary: "s", folder: "/p/gold", prompt: "go", goal: GOAL, trigger: { kind: "manual" }, bounds: { maxIterations: 3 } };
  await startScheduledLoop(loop, { chatId: 1, reply: () => {}, run: (async () => result("s", tok(100))) as never, check: async () => ({ met: false, detail: "" }), store: ledger });
  expect(ledger.lastLoopRun("tok")!.totalTokens).toBe(300);
});

// ---------------------------------------------------------------------------------------------- A.12 labels

test("A.12 loop iterations carry the labels they are given, and the judge carries its own", async () => {
  const seen: Array<RunDeps | undefined> = [];
  const labels = { source: "loop" as const, workClass: "background" as const, folder: "/p/gold", loopRunId: 7 };
  await runProjectLoop(
    { folder: "/p/gold", prompt: "x", goal: GOAL, bounds: { maxIterations: 2 }, spendLabels: labels },
    { run: async (_o, _h, d) => { seen.push(d); return result("s"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect(seen.map((d) => d?.spend?.labels)).toEqual([labels, labels]);

  const judged: Array<RunDeps | undefined> = [];
  const jl = { ...labels, source: "judge" as const };
  await judgeGoal({ criteria: "c", cwd: "/p/gold", spend: jl, run: async (_o, _h, d) => { judged.push(d); return result("j"); } })();
  expect(judged[0]?.spend?.labels).toEqual(jl);
  expect(judged[0]?.disallowedTools).toBeDefined(); // the read-only base is kept
});

test("A.12 without labels a loop run adds no spend field", async () => {
  const seen: Array<RunDeps | undefined> = [];
  await runProjectLoop(
    { folder: "/p", prompt: "x", goal: GOAL, bounds: { maxIterations: 1 } },
    { run: async (_o, _h, d) => { seen.push(d); return result("s"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect("spend" in (seen[0] ?? {})).toBe(false);
});

test("A.12 a scheduled fire books source loop with the loop run id; a secretary books secretary", async () => {
  const ledger = openLedger(":memory:");
  const seen: Array<RunDeps | undefined> = [];
  const run = (async (_o: unknown, _h: unknown, d?: RunDeps) => { seen.push(d); return result("s"); }) as never;
  const loop: LoopDef = { name: "lab", usage: "/loop lab", summary: "s", folder: "/p/gold", prompt: "go", goal: GOAL, trigger: { kind: "manual" }, bounds: { maxIterations: 1 } };
  await startScheduledLoop(loop, { chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }), store: ledger });
  const id = ledger.lastLoopRun("lab")!.id;
  expect(seen[0]?.spend?.labels).toEqual({ source: "loop", workClass: "background", folder: "/p/gold", project: "gold", loopRunId: id });

  await startScheduledLoop({ ...loop, name: "sec", secretary: true }, { chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }), store: ledger });
  expect(seen[1]?.spend?.labels.source).toBe("secretary");
});

// ---------------------------------------------------------------------------------------------- P.6 carrier

test("P.6 system mode: the append is the loop rules block, the prompt is the loop prompt only", async () => {
  const block = loopRulesBlock();
  const seen: Array<{ task: string; deps?: RunDeps }> = [];
  await runProjectLoop(
    { folder: "/p", prompt: "do the loop", goal: GOAL, bounds: { maxIterations: 1 }, systemRules: { append: block, excludeDynamicSections: true } },
    { run: async (o, _h, d) => { seen.push({ task: o.task, deps: d }); return result("s"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect(seen[0]!.task).toBe("do the loop");
  expect(seen[0]!.deps?.systemPrompt).toEqual({ append: block, excludeDynamicSections: true });
});

test("P.6 brief mode keeps today's bytes: the rules ride in the prompt, no systemPrompt", async () => {
  const seen: Array<{ task: string; deps?: RunDeps }> = [];
  await runProjectLoop(
    { folder: "/p", prompt: "do the loop", goal: GOAL, bounds: { maxIterations: 1 } },
    { run: async (o, _h, d) => { seen.push({ task: o.task, deps: d }); return result("s"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect(seen[0]!.task).toBe(`${loopRulesBlock()}\n\ndo the loop`);
  expect(seen[0]!.deps?.systemPrompt).toBeUndefined();
});

test("P.6 Codex in system mode: a new thread starts with the block, a resumed one does not", async () => {
  const seen: string[] = [];
  await runProjectLoop(
    { folder: "/p", prompt: "go", goal: GOAL, bounds: { maxIterations: 2 }, runDeps: { provider: "codex" }, systemRules: { append: "RULES", excludeDynamicSections: true } },
    { run: async (o, _h, d) => { seen.push(o.task); expect(d?.systemPrompt).toBeUndefined(); return result("t1"); }, check: async () => ({ met: false, detail: "" }) },
  );
  expect(seen).toEqual(["RULES\n\ngo", "go"]);
});

const cfgOf = (carrier: "brief" | "system"): NeoConfig => ({ workers: {}, briefs: { carrier, excludeDynamicSections: true } }) as unknown as NeoConfig;
const plain: LoopDef = { name: "car", usage: "/loop car", summary: "s", folder: "/p/gold", prompt: "go", goal: GOAL, trigger: { kind: "manual" }, bounds: { maxIterations: 1 } };

test("P.6 a scheduled loop on the system carrier appends the loop rules (silence token included); a preamble loop appends the standing rules with the loop push rule", async () => {
  const seen: Array<{ task: string; deps?: RunDeps }> = [];
  const run = (async (o: { task: string }, _h: unknown, d?: RunDeps) => { seen.push({ task: o.task, deps: d }); return result("s"); }) as never;
  const base = { chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }) };
  await startScheduledLoop(plain, { ...base, cfg: cfgOf("system") });
  expect(seen[0]!.task).toBe("go");
  expect(seen[0]!.deps?.systemPrompt?.append).toBe(loopRulesBlock({ silentToken: DEFAULT_LOOPS_CFG.silentToken }));

  await startScheduledLoop({ ...plain, preamble: true }, { ...base, cfg: cfgOf("system") });
  // P.2: a preamble loop keeps the big workflow head and tail (with the loop push rule) in the prompt; the rules ride in system.
  expect(seen[1]!.task).toBe(orderBody("big", "go").replace(PUSH_RULE, LOOP_PUSH_RULE));
  expect(seen[1]!.task).toContain(LOOP_PUSH_RULE);
  expect(seen[1]!.task).not.toContain(PUSH_RULE);
  expect(seen[1]!.task).toContain(BIG_TAIL);
  expect(seen[1]!.deps?.systemPrompt?.append).toBe(standingRulesBlock());

  await startScheduledLoop(plain, { ...base, cfg: cfgOf("brief") });
  expect(seen[2]!.task).toContain(loopRulesBlock({ silentToken: DEFAULT_LOOPS_CFG.silentToken }));
  expect(seen[2]!.deps?.systemPrompt).toBeUndefined();
});

test("C.6 / §6.4 a loop run gets the PreCompact hook when the archive is on, and a compact boundary records context_compacted either way", async () => {
  const ledger = openLedger(":memory:");
  const mkArchive = (enabled: boolean): ArchiveDeps => ({
    ledger, cfg: () => ({ archive: { enabled, dir: "/tmp/x", keepDays: 1 }, localGc: true, factsMaxChars: 0 }) as unknown as ReturnType<ArchiveDeps["cfg"]>,
    now: () => 1, facts: () => ({ dirty: 0, dirtySample: [], openDecisions: 0 }),
  });
  const seen: Array<{ h: RunHandlers; d?: RunDeps }> = [];
  const run = (async (_o: unknown, h: RunHandlers, d?: RunDeps) => { seen.push({ h, d }); return result("s"); }) as never;
  const base = { chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }) };
  await startScheduledLoop(plain, { ...base, archive: mkArchive(true) });
  expect(typeof seen[0]!.h.onPreCompact).toBe("function");
  expect(seen[0]!.d?.transcriptGc).toBe(true);
  seen[0]!.h.onCompacted?.({ sessionId: "sx", trigger: "auto", preTokens: 10, postTokens: 2 });
  await startScheduledLoop(plain, { ...base, archive: mkArchive(false) });
  expect(seen[1]!.h.onPreCompact).toBeUndefined();
  expect(seen[1]!.d?.transcriptGc).toBeUndefined();
  seen[1]!.h.onCompacted?.({ sessionId: "sy", trigger: "manual", preTokens: 20 });
  const ev = ledger.listEvents({ kind: "context_compacted" });
  expect(ev.map((e) => e.data)).toEqual(expect.arrayContaining([expect.objectContaining({ pre: 10, source: "loop", archived: false }), expect.objectContaining({ pre: 20, trigger: "manual" })]));
  expect(ev).toHaveLength(2);
  await startScheduledLoop(plain, base);
  expect(seen[2]!.h.onCompacted).toBeUndefined();
});

// ---------------------------------------------------------------------------------------------- D.2 docs-audit

function docsFolder(lines: number): string {
  const dir = tmp("docs-audit-");
  writeFileSync(join(dir, "CLAUDE.md"), Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n");
  return dir;
}
const cfgDocs = { workers: {}, docsAudit: { ...DOCS_AUDIT_DEFAULTS, claudeMdMaxLines: 5 } } as unknown as NeoConfig;
const docsLoop = (folder: string): LoopDef => ({ ...effectiveLoops().find((l) => l.name === "docs-audit")!, folder });
const ctx = (observe = false) => ({ observe, how: "scheduled" as const });

test("D.2 the docs-audit built-in: defined script-only on Neo's folder, cron 30 4, off by default", () => {
  const def = effectiveLoops().find((l) => l.name === "docs-audit")!;
  expect(def).toBeDefined();
  expect(isScriptOnly(def)).toBe(true); // script-only: the scheduler never waits on a busy folder for it
  expect(def.gate).toEqual({ kind: "builtin", name: "docs-audit" });
  expect(def.trigger).toEqual({ kind: "cron", expr: "30 4 * * *" });
  expect(def.enabledByDefault).toBe(false);
  expect(def.folder).toBe(effectiveLoops().find((l) => l.name === "docs-sweep")!.folder);
  expect([...BUILTIN_GATES]).toEqual(expect.arrayContaining(["docs-audit", "docs-changed"]));
  expect(CUSTOM_BUILTIN_GATES as readonly string[]).toContain("docs-audit");
  expect(CUSTOM_BUILTIN_GATES as readonly string[]).not.toContain("docs-changed");
});

test("D.2 it raises items for new findings and resolves them when fixed, at zero spend", async () => {
  const folder = docsFolder(20);
  const ledger = openLedger(":memory:");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger, now: () => T0 });
  let workerRuns = 0;
  const loop = docsLoop(folder);
  const fire = () => startScheduledLoop(loop, { chatId: 1, reply: () => {}, run: (async () => { workerRuns++; return result("s"); }) as never, cfg: cfgDocs, store: ledger, now: () => T0 });
  const project = folder.split("/").pop()!;

  await fire();
  const open = ledger.attentionRows(project, "docs").filter((r) => r.resolvedAt === undefined);
  expect(open.map((r) => r.kind)).toEqual(["docs_claude_md_long"]);
  expect(open[0]!.key).toBe("claude_md_long:CLAUDE.md");
  expect(ledger.lastLoopRun("docs-audit")!.mode).toBe("builtin");
  expect(ledger.lastLoopRun("docs-audit")!.totalTokens).toBe(0);
  expect(ledger.lastLoopRun("docs-audit")!.costUsd).toBe(0);
  expect(workerRuns).toBe(0);

  writeFileSync(join(folder, "CLAUDE.md"), "short\n");
  await fire();
  expect(ledger.attentionRows(project, "docs").filter((r) => r.resolvedAt === undefined)).toEqual([]);
  expect(workerRuns).toBe(0);
});

test("D.2 the gate answers { fire: false, detail: '<n> findings' }", async () => {
  const ledger = openLedger(":memory:");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger, now: () => T0 });
  expect(await runGate(docsLoop(docsFolder(20)), ctx(), { loops: DEFAULT_LOOPS_CFG })).toEqual({ fire: false, detail: "1 findings" });
  expect(await runGate(docsLoop(docsFolder(2)), ctx(), { loops: DEFAULT_LOOPS_CFG })).toEqual({ fire: false, detail: "0 findings" });
});

test("D.2 observe lists the items without raising them", async () => {
  const folder = docsFolder(20);
  const ledger = openLedger(":memory:");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger, now: () => T0 });
  const r = await runGate(docsLoop(folder), ctx(true), { loops: DEFAULT_LOOPS_CFG });
  expect(r.fire).toBe(true);
  expect((r as { context: string }).context).toContain("docs_claude_md_long");
  expect((r as { context: string }).context).toContain("CLAUDE.md has 20 lines");
  expect(ledger.attentionRows(folder.split("/").pop()!, "docs")).toEqual([]);
});

test("D.2 an unreadable file books one docs_audit_unreadable event; no ledger is a gate error", async () => {
  const folder = docsFolder(2);
  mkdirSync(join(folder, ".claude/rules"), { recursive: true });
  writeFileSync(join(folder, ".claude/rules/big.md"), "x".repeat(200));
  const ledger = openLedger(":memory:");
  const cfg = { workers: {}, docsAudit: { ...DOCS_AUDIT_DEFAULTS, maxFileBytes: 100 } } as unknown as NeoConfig;
  configureLoopBuiltins({ cfg: () => cfg, ledger, now: () => T0 });
  await runGate(docsLoop(folder), ctx(), { loops: DEFAULT_LOOPS_CFG });
  expect(ledger.listEvents({ kind: "docs_audit_unreadable" }).length).toBe(1);

  configureLoopBuiltins(undefined);
  const r = await runGate(docsLoop(folder), ctx(), { loops: DEFAULT_LOOPS_CFG });
  expect(r).toMatchObject({ fire: false, error: true });
});

// ---------------------------------------------------------------------------------------------- D.3 docs-changed

function gitRepo(): string {
  const dir = tmp("docs-changed-");
  execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "pipe" });
  return dir;
}
function commit(dir: string, file: string, msg: string, date?: string): void {
  writeFileSync(join(dir, file), msg);
  const env = { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
  execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg], { env, stdio: "pipe" });
}
const changedLoop = (folder: string): LoopDef => ({ ...effectiveLoops().find((l) => l.name === "docs-sweep")!, folder });

test("the loop is script-only and off by default", () => {
  // ADR-0114 T12 (spec §9): the nightly golden replay. Built-in, script-only, observed when switched on, cron from replay.golden.cron.
  const def = effectiveLoops().find((l) => l.name === "golden-replay")!;
  expect(def).toBeDefined();
  expect(isScriptOnly(def)).toBe(true);
  expect(def.gate).toEqual({ kind: "builtin", name: "golden-replay" });
  expect(def.trigger).toEqual({ kind: "cron", expr: readReplayCfg(undefined).golden.cron });
  expect(def.enabledByDefault).toBe(false);
  expect(def.observe).toBe(true);
  expect(def.folder).toBe(effectiveLoops().find((l) => l.name === "docs-sweep")!.folder);
  expect([...BUILTIN_GATES]).toContain("golden-replay");
  expect(CUSTOM_BUILTIN_GATES as readonly string[]).not.toContain("golden-replay");
});

test("D.3 docs-sweep uses the docs-changed gate", () => {
  expect(effectiveLoops().find((l) => l.name === "docs-sweep")!.gate).toEqual({ kind: "builtin", name: "docs-changed" });
});

test("D.3 no commit in the lookback skips quietly", async () => {
  const dir = gitRepo();
  commit(dir, "a.md", "old work", "2020-01-01T00:00:00Z");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger: openLedger(":memory:"), now: () => Date.now() });
  const r = await runGate(changedLoop(dir), ctx(), { loops: DEFAULT_LOOPS_CFG });
  expect(r).toMatchObject({ fire: false });
  expect((r as { error?: true }).error).toBeUndefined();
});

test("D.3 commits fire, with the commits and the findings as context", async () => {
  const dir = gitRepo();
  commit(dir, "a.md", "feat: change the docs");
  writeFileSync(join(dir, "CLAUDE.md"), Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger: openLedger(":memory:"), now: () => Date.now() });
  const r = await runGate(changedLoop(dir), ctx(), { loops: DEFAULT_LOOPS_CFG });
  expect(r.fire).toBe(true);
  const c = (r as { context: string }).context;
  expect(c).toContain("feat: change the docs");
  expect(c).toContain("a.md");
  expect(c).toContain("CLAUDE.md has 20 lines");
});

test("D.3 the commit list is capped by the gate output limit", async () => {
  const dir = gitRepo();
  for (let i = 0; i < 5; i++) commit(dir, `f${i}.md`, `feat: commit number ${i} with a long subject`);
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger: openLedger(":memory:"), now: () => Date.now() });
  const r = await runGate(changedLoop(dir), ctx(), { loops: { ...DEFAULT_LOOPS_CFG, gateMaxOutputChars: 60 } });
  expect(r.fire).toBe(true);
  expect(Buffer.byteLength((r as { context: string }).context)).toBeLessThanOrEqual(60);
  expect((r as { context: string }).context).toContain("items omitted");
});

test("D.3 a folder that is not a git repository is a gate error", async () => {
  const dir = tmp("not-git-");
  configureLoopBuiltins({ cfg: () => cfgDocs, ledger: openLedger(":memory:"), now: () => Date.now() });
  expect(await runGate(changedLoop(dir), ctx(), { loops: DEFAULT_LOOPS_CFG })).toMatchObject({ fire: false, error: true });
});

// ---------------------------------------------------------------------------------------------- D.4 the example

test("D.4 docs/loops/docs-audit.example.json validates through tools/create-loop.ts", () => {
  const ledgerPath = join(tmp("docs-example-"), "ledger.db");
  const r = applyLoopFile({ file: join(import.meta.dir, "../docs/loops/docs-audit.example.json"), ledgerPath, update: false });
  expect(r).toMatchObject({ ok: true });
  if (!r.ok) return;
  expect(r.def.gate).toEqual({ kind: "builtin", name: "docs-audit" });
  expect(r.def.prompt).toBe("");
  expect(r.def.enabledByDefault).toBe(false);
  expect(r.def.observe).toBe(true);
});

test("an operator-started loop (/loop, the run button) is never held by the interactive reserve", () => {
  const spent = { shouldThrottleBackground: () => true };
  expect(operatorLoopShouldStop(spent)()).toBe(false);
});
