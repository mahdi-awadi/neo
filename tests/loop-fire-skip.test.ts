import { test, expect, mock, afterAll } from "bun:test";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";

// A built-in sweep gate that answers "paused at the daily cap" (its own cap), then a plain "nothing to do".
let detail = "paused at the daily cap";
// bun keeps a module mock for the whole test process: keep the real module and put it back after this file, so
// the files that run after it (pr-reactions, deps-loop) get the real runGate.
const realGate = { ...(await import("../src/engine/loop-gate")) };
afterAll(() => { mock.module("../src/engine/loop-gate", () => realGate); });
mock.module("../src/engine/loop-gate", () => ({
  runGate: async () => ({ fire: false, detail }),
  gateSection: (c: string) => c,
}));
const { preFire, asFireStore, asLedger } = await import("../src/engine/loop-fire");

const T0 = new Date(2026, 10, 6, 10, 0, 0).getTime();
const DAY = 86_400_000;
const loop = { name: "sweep", folder: "/tmp/p", prompt: "", goal: { kind: "command", command: "true" }, trigger: { kind: "manual" },
  bounds: { maxIterations: 1 }, gate: { kind: "builtin", name: "incident-sweep" } } as never;
function mk() {
  const ledger = openLedger(":memory:");
  const at = { v: T0 };
  return { at, d: { loops: DEFAULT_LOOPS_CFG, store: asFireStore(ledger), ledger: asLedger(ledger), now: () => at.v } };
}

test("review 3: the sweep's 'paused at the daily cap' reaches the operator once a day", async () => {
  const { d, at } = mk();
  detail = "paused at the daily cap";
  const a = await preFire(loop, "scheduled", d);
  const b = await preFire(loop, "scheduled", d);
  expect(a.kind === "skip" && a.notice).toBe("🔁 sweep: paused at the daily cap");
  expect(b.kind === "skip" ? b.notice : undefined).toBeUndefined();
  at.v += DAY;
  const c = await preFire(loop, "scheduled", d);
  expect(c.kind === "skip" && c.notice).toContain("paused at the daily cap");
});

test("review 3: any other scheduled skip stays silent; a manual fire with nothing to do says why", async () => {
  const { d } = mk();
  detail = "no incident to queue";
  const s = await preFire(loop, "scheduled", d);
  expect(s.kind === "done" && s.report).toBeUndefined();
  expect((s as { notice?: string }).notice).toBeUndefined();
  const m = await preFire(loop, "manual", d);
  expect(m.kind).toBe("skip");
  expect(m.kind === "skip" && m.outcome.lastDetail).toBe("no incident to queue");
});
