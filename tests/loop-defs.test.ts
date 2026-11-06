import { test, expect } from "bun:test";
import { openLedger } from "../src/engine/ledger";

test("ledger stores, lists, and deletes loop defs", () => {
  const l = openLedger(":memory:");
  expect(l.listLoopDefs()).toEqual([]);
  l.saveLoopDef("nightly-fmt", '{"name":"nightly-fmt"}');
  l.saveLoopDef("tidy", '{"name":"tidy"}');
  const names = l.listLoopDefs().map((r) => r.name).sort();
  expect(names).toEqual(["nightly-fmt", "tidy"]);
  l.deleteLoopDef("tidy");
  expect(l.listLoopDefs().map((r) => r.name)).toEqual(["nightly-fmt"]);
});

test("saveLoopDef upserts by name", () => {
  const l = openLedger(":memory:");
  l.saveLoopDef("x", '{"v":1}');
  l.saveLoopDef("x", '{"v":2}');
  expect(l.listLoopDefs()).toEqual([{ name: "x", json: '{"v":2}' }]);
});

test("deleteLoopDef also clears the loop_state row", () => {
  const l = openLedger(":memory:");
  l.saveLoopDef("x", "{}");
  l.setEnabled("x", true);
  l.setLastRun("x", 123);
  l.deleteLoopDef("x");
  expect(l.isEnabled("x")).toBeUndefined();
  expect(l.getLastRun("x")).toBeUndefined();
});

// ---- W2 T8: createLoop / updateLoop / listLoops / formatLoops ----
import { createLoop, updateLoop, listLoops, isScriptOnly, effectiveLoops, matchLoop, type LoopDefStore } from "../src/engine/loops";
import type { LoopInput } from "../src/engine/loop-validate";

function memStore(): LoopDefStore {
  const m = new Map<string, string>();
  return {
    listLoopDefs: () => [...m].map(([name, json]) => ({ name, json })),
    saveLoopDef: (n, j) => void m.set(n, j),
    deleteLoopDef: (n) => void m.delete(n),
    isEnabled: () => undefined,
  } as LoopDefStore;
}
const inp = (over: Partial<LoopInput> = {}): LoopInput => ({
  name: "t8-loop",
  summary: "s",
  folder: "/home/neo",
  prompt: "p",
  goalKind: "command",
  goalCommand: "true",
  triggerKind: "manual",
  maxIterations: 2,
  ...over,
});

test("T8 createLoop stores observe: true by default, false by option or input", () => {
  const a = createLoop(inp({ name: "a1" }), memStore());
  expect(a.ok && a.def.observe).toBe(true);
  const b = createLoop(inp({ name: "b1" }), memStore(), undefined, { observeDefault: false });
  expect(b.ok && b.def.observe).toBe(false);
  const c = createLoop(inp({ name: "c1", observe: false }), memStore());
  expect(c.ok && c.def.observe).toBe(false);
});

test("T8 createLoop refuses an at time in the past using opts.now", () => {
  const r = createLoop(inp({ triggerKind: "at", atTime: "2026-01-01T00:00:00Z" }), memStore(), undefined, { now: Date.parse("2026-06-01T00:00:00Z") });
  expect(r.ok).toBe(false);
  const ok = createLoop(inp({ triggerKind: "at", atTime: "2026-12-01T00:00:00Z" }), memStore(), undefined, { now: Date.parse("2026-06-01T00:00:00Z") });
  expect(ok.ok).toBe(true);
});

test("T8 updateLoop keeps the stored observe unless the input sets it", () => {
  const s = memStore();
  createLoop(inp({ name: "u1" }), s);
  const kept = updateLoop("u1", inp({ summary: "new" }), s);
  expect(kept.ok && kept.def.observe).toBe(true);
  const changed = updateLoop("u1", inp({ observe: false }), s);
  expect(changed.ok && changed.def.observe).toBe(false);
});

test("T8 a script-only def round-trips through the store", () => {
  const s = memStore();
  const r = createLoop({ name: "so", summary: "s", folder: "/home/neo", triggerKind: "manual", gateCommand: "ls" } as LoopInput, s);
  expect(r.ok).toBe(true);
  const d = matchLoop("so", s)!;
  expect(d.prompt).toBe("");
  expect(isScriptOnly(d)).toBe(true);
  expect(isScriptOnly({ prompt: "x", gate: d.gate })).toBe(false);
  expect(isScriptOnly({ prompt: "", gate: undefined })).toBe(false);
  expect(effectiveLoops(s).some((l) => l.name === "so")).toBe(true);
});

test("T8 listLoops rows: built-ins observe false; custom flags; lastFire from a store that has it", () => {
  const s = memStore();
  createLoop({ name: "so2", summary: "s", folder: "/home/neo", triggerKind: "manual", gateCommand: "ls" } as LoopInput, s);
  const rows = listLoops(s as never);
  const green = rows.find((r) => r.name === "green")!;
  expect(green.observe).toBe(false);
  expect(green.scriptOnly).toBe(false);
  expect(green.lastFire).toBeUndefined();
  const so = rows.find((r) => r.name === "so2")!;
  expect(so.observe).toBe(true);
  expect(so.scriptOnly).toBe(true);

  const withRuns = {
    ...s,
    isEnabled: () => undefined,
    lastLoopRun: (n: string) => (n === "so2" ? { startedAt: 1000, outcome: "done", totalTokens: 7 } : undefined),
    getObserve: (n: string) => (n === "so2" ? false : undefined),
  };
  const r2 = listLoops(withRuns as never).find((r) => r.name === "so2")!;
  expect(r2.lastFire).toEqual({ at: 1000, outcome: "done", tokens: 7 });
  expect(r2.observe).toBe(false); // the loop_state override wins
});

test("T8 formatLoops marks observe and script loops", async () => {
  const { handleLoop } = await import("../src/engine/loops");
  const s = memStore();
  createLoop({ name: "so3", summary: "s", folder: "/home/neo", triggerKind: "manual", gateCommand: "ls" } as LoopInput, s);
  createLoop(inp({ name: "wk3" }), s, undefined, { observeDefault: false });
  const out: string[] = [];
  handleLoop("/loop", 1, { reply: (_c, t) => void out.push(t), store: s as never });
  const lines = out[0].split("\n");
  expect(lines.find((l) => l.startsWith("/loop so3"))).toContain(" · observe · script");
  expect(lines.find((l) => l.startsWith("/loop wk3"))).not.toContain("observe");
  expect(lines.find((l) => l.startsWith("/loop green"))).not.toContain("script");
});

test("review 7: isScriptOnly lives in the leaf loop-types and loops re-exports it; loop-fire has no runtime import of loops", async () => {
  const types = await import("../src/engine/loop-types");
  const loops = await import("../src/engine/loops");
  expect(loops.isScriptOnly).toBe(types.isScriptOnly);
  expect(types.isScriptOnly({ prompt: " ", gate: { kind: "builtin", name: "incident-sweep" } })).toBe(true);
  expect(types.isScriptOnly({ prompt: "x", gate: { kind: "builtin", name: "incident-sweep" } })).toBe(false);
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/engine/loop-fire.ts", import.meta.url), "utf-8");
  expect(src).not.toMatch(/^import \{[^}]*\bisScriptOnly\b[^}]*\} from "\.\/loops"/m);
  expect(src).not.toMatch(/^import (?!type)[^\n]*from "\.\/loops"/m);
  expect(src).not.toContain("const totalOf");
});
