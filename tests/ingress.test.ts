import { test, expect } from "bun:test";
import { runCompanyBrief, denyAllTrust, customerLauncher } from "../src/engine/ingress";
import { NO_DISPATCHER } from "../src/engine/customer-session";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { registerDefaultProject } from "../src/engine/default-project";
import type { Order } from "../src/types";
import type { RunHandlers, RunResult, RunDeps } from "../src/engine/session-runner";
import { CUSTOMER_CHAT } from "../src/engine/dispatch";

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
    customerSandboxCheck: () => undefined,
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
    reply: () => {}, customerSandboxCheck: () => undefined,
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  });

  expect(seenDeps?.mcpServers).toBeDefined();
  expect(seenDeps?.disallowedTools).toBeUndefined();
  // ADR-0093 (plan CF.5): every customer run now has auto-memory off.
  expect((seenDeps as { env?: Record<string, string> } | undefined)?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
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
    reply: () => {}, customerSandboxCheck: () => undefined,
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
  // ADR-0093 review fix: a customer run holds a submit-only handle, never the operator's queue.
  expect(d.todo).not.toBe(todo as never);
  expect(d.workerShell).toBeDefined();
});

test("TAINTED_ENV is the shared customer env", async () => {
  const { TAINTED_ENV } = await import("../src/engine/ingress");
  const { CUSTOMER_ENV } = await import("../src/engine/customer-session");
  expect(TAINTED_ENV).toBe(CUSTOMER_ENV as never);
});

function ingressDeps(registry: ReturnType<typeof createRegistry>, ledger: ReturnType<typeof openLedger>) {
  return {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny" as const,
    now: () => 2,
    customerSandboxCheck: () => undefined,
  };
}

test("CF.4 an ingress brief never resumes, saves into or changes the operator's company session", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const company = registry.getDefault()!;
  registry.setSdkSessionId(company.id, "op-1"); registry.setStatus(company.id, "running");
  let seen: RunDeps | undefined; let during: string[] = [];
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => {
    seen = d; during = registry.list().map((s) => s.name);
    return { ok: true, sessionId: "cust-1", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("A customer asks about order #7.", { ...ingressDeps(registry, ledger), run: fakeRun as never });
  expect(seen?.resume).toBeUndefined();
  expect(registry.getDefault()?.sdkSessionId).toBe("op-1");
  expect(registry.getDefault()?.status).toBe("running");
  expect(during).toContain(`${company.name}-customer`);
  expect(registry.list().some((s) => s.lane?.customer)).toBe(false);
});

test("CF.5 the ingress run is a read-only customer lane with the env, the write block and the customer chat", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunDeps | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => {
    seen = d;
    return { ok: true, sessionId: "", summary: "ok", costUsd: 0 };
  };
  const submits: number[] = [];
  const todo = { submit: async (_p: unknown, _d: unknown, chat: number) => { submits.push(chat); return "queued"; } };
  await runCompanyBrief("brief", { ...ingressDeps(registry, ledger), todo: todo as never, run: fakeRun as never });
  expect(seen?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  expect(seen?.lane).toEqual({ kind: "read-only", projectFolder: registry.getDefault()!.order.folder, customer: true });
  expect(seen?.blockOutsideWrites).toBe(true);
  expect(seen?.outOfFolderWrites).toBeUndefined();
  const tools = (seen?.mcpServers?.neo as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } }).instance._registeredTools;
  await tools.dispatch!.handler({ project: "gold", task: "x" }, {});
  expect(submits).toEqual([CUSTOMER_CHAT]);
});

test("CF.6 a tainted brief leaves the company running and its own entry is gone after the run, also on a throw", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const company = registry.getDefault()!;
  registry.setStatus(company.id, "running");
  let during = 0;
  const ok = async (): Promise<RunResult> => { during = registry.list().filter((s) => s.lane?.customer).length; return { ok: true, sessionId: "t", summary: "s", costUsd: 0 }; };
  await runCompanyBrief("tainted", { ...ingressDeps(registry, ledger), run: ok as never }, { tainted: true });
  expect(during).toBe(1);
  expect(registry.getDefault()?.status).toBe("running");
  expect(registry.list().some((s) => s.lane?.customer)).toBe(false);
  const boom = async (): Promise<RunResult> => { throw new Error("boom"); };
  const out = await runCompanyBrief("tainted", { ...ingressDeps(registry, ledger), run: boom as never }, { tainted: true });
  expect(out).toContain("boom");
  expect(registry.getDefault()?.status).toBe("running");
  expect(registry.list().some((s) => s.lane?.customer)).toBe(false);
});

test("customerLauncher: the customer chat, operator-only deps stripped, nothing trusted, no dispatcher", () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  const base = { ...ingressDeps(registry, ledger), postDecision: (() => {}) as never, trust: { isTrusted: () => true, setTrust: () => {}, list: () => [], noteProject: () => true } };
  const lines: string[] = [];
  const l = customerLauncher(base, base.cfg, (_c, t) => void lines.push(t));
  expect(l.replyChat).toBe(CUSTOMER_CHAT);
  expect(l.deps.postDecision).toBeUndefined();
  expect(l.deps.trust.isTrusted("/home/gold")).toBe(false);
  expect(l.deps.dispatcher).toBe(NO_DISPATCHER);
  void l.deps.reply(CUSTOMER_CHAT, "hello", "gold");
  expect(lines).toEqual(["hello"]);
});

// ---- security review fixes (2026-11-07) ----
import { ingressToolDeps } from "../src/engine/ingress";
import { resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";

const toolsOf = (seen: RunDeps | undefined) =>
  (seen?.mcpServers?.neo as { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> } }).instance._registeredTools;

test("CH.11 the company hop holds ONLY the dispatch tool, and its queue handle can only submit", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunDeps | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => { seen = d; return { ok: true, sessionId: "", summary: "ok", costUsd: 0 }; };
  const calls: string[] = [];
  const todo = { submit: async () => "queued", list: () => { calls.push("list"); return ""; }, cancel: () => { calls.push("cancel"); return ""; } };
  const full = { ...ingressDeps(registry, ledger), todo: todo as never, postDecision: (() => {}) as never, postPlan: (() => {}) as never, history: {} as never, notes: {} as never };
  await runCompanyBrief("brief", { ...full, run: fakeRun as never });
  expect(Object.keys(toolsOf(seen)).sort()).toEqual(["dispatch"]);
  const handle = ingressToolDeps({ ...full, cfg: { workers: {}, workerEnv: {} } as never }).todo as unknown as Record<string, unknown>;
  expect(typeof handle.submit).toBe("function");
  expect(handle.list).toBeUndefined();
  expect(handle.cancel).toBeUndefined();
  expect(handle.retry).toBeUndefined();
  expect(handle.pause).toBeUndefined();
  expect(handle.up).toBeUndefined();
});

test("CH.12 the company hop runs with the OS sandbox, in a fresh empty folder that is removed after the run", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const companyFolder = registry.getDefault()!.order.folder;
  let seen: RunDeps | undefined; let folder = ""; let entries: string[] = [];
  const fakeRun = async (o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => {
    seen = d; folder = o.folder; entries = readdirSync(o.folder);
    return { ok: true, sessionId: "", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("brief", { ...ingressDeps(registry, ledger), run: fakeRun as never });
  const sb = seen?.sandbox as { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite: string[] } };
  expect([sb.enabled, sb.failIfUnavailable, sb.allowUnsandboxedCommands]).toEqual([true, true, false]);
  expect(folder).not.toBe(companyFolder);
  expect(entries).toEqual([]);
  expect(sb.filesystem.allowWrite).toEqual([folder]);
  expect(existsSync(folder)).toBe(false);
});

test("CH.13 the company hop is refused when the sandbox is missing, and on Codex; the run never starts", async () => {
  for (const [over, text] of [
    [{ customerSandboxCheck: () => "bwrap not installed" }, "sandbox"],
    [{ cfg: { workers: {}, workerEnv: {}, providers: { ownWork: "codex" } } as never }, "customer work runs only on the Claude worker with the sandbox"],
  ] as const) {
    const registry = createRegistry(); const ledger = openLedger(":memory:");
    registerDefaultProject(registry, ledger, undefined, () => 1);
    let ran = 0;
    const out = await runCompanyBrief("brief", { ...ingressDeps(registry, ledger), ...over, run: (async () => { ran++; return { ok: true, sessionId: "", summary: "x", costUsd: 0 }; }) as never });
    expect(ran).toBe(0);
    expect(out).toContain(text);
    expect(registry.list().some((s) => s.lane?.customer)).toBe(false);
  }
});

test("CH.14 /kill reaches the company-hop customer session: its control aborts the run", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunDeps | undefined; let controlBefore = false;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => {
    seen = d;
    const own = registry.list().find((s) => s.lane?.customer)!;
    const c = registry.getControl(own.id);
    controlBefore = c !== undefined;
    await c?.interrupt();
    return { ok: false, sessionId: "", summary: "stopped", costUsd: 0 };
  };
  await runCompanyBrief("brief", { ...ingressDeps(registry, ledger), run: fakeRun as never });
  expect(controlBefore).toBe(true);
  expect(seen?.abortController?.signal.aborted).toBe(true);
});

test("CH.15 the customer deps name the folders a customer may never target", () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const d = ingressToolDeps({ ...ingressDeps(registry, ledger), companyFolder: "/home/neo/agent", neoFolder: "/home/neo", cfg: { workers: {}, workerEnv: {} } as never });
  expect(d.companyFolder).toBeUndefined();
  expect(d.protectedFolders).toEqual(expect.arrayContaining(["/home/neo/agent", "/home/neo", resolve(import.meta.dir, "..")]));
});

test("CH.21 the customer-driven dispatch tool ignores the `thread` argument: no operator thread is named or filed under", async () => {
  const registry = createRegistry(); const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let seen: RunDeps | undefined;
  const fakeRun = async (_o: Order, _h: RunHandlers, d?: RunDeps): Promise<RunResult> => { seen = d; return { ok: true, sessionId: "", summary: "ok", costUsd: 0 }; };
  const filed: unknown[] = [];
  const todo = { submit: async (p: { cause?: unknown }) => { filed.push(p.cause); return "queued"; } };
  // A real operator thread exists; the customer-driven run names it.
  const m = ledger.insertMessage({ chatId: 1, role: "user", content: "operator talk", at: 1, surface: "telegram", project: "gold" });
  ledger.setMessageThread(m, m);
  const { createTrace } = await import("../src/engine/trace");
  const trace = createTrace({ ledger, registry, now: () => 5 });
  await runCompanyBrief("brief", { ...ingressDeps(registry, ledger), trace, todo: todo as never, run: fakeRun as never });
  const out = (await toolsOf(seen).dispatch!.handler({ project: "gold", task: "x", thread: trace.ref(m) }, {})) as { content: Array<{ text: string }> };
  expect(out.content[0]!.text).toBe("queued");
  expect((filed[0] as { threadId?: number } | undefined)?.threadId).not.toBe(m);
});

test("IF.19 an ingress run records the instruction check's event in the ledger", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const fakeRun = async (_o: Order, h: RunHandlers): Promise<RunResult> => {
    h.onEvent?.("instruction_files_changed", { project: "agent", folder: "/home/neo/agent", launch: "ingress", paths: ["/home/neo/agent/CLAUDE.md"], count: 1, truncated: false });
    return { ok: true, sessionId: "co-if19", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("hello", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    customerSandboxCheck: () => undefined,
    run: fakeRun as never, now: () => 2,
  });
  expect(ledger.listEvents({ kind: "instruction_files_changed" })).toHaveLength(1);
});

test("IF.19 an ingress run records only instruction_files_changed; its other run events stay out of the ledger", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  const fakeRun = async (_o: Order, h: RunHandlers): Promise<RunResult> => {
    h.onEvent?.("session_start", { folder: "/x" });
    h.onEvent?.("rate_limit_sample", { a: 1 });
    h.onEvent?.("instruction_files_changed", { project: "agent", folder: "/home/neo/agent", launch: "ingress", paths: ["/home/neo/agent/CLAUDE.md"], count: 1, truncated: false });
    return { ok: true, sessionId: "co-if19b", summary: "ok", costUsd: 0 };
  };
  await runCompanyBrief("hello", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {}, askApproval: async () => "deny", customerSandboxCheck: () => undefined,
    run: fakeRun as never, now: () => 2,
  });
  expect(ledger.listEvents({ kind: "instruction_files_changed" })).toHaveLength(1);
  expect(ledger.listEvents({ kind: "session_start" })).toHaveLength(0);
  expect(ledger.listEvents({ kind: "rate_limit_sample" })).toHaveLength(0);
});

test("an operator stop of a customer run is recorded as stopped and passes through the run's control", async () => {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  registerDefaultProject(registry, ledger, undefined, () => 1);
  let orderId = "";
  const fakeRun = async (o: Order): Promise<RunResult> => {
    orderId = o.id;
    const own = registry.list().find((s) => s.order.id === o.id)!;
    await registry.getControl(own.id)!.interrupt({ by: { kind: "operator", surface: "web" }, code: "operator_stop", at: 2 });
    throw new Error("[ede_diagnostic] result_type=user");
  };

  const out = await runCompanyBrief("draft a reply", {
    cfg: { workers: {}, workerEnv: {} } as never, ledger, registry,
    meter: createMeter({ windowBudgetUsd: 100, reservePct: 0.2 }),
    trust: openTrustStore(":memory:"),
    reply: () => {},
    askApproval: async () => "deny",
    run: fakeRun as never, now: () => 2,
  }, { tainted: true });

  expect(out).toStartWith("stopped by you from the console at");
  expect(ledger.getOutcome(orderId)?.status).toBe("stopped");
});
