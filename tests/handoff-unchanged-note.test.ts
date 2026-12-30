// Bug (2026-11-19, prod-ops #1435): a required handoff resumed an idle session whose complete note was already
// saved. The worker replied "Nothing has changed since the last request, so I wrote nothing new". The engine
// accepts a note only when this turn wrote it, so every try failed and the todo never started (13+ hours,
// a 130k-context call each try). Now the engine moves the old note aside, so the turn must write a fresh one,
// and puts the old note back when the turn fails.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { runHandoff, neoNotePath, setNeoNotesDir, HANDOFF_SECTIONS, missingSections, type ContextPolicyCfg } from "../src/engine/context-policy";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";

const policy: ContextPolicyCfg = { sweetSpotPct: .4, checkpointPct: .6, emergencyPct: .9, handoffNoteMaxChars: 20000, handoffOrientationMaxSteps: 70, maxTurns: 200, maxAgeMs: 1e12, handoffTimeoutMs: 1000, staleResumePct: .35, cacheTtlFallbackMs: 3600000, cacheTtlMinObservations: 5 };
const note = (tag: string) => HANDOFF_SECTIONS.map((s) => `## ${s}\n${tag}`).join("\n\n");
const previousNotes = dirname(neoNotePath("/x"));

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "neo-unchanged-note-")); setNeoNotesDir(join(root, "notes")); });
afterEach(() => setNeoNotesDir(previousNotes));

function rig() {
  const folder = join(root, "project");
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const s = registry.add({ id: "prior", source: "neo", folder, task: "owned work", chatId: 1, createdAt: 0 }, 0);
  registry.setSdkSessionId(s.id, "original");
  writeFileSync(neoNotePath(folder), note("old state"));
  return { folder, ledger, registry, s };
}

test("a worker that skips an unchanged saved note still hands off: the old note is moved aside first", async () => {
  const { folder, ledger, registry, s } = rig();
  let prompt = "";
  await runHandoff(s, policy, {
    registry, ledger, requireContinuity: true,
    run: async (order) => {
      prompt = order.task;
      // The real worker's choice: the note is there and complete, so it writes nothing.
      if (existsSync(neoNotePath(folder))) return { ok: true, sessionId: "original", summary: "Nothing has changed, so I wrote nothing new.", costUsd: 0 };
      writeFileSync(neoNotePath(folder), note("fresh state"));
      return { ok: true, sessionId: "original", summary: "written", costUsd: 0 };
    },
  });
  expect(prompt).toContain(`${neoNotePath(folder)}.prev`);
  expect(registry.get(s.id)?.sdkSessionId).toBe("");
  expect(ledger.listContextEvents({ folder }).filter((r) => r.verdict === "handoff-failed")).toHaveLength(0);
  expect(readFileSync(neoNotePath(folder), "utf8")).toContain("fresh state");
  expect(existsSync(`${neoNotePath(folder)}.prev`)).toBe(false);
});

test("a failed handoff puts the old note back and keeps the old session", async () => {
  const { folder, ledger, registry, s } = rig();
  await runHandoff(s, policy, {
    registry, ledger, requireContinuity: true,
    run: async () => {
      writeFileSync(neoNotePath(folder), "## Goal\nhalf a note"); // an incomplete new note
      return { ok: false, sessionId: "original", summary: "stopped", costUsd: 0 };
    },
  });
  expect(registry.get(s.id)?.sdkSessionId).toBe("original");
  expect(readFileSync(neoNotePath(folder), "utf8")).toBe(note("old state"));
  expect(existsSync(`${neoNotePath(folder)}.prev`)).toBe(false);
  expect(ledger.listContextEvents({ folder }).filter((r) => r.verdict === "handoff-failed")).toHaveLength(1);
});

test("a required resume requests the note directly and persists the full answer before clearing the session", async () => {
  const { folder, ledger, registry, s } = rig();
  const path = neoNotePath(folder);
  const calls: string[] = [];
  let atReset = "";
  const clear = ledger.clearSessionsFor;
  ledger.clearSessionsFor = f => {
    atReset = readFileSync(path, "utf8");
    clear(f);
  };
  await runHandoff(s, policy, {
    registry, ledger, requireContinuity: true, boundary: "resume",
    run: async order => {
      calls.push(order.task);
      return { ok: true, sessionId: "original", summary: note("current handoff"), costUsd: 0 };
    },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("Return the full handoff note in your final reply");
  expect(calls[0]).not.toContain(path);
  expect(calls[0]).toContain("Do not edit files");
  expect(missingSections(calls[0]!)).toEqual([]); // The requested headings must pass the engine's own parser.
  expect(atReset).toContain(note("current handoff"));
  expect(atReset).not.toContain("old state");
  expect(registry.get(s.id)?.sdkSessionId).toBe("");
  expect(existsSync(`${path}.prev`)).toBe(false);
  expect(ledger.pendingHandoff(folder)).toBeTruthy();
});

for (const why of ["failed", "provider error", "partial", "prompt echo", "blank answer", "empty before facts"] as const) {
  test(`required resume preserves the old note and session on ${why}`, async () => {
    const { folder, ledger, registry, s } = rig();
    await runHandoff(s, policy, {
      registry, ledger, requireContinuity: true, boundary: "resume",
      run: async order => ({
        ok: why !== "failed", sessionId: "original", costUsd: 0,
        ...(why === "provider error" ? { apiError: "rate_limit" as const } : {}),
        summary: why === "partial" ? "## Goal\nNot a complete note"
          : why === "prompt echo" ? order.task
          : why === "blank answer" ? note("attempt").replace("## Next steps\nattempt", "## Next steps\n  \t")
          : why === "empty before facts" ? note("attempt").replace("## Gotchas\nattempt", "## Gotchas\n## Engine facts\nSome facts.")
          : note("failed turn"),
      }),
    });
    expect(registry.get(s.id)?.sdkSessionId).toBe("original");
    expect(readFileSync(neoNotePath(folder), "utf8")).toBe(note("old state"));
    expect(ledger.pendingHandoff(folder)).toBeFalsy();
    expect(ledger.listContextEvents({ folder }).filter(r => r.verdict === "handoff-failed")).toHaveLength(1);
  });
}
