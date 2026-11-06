import { test, expect } from "bun:test";
import { validateLoopInput, type LoopInput } from "../src/engine/loop-validate";

const base = (over: Partial<LoopInput> = {}): LoopInput => ({
  name: "Nightly Fmt",
  summary: "format nightly",
  folder: "/home/proj",
  prompt: "run fmt",
  goalKind: "command",
  goalCommand: "gofmt -l .",
  triggerKind: "cron",
  cronExpr: "0 4 * * *",
  maxIterations: 3,
  ...over,
});
const opts = { existingNames: ["green"], folderOk: () => true };

test("valid input builds a normalized LoopDef", () => {
  const r = validateLoopInput(base(), opts);
  expect("def" in r).toBe(true);
  if ("def" in r) {
    expect(r.def.name).toBe("nightly-fmt"); // slugified
    expect(r.def.usage).toBe("/loop nightly-fmt");
    expect(r.def.goal).toEqual({ kind: "command", command: ["sh", "-c", "gofmt -l ."] });
    expect(r.def.trigger).toEqual({ kind: "cron", expr: "0 4 * * *" });
    expect(r.def.bounds.maxIterations).toBe(3);
  }
});

test("rejects blank name, duplicate name, bad folder", () => {
  expect(validateLoopInput(base({ name: "  " }), opts)).toEqual({ error: expect.stringContaining("name") });
  expect(validateLoopInput(base({ name: "green" }), opts)).toEqual({ error: expect.stringContaining("already exists") });
  expect(validateLoopInput(base(), { existingNames: [], folderOk: () => false })).toEqual({
    error: expect.stringContaining("/home"),
  });
});

test("goal kind requires its field", () => {
  expect(validateLoopInput(base({ goalKind: "command", goalCommand: "" }), opts)).toEqual({
    error: expect.stringContaining("command"),
  });
  expect(validateLoopInput(base({ goalKind: "judge", goalCriteria: "" }), opts)).toEqual({
    error: expect.stringContaining("criteria"),
  });
  const j = validateLoopInput(base({ goalKind: "judge", goalCriteria: "docs ok", goalCommand: undefined }), opts);
  expect("def" in j && j.def.goal).toEqual({ kind: "judge", criteria: "docs ok" });
});

test("trigger kind requires its field; interval converts to ms", () => {
  expect(validateLoopInput(base({ triggerKind: "cron", cronExpr: "nope" }), opts)).toEqual({
    error: expect.stringContaining("cron"),
  });
  expect(validateLoopInput(base({ triggerKind: "interval", intervalMinutes: 0 }), opts)).toEqual({
    error: expect.stringContaining("interval"),
  });
  const iv = validateLoopInput(base({ triggerKind: "interval", intervalMinutes: 30, cronExpr: undefined }), opts);
  expect("def" in iv && iv.def.trigger).toEqual({ kind: "interval", everyMs: 1800000 });
});

test("bounds floors are enforced", () => {
  expect(validateLoopInput(base({ maxIterations: 0 }), opts)).toEqual({ error: expect.stringContaining("maxIterations") });
  expect(validateLoopInput(base({ budgetUsd: -1 }), opts)).toEqual({ error: expect.stringContaining("budgetUsd") });
});

// 2026-07-23 review finding #2: intervalMinutes > 0 alone let an interval below the daemon's own
// tick resolution through (everyMs could round to a hot-loop-adjacent number the tick can never
// actually honor) — reject anything under MIN_INTERVAL_MS (heartbeat.ts), not just <= 0.
test("rejects an interval below the daemon's own tick floor (MIN_INTERVAL_MS)", () => {
  expect(validateLoopInput(base({ triggerKind: "interval", intervalMinutes: 0.001, cronExpr: undefined }), opts)).toEqual({
    error: expect.stringContaining("interval"),
  });
  // Exactly at the floor is fine.
  const atFloor = validateLoopInput(base({ triggerKind: "interval", intervalMinutes: 1, cronExpr: undefined }), opts);
  expect("def" in atFloor && atFloor.def.trigger).toEqual({ kind: "interval", everyMs: 60_000 });
});

test("report: goal is kept, worker/absent leave it unset, anything else is refused (ADR-0045)", () => {
  const goal = validateLoopInput(base({ report: "goal" }), opts);
  expect("def" in goal && goal.def.report).toBe("goal");
  const worker = validateLoopInput(base({ report: "worker" }), opts);
  expect("def" in worker && worker.def.report).toBeUndefined();
  expect("def" in validateLoopInput(base(), opts) && (validateLoopInput(base(), opts) as { def: { report?: string } }).def.report).toBeUndefined();
  const bad = validateLoopInput(base({ report: "loud" as LoopInput["report"] }), opts);
  expect(bad).toEqual({ error: "report must be worker or goal" });
});

// ---- W2 T8: gate, script-only, at, caps, booleans ----
const okDef = (r: ReturnType<typeof validateLoopInput>) => {
  if (!("def" in r)) throw new Error(`refused: ${r.error}`);
  return r.def;
};
const NOW = Date.parse("2026-11-06T00:00:00Z");

test("gateCommand becomes a command gate wrapped in sh -c", () => {
  const d = okDef(validateLoopInput(base({ gateCommand: " git status -s " }), opts));
  expect(d.gate).toEqual({ kind: "command", command: ["sh", "-c", "git status -s"] });
  const t = okDef(validateLoopInput(base({ gateCommand: "x", gateTimeoutMs: 5000 }), opts));
  expect(t.gate).toEqual({ kind: "command", command: ["sh", "-c", "x"], timeoutMs: 5000 });
});

test("gate refusals", () => {
  expect(validateLoopInput(base({ gateCommand: "  " }), opts)).toEqual({ error: expect.stringContaining("gateCommand") });
  expect(validateLoopInput(base({ gateCommand: "x".repeat(2001) }), opts)).toEqual({ error: expect.stringContaining("gateCommand") });
  expect(validateLoopInput(base({ gateCommand: "x", gateTimeoutMs: -1 }), opts)).toEqual({ error: expect.stringContaining("gateTimeoutMs") });
  expect("def" in validateLoopInput(base({ gateCommand: "x", gateTimeoutMs: 0 }), opts)).toBe(true); // 0 = no limit
  expect("def" in validateLoopInput(base({ gateCommand: "x", gateTimeoutMs: 3_600_000 }), opts)).toBe(true);
  expect(validateLoopInput(base({ gateCommand: "x", gateTimeoutMs: 1500.5 }), opts)).toEqual({ error: expect.stringContaining("gateTimeoutMs") });
  expect(validateLoopInput(base({ gateBuiltin: "memory-scope" as never }), opts)).toEqual({ error: expect.stringContaining("gateBuiltin") });
  expect(validateLoopInput(base({ gateCommand: "x", gateBuiltin: "incident-sweep" }), opts)).toEqual({ error: expect.stringContaining("not both") });
});

test("gateBuiltin incident-sweep is a builtin gate", () => {
  expect(okDef(validateLoopInput(base({ gateBuiltin: "incident-sweep", prompt: "" }), opts)).gate).toEqual({ kind: "builtin", name: "incident-sweep" });
});

test("prompt is required unless the loop has a gate", () => {
  expect(validateLoopInput(base({ prompt: undefined }), opts)).toEqual({ error: "prompt is required unless the loop has a gate" });
  expect(validateLoopInput(base({ prompt: "  " }), opts)).toEqual({ error: "prompt is required unless the loop has a gate" });
});

test("a script-only input stores the true goal and one iteration", () => {
  const d = okDef(
    validateLoopInput(
      { name: "s", summary: "s", folder: "/home/p", triggerKind: "manual", gateCommand: "ls" } as LoopInput,
      opts,
    ),
  );
  expect(d.prompt).toBe("");
  expect(d.goal).toEqual({ kind: "command", command: ["true"] });
  expect(d.bounds.maxIterations).toBe(1);
});

test("at trigger: past refused, future stored", () => {
  const o = { ...opts, now: NOW };
  expect(validateLoopInput(base({ triggerKind: "at", atTime: "2026-11-05T00:00:00Z" }), o)).toEqual({ error: expect.stringContaining("future") });
  expect(validateLoopInput(base({ triggerKind: "at", atTime: "nonsense" }), o)).toEqual({ error: expect.stringContaining("atTime") });
  expect(validateLoopInput(base({ triggerKind: "at" }), o)).toEqual({ error: expect.stringContaining("atTime") });
  const d = okDef(validateLoopInput(base({ triggerKind: "at", atTime: "2026-11-07T00:00:00Z" }), o));
  expect(d.trigger).toEqual({ kind: "at", atMs: Date.parse("2026-11-07T00:00:00Z") });
});

test("caps are stored in bounds; bad ones refused", () => {
  const d = okDef(validateLoopInput(base({ maxTokens: 5000, dailyFires: 3, dailyTokens: 90000 }), opts));
  expect(d.bounds).toMatchObject({ maxTokens: 5000, dailyFires: 3, dailyTokens: 90000 });
  for (const k of ["maxTokens", "dailyFires", "dailyTokens"] as const) {
    expect(validateLoopInput(base({ [k]: 0 }), opts)).toEqual({ error: expect.stringContaining(k) });
    expect(validateLoopInput(base({ [k]: 1.5 }), opts)).toEqual({ error: expect.stringContaining(k) });
  }
});

test("observe, preamble, askOperator are copied only when set", () => {
  const plain = okDef(validateLoopInput(base(), opts));
  expect("observe" in plain || "preamble" in plain || "askOperator" in plain).toBe(false);
  const d = okDef(validateLoopInput(base({ observe: false, preamble: true, askOperator: true }), opts));
  expect(d).toMatchObject({ observe: false, preamble: true, askOperator: true });
  expect(validateLoopInput(base({ observe: "yes" as never }), opts)).toEqual({ error: expect.stringContaining("observe") });
});

test("review 5: a built-in gate together with a prompt is refused (a built-in's context is not a prompt section)", () => {
  expect(validateLoopInput(base({ gateBuiltin: "incident-sweep", prompt: "do it" }), opts)).toEqual({ error: expect.stringContaining("built-in gate") });
  expect(okDef(validateLoopInput(base({ gateCommand: "x", prompt: "do it" }), opts)).gate?.kind).toBe("command");
});

test("a custom loop with no goal timeout gets no timer; an explicit one is kept", () => {
  const r = validateLoopInput(base(), opts);
  expect("def" in r && "timeoutMs" in r.def.goal).toBe(false);
  const e = validateLoopInput(base({ goalTimeoutMs: 5000 }), opts);
  expect("def" in e && e.def.goal.timeoutMs).toBe(5000);
});

test("goalTimeoutMs above the largest timer delay is capped", () => {
  const e = validateLoopInput(base({ goalTimeoutMs: 9e15 }), opts);
  expect("def" in e && e.def.goal.timeoutMs).toBe(2_147_483_647);
});
