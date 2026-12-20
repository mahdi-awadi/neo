// WCCA W7 T26 (ADR-0100, spec §9.6, M.7): memory health items. The engine producer checks the index for each
// tracked repository: over the load limit -> one `memory_over_limit` (needs you); near -> one `memory_near_limit`
// (housekeeping); back to ok -> resolved. The `tidy` tap writes the request and fires the loop.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { listOpen } from "../src/engine/attention";
import { engineDrafts, runEngineProducer, readAttentionCfg, ENGINE_KINDS, MEMORY_KINDS, type EngineProducerDeps } from "../src/engine/producers/engine";
import { attentionClass, CLASSED_KINDS } from "../src/engine/needs-you";
import { applyAttentionAction, attentionActions, attentionLabel } from "../src/engine/attention-actions";
import { explainAttention, whyEn } from "../src/engine/attention-explain";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import { MEMORY_TIDY_REQUEST_KEY } from "../src/engine/producers/engine";
import { nodeNoteFs } from "../src/engine/memory-dir";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const T0 = 1_000 * 3_600_000;
const H = 3_600_000;

function rig(indexLines: number, over: Partial<typeof AUTO_MEMORY_DEFAULTS> = {}) {
  const root = mkdtempSync(join(tmpdir(), "mem-health-"));
  const dir = join(root, "memory");
  mkdirSync(dir, { recursive: true });
  const write = (n: number) => writeFileSync(join(dir, "MEMORY.md"), Array.from({ length: n }, (_, i) => `- [n${i}](n${i}.md) - note ${i}`).join("\n") + "\n");
  write(indexLines);
  const ledger = openLedger(":memory:");
  const deps: EngineProducerDeps = {
    ledger, registry: createRegistry(),
    cfg: { ...readAttentionCfg(undefined), approvalRemindMs: 30 * 60_000, companyFolder: "/home/neo/agent" },
    memory: { cfg: { ...AUTO_MEMORY_DEFAULTS, indexMaxLines: 10, ...over }, targets: () => [{ project: "gold", folder: "/home/gold", memoryDir: dir }, { project: "nomem", folder: "/home/nomem" }] },
  };
  return { ledger, deps, write, done: () => rmSync(root, { recursive: true, force: true }) };
}
const memItems = (l: ReturnType<typeof openLedger>) => listOpen(l, { now: T0 }).filter((r) => r.kind.startsWith("memory_"));

test("the heartbeat checks index limits without enumerating or reading individual memory notes", () => {
  const r = rig(14);
  const reads: string[] = [];
  let walks = 0;
  r.deps.memory!.fs = {
    ...nodeNoteFs,
    list: () => { walks++; return []; },
    read: (path, limit) => { reads.push(path); return nodeNoteFs.read(path, limit); },
  };
  try {
    const item = engineDrafts(r.deps, T0).find(x => x.kind === "memory_over_limit");
    expect(item?.facts).toMatchObject({ lines: 14, maxLines: 10, notLoaded: 4 });
    expect(reads).toEqual([join(r.deps.memory!.targets()[0]!.memoryDir!, "MEMORY.md")]);
    expect(walks).toBe(0);
  } finally { r.done(); }
});

test("M.7 over the limit -> one memory_over_limit (needs you) naming the project, sizes and the lines not loaded", () => {
  const r = rig(14);
  const d = engineDrafts(r.deps, T0).filter((x) => x.kind.startsWith("memory_"));
  expect(d.length).toBe(1);
  expect(d[0]).toMatchObject({ kind: "memory_over_limit", key: "gold", project: "gold", folder: "/home/gold", source: "engine" });
  expect(d[0]!.facts).toMatchObject({ project: "gold", lines: 14, maxLines: 10, notLoaded: 4 });
  expect(d[0]!.title).toContain("gold");
  expect(d[0]!.title).toContain("4");
  expect(attentionClass("memory_over_limit")).toBe("needs_you");
  r.done();
});

test("M.7 near the limit -> one memory_near_limit (housekeeping); ok -> none", () => {
  const near = rig(9);
  expect(engineDrafts(near.deps, T0).filter((x) => x.kind.startsWith("memory_")).map((x) => x.kind)).toEqual(["memory_near_limit"]);
  expect(attentionClass("memory_near_limit")).toBe("housekeeping");
  near.done();
  const ok = rig(3);
  expect(engineDrafts(ok.deps, T0).filter((x) => x.kind.startsWith("memory_"))).toEqual([]);
  ok.done();
});

test("M.7 back to ok -> resolved; over then near swaps the kind; one item per project across runs", () => {
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  runEngineProducer(r.deps, T0 + H);
  expect(memItems(r.ledger).map((x) => x.kind)).toEqual(["memory_over_limit"]);
  r.write(9);
  runEngineProducer(r.deps, T0 + 2 * H);
  expect(memItems(r.ledger).map((x) => x.kind)).toEqual(["memory_near_limit"]);
  r.write(2);
  runEngineProducer(r.deps, T0 + 3 * H);
  expect(memItems(r.ledger)).toEqual([]);
  r.done();
});

test("M.7 health off, or no memory deps -> no items and nothing live is resolved by mistake when the targets throw", () => {
  const off = rig(14, { health: false });
  expect(engineDrafts(off.deps, T0).filter((x) => x.kind.startsWith("memory_"))).toEqual([]);
  off.done();
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  r.deps.memory!.targets = () => { throw new Error("scan failed"); };
  runEngineProducer(r.deps, T0 + H);
  expect(memItems(r.ledger).length).toBe(1); // a failed read keeps the live row
  r.done();
});

test("memory kinds are their own list, classed, and offer tidy, snooze, dismiss (no todo)", () => {
  expect([...MEMORY_KINDS]).toEqual(["memory_over_limit", "memory_near_limit"]);
  for (const k of MEMORY_KINDS) {
    expect(CLASSED_KINDS.has(k)).toBe(true);
    expect((ENGINE_KINDS as readonly string[]).includes(k)).toBe(false);
    expect(attentionActions({ kind: k })).toEqual(["tidy", "snooze", "dismiss"]);
  }
  expect(attentionLabel("tidy", 24)).toBe("tidy");
});

test("M.7 the tidy tap writes the request (ledger meta) and fires the loop; a refusal on another kind", async () => {
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  const [row] = memItems(r.ledger);
  const fired: string[] = [];
  const deps = { ledger: r.ledger, snoozeMs: 24 * H, memoryTidy: { fire: async () => { fired.push("x"); } } };
  const res = await applyAttentionAction(deps, row!.id, "tidy", T0 + 5);
  expect(res.ok).toBe(true);
  expect(fired).toEqual(["x"]);
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toEqual({ project: "gold", at: T0 + 5 });
  r.done();
});

test("M.7 a tidy tap while a tidy fire runs says so, and the request stays written", async () => {
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  const [row] = memItems(r.ledger);
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, memoryTidy: { fire: async () => "running" as const } }, row!.id, "tidy", T0 + 7);
  expect(res.ok).toBe(true);
  expect(res.text).toContain("already running");
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)?.value).toEqual({ project: "gold", at: T0 + 7 });
  r.done();
});

test("M.7 the tidy tap with no fire hook still records the request and says it waits; a failing hook is the answer, not a throw", async () => {
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  const [row] = memItems(r.ledger);
  const noHook = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H }, row!.id, "tidy", T0);
  expect(noHook.ok).toBe(true);
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeDefined();
  const bad = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H, memoryTidy: { fire: async () => { throw new Error("boom"); } } }, row!.id, "tidy", T0);
  expect(bad.ok).toBe(false);
  expect(bad.text).toContain("boom");
  r.done();
});

test("the item explains itself: a badge, a complete reason in English, and the same keys in the AR and EN catalogues", () => {
  const r = rig(14);
  runEngineProducer(r.deps, T0);
  const [row] = memItems(r.ledger);
  const e = explainAttention(row!);
  expect(e.badge).toBe("memory_over_limit");
  expect(whyEn(e, T0)).toContain("gold");
  expect(whyEn(e, T0)).not.toContain("?");
  for (const k of MEMORY_KINDS) {
    for (const part of ["kind", "why", "next"] as const) {
      const a = (ar.att as unknown as Record<string, Record<string, string>>)[part]![k];
      const b = (en.att as unknown as Record<string, Record<string, string>>)[part]![k];
      expect(a, `ar ${part} ${k}`).toBeTruthy();
      expect(b, `en ${part} ${k}`).toBeTruthy();
      expect(a).not.toBe(b);
      expect([...a!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()).toEqual([...b!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort());
    }
  }
  r.done();
});

test("the tidy tap refuses an item of another kind and writes no request", async () => {
  const r = rig(3);
  const { reconcile } = await import("../src/engine/attention");
  reconcile(r.ledger, "git", "gold", [{ project: "gold", folder: "/home/gold", source: "git", kind: "unpushed", key: "main", title: "t", severity: "normal" }], T0);
  const row = listOpen(r.ledger, { now: T0 }).find((x) => x.kind === "unpushed")!;
  const res = await applyAttentionAction({ ledger: r.ledger, snoozeMs: H }, row.id, "tidy", T0);
  expect(res.ok).toBe(false);
  expect(r.ledger.getMeta(MEMORY_TIDY_REQUEST_KEY)).toBeUndefined();
  r.done();
});
