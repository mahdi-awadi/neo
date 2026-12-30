import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { createMeter } from "../src/engine/budget";
import { readBriefCfg } from "../src/engine/daily-brief";
import { DOCS_AUDIT_DEFAULTS } from "../src/engine/efficiency-cfg";
import { openLedger } from "../src/engine/ledger";
import { readQuietHoursCfg } from "../src/engine/quiet-hours";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { SECRETARY, startScheduledLoop, type LoopDef } from "../src/engine/loops";
import type { runOrder } from "../src/engine/session-runner";
import { commit, gitIn } from "./fixtures/golden/repos";

test("scheduled docs batches only changed evidence, including findings beyond the prompt cap", async () => {
  const temp = mkdtempSync(join(tmpdir(), "neo-efficiency-loop-"));
  const file = join(temp, "ledger.sqlite");
  let store = openLedger(file);
  const a = join(temp, "a"), b = join(temp, "b");
  for (const dir of [a, b]) { mkdirSync(dir); gitIn(dir, ["init", "-q"]); }
  const cap = 300;
  const cfg = { ...loadConfig(temp),
    loops: { ...DEFAULT_LOOPS_CFG, gateMaxOutputChars: cap },
    docsAudit: { ...DOCS_AUDIT_DEFAULTS, lookbackHours: 0 },
  };
  const loop: LoopDef = {
    name: "docs", folder: a, usage: "", summary: "", prompt: "Sweep docs.",
    gate: { kind: "builtin", name: "docs-changed" }, goal: { kind: "judge", criteria: "Met?" },
    trigger: { kind: "interval", everyMs: 1000 }, bounds: { maxIterations: 1 },
  };
  const prompts: string[] = [];
  let judges = 0, workers = 0, fail = false, holdAfterWorker = false;
  let pause: (() => Promise<void>) | undefined;
  const meter = createMeter({ windowBudgetUsd: 10, reservePct: 0.6, windowMs: 1000 });
  let now = 0;
  const metByFire = new Map<number, boolean>();
  const run: typeof runOrder = async (order, _handlers, deps) => {
    const fireId = deps?.spend?.labels.loopRunId ?? 0;
    if (deps?.spend?.labels.source === "judge") {
      judges++;
      const done = metByFire.get(fireId);
      metByFire.delete(fireId);
      return { ok: true, sessionId: `judge-${judges}`, summary: done ? "VERDICT: DONE — met" : "VERDICT: CONTINUE — continue", costUsd: 0 };
    }
    workers++;
    metByFire.set(fireId, !fail);
    prompts.push(order.task);
    await pause?.();
    if (holdAfterWorker) meter.note({ costUsd: 4 }, now);
    return { ok: !fail, sessionId: String(workers), summary: "", costUsd: 0 };
  };
  const start = (folder = a) => startScheduledLoop({ ...loop, folder }, {
    cfg, store, chatId: 1, reply: () => {}, run,
    shouldStop: () => meter.shouldThrottleBackground(now),
  });
  const steps: Array<[string, number, number]> = [];
  const take = (step: string) => steps.push([step, judges, workers]);
  let elapsedMs = 0;
  try {
    await start(); take("empty");
    for (const dir of [a, b]) {
      const links = Array.from({ length: 60 }, (_, i) => `[item ${i}](missing-${i}.md)`).join("\n");
      commit(dir, { "CLAUDE.md": links + "\n" }, "docs with a burst of findings", 1_700_000_000);
    }
    const started = performance.now();
    await start();
    elapsedMs = performance.now() - started;
    take("first-burst");
    await start(); take("overlapping history");
    writeFileSync(join(a, "CLAUDE.md"), Array.from({ length: 60 }, (_, i) => `[item ${59 - i}](missing-${59 - i}.md)`).join("\n") + "\n");
    await start(); take("reordered evidence");
    writeFileSync(join(a, "irrelevant.txt"), "irrelevant");
    await start(); take("irrelevant worktree change");
    writeFileSync(join(a, "CLAUDE.md"), Array.from({ length: 59 }, (_, i) => `[item ${i}](missing-${i}.md)`).join("\n") + "\n[new](zzzz.md)\n");
    fail = true;
    await start(); take("failed changed evidence");
    fail = false;
    holdAfterWorker = true;
    await start(); take("retry reaches reserve");
    await start(); take("reserve remains held");
    holdAfterWorker = false;
    now = 2000;
    let entered!: () => void, release!: () => void;
    const inside = new Promise<void>((received) => { entered = received; });
    const resume = new Promise<void>((received) => { release = received; });
    pause = () => { entered(); return resume; };
    const pending = start();
    await inside;
    let duplicateResolved = false;
    const duplicate = start().then(() => { duplicateResolved = true; });
    await Promise.race([duplicate, Bun.sleep(500)]);
    const suppressedInFlight = duplicateResolved;
    writeFileSync(join(a, "CLAUDE.md"), "[newer](latest.md)\n");
    release();
    await Promise.all([pending, duplicate]);
    pause = undefined;
    take("concurrent duplicate");
    await start(); take("newer snapshot");
    store.close?.();
    store = openLedger(file);
    await start(); take("reopened ledger");
    await start(b); take("same-name second project");
    console.info(JSON.stringify({ steps, firstGateBytes: Buffer.byteLength(prompts[0]?.split("## Gate output (what changed)\n")[1] ?? ""), elapsedMs, suppressedInFlight }));
    expect(steps).toEqual([
      ["empty", 0, 0], ["first-burst", 2, 1], ["overlapping history", 2, 1], ["reordered evidence", 2, 1],
      ["irrelevant worktree change", 2, 1], ["failed changed evidence", 3, 2], ["retry reaches reserve", 4, 3],
      ["reserve remains held", 4, 3], ["concurrent duplicate", 6, 4], ["newer snapshot", 8, 5],
      ["reopened ledger", 8, 5], ["same-name second project", 10, 6],
    ]);
    expect(suppressedInFlight).toBe(true);
    const context = prompts[0]?.split("## Gate output (what changed)\n")[1] ?? "";
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(cap);
    expect(context).toMatch(/omitted/);
  } finally { store.close?.(); rmSync(temp, { recursive: true, force: true }); }
});

test("the secretary consumes only delivered, scoped evidence and retries a held or failed digest", async () => {
  const temp = mkdtempSync(join(tmpdir(), "neo-efficiency-secretary-"));
  const file = join(temp, "ledger.sqlite");
  let store = openLedger(file);
  try {
    let now = Date.now();
    const defaults = loadConfig(temp);
    const cfg = {
      ...defaults, companyFolder: temp,
      quietHours: { ...readQuietHoursCfg(defaults.quietHours), onChangeOnly: true },
      brief: { ...readBriefCfg(defaults.brief), enabled: false },
      loops: { ...DEFAULT_LOOPS_CFG, ...defaults.loops, gateMaxOutputChars: 160 },
    };
    const intake = { kind: "decision", folder: temp, project: "fixture" } as const;
    store.openDecision({ ...intake, question: "customer-input-canary", tainted: true });
    const requested = store.openDecision({ ...intake, question: "First operator decision " + "🧪".repeat(165) }, now - 1000);
    const short = store.openDecision({ ...intake, question: "Second short issue" }, now);
    for (let i = 0; i < 10; i++) store.openDecision({ ...intake, question: `Decision ${i} needs one operator answer` });
    let hold = true, workerFails = false, channelFails = false;
    const prompts: string[] = [];
    const start = () => startScheduledLoop(SECRETARY, {
      cfg, store, chatId: 1, now: () => now,
      check: async () => ({ met: false, detail: "digest runs once" }),
      shouldStop: () => hold,
      reply: async () => { if (channelFails) throw new Error("channel fixture refused"); },
      run: async (order, h) => {
        prompts.push(order.task);
        if (!workerFails) h.onMessage("one digest", "text");
        return { ok: !workerFails, sessionId: String(prompts.length), summary: "", costUsd: 0 };
      },
    });
    const reminders = () => store.listOpenDecisions().reduce((n, d) => n + d.reminderCount, 0);
    await start();
    expect(prompts).toHaveLength(0);
    hold = false;
    workerFails = true;
    await start();
    expect(reminders()).toBe(0);
    workerFails = false;
    channelFails = true;
    await start();
    expect(reminders()).toBe(0);
    channelFails = false;
    await start();
    expect(reminders()).toBeGreaterThan(0);
    expect(prompts[2]).toContain("First operator decision");
    expect(store.listOpenDecisions().find((d) => d.id === short)?.reminderCount).toBe(0);
    store.close?.();
    store = openLedger(file);
    now += 86_400_000;
    for (let i = 0; i < 12; i++) await start();
    expect(prompts.slice(3).some((prompt) => prompt.includes("Second short issue"))).toBe(true);
    expect(reminders()).toBe(12);
    const processed = prompts.length;
    await start();
    expect(prompts).toHaveLength(processed);
    expect(prompts[2]).toContain("items omitted");
    expect(prompts[2]).not.toContain("customer-input-canary");
    expect(prompts[2]).not.toContain("{{OPEN_DECISIONS}}");
    cfg.quietHours.onChangeOnly = false;
    await start();
    expect(prompts).toHaveLength(processed + 1);
    expect(store.listOpenDecisions().some((d) => d.id === requested)).toBe(true);
    cfg.loops.gateMaxOutputChars = 1;
    await start();
    expect(prompts).toHaveLength(processed + 1);
  } finally { store.close?.(); rmSync(temp, { recursive: true, force: true }); }
});
