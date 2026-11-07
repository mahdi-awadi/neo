// The W4 end-to-end check (spec 2026-11-06-wcca-w4-efficiency.md, plan T26): runs the "efficiency" flow with the real
// engine modules on temp fixtures (a temp ledger, a temp git repo, a temp transcript) and a scripted SDK stream, and
// prints one PASS or FAIL line per check. A real query() is never run. Nothing here touches Neo's own ledger or any
// project folder; the temp folder is removed at the end. Exit code 0 only when every check passes.
//
//   bun tools/w4-check.ts
//
// Checks: spend (the runner books each result once through the real spend book), meter (the journal meter and the
// window figures read it), resume (a resumed session books only its change), brief (assembleBrief in both modes),
// archive (a PreCompact handler archives a transcript to .gz), docs-audit (the built-in raises, then resolves, an
// item), replay (a replay entry runs through dispatchToProject in a worktree that is gone afterwards).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createLedgerMeter } from "../src/engine/budget";
import { assembleBrief } from "../src/engine/brief-sections";
import { REPLAY_CHAT } from "../src/engine/chats";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { readTranscriptsCfg } from "../src/engine/efficiency-cfg";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { configureLoopBuiltins, runGate } from "../src/engine/loop-gate";
import type { LoopDef } from "../src/engine/loops";
import { createMeter } from "../src/engine/budget";
import { createRegistry } from "../src/engine/registry";
import { runOrder, type RunHandlers, type RunResult } from "../src/engine/session-runner";
import { createSpendBook, type SpendBook } from "../src/engine/spend-book";
import { standingRulesBlock } from "../src/engine/standing-rules";
import { archiveIdle, preCompact, resetArchiveState, type ArchiveDeps } from "../src/engine/transcript-archive";
import { openTrustStore } from "../src/engine/trust";
import { DOCS_AUDIT_DEFAULTS } from "../src/engine/efficiency-cfg";
import type { NeoConfig } from "../src/config";
import type { Order } from "../src/types";

export const W4_CHECKS = ["spend", "meter", "resume", "brief", "archive", "docs-audit", "replay"] as const;
export type CheckName = (typeof W4_CHECKS)[number];
export interface CheckLine { name: string; ok: boolean; detail: string }

/** Test seams: break one fixture, or make one check throw. */
export interface W4Options { breakArchive?: boolean; throwIn?: CheckName }

const NOW = Date.parse("2026-11-07T10:00:00Z");

interface Fx {
  root: string;
  ledger: Ledger;
  book: SpendBook;
  opts: W4Options;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=Check", "-c", "user.email=check@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

const pass = (name: string, detail: string): CheckLine => ({ name, ok: true, detail });
const fail = (name: string, detail: string): CheckLine => ({ name, ok: false, detail });
function need(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the scripted SDK stream ----------------------------------------------------------------------------------
const mu = (input: number, output: number, costUSD: number) => ({
  "claude-x": { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD },
});
const assistant = (id: string, input: number, output: number) => ({
  type: "assistant", parent_tool_use_id: null,
  message: { id, model: "claude-x", content: [{ type: "text", text: "hi" }], usage: { input_tokens: input, output_tokens: output } },
});
const result = (input: number, output: number, cost: number, session: string) => ({
  type: "result", subtype: "success", result: "done", total_cost_usd: cost, modelUsage: mu(input, output, cost), session_id: session,
});
const fakeQuery = (...msgs: unknown[]) => (() => (async function* () { for (const m of msgs) yield m; })()) as never;
const order = (id: string): Order => ({ id, source: "neo", folder: "/tmp", task: "do it", chatId: 1, createdAt: 1 });
const handlers = (): RunHandlers => ({ onMessage() {}, onEscalation: async () => "deny", onEvent() {} });
const tokensOf = (t?: { input: number; output: number; cacheRead: number; cacheCreation: number }): number => (t ? t.input + t.output + t.cacheRead + t.cacheCreation : 0);

async function spend(f: Fx): Promise<string> {
  const q = fakeQuery(assistant("m1", 100, 10), result(100, 10, 0.5, "s1"), assistant("m2", 30, 5), result(130, 15, 0.8, "s1"));
  const r = await runOrder(order("o1"), handlers(), {
    query: q, spend: { labels: { source: "dispatch", workClass: "interactive", orderId: "o1", project: "p" }, sink: f.book },
  });
  need(r.ok, "the scripted run failed");
  const rows = f.ledger.spendIn({ since: 0, until: NOW * 2 });
  need(rows.length === 2, `expected 2 journal rows, got ${rows.length}`);
  const sum = rows.reduce((n, x) => n + x.total, 0);
  need(sum === 145, `rows sum to ${sum}, the last reading is 145`);
  need(tokensOf(f.book.orderTokens("o1")) === 145, "the order's tokens are not the sum");
  return "2 results booked once; the rows sum to the last reading (145)";
}

async function meter(f: Fx): Promise<string> {
  const m = createLedgerMeter({
    costUsdIn: (a, b) => f.book.costUsdIn(a, b), windowBudgetUsd: 100, reservePct: 0.2, windowMs: 5 * 3_600_000,
    guard: () => "off", limits: () => [], now: () => Date.now(),
  });
  const usd = m.spent();
  need(Math.abs(usd - 0.8) < 1e-9, `the meter reads ${usd} USD, expected 0.8`);
  const w = f.book.window({ since: 0, until: Date.now() + 60_000 });
  need(w.total === 145 && w.byClass.interactive === 145 && w.byClass.background === 0, `window share of tokens is off: ${JSON.stringify(w.byClass)}`);
  need(w.bySource.dispatch === 145, "the dispatch source does not hold the tokens");
  return "the journal meter reads 0.8 USD and the window shows 145 interactive tokens";
}

async function resume(f: Fx): Promise<string> {
  const q = fakeQuery(assistant("m3", 20, 2), result(150, 17, 0.9, "s1"));
  const r = await runOrder(order("o2"), handlers(), {
    query: q, resume: "s1", spend: { labels: { source: "dispatch", workClass: "interactive", orderId: "o2" }, sink: f.book },
  });
  need(r.ok, "the resumed run failed");
  const booked = tokensOf(f.book.orderTokens("o2"));
  need(booked === 22, `the resumed run booked ${booked}, expected only its change (22)`);
  const all = f.ledger.spendIn({ since: 0, until: NOW * 2 }).reduce((n, x) => n + x.total, 0);
  need(all === 167, `the journal holds ${all}, expected 167 (the last total)`);
  return "a resumed session booked 22 tokens, not its whole history; the journal total is 167";
}

async function brief(_f: Fx): Promise<string> {
  const parts = { size: "standard" as const, task: "fix the bug", codebaseLine: "CB-LINE", verbatim: "VERBATIM-TEXT" };
  const block = standingRulesBlock();
  const inBrief = assembleBrief(parts, "brief", "claude");
  need(inBrief.systemAppend === undefined && inBrief.prompt.includes(block) && inBrief.prompt.includes("fix the bug"), "brief mode does not carry the rules in the prompt");
  const inSystem = assembleBrief(parts, "system", "claude");
  need(inSystem.systemAppend === block, "system mode does not put the rules block in the system prompt");
  need(!inSystem.prompt.includes(block) && inSystem.prompt.includes("fix the bug") && inSystem.prompt.includes("VERBATIM-TEXT"), "system mode prompt must hold the order and not the rules");
  need(inSystem.prompt.length < inBrief.prompt.length, "system mode is not shorter");
  const codex = assembleBrief(parts, "system", "codex");
  need(codex.systemAppend === undefined && codex.prompt.startsWith(block), "the Codex rules block is not first in the input");
  return `brief mode ${inBrief.prompt.length} chars with the rules; system mode ${inSystem.prompt.length} chars plus the cached block`;
}

async function archive(f: Fx): Promise<string> {
  resetArchiveState();
  const dir = join(f.root, "arch");
  const src = join(f.root, "transcript.jsonl");
  const body = '{"a":1}\n'.repeat(200);
  writeFileSync(src, body);
  const cfg = readTranscriptsCfg({ archive: { enabled: !f.opts.breakArchive, dir, keepDays: 30 } }, f.root).cfg;
  const alerts: string[] = [];
  const d: ArchiveDeps = {
    ledger: f.ledger, cfg: () => cfg, now: () => NOW, facts: () => ({ branch: "dev", head: "abc1234", dirty: 0, dirtySample: [], openDecisions: 0 }),
    alert: (l) => void alerts.push(l),
  };
  await preCompact(d, { sessionId: "sess-a", folder: f.root, project: "proj", source: "dispatch" })({ transcriptPath: src, trigger: "auto" });
  await archiveIdle();
  const row = f.ledger.archivesBefore(Number.MAX_SAFE_INTEGER).find((r) => r.sdkSessionId === "sess-a");
  need(row, "no archive row was recorded");
  need(row.state === "compressed", `the archive is ${row.state}`);
  const gz = `${row.path}.gz`;
  need(existsSync(gz), "the .gz file is missing");
  need(gunzipSync(readFileSync(gz)).toString() === body, "the .gz does not hold the transcript");
  need(alerts.length === 0, "the archive raised an alert");
  return "the transcript was copied, compressed to .gz and recorded";
}

async function docsAudit(f: Fx): Promise<string> {
  const folder = join(f.root, "docsproj");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "CLAUDE.md"), Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n");
  const cfg = { workers: {}, docsAudit: { ...DOCS_AUDIT_DEFAULTS, claudeMdMaxLines: 5 } } as unknown as NeoConfig;
  let clock = NOW;
  configureLoopBuiltins({ cfg: () => cfg, ledger: f.ledger, now: () => clock });
  const loop = { name: "docs-audit", folder, gate: { kind: "builtin", name: "docs-audit" } } as unknown as LoopDef;
  const ctx = { observe: false, how: "scheduled" as const };
  try {
    const first = await runGate(loop, ctx, { loops: DEFAULT_LOOPS_CFG, cfg, ledger: f.ledger });
    need(first.fire === false && !("error" in first && first.error), `the gate answered ${JSON.stringify(first)}`);
    const project = "docsproj";
    const open = f.ledger.attentionRows(project, "docs").filter((r) => r.resolvedAt === undefined);
    need(open.length === 1 && open[0]!.kind === "docs_claude_md_long", `expected one open docs_claude_md_long item, got ${open.map((r) => r.kind).join(",") || "none"}`);
    clock = NOW + 1000;
    writeFileSync(join(folder, "CLAUDE.md"), "short\n");
    await runGate(loop, ctx, { loops: DEFAULT_LOOPS_CFG, cfg, ledger: f.ledger });
    const left = f.ledger.attentionRows(project, "docs").filter((r) => r.resolvedAt === undefined);
    need(left.length === 0, "the item did not resolve after the fix");
    return "a long CLAUDE.md raised one housekeeping item; the fix resolved it; no worker ran";
  } finally {
    configureLoopBuiltins(undefined);
  }
}

async function replay(f: Fx): Promise<string> {
  const repoRoot = join(f.root, "repos");
  const dir = join(repoRoot, "proj");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.ts"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "later.ts"), "later\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "later");
  const head = git(dir, "rev-parse", "HEAD");
  const wtRoot = join(f.root, "replays");

  const seen: { head?: string; branch?: string; folder?: string } = {};
  let finish: ((r: RunResult) => void) | undefined;
  const start = (o: Order) => {
    seen.folder = o.folder;
    seen.head = git(o.folder, "rev-parse", "HEAD");
    seen.branch = git(o.folder, "rev-parse", "--abbrev-ref", "HEAD");
    return {
      followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (finish = res)),
    };
  };
  const deps: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny",
  };
  await dispatchToProject("proj", "fix the bug", deps, REPLAY_CHAT, {
    start: start as never, root: repoRoot,
    replay: { batch: "b1", todoId: 7, baseSha: base, policyHash: "pol1", verifyMode: "off", worktreeRoot: wtRoot, runId: 3 },
  });
  for (let i = 0; i < 100 && !seen.folder; i++) await wait(20);
  need(seen.folder, "the replay run never started");
  need(seen.head === base && seen.branch === "replay/b1-7", `the replay ran at ${seen.head?.slice(0, 7)} on ${seen.branch}`);
  need(git(dir, "rev-parse", "HEAD") === head, "the operator's folder moved");
  finish?.({ ok: true, sessionId: "s9", summary: "done", costUsd: 0 });
  for (let i = 0; i < 150 && existsSync(seen.folder); i++) await wait(20);
  need(!existsSync(seen.folder), "the replay worktree is still there");
  need(git(dir, "branch", "--list", "replay/*") === "", "the replay branch is still there");
  need(!git(dir, "worktree", "list", "--porcelain").includes("replay"), "git still lists the replay worktree");
  return "ran at the recorded base on replay/b1-7; the worktree and branch are gone";
}

const RUN: Record<CheckName, (f: Fx) => Promise<string>> = {
  spend, meter, resume, brief, archive, "docs-audit": docsAudit, replay,
};

/** Run every check on fresh fixtures. Never throws: a failing or throwing check is one failed line. */
export async function runW4Check(opts: W4Options = {}): Promise<CheckLine[]> {
  const root = mkdtempSync(join(tmpdir(), "w4-check-"));
  const lines: CheckLine[] = [];
  try {
    const ledger = openLedger(":memory:");
    const book = createSpendBook({ ledger, limits: () => [], now: () => Date.now() });
    const fx: Fx = { root, ledger, book, opts };
    for (const name of W4_CHECKS) {
      try {
        if (opts.throwIn === name) throw new Error("forced failure");
        lines.push(pass(name, await RUN[name](fx)));
      } catch (e) {
        lines.push(fail(name, (e as Error).message));
      }
    }
  } catch (e) {
    const done = new Set(lines.map((l) => l.name));
    for (const name of W4_CHECKS) if (!done.has(name)) lines.push(fail(name, `setup failed: ${(e as Error).message}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return lines;
}

export const formatLines = (lines: CheckLine[]): string[] => lines.map((l) => `${l.ok ? "PASS" : "FAIL"} ${l.name}: ${l.detail}`);

if (import.meta.main) {
  const lines = await runW4Check();
  for (const l of formatLines(lines)) console.log(l);
  process.exit(lines.every((l) => l.ok) ? 0 : 1);
}
