import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, afterEach } from "bun:test";
import { runGate, configureLoopBuiltins, openDecisionsRule, gateSection } from "../src/engine/loop-gate";
import { runCommand } from "../src/engine/run-command";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import type { LoopDef } from "../src/engine/loops";
import type { LoopGate } from "../src/engine/loop-types";
import type { NeoConfig } from "../src/config";

const CTX = { observe: false, how: "scheduled" as const };
const loopOf = (gate: LoopGate, folder = "/tmp"): LoopDef => ({ name: "t", folder, gate } as unknown as LoopDef);
const cmd = (command: string[], timeoutMs?: number): LoopDef => loopOf({ kind: "command", command, ...(timeoutMs ? { timeoutMs } : {}) });
const sh = (s: string, timeoutMs?: number): LoopDef => cmd(["sh", "-c", s], timeoutMs);
const d = { loops: DEFAULT_LOOPS_CFG };

afterEach(() => configureLoopBuiltins(undefined));

test("2.0.1.1 echo fires with its output as context", async () => {
  expect(await runGate(sh("echo 2 new"), CTX, d)).toEqual({ fire: true, context: "2 new" });
});

test("2.0.1.1 empty output and exit 1 skip without error; true skips", async () => {
  expect(await runGate(cmd(["true"]), CTX, d)).toEqual({ fire: false, detail: "gate: nothing to do" });
  expect(await runGate(sh("exit 1"), CTX, d)).toEqual({ fire: false, detail: "gate: nothing to do (exit 1)" });
});

test("2.0.1.2 exit 3 is an error naming the exit and the last stderr line", async () => {
  const r = await runGate(sh("echo first >&2; echo boom >&2; exit 3"), CTX, d);
  expect(r).toEqual({ fire: false, error: true, detail: "gate: exit 3: boom" });
});

test("2.0.1.2 timeout and spawn error are errors", async () => {
  const t = await runGate(sh("sleep 10", 200), CTX, d);
  expect(t.fire).toBe(false);
  expect((t as { error?: true }).error).toBe(true);
  const s = await runGate(cmd(["/no/such/bin"]), CTX, d);
  expect(s.fire).toBe(false);
  expect((s as { error?: true }).error).toBe(true);
});

test("2.0.1.2 large output keeps the runner's truncation marker", async () => {
  const r = await runGate(sh("yes x | head -c 100000"), CTX, { loops: { ...DEFAULT_LOOPS_CFG, gateMaxOutputChars: 100 } });
  expect(r.fire).toBe(true);
  expect((r as { context: string }).context).toContain("[output truncated at 100 chars]");
});

test("2.0.1.3 fake run gets argv, cwd, the def's timeout over the config, and maxOutputChars", async () => {
  const calls: Array<{ cmd: string[]; opts: { cwd: string; timeoutMs?: number; maxOutputChars?: number } }> = [];
  const run = (async (c: string[], opts: { cwd: string; timeoutMs?: number; maxOutputChars?: number }) => {
    calls.push({ cmd: c, opts });
    return { exit: 0, stdout: " hi \n", stderr: "", timedOut: false, truncated: false, durationMs: 1 };
  }) as unknown as typeof runCommand;
  const cfg = { ...DEFAULT_LOOPS_CFG, gateTimeoutMs: 777, gateMaxOutputChars: 55 };
  expect(await runGate(loopOf({ kind: "command", command: ["a", "b"], timeoutMs: 42 }, "/some/dir"), CTX, { loops: cfg, run })).toEqual({ fire: true, context: "hi" });
  await runGate(loopOf({ kind: "command", command: ["c"] }, "/other"), CTX, { loops: cfg, run });
  expect(calls[0]).toEqual({ cmd: ["a", "b"], opts: { cwd: "/some/dir", timeoutMs: 42, maxOutputChars: 55 } });
  expect(calls[1]!.opts).toEqual({ cwd: "/other", timeoutMs: 777, maxOutputChars: 55 });
});

test("a run that throws is a gate error", async () => {
  const run = (async () => { throw new Error("kaput"); }) as unknown as typeof runCommand;
  const r = await runGate(cmd(["x"]), CTX, { loops: DEFAULT_LOOPS_CFG, run });
  expect(r).toEqual({ fire: false, error: true, detail: "gate: kaput" });
});

test("a loop without a gate fires", async () => {
  expect(await runGate({ name: "t", folder: "/tmp" } as unknown as LoopDef, CTX, d)).toEqual({ fire: true });
});

test("openDecisionsRule: empty and non-empty queue", () => {
  const loop = loopOf({ kind: "builtin", name: "open-decisions" });
  expect(openDecisionsRule(loop, { listOpenDecisions: () => [] })).toEqual({ fire: false, detail: "no open decisions — nothing to digest" });
  expect(openDecisionsRule(loop, { listOpenDecisions: () => [{}] as never })).toEqual({ fire: true });
});

test("built-ins through runGate: the call's ledger serves with no configuration", async () => {
  const od = loopOf({ kind: "builtin", name: "open-decisions" });
  expect(await runGate(od, CTX, { ...d, ledger: { listOpenDecisions: () => [] } })).toMatchObject({ fire: false });
});

test("built-ins use the configured ledger; the call's ledger wins", async () => {
  const od = loopOf({ kind: "builtin", name: "open-decisions" });
  configureLoopBuiltins({ cfg: () => ({}) as never, ledger: { listOpenDecisions: () => [{ folder: od.folder }] as never } as never, now: () => 0 });
  expect(await runGate(od, CTX, d)).toMatchObject({ fire: true });
  expect((await runGate(od, CTX, { ...d, ledger: { listOpenDecisions: () => [] } })).fire).toBe(false);
});

test("a missing dependency or an unregistered built-in is a gate error", async () => {
  const od = await runGate(loopOf({ kind: "builtin", name: "open-decisions" }), CTX, d);
  expect(od.fire).toBe(false);
  expect((od as { error?: true }).error).toBe(true);
  for (const name of ["incident-sweep", "incident-actions"] as const) {
    expect(await runGate(loopOf({ kind: "builtin", name }), CTX, d)).toEqual({ fire: false, error: true, detail: `built-in gate not available: ${name}` });
  }
});

test("a throwing built-in is a gate error", async () => {
  const od = loopOf({ kind: "builtin", name: "open-decisions" });
  const ledger = { listOpenDecisions: () => { throw new Error("db gone"); } };
  expect(await runGate(od, CTX, { ...d, ledger })).toEqual({ fire: false, error: true, detail: "gate: db gone" });
});

test("gateSection", () => {
  expect(gateSection("2 new")).toBe("## Gate output (what changed)\n2 new");
});

// ---- W4 T21: the docs built-ins ----

test("W4 docs-audit without a ledger is a gate error; observe needs none; unknown cfg falls back to the defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-docs-"));
  try {
    writeFileSync(join(dir, "CLAUDE.md"), "short\n");
    const loop = loopOf({ kind: "builtin", name: "docs-audit" }, dir);
    expect(await runGate(loop, CTX, d)).toMatchObject({ fire: false, error: true });
    expect(await runGate(loop, { observe: true, how: "manual" }, d)).toEqual({ fire: false, detail: "0 findings" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W4 docs-changed in a plain folder is a gate error that names the folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-docs-git-"));
  try {
    const r = await runGate(loopOf({ kind: "builtin", name: "docs-changed" }, dir), CTX, d);
    expect(r).toMatchObject({ fire: false, error: true });
    expect((r as { detail: string }).detail).toContain(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduled onChangeOnly returns stable evidence and excludes other folders and tainted decisions", () => {
  const loop = loopOf({ kind: "builtin", name: "open-decisions" }, "/fixture");
  const opts = { onChangeOnly: true, scheduled: true, now: 10 };
  let open = [
    { id: "a", folder: "/fixture", question: "which test?", createdAt: 0 },
    { id: "b", folder: "/fixture", question: "which check?", createdAt: 4 },
    { id: "c", folder: "/different", question: "private project", createdAt: 0 },
    { id: "d", folder: "/fixture", tainted: true, question: "tainted", createdAt: 0 },
  ];
  const l = { listOpenDecisions: () => open as never };
  const initial = openDecisionsRule(loop, l, opts);
  expect(initial).toMatchObject({ fire: true, evidence: { fingerprint: expect.any(String) }, decisions: open.slice(0, 2) });
  open = [...open].reverse();
  expect(openDecisionsRule(loop, l, { ...opts, now: 100 })).toMatchObject({ fire: true, evidence: initial.fire && initial.evidence });
  expect(openDecisionsRule(loop, l, { now: 10 })).toEqual({ fire: true });
});
