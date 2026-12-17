import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";

/** A root with one project `proj` that git does not version: a folder inside a working repo that ignores it
 *  (a desk under a gitignored folder, ADR-0128). */
function unversionedProject(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-unv-"));
  spawnSync("git", ["-C", root, "init", "-q"]);
  writeFileSync(join(root, ".gitignore"), "/proj/\n");
  const dir = join(root, "proj");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.ts"), "a\n");
  return { root, dir };
}

function makeDeps(): DispatchDeps {
  return {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    dispatcher: { deliver: () => true },
  };
}

function drivenStart() {
  const ctl: { order?: Order; h?: RunHandlers; resolve?: (r: RunResult) => void; resume?: string } = {};
  const start = (o: Order, h: RunHandlers, deps: import("../src/engine/session-runner").RunDeps) => {
    ctl.order = o;
    ctl.h = h;
    ctl.resume = deps.resume;
    return {
      followUp: () => {}, queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test("an idle warm 1M session in an unversioned folder hands off; it is not refused as unreadable git (ADR-0128)", async () => {
  const { root, dir } = unversionedProject();
  const d = makeDeps();
  d.contextPolicy = { sweetSpotPct: .4, checkpointPct: .6, emergencyPct: .9, handoffNoteMaxChars: 20000, handoffOrientationMaxSteps: 70, maxTurns: 200, maxAgeMs: 1e12, handoffTimeoutMs: 100, staleResumePct: .35, cacheTtlFallbackMs: 3600000, cacheTtlMinObservations: 5 };
  const s = d.registry.add({ id: "prior", source: "neo", folder: dir, task: "prior", chatId: 1, createdAt: 0 }, 0);
  d.registry.setSdkSessionId(s.id, "warm-big");
  d.registry.setStatus(s.id, "idle");
  d.ledger.setMeta("worker-context-launch:warm-big", { provider: "subscription", model: "claude-opus-5-5", effort: "high", contextTokens: 1000000, orderSize: "big" }, 0);
  const { ctl, start } = drivenStart();
  let handoffs = 0;
  let refused = "";
  const out = await dispatchToProject("proj", "small new task", d, 1, { root, size: "quick", start: start as never,
    signals: (_f, sid) => ({ occupancy: sid === "warm-big" ? .25 : 0, contextTokens: sid === "warm-big" ? 250000 : 0, turns: 1, ageMs: 1, idleMs: 0 }),
    hooks: { onRefused: (why) => { refused = why; } },
    handoff: async (prior) => {
      handoffs++;
      d.registry.setSdkSessionId(prior.id, "");
      d.ledger.clearSessionsFor(dir);
      d.ledger.recordContextEvent(dir, "handoff", .25, 1000, { boundary: "resume", reason: "context-downgrade" });
    },
  });
  await settle();
  expect(String(out ?? "")).not.toContain("Not started");
  expect(refused).toBe("");
  expect(handoffs).toBe(1);
  expect(ctl.resume).toBeUndefined();
  ctl.resolve!({ ok: true, sessionId: "s1", summary: "done", costUsd: 0 });
  await settle();
});
