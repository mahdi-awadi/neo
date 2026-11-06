import { test, expect } from "bun:test";
import { runCompanyBrief, denyAllTrust } from "../src/engine/ingress";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { registerDefaultProject } from "../src/engine/default-project";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult } from "../src/engine/session-runner";

test("denyAllTrust never trusts any folder (customer-path dispatch cannot auto-approve)", () => {
  const t = denyAllTrust();
  expect(t.isTrusted("/home/neo/agent")).toBe(false);
  expect(t.isTrusted("/anything")).toBe(false);
  expect(t.list()).toEqual([]);
  // Customer-driven work never seeds trust, even for a never-seen folder.
  expect(t.noteProject("/home/new-project")).toBe(false);
  expect(t.isTrusted("/home/new-project")).toBe(false);
});

test("runCompanyBrief runs the brief on the company and returns its result", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1); // pins an idle company at /home/neo/agent
  const replies: string[] = [];
  let seenResume: string | undefined;
  const fakeRun = async (_o: Order, h: RunHandlers, d?: { resume?: string }): Promise<RunResult> => {
    seenResume = d?.resume;
    h.onMessage("looked it up");
    return { ok: true, sessionId: "co-1", summary: "order #7 ships tomorrow", costUsd: 0.01 };
  };

  const out = await runCompanyBrief("A customer asks: where is order #7? Answer them.", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: (_c, t) => void replies.push(t),
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  });

  expect(out).toBe("order #7 ships tomorrow");
  expect(replies).toContain("looked it up");                 // streamed for observability
  expect(registry.getDefault()?.status).toBe("idle");        // company left idle
});

test("tainted brief runs with zero mutating tools and no MCP servers", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seenDeps: { disallowedTools?: string[]; mcpServers?: unknown } | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: { disallowedTools?: string[]; mcpServers?: unknown }): Promise<RunResult> => {
    seenDeps = d;
    return { ok: true, sessionId: "co-2", summary: "draft text", costUsd: 0 };
  };

  const out = await runCompanyBrief("draft a reply", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  }, { tainted: true });

  expect(out).toBe("draft text");
  expect(seenDeps?.mcpServers).toBeUndefined();
  for (const t of ["Bash", "Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "SlashCommand", "KillShell"]) {
    expect(seenDeps?.disallowedTools).toContain(t);
  }
});

test("tainted brief is a fully isolated one-shot: no resume, and it never persists a session id", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  registry.setSdkSessionId(registry.getDefault()!.id, "prior-company-session");
  let seenDeps: { resume?: string } | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: { resume?: string }): Promise<RunResult> => {
    seenDeps = d;
    return { ok: true, sessionId: "co-2", summary: "draft text", costUsd: 0 };
  };

  await runCompanyBrief("draft a reply", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  }, { tainted: true });

  expect(seenDeps?.resume).toBeUndefined();
  expect(registry.getDefault()?.sdkSessionId).toBe("prior-company-session");
});

test("tainted brief never loads the operator's Claude auto-memory (and keeps worker env)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seenDeps: { env?: Record<string, string> } | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: { env?: Record<string, string> }): Promise<RunResult> => {
    seenDeps = d;
    return { ok: true, sessionId: "co-2", summary: "draft text", costUsd: 0 };
  };

  await runCompanyBrief("draft a reply", {
    cfg: { workers: {}, workerEnv: { SOME_KNOB: "x" } } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  }, { tainted: true });

  expect(seenDeps?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  expect(seenDeps?.env?.SOME_KNOB).toBe("x");
});

test("untainted brief keeps MCP servers and no disallowedTools (unchanged path)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seenDeps: { disallowedTools?: string[]; mcpServers?: unknown } | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: { disallowedTools?: string[]; mcpServers?: unknown }): Promise<RunResult> => {
    seenDeps = d;
    return { ok: true, sessionId: "co-3", summary: "ok", costUsd: 0 };
  };

  await runCompanyBrief("normal brief", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  });

  expect(seenDeps?.mcpServers).toBeDefined();
  expect(seenDeps?.disallowedTools).toBeUndefined();
  expect((seenDeps as { env?: Record<string, string> } | undefined)?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
});

test('a tainted brief fails closed on Codex before any worker starts', async () => {
  const registry = createRegistry(); const ledger = openLedger(':memory:'); registerDefaultProject(registry, ledger);
  let started = false;
  await expect(runCompanyBrief('untrusted content', { cfg: { workers: {}, workerEnv: {}, providers: { ownWork: 'codex', customerWork: 'gemini' } } as never, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(':memory:'), reply: () => {}, askApproval: async () => 'deny', run: (async () => { started = true; return { ok: true, sessionId: '', summary: '', costUsd: 0 }; }) as never }, { tainted: true })).rejects.toThrow('zero-tool');
  expect(started).toBe(false);
  expect(registry.getDefault()?.status).toBe('idle');
});

test('tainted briefs never fall through to Claude for an unsupported own-work provider', async () => {
  const registry = createRegistry(); const ledger = openLedger(':memory:'); registerDefaultProject(registry, ledger);
  let started = false;
  await expect(runCompanyBrief('untrusted content', { cfg: { workers: {}, workerEnv: {}, providers: { ownWork: 'gemini', customerWork: 'gemini' } } as never, ledger, registry, meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }), trust: openTrustStore(':memory:'), reply: () => {}, askApproval: async () => 'deny', run: (async () => { started = true; return { ok: true, sessionId: '', summary: '', costUsd: 0 }; }) as never }, { tainted: true })).rejects.toThrow('zero-tool');
  expect(started).toBe(false);
});

test("the customer/ingress path never gets ask_operator: its run handlers carry no askOperator (firewall)", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunHandlers | undefined;
  const fakeRun = async (_o: Order, h: RunHandlers): Promise<RunResult> => {
    seen = h;
    return { ok: true, sessionId: "co-9", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("A customer asks something", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  });
  expect(seen).toBeDefined();
  expect(seen?.askOperator).toBeFalsy();
});

test("an ingress run carries the bounded shell config; an operator dispatch run carries no-limit values", async () => {
  const { loadConfig } = await import("../src/config");
  const { profileDeps } = await import("../src/engine/worker-profile");
  const { shellTimeoutEnv } = await import("../src/engine/worker-env");
  const cfg = loadConfig("/nonexistent-dir");
  const MAX = "2147483647";
  const ing = shellTimeoutEnv(profileDeps(cfg, "ingress").workerShell);
  expect(ing).toEqual({ BASH_DEFAULT_TIMEOUT_MS: "120000", BASH_MAX_TIMEOUT_MS: "600000", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "600000" });
  const op = shellTimeoutEnv(profileDeps(cfg, "dispatch").workerShell);
  expect(op).toEqual({ BASH_DEFAULT_TIMEOUT_MS: MAX, BASH_MAX_TIMEOUT_MS: MAX, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
  // a config without the block still fails closed to the bounded values on the ingress path
  expect(shellTimeoutEnv(profileDeps({ workers: {}, workerEnv: {} } as never, "ingress").workerShell).BASH_MAX_TIMEOUT_MS).toBe("600000");
});

test("the dispatches of an ingress run get the ingress stall bound and shell config", async () => {
  const { loadConfig } = await import("../src/config");
  const { ingressToolDeps } = await import("../src/engine/ingress");
  const cfg = loadConfig("/nonexistent-dir");
  const d = ingressToolDeps({ cfg, ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 1, reservePct: 0.2 }), trust: openTrustStore(":memory:"), reply: () => {}, askApproval: async () => "deny" } as never);
  expect(d.dispatchStallMs).toBe(300_000);
  expect(d.workerShell).toEqual({ defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000, bgWaitCeilingMs: 600_000 });
});

test("CF.3 ingressToolDeps strips every operator-only dep at one point", async () => {
  const { loadConfig } = await import("../src/config");
  const { ingressToolDeps } = await import("../src/engine/ingress");
  const { NO_DISPATCHER } = await import("../src/engine/customer-session");
  const cfg = loadConfig("/nonexistent-dir");
  const sentinel = () => "operator-only";
  const todo = { sentinel: true };
  const full = {
    cfg, ledger: openLedger(":memory:"), registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 1, reservePct: 0.2 }),
    trust: { isTrusted: () => true, setTrust: () => {}, list: () => [], noteProject: () => true }, reply: () => {},
    askApproval: async () => "allow", dispatcher: { deliver: sentinel },
    notes: {}, tools: {}, projectMessage: sentinel, history: {}, verify: {}, whatChanged: {}, consult: sentinel,
    noProgress: {}, governor: {}, postDecision: sentinel, postPlan: sentinel, editPlan: sentinel, sendFile: sentinel, todo,
  } as never;
  const d = ingressToolDeps(full);
  for (const k of ["notes", "tools", "projectMessage", "history", "verify", "whatChanged", "consult", "noProgress", "governor",
                   "postDecision", "postPlan", "editPlan", "sendFile"]) expect((d as unknown as Record<string, unknown>)[k]).toBeUndefined();
  expect(d.trust.isTrusted("/home/gold")).toBe(false);
  expect(await d.askApproval(0, "x")).toBe("deny");
  expect(d.dispatcher).toBe(NO_DISPATCHER);
  expect(d.todo).toBe(todo as never);
  expect(d.workerShell).toBeDefined();
});

test("TAINTED_ENV is the shared customer env", async () => {
  const { TAINTED_ENV } = await import("../src/engine/ingress");
  const { CUSTOMER_ENV } = await import("../src/engine/customer-session");
  expect(TAINTED_ENV).toBe(CUSTOMER_ENV as never);
});
