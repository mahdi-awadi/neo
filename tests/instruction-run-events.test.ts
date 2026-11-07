// ADR-0094 final review item 9: the helper runs (consult, review, goal judge) got the deny guard, so their end-of-run
// instruction check must reach the ledger; only `instruction_files_changed` is kept.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config";
import { createConsultRunner } from "../src/engine/consult";
import { judgeGoal, makeGoalCheck } from "../src/engine/goal";
import { openLedger } from "../src/engine/ledger";
import { reviewChange } from "../src/engine/review";
import { DEFAULT_TOOLS_CFG, type Catalogue } from "../src/engine/tools-catalogue";
import { DEFAULT_VERIFY_CFG } from "../src/engine/verify-cfg";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const EVENT = { project: "p", folder: "/p", launch: "consult", paths: ["/p/CLAUDE.md"], count: 1, truncated: false };
const fire = (h: RunHandlers): void => {
  h.onEvent?.("instruction_files_changed", EVENT);
  h.onEvent?.("other_kind", { x: 1 });
};
const okResult: RunResult = { ok: true, sessionId: "s", summary: "VERDICT: DONE", costUsd: 0 };

test("a consult run's instruction check lands in the ledger", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-ev-"));
  const ledger = openLedger(":memory:");
  const cfg = loadConfig(mkdtempSync(join(tmpdir(), "neo-ev-cfg-")));
  const catalogue = { cards: [], errors: [], cfg: DEFAULT_TOOLS_CFG, find: () => [], relay: async () => "", hint: () => "" } as unknown as Catalogue;
  const runOrder = (async (_o: Order, h: RunHandlers) => (fire(h), okResult)) as never;
  await createConsultRunner({ runOrder, cfg, catalogue, ledger })({ folder, prompt: "P", workClass: "background" });
  expect(ledger.listEvents({ kind: "instruction_files_changed", limit: 10 }).length).toBe(1);
  expect(ledger.listEvents({ kind: "other_kind", limit: 10 }).length).toBe(0);
});

test("a review run's instruction check lands in the ledger", async () => {
  const ledger = openLedger(":memory:");
  const cfg = { workers: {}, workerEnv: {}, verify: DEFAULT_VERIFY_CFG } as never;
  let cb: (d: never[]) => void = () => {};
  const run = (async (_o: Order, h: RunHandlers) => (fire(h), cb([]), okResult)) as never;
  await reviewChange(
    { worktree: "/tmp/wt", project: "demo", brief: "b", workKind: "feature", claim: { status: "ready", summary: "s", ran: [], changed: [], ref: null, risks: [], assumptions: [] }, noChangeClaim: false, diff: "", evidence: [], findings: [], acceptance: [] } as never,
    { run, cfg, workClass: "background", ledger, server: (on: never) => { cb = on; return {}; } } as never,
  );
  expect(ledger.listEvents({ kind: "instruction_files_changed", limit: 10 }).length).toBe(1);
  expect(ledger.listEvents({ kind: "other_kind", limit: 10 }).length).toBe(0);
});

test("a goal judge's instruction check goes to onEvent (judgeGoal and makeGoalCheck)", async () => {
  const seen: string[] = [];
  const run = (async (_o: Order, h: RunHandlers) => (fire(h), okResult)) as never;
  await judgeGoal({ criteria: "c", cwd: "/p", run, onEvent: (k) => void seen.push(k) })();
  await makeGoalCheck({ kind: "judge", criteria: "c" } as never, { cwd: "/p", run, onEvent: (k) => void seen.push(k) })();
  expect(seen).toEqual(["instruction_files_changed", "instruction_files_changed"]);
});
