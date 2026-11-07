// WCCA W7 T21 (spec §8.3, T.4, T.5): the per-order commit trailers section after the brief, and the trailers in the
// commit finish follow-up. Mode `off` changes nothing.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { CUSTOMER_CHAT, dispatchToProject, type DispatchDeps } from "../src/engine/dispatch";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";
import { DEFAULT_COMMIT_FINISH_CFG } from "../src/engine/commit-finish";
import { TRAILERS_DEFAULTS, type HistoryCfg } from "../src/engine/history/defaults";
import { stripEngineBlocks } from "../src/engine/history/extract";
import { TRAILERS_START, TRAILERS_END } from "../src/engine/trailers";

const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

function project(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "neo-dtr-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@t");
  sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "a\n");
  sh(dir, "add", ".");
  sh(dir, "commit", "-qm", "init");
  return { root, dir };
}

const cfgWith = (mode: "off" | "ask" | "require", projects: Record<string, "off" | "ask" | "require"> = {}): HistoryCfg =>
  ({ trailers: { ...TRAILERS_DEFAULTS, mode, projects } }) as HistoryCfg;

function makeDeps(over: Partial<DispatchDeps> = {}) {
  const d: DispatchDeps = {
    ledger: openLedger(":memory:"),
    registry: createRegistry(),
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    commitFinish: DEFAULT_COMMIT_FINISH_CFG,
    ...over,
  };
  return d;
}

function drivenStart() {
  const ctl: { h?: RunHandlers; order?: Order; followUps: string[]; resolve?: (r: RunResult) => void } = { followUps: [] };
  const start = (o: Order, h: RunHandlers) => {
    ctl.h = h;
    ctl.order = o;
    return {
      followUp: (t: string) => void ctl.followUps.push(t),
      queued: () => 0, active: () => false, interrupt: async () => {}, close: () => {}, closed: () => false,
      done: new Promise<RunResult>((res) => (ctl.resolve = res)),
    };
  };
  return { ctl, start };
}
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const good: RunResult = { ok: true, sessionId: "s1", summary: "done", costUsd: 0 };

async function run(d: DispatchDeps, root: string, opts: { chat?: number; todoId?: number; cause?: { msgId: number; threadId: number } } = {}) {
  const { ctl, start } = drivenStart();
  await dispatchToProject("proj", "build it", d, opts.chat ?? 1, {
    start: start as never, root, ...(opts.todoId !== undefined ? { todoId: opts.todoId } : {}), ...(opts.cause ? { cause: opts.cause } : {}),
  });
  await settle();
  return ctl;
}

test("T.4: mode off (the default) adds no section and the order is unchanged", async () => {
  const { root } = project();
  for (const historyCfg of [undefined, cfgWith("off")]) {
    const ctl = await run(makeDeps({ historyCfg }), root);
    expect(ctl.order!.task).not.toContain(TRAILERS_START);
    ctl.resolve!(good);
  }
});

test("T.5: mode ask names the exact lines, Neo-Todo with a todo and the plan of the todo", async () => {
  const { root } = project();
  const d = makeDeps({ historyCfg: cfgWith("ask") });
  const todo = d.ledger.addTodo({ project: "proj", folder: join(root, "proj"), brief: "b", workClass: "interactive", createdBy: "operator", planId: 42 });
  const ctl = await run(d, root, { todoId: todo.id, cause: { msgId: 1, threadId: 79 } });
  const task = ctl.order!.task;
  expect(task.indexOf(TRAILERS_START)).toBeGreaterThan(task.indexOf("build it"));
  expect(task).toContain("Neo-Trace: m27\n"); // 79 in base 36
  expect(task).toContain(`Neo-Todo: ${todo.id}\n`);
  expect(task).toContain("Neo-Plan: 42\n");
  expect(task).not.toContain("Neo-Order:");
  expect(task).not.toContain("Neo checks every commit");
  ctl.resolve!(good);
});

test("T.5: without a todo the section uses Neo-Order (8 hex) and Neo-Plan none; require adds its sentence", async () => {
  const { root } = project();
  const ctl = await run(makeDeps({ historyCfg: cfgWith("require") }), root);
  const task = ctl.order!.task;
  expect(task).toContain(`Neo-Order: ${ctl.order!.id.slice(0, 8).toLowerCase()}\n`);
  expect(task).toContain("Neo-Plan: none\n");
  expect(task).not.toContain("Neo-Todo:");
  expect(task).toContain("Neo checks every commit of this run; a commit without them is not done.");
  ctl.resolve!(good);
});

test("a per-project mode wins over the global one", async () => {
  const { root } = project();
  const off = await run(makeDeps({ historyCfg: cfgWith("ask", { proj: "off" }) }), root);
  expect(off.order!.task).not.toContain(TRAILERS_START);
  const ask = await run(makeDeps({ historyCfg: cfgWith("off", { proj: "ask" }) }), root);
  expect(ask.order!.task).toContain(TRAILERS_START);
  off.resolve!(good);
  ask.resolve!(good);
});

test("a customer chat never gets the section", async () => {
  const { root } = project();
  const ctl = await run(makeDeps({ historyCfg: cfgWith("ask"), customerSandboxCheck: () => undefined }), root, { chat: CUSTOMER_CHAT });
  expect(ctl.order!.task).not.toContain(TRAILERS_START);
  ctl.resolve!(good);
});

test("T.5: the history strips the section from the real order text", async () => {
  const { root } = project();
  const ctl = await run(makeDeps({ historyCfg: cfgWith("ask") }), root);
  const task = ctl.order!.task;
  expect(task).toContain(TRAILERS_END);
  expect(stripEngineBlocks(task)).not.toContain("Neo-Trace");
  expect(stripEngineBlocks(task)).toContain("build it");
  ctl.resolve!(good);
});

test("T.9: the commit finish follow-up names the trailers in ask mode and is today's text when off", async () => {
  const followUpFor = async (historyCfg: HistoryCfg | undefined) => {
    const { root, dir } = project();
    const ctl = await run(makeDeps({ historyCfg }), root);
    writeFileSync(join(dir, "b.ts"), "built\n");
    ctl.h!.onTurnComplete!(good);
    ctl.h!.onSettled!();
    ctl.resolve!(good);
    return ctl.followUps[0]!;
  };
  const off = await followUpFor(undefined);
  expect(off).toBe("Your run ended with uncommitted changes: b.ts. Finish now: run the project's checks that apply, then commit your work with a clear message (never `--no-verify`), or, if a change must not be committed, say why. Then end.");
  const ask = await followUpFor(cfgWith("ask"));
  expect(ask).toContain("Neo-Trace: none");
  expect(ask).toContain("Neo-Plan: none");
  expect(ask).toContain("Neo-Order: ");
});
