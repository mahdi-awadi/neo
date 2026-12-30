// WCCA W7 T27 (ADR-0100, spec §9.7, M.10 M.11 M.12): the `memory-tidy` loop. Its gate picks the project; the
// loop-only `propose_memory_edit` tool checks the proposal in code (checkTidy) and writes the proposal folder and ONE
// `memory_tidy` attention item; Apply re-checks the snapshot hashes against the folder (fail closed on drift),
// backs up, writes atomically, trashes removed notes and resolves; Reject resolves and keeps the files.
import { test, expect, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { configureLoopBuiltins, memoryTidyBusy, runGate } from "../src/engine/loop-gate";
import { BUILTIN_GATES, CUSTOM_BUILTIN_GATES } from "../src/engine/loop-types";
import { tickScheduler } from "../src/engine/scheduler";
import { singleFlight } from "../src/engine/single-flight";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { effectiveLoops, memoryTidySchedule, memoryTidyTap, resolveProposerLoop, startScheduledLoop, type LoopDef } from "../src/engine/loops";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import { MEMORY_TIDY_REQUEST_KEY, requestMemoryTidy } from "../src/engine/producers/engine";
import { listOpen } from "../src/engine/attention";
import { applyAttentionAction, attentionActions, attentionLabel } from "../src/engine/attention-actions";
import { MEMORY_TIDY_RUN_KEY, applyProposal, isProposalKind, readSnapshot, rejectProposal, type ProposalDeps } from "../src/engine/proposals";
import { decide } from "../src/engine/governor";
import { governorCtxFor } from "../src/engine/session-runner";
import { neoMcpServers } from "../src/engine/dispatch";
import { registeredCodexMcpTools } from "../src/engine/codex-mcp-bridge";
import { proposeMemoryEditTool } from "../src/engine/proposal-tools";
import { attentionClass } from "../src/engine/needs-you";
import { nodeNoteFs } from "../src/engine/memory-dir";
import type { NeoConfig } from "../src/config";
import type { RunResult } from "../src/engine/session-runner";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const T0 = 1_800_000_000_000;
const H = 3_600_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const roots: string[] = [];
afterEach(() => {
  configureLoopBuiltins(undefined);
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const note = (name: string, type: string, body = "body text", nested = false) =>
  nested
    ? `---\nname: ${name}\ndescription: "${name} desc"\nmetadata:\n  node_type: memory\n  type: ${type}\n---\n${body}\n`
    : `---\nname: ${name}\ndescription: ${name} desc\ntype: ${type}\n---\n${body}\n`;

interface Rig {
  ledger: Ledger; root: string; dir: string; deps: ProposalDeps;
  files: Record<string, string>;
  write(file: string, text: string): void;
  cfg: NeoConfig;
}

/** A project "gold" with an auto-memory folder: three project notes (a, b, c), one feedback note (f). */
function rig(over: { maxLines?: number; notes?: Record<string, string>; index?: string } = {}): Rig {
  const root = mkdtempSync(join(tmpdir(), "mem-tidy-loop-"));
  roots.push(root);
  const dir = join(root, "memory");
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = over.notes ?? {
    "a.md": note("a", "project", "alpha ".repeat(40)),
    "b.md": note("b", "project", "beta ".repeat(40)),
    "c.md": note("c", "project", "gamma ".repeat(40)),
    "f.md": note("f", "feedback", "never do x", true),
  };
  files["MEMORY.md"] = over.index ?? Object.keys(files).filter((f) => f !== "MEMORY.md").map((f) => `- [${f}](${f}) - ${f} entry`).join("\n") + "\n";
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  const ledger = openLedger(":memory:");
  const autoMemory = { ...AUTO_MEMORY_DEFAULTS, ...(over.maxLines ? { indexMaxLines: over.maxLines } : {}), trashDir: join(root, "trash"), tidy: { ...AUTO_MEMORY_DEFAULTS.tidy, proposalDir: join(root, "proposals") } };
  const deps: ProposalDeps = { ledger, cfg: autoMemory, root, now: () => T0, targets: () => [{ project: "gold", folder: "/home/gold", memoryDir: dir }, { project: "nomem", folder: "/home/nomem" }] };
  const cfg = { autoMemory, companyFolder: join(root, "company"), workers: {} } as unknown as NeoConfig;
  return { ledger, root, dir, deps, files, write: (f, t) => writeFileSync(join(dir, f), t), cfg };
}

const GOOD = {
  project: "gold",
  index: "- [a.md](a.md) - a entry\n- [c.md](c.md) - c entry\n- [f.md](f.md) - f entry\n",
  remove: ["b.md"],
  rewrite: [{ file: "c.md", text: note("c", "project", "gamma short") }],
  why: "b.md is a duplicate of a.md; c.md is trimmed",
};
const callTool = async (r: Rig, args: Record<string, unknown>, project = "gold") => {
  const t = proposeMemoryEditTool(r.deps, () => project);
  const res = await t.handler(args as never, {} as never);
  return (res.content[0] as { text: string }).text;
};
const tidyItems = (l: Ledger) => listOpen(l, { now: T0 }).filter((x) => x.kind === "memory_tidy");

// ----------------------------------------------------------------------------------------------- the loop def

test("the memory-tidy built-in: company folder, gate, proposer, observe and off by default, not a custom gate", () => {
  expect([...BUILTIN_GATES]).toContain("memory-tidy");
  expect(CUSTOM_BUILTIN_GATES as readonly string[]).not.toContain("memory-tidy");
  const def = effectiveLoops().find((l) => l.name === "memory-tidy")!;
  expect(def).toBeDefined();
  expect(def.gate).toEqual({ kind: "builtin", name: "memory-tidy" });
  expect(def.proposer).toBe("memory-tidy");
  expect(def.observe).toBe(true);
  expect(def.enabledByDefault).toBe(false);
  expect(def.freshSession).toBe(true);
  expect(def.bounds.maxIterations).toBe(1);
  expect(effectiveLoops().some((l) => l.name === "memory-dream")).toBe(false);
});

test("resolveProposerLoop: the company folder, the cron from config (none -> manual), the token guard; other loops untouched", () => {
  const def = effectiveLoops().find((l) => l.name === "memory-tidy")!;
  const r = rig();
  const manual = resolveProposerLoop(def, r.cfg);
  expect(manual.folder).toBe(r.cfg.companyFolder);
  expect(manual.trigger).toEqual({ kind: "manual" });
  expect(manual.bounds.maxTokens).toBe(AUTO_MEMORY_DEFAULTS.tidy.maxTokens);
  const cron = resolveProposerLoop(def, { ...r.cfg, autoMemory: { ...r.cfg.autoMemory!, tidy: { ...r.cfg.autoMemory!.tidy, cron: "0 5 * * 0" } } } as NeoConfig);
  expect(cron.trigger).toEqual({ kind: "cron", expr: "0 5 * * 0" });
  const green = effectiveLoops().find((l) => l.name === "green")!;
  expect(resolveProposerLoop(green, r.cfg)).toBe(green);
});

// ------------------------------------------------------------------------------------------------- M.10 the gate

const CTX = { observe: false, how: "scheduled" as const };
const gateLoop = effectiveLoops().find((l) => l.name === "memory-tidy")! as LoopDef;
const configure = (r: Rig) => configureLoopBuiltins({ cfg: () => r.cfg, ledger: r.ledger, now: () => T0, memory: { targets: r.deps.targets } });

test("M.10 a request wins even when the index is small; the gate output names the project, folder, state and notes", async () => {
  const r = rig();
  configure(r);
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  const g = await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG });
  expect(g.fire).toBe(true);
  const ctx = (g as { context: string }).context;
  expect(ctx).toContain("gold");
  expect(ctx).toContain(r.dir);
  expect(ctx).toContain("a.md · project");
  expect(ctx).toContain("f.md · feedback");
  expect(ctx).toContain("propose_memory_edit");
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)?.value).toMatchObject({ project: "gold" });
});

test("M.10 scheduled with no request picks the worst project at or over nearRatio", async () => {
  const r = rig({ maxLines: 5 }); // 4 index lines of 5 = 0.8 < 0.9 -> not near
  configure(r);
  expect(await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG })).toMatchObject({ fire: false });
  r.write("MEMORY.md", Object.keys(r.files).filter((f) => f !== "MEMORY.md").map((f) => `- [${f}](${f}) - e`).join("\n") + "\n- [x](a.md) - extra\n"); // 5 of 5
  const g = await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG });
  expect(g.fire).toBe(true);
  expect((g as { context: string }).context).toContain("project: gold");
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)?.value).toMatchObject({ project: "gold" });
});

test("M.10 nothing near the limit and no request -> a quiet skip, not an error", async () => {
  const r = rig();
  configure(r);
  const g = await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG });
  expect(g).toMatchObject({ fire: false });
  expect((g as { error?: true }).error).toBeUndefined();
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)).toBeUndefined();
});

test("M.10 a request for a project with no auto-memory folder is cleared and skipped quietly", async () => {
  const r = rig();
  configure(r);
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "nomem", at: T0 }, T0);
  const g = await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG });
  expect(g).toMatchObject({ fire: false });
  expect((g as { error?: true }).error).toBeUndefined();
  expect((g as { detail: string }).detail).toContain("nomem");
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
});

test("M.10 without the memory seam or the config the gate is an error, never a fire", async () => {
  const r = rig();
  configureLoopBuiltins({ cfg: () => r.cfg, ledger: r.ledger, now: () => T0 });
  expect(await runGate(gateLoop, CTX, { loops: DEFAULT_LOOPS_CFG })).toMatchObject({ fire: false, error: true });
});

test("M.10 the request is cleared after the fire (a worker fire), and a failed fire clears it too", async () => {
  const r = rig();
  configure(r);
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  const loop = resolveProposerLoop(gateLoop, r.cfg);
  const seen: Array<Record<string, unknown>> = [];
  const run = async (_o: unknown, _h: unknown, deps?: { mcpServers?: Record<string, unknown>; disallowedTools?: string[] }): Promise<RunResult> => {
    seen.push({ servers: Object.keys(deps?.mcpServers ?? {}), deny: deps?.disallowedTools ?? [], request: r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY) !== undefined });
    return { ok: true, sessionId: "s", summary: "", costUsd: 0 };
  };
  await startScheduledLoop({ ...loop, observe: false }, {
    chatId: 1, reply: () => {}, run: run as never, check: async () => ({ met: false, detail: "" }), cfg: r.cfg, store: r.ledger,
    proposer: { proposals: r.deps },
  });
  expect(seen.length).toBe(1);
  expect(seen[0]!.request).toBe(true); // still there while the worker runs
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)).toBeUndefined();

  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  const boom = async (): Promise<RunResult> => { throw new Error("worker crashed"); };
  await expect(startScheduledLoop({ ...loop, observe: false }, { chatId: 1, reply: () => {}, run: boom as never, check: async () => ({ met: false, detail: "" }), cfg: r.cfg, store: r.ledger, proposer: { proposals: r.deps } })).rejects.toThrow("worker crashed");
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
  expect(memoryTidyBusy(r.ledger)).toBe(false);
});

test("a tidy request survives a reserve hold between the gate and the worker", async () => {
  const r = rig();
  configure(r);
  const request = { project: "gold", at: T0 };
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, request, T0);
  let held = false;
  let starts = 0;
  const out = await startScheduledLoop(resolveProposerLoop(gateLoop, r.cfg), {
    chatId: 1, reply: () => {}, cfg: r.cfg, store: r.ledger, now: () => T0,
    proposer: { proposals: r.deps },
    shouldStop: () => held,
    check: async () => { held = true; return { met: false, detail: "still needed" }; },
    run: async () => {
      starts++;
      return { ok: true, sessionId: "unused", summary: "", costUsd: 0 };
    },
  });
  expect(out.reason).toBe("stopped");
  expect(starts).toBe(0);
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toEqual(request);
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)).toBeUndefined();
});

test("finishing a tidy leaves a replacement request even if its clock is earlier", async () => {
  const r = rig();
  configure(r);
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  const replacement = { project: "nomem", at: T0 - 1 };
  await startScheduledLoop(resolveProposerLoop(gateLoop, r.cfg), {
    chatId: 1, reply: () => {}, cfg: r.cfg, store: r.ledger, now: () => T0,
    proposer: { proposals: r.deps },
    check: async () => ({ met: false, detail: "" }),
    run: async () => {
      r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, replacement, replacement.at);
      return { ok: true, sessionId: "tidy", summary: "", costUsd: 0 };
    },
  });
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toEqual(replacement);
  expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)).toBeUndefined();
});

test("a due tidy tick cannot replace the run marker of an operator-started worker", async () => {
  const r = rig();
  configure(r);
  const loop: LoopDef = { ...resolveProposerLoop(gateLoop, r.cfg), trigger: { kind: "cron", expr: "* * * * *" } };
  r.ledger.setEnabled(loop.name, true);
  let starts = 0;
  let entered!: () => void;
  let release!: () => void;
  const inWorker = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const deps = {
    chatId: 1, reply: () => {}, cfg: r.cfg, store: r.ledger, now: () => T0,
    proposer: { proposals: r.deps }, check: async () => ({ met: false, detail: "" }),
    run: async (): Promise<RunResult> => {
      starts++;
      if (starts === 1) { entered(); await held; }
      return { ok: true, sessionId: String(starts), summary: "", costUsd: 0 };
    },
  };
  let active: ReturnType<typeof startScheduledLoop> | undefined;
  let scheduled: ReturnType<typeof startScheduledLoop> | undefined;
  const tap = singleFlight(() => { active = startScheduledLoop(loop, deps); return active; });
  try {
    expect(await requestMemoryTidy(r.ledger, "gold", T0, tap)).toBe("started");
    await inWorker;
    const marker = r.ledger.getMeta(MEMORY_TIDY_RUN_KEY);
    tickScheduler({
      loops: [loop], store: r.ledger, isFolderBusy: () => false, throttled: () => false, now: T0,
      start: (def) => { scheduled = startScheduledLoop(def, deps); return scheduled; },
    });
    await scheduled;
    expect(starts).toBe(1);
    expect(r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)).toEqual(marker);
  } finally { release(); await Promise.all([active, scheduled]); }
});

test("a tap during a cron tidy queues exactly one worker on the next due tick", async () => {
  const r = rig({ maxLines: 4 });
  r.deps.targets = () => [
    { project: "gold", folder: "/fixture/gold", memoryDir: r.dir },
    { project: "silver", folder: "/fixture/silver", memoryDir: r.dir },
  ];
  configure(r);
  const loop: LoopDef = { ...resolveProposerLoop(gateLoop, r.cfg), trigger: { kind: "cron", expr: "* * * * *" } };
  r.ledger.setEnabled(loop.name, true);
  let entered!: () => void;
  let release!: () => void;
  const running = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const seen: Array<{ project: string; tools: string[] }> = [];
  const deps = {
    chatId: 1, reply: () => {}, cfg: r.cfg, store: r.ledger, now: () => T0,
    proposer: { proposals: r.deps }, check: async () => ({ met: false, detail: "" }),
    run: async (_order: unknown, _handlers: unknown, d?: { mcpServers?: Record<string, unknown> }): Promise<RunResult> => {
      const marker = r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)?.value as { project: string };
      const tools = Object.values(d?.mcpServers ?? {}).flatMap((server) => [...(registeredCodexMcpTools(server as never) ?? [])]);
      seen.push({ project: marker.project, tools });
      if (seen.length === 1) { entered(); await held; }
      return { ok: true, sessionId: String(seen.length), summary: "", costUsd: 0 };
    },
  };
  const scheduled: Array<ReturnType<typeof startScheduledLoop>> = [];
  let tapStarts = 0;
  const tap = memoryTidyTap(r.ledger, () => { tapStarts++; return startScheduledLoop(loop, deps); });
  const dueOverride = memoryTidySchedule(r.ledger);
  const tick = (now: number) => tickScheduler({
    loops: [loop], store: r.ledger, isFolderBusy: () => false, throttled: () => false, now, dueOverride,
    start: (def) => { const fire = startScheduledLoop(def, deps); scheduled.push(fire); return fire; },
  });
  try {
    tick(T0);
    await running;
    expect(tap.busy?.()).toBe(true);
    expect(await requestMemoryTidy(r.ledger, "silver", T0 + 1, tap)).toBe("running");
    expect(tapStarts).toBe(0);
    expect(seen).toEqual([{ project: "gold", tools: [] }]);
    expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toMatchObject({ project: "silver" });
    release();
    await scheduled[0];
    expect(tap.busy?.()).toBe(false);
    expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toMatchObject({ project: "silver" });
    tick(T0 + 60_000);
    tick(T0 + 60_000);
    await scheduled[1];
    expect(scheduled).toHaveLength(2);
    expect(seen).toEqual([{ project: "gold", tools: [] }, { project: "silver", tools: ["propose_memory_edit"] }]);
    expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
  } finally { release(); await Promise.all(scheduled); }
});

test.each(["unchanged", "replacement", "disabled", "rescheduled"] as const)(
  "a deferred tidy slot respects its pending request and schedule (%s)", async (variant) => {
    const r = rig();
    r.deps.targets = () => [
      { project: "gold", folder: "/fixture/gold", memoryDir: r.dir },
      { project: "silver", folder: "/fixture/silver", memoryDir: r.dir },
    ];
    configure(r);
    const minute = new Date(T0).getMinutes();
    const loop: LoopDef = { ...resolveProposerLoop(gateLoop, r.cfg), trigger: { kind: "cron", expr: `${minute} * * * *` } };
    r.ledger.setEnabled(loop.name, true);
    const seen: string[] = [];
    let started!: () => void;
    let release!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const pause = new Promise<void>((resolve) => { release = resolve; });
    const deps = {
      chatId: 1, reply: () => {}, cfg: r.cfg, store: r.ledger, now: () => T0,
      proposer: { proposals: r.deps }, check: async () => ({ met: false, detail: "" }),
      run: async (): Promise<RunResult> => {
        const marker = r.ledger.getMeta(MEMORY_TIDY_RUN_KEY)?.value as { project: string };
        seen.push(marker.project);
        if (seen.length === 1) { started(); await pause; }
        return { ok: true, sessionId: String(seen.length), summary: "", costUsd: 0 };
      },
    };
    let requested: ReturnType<typeof startScheduledLoop> | undefined;
    let scheduled: ReturnType<typeof startScheduledLoop> | undefined;
    const tap = singleFlight(() => { requested = startScheduledLoop(loop, deps); return requested; });
    const dueOverride = memoryTidySchedule(r.ledger);
    const tick = (now: number, throttled = false) => tickScheduler({
      loops: [loop], store: r.ledger, isFolderBusy: () => false, throttled: () => throttled, now, dueOverride,
      start: (def) => { scheduled = startScheduledLoop(def, deps); return scheduled; },
    });
    try {
      expect(await requestMemoryTidy(r.ledger, "gold", T0, tap)).toBe("started");
      await running;
      tick(T0);
      expect(r.ledger.getLastRun(loop.name)).toBeUndefined();
      expect(scheduled).toBeUndefined();
      if (variant !== "unchanged") {
        expect(await requestMemoryTidy(r.ledger, "silver", T0 + 1, tap)).toBe("running");
      }
      release();
      await requested;
      if (variant === "disabled") r.ledger.setEnabled(loop.name, false);
      if (variant === "rescheduled") loop.trigger = { kind: "cron", expr: `${(minute + 10) % 60} * * * *` };
      tick(T0 + 60_000, true);
      expect(scheduled).toBeUndefined();
      if (variant === "disabled") r.ledger.setEnabled(loop.name, true);
      tick(T0 + 120_000);
      await scheduled;
      expect(seen).toEqual(variant === "replacement" ? ["gold", "silver"] : ["gold"]);
      if (variant === "disabled" || variant === "rescheduled") {
        expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toMatchObject({ project: "silver" });
      } else {
        expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
      }
    } finally { release(); await Promise.all([requested, scheduled]); }
  },
);

test("the tidy worker is read-only and its only MCP tool is the proposal tool; observe withholds even that", async () => {
  const r = rig({ maxLines: 4 }); // 4 index lines of 4: near the limit, so a scheduled fire with no request picks gold
  configure(r);
  const loop = resolveProposerLoop(gateLoop, r.cfg);
  const seen: Array<{ servers: string[]; deny: string[] }> = [];
  const run = async (_o: unknown, _h: unknown, deps?: { mcpServers?: Record<string, unknown>; disallowedTools?: string[] }): Promise<RunResult> => {
    seen.push({ servers: Object.values(deps?.mcpServers ?? {}).flatMap((s) => [...(registeredCodexMcpTools(s as never) ?? [])]), deny: deps?.disallowedTools ?? [] });
    return { ok: true, sessionId: "s", summary: "", costUsd: 0 };
  };
  const base = { chatId: 1, reply: () => {}, run: run as never, check: async () => ({ met: false, detail: "" }), cfg: r.cfg, store: r.ledger, proposer: { proposals: r.deps } };
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  await startScheduledLoop({ ...loop, observe: false }, base);
  await startScheduledLoop({ ...loop, observe: true }, base); // scheduled, no request: stays observe
  expect(seen[0]!.servers).toEqual(["propose_memory_edit"]);
  expect(seen[0]!.deny).toContain("Edit");
  expect(seen[0]!.deny).toContain("Bash");
  expect(seen[1]!.servers).not.toContain("propose_memory_edit");
  expect(seen[1]!.deny).toContain("Write");
});

// ------------------------------------------------------------------------------------- M.11 the proposal tool

test("the governor allows each propose tool served by a proposer loop fire (sdk source), and no other run has them", async () => {
  const r = rig({ maxLines: 4 });
  configure(r);
  const loop = resolveProposerLoop(gateLoop, r.cfg);
  const names: string[] = [];
  const run = async (_o: unknown, _h: unknown, deps?: { mcpServers?: Record<string, unknown> }): Promise<RunResult> => {
    for (const [server, s] of Object.entries(deps?.mcpServers ?? {})) for (const t of registeredCodexMcpTools(s as never) ?? []) names.push(`mcp__${server}__${t}`);
    return { ok: true, sessionId: "s", summary: "", costUsd: 0 };
  };
  await startScheduledLoop({ ...loop, observe: false }, { chatId: 1, reply: () => {}, run: run as never, check: async () => ({ met: false, detail: "" }), cfg: r.cfg, store: r.ledger, proposer: { proposals: r.deps } });
  expect(names).toEqual(["mcp__neo__propose_memory_edit"]);
  const ctx = governorCtxFor({ folder: "/home/neo", outOfFolderWrites: "ask", mcpSource: "sdk" });
  for (const n of [...names, "mcp__neo__propose_rule"]) expect(decide(n, {}, ctx)).toEqual({ allow: true });
  // a foreign server named like the old one is still escalated
  expect("escalate" in decide("mcp__proposals__propose_rule", {}, ctx)).toBe(true);
  // every other run (the operator tool set, a consult run, a customer run) is built without them
  const deps = { tools: undefined, companyFolder: r.root } as never;
  expect(registeredCodexMcpTools((neoMcpServers(deps, -1, { profile: "consult", dispatch: false, folder: r.root }).neo) as never) ?? []).toEqual([]);
  const customer = neoMcpServers(deps, -3, { dispatch: false, folder: r.root, extraTools: [proposeMemoryEditTool(r.deps, () => "gold")] });
  expect(registeredCodexMcpTools(customer.neo as never) ?? []).not.toContain("propose_memory_edit");
});

test("an operator-requested tidy fire runs live even while the loop is in observe; a scheduled one keeps observe", async () => {
  const r = rig({ maxLines: 4 });
  configure(r);
  const loop = resolveProposerLoop(gateLoop, r.cfg);
  const seen: Array<{ tools: string[]; deny: string[] }> = [];
  const run = async (_o: unknown, _h: unknown, deps?: { mcpServers?: Record<string, unknown>; disallowedTools?: string[] }): Promise<RunResult> => {
    seen.push({ tools: Object.values(deps?.mcpServers ?? {}).flatMap((s) => [...(registeredCodexMcpTools(s as never) ?? [])]), deny: deps?.disallowedTools ?? [] });
    return { ok: true, sessionId: "s", summary: "", costUsd: 0 };
  };
  const base = { chatId: 1, reply: () => {}, run: run as never, check: async () => ({ met: false, detail: "" }), cfg: r.cfg, store: r.ledger, proposer: { proposals: r.deps } };
  r.ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project: "gold", at: T0 }, T0);
  await startScheduledLoop({ ...loop, observe: true }, base);
  expect(seen[0]!.tools).toEqual(["propose_memory_edit"]);
  expect(seen[0]!.deny).toContain("Write"); // still no edits: the worker only proposes
  await startScheduledLoop({ ...loop, observe: true }, base);
  expect(seen[1]!.tools).toEqual([]);
});

test("M.11 refusals are the tool's answer with the reason, and raise nothing", async () => {
  const r = rig();
  r.ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: "gold", at: T0 }, T0);
  const t1 = await callTool(r, { ...GOOD, project: "other" });
  expect(t1).toContain("Refused");
  expect(t1).toContain("not");
  const t2 = await callTool(r, { ...GOOD, remove: ["f.md"], rewrite: [] , index: "- [a.md](a.md) - a\n- [b.md](b.md) - b\n- [c.md](c.md) - c\n" });
  expect(t2).toContain("Refused");
  expect(t2).toContain("feedback"); // keepTypes: found through the nested front matter real notes use
  const t3 = await callTool(r, { ...GOOD, rewrite: [{ file: "c.md", text: note("c", "project", "gamma ".repeat(400)) }] });
  expect(t3).toContain("Refused");
  expect(t3).toContain("grow");
  const t4 = await callTool(r, { ...GOOD, why: "" });
  expect(t4).toContain("Refused");
  expect(tidyItems(r.ledger)).toEqual([]);
  expect(existsSync(join(r.root, "proposals"))).toBe(false);
});

test("M.11 with no run in progress (no project from the gate) the tool refuses", async () => {
  const r = rig();
  const t = proposeMemoryEditTool(r.deps, () => "");
  const res = await t.handler(GOOD as never, {} as never);
  expect((res.content[0] as { text: string }).text).toContain("Refused");
});

test("M.11 a bad shape never throws: the tool answers in text", async () => {
  const r = rig();
  r.ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: "gold", at: T0 }, T0);
  expect(await callTool(r, { project: "gold" })).toContain("Refused");
});

test("M.11 a valid proposal writes the 0700 proposal folder (index, rewrites, diff, snapshot, manifest) and ONE memory_tidy item", async () => {
  const r = rig();
  r.ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: "gold", at: T0 }, T0);
  const text = await callTool(r, GOOD);
  expect(text).not.toContain("Refused");
  const items = tidyItems(r.ledger);
  expect(items.length).toBe(1);
  const it = items[0]!;
  expect(it).toMatchObject({ kind: "memory_tidy", project: "gold", key: "gold", source: "loop", severity: "high", folder: "/home/gold" });
  expect(it.facts).toMatchObject({ project: "gold", removed: 1, rewritten: 1 });
  const proposalDir = join(r.root, "proposals", String(it.facts!.dir));
  expect(String(it.facts!.dir)).toMatch(/^memory-gold-\d{8}T\d{6}Z$/);
  expect(statSync(join(r.root, "proposals")).mode & 0o777).toBe(0o700);
  expect(statSync(proposalDir).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(proposalDir, "MEMORY.md"), "utf8")).toBe(GOOD.index);
  expect(readFileSync(join(proposalDir, "c.md"), "utf8")).toBe(GOOD.rewrite[0]!.text);
  expect(readFileSync(join(proposalDir, "tidy.diff"), "utf8")).toContain("--- a/b.md");
  const snap = JSON.parse(readFileSync(join(proposalDir, "snapshot.json"), "utf8")) as { files: Record<string, string> };
  expect(snap.files["MEMORY.md"]).toBe(sha(r.files["MEMORY.md"]!));
  expect(snap.files["b.md"]).toBe(sha(r.files["b.md"]!));
  expect(typeof it.facts!.hash).toBe("string");
  expect(it.detail).toContain("duplicate"); // the worker's why, as data
  // the memory itself is untouched until Apply
  expect(readFileSync(join(r.dir, "b.md"), "utf8")).toBe(r.files["b.md"]!);
  expect(r.ledger.listEvents({ kind: "memory_tidy_proposed" }).length).toBe(1);
});

test("M.11 a newer proposal replaces the older open one: still one open item, the newer hash", async () => {
  const r = rig();
  r.ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: "gold", at: T0 }, T0);
  await callTool(r, GOOD);
  const first = tidyItems(r.ledger)[0]!;
  r.deps.now = () => T0 + 5_000;
  await callTool(r, { ...GOOD, why: "second look: same edit, new words" });
  const items = tidyItems(r.ledger);
  expect(items.length).toBe(1);
  expect(items[0]!.facts!.dir).not.toBe(first.facts!.dir);
  expect(items[0]!.detail).toContain("second look");
  expect(readdirSync(join(r.root, "proposals")).length).toBe(2); // the older folder stays for the audit
});

test("M.11 the item is needs-you, offers apply/reject/snooze, and explains itself in AR and EN", async () => {
  expect(attentionClass("memory_tidy")).toBe("needs_you");
  expect(attentionActions({ kind: "memory_tidy" })).toEqual(["apply", "reject", "snooze"]);
  expect(attentionLabel("apply", 24)).toBe("apply");
  expect(isProposalKind("memory_tidy")).toBe(true);
  expect(isProposalKind("unpushed")).toBe(false);
  for (const part of ["kind", "why", "next"] as const) {
    const a = (ar.att as unknown as Record<string, Record<string, string>>)[part]!["memory_tidy"];
    const b = (en.att as unknown as Record<string, Record<string, string>>)[part]!["memory_tidy"];
    expect(a, `ar ${part}`).toBeTruthy();
    expect(b, `en ${part}`).toBeTruthy();
    expect(a).not.toBe(b);
    expect([...a!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()).toEqual([...b!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort());
  }
});

// ---------------------------------------------------------------------------------------- M.12 apply and reject

async function proposed(r: Rig) {
  r.ledger.setMeta(MEMORY_TIDY_RUN_KEY, { project: "gold", at: T0 }, T0);
  await callTool(r, GOOD);
  return tidyItems(r.ledger)[0]!;
}

test("M.12 Apply with matching hashes: backs up, writes atomically, trashes removed notes, records events, resolves", async () => {
  const r = rig();
  const item = await proposed(r);
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, proposals: { ...r.deps, now: () => T0 + 10 } }, item.id, "apply", T0 + 10);
  expect(res.ok).toBe(true);
  expect(readFileSync(join(r.dir, "MEMORY.md"), "utf8")).toBe(GOOD.index);
  expect(readFileSync(join(r.dir, "c.md"), "utf8")).toBe(GOOD.rewrite[0]!.text);
  expect(existsSync(join(r.dir, "b.md"))).toBe(false);
  expect(readFileSync(join(r.dir, "a.md"), "utf8")).toBe(r.files["a.md"]!); // untouched
  expect(readFileSync(join(r.dir, "f.md"), "utf8")).toBe(r.files["f.md"]!);
  const pdir = join(r.root, "proposals", String(item.facts!.dir));
  expect(readFileSync(join(pdir, "before", "b.md"), "utf8")).toBe(r.files["b.md"]!);
  expect(readFileSync(join(pdir, "before", "c.md"), "utf8")).toBe(r.files["c.md"]!);
  expect(readFileSync(join(pdir, "before", "MEMORY.md"), "utf8")).toBe(r.files["MEMORY.md"]!);
  const trashed = readdirSync(join(r.root, "trash", "gold"));
  expect(trashed.length).toBe(1);
  expect(trashed[0]).toMatch(/b\.md$/);
  expect(readFileSync(join(r.root, "trash", "gold", trashed[0]!), "utf8")).toBe(r.files["b.md"]!);
  expect(readdirSync(r.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  const writes = r.ledger.listEvents({ kind: "memory_write" }).map((e) => (e.data as { file: string }).file).sort();
  expect(writes).toEqual(["MEMORY.md", "b.md", "c.md"]);
  expect(r.ledger.listEvents({ kind: "memory_tidy_applied" })[0]!.data).toMatchObject({ project: "gold", hash: item.facts!.hash });
  expect(tidyItems(r.ledger)).toEqual([]);
  expect(r.ledger.attentionById(item.id)!.resolvedAt).toBe(T0 + 10);
});

test("M.12 a changed file refuses and writes nothing (a note changed, an index changed, a note added)", async () => {
  for (const change of [
    (r: Rig) => r.write("a.md", note("a", "project", "edited by a live session")),
    (r: Rig) => r.write("MEMORY.md", r.files["MEMORY.md"] + "- [late](a.md) - late line\n"),
    (r: Rig) => r.write("new.md", note("new", "project", "added since")),
  ]) {
    const r = rig();
    const item = await proposed(r);
    change(r);
    const before = readdirSync(r.dir).sort().map((f) => [f, readFileSync(join(r.dir, f), "utf8")]);
    const res = await applyProposal(r.deps, item, T0 + 10);
    expect(res.ok).toBe(false);
    expect(res.text).toContain("memory changed since the proposal");
    expect(res.text).toContain("/memory tidy");
    expect(readdirSync(r.dir).sort().map((f) => [f, readFileSync(join(r.dir, f), "utf8")])).toEqual(before);
    expect(existsSync(join(r.root, "trash"))).toBe(false);
    expect(r.ledger.attentionById(item.id)!.resolvedAt).toBeUndefined();
    expect(r.ledger.listEvents({ kind: "memory_tidy_applied" })).toEqual([]);
  }
});

test("M.12 a proposal file changed on disk since it was written is refused (the item's hash covers every file)", async () => {
  const r = rig();
  const item = await proposed(r);
  writeFileSync(join(r.root, "proposals", String(item.facts!.dir), "c.md"), note("c", "project", "tampered"));
  const res = await applyProposal(r.deps, item, T0 + 10);
  expect(res.ok).toBe(false);
  expect(res.text).toContain("proposal");
  expect(readFileSync(join(r.dir, "c.md"), "utf8")).toBe(r.files["c.md"]!);
});

test("M.12 a proposal folder name that is not ours (path traversal) is refused", async () => {
  const r = rig();
  const item = await proposed(r);
  const evil = { ...item, facts: { ...item.facts!, dir: "../../etc" } };
  const res = await applyProposal(r.deps, evil, T0 + 10);
  expect(res.ok).toBe(false);
});

test("M.12 a project that no longer has an auto-memory folder refuses", async () => {
  const r = rig();
  const item = await proposed(r);
  const res = await applyProposal({ ...r.deps, targets: () => [] }, item, T0 + 10);
  expect(res.ok).toBe(false);
  expect(readFileSync(join(r.dir, "b.md"), "utf8")).toBe(r.files["b.md"]!);
});

test("M.12 Reject resolves the item, records the event and keeps the files", async () => {
  const r = rig();
  const item = await proposed(r);
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, proposals: r.deps }, item.id, "reject", T0 + 20);
  expect(res.ok).toBe(true);
  expect(tidyItems(r.ledger)).toEqual([]);
  expect(r.ledger.listEvents({ kind: "memory_tidy_rejected" })[0]!.data).toMatchObject({ project: "gold", hash: item.facts!.hash });
  expect(existsSync(join(r.root, "proposals", String(item.facts!.dir), "tidy.diff"))).toBe(true);
  expect(readFileSync(join(r.dir, "b.md"), "utf8")).toBe(r.files["b.md"]!);
  expect(rejectProposal(r.deps, r.ledger.attentionById(item.id)!, T0 + 30).ok).toBe(false); // a second tap does nothing
});

test("the apply and reject taps: no proposals wiring is the answer, another kind is refused, a fault is contained", async () => {
  const r = rig();
  const item = await proposed(r);
  const none = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H }, item.id, "apply", T0);
  expect(none.ok).toBe(false);
  const rejNone = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H }, item.id, "reject", T0);
  expect(rejNone.ok).toBe(false);
  const { reconcile } = await import("../src/engine/attention");
  reconcile(r.ledger, "git", "gold", [{ project: "gold", folder: "/home/gold", source: "git", kind: "unpushed", key: "main", title: "t", severity: "normal" }], T0);
  const other = listOpen(r.ledger, { now: T0 }).find((x) => x.kind === "unpushed")!;
  expect((await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, proposals: r.deps }, other.id, "apply", T0)).ok).toBe(false);
  const broken = { ...r.deps, targets: () => { throw new Error("scan broke"); } };
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, proposals: broken }, item.id, "apply", T0);
  expect(res.ok).toBe(false);
  expect(res.text).toContain("scan broke");
});

test("readSnapshot: types come from the front matter real notes use (nested under metadata); symlinks and the index are not notes", () => {
  const r = rig();
  const s = readSnapshot(r.dir, nodeNoteFs, "gold");
  expect(s.project).toBe("gold");
  expect(s.dir).toBe(r.dir);
  expect(s.index).toBe(r.files["MEMORY.md"]!);
  expect(Object.fromEntries(s.notes.map((n) => [n.file, n.type]))).toEqual({ "a.md": "project", "b.md": "project", "c.md": "project", "f.md": "feedback" });
});
