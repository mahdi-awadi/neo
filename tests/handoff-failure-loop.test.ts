// Bug (2026-11-17, waselni #1401-#1405): a required worker-transition handoff whose turn never wrote a
// note (timeout, error) left the old session untouched and recorded nothing. The queue then started the
// next attempt at once: another 3-minute handoff on the same fat session, for ever, while every todo read
// "the project's session is writing its handoff note" with no session shown.
import { afterAll, afterEach, expect, test } from "bun:test";
import { addLegacySibling } from "./helpers/legacy-session";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { runHandoff, recordSessionContextLaunch, handoffFailureBlock, HANDOFF_SECTIONS, engineHandoffNote, missingSections, neoNotePath, setNeoNotesDir, finalizeHandoffNote, handoffPreamble, noteStamp, recoverExpiredSession } from "../src/engine/context-policy";
import { encodeCwd } from "../src/engine/encode-cwd";
import { profileDeps } from "../src/engine/worker-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { readTodoWait } from "../src/engine/todo-wait";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import type { RunDeps, SessionRun } from "../src/engine/session-runner";

const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nowned progress and next step`).join("\n\n");
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

const previousNotes = dirname(neoNotePath("/x"));
afterAll(() => setNeoNotesDir(previousNotes));

test("a redirected handoff note cannot supply a pending brief or receive engine facts", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-note-redirected-"));
  const folder = "/sample";
  setNeoNotesDir(join(root, "notes"));
  try {
    const ledger = openLedger(":memory:");
    const id = ledger.recordContextEvent(folder, "handoff", 0.6, 100);
    const source = join(root, "other.md");
    writeFileSync(source, note);
    symlinkSync(source, neoNotePath(folder));
    const preamble = handoffPreamble(folder, ledger, { handoffNoteMaxChars: 2000 }, 200);
    const result = finalizeHandoffNote(folder, { occupancy: 0.6, at: 1, boundary: "settled" },
      { before: undefined, fallback: () => note });
    expect(preamble).toBeUndefined();
    expect(ledger.pendingHandoff(folder)?.id).toBe(id);
    expect(noteStamp(folder)).toBeUndefined();
    expect(result.note).toBeUndefined();
    expect(readFileSync(source, "utf8")).toBe(note);
  } finally { setNeoNotesDir(previousNotes); rmSync(root, { recursive: true, force: true }); }
});

test("a finalized handoff replaces the old file atomically with a private note", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-note-atomic-"));
  const folder = "/sample";
  setNeoNotesDir(join(root, "notes"));
  try {
    const file = neoNotePath(folder);
    writeFileSync(file, note);
    const old = statSync(file);
    expect(finalizeHandoffNote(folder, { occupancy: 0.6, at: 1, boundary: "settled" },
      { before: undefined, fallback: () => "unused" }).note).toBe(note);
    const current = statSync(file);
    expect(current.ino).not.toBe(old.ino);
    expect(current.mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("## Engine facts");
  } finally { setNeoNotesDir(previousNotes); rmSync(root, { recursive: true, force: true }); }
});

test("a handoff note replaced by a pipe never parks a read or a write", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-note-special-"));
  try {
    const code = `import { setNeoNotesDir, neoNotePath, handoffPreamble, finalizeHandoffNote } from ${JSON.stringify(join(import.meta.dir, "../src/engine/context-policy"))};
      import { openLedger } from ${JSON.stringify(join(import.meta.dir, "../src/engine/ledger"))};
      setNeoNotesDir(${JSON.stringify(root)});
      const ledger = openLedger(":memory:"), folder = "/sample";
      if (Bun.spawnSync(["mkfifo", neoNotePath(folder)]).exitCode) process.exit(2);
      ledger.recordContextEvent(folder, "handoff", 0.6, 100);
      if (handoffPreamble(folder, ledger, { handoffNoteMaxChars: 2000 }, 200)) process.exit(3);
      const result = finalizeHandoffNote(folder, { occupancy: 0.6, at: 1, boundary: "settled" },
        { before: undefined, fallback: () => "check" });
      if (result.note || !ledger.pendingHandoff(folder)) process.exit(4);`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], { stdout: "ignore", stderr: "pipe" });
    const limit = setTimeout(() => child.kill(), 8_000);
    try { expect(await child.exited).toBe(0); }
    finally { clearTimeout(limit); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

function rig(ok: { value: boolean }, during?: { hook?: () => void }, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-handoff-fail-"));
  const folder = join(root, "project"); mkdirSync(folder);
  setNeoNotesDir(join(root, "notes")); // never the live data/handoffs
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
  const cfg = loadConfig(root);
  const ledger = openLedger(":memory:"); const registry = createRegistry();
  const deps: DispatchDeps = { models: cfg.models, workers: cfg.workers, providers: cfg.providers, workerContext: cfg.workerContext, workerEnv: cfg.workerEnv, workerShell: cfg.workerShell, contextPolicy: cfg.contextPolicy, sizes: cfg.sizes, governor: cfg.governor, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: .2 }), trust: openTrustStore(":memory:"), workRoot: root, reply: () => {}, askApproval: async () => "deny" };
  const prior = { id: "old-big", source: "neo" as const, folder, task: "earlier big order", chatId: SUB_CHAT, createdAt: 1 };
  const s = registry.add(prior, 1); registry.setStatus(s.id, "idle"); registry.setSdkSessionId(s.id, "big-original", "subscription");
  ledger.recordOrder(prior); ledger.recordSession(prior.id, "big-original", "subscription");
  if (!legacy) recordSessionContextLaunch(ledger, { sdkSessionId: "big-original", claudeBilling: "subscription", ...profileDeps(cfg, "dispatch", { orderSize: "big" }) });
  const todo = ledger.addTodo({ project: "project", folder, brief: "next request", workClass: "interactive", createdBy: "operator", size: "standard" }, 2);
  if (!legacy) ledger.setOrderStart(prior.id, { todoId: todo.id });
  const state = { started: 0, handoffs: 0, now: Date.now(), seen: [] as Array<{ task: string; resume?: string }> };
  const dispatchOpts: NonNullable<Parameters<typeof dispatchToProject>[4]> = {
    root,
    signals: (_folder, id) => legacy ? { occupancy: 0, turns: 0, idleMs: 0, ageMs: 0 } : ({ occupancy: id === "big-original" ? .25 : 0, contextTokens: id === "big-original" ? 250000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    start: (order, _handlers, selected: RunDeps = {}) => {
      state.started++;
      state.seen.push({ task: order.task, resume: selected.resume });
      return { followUp() {}, queued: () => 0, active: () => true, closed: () => false, close() {}, interrupt: async () => {}, done: new Promise(() => {}) } as SessionRun;
    },
    handoff: async (session, policy, handoffDeps) => {
      state.handoffs++;
      during?.hook?.();
      await runHandoff(session, policy, { ...handoffDeps, run: async () => ok.value ? ({ ok: true, sessionId: "big-original", summary: note, costUsd: 0 }) : ({ ok: false, sessionId: "big-original", summary: "timed out, no note", costUsd: 0 }) });
    },
  };
  const queue = createTodoQueue({ ledger, registry, now: () => Date.now(), waitAlertMs: () => 10 * 60_000,
    onFailure: () => "continue", dispatchOpts });
  queue.setLauncher(() => ({ deps, replyChat: 1 }));
  const followUp = async (onRefused?: (reason: string) => void) => {
    const status = await dispatchToProject("project", "explicitly continue my earlier work", deps, 1, {
      ...dispatchOpts, workClass: "interactive", hooks: { onRefused },
    });
    await tick();
    return status;
  };
  return { folder, ledger, registry, queue, todo, state, followUp, policy: cfg.contextPolicy };
}

test("a required handoff never directs a worker to read or write a redirected note", async () => {
  const { folder, ledger, registry, policy } = rig({ value: true });
  const path = neoNotePath(folder);
  const target = join(folder, "base.txt");
  symlinkSync(target, path);
  let runs = 0;
  await runHandoff(registry.get("old-big")!, policy, { registry, ledger, requireContinuity: true, run: async () => {
    runs++;
    return { ok: true, sessionId: "big-original", summary: note, costUsd: 0 };
  } });
  expect(runs).toBe(0);
  expect(registry.get("old-big")?.sdkSessionId).toBe("big-original");
  expect(readFileSync(path, "utf8")).toBe("clean");
  expect(ledger.listContextEvents({ folder }).some(r => r.verdict === "handoff-failed")).toBe(true);
});

test("a required handoff that writes no note is recorded as a failure on the session", async () => {
  const { folder, ledger, registry, policy } = rig({ value: false });
  const s = registry.get("old-big")!;
  await runHandoff(s, policy, { registry, ledger, requireContinuity: true, run: async () => ({ ok: false, sessionId: "big-original", summary: "no note", costUsd: 0 }) });
  const rows = ledger.listContextEvents({ folder }).filter((r) => r.verdict === "handoff-failed");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.sessionId).toBe("big-original");
  expect(registry.get("old-big")?.sdkSessionId).toBe("big-original"); // the old session is untouched (fail closed)
});

test("failures block more handoffs on that session until the window ends, a reset, or a new session", () => {
  const ledger = openLedger(":memory:");
  const folder = "/tmp/hf-block";
  const cfg = { handoffFailureLimit: 2, handoffFailureWindowMs: 1_800_000 };
  const T = 1_000_000;
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);
  ledger.recordContextEvent(folder, "handoff-failed", 0, T - 5000, { sessionId: "s1" });
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);
  ledger.recordContextEvent(folder, "handoff-failed", 0, T - 4000, { sessionId: "s1" });
  const b = handoffFailureBlock(ledger, folder, "s1", cfg, T);
  expect(b).toMatchObject({ blocked: true, failures: 2, lastAt: T - 4000 });
  expect(handoffFailureBlock(ledger, folder, "s2", cfg, T).blocked).toBe(false);          // another session
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T + 1_800_001).blocked).toBe(false); // window over
  ledger.recordContextEvent(folder, "handoff-failed-reset", 0, T - 1000, {});
  expect(handoffFailureBlock(ledger, folder, "s1", cfg, T).blocked).toBe(false);          // operator retry
});

test("after the failure limit Neo writes the note itself, hands off and starts the todo (D9, 2026-11-19)", async () => {
  const ok = { value: false };
  const { folder, ledger, queue, todo, state } = rig(ok);
  const logged: string[] = []; const log = console.log; console.log = (...a: unknown[]) => { logged.push(a.join(" ")); };
  try { for (let i = 0; i < 6; i++) { await queue.pump(); await tick(); } } finally { console.log = log; }
  // R.6: the stall is visible in neo.log, not only in the ledger.
  expect(logged.filter((l) => l.includes("handoff   -> FAILED"))).toHaveLength(2);
  expect(logged.some((l) => l.includes("engine-written note"))).toBe(true);
  expect(logged.some((l) => l.includes(`todo-wait -> project #${todo.id}`))).toBe(true);
  expect(state.handoffs).toBe(2); // the worker turn is tried only up to the limit
  expect(state.started).toBe(1);   // then the engine's own note lets the todo start, with no `todo retry`
  expect(ledger.todoById(todo.id)?.status).toBe("running");
  const handoff = ledger.listContextEvents({ folder }).find((r) => r.verdict === "handoff");
  expect(handoff?.detail).toMatchObject({ writtenBy: "engine" });
  const note = readFileSync(neoNotePath(folder), "utf8");
  expect(missingSections(note)).toEqual([]);
  expect(note).toContain("written by Neo");
});

test("the engine note keeps a complete saved note and builds one from the transcript otherwise", () => {
  const root = mkdtempSync(join(tmpdir(), "neo-engine-note-"));
  const folder = join(root, "p");
  const projectsDir = join(root, "projects"); mkdirSync(join(projectsDir, encodeCwd(folder)), { recursive: true });
  const line = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  writeFileSync(join(projectsDir, encodeCwd(folder), "s1.jsonl"), [line("first step done"), line("tests green, next: wire the card")].join("\n") + "\n");
  const built = engineHandoffNote(folder, "s1", { task: "build the card", failures: 2, projectsDir, saved: undefined, cause: "write-failed" });
  expect(missingSections(built)).toEqual([]);
  expect(built).toContain("build the card");
  expect(built).toContain("tests green, next: wire the card");
  expect(built).toContain("written by Neo");
  const saved = note.replace("owned progress and next step", "real worker state");
  const kept = engineHandoffNote(folder, "s1", { task: "build the card", failures: 2, projectsDir, saved, cause: "write-failed" });
  expect(kept).toContain("real worker state");
  expect(kept).toContain("written by Neo");
  expect(missingSections(kept)).toEqual([]);
});

test("the fallback handoff cannot import a redirected transcript or traverse out of its project", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-note-redirect-"));
  const folder = "/sample";
  const home = join(projectsDir, encodeCwd(folder));
  try {
    mkdirSync(home);
    const other = join(projectsDir, "other.jsonl");
    writeFileSync(other, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "not from here" }] } }));
    symlinkSync(other, join(home, "linked.jsonl"));
    for (const sid of ["linked", "../other"]) {
      const built = engineHandoffNote(folder, sid, { task: "this project", failures: 2, projectsDir, saved: undefined, cause: "write-failed" });
      expect(built).not.toContain("not from here");
      expect(missingSections(built)).toEqual([]);
    }
  } finally { rmSync(projectsDir, { recursive: true, force: true }); }
});

test("a named pipe cannot block a fallback handoff for a queued project", async () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-note-fifo-"));
  try {
    const home = join(projectsDir, encodeCwd("/sample"));
    mkdirSync(home);
    expect(Bun.spawnSync(["mkfifo", join(home, "pipe.jsonl")]).exitCode).toBe(0);
    const code = `import { engineHandoffNote, missingSections } from ${JSON.stringify(join(import.meta.dir, "../src/engine/context-policy"))};
      const note = engineHandoffNote("/sample", "pipe", {projectsDir:${JSON.stringify(projectsDir)},failures:2,task:"queued",saved:undefined,cause:"write-failed"});
      if (missingSections(note).length || !note.includes("queued")) process.exit(1);`;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], { stdout: "ignore", stderr: "pipe" });
    const limit = setTimeout(() => child.kill(), 8_000);
    try { expect(await child.exited).toBe(0); }
    finally { clearTimeout(limit); }
  } finally { rmSync(projectsDir, { recursive: true, force: true }); }
}, 15_000);

test("the fallback keeps the latest three texts across large records, damaged lines and a missing final newline", () => {
  const projectsDir = mkdtempSync(join(tmpdir(), "neo-note-text-"));
  const home = join(projectsDir, encodeCwd("/sample"));
  const line = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
  try {
    mkdirSync(home);
    writeFileSync(join(home, "s.jsonl"), [
      line("omit-old"), line("first-text"), line("مرحبا ".repeat(60000)), "invalid",
      JSON.stringify({ type: "user", message: { content: "x".repeat(300000) } }), line("last-text"),
    ].join("\r\n"));
    const built = engineHandoffNote("/sample", "s", { projectsDir, failures: 3, saved: undefined, cause: "write-failed" });
    expect(built).not.toContain("omit-old");
    expect(built).toContain("first-text");
    expect(built).toContain("مرحبا");
    expect(built).toContain("last-text");
    expect(built.indexOf("first-text")).toBeLessThan(built.indexOf("مرحبا"));
    expect(built.indexOf("مرحبا")).toBeLessThan(built.indexOf("last-text"));
    expect(built.length).toBeLessThan(4000);
  } finally { rmSync(projectsDir, { recursive: true, force: true }); }
});

// Bug (17-18 Nov, waselni #1402/#1403, prod-ops #1420): a todo cancelled while its launch waited on a handoff got a
// wait record from that launch's refusal afterwards, so a cancelled todo kept a "waits" row for ever.
test("a todo cancelled during its launch's handoff keeps no wait record", async () => {
  const during: { hook?: () => void } = {};
  const { ledger, queue, todo } = rig({ value: false }, during);
  during.hook = () => { queue.cancel(todo.id, { by: "operator" }); };
  await queue.pump(); await tick();
  expect(ledger.todoById(todo.id)?.status).toBe("cancelled");
  expect(readTodoWait(ledger, todo.id)).toBeUndefined();
});

const priorConfig = process.env.CLAUDE_CONFIG_DIR;
afterEach(() => {
  if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = priorConfig;
});
function legacyRig() {
  const config = mkdtempSync(join(tmpdir(), "legacy-sdk-"));
  process.env.CLAUDE_CONFIG_DIR = config;
  mkdirSync(join(config, "projects"));
  return { ...rig({ value: false }, undefined, true), config };
}

test("an explicit interactive continuation of an expired completed session gets a durable engine note", async () => {
  const { folder, ledger, registry, followUp, state } = legacyRig();
  ledger.recordOutcome("old-big", "done", "completed earlier work");
  const other = { id: "other", source: "neo" as const, folder, task: "unrelated", chatId: 99, createdAt: 2 };
  ledger.recordOrder(other);
  ledger.recordSession(other.id, "different", "codex");
  await followUp();
  expect(state.started).toBe(1);
  expect(state.handoffs).toBe(0);
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBeUndefined();
  expect(ledger.lastSessionFor(folder, 99)).toBe("different");
  expect(registry.get("old-big")?.sdkSessionId).toBeFalsy();
  expect(ledger.listContextEvents({ folder }).find(e => e.verdict === "handoff")).toMatchObject({
    reason: "expired-session", sessionId: "big-original", detail: { writtenBy: "engine" },
  });
  const body = readFileSync(neoNotePath(folder), "utf8");
  expect(missingSections(body)).toEqual([]);
  expect(body).toContain("transcript");
  expect(body).not.toContain("0 times");
});

test("ADR-0167: a customer order in the history keeps the hold and the wait text gives the side-lane way out", async () => {
  const { folder, ledger, followUp, state } = legacyRig();
  ledger.recordOutcome("old-big", "done", "completed earlier work");
  ledger.recordOrder({ id: "cust", source: "customer", folder, task: "customer mail", chatId: SUB_CHAT, createdAt: 0 });
  ledger.recordSession("cust", "customer-id", "subscription");
  ledger.recordOutcome("cust", "done", "answered");
  let reason: string | undefined;
  const text = await followUp((refused) => { reason = refused; });
  expect(state.started).toBe(0);
  expect(text).toContain("a customer order is in its history");
  expect(text).toContain("cancel the todo and send it again as a side lane");
  expect(text).not.toContain("tries again");
  expect(reason).toBe("customer_history");
  expect(text).not.toContain("handed off (a worker note");
});

test("no context evidence without a completed order never authorizes a fresh launch", async () => {
  const { folder, ledger, followUp, state } = legacyRig();
  await followUp();
  expect(state.started).toBe(0);
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
  expect(ledger.pendingHandoff(folder)).toBeUndefined();
});

for (const obstacle of ["unreadable-store", "partial-session", "failed-record"] as const) {
  test("expired resume preserves the old id on " + obstacle, async () => {
    const { folder, ledger, followUp, state, config } = legacyRig();
    ledger.recordOutcome("old-big", "done", "completed earlier work");
    if (obstacle === "unreadable-store") process.env.CLAUDE_CONFIG_DIR = join(config, "absent");
    if (obstacle === "partial-session") {
      ledger.recordOrder({ id: "partial", source: "neo", folder, task: "pending", chatId: SUB_CHAT, createdAt: 2 });
      ledger.recordSession("partial", "big-original", "subscription");
    }
    if (obstacle === "failed-record") ledger.recordContextEvent = () => { throw new Error("storage failed"); };
    await followUp();
    expect(state.started).toBe(0);
    expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
    expect(ledger.pendingHandoff(folder)).toBeUndefined();
  });
}

const usageRecord = (text: string) => JSON.stringify({ type: "assistant", timestamp: "2026-12-01T00:00:00Z",
  message: { id: "m1", model: "claude-sonnet", usage: { input_tokens: 10 }, content: [{ type: "text", text }] } });
type Transcript = "missing" | "empty" | "malformed" | "symlink" | "measurable";

/** A legacy rig whose one old order ended, with the named transcript on disk. */
function endedRig(kind: Transcript, status: string | null = "done") {
  const r = legacyRig();
  if (status) r.ledger.recordOutcome("old-big", status, "earlier result");
  const dir = join(r.config, "projects", encodeCwd(r.folder));
  mkdirSync(dir);
  const file = join(dir, "big-original.jsonl");
  if (kind === "empty") writeFileSync(file, "");
  if (kind === "malformed") writeFileSync(file, "incomplete");
  if (kind === "measurable") writeFileSync(file, usageRecord("work") + "\n");
  if (kind === "symlink") {
    const target = join(r.config, "secret.jsonl");
    writeFileSync(target, usageRecord("TARGET-SECRET") + "\n");
    symlinkSync(target, file);
  }
  const recover = (chatId = SUB_CHAT, existing = r.registry.get("old-big")) =>
    recoverExpiredSession(r.folder, chatId, "big-original", existing, r.policy, { ledger: r.ledger, registry: r.registry });
  return { ...r, dir, recover };
}

for (const kind of ["missing", "empty", "malformed", "symlink"] as const) {
  test(`ADR-0167: a finished session with a ${kind} transcript is released`, () => {
    const { folder, ledger, recover } = endedRig(kind);
    expect(recover()).toBe(true);
    expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBeUndefined();
    const body = readFileSync(neoNotePath(folder), "utf8");
    expect(missingSections(body)).toEqual([]);
    expect(body).toContain(kind === "missing" ? "transcript is missing" : "transcript cannot be measured");
    expect(body).not.toContain("TARGET-SECRET");
  });
}

test("ADR-0167: a finished session whose last order failed is released and the note claims no success", () => {
  const { folder, ledger, recover } = endedRig("missing", "error");
  expect(recover()).toBe(true);
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBeUndefined();
  const body = readFileSync(neoNotePath(folder), "utf8");
  expect(body).not.toContain("ended successfully");
  expect(body).not.toContain("completed session");
  expect(body).toContain("may have failed");
});

function twoIds() {
  const r = endedRig("empty");
  r.ledger.recordOrder({ id: "older", source: "neo", folder: r.folder, task: "older", chatId: SUB_CHAT, createdAt: 0 });
  r.ledger.recordSession("older", "older-id", "subscription");
  r.ledger.recordOutcome("older", "failed", "no");
  return r;
}

test("ADR-0167: every old resume id in the chat is retired, so none comes back", () => {
  const { folder, ledger, recover } = twoIds();
  expect(recover()).toBe(true);
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBeUndefined();
});

test("ADR-0167: a failed record keeps every old resume id", () => {
  const { folder, ledger, recover } = twoIds();
  ledger.recordContextEvent = () => { throw new Error("storage failed"); };
  expect(() => recover()).toThrow("storage failed");
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
  expect(ledger.endedResumes(folder, SUB_CHAT)).toBe(true);
  expect(ledger.pendingHandoff(folder)).toBeUndefined();
  ledger.recordSession("old-big", "", "subscription"); // uncover the older row: the rollback kept it too
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("older-id");
});

function sibling(registry: ReturnType<typeof endedRig>["registry"], folder: string) {
  const s = addLegacySibling(registry, { id: "sibling", source: "neo", folder, task: "older", chatId: SUB_CHAT, createdAt: 0 });
  registry.setStatus(s.id, "idle");
  registry.setSdkSessionId(s.id, "older-id", "subscription");
  return s;
}

test("ADR-0167: an idle sibling session loses its old resume id too", () => {
  const { folder, registry, recover } = twoIds();
  const s = sibling(registry, folder);
  expect(recover()).toBe(true);
  expect(registry.get(s.id)?.sdkSessionId).toBeFalsy();
});

test("ADR-0167: a blocked sibling session keeps the folder held", () => {
  const { folder, ledger, registry, recover } = twoIds();
  const s = sibling(registry, folder);
  registry.get(s.id)!.blockedOn = { kind: "approval" } as never;
  expect(recover()).toBe(false);
  expect(registry.get(s.id)?.sdkSessionId).toBe("older-id");
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
});

test("ADR-0167: an interactive continuation starts fresh when its finished transcript is unreadable", async () => {
  const { folder, ledger, followUp, state } = endedRig("malformed");
  await followUp();
  expect(state.started).toBe(1);
  expect(state.handoffs).toBe(0);
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBeUndefined();
  expect(state.seen[0]?.task).toContain("transcript cannot be measured");
});

for (const completed of [true, false]) test(`an independent queued todo starts cold with ${completed ? "completed" : "unfinished"} legacy work`, async () => {
  const { folder, ledger, registry, queue, state } = endedRig("malformed", completed ? "done" : null);
  await queue.pump();
  await tick();
  expect(state.started).toBe(1);
  expect(state.handoffs).toBe(0);
  expect(state.seen[0]?.resume).toBeUndefined();
  expect(state.seen[0]?.task).not.toContain("transcript cannot be measured");
  expect(state.seen[0]?.task).not.toContain("earlier big order");
  expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
  expect(registry.get("old-big")).toBeUndefined();
  expect(registry.list()).toHaveLength(1);
  expect(registry.findByFolder(folder)?.sdkSessionId).toBe("");
  expect(ledger.pendingHandoff(folder)).toBeUndefined();
});

test("ADR-0167: a symlinked transcript's target never reaches the engine note", () => {
  const { folder, config } = endedRig("symlink");
  const note = engineHandoffNote(folder, "big-original", { failures: 0, saved: undefined, cause: "transcript-unreadable", projectsDir: join(config, "projects") });
  expect(missingSections(note)).toEqual([]);
  expect(note).not.toContain("TARGET-SECRET");
  expect(note).not.toContain("Read the last messages above");
});

for (const hold of ["usage record", "no outcome", "customer order", "another chat", "running session", "unreadable git"] as const) {
  test(`ADR-0167: a session stays held with ${hold}`, () => {
    const { folder, ledger, registry, recover } = endedRig(hold === "usage record" ? "measurable" : "empty", hold === "no outcome" ? null : "done");
    if (hold === "customer order") {
      ledger.recordOrder({ id: "cust", source: "customer", folder, task: "mail", chatId: SUB_CHAT, createdAt: 0 });
      ledger.recordSession("cust", "cust-id", "subscription");
      ledger.recordOutcome("cust", "done", "x");
    }
    if (hold === "running session") addLegacySibling(registry, { id: "live", source: "neo", folder, task: "now", chatId: 5, createdAt: 3 });
    if (hold === "unreadable git") rmSync(join(folder, ".git"), { recursive: true, force: true });
    expect(hold === "another chat" ? recover(99, undefined) : recover()).toBe(false);
    expect(ledger.lastSessionFor(folder, SUB_CHAT)).toBe("big-original");
    expect(ledger.pendingHandoff(folder)).toBeUndefined();
  });
}
