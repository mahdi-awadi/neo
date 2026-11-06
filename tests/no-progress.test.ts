// WCCA W1 T21 (ADR-0085): the no-progress detector. Same failing check, same first error line, `repeat` times in
// one run → one fresh read-only consult and a note into the session. Off unless `noProgress.enabled`.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createCheckFailureWatch, noProgressNote } from "../src/engine/dispatch-report";
import { diagnosisPrompt, createConsultRunner } from "../src/engine/consult";
import { failureSignature } from "../src/engine/verify";
import { DEFAULT_NO_PROGRESS_CFG, DEFAULT_VERIFY_CFG, type NoProgressCfg } from "../src/engine/verify-cfg";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { loadConfig } from "../src/config";
import type { ConsultRunner } from "../src/engine/project-notes";
import type { HubVerifyInput, VerifyHub } from "../src/engine/verify-hub";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import type { Verification } from "../src/engine/verdict";

const PATTERN = DEFAULT_NO_PROGRESS_CFG.commandPattern;
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// ---- the watch ------------------------------------------------------------------------------------------

function bash(w: ReturnType<typeof createCheckFailureWatch>, n: number, cmd: string, out: string, isError = true) {
  const id = `t${n}`;
  w.onToolUse(id, "Bash", { command: cmd });
  return w.onToolResult(id, isError, out);
}

test("1.11.1: the same signature 3 times, not consecutive, triggers once; numbers and paths are normalised", () => {
  const w = createCheckFailureWatch({ repeat: 3, pattern: PATTERN });
  expect(bash(w, 1, "bun test tests/a.test.ts", "error: expected 1 got 2 at /tmp/x1/a.ts:10")).toBeUndefined();
  expect(bash(w, 2, "bun test tests/a.test.ts", "error: other thing")).toBeUndefined(); // another line counts on its own
  expect(bash(w, 3, "bun test tests/a.test.ts", "error: expected 3 got 4 at /tmp/y9/a.ts:77")).toBeUndefined();
  const hit = bash(w, 4, "bun test tests/a.test.ts", "error: expected 5 got 6 at /tmp/z/a.ts:1");
  expect(hit).toMatchObject({ count: 3, command: "bun test tests/a.test.ts" });
  expect(hit!.line).toContain("error: expected 5 got 6");
  expect(bash(w, 5, "bun test tests/a.test.ts", "error: expected 7 got 8 at /tmp/z/a.ts:1")).toBeUndefined(); // once
});

test("1.11.1: a command outside commandPattern never counts; a passing result never counts", () => {
  const w = createCheckFailureWatch({ repeat: 2, pattern: PATTERN });
  for (let i = 0; i < 5; i++) expect(bash(w, i, "cat missing.txt", "error: no such file")).toBeUndefined();
  for (let i = 10; i < 15; i++) expect(bash(w, i, "bun test", "error: boom", false)).toBeUndefined();
  w.onToolUse("n", "Read", { command: "bun test" });
  expect(w.onToolResult("n", true, "error: boom")).toBeUndefined(); // only Bash counts
});

test("1.11.4: at most maxPerRun triggers", () => {
  const w = createCheckFailureWatch({ repeat: 1, pattern: PATTERN, maxPerRun: 2 });
  expect(bash(w, 1, "bun test a", "error: one")).toBeDefined();
  expect(bash(w, 2, "bun test b", "error: two")).toBeDefined();
  expect(bash(w, 3, "bun test c", "error: three")).toBeUndefined();
  expect(w.fail("x\0y")).toBe(false);
});

test("1.11.6: failed verifications feed the same counter through failureSignature", () => {
  const v: Verification = {
    orderId: "o", trigger: "settle", workKind: "feature", required: ["checks"], result: "fail", reason: "check failed: test",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, excerpt: "error: boom 12" }],
    findings: [], headSha: "h", envId: "e", startedAt: 0, endedAt: 1,
  };
  const sig = failureSignature(v)!;
  const w = createCheckFailureWatch({ repeat: 3, pattern: PATTERN });
  expect(w.fail(sig)).toBe(false);
  expect(w.fail(sig)).toBe(false);
  expect(w.fail(sig)).toBe(true);
  expect(w.fail(sig)).toBe(false);
  // The same failing command seen as a worker Bash call lands on the same signature.
  const w2 = createCheckFailureWatch({ repeat: 2, pattern: PATTERN });
  expect(w2.fail(sig)).toBe(false);
  expect(bash(w2, 1, "bun test", "error: boom 99")).toBeDefined();
});

test("the note: command, count, line, the diagnosis cut at noteMaxChars; without a diagnosis it still asks for a new approach", () => {
  const withDx = noProgressNote({ command: "bun test", count: 3, line: "error: boom", diagnosis: "x".repeat(50), noteMaxChars: 10 });
  expect(withDx).toStartWith("[Neo · no progress] You ran `bun test` 3 times and it failed the same way: `error: boom`.");
  expect(withDx).toContain("A fresh read-only look says: xxxxxxxxx…");
  expect(withDx).toContain("Change your approach");
  expect(withDx).toContain("handback");
  const bare = noProgressNote({ command: "bun test", count: 3, line: "error: boom", noteMaxChars: 10 });
  expect(bare).not.toContain("A fresh read-only look");
  expect(bare).toContain("Change your approach");
});

test("diagnosisPrompt carries the command, the error line, the brief and the diff stat as quoted data", () => {
  const p = diagnosisPrompt({ command: "bun test", line: "error: boom", brief: "fix the thing", diffStat: " a.ts | 2 +-", maxChars: 900 });
  for (const s of ["bun test", "error: boom", "fix the thing", "a.ts | 2 +-", "900"]) expect(p).toContain(s);
  expect(p).toContain("read-only");
});

// ---- the consult order carries the todo id and its tokens (1.11.5) --------------------------------------

test("1.11.5: a consult run for a todo records todo_id on its order and its tokens on the outcome", async () => {
  const ledger = openLedger(":memory:");
  const cfg = { ...loadConfig(mkdtempSync(join(tmpdir(), "neo-np-cfg-"))), providers: { ownWork: "subscription", customerWork: "gemini" } } as never;
  const tokens = { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 };
  const run = async (_o: Order): Promise<RunResult> => ({ ok: true, sessionId: "s", summary: "Look at the fixture.", costUsd: 0, tokens } as RunResult);
  const runner = createConsultRunner({ runOrder: run as never, cfg, ledger });
  const out = await runner({ folder: "/tmp/p", prompt: "P", workClass: "interactive", todoId: 7 });
  expect(out).toMatchObject({ ok: true, answer: "Look at the fixture." });
  const row = ledger.listRecent(5).find((o) => o.chatId === -3)!;
  expect(ledger.orderFacts(row.id)).toMatchObject({ todoId: 7, tokens });
});

// ---- dispatch wiring --------------------------------------------------------------------------------------

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
function project(): { root: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-np-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root };
}
function makeDeps(over: Partial<DispatchDeps> = {}) {
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"), registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    ...over,
  };
  return d;
}
function drivenStart() {
  const ctl: { h?: RunHandlers; followUps: Array<{ text: string; timing?: string }>; resolve?: (r: RunResult) => void } = { followUps: [] };
  const start = (_o: Order, h: RunHandlers) => {
    ctl.h = h;
    return {
      followUp: (text: string, timing?: string) => void ctl.followUps.push({ text, timing }),
      queued: () => 0, active: () => true, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const cfgOn = (over: Partial<NoProgressCfg> = {}): NoProgressCfg => ({ ...DEFAULT_NO_PROGRESS_CFG, enabled: true, ...over });
const fail = (ctl: ReturnType<typeof drivenStart>["ctl"], n: number, out = "error: boom") => {
  ctl.h!.onToolUse!(`t${n}`, "Bash", { command: "bun test" });
  ctl.h!.onToolResult!(`t${n}`, true, out);
};
const noProgressEvents = (d: DispatchDeps) => d.ledger.listEvents({ kind: "no_progress" });

test("1.11.2: three failures run one consult with the command, line and brief, deliver the note by steer; event no_progress", async () => {
  const { root } = project();
  const prompts: Array<{ prompt: string; todoId?: number }> = [];
  const consult: ConsultRunner = async (job) => (prompts.push({ prompt: job.prompt, todoId: job.todoId }), { ok: true, answer: "The fixture is stale." });
  const d = makeDeps({ noProgress: cfgOn(), consult });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "make the tests pass", d, 1, { start: start as never, root, todoId: 4 });
  await wait();
  fail(ctl, 1); fail(ctl, 2);
  await wait();
  expect(prompts).toHaveLength(0);
  fail(ctl, 3);
  await wait(60);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]!.prompt).toContain("bun test");
  expect(prompts[0]!.prompt).toContain("error: boom");
  expect(prompts[0]!.prompt).toContain("make the tests pass");
  expect(prompts[0]!.todoId).toBe(4);
  const note = ctl.followUps.find((f) => f.text.startsWith("[Neo · no progress]"))!;
  expect(note.timing).toBe("steer");
  expect(note.text).toContain("The fixture is stale.");
  expect(noProgressEvents(d)[0]!.data).toMatchObject({ count: 3, consulted: true });
  expect(typeof (noProgressEvents(d)[0]!.data as { signature: string }).signature).toBe("string");
});

test("1.11.2: Codex gets the note after-turn", async () => {
  const { root } = project();
  const d = makeDeps({ noProgress: cfgOn(), consult: async () => ({ ok: true, answer: "x" }), providers: { ownWork: "codex" } as never });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "go", d, 1, { start: start as never, root });
  await wait();
  fail(ctl, 1); fail(ctl, 2); fail(ctl, 3);
  await wait(60);
  expect(ctl.followUps.find((f) => f.text.startsWith("[Neo · no progress]"))?.timing).toBe("after-turn");
});

test("1.11.3: consult:false and a failed consult both send the note without a diagnosis", async () => {
  for (const mode of ["off", "failed", "throws"] as const) {
    const { root } = project();
    let calls = 0;
    const consult: ConsultRunner = async () => {
      calls++;
      if (mode === "throws") throw new Error("spawn");
      return { ok: false, answer: "", reason: "stall" };
    };
    const d = makeDeps({ noProgress: cfgOn({ consult: mode !== "off" }), consult });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "go", d, 1, { start: start as never, root });
    await wait();
    fail(ctl, 1); fail(ctl, 2); fail(ctl, 3);
    await wait(60);
    expect(calls).toBe(mode === "off" ? 0 : 1);
    const note = ctl.followUps.find((f) => f.text.startsWith("[Neo · no progress]"))!;
    expect(note.text).not.toContain("A fresh read-only look");
    expect(noProgressEvents(d)[0]!.data).toMatchObject({ consulted: false });
  }
});

test("1.11.4: maxPerRun caps the notes in one run", async () => {
  const { root } = project();
  const d = makeDeps({ noProgress: cfgOn({ repeat: 1, maxPerRun: 1, consult: false }) });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "go", d, 1, { start: start as never, root });
  await wait();
  fail(ctl, 1, "error: a"); fail(ctl, 2, "error: b");
  await wait(60);
  expect(ctl.followUps.filter((f) => f.text.startsWith("[Neo · no progress]"))).toHaveLength(1);
});

test("1.11.1: enabled false (the default) changes nothing", async () => {
  const { root } = project();
  let calls = 0;
  for (const noProgress of [undefined, { ...DEFAULT_NO_PROGRESS_CFG, enabled: false }]) {
    const d = makeDeps({ ...(noProgress ? { noProgress } : {}), consult: async () => (calls++, { ok: true, answer: "x" }) });
    const { ctl, start } = drivenStart();
    await dispatchToProject("proj", "go", d, 1, { start: start as never, root });
    await wait();
    fail(ctl, 1); fail(ctl, 2); fail(ctl, 3); fail(ctl, 4);
    await wait(60);
    expect(ctl.followUps).toHaveLength(0);
    expect(noProgressEvents(d)).toHaveLength(0);
  }
  expect(calls).toBe(0);
});

test("1.11.6: failed verifications in the settle sequence feed the dispatch counter", async () => {
  const { root } = project();
  const bad: Verification = {
    orderId: "x", trigger: "settle", workKind: "feature", required: ["checks"], result: "fail", reason: "check failed: test",
    evidence: [{ kind: "check", name: "test", source: "engine", ok: false, cmd: ["bun", "test"], exit: 1, excerpt: "error: boom" }],
    findings: [], headSha: "h", envId: "e", startedAt: 0, endedAt: 1,
  };
  const hub = {
    cfg: () => ({ ...DEFAULT_VERIFY_CFG, mode: "enforce" }), modeFor: () => "enforce",
    freeze: () => ({ kind: "frozen", hash: "h", policy: { setup: [], checks: [{ name: "test" }], heldOut: false, programs: [], locales: [], paths: { tests: [], docs: [], ui: [], migration: [], contract: [] } } }),
    recordClaim: () => {}, latestClaim: () => ({ status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] }),
    verify: async (i: HubVerifyInput) => ({ ...bad, orderId: i.orderId }),
    reverify: async () => ({ ok: false as const, text: "n/a" }), acceptancePrograms: () => undefined, heldOutRoots: () => [],
  } as unknown as VerifyHub;
  const d = makeDeps({ verify: hub, noProgress: cfgOn({ repeat: 2, consult: false }) });
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "go", d, 1, { start: start as never, root, todoId: 3 });
  await wait();
  // One worker-side failure of the same command, then the engine's own failed verification: two sightings.
  fail(ctl, 1);
  ctl.h!.onTurnComplete!({ ok: true, sessionId: "s", summary: "done", costUsd: 0 });
  ctl.h!.onSettled!();
  await wait(80);
  expect(noProgressEvents(d)).toHaveLength(1);
  expect(ctl.followUps.some((f) => f.text.startsWith("[Neo · no progress]"))).toBe(true);
});
