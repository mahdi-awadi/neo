import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_LOOPS_CFG, type LoopsCfg } from "../src/engine/loop-cfg";
import {
  preFire, finishFire, failFire, setLoopObserve, effectiveObserve, asFireStore, asLedger, dayKey, dayStart, OBSERVE_NOTE,
  type FireDeps,
} from "../src/engine/loop-fire";
import type { LoopDef } from "../src/engine/loops";
import type { LoopGate } from "../src/engine/loop-types";
import type { LoopOutcome } from "../src/engine/loop-runner";

const T0 = new Date(2026, 10, 6, 10, 0, 0).getTime();
const DAY = 86_400_000;
const FOLDER = join(mkdtempSync(join(tmpdir(), "loop-fire-")), "proj");
mkdirSync(FOLDER);
const loopOf = (o: Partial<LoopDef> & { gate?: LoopGate } = {}): LoopDef =>
  ({ name: "t", folder: FOLDER, prompt: "do it", goal: { kind: "command", command: "true" }, trigger: { kind: "manual" },
     bounds: { maxIterations: 3 }, ...o }) as unknown as LoopDef;
const sh = (s: string): LoopGate => ({ kind: "command", command: ["sh", "-c", s] });
function mk(over: Partial<LoopsCfg> = {}, at = { v: T0 }) {
  const ledger = openLedger(":memory:");
  const d: FireDeps = { loops: { ...DEFAULT_LOOPS_CFG, ...over }, store: asFireStore(ledger), ledger: asLedger(ledger), now: () => at.v };
  return { ledger, d, at };
}
const out = (o: Partial<LoopOutcome> = {}): LoopOutcome => ({ met: false, iterations: 1, reason: "max-iterations", lastDetail: "", spentUsd: 0, ...o });

test("duck-typing: a plain store is no fire store", () => {
  expect(asFireStore({ getLastRun() {}, setLastRun() {}, isEnabled() {}, setEnabled() {} })).toBeUndefined();
  expect(asLedger({})).toBeUndefined();
  expect(asFireStore(openLedger(":memory:"))).toBeDefined();
});

test("dayKey / dayStart are server-local", () => {
  expect(dayKey(T0)).toBe("2026-11-06");
  expect(dayStart(T0)).toBe(new Date(2026, 10, 6).getTime());
});

test("2.0.1.5 a gated scheduled fire: row gated, nothing to say", async () => {
  const { ledger, d } = mk();
  const p = await preFire(loopOf({ gate: sh("exit 1") }), "scheduled", d);
  expect(p.kind).toBe("skip");
  expect(p.kind === "skip" && p.notice).toBeUndefined();
  const row = ledger.lastLoopRun("t")!;
  expect(row.outcome).toBe("gated");
  expect(row.gate).toBe("skip");
  expect(row.mode).toBe("worker");
  expect(row.endedAt).toBeDefined();
});

test("2.0.2.1 a gate error twice in a day: one notice, two events; next day a notice", async () => {
  const { ledger, d, at } = mk();
  const l = loopOf({ gate: sh("echo bad >&2; exit 3") });
  const a = await preFire(l, "scheduled", d);
  const b = await preFire(l, "scheduled", d);
  expect(a.kind === "skip" && a.notice).toBe("🔁 t: gate error — gate: exit 3: bad");
  expect(b.kind === "skip" && b.notice).toBeUndefined();
  expect(ledger.listEvents({ kind: "loop_gate_error" }).length).toBe(1);
  expect(ledger.lastLoopRun("t")!.outcome).toBe("gate-error");
  expect(ledger.lastLoopRun("t")!.gate).toBe("error");
  at.v += DAY;
  const c = await preFire(l, "scheduled", d);
  expect(c.kind === "skip" && c.notice).toContain("gate error");
  const m = await preFire(l, "manual", d);
  expect(m.kind === "skip" && m.notice).toContain("gate error");
});

test("2.0.2.3 script-only: report word for word, row mode script, 0 tokens", async () => {
  const { ledger, d } = mk();
  const p = await preFire(loopOf({ prompt: "", gate: sh("printf 'line one\\nline two'") }), "scheduled", d);
  expect(p).toMatchObject({ kind: "done", report: "line one\nline two" });
  const row = ledger.lastLoopRun("t")!;
  expect(row.mode).toBe("script");
  expect(row.totalTokens).toBe(0);
  expect(row.outcome).toBe("done");
  expect(row.gate).toBe("fire");
});

test("2.0.2.3 a failing script alerts once per day", async () => {
  const { d, at } = mk();
  const l = loopOf({ prompt: "", gate: sh("echo oops >&2; exit 2") });
  const a = await preFire(l, "scheduled", d);
  const b = await preFire(l, "scheduled", d);
  expect(a.kind === "done" && a.alert).toBe("🔁 t: script failed — gate: exit 2: oops");
  expect(b.kind === "done" && b.alert).toBeUndefined();
  at.v += DAY;
  expect((await preFire(l, "scheduled", d) as { alert?: string }).alert).toContain("script failed");
});

test("a script that has nothing to do is a silent done", async () => {
  const { d } = mk();
  const p = await preFire(loopOf({ prompt: "", gate: sh("exit 1") }), "scheduled", d);
  expect(p).toMatchObject({ kind: "done" });
  expect((p as { report?: string; alert?: string }).report).toBeUndefined();
  expect((p as { report?: string; alert?: string }).alert).toBeUndefined();
});

test("2.0.3.3 a capped scheduled fire: row capped, one notice per day; manual still runs", async () => {
  const { ledger, d } = mk();
  const l = loopOf({ bounds: { maxIterations: 3, dailyFires: 1 } });
  const first = await preFire(l, "scheduled", d);
  expect(first.kind).toBe("worker");
  const a = await preFire(l, "scheduled", d);
  const b = await preFire(l, "scheduled", d);
  expect(a).toMatchObject({ kind: "skip", outcome: { reason: "stopped", lastDetail: "paused at the daily cap", met: false, iterations: 0, spentUsd: 0 } });
  expect(a.kind === "skip" && a.notice).toBe("🔁 t: paused at its daily cap (1 fires · 0 tokens) until tomorrow");
  expect(b.kind === "skip" && b.notice).toBeUndefined();
  expect(ledger.lastLoopRun("t")!.outcome).toBe("capped");
  expect(ledger.listEvents({ kind: "loop_cap_paused" }).length).toBe(1);
  const m = await preFire(l, "manual", d);
  expect(m.kind).toBe("worker");
});

test("a token cap caps too", async () => {
  const { ledger, d } = mk();
  const id = ledger.startLoopRun({ loop: "t", folder: FOLDER, how: "scheduled", mode: "worker", observe: false, startedAt: T0 - 1000, gate: "none" });
  ledger.endLoopRun(id, { endedAt: T0 - 500, outcome: "max-iterations", tokens: { input: 600, output: 0, cacheRead: 0, cacheCreation: 0 } });
  const p = await preFire(loopOf({ bounds: { maxIterations: 3, dailyTokens: 500 } }), "scheduled", d);
  expect(p.kind).toBe("skip");
});

test("loops.dailyTokenCaps (2.14): a config cap pauses a loop whose definition has none", async () => {
  const { ledger, d } = mk({ dailyTokenCaps: { t: 500 } });
  const id = ledger.startLoopRun({ loop: "t", folder: FOLDER, how: "scheduled", mode: "worker", observe: false, startedAt: T0 - 1000, gate: "none" });
  ledger.endLoopRun(id, { endedAt: T0 - 500, outcome: "max-iterations", tokens: { input: 600, output: 0, cacheRead: 0, cacheCreation: 0 } });
  const p = await preFire(loopOf(), "scheduled", d);
  expect(p.kind).toBe("skip");
  expect(p.kind === "skip" && p.notice).toBe("🔁 t: paused at its daily cap (1 fires · 600 tokens) until tomorrow");
  expect(ledger.lastLoopRun("t")!.outcome).toBe("capped");
  // Another loop's cap does not touch this one; a manual fire still runs.
  expect((await preFire(loopOf({ name: "other" }), "scheduled", d)).kind).toBe("worker");
  expect((await preFire(loopOf(), "manual", d)).kind).toBe("worker");
});

test("loops.dailyTokenCaps (2.14): the lower of the definition cap and the config cap wins", async () => {
  const spent = (ledger: ReturnType<typeof mk>["ledger"]) => {
    const id = ledger.startLoopRun({ loop: "t", folder: FOLDER, how: "scheduled", mode: "worker", observe: false, startedAt: T0 - 1000, gate: "none" });
    ledger.endLoopRun(id, { endedAt: T0 - 500, outcome: "max-iterations", tokens: { input: 600, output: 0, cacheRead: 0, cacheCreation: 0 } });
  };
  const a = mk({ dailyTokenCaps: { t: 10_000 } });
  spent(a.ledger);
  expect((await preFire(loopOf({ bounds: { maxIterations: 3, dailyTokens: 500 } }), "scheduled", a.d)).kind).toBe("skip");
  const b = mk({ dailyTokenCaps: { t: 500 } });
  spent(b.ledger);
  expect((await preFire(loopOf({ bounds: { maxIterations: 3, dailyTokens: 10_000 } }), "scheduled", b.d)).kind).toBe("skip");
  const c = mk({ dailyTokenCaps: {} });
  spent(c.ledger);
  expect((await preFire(loopOf(), "scheduled", c.d)).kind).toBe("worker");
});

test("worker plan: no gate, row started with gate none; the gate context joins the prompt", async () => {
  const { ledger, d } = mk();
  const p = await preFire(loopOf(), "scheduled", d);
  expect(p).toMatchObject({ kind: "worker", observe: false, readOnly: false });
  expect(ledger.lastLoopRun("t")!.gate).toBe("none");
  const g = await preFire(loopOf({ gate: sh("echo 3 new") }), "scheduled", d);
  expect(g.kind === "worker" && g.loop.prompt).toBe("do it\n\n## Gate output (what changed)\n3 new");
  expect(ledger.lastLoopRun("t")!.gate).toBe("fire");
});

test("2.0.5.3 quiet counter reaches the alert, then resets; text or a met goal resets", async () => {
  const { ledger, d } = mk({ quietAlertAfter: 2 });
  const l = loopOf();
  const run = async (end: { outcome: LoopOutcome; delivered: boolean }) => {
    const p = await preFire(l, "scheduled", d);
    if (p.kind !== "worker") throw new Error("expected worker");
    return finishFire(l, p, end, d);
  };
  expect((await run({ outcome: out(), delivered: false })).alert).toBeUndefined();
  expect(ledger.quietRuns("t")).toBe(1);
  const a = await run({ outcome: out({ tokens: { input: 5, output: 5, cacheRead: 0, cacheCreation: 0 } }), delivered: false });
  expect(a.alert).toContain("🔁 t: 2 fires produced nothing and never met the goal");
  expect(a.alert).toContain("/loop t off");
  expect(ledger.quietRuns("t")).toBe(0);
  expect(ledger.listEvents({ kind: "loop_quiet_alert" }).length).toBe(1);
  await run({ outcome: out(), delivered: false });
  await run({ outcome: out(), delivered: true });
  expect(ledger.quietRuns("t")).toBe(0);
  await run({ outcome: out(), delivered: false });
  await run({ outcome: out({ met: true, reason: "goal-met" }), delivered: false });
  expect(ledger.quietRuns("t")).toBe(0);
});

test("finishFire ends the row with outcome, tokens, cost, denials, output", async () => {
  const { ledger, d } = mk();
  const l = loopOf();
  const p = await preFire(l, "scheduled", d);
  if (p.kind !== "worker") throw new Error("x");
  finishFire(l, p, { outcome: out({ spentUsd: 0.5, iterations: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheCreation: 0 }, denials: { Bash: 1 } }), delivered: true }, d);
  const row = ledger.lastLoopRun("t")!;
  expect(row).toMatchObject({ outcome: "max-iterations", iterations: 2, totalTokens: 15, costUsd: 0.5, output: true, denials: { Bash: 1 } });
});

test("2.0.6.1 denials line: order by count then name; only with reportDenials", async () => {
  const on = mk({ reportDenials: true });
  const l = loopOf();
  const p = await preFire(l, "scheduled", on.d);
  if (p.kind !== "worker") throw new Error("x");
  const r = finishFire(l, p, { outcome: out({ denials: { WebFetch: 1, Bash: 2, Agent: 1 } }), delivered: true }, on.d);
  expect(r.denialsLine).toBe("#proj loop t: 4 actions were denied (Bash ×2, Agent, WebFetch)");
  const off = mk();
  const q = await preFire(l, "scheduled", off.d);
  if (q.kind !== "worker") throw new Error("x");
  expect(finishFire(l, q, { outcome: out({ denials: { Bash: 1 } }), delivered: true }, off.d).denialsLine).toBeUndefined();
});

test("2.0.8.2 an observed worker plan: note first, one iteration, read-only, and a loop_observing item", async () => {
  const { ledger, d } = mk();
  const l = loopOf({ observe: true, gate: sh("echo ctx") });
  const p = await preFire(l, "scheduled", d);
  if (p.kind !== "worker") throw new Error("x");
  expect(p.observe).toBe(true);
  expect(p.readOnly).toBe(true);
  expect(p.loop.bounds.maxIterations).toBe(1);
  expect(p.loop.prompt.startsWith(OBSERVE_NOTE + "\n\ndo it")).toBe(true);
  expect(p.loop.prompt.endsWith("## Gate output (what changed)\nctx")).toBe(true);
  expect(ledger.lastLoopRun("t")!.observe).toBe(true);
  finishFire(l, p, { outcome: out(), delivered: true }, d);
  const rows = ledger.attentionRows("proj", "loop");
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({ kind: "loop_observing", key: "t", severity: "normal", facts: { loop: "t" } });
});

test("2.0.8.3 an observed script plan does not call run; the override turns observe off and resolves the item", async () => {
  const { ledger, d, at } = mk();
  let calls = 0;
  const run = (async () => { calls++; return { exit: 0, stdout: "x", stderr: "", timedOut: false }; }) as unknown as FireDeps["run"];
  const l = loopOf({ prompt: "", observe: true, gate: { kind: "command", command: ["rm", "-rf", "x"] } });
  const p = await preFire(l, "scheduled", { ...d, run });
  expect(calls).toBe(0);
  expect(p).toMatchObject({ kind: "done", report: "🔎 observe · would run: rm -rf x" });
  expect(ledger.lastLoopRun("t")!.gate).toBe("not_run");

  const w = loopOf({ observe: true });
  const wp = await preFire(w, "scheduled", d);
  if (wp.kind !== "worker") throw new Error("x");
  finishFire(w, wp, { outcome: out(), delivered: true }, d);
  expect(effectiveObserve(w, d.store)).toBe(true);
  setLoopObserve({ store: d.store!, ledger: ledger, now: at.v }, w, false, "operator");
  expect(effectiveObserve(w, d.store)).toBe(false);
  expect(ledger.attentionRows("proj", "loop")[0]!.resolvedAt).toBeDefined();
  expect(ledger.listEvents({ kind: "loop_observe_off" })[0]!.data).toMatchObject({ loop: "t", by: "operator" });
  setLoopObserve({ store: d.store!, ledger, now: at.v }, w, true, "operator");
  expect(ledger.listEvents({ kind: "loop_observe_on" }).length).toBe(1);
  expect(effectiveObserve(w, d.store)).toBe(true);
});

test("builtin mode: row mode builtin", async () => {
  const { ledger, d } = mk();
  const p = await preFire(loopOf({ prompt: "", gate: { kind: "builtin", name: "open-decisions" } }), "scheduled", d);
  expect(p.kind).toBe("done");
  expect(ledger.lastLoopRun("t")!.mode).toBe("builtin");
});

test("failFire ends the row with outcome error and the message", async () => {
  const { ledger, d } = mk();
  const l = loopOf();
  const p = await preFire(l, "scheduled", d);
  if (p.kind !== "worker") throw new Error("x");
  failFire(l, p, new Error("boom"), d);
  expect(ledger.lastLoopRun("t")).toMatchObject({ outcome: "error", detail: "boom" });
});

test("no store: plans without rows, observe from the definition only", async () => {
  const d: FireDeps = { loops: DEFAULT_LOOPS_CFG, now: () => T0 };
  const p = await preFire(loopOf({ observe: true }), "scheduled", d);
  expect(p).toMatchObject({ kind: "worker", observe: true, readOnly: true });
  expect((p as { runId?: number }).runId).toBeUndefined();
  const g = await preFire(loopOf({ gate: sh("exit 1") }), "scheduled", d);
  expect(g.kind).toBe("skip");
  if (p.kind === "worker") expect(finishFire(loopOf(), p, { outcome: out(), delivered: false }, d)).toEqual({});
});

test("review 4: loop_gate_error and loop_cap_paused events are recorded once per loop per day", async () => {
  const { ledger, d, at } = mk();
  const g = loopOf({ gate: sh("echo bad >&2; exit 3") });
  await preFire(g, "scheduled", d);
  await preFire(g, "scheduled", d);
  expect(ledger.listEvents({ kind: "loop_gate_error" }).length).toBe(1);
  const c = loopOf({ name: "c", bounds: { maxIterations: 3, dailyFires: 1 } });
  await preFire(c, "scheduled", d);
  await preFire(c, "scheduled", d);
  await preFire(c, "scheduled", d);
  expect(ledger.listEvents({ kind: "loop_cap_paused" }).length).toBe(1);
  at.v += DAY;
  await preFire(g, "scheduled", d);
  expect(ledger.listEvents({ kind: "loop_gate_error" }).length).toBe(2);
});
