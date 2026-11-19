// Autonomous runs run in the OS sandbox (plan v2 S.1, ADR-0117): loops and engine-started (background) dispatches,
// replays included, get the Agent SDK sandbox when `sandbox.autonomous` is "on": shell writes only in the run folder and
// scratch, network on the config allowlist. A missing sandbox refuses the run with a clear text. Interactive operator
// orders, customer work (its own sandbox) and Codex are unchanged. "off" (the default) is today's behaviour.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTONOMOUS_SANDBOX_REFUSAL, DEFAULT_SANDBOX_CFG, autonomousSandbox, autonomousSandboxRefusal, inAutonomousScope, readSandboxCfg,
} from "../src/engine/autonomous-sandbox";
import { customerSandbox } from "../src/engine/customer-session";
import { createMeter } from "../src/engine/budget";
import { CUSTOMER_CHAT, dispatchToProject, SUB_CHAT, type DispatchDeps } from "../src/engine/dispatch";
import { openLedger } from "../src/engine/ledger";
import { startLoop, startScheduledLoop, type LoopDef } from "../src/engine/loops";
import { createRegistry } from "../src/engine/registry";
import { openTrustStore } from "../src/engine/trust";
import type { NeoConfig } from "../src/config";
import type { RunDeps, RunResult } from "../src/engine/session-runner";
import type { Order } from "../src/types";

const ON = { autonomous: "on" as const, allowedDomains: ["registry.npmjs.org"], extraWritable: ["/var/cache/fixture"] };

test("SB.1 the config reader: default off, good values kept, bad ones default with a warning", () => {
  expect(DEFAULT_SANDBOX_CFG).toEqual({ autonomous: "off", allowedDomains: [], extraWritable: [] });
  const w: string[] = [];
  expect(readSandboxCfg(undefined, (m) => w.push(m))).toEqual(DEFAULT_SANDBOX_CFG);
  expect(readSandboxCfg(ON, (m) => w.push(m))).toEqual(ON);
  expect(w).toEqual([]);
  expect(readSandboxCfg({ autonomous: "yes", allowedDomains: "x", extraWritable: ["rel"] }, (m) => w.push(m))).toEqual(DEFAULT_SANDBOX_CFG);
  expect(w.length).toBe(3);
});

test("SB.2 the scope: loops and engine-started dispatches; never operator orders, customer work or Codex", () => {
  const s = (path: string, extra: Partial<Parameters<typeof inAutonomousScope>[0]> = {}) =>
    inAutonomousScope({ path: path as never, workClass: "background", customer: false, codex: false, ...extra });
  expect(s("loop")).toBe(true);
  expect(s("secretary")).toBe(true);
  expect(s("dispatch")).toBe(true);
  expect(s("dispatch", { workClass: "interactive" })).toBe(false);
  for (const p of ["company", "project", "tester", "review", "handoff", "consult", "judge", "ingress"]) expect(s(p)).toBe(false);
  expect(s("loop", { customer: true })).toBe(false);
  expect(s("dispatch", { customer: true })).toBe(false);
  expect(s("loop", { codex: true })).toBe(false);
});

test("SB.3 the sandbox: on, fails closed, no unsandboxed escape; writes the run folder, scratch and the extra paths; reads stay; network on the allowlist", () => {
  const sb = autonomousSandbox({ cwd: "/work/gold", writable: ["/work/gold"], cfg: ON });
  expect(sb).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false });
  expect(sb.filesystem.allowWrite).toEqual(["/work/gold", tmpdir(), "/var/cache/fixture"]);
  expect(sb.filesystem.denyRead).toBeUndefined();
  expect(sb.network).toEqual({ allowedDomains: ["registry.npmjs.org"], strictAllowlist: true });
  // The customer sandbox is unchanged by the shared builder.
  expect(customerSandbox({ cwd: "/w", writable: ["/w"], home: "/h" })).toEqual({
    enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
    filesystem: { allowWrite: ["/w"], denyRead: ["/h"], allowRead: ["/w", "/w"] }, network: { allowedDomains: [], strictAllowlist: true },
  });
});

test("SB.4 the refusal: only when the knob is on and the sandbox is missing", () => {
  expect(autonomousSandboxRefusal(undefined, () => "bwrap not installed")).toBeUndefined();
  expect(autonomousSandboxRefusal(DEFAULT_SANDBOX_CFG, () => "bwrap not installed")).toBeUndefined();
  expect(autonomousSandboxRefusal(ON, () => undefined)).toBeUndefined();
  expect(autonomousSandboxRefusal(ON, () => "bwrap not installed")).toBe(`${AUTONOMOUS_SANDBOX_REFUSAL}: bwrap not installed. Install it, or set sandbox.autonomous to "off".`);
});

// ---- loops

const result = (id: string): RunResult => ({ ok: true, sessionId: id, summary: "", costUsd: 0 });
const GOAL = { kind: "command" as const, command: ["false"] };
const loopAt = (folder: string): LoopDef => ({ name: "sbx", usage: "/loop sbx", summary: "s", folder, prompt: "go", goal: GOAL, trigger: { kind: "manual" }, bounds: { maxIterations: 1 } });
const cfgWith = (sandbox?: typeof ON, ownWork?: "codex"): NeoConfig => ({ workers: {}, workerEnv: {}, ...(sandbox ? { sandbox } : {}), ...(ownWork ? { providers: { ownWork } } : {}) }) as unknown as NeoConfig;

test("SB.5 a loop run gets the sandbox when the knob is on, none when it is off", async () => {
  const folder = mkdtempSync(join(tmpdir(), "sbx-loop-"));
  const seen: Array<RunDeps | undefined> = [];
  const run = (async (_o: Order, _h: unknown, d?: RunDeps) => (seen.push(d), result("s"))) as never;
  const base = { chatId: 1, reply: () => {}, run, check: async () => ({ met: false, detail: "" }), sandboxCheck: () => undefined };
  await startScheduledLoop(loopAt(folder), { ...base, cfg: cfgWith(ON) });
  const sb = seen[0]!.sandbox as { filesystem: { allowWrite: string[] }; network: unknown };
  expect(sb.filesystem.allowWrite).toEqual([folder, tmpdir(), "/var/cache/fixture"]);
  expect(sb.network).toEqual({ allowedDomains: ["registry.npmjs.org"], strictAllowlist: true });
  await startScheduledLoop(loopAt(folder), { ...base, cfg: cfgWith() });
  expect(seen[1]!.sandbox).toBeUndefined();
  await startScheduledLoop(loopAt(folder), { ...base, cfg: cfgWith(ON, "codex") });
  expect(seen[2]!.sandbox).toBeUndefined();
});

test("SB.6 knob on and the sandbox missing: the fire refuses with a clear text, no worker runs, no throw", async () => {
  const folder = mkdtempSync(join(tmpdir(), "sbx-miss-"));
  let runs = 0;
  const run = (async () => (runs++, result("s"))) as never;
  const replies: string[] = [];
  const store = openLedger(":memory:");
  const deps = { chatId: 1, reply: (_c: number, t: string) => void replies.push(t), run, check: async () => ({ met: false, detail: "" }), cfg: cfgWith(ON), store, sandboxCheck: () => "bwrap not installed" };
  const out = await startScheduledLoop(loopAt(folder), deps as never);
  expect(runs).toBe(0);
  expect(out.lastDetail).toContain(AUTONOMOUS_SANDBOX_REFUSAL);
  expect(replies.join("\n")).toContain("bwrap not installed");
  const manual = await startLoop(loopAt(folder), 1, deps as never);
  expect(runs).toBe(0);
  expect(manual.lastDetail).toContain(AUTONOMOUS_SANDBOX_REFUSAL);
  // Codex runs have their own sandbox: no refusal.
  await startScheduledLoop(loopAt(folder), { ...deps, cfg: cfgWith(ON, "codex") } as never);
  expect(runs).toBe(1);
});

// ---- dispatch

function makeDeps(sandbox: typeof ON | undefined, check: () => string | undefined = () => undefined): DispatchDeps {
  return {
    ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny", customerSandboxCheck: check,
    ...(sandbox ? { sandbox } : {}),
  };
}
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));
async function dispatched(chat: number, workClass: "interactive" | "background", deps: DispatchDeps) {
  const root = mkdtempSync(join(tmpdir(), "sbx-d-"));
  mkdirSync(join(root, "gold"));
  const seen: RunDeps[] = [];
  const start = (_o: Order, _h: unknown, d: RunDeps) => {
    seen.push(d);
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, close: () => {}, active: () => true, done: new Promise<RunResult>(() => {}) };
  };
  const said = await dispatchToProject("gold", "do it", deps, chat, { start: start as never, root, workClass });
  await settle();
  return { said, seen, folder: join(root, "gold") };
}

test("SB.7 a background dispatch gets the sandbox; an interactive one does not; a customer one keeps its own", async () => {
  const bg = await dispatched(SUB_CHAT, "background", makeDeps(ON));
  const sb = bg.seen[0]!.sandbox as { filesystem: { allowWrite: string[] } };
  expect(sb.filesystem.allowWrite[0]).toBe(bg.folder);
  expect(sb.filesystem.allowWrite).toContain(tmpdir());
  const inter = await dispatched(SUB_CHAT, "interactive", makeDeps(ON));
  expect(inter.seen[0]!.sandbox).toBeUndefined();
  const off = await dispatched(SUB_CHAT, "background", makeDeps(undefined));
  expect(off.seen[0]!.sandbox).toBeUndefined();
  const cust = await dispatched(CUSTOMER_CHAT, "interactive", makeDeps(ON));
  expect((cust.seen[0]!.sandbox as { filesystem: { denyRead?: string[] } }).filesystem.denyRead).toBeDefined();
});

test("SB.8 knob on and the sandbox missing: a background dispatch is refused with the text; an interactive one runs", async () => {
  const bg = await dispatched(SUB_CHAT, "background", makeDeps(ON, () => "socat not installed"));
  expect(bg.seen).toHaveLength(0);
  expect(bg.said).toContain(AUTONOMOUS_SANDBOX_REFUSAL);
  expect(bg.said).toContain("socat not installed");
  const inter = await dispatched(SUB_CHAT, "interactive", makeDeps(ON, () => "socat not installed"));
  expect(inter.seen).toHaveLength(1);
});

test("SB.9 a worktree run's git directories: its branch prefix when it has one; the ref roots for a slash-less PR branch", async () => {
  const { runGitWritePaths } = await import("../src/engine/lane-worktree");
  const git = (_dir: string, args: string[]) => (args.includes("--absolute-git-dir") ? "/r/.git/worktrees/w\n" : "/r/.git\n");
  expect(runGitWritePaths({ path: "/wt", branch: "replay/k", base: "main", baseSha: "x" } as never, git)).toEqual([
    "/r/.git/worktrees/w", "/r/.git/objects", "/r/.git/refs/heads/replay", "/r/.git/logs/refs/heads/replay",
  ]);
  expect(runGitWritePaths({ path: "/wt", branch: "fix-login", base: "main", baseSha: "x" } as never, git)).toEqual([
    "/r/.git/worktrees/w", "/r/.git/objects", "/r/.git/refs/heads", "/r/.git/logs/refs/heads",
  ]);
  expect(runGitWritePaths({ path: "/wt", branch: "fix-login", base: "main", baseSha: "x" } as never, () => undefined)).toBeUndefined();
});

test("SB.10 a sealed replay runs sandboxed in its clone (the clone holds its own .git)", async () => {
  const { REPLAY_CHAT } = await import("../src/engine/chats");
  const root = mkdtempSync(join(tmpdir(), "sbx-r-"));
  mkdirSync(join(root, "gold"));
  const clone = mkdtempSync(join(tmpdir(), "sbx-clone-"));
  const seen: RunDeps[] = [];
  const start = (_o: Order, _h: unknown, d: RunDeps) => {
    seen.push(d);
    return { followUp: () => {}, queued: () => 0, interrupt: async () => {}, close: () => {}, active: () => true, done: new Promise<RunResult>(() => {}) };
  };
  await dispatchToProject("gold", "do it", makeDeps(ON), REPLAY_CHAT, {
    start: start as never, root, workClass: "background",
    replay: { batch: "b", todoId: 1, baseSha: "a".repeat(40), policyHash: "p", verifyMode: "observe" as never, worktreeRoot: root, sealed: { path: clone, branch: "golden/k", fence: [join(root, "gold")] } },
  });
  await settle();
  expect(seen).toHaveLength(1);
  expect((seen[0]!.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite[0]).toBe(clone);
});
