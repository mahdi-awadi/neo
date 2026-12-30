import { test, expect } from "bun:test";
import { decideWorkerTransition, type WorkerSelection } from "../src/engine/context-policy";
const old: WorkerSelection = { provider: "subscription", model: "claude-opus-4-6", effort: "high", contextTokens: 1000000 };
const target: WorkerSelection = { provider: "subscription", model: "claude-sonnet-4-6", effort: "medium", contextTokens: 200000 };
const input = { previous: old, target, active: false, safe: true, canResumeOldForHandoff: true };
test("250k warm context must hand off below old 40% ratio", () => expect(decideWorkerTransition({ ...input, measuredContextTokens: 250000 })).toEqual({ kind: "handoff", reason: "context-downgrade" }));
test("missing count on recorded downgrade requires continuity", () => expect(decideWorkerTransition(input)).toEqual({ kind: "handoff", reason: "context-downgrade" }));
test("dirty and active transitions wait", () => {
 expect(decideWorkerTransition({ ...input, safe: false })).toEqual({ kind: "wait", reason: "unsafe" });
 expect(decideWorkerTransition({ ...input, active: true })).toEqual({ kind: "wait", reason: "active" });
});
test("oversized legacy cannot mint authority", () => expect(decideWorkerTransition({ ...input, previous: undefined, measuredContextTokens: 250000, canResumeOldForHandoff: false })).toEqual({ kind: "wait", reason: "legacy-context" }));
test("effort-only and equivalent pinned IDs keep", () => {
 expect(decideWorkerTransition({ ...input, target: { ...old, effort: "max" } })).toEqual({ kind: "keep" });
 expect(decideWorkerTransition({ ...input, target: { ...old, model: "claude-opus-4-6[1m]" } })).toEqual({ kind: "keep" });
});
test("native Codex is outside Claude transition defaults", () => expect(decideWorkerTransition({ ...input, target: { ...target, provider: "codex" }, measuredContextTokens: 250000 })).toEqual({ kind: "keep" }));

import { runHandoff, handoffContextDeps, recordSessionContextLaunch, type ContextPolicyCfg } from "../src/engine/context-policy";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
const policy: ContextPolicyCfg = { sweetSpotPct: .4, checkpointPct: .6, emergencyPct: .9, handoffNoteMaxChars: 20000, handoffOrientationMaxSteps: 70, maxTurns: 200, maxAgeMs: 1e12, handoffTimeoutMs: 100, staleResumePct: .35, cacheTtlFallbackMs: 3600000, cacheTtlMinObservations: 5 };
test("required transition cannot clear original session after note failure", async () => {
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const s = registry.add({ id: "prior", source: "neo", folder: "/tmp/neo-transition-note-failure", task: "owned work", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "original");
  await runHandoff(s, policy, { registry, ledger, requireContinuity: true, run: async () => ({ ok: false, sessionId: "original", summary: "could not write note", costUsd: 0 }) });
  expect(registry.get(s.id)?.sdkSessionId).toBe("original");
  expect(ledger.pendingHandoff(s.order.folder)).toBeUndefined();
});
test("warm note keeps the trusted original model, effort, and same-session big cap", () => {
  const ledger = openLedger(":memory:");
  recordSessionContextLaunch(ledger, { sdkSessionId: "same", ...old, orderSize: "big" });
  expect(handoffContextDeps(ledger, "same")).toEqual({ model: old.model, effort: old.effort, contextTokens: 1000000, orderSize: "big" });
  expect(handoffContextDeps(ledger, "other")).toEqual({ contextTokens: 200000, orderSize: undefined });
});

for (const measuredContextTokens of [undefined, NaN, -1, Infinity]) test(`legacy session without usable measurement holds (${measuredContextTokens})`, () => {
  expect(decideWorkerTransition({ ...input, previous: undefined, measuredContextTokens, canResumeOldForHandoff: false })).toEqual({ kind: "wait", reason: "legacy-context" });
});

import { sessionWorkerSelection, setNeoNotesDir, neoNotePath, HANDOFF_SECTIONS } from "../src/engine/context-policy";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
test("trusted launch metadata preserves xhigh and rejects malformed big authority", () => {
  const ledger = openLedger(":memory:");
  recordSessionContextLaunch(ledger, { sdkSessionId: "xhigh", ...old, orderSize: "big", effort: "xhigh" });
  expect(sessionWorkerSelection(ledger, "xhigh")?.effort).toBe("xhigh");
  for (const value of [ { ...old, orderSize: "ordinary" }, { ...old }, { ...old, orderSize: "big", provider: "bogus" }, { ...old, orderSize: "big", effort: "bogus" } ]) {
    ledger.setMeta("worker-context-launch:bad", value, 0);
    expect(sessionWorkerSelection(ledger, "bad")).toBeUndefined();
  }
});

test("strict transition retains original ID when a complete reply cannot persist its canonical note", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-transition-write-fault-"));
  const previousRoot = dirname(neoNotePath("restore"));
  const blocker = join(root, "a-file");
  writeFileSync(blocker, "blocks directory creation");
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const s = registry.add({ id: "persist-prior", source: "neo", folder: join(root, "project"), task: "owned work", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "original-persist");
  ledger.recordOrder(s.order);
  ledger.recordSession(s.order.id, "original-persist");
  const note = HANDOFF_SECTIONS.map((section) => `## ${section}\nworker facts`).join("\n\n");
  try {
    setNeoNotesDir(join(blocker, "nested"));
    await runHandoff(s, policy, { registry, ledger, requireContinuity: true, run: async () => ({ ok: true, sessionId: "original-persist", summary: note, costUsd: 0 }) });
    expect(registry.get(s.id)?.sdkSessionId).toBe("original-persist");
    expect(ledger.lastSessionFor(s.order.folder, 1)).toBe("original-persist");
    expect(ledger.pendingHandoff(s.order.folder)).toBeUndefined();
  } finally { setNeoNotesDir(previousRoot); }
});

// Sessions launched before 1697c9a have no launch record. A measured context above 200k proves a
// 1M launch, so the engine records that fact once and the safe handoff can resume the session.
import { legacyAwareWorkerSelection } from "../src/engine/context-policy";
test("an old-build session measured above 200k is recorded as a 1M launch, once", () => {
  const ledger = openLedger(":memory:");
  expect(legacyAwareWorkerSelection(ledger, "old", 250000, target)).toMatchObject({ provider: "subscription", contextTokens: 1000000 });
  expect(handoffContextDeps(ledger, "old")).toMatchObject({ orderSize: "big", contextTokens: 1000000 });
  recordSessionContextLaunch(ledger, { sdkSessionId: "known", ...target, orderSize: "standard" });
  expect(legacyAwareWorkerSelection(ledger, "known", 250000, target)).toEqual(sessionWorkerSelection(ledger, "known"));
});
for (const measured of [undefined, NaN, 199999]) test(`an old-build session is not inferred without proof (${measured})`, () => {
  const ledger = openLedger(":memory:");
  expect(legacyAwareWorkerSelection(ledger, "old", measured, target)).toBeUndefined();
  expect(sessionWorkerSelection(ledger, "old")).toBeUndefined();
});
test("no inference for a Codex target", () => {
  const ledger = openLedger(":memory:");
  expect(legacyAwareWorkerSelection(ledger, "old", 250000, { ...target, provider: "codex" })).toBeUndefined();
});

test("keeping a worker or waiting for it to finish does not need a repository scan", () => {
  let checks = 0;
  const safe = () => { checks++; return false; };
  expect(decideWorkerTransition({ ...input, target: old, safe })).toEqual({ kind: "keep" });
  expect(decideWorkerTransition({ ...input, safe, active: true })).toEqual({ kind: "wait", reason: "active" });
  expect(checks).toBe(0);
  expect(decideWorkerTransition({ ...input, safe })).toEqual({ kind: "wait", reason: "unsafe" });
  expect(checks).toBe(1);
  expect(decideWorkerTransition({ ...input, safe: () => true }).kind).toBe("handoff");
});
