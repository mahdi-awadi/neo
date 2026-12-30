import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import { test, expect } from "bun:test";
import { sessionContext, neoNotePath, recordSessionWindow, contextWindows, recordSessionContextLaunch } from "../src/engine/context-policy";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { tmpdir, homedir } from "node:os";
import { handleMessage, deliverToCompany, dispatchDepsFrom } from "../src/engine/pipeline";
import { sessionEvidence } from "../src/engine/session-status";
import { sweepStuck } from "../src/engine/watchdog";
import { waitForObservation } from "./helpers/observe";
import { configureSoloWorkers, SoloHold } from "../src/engine/solo-worker";
import { flushDispatcherInbox, liveCompanyLink } from "../src/engine/dispatch-report";
import { DEFAULT_CLAUDE_AUTH } from "../src/engine/claude-auth";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createMeter, type Meter } from "../src/engine/budget";
import { createUsageMeter } from "../src/engine/usage";
import { openTrustStore } from "../src/engine/trust";
import { captureResumeCache } from "../src/engine/resume-cache";
import { encodeCwd, trackHandoff } from "../src/engine/context-policy";
import type { NeoConfig } from "../src/config";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";
import type { RunHandlers, RunResult, SessionRun } from "../src/engine/session-runner";
import type { Order } from "../src/types";
import { profileDeps } from "../src/engine/worker-profile";

function cfg(): NeoConfig {
  return {
    telegramToken: "",
    telegramAllowFrom: [],
    geminiApiKey: "",
    botUsername: "",
    webHost: "127.0.0.1",
    webPort: 3003,
    webBindRetryMs: 15_000,
    publicUrl: "",
    companyFolder: "/tmp/agent",
    gatewaySendUrl: "",
    providers: { ownWork: "subscription", customerWork: "gemini" },
    subscriptionInteractiveReservePct: 0.2,
    workRoot: "/home",
    budgetWindowUsd: 100,
    budgetWindowMs: 3_600_000,
    agentIngressSecret: "",
    idleCloseMs: 24 * 60 * 60 * 1000,
    stitchApiKey: "",
    codebaseMemoryBin: "",
    codebaseMemoryIndexTimeoutMs: 300_000,
    meetingLink: "",
    businessName: "",
    loopSchedulerEnabled: true,
    dispatchStallMs: 0,
    workerShell: DEFAULT_WORKER_SHELL,
    dispatchGraceMs: 75_000,
    dispatchProgressMs: 600_000,
    dispatchRecoverWindowMs: 86_400_000,
    todoOnFailure: "continue",
    todoRetryBackoffMs: [],
    todoWaitAlertMs: 0,
    handoffNotesDir: "data/handoffs",
    apiRetryLadderMs: [30_000, 120_000, 480_000],
    apiRetryJitterFrac: 0.2,
    apiCooldownMs: 60_000,
    routeKeep: 20_000,
    eventsKeep: 50_000,
    decisionsKeep: 5_000,
    toolActionsKeep: 100_000,
    secretaryCron: "0 8-22/2 * * *",
    secretaryStaleHours: 24,
    codebaseMemoryListTimeoutMs: 15_000,
    inboxListDefault: 100,
    webFeedWindow: 500,
    messageRoutesCacheCap: 2_000,
    stuckAfterMs: 600_000,
    longTurnAlertMs: 1_200_000,
    alertRepeatMs: 900_000,
    drainWindowMs: 90_000,
    trustNewProjects: false,
    contextPolicy: {
      sweetSpotPct: 0.65, checkpointPct: 0.8, handoffNoteMaxChars: 20_000, handoffOrientationMaxSteps: 70,
      emergencyPct: 0.85,
      maxTurns: 200,
      maxAgeMs: 604_800_000,
      handoffTimeoutMs: 180_000,
      staleResumePct: 0.35,
      cacheTtlFallbackMs: 3_600_000,
      cacheTtlMinObservations: 5,
    },
    models: DEFAULT_MODELS,
    updates: DEFAULT_UPDATES,
    faults: DEFAULT_FAULTS,
    health: DEFAULT_HEALTH,
    sqliteBusyTimeoutMs: 5_000,
    workers: { company: { effort: "low" }, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: { effort: "low" }, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 },
    workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
    workerEnv: {},
    telegramToolSteps: false,
    telegramFloodMaxWaitMs: 30_000,
  };
}
const scratch = () => mkdtempSync(join(tmpdir(), "neo-pipe-"));

// A controllable fake live session: completes only when finish() is called.
function fakeStart(opts: { onStart?: (h: RunHandlers) => void; steersMidTurn?: boolean } = {}) {
  let resolveDone!: (r: RunResult) => void;
  const done = new Promise<RunResult>((res) => {
    resolveDone = res;
  });
  let resumeSeen: string | undefined;
  let providerSeen: unknown;
  const followUps: string[] = [];
  const timings: string[] = [];
  let codexDockerSocket: string | false | undefined;
  let codexNetworkDomains: string[] | undefined;
  const start = (_o: Order, h: RunHandlers, d?: { resume?: string; provider?: unknown; codexDockerSocket?: string | false; codexNetworkDomains?: string[] }): SessionRun => {
    resumeSeen = d?.resume;
    providerSeen = d?.provider;
    codexDockerSocket = d?.codexDockerSocket;
    codexNetworkDomains = d?.codexNetworkDomains;
    opts.onStart?.(h);
    return { followUp: (t, timing) => void (followUps.push(t), timings.push(timing)), interrupt: async () => {}, queued: () => 0, active: () => false, close: () => {}, closed: () => false, done, steersMidTurn: opts.steersMidTurn };
  };
  return { start, finish: (r: RunResult) => resolveDone(r), resumeSeen: () => resumeSeen, providerSeen: () => providerSeen, codexDockerSocket: () => codexDockerSocket, codexNetworkDomains: () => codexNetworkDomains, followUps: () => followUps, timings: () => timings };
}

function harness(over: { meter?: Meter; start?: ReturnType<typeof fakeStart>["start"] } = {}) {
  const replies: string[] = [];
  const ledger = openLedger(":memory:");
  const registry = createRegistry();
  const meter = over.meter ?? createMeter({ windowBudgetUsd: 100, reservePct: 0.2 });
  const base = {
    cfg: cfg(),
    ledger,
    registry,
    meter,
    trust: openTrustStore(":memory:"),
    reply: (_c: number, t: string) => void replies.push(t),
    askApproval: async () => "allow" as const,
    // Model the SDK's launch fact so resume tests carry the original selection, not a legacy ID.
    start: over.start ? (o: Order, handlers: RunHandlers, runDeps?: import("../src/engine/session-runner").RunDeps) => {
      const run = over.start!(o, handlers, runDeps);
      void run.done.then((result) => handlers.onEvent?.("worker_context_launch", { sdkSessionId: result.sessionId, provider: runDeps?.provider, model: runDeps?.model, effort: runDeps?.effort, contextTokens: runDeps?.contextTokens, orderSize: runDeps?.orderSize })).catch(() => {});
      return run;
    } : undefined,
  };
  return { replies, ledger, registry, meter, base };
}

test("replies with a usage hint for a non-order message when no session is live", async () => {
  const h = harness();
  await handleMessage("nonsense", 1, h.base);
  expect(h.replies.some((r) => r.includes("/open"))).toBe(true);
});

test("starts a live order, streams text, registers it, then records the outcome on completion", async () => {
  const dir = scratch();
  const f = fakeStart({ onStart: (h) => h.onMessage("doing work") });
  const h = harness({ start: f.start });

  const run = await handleMessage(`/open ${dir} do the thing`, 9, h.base);
  expect(h.replies).toContain("doing work");
  expect(h.registry.list().length).toBe(1); // registered while running

  f.finish({ ok: true, sessionId: "sdk-1", summary: "completed", costUsd: 0.02 });
  await run!.done;

  expect(h.replies.some((r) => r.includes("completed"))).toBe(true);
  const recent = h.ledger.listRecent();
  expect(h.ledger.getOutcome(recent[0].id)?.status).toBe("done");
  // The finished project stays listed as IDLE (resumable/selectable), not deleted — the
  // idle watchdog or /kill removes it later. (Removing it on completion made opened
  // projects vanish from /list and the web dashboard within a second.)
  expect(h.registry.list().length).toBe(1);
  expect(h.registry.list()[0].status).toBe("idle");
  expect(h.registry.getControl(h.registry.list()[0].id)).toBeUndefined(); // dead handle dropped
});

test("starts a new order with the configured worker SDK provider", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.providers.ownWork = "codex";

  const run = await handleMessage(`/open ${dir} use the codex adapter`, 9, h.base);

  expect(h.replies.some((r) => r.includes("(codex)"))).toBe(true);
  expect(f.providerSeen()).toBe("codex");
  f.finish({ ok: true, sessionId: "codex-thread-1", summary: "done", costUsd: 0 });
  await run!.done;
});

test("pipeline records the provider that actually minted a session id", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.providers.ownWork = "codex";
  const run = await handleMessage(`/open ${dir} read the project`, 9, h.base);
  f.finish({ ok: true, provider: "subscription", sessionId: "governed-claude", summary: "done", costUsd: 0 });
  await run!.done;
  expect(h.registry.list()[0].sdkProvider).toBe("subscription");
  expect(h.ledger.lastSessionFor(dir, 9, "subscription")).toBe("governed-claude");
  expect(h.ledger.lastSessionFor(dir, 9, "codex")).toBeUndefined();
});

test("a direct Codex project run receives only its exact named Docker opt-in", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.providers.ownWork = "codex";
  h.base.cfg.projects = {
    [basename(dir)]: { codexDockerSocket: "/run/neo/project.sock" },
    other: { codexDockerSocket: "/run/neo/other.sock" },
  };

  const run = await handleMessage(`/open ${dir} use the configured workflow`, 9, h.base);

  expect(f.codexDockerSocket()).toBe("/run/neo/project.sock");
  f.finish({ ok: true, sessionId: "codex-thread-1", summary: "done", costUsd: 0 });
  await run!.done;
});

test("a direct Codex project preserves Docker opt-out across idle resume", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.providers.ownWork = "codex";
  h.base.cfg.projects = { [basename(dir)]: { codexDockerSocket: false } };
  const run = await handleMessage(`/open ${dir} run local checks`, 4, h.base);
  expect(f.codexDockerSocket()).toBe(false);
  f.finish({ ok: true, sessionId: "sdk-docker-off", summary: "done", costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.registry.setFocus(4, h.registry.list()[0].id, "once");
  await handleMessage("check again", 4, h.base);
  expect(f.resumeSeen()).toBe("sdk-docker-off");
  expect(f.codexDockerSocket()).toBe(false);
});

test("named project network policy reaches open and refreshed idle resume only", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.providers.ownWork = "codex";
  h.base.cfg.projects = { [basename(dir)]: { codexNetworkDomains: ["github.com"] }, other: { codexNetworkDomains: ["other.example"] } };
  const run = await handleMessage(`/open ${dir} check remote`, 4, h.base);
  expect(f.codexNetworkDomains()).toEqual(["github.com"]);
  expect(f.codexDockerSocket()).toBeUndefined();
  f.finish({ ok: true, sessionId: "sdk-network", summary: "done", costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.base.cfg.projects[basename(dir)].codexNetworkDomains = ["api.github.com"];
  h.registry.setFocus(4, h.registry.list()[0].id, "once");
  await handleMessage("check again", 4, h.base);
  expect(f.resumeSeen()).toBe("sdk-network");
  expect(f.codexNetworkDomains()).toEqual(["api.github.com"]);
});

for (const socket of [false, "/run/neo/company.sock"] as const) {
  test(`default company preserves its configured Docker ${socket === false ? "opt-out" : "override"} on launch and idle resume`, async () => {
    const folder = scratch();
    const f = fakeStart();
    const h = harness({ start: f.start });
    h.base.cfg.providers.ownWork = "codex";
    h.base.cfg.companyFolder = folder;
    // A name collision gives the company a display label distinct from its config identity.
    h.registry.add({ id: "same-label", source: "neo", folder: join(scratch(), basename(folder)), task: "standby", chatId: -1, createdAt: 0 });
    const company = h.registry.add({ id: "company-docker", source: "neo", folder, task: "standby", chatId: -1, createdAt: 1 });
    h.registry.setDefault(company.id);
    h.registry.setStatus(company.id, "idle");
    expect(company.name).not.toBe(basename(folder));
    h.base.cfg.projects = {
      [basename(folder)]: { codexDockerSocket: socket },
      [company.name]: { codexDockerSocket: "/run/neo/unrelated.sock" },
    };
    const run = await handleMessage("run local checks", 9, h.base);
    expect(f.codexDockerSocket()).toBe(socket);
    expect(f.resumeSeen()).toBeUndefined();
    f.finish({ ok: true, sessionId: "sdk-company-docker", summary: "done", costUsd: 0 });
    await run!.done;
    await new Promise((r) => setTimeout(r, 0));
    await handleMessage("check again", 9, h.base);
    expect(f.resumeSeen()).toBe("sdk-company-docker");
    expect(f.codexDockerSocket()).toBe(socket);
  });
}

test("company resume does not inherit a same-named project network grant", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.base.cfg.projects = { agent: { codexNetworkDomains: ["github.com"] } };
  const def = h.registry.add({ id: "company-network", source: "neo", folder: "/home/neo/agent", task: "init", chatId: -1, createdAt: 1 }, 1);
  h.registry.setDefault(def.id);
  h.registry.setStatus(def.id, "idle");
  h.registry.setSdkSessionId(def.id, "sdk-company");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-company", ...profileDeps(h.base.cfg, "company") });
  await handleMessage("check project state", 9, h.base);
  expect(f.resumeSeen()).toBe("sdk-company");
  expect(f.codexNetworkDomains()).toBeUndefined();
});

test("logs the full conversation: inbound user text and every outbound reply", async () => {
  const dir = scratch();
  const f = fakeStart({ onStart: (h) => h.onMessage("doing work") });
  const h = harness({ start: f.start });

  const run = await handleMessage(`/open ${dir} do the thing`, 9, h.base);
  f.finish({ ok: true, sessionId: "sdk-1", summary: "completed", costUsd: 0 });
  await run!.done;

  const convo = h.ledger.conversation(9);
  expect(convo[0]).toMatchObject({ role: "user", content: `/open ${dir} do the thing` });
  expect(convo.some((m) => m.role === "assistant" && m.content === "doing work")).toBe(true);
  expect(convo.some((m) => m.role === "assistant" && m.content.includes("completed"))).toBe(true);
});

test("logs approval prompts and the operator's decision into the conversation", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (captured = h) });
  const h = harness({ start: f.start });

  await handleMessage(`/open ${dir} go`, 3, h.base);
  await captured.onEscalation("risky shell command: rm -rf build");

  const convo = h.ledger.conversation(3);
  expect(convo.some((m) => m.role === "assistant" && m.content.includes("rm -rf build"))).toBe(true);
  expect(convo.some((m) => m.role === "user" && m.content.includes("allow"))).toBe(true);
});

test("a follow-up to a completed (idle) session resumes it carrying its sdk id", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });

  const run = await handleMessage(`/open ${dir} start`, 4, h.base);
  f.finish({ ok: true, sessionId: "sdk-42", summary: "done", costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0)); // let the supervisor mark it idle
  expect(h.registry.list()[0].status).toBe("idle");

  h.registry.setFocus(4, h.registry.list()[0].id, "once"); // explicitly re-address the idle project
  await handleMessage("now do part two", 4, h.base);

  expect(f.resumeSeen()).toBe("sdk-42"); // resumed with the persisted sdk session id
  expect(h.replies.some((r) => r.toLowerCase().includes("resum"))).toBe(true);
  expect(h.registry.list().length).toBe(1); // still the same single project
});

// 23 Dec 2026: a session closed at a reload, 102 min after its last answer, and the run end posted that answer
// again as a fresh result line — "Please press Approve & build" with no plan card pending.
test("a run end does not post the last answer again when it was already shown", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (captured = h) });
  const h = harness({ start: f.start });
  const run = await handleMessage(`/open ${dir} start`, 6, h.base);
  const answer = "The plan is written. Please press Approve & build on the plan card.";
  captured.onMessage!(answer, "text");
  f.finish({ ok: true, sessionId: "sdk-42", summary: `${answer}\n`, costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0));
  expect(h.replies.filter((r) => r.includes("Approve & build")).length).toBe(1);
});

test("a run end still posts a final summary that was not shown, and any failure", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (captured = h) });
  const h = harness({ start: f.start });
  const run = await handleMessage(`/open ${dir} start`, 7, h.base);
  captured.onMessage!("working on it", "text");
  f.finish({ ok: true, sessionId: "sdk-43", summary: "all built and committed", costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0));
  expect(h.replies.some((r) => r.includes("all built and committed"))).toBe(true);
});

test("a failed run end posts its summary even when the same words were shown", async () => {
  const dir = scratch();
  let captured!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (captured = h) });
  const h = harness({ start: f.start });
  const run = await handleMessage(`/open ${dir} start`, 8, h.base);
  captured.onMessage!("stopped: token budget", "text");
  f.finish({ ok: false, sessionId: "sdk-44", summary: "stopped: token budget", costUsd: 0 });
  await run!.done;
  await new Promise((r) => setTimeout(r, 0));
  expect(h.replies.filter((r) => r.includes("stopped: token budget")).length).toBe(2);
});

test("an idle resume and a later wake on the same live control each clear the previous turn label", async () => {
  const dir = scratch();
  let clock = 1_000;
  let handlers!: RunHandlers;
  const f = fakeStart({ onStart: h => { handlers = h; } });
  const h = harness({ start: f.start });
  const base = { ...h.base, now: () => clock };
  const s = h.registry.add({ id: "idle", createdAt: 0, source: "neo", chatId: 4, folder: dir, task: "prior" }, 0);
  h.registry.noteActivity(s.id, "waiting", 10);
  h.registry.setStatus(s.id, "idle");
  h.registry.setFocus(4, s.id, "once");
  clock = 4_192_158;
  const run = await handleMessage("new work", 4, base);
  expect(s.status).toBe("running");
  expect(s.activity).toBeUndefined();
  expect(s.lastActivityAt).toBe(clock);
  handlers.onActivity!("waiting");
  clock += 700_000;
  handlers.onTurnActive!();
  expect(s.activity).toBeUndefined();
  expect(s.lastActivityAt).toBe(clock);
  f.finish({ ok: true, sessionId: "sdk-42", summary: "done", costUsd: 0 });
  await run!.done;
});

test("routes a plain-text message to the live session as a follow-up", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });

  await handleMessage(`/open ${dir} start`, 5, h.base);
  h.registry.setFocus(5, h.registry.list()[0].id, "pinned"); // explicitly address the running project
  await handleMessage("also write a README", 5, h.base);

  expect(f.followUps()).toContain("also write a README");
  expect(h.replies.some((r) => r.includes("queued for"))).toBe(true);
});

test("a free-text order with no active project routes to the default project", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  // a default (idle, resumable) project is registered — the chief-of-staff fallback
  const def = h.registry.add(
    { id: "def", source: "neo", folder: "/home/neo/agent", task: "init", chatId: -1, createdAt: 1 },
    1,
  );
  h.registry.setDefault(def.id);
  h.registry.setStatus(def.id, "idle");
  h.registry.setSdkSessionId(def.id, "sdk-def");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-def", ...profileDeps(h.base.cfg, "company") });

  await handleMessage("check docker status in eticket-v3", 9, h.base);

  expect(f.resumeSeen()).toBe("sdk-def"); // resumed the default project
  expect(h.replies.some((r) => r.includes("not an order"))).toBe(false);
  expect(h.replies.some((r) => r.toLowerCase().includes("resum"))).toBe(true);
});

// ADR-0072: a message that starts with a size override is an order for the company, not a command.
test("/quick fix the picker reaches the company as text (with its prefix); a bare /quick gets the usage line", async () => {
  const f = fakeStart();
  const tasks: string[] = [];
  const start = ((o: Order, h: RunHandlers, d?: { resume?: string }) => (tasks.push(o.task), f.start(o, h, d))) as typeof f.start;
  const h = harness({ start });
  const def = h.registry.add({ id: "def", source: "neo", folder: "/home/neo/agent", task: "init", chatId: -1, createdAt: 1 }, 1);
  h.registry.setDefault(def.id);
  h.registry.setStatus(def.id, "idle");
  h.registry.setSdkSessionId(def.id, "sdk-def");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-def", ...profileDeps(h.base.cfg, "company") });

  await handleMessage("/quick fix the picker", 9, h.base);
  expect(h.replies.some((r) => r.includes("not an order"))).toBe(false);
  expect(tasks.some((t) => t.includes("/quick fix the picker"))).toBe(true);

  const before = tasks.length;
  for (const bare of ["/quick", "/full"]) {
    const replied = h.replies.length;
    await handleMessage(bare, 9, h.base);
    expect(h.replies.slice(replied)).toContain("usage: /quick <order> (or /full <order>)");
  }
  expect(tasks.length).toBe(before);
  expect(f.followUps()).toEqual([]);
});

// The interactive reserve exists to keep headroom FOR the operator against background work, so it
// must never refuse the operator's own turn. (2026-09-13: `/open /home/waselni say hi back` was
// answered "throttled: protecting interactive headroom" after background dispatches had spent
// $42.39 against a $16 background allowance. See docs/adr/0001-*.md.)
test("starts the operator's interactive turn even when background spend is far over the reserve", async () => {
  const dir = scratch();
  const meter = createMeter({ windowBudgetUsd: 10, reservePct: 0.2 }); // background allowance $8
  meter.note({ costUsd: 42 }); // background work blew through it
  const f = fakeStart();
  const h = harness({ start: f.start, meter });

  await handleMessage(`/open ${dir} say hi back`, 1, h.base);

  expect(h.replies.some((r) => r.toLowerCase().includes("throttle"))).toBe(false);
  expect(h.replies.some((r) => r.toLowerCase().includes("headroom"))).toBe(false);
  expect(h.registry.list().length).toBe(1); // the turn actually started
});

test("does not suppress an interactive turn's API retry because background spend is over the reserve", async () => {
  const dir = scratch();
  const meter = createMeter({ windowBudgetUsd: 10, reservePct: 0.2 });
  meter.note({ costUsd: 42 });
  let handlers!: RunHandlers;
  const f = fakeStart({ onStart: (hh) => (handlers = hh) });
  const h = harness({ start: f.start, meter });
  const base = { ...h.base, sleep: () => Promise.resolve(), now: () => 1000 };

  await handleMessage(`/open ${dir} do it`, 5, base);
  handlers.onTurnComplete!({ ok: false, sessionId: "s", summary: "", costUsd: 0, apiError: "rate_limit" });

  expect(h.ledger.listEvents({ kind: "api_retry" }).length).toBe(1);
  expect(h.ledger.listEvents({ kind: "api_giveup" }).length).toBe(0);
});

test("warns with the real reset time when a rate-limit window is rejecting us, and still starts the turn", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  const now = 1_000_000;
  const resetsAt = Math.floor(now / 1000) + 3600; // one hour out, epoch SECONDS
  // `snapshot()` walks ~/.claude/projects and re-reads every transcript — far too heavy for a path
  // every operator message takes. Throwing here pins that the interactive gate reads the cheap
  // in-memory rate-limit state instead.
  const base = {
    ...h.base,
    now: () => now,
    usage: {
      snapshot: () => {
        throw new Error("snapshot() must not be called on the interactive path");
      },
      rateLimits: () => [{ status: "rejected", rateLimitType: "five_hour", resetsAt }],
      noteRateLimit: () => {},
    } as never,
  };

  await handleMessage(`/open ${dir} say hi back`, 1, base);

  const warned = h.replies.find((r) => r.includes("rate-limit"));
  expect(warned).toBeDefined();
  expect(warned).toContain(new Date(resetsAt * 1000).toUTCString());
  expect(h.replies.some((r) => r.toLowerCase().includes("headroom"))).toBe(false);
  expect(h.registry.list().length).toBe(1); // warned, not refused
});

test("rateLimits() returns the latest window per type, straight from memory", () => {
  const meter = createUsageMeter({ projectsDir: join(tmpdir(), "neo-no-such-projects-dir") });
  expect(meter.rateLimits()).toEqual([]);

  meter.noteRateLimit({ status: "rejected", rateLimitType: "five_hour", resetsAt: 42 });
  meter.noteRateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 99 }); // latest wins

  expect(meter.rateLimits()).toEqual([{ status: "allowed", rateLimitType: "five_hour", resetsAt: 99 }]);
});

// A rejected window lasts hours. The warning is advisory context for the turn the operator just
// sent, so it belongs in their own conversation — routing it "alert" would repost an identical
// line into the unmuted Decisions group on every message for the whole window.
test("routes the rate-limit warning to the operator's own chat, not the Decisions channel", async () => {
  const dir = scratch();
  const f = fakeStart();
  const replies: Array<{ text: string; priority?: string }> = [];
  const h = harness({ start: f.start });
  const now = 1_000_000;
  const base = {
    ...h.base,
    now: () => now,
    reply: (_c: number, t: string, _p?: string, priority?: string) => void replies.push({ text: t, priority }),
    usage: { rateLimits: () => [{ status: "rejected", rateLimitType: "five_hour", resetsAt: now / 1000 + 3600 }], noteRateLimit: () => {} } as never,
  };

  await handleMessage(`/open ${dir} say hi back`, 1, base);

  const warned = replies.find((r) => r.text.includes("rate-limit"));
  expect(warned).toBeDefined();
  expect(warned!.priority).toBeUndefined(); // default (progress) → the operator's own chat
});

// Most operator messages are plain text into the live/company session, which returns from the
// follow-up branch long before the order-parsing path. Warning only on `/open` misses them.
test("warns about a rejecting rate-limit window on a plain-text follow-up too, and still delivers it", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  const def = h.registry.add({ id: "def", source: "neo", folder: "/home/neo/agent", task: "init", chatId: -1, createdAt: 1 }, 1);
  h.registry.setDefault(def.id);
  h.registry.setStatus(def.id, "idle");
  h.registry.setSdkSessionId(def.id, "sdk-def");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-def", ...profileDeps(h.base.cfg, "company") });
  const now = 1_000_000;
  const resetsAt = now / 1000 + 3600;
  const usage = { rateLimits: () => [{ status: "rejected", rateLimitType: "five_hour", resetsAt }], noteRateLimit: () => {} } as never;

  // plain text — never reaches the order-parsing path, it resumes the company session
  await handleMessage("say hi back", 9, { ...h.base, now: () => now, usage });

  expect(h.replies.some((r) => r.includes("rate-limit"))).toBe(true);
  expect(f.resumeSeen()).toBe("sdk-def"); // warned, not swallowed — the turn still ran
});

test("a throttled turn records an api_retry event in the ledger (interactive scope)", async () => {
  const dir = scratch();
  let handlers!: RunHandlers;
  const f = fakeStart({ onStart: (hh) => (handlers = hh) });
  const h = harness({ start: f.start });
  const base = { ...h.base, sleep: () => Promise.resolve(), now: () => 1000 };
  await handleMessage(`/open ${dir} do it`, 5, base);
  handlers.onTurnComplete!({ ok: false, sessionId: "s", summary: "", costUsd: 0, apiError: "rate_limit" });
  const ev = h.ledger.listEvents({ kind: "api_retry" })[0];
  expect(ev.data).toMatchObject({ scope: "interactive", kind: "rate_limit", attempt: 1 });
});

test("a non-retryable turn records an api_giveup event (interactive scope)", async () => {
  const dir = scratch();
  let handlers!: RunHandlers;
  const f = fakeStart({ onStart: (hh) => (handlers = hh) });
  const h = harness({ start: f.start });
  await handleMessage(`/open ${dir} do it`, 6, { ...h.base, now: () => 1000 });
  handlers.onTurnComplete!({ ok: false, sessionId: "s", summary: "", costUsd: 0, apiError: "authentication_failed" });
  const ev = h.ledger.listEvents({ kind: "api_giveup" })[0];
  expect(ev.data).toMatchObject({ scope: "interactive", kind: "authentication_failed", attempts: 0 });
});

test("refuses a customer-source order (firewall) and never starts it", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });

  await handleMessage(`/open ${dir} do it`, 1, h.base, "customer");

  expect(h.replies.some((r) => r.includes("refused"))).toBe(true);
  expect(h.registry.list().length).toBe(0);
});

test("a long tool approval does not age the command after the worker resumes", async () => {
  let handlers!: RunHandlers, clock = 10_000;
  const f = fakeStart({ onStart: h => { handlers = h; } });
  const h = harness({ start: (...args) => ({ ...f.start(...args), active: () => true }) });
  const run = await handleMessage(`/open ${scratch()} check`, 9, {
    ...h.base, now: () => clock, askApproval: async () => {
      clock += 1_810_818;
      return "allow";
    },
  });
  const s = h.registry.list()[0]!;
  handlers.onTurnActive!();
  handlers.onActivity!("Bash: test");
  const { lastOutputAt, turnStartedAt } = s;
  await handlers.onEscalation("test");
  const released = clock;
  clock += 5_726;
  handlers.onHeartbeat!();
  const warnings: string[] = [];
  const sweep = (at: number) => sweepStuck(h.registry, {
    now: at, stuckAfterMs: 600_000, longTurnAlertMs: 1_200_000, alertRepeatMs: 900_000,
    alert: (_, text) => warnings.push(text),
  });
  sweep(released + 6_306);
  const state = sessionEvidence(h.registry, s, released + 6_306);
  const early = warnings.length;
  sweep(clock + 600_000);
  f.finish({ ok: true, sessionId: "sdk-1", summary: "done", costUsd: 0 });
  await run!.done;
  expect(early).toBe(0);
  expect(state).toMatchObject({ state: "working", lastActivityMs: 580, activityForMs: 6_306, activity: "Bash: test" });
  expect(s.turnStartedAt).toBe(turnStartedAt);
  expect(s.lastOutputAt).toBe(lastOutputAt);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("/list");
});

test("overlapping tool approvals stay held until the last answer in either order", async () => {
  for (const first of [1, 0]) {
    let handlers!: RunHandlers, clock = 20_000;
    const f = fakeStart({ onStart: h => { handlers = h; } });
    const h = harness({ start: (...args) => ({ ...f.start(...args), active: () => true }) });
    const answers = [Promise.withResolvers<"allow">(), Promise.withResolvers<"allow">()];
    const run = await handleMessage(`/open ${scratch()} check`, 9, {
      ...h.base, now: () => clock, askApproval: (_, reason) => answers[Number(reason)]!.promise,
    });
    const s = h.registry.list()[0]!;
    const prompts = [handlers.onEscalation("0")];
    clock += 1_000;
    prompts.push(handlers.onEscalation("1"));
    answers[first]!.resolve("allow");
    await prompts[first];
    const remaining = sessionEvidence(h.registry, s, clock + 1_900_000);
    clock += 2_000_000;
    answers[1 - first]!.resolve("allow");
    await prompts[1 - first];
    const resumed = sessionEvidence(h.registry, s, clock);
    f.finish({ ok: true, sessionId: "sdk-1", summary: "done", costUsd: 0 });
    await run!.done;
    expect(remaining).toMatchObject({ state: "awaiting-operator", blockedOn: { label: String(1 - first), since: 20_000 + (1 - first) * 1_000 } });
    expect(resumed).toMatchObject({ state: "working", lastActivityMs: 0 });
  }
});

test("wires worker escalations through askApproval", async () => {
  const dir = scratch();
  let asked = "";
  let captured!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (captured = h) });
  const h = harness({ start: f.start });
  const base = { ...h.base, askApproval: async (_c: number, reason: string) => ((asked = reason), "allow" as const) };

  await handleMessage(`/open ${dir} go`, 3, base);
  const decision = await captured.onEscalation("risky shell command: rm -rf build");

  expect(asked).toContain("rm");
  expect(decision).toBe("allow");
});

// A never-completing fake whose follow-ups are captured per folder (for focus/routing tests).
function routingStart(followed: string[]) {
  return (o: Order, _h: RunHandlers): SessionRun => ({
    followUp: (t) => void followed.push(`${o.folder}:${t}`),
    interrupt: async () => {},
    queued: () => 0,
    active: () => false,
    close: () => {},
    closed: () => false,
    done: new Promise<RunResult>(() => {}),
  });
}

// Register an always-on company (default) so a reverted/unfocused chat has somewhere to land.
function withCompany(h: ReturnType<typeof harness>, followed: string[]): string {
  const companyDir = scratch();
  const company = h.registry.add(
    { id: "company", source: "neo", folder: companyDir, task: "standby", chatId: -1, createdAt: 0 },
    0,
  );
  h.registry.setDefault(company.id);
  h.registry.setStatus(company.id, "running"); // running so a plain message follows-up (captured)
  h.registry.attachControl(company.id, {
    followUp: (t) => void followed.push(`${companyDir}:${t}`),
    interrupt: async () => {},
    queued: () => 0,
  });
  return companyDir;
}

test("a follow-up routes to a one-shot-focused project", async () => {
  const dirA = scratch();
  const dirB = scratch();
  const followed: string[] = [];
  const h = harness({ start: routingStart(followed) });
  await handleMessage(`/open ${dirA} a`, 5, h.base);
  await handleMessage(`/open ${dirB} b`, 5, h.base);

  const aId = h.registry.list().find((s) => s.order.folder === dirA)!.id;
  h.registry.setFocus(5, aId, "once");
  await handleMessage("keep going", 5, h.base);

  expect(followed).toContain(`${dirA}:keep going`);
});

test("one-shot focus reverts to the company after ONE message", async () => {
  const dirA = scratch();
  const followed: string[] = [];
  const h = harness({ start: routingStart(followed) });
  const companyDir = withCompany(h, followed);
  await handleMessage(`/open ${dirA} a`, 5, h.base);
  const aId = h.registry.list().find((s) => s.order.folder === dirA)!.id;

  h.registry.setFocus(5, aId, "once");
  await handleMessage("first — goes to the project", 5, h.base);
  await handleMessage("second — should go to the company", 5, h.base);

  expect(followed).toContain(`${dirA}:first — goes to the project`);
  expect(followed).toContain(`${companyDir}:second — should go to the company`);
  expect(h.registry.getFocus(5)).toBeUndefined(); // focus consumed
});

test("a pinned project keeps receiving follow-ups until unpinned", async () => {
  const dirA = scratch();
  const followed: string[] = [];
  const h = harness({ start: routingStart(followed) });
  const companyDir = withCompany(h, followed);
  await handleMessage(`/open ${dirA} a`, 5, h.base);
  const aId = h.registry.list().find((s) => s.order.folder === dirA)!.id;

  h.registry.setFocus(5, aId, "pinned");
  await handleMessage("one", 5, h.base);
  await handleMessage("two", 5, h.base);
  h.registry.clearFocus(5);
  await handleMessage("three — back to company", 5, h.base);

  expect(followed).toContain(`${dirA}:one`);
  expect(followed).toContain(`${dirA}:two`);
  expect(followed).toContain(`${companyDir}:three — back to company`);
});

test("a working project's follow-up reply reports the real state, not an opaque 'busy'", async () => {
  const dirA = scratch();
  const followed: string[] = [];
  const h = harness({ start: routingStart(followed) });
  await handleMessage(`/open ${dirA} a`, 5, h.base);
  const a = h.registry.list().find((s) => s.order.folder === dirA)!;
  // A turn is genuinely in flight — that, not the registry's lifetime `status`, is what "busy" means.
  h.registry.attachControl(a.id, { followUp: () => {}, interrupt: async () => {}, queued: () => 1, active: () => true });
  h.registry.noteActivity(a.id, "running tests", 110_000);
  h.registry.setFocus(5, a.id, "pinned");

  await handleMessage("status?", 5, { ...h.base, now: () => 120_000 });

  const line = h.replies.find((r) => r.includes("queued for"))!;
  expect(line).toContain("working");
  expect(line).toContain("running tests");
  expect(line).toContain("last activity 0s ago"); // delivering the brief is itself an interaction
  expect(line).toContain("1 queued");
  expect(line).not.toContain("wedged");
});

test("a follow-up into a project sitting between turns says idle, not busy or wedged", async () => {
  const dirA = scratch();
  const followed: string[] = [];
  const h = harness({ start: routingStart(followed) }); // its control reports active() === false
  await handleMessage(`/open ${dirA} a`, 5, h.base);
  const a = h.registry.list().find((s) => s.order.folder === dirA)!;
  h.registry.noteActivity(a.id, "waiting", 0);
  h.registry.setFocus(5, a.id, "pinned");

  await handleMessage("status?", 5, { ...h.base, now: () => 10 * 60 * 60 * 1000 });

  const line = h.replies.find((r) => r.includes("queued for"))!;
  expect(line).toContain("idle");
  expect(line).toContain("nothing in flight");
  expect(line).not.toContain("wedged");
});

test("resumes when a prior session id exists for the folder/chat", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.ledger.recordOrder({ id: "prev", source: "neo", folder: dir, task: "t", chatId: 7, createdAt: 1 });
  h.ledger.recordSession("prev", "sdk-prev");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-prev", ...profileDeps(h.base.cfg, "project") });

  await handleMessage(`/open ${dir} continue`, 7, h.base);

  expect(f.resumeSeen()).toBe("sdk-prev");
  expect(h.replies.some((r) => r.toLowerCase().includes("resum"))).toBe(true);
});

test("operator reopen uses the same durable recovery for an expired completed session", async () => {
  const dir = scratch();
  const prior = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = scratch();
    mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, "projects"));
    expect(Bun.spawnSync(["git", "init", "-q", dir]).success).toBe(true);
    const f = fakeStart();
    const h = harness({ start: f.start });
    h.ledger.recordOrder({ id: "prior", source: "neo", folder: dir, task: "earlier", chatId: 7, createdAt: 1 });
    h.ledger.recordSession("prior", "missing-id", "subscription");
    h.ledger.recordOutcome("prior", "done", "complete");
    const run = await handleMessage(`/open ${dir} continue`, 7, h.base);
    expect(run).toBeTruthy();
    expect(f.resumeSeen()).toBeFalsy();
    expect(h.ledger.listContextEvents({ folder: dir }).some(e => e.reason === "expired-session")).toBe(true);
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prior;
  }
});

test("ADR-0167: operator reopen releases a failed session with an empty transcript", async () => {
  const dir = scratch();
  const prior = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = scratch();
    mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, "projects"));
    expect(Bun.spawnSync(["git", "init", "-q", dir]).success).toBe(true);
    const transcripts = join(process.env.CLAUDE_CONFIG_DIR, "projects", encodeCwd(dir));
    mkdirSync(transcripts);
    writeFileSync(join(transcripts, "empty-id.jsonl"), "");
    const f = fakeStart();
    const h = harness({ start: f.start });
    h.ledger.recordOrder({ id: "prior", source: "neo", folder: dir, task: "earlier", chatId: 7, createdAt: 1 });
    h.ledger.recordSession("prior", "empty-id", "subscription");
    h.ledger.recordOutcome("prior", "error", "failed");
    const run = await handleMessage(`/open ${dir} continue`, 7, h.base);
    expect(run).toBeTruthy();
    expect(f.resumeSeen()).toBeFalsy();
    expect(h.ledger.listContextEvents({ folder: dir }).some(e => e.reason === "expired-session")).toBe(true);
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prior;
  }
});

test("worker output touches the session so producing output counts as activity", async () => {
  let handlers: RunHandlers | undefined;
  const fs = fakeStart({ onStart: (h) => (handlers = h) });
  const h = harness({ start: fs.start });
  let clock = 1000;
  await handleMessage("/open " + scratch() + " do work", 7, { ...h.base, now: () => clock });

  const id = h.registry.list()[0].id;
  clock = 5000;
  handlers!.onMessage("progress line"); // worker emits output at t=5000

  expect(h.registry.get(id)?.lastActivityAt).toBe(5000);
});

test("onActivity refreshes lastActivityAt (activity IS activity, not just onMessage)", async () => {
  let handlers: RunHandlers | undefined;
  const fs = fakeStart({ onStart: (h) => (handlers = h) });
  const h = harness({ start: fs.start });
  let clock = 1000;
  await handleMessage("/open " + scratch() + " do work", 7, { ...h.base, now: () => clock });

  const id = h.registry.list()[0].id;
  clock = 6000;
  handlers!.onActivity?.("Bash: bun test"); // activity only, no onMessage

  expect(h.registry.get(id)?.lastActivityAt).toBe(6000);
});

test("a trusted project auto-approves: onAutoApprove records to the ledger and replies", async () => {
  let handlers: RunHandlers | undefined;
  const fs = fakeStart({ onStart: (h) => (handlers = h) });
  const folder = scratch();
  const trust = openTrustStore(":memory:");
  trust.setTrust(folder, true);
  const h = harness({ start: fs.start });

  await handleMessage("/open " + folder + " do it", 7, { ...h.base, trust });

  expect(handlers!.autoApprove?.()).toBe(true);
  handlers!.onAutoApprove?.("risky shell command: git push");

  const orderId = h.ledger.listRecent(1)[0].id;
  expect(h.ledger.autoApprovalsFor(orderId)).toContain("risky shell command: git push");
  expect(h.replies.some((r) => r.includes("auto-approved"))).toBe(true);
});

test("pre-resume: clear verdict starts fresh instead of resuming a near-full session", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.ledger.recordOrder({ id: "p1", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h.ledger.recordSession("p1", "fat-id");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "fat-id", ...profileDeps(h.base.cfg, "project") });

  await handleMessage(`/open ${dir} continue`, 9, {
    ...h.base,
    signals: () => ({ occupancy: 0.9, turns: 10, ageMs: 0, idleMs: 0 }), // emergency
  });

  expect(f.resumeSeen()).toBeUndefined(); // fresh, not resumed
  expect(h.ledger.lastSessionFor(dir, 9)).toBeUndefined(); // cleared
  expect(h.ledger.listContextEvents()[0]?.verdict).toBe("clear");
});

test("pre-resume: handoff verdict runs the handoff first, then starts fresh", async () => {
  const dir = scratch();
  const calls: string[] = [];
  const start = (_o: Order, _h: RunHandlers, d?: { resume?: string }): SessionRun => {
    calls.push(`start:${d?.resume ?? "fresh"}`);
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
  };
  const h = harness({ start });
  h.ledger.recordOrder({ id: "p2", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h.ledger.recordSession("p2", "fat-2");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "fat-2", ...profileDeps(h.base.cfg, "project") });

  await handleMessage(`/open ${dir} continue`, 9, {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async (s) => {
      calls.push("handoff");
      h.ledger.clearSessionsFor(s.order.folder);
    },
  });

  expect(calls[0]).toBe("handoff");
  expect(calls[1]).toBe("start:fresh");
});

test("pre-resume gate: a configured windowTokensByModel flips the verdict (real sessionContext with an isolated transcript root — proves the cfg override actually reaches this gate, not just sessionContext's own math)", async () => {
  const dir = scratch();
  const sdkId = "sdk-window-override";
  // Measure a real isolated transcript; preserve the pipeline-supplied window options.
  const projectsDir=scratch();
  const transcriptDir = join(projectsDir, encodeCwd(dir));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, `${sdkId}.jsonl`),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { model: "big-model", usage: { input_tokens: 150_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }),
  );
  try {
    // cfg says "big-model" has a 200k window: 150_000 / 200_000 = 0.75 >= sweetSpotPct (0.65) → "handoff".
    // (A guessed window would drive no band rule at all — ADR-0021 — so both halves set the window.)
    const f1 = fakeStart();
    const h1 = harness({ start: f1.start });
    h1.ledger.recordOrder({ id: "d1", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
    h1.ledger.recordSession("d1", sdkId);
    const calls: string[] = [];
    const cfg1 = { ...h1.base.cfg, contextPolicy: { ...h1.base.cfg.contextPolicy, windowTokensByModel: { "big-model": 200_000 } } };
    await handleMessage(`/open ${dir} continue`, 9, {
      ...h1.base,
      signals:(folder,id,opts)=>sessionContext(folder,id,{...opts,projectsDir}),
      cfg: cfg1,
      handoff: async (s) => {
        calls.push("handoff");
        h1.ledger.clearSessionsFor(s.order.folder);
      },
    });
    expect(calls).toEqual(["handoff"]); // 200k override → handoff, same transcript
    expect(f1.resumeSeen()).toBeUndefined(); // fresh, not resumed

    // SAME transcript, but cfg now overrides "big-model"'s window to 1,000,000 tokens:
    // 150_000 / 1_000_000 = 0.15 — well under sweetSpotPct → "keep" instead.
    const f2 = fakeStart();
    const h2 = harness({ start: f2.start });
    h2.ledger.recordOrder({ id: "d2", source: "neo", folder: dir, task: "x", chatId: 10, createdAt: 0 });
    h2.ledger.recordSession("d2", sdkId);
    const cfg2 = { ...h2.base.cfg, contextPolicy: { ...h2.base.cfg.contextPolicy, windowTokensByModel: { "big-model": 1_000_000 } } };
    await handleMessage(`/open ${dir} continue`, 10, { ...h2.base, cfg: cfg2,signals:(folder,id,opts)=>sessionContext(folder,id,{...opts,projectsDir}) });
    expect(f2.resumeSeen()).toBe(sdkId); // kept — actually resumed with the persisted sdk session id
  } finally {
    rmSync(transcriptDir, { recursive: true, force: true });
  }
});

// ADR-0013 — the live bug: a 547k-token Opus 5.5 session (real window 1M) read as 274% of the 200k
// default, so every resume gate returned `clear` and dropped the session with no handoff note.
test("pre-resume gate: the SDK-reported 1M window avoids emergency clear before a safe ordinary-profile transition", async () => {
  const dir = scratch();
  const sdkId = "sdk-reported-window";
  const projectsDir=scratch();
  const transcriptDir = join(projectsDir, encodeCwd(dir));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, `${sdkId}.jsonl`),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 2, cache_read_input_tokens: 546_145, cache_creation_input_tokens: 1_572 } },
    }),
  );
  try {
    const f = fakeStart();
    const h = harness({ start: f.start });
    recordSessionWindow(h.ledger, sdkId, "claude-opus-5-5", 1_000_000);
    h.ledger.recordOrder({ id: "d1", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
    h.ledger.recordSession("d1", sdkId);
    recordSessionContextLaunch(h.ledger, { sdkSessionId: sdkId, ...profileDeps(h.base.cfg, "project", { orderSize: "big", contextTokens: 1000000 }) });
    let handoffs = 0;
    await handleMessage(`/open ${dir} continue`, 9, {
      ...h.base,
      signals:(folder,id,opts)=>sessionContext(folder,id,{...opts,projectsDir}),
      handoff: async (prior, _policy, deps) => {
        handoffs++;
        const measured = (await import("../src/engine/context-policy")).sessionContext(dir, sdkId, { projectsDir, windowTokensByModel: contextWindows(h.ledger, undefined, sdkId) });
        expect(measured.contextTokens).toBe(547719);
        expect(measured.occupancy).toBeCloseTo(0.547719);
        expect(deps.decision).toMatchObject({ verdict: "handoff", reason: "context-downgrade" });
        expect(deps.requireContinuity).toBe(true);
        h.ledger.clearSessionsFor(prior.order.folder); // fake successful durable warm note
      },
    });
    expect(handoffs).toBe(1);
    expect(f.resumeSeen()).toBeUndefined(); // the ordinary query starts only after the warm boundary
    expect(h.ledger.listContextEvents()).toEqual([]); // no emergency clear recorded
  } finally {
    rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test("a session's SDK-reported context window is recorded in the ledger", async () => {
  const f = fakeStart({ onStart: (hd) => hd.onContextWindow?.("claude-opus-5-5", 1_000_000, "fact-session") });
  const h = harness({ start: f.start });
  await handleMessage(`/open ${scratch()} go`, 9, h.base);
  expect(contextWindows(h.ledger, undefined, "fact-session")).toEqual({ "claude-opus-5-5": 1_000_000 });
  expect(h.ledger.modelWindows()).toEqual({});
});

test("fresh start reads HANDOFF.md when it exists", async () => {
  const dir = scratch();
  writeFileSync(join(dir, "HANDOFF.md"), "state");
  let seenTask = "";
  const start = (o: Order): SessionRun => {
    seenTask = o.task;
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
  };
  const h = harness({ start });

  await handleMessage(`/open ${dir} continue the work`, 9, h.base);

  expect(seenTask.startsWith("Read HANDOFF.md first")).toBe(true);
});

test("no memory snapshot: a leftover memory/MEMORY.md is never injected into the first prompt (Phase 2 retired, ADR-0100)", async () => {
  const dir = scratch();
  mkdirSync(join(dir, "memory"));
  writeFileSync(join(dir, "memory", "MEMORY.md"), "§ should never be injected");
  let seenTask = "";
  const start = (o: Order): SessionRun => {
    seenTask = o.task;
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
  };
  const h = harness({ start });

  await handleMessage(`/open ${dir} continue the work`, 9, h.base);

  expect(seenTask).toBe("continue the work");
});

test("a second message during a slow pre-resume handoff joins the one resume, not a double-resume", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });

  // Get a real idle, resumable registry entry first (mirrors "a follow-up to a completed
  // (idle) session resumes it" above) — this is the branch F3 targets.
  const opened = await handleMessage(`/open ${dir} start`, 4, h.base);
  f.finish({ ok: true, sessionId: "sdk-1", summary: "done", costUsd: 0 });
  await opened!.done;
  await new Promise((r) => setTimeout(r, 0)); // let the supervisor mark it idle
  expect(h.registry.list()[0].status).toBe("idle");
  // Pin the project so BOTH plain messages address it (the F3 double-resume window under one focus).
  h.registry.setFocus(4, h.registry.list()[0].id, "pinned");

  let releaseHandoff!: () => void;
  const blocked = new Promise<void>((res) => {
    releaseHandoff = res;
  });
  let startCount = 0;
  const tasks: string[] = [];
  const countingStart: typeof f.start = (o, hn, d) => {
    startCount++;
    tasks.push(o.task);
    return f.start(o, hn, d);
  };
  const base = {
    ...h.base,
    start: countingStart,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }), // handoff verdict
    handoff: async () => {
      await blocked; // simulate a slow (bounded) handoff turn
    },
  };

  const first = handleMessage("continue please", 4, base); // triggers idle-resume + handoff
  await new Promise((r) => setTimeout(r, 0)); // let it reach the await
  await handleMessage("second message while resuming", 4, base);

  expect(h.replies.some((r) => r.includes("fresh session gets this too"))).toBe(true);
  expect(h.replies.some((r) => r.toLowerCase().includes("try again") || r.includes("send that again"))).toBe(false);
  expect(startCount).toBe(0); // no start yet — still blocked on handoff

  releaseHandoff();
  await first;
  await new Promise((r) => setTimeout(r, 0));
  expect(startCount).toBe(1); // exactly one start, once the handoff released
  expect(tasks[0]).toContain("continue please");
  expect(tasks[0]).toContain("second message while resuming");
});

test("post-completion handoff fires when the finished session is fat", async () => {
  const dir = scratch();
  let resolveDone!: (r: RunResult) => void;
  const done = new Promise<RunResult>((res) => {
    resolveDone = res;
  });
  const start = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, done }) as unknown as SessionRun;
  let handoffCalled = false;
  const h = harness({ start });

  await handleMessage(`/open ${dir} work`, 9, {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async () => {
      handoffCalled = true;
    },
  });
  resolveDone({ ok: true, sessionId: "s-done", summary: "done", costUsd: 0 });
  await new Promise((r) => setTimeout(r, 0));

  expect(handoffCalled).toBe(true);
});

// --- LEARNED cache-TTL observation recording (2026-07-23 review finding: reading the transcript's
// LAST turn instead of the FIRST post-resume turn would starve the misses bucket, since a later
// turn in the same run already hits the cache the first turn just rewarmed). ---

// Real transcripts are newline-terminated on EVERY line, including the last (`~/.claude/projects/
// .../*.jsonl` always ends `}\n`) — a fixture that omits the final "\n" sidesteps the trailing-
// newline off-by-one that `.split("\n")` introduces (a naive count picks up a phantom trailing ""
// element). These fixtures deliberately match that real byte layout: every write/append ends
// its last line with "\n" too.
function assistantLine(cacheRead: number): string {
  return JSON.stringify({ type: "assistant", message: { usage: { cache_read_input_tokens: cacheRead } } }) + "\n";
}

test("resume records a cache observation from the FIRST post-resume turn, not a later one in the same run", async () => {
  const dir = scratch();
  const projectsDir = scratch(); // stand-in for ~/.claude/projects, isolated from the real homedir
  const sdkId = "sdk-cache-1";
  const transcriptDir = join(projectsDir, encodeCwd(dir));
  mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = join(transcriptDir, `${sdkId}.jsonl`);
  // Pre-resume transcript: one prior turn, newline-terminated like a real transcript — its byte length
  // is the boundary a post-resume scan must start strictly AFTER.
  writeFileSync(transcriptPath, assistantLine(999));

  const seams = {
    captureCache: (folder: string, id: string) => captureResumeCache(folder, id, { projectsDir }),
  };

  // Open + finish so the session is idle/resumable with its sdk id persisted.
  let resolve1!: (r: RunResult) => void;
  const done1 = new Promise<RunResult>((res) => (resolve1 = res));
  const start1 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done1 }) as unknown as SessionRun;
  const h = harness({ start: start1 });
  const opened = await handleMessage(`/open ${dir} start`, 4, { ...h.base, ...seams });
  resolve1({ ok: true, sessionId: sdkId, summary: "done", costUsd: 0 });
  await opened!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.registry.setFocus(4, h.registry.list()[0].id, "once");

  let resolve2!: (r: RunResult) => void;
  const done2 = new Promise<RunResult>((res) => (resolve2 = res));
  const start2 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done2 }) as unknown as SessionRun;
  const resumed = await handleMessage("continue", 4, {
    ...h.base,
    start: start2,
    ...seams,
    signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 999 }), // well under every threshold → "keep"
  });
  // Only NOW (after the gate has already read the pre-resume line count) simulate the SDK
  // appending this resume's turns, each newline-terminated like a real transcript: the FIRST is a
  // real cache miss (0); a LATER turn in the SAME run already re-hit the cache the first turn just
  // warmed. The old (last-turn) bug, and the trailing-newline off-by-one that survived its fix,
  // would both have landed on this LATER turn and recorded hit:true — this pins hit:false instead.
  appendFileSync(transcriptPath, assistantLine(0) + assistantLine(500));
  resolve2({ ok: true, sessionId: sdkId, summary: "done again", costUsd: 0 });
  await resumed!.done;
  await new Promise((r) => setTimeout(r, 0));

  const obs = h.ledger.listCacheObservations(10);
  expect(obs).toHaveLength(1);
  expect(obs[0]).toMatchObject({ gapMs: 999, hit: false }); // first post-resume turn's cache_read was 0
});

test("resume finds a SINGLE appended post-resume turn (no off-by-one when there's only one new line)", async () => {
  const dir = scratch();
  const projectsDir = scratch();
  const sdkId = "sdk-cache-3";
  const transcriptDir = join(projectsDir, encodeCwd(dir));
  mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = join(transcriptDir, `${sdkId}.jsonl`);
  writeFileSync(transcriptPath, assistantLine(999)); // pre-resume, newline-terminated

  const seams = {
    captureCache: (folder: string, id: string) => captureResumeCache(folder, id, { projectsDir }),
  };

  let resolve1!: (r: RunResult) => void;
  const done1 = new Promise<RunResult>((res) => (resolve1 = res));
  const start1 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done1 }) as unknown as SessionRun;
  const h = harness({ start: start1 });
  const opened = await handleMessage(`/open ${dir} start`, 5, { ...h.base, ...seams });
  resolve1({ ok: true, sessionId: sdkId, summary: "done", costUsd: 0 });
  await opened!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.registry.setFocus(5, h.registry.list()[0].id, "once");

  let resolve2!: (r: RunResult) => void;
  const done2 = new Promise<RunResult>((res) => (resolve2 = res));
  const start2 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done2 }) as unknown as SessionRun;
  const resumed = await handleMessage("continue", 5, {
    ...h.base,
    start: start2,
    ...seams,
    signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 42 }),
  });
  // Exactly ONE post-resume turn appended — a stale `afterLine` (one index too far) would land past
  // it and no-op (lossy but safe); the fix must still find it.
  appendFileSync(transcriptPath, assistantLine(777));
  resolve2({ ok: true, sessionId: sdkId, summary: "done again", costUsd: 0 });
  await resumed!.done;
  await new Promise((r) => setTimeout(r, 0));

  const obs = h.ledger.listCacheObservations(10);
  expect(obs).toHaveLength(1);
  expect(obs[0]).toMatchObject({ gapMs: 42, hit: true }); // the single new turn's cache_read was 777 (> 0)
});

test("a forked resume (SDK returned a NEW session id, not the one resumed) records NOTHING — a fresh transcript's first turn is cold by construction, not a real idle-gap miss", async () => {
  const dir = scratch();
  const projectsDir = scratch();
  const sdkId = "sdk-cache-fork-1";
  const forkedId = "sdk-cache-fork-2";
  const transcriptDir = join(projectsDir, encodeCwd(dir));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(transcriptDir, `${sdkId}.jsonl`), assistantLine(999)); // pre-resume, newline-terminated

  let cacheReadCalls = 0;
  const seams = {
    captureCache: (folder: string, id: string) => {
      const probe = captureResumeCache(folder, id, { projectsDir });
      return () => { cacheReadCalls++; return probe?.(); };
    },
  };

  let resolve1!: (r: RunResult) => void;
  const done1 = new Promise<RunResult>((res) => (resolve1 = res));
  const start1 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done1 }) as unknown as SessionRun;
  const h = harness({ start: start1 });
  const opened = await handleMessage(`/open ${dir} start`, 7, { ...h.base, ...seams });
  resolve1({ ok: true, sessionId: sdkId, summary: "done", costUsd: 0 });
  await opened!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.registry.setFocus(7, h.registry.list()[0].id, "once");

  let resolve2!: (r: RunResult) => void;
  const done2 = new Promise<RunResult>((res) => (resolve2 = res));
  const start2 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done2 }) as unknown as SessionRun;
  const resumed = await handleMessage("continue", 7, {
    ...h.base,
    start: start2,
    ...seams,
    signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 42 }), // well under every threshold → "keep"
  });
  // The SDK forked: we asked to resume sdkId, but the run reports a DIFFERENT session id — a brand
  // new transcript file whose first turn is cold BY CONSTRUCTION (fresh cache, not a real idle-gap
  // miss). Give it a real cache-miss-shaped first turn so this proves the fix skips a REAL-looking
  // read too, not just one that happens to fail open because the file is missing.
  writeFileSync(join(transcriptDir, `${forkedId}.jsonl`), assistantLine(0));
  resolve2({ ok: true, sessionId: forkedId, summary: "done again", costUsd: 0 });
  await resumed!.done;
  await new Promise((r) => setTimeout(r, 0));

  expect(cacheReadCalls).toBe(0); // skip, don't guess — the forked case is never even inspected
  expect(h.ledger.listCacheObservations(10)).toHaveLength(0); // and never poisoned with a false miss
});

test("resume records nothing when the pre-resume boundary cannot be measured (fail-open, no false miss)", async () => {
  const dir = scratch();
  const sdkId = "sdk-cache-2";
  const missingProjectsDir = join(scratch(), "does-not-exist"); // never created — every read fails open
  const seams = {
    captureCache: (folder: string, id: string) => captureResumeCache(folder, id, { projectsDir: missingProjectsDir }),
  };

  let resolve1!: (r: RunResult) => void;
  const done1 = new Promise<RunResult>((res) => (resolve1 = res));
  const start1 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done1 }) as unknown as SessionRun;
  const h = harness({ start: start1 });
  const opened = await handleMessage(`/open ${dir} start`, 6, { ...h.base, ...seams });
  resolve1({ ok: true, sessionId: sdkId, summary: "done", costUsd: 0 });
  await opened!.done;
  await new Promise((r) => setTimeout(r, 0));
  h.registry.setFocus(6, h.registry.list()[0].id, "once");

  let resolve2!: (r: RunResult) => void;
  const done2 = new Promise<RunResult>((res) => (resolve2 = res));
  const start2 = (): SessionRun =>
    ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, close: () => {}, done: done2 }) as unknown as SessionRun;
  const resumed = await handleMessage("continue", 6, {
    ...h.base,
    start: start2,
    ...seams,
    signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 999 }),
  });
  resolve2({ ok: true, sessionId: sdkId, summary: "done again", costUsd: 0 });
  await resumed!.done;
  await new Promise((r) => setTimeout(r, 0));

  expect(h.ledger.listCacheObservations(10)).toEqual([]);
});

test("startSession wires onActivity into registry.noteActivity", async () => {
  let captured: RunHandlers | undefined;
  const fakeStartFn = (_o: Order, h: RunHandlers) => {
    captured = h;
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
  };
  const h = harness({ start: fakeStartFn as never });
  await handleMessage("/open " + scratch() + " do a thing", 7, h.base);
  const session = h.registry.list()[0];
  captured?.onActivity?.("Bash: bun test");
  expect(h.registry.get(session.id)?.activity?.label).toBe("Bash: bun test");
});

// --- ADR-0007: dispatch results always reach the company (the dispatcher). ---

function idleCompany(h: Pick<ReturnType<typeof harness>, "registry" | "ledger"> & { base: { cfg: NeoConfig } }) {
  const def = h.registry.add({ id: "def", source: "neo", folder: "/home/neo/agent", task: "init", chatId: -1, createdAt: 1 }, 1);
  h.registry.setDefault(def.id);
  h.registry.setStatus(def.id, "idle");
  h.registry.setSdkSessionId(def.id, "sdk-def");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "sdk-def", ...profileDeps(h.base.cfg, "company") });
  return def;
}

for (const consumed of [false, true]) {
  test(`an automatic dispatcher wake failing ${consumed ? "after" : "before"} first input settles only its own reports`, async () => {
    let hooks!: RunHandlers;
    const f = fakeStart({ onStart: handlers => { hooks = handlers; } });
    const h = harness({ start: f.start });
    const company = idleCompany(h);
    const queued = (text: string) => h.ledger.queueDispatcherReport("p", text, 1);
    queued("owned");
    const link = dispatchDepsFrom(h.base, 9).dispatcher!;
    expect(await flushDispatcherInbox(h.ledger, link, 2)).toBe(true);
    expect(h.ledger.pendingDispatcherReports()).toHaveLength(0);
    const other = queued("another delivery");
    h.ledger.setDispatcherReportsDelivered([other], 3);
    queued("new");
    if (consumed) hooks.onFirstInput?.();
    f.finish({ ok: false, summary: "failed", costUsd: 0, sessionId: "" });
    await waitForObservation("automatic company wake completion", () => !h.registry.getControl(company.id));
    expect(h.ledger.pendingDispatcherReports().map(r => r.text)).toEqual(consumed ? ["new"] : ["owned", "new"]);
  });
}

test("deliverToCompany with wake resumes an idle company with the report, quietly", async () => {
  const seen: string[] = [];
  const f = fakeStart();
  const start = (o: Order, hh: RunHandlers, d?: { resume?: string }) => (seen.push(o.task), f.start(o, hh, d));
  const h = harness({ start: start as never });
  idleCompany(h);
  const ok = await deliverToCompany("[dispatch result] eticket-v3: done", 9, h.base, { wake: true });
  expect(ok).toBe(true);
  expect(f.resumeSeen()).toBe("sdk-def");
  expect(seen).toEqual(["[dispatch result] eticket-v3: done"]);
  expect(h.replies).toHaveLength(0); // no "resuming…" chatter per report
});

test("solo keeps automatic reports in the inbox while background turns lack reserve, live or idle", async () => {
  for (const provider of ["subscription", "codex"] as const) {
    const f = fakeStart();
    const h = harness({ start: f.start });
    h.base.cfg.providers.ownWork = provider;
    h.base.cfg.claudeAuth = DEFAULT_CLAUDE_AUTH;
    h.base.cfg.solo = { enabled: true, overageDisabledUntil: { [provider]: new Date(Date.now() + 60_000).toISOString() } };
    const def = idleCompany(h);
    h.registry.setSdkSessionId(def.id, "fixture", provider);
    configureSoloWorkers({ cfg: h.base.cfg, limits: () => [] });
    try {
      expect(await deliverToCompany("result", 9, h.base, { wake: true })).toBe(false);
      expect(f.resumeSeen()).toBeUndefined();
      const seen: string[] = [];
      h.registry.setStatus(def.id, "running");
      h.registry.attachControl(def.id, { followUp: t => void seen.push(t), interrupt: async () => {} });
      h.ledger.queueDispatcherReport("sample", "result", 2);
      expect(await flushDispatcherInbox(h.ledger, liveCompanyLink(h.registry), 3)).toBe(false);
      expect(h.ledger.pendingDispatcherReports()).toHaveLength(1);
      expect(await deliverToCompany("progress", 9, h.base, { wake: false })).toBe(false);
      expect(seen).toEqual([]);
    } finally { configureSoloWorkers(undefined); }
  }
});

test("solo allows an automatic company wake with fresh readings and labels its work as background", async () => {
  const started: string[] = [];
  const f = fakeStart();
  const h = harness({ start: (order, handlers, d) => {
    started.push((d as import("../src/engine/session-runner").RunDeps | undefined)?.spend?.labels.workClass ?? "");
    return f.start(order, handlers, d);
  } });
  idleCompany(h);
  const now = Date.now();
  h.base.cfg.claudeAuth = DEFAULT_CLAUDE_AUTH;
  h.base.cfg.solo = { enabled: true, overageDisabledUntil: { subscription: new Date(now + 60_000).toISOString() } };
  configureSoloWorkers({ cfg: h.base.cfg, limits: () => ["five_hour", "seven_day"].map(rateLimitType =>
    ({ rateLimitType, sampledAt: now, resetsAt: now / 1000 + 1200, utilization: .25 })) });
  try {
    expect(await deliverToCompany("result", 9, h.base, { wake: true })).toBe(true);
    expect(started).toEqual(["background"]);
  } finally {
    f.finish({ ok: true, summary: "", costUsd: 0, sessionId: "" });
    configureSoloWorkers(undefined);
  }
});

test("a held follow-up tells the operator and keeps company reports for later delivery", async () => {
  const h = harness();
  const company = idleCompany(h);
  h.registry.setStatus(company.id, "running");
  h.registry.attachControl(company.id, { followUp() { throw new SoloHold("Solo mode held this worker."); }, interrupt: async () => {} });
  expect(await deliverToCompany("result", 9, h.base, { wake: true })).toBe(false);
  expect(liveCompanyLink(h.registry).deliver("result", { wake: true })).toBe(false);
  await handleMessage("are you there?", 9, h.base);
  expect(h.replies.join(" ")).toMatch(/solo mode held/i);
});

test("deliverToCompany without wake does not start an idle company", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  idleCompany(h);
  expect(await deliverToCompany("[dispatch progress] p", 9, h.base, { wake: false })).toBe(false);
  expect(f.resumeSeen()).toBeUndefined();
});

test("deliverToCompany follows up into a live company, and refuses while draining", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  const def = idleCompany(h);
  const got: string[] = [];
  h.registry.setStatus(def.id, "running");
  h.registry.attachControl(def.id, { followUp: (t) => void got.push(t), interrupt: async () => {} });
  expect(await deliverToCompany("r1", 9, h.base, { wake: true })).toBe(true);
  expect(got).toEqual(["r1"]);
  expect(await deliverToCompany("r2", 9, { ...h.base, lifecycle: { draining: () => true } }, { wake: true })).toBe(false);
  expect(got).toEqual(["r1"]);
});

test("pending dispatch results are prepended to the operator's next message to the company, once", async () => {
  const seen: string[] = [];
  const f = fakeStart();
  const start = (o: Order, hh: RunHandlers, d?: { resume?: string }) => (seen.push(o.task), f.start(o, hh, d));
  const h = harness({ start: start as never });
  idleCompany(h);
  h.ledger.queueDispatcherReport("eticket-v3", "[dispatch result] eticket-v3: interrupted by engine restart", 1);
  await handleMessage("what's the status?", 9, h.base);
  expect(seen[0]).toContain("interrupted by engine restart");
  expect(seen[0]).toContain("what's the status?");
  expect(h.ledger.pendingDispatcherReports()).toHaveLength(0);
});

test("a message to a focused project never carries the company's pending reports", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  idleCompany(h);
  await handleMessage(`/open ${dir} start`, 5, h.base);
  const proj = h.registry.list().find((s) => s.order.folder === dir)!;
  h.registry.setFocus(5, proj.id, "pinned");
  h.ledger.queueDispatcherReport("x", "[dispatch result] x: done", 1);
  await handleMessage("also write a README", 5, h.base);
  expect(f.followUps()).toContain("also write a README");
  expect(h.ledger.pendingDispatcherReports()).toHaveLength(1);
});

test("deliverToCompany never wakes a company something else is running (resume in flight, ingress brief)", async () => {
  const f = fakeStart();
  const h = harness({ start: f.start });
  const def = idleCompany(h);
  h.registry.setStatus(def.id, "running"); // running with no control: another path owns it right now
  expect(await deliverToCompany("[dispatch result] p: done", 9, h.base, { wake: true })).toBe(false);
  expect(f.resumeSeen()).toBeUndefined(); // no second resume of the same SDK session
});

test("a dispatcher wake during the operator's resume announcement does not resume the company twice", async () => {
  let starts = 0;
  const f = fakeStart();
  const start = (o: Order, hh: RunHandlers, d?: { resume?: string }) => (starts++, f.start(o, hh, d));
  const h = harness({ start: start as never });
  idleCompany(h);
  let woke: boolean | undefined;
  // The operator's "resuming…" reply is where the old code yielded with no guard set.
  const base = {
    ...h.base,
    reply: async (_c: number, t: string) => {
      if (t.includes("resuming") && woke === undefined) woke = await deliverToCompany("[dispatch result] p: done", 9, h.base, { wake: true });
    },
  };
  await handleMessage("status?", 9, base);
  expect(woke).toBe(false);
  expect(starts).toBe(1);
});

test("trustNewProjects: opening a never-seen project trusts it and records the default in the ledger", async () => {
  let handlers: RunHandlers | undefined;
  const fs = fakeStart({ onStart: (h) => (handlers = h) });
  const folder = scratch();
  const trust = openTrustStore(":memory:", { trustNewProjects: true });
  const h = harness({ start: fs.start });

  await handleMessage("/open " + folder + " do it", 7, { ...h.base, trust });

  expect(trust.isTrusted(folder)).toBe(true);
  expect(handlers!.autoApprove?.()).toBe(true);
  expect(h.ledger.listEvents({ kind: "trust_default_on" })[0]?.folder).toBe(folder);
});

test("trustNewProjects: a project the operator turned off stays off when opened again", async () => {
  let handlers: RunHandlers | undefined;
  const fs = fakeStart({ onStart: (h) => (handlers = h) });
  const folder = scratch();
  const trust = openTrustStore(":memory:", { trustNewProjects: true });
  trust.setTrust(folder, false);
  const h = harness({ start: fs.start });

  await handleMessage("/open " + folder + " do it", 7, { ...h.base, trust });

  expect(handlers!.autoApprove?.()).toBe(false);
  expect(h.ledger.listEvents({ kind: "trust_default_on" })).toEqual([]);
});

// ---- ADR-0021: the sweet spot on live sessions — settle handoffs, safe checkpoints, inline notes ----

/** A live fake whose runs the test drives: it emits stream events through the handlers, and a run
 *  ends only when the test finishes it (or on interrupt). close() marks it closed, like the real one. */
function liveFake() {
  const runs: Array<{ task: string; resume?: string; h: RunHandlers; closed: boolean; followUps: string[]; finish: (r: RunResult) => void }> = [];
  const start = (o: Order, h: RunHandlers, d?: { resume?: string }): SessionRun => {
    let finish!: (r: RunResult) => void;
    const done = new Promise<RunResult>((res) => (finish = res));
    const run = { task: o.task, resume: d?.resume, h, closed: false, followUps: [] as string[], finish };
    runs.push(run);
    return {
      followUp: (t: string) => void run.followUps.push(t),
      interrupt: async () => {
        run.closed = true;
        finish({ ok: false, sessionId: "", summary: "interrupted", costUsd: 0 });
      },
      queued: () => 0,
      active: () => false,
      close: () => void (run.closed = true),
      closed: () => run.closed,
      done,
    } as SessionRun;
  };
  return { start, runs };
}

const tick = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/** A temp git repo with one commit: a clean tree. */
function gitScratch(): string {
  const d = scratch();
  const g = (...a: string[]) => Bun.spawnSync(["git", "-C", d, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q");
  writeFileSync(join(d, "a.txt"), "1");
  g("add", ".");
  g("commit", "-q", "-m", "first");
  return d;
}

const ok = (sessionId: string): RunResult => ({ ok: true, sessionId, summary: "done", costUsd: 0 });
type HandoffCall = { folder: string; reason?: string; boundary?: string };

function sweetHarness(occupancy: number) {
  const f = liveFake();
  const h = harness({ start: f.start });
  h.base.cfg.contextPolicy.windowTokensByModel = { "claude-opus-5-5": 1000000 }; // explicit window for the checkpoint scenarios
  const handoffs: HandoffCall[] = [];
  const base = {
    ...h.base,
    signals: () => ({ occupancy, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async (s: { order: { folder: string } }, _c: unknown, d: { decision?: { reason?: string }; boundary?: string }) => {
      handoffs.push({ folder: s.order.folder, reason: d.decision?.reason, boundary: d.boundary });
    },
  };
  return { f, h, base: base as typeof h.base, handoffs };
}

test("a session that settles above the sweet spot is closed and handed off once, while the cache is warm", async () => {
  const dir = gitScratch();
  const { f, base, handoffs } = sweetHarness(0.7); // harness sweet spot is 0.65
  await handleMessage(`/open ${dir} work`, 9, base);
  const run = f.runs[0];
  run.h.onTurnComplete?.(ok("s1"));
  run.h.onSettled?.();
  expect(run.closed).toBe(true);
  run.finish(ok("s1"));
  await tick();
  expect(handoffs).toEqual([{ folder: dir, reason: "above-sweet-spot", boundary: "settled" }]);
});

test("a session that settles inside the sweet spot is left alone", async () => {
  const dir = gitScratch();
  const { f, base, handoffs } = sweetHarness(0.3);
  await handleMessage(`/open ${dir} work`, 9, base);
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.();
  expect(f.runs[0].closed).toBe(false);
  expect(handoffs).toEqual([]);
});

test("uncommitted work defers a settle handoff, recorded once per session", async () => {
  const dir = gitScratch();
  writeFileSync(join(dir, "wip.ts"), "half done");
  const { f, h, base, handoffs } = sweetHarness(0.7);
  await handleMessage(`/open ${dir} work`, 9, base);
  for (let i = 0; i < 2; i++) {
    f.runs[0].h.onTurnComplete?.(ok("s1"));
    f.runs[0].h.onSettled?.();
  }
  expect(f.runs[0].closed).toBe(false);
  expect(handoffs).toEqual([]);
  expect(h.ledger.listContextEvents().map((e) => [e.verdict, e.boundary])).toEqual([["deferred", "settled"]]);
});

test("a message sent while a session closes for its handoff reaches the fresh session, not the closed one", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.7);
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const b = {
    ...base,
    handoff: async (s: { id: string; order: { folder: string } }) => {
      await slow;
      h.registry.setSdkSessionId(s.id, "");
      h.ledger.clearSessionsFor(s.order.folder);
    },
  } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.(); // closes run 0 for the handoff
  const sent = handleMessage("and then the README", 9, b);
  await tick();
  f.runs[0].finish(ok("s1")); // the closed run ends; its handoff is now in flight
  await tick();
  expect(f.runs).toHaveLength(1); // still waiting for the handoff
  release();
  await sent;
  await tick();
  expect(f.runs[0].followUps).toEqual([]); // never pushed into the closed channel
  expect(h.replies.some((r) => r.includes("handing off"))).toBe(true); // told why it waits
  expect(f.runs).toHaveLength(2);
  expect(f.runs[1].resume).toBeUndefined(); // a fresh session
  expect(f.runs[1].task).toContain("and then the README");
});

test("a fresh start never points a worker to a redirected note", async () => {
  const dir = gitScratch();
  const target = join(dir, "other.md");
  writeFileSync(target, "only for the other project");
  symlinkSync(target, neoNotePath(dir));
  try {
    const { f, base } = sweetHarness(0.1);
    await handleMessage(`/open ${dir} carry on`, 9, base);
    expect(f.runs[0].task).not.toContain(neoNotePath(dir));
    expect(f.runs[0].task).not.toContain("only for the other project");
  } finally { rmSync(neoNotePath(dir), { force: true }); }
});

test("a fresh start after a handoff gets the note inline and measures its orientation", async () => {
  const dir = gitScratch();
  writeFileSync(neoNotePath(dir), "## Goal\nship the cart\n");
  const { f, h, base } = sweetHarness(0.1);
  const handoffId = h.ledger.recordContextEvent(dir, "handoff", 0.7, 1, { reason: "above-sweet-spot", boundary: "settled" });
  await handleMessage(`/open ${dir} carry on`, 9, base);
  expect(f.runs[0].task).toContain("ship the cart");
  expect(f.runs[0].task).not.toContain("Read HANDOFF.md first");
  const resumed = h.ledger.listContextEvents()[0];
  expect(resumed).toMatchObject({ verdict: "resumed", detail: { handoffId } });
  f.runs[0].h.onUsage?.("claude-opus-5-5", { input_tokens: 1 });
  f.runs[0].h.onUsage?.("claude-opus-5-5", { input_tokens: 1 });
  f.runs[0].h.onToolUse?.("e1", "Edit", { file_path: join(dir, "a.txt") });
  expect(h.ledger.listContextEvents()[0].detail).toEqual({ handoffId, productive: true, steps: 2, success: true });
});

test("an operator session's checkpoint steer reads a relative note path from the call's shell folder (ADR-0092)", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.1);
  h.ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  await handleMessage(`/open ${dir} build all five phases`, 9, base);
  const run = f.runs[0].h;
  run.onUsage?.("claude-opus-5-5", { input_tokens: 2, cache_read_input_tokens: 819_998 });
  run.onToolUse?.("c1", "Bash", { command: "git commit -m 'phase 2'" });
  run.onToolResult?.("c1", false);
  const rel = relative(join(dir, "ui"), neoNotePath(dir));
  expect(run.contextSteer?.("Write", { file_path: rel }, { id: "w1", shellFolder: join(dir, "ui") })).toBeUndefined();
  expect(run.contextSteer?.("Write", { file_path: rel }, { id: "w2", shellFolder: dir })).toContain("Neo context checkpoint");
});

test("a safe checkpoint in the heavy band steers the worker to its note, then a continuation starts fresh", async () => {
  const dir = gitScratch();
  const { f, h, base, handoffs } = sweetHarness(0.1);
  h.ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  await handleMessage(`/open ${dir} build all five phases`, 9, base);
  const run = f.runs[0].h;
  run.onUsage?.("claude-opus-5-5", { input_tokens: 2, cache_read_input_tokens: 819_998 }); // 82% ≥ checkpoint 0.8
  run.onToolUse?.("c1", "Bash", { command: "git commit -m 'phase 2'" });
  run.onToolResult?.("c1", false);
  expect(run.contextSteer?.("Edit", { file_path: join(dir, "a.txt") })).toContain("Neo context checkpoint");
  expect(run.contextSteer?.("Write", { file_path: neoNotePath(dir) })).toBeUndefined();
  writeFileSync(neoNotePath(dir), "## Goal\nfive phases\n## Next steps\n1. phase 3\n"); // the worker obeys
  run.onTurnComplete?.(ok("s1"));
  run.onSettled?.();
  expect(f.runs[0].closed).toBe(true);
  f.runs[0].finish(ok("s1"));
  await tick(10);
  expect(handoffs).toEqual([]); // the worker wrote the note in its own context: no extra handoff turn
  const ev = h.ledger.listContextEvents().find((e) => e.verdict === "handoff")!;
  expect(ev).toMatchObject({ boundary: "checkpoint", reason: "heavy", sessionId: "s1" });
  expect(ev.detail).toMatchObject({ written: true });
  expect(f.runs).toHaveLength(2);
  expect(f.runs[1].resume).toBeUndefined();
  expect(f.runs[1].task).toContain("phase 3"); // the note, inline
  expect(f.runs[1].task).toContain("Continue this task in a fresh session");
});

test("an operator message to an armed session disarms the steer — the operator's turn is never blocked", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.1);
  h.ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  await handleMessage(`/open ${dir} long task`, 9, base);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  const run = f.runs[0].h;
  run.onUsage?.("claude-opus-5-5", { input_tokens: 820_000 });
  run.onToolUse?.("c1", "Bash", { command: "git commit -m x" });
  run.onToolResult?.("c1", false);
  expect(run.contextSteer?.("Edit", { file_path: join(dir, "a.txt") })).toBeDefined();
  await handleMessage("actually, fix the login first", 9, base);
  expect(f.runs[0].followUps).toContain("actually, fix the login first");
  expect(run.contextSteer?.("Edit", { file_path: join(dir, "a.txt") })).toBeUndefined();
});

test("the resume gate defers a handoff over uncommitted work, and an emergency clear alerts the operator", async () => {
  const dir = gitScratch();
  writeFileSync(join(dir, "wip.ts"), "x");
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.ledger.recordOrder({ id: "g1", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h.ledger.recordSession("g1", "fat-id");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "fat-id", ...profileDeps(h.base.cfg, "project") });
  await handleMessage(`/open ${dir} continue`, 9, { ...h.base, signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }) });
  expect(f.resumeSeen()).toBe("fat-id"); // kept: never reset over uncommitted work
  expect(h.ledger.listContextEvents()[0]).toMatchObject({ verdict: "deferred", boundary: "resume", reason: "above-sweet-spot" });

  const f2 = fakeStart();
  const h2 = harness({ start: f2.start });
  const alerts: Array<[string, string | undefined]> = [];
  h2.ledger.recordOrder({ id: "g2", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h2.ledger.recordSession("g2", "full-id");
  recordSessionContextLaunch(h2.ledger, { sdkSessionId: "full-id", ...profileDeps(h2.base.cfg, "project") });
  await handleMessage(`/open ${dir} continue`, 9, {
    ...h2.base,
    reply: (_c: number, t: string, _p?: string, pr?: string) => void alerts.push([t, pr]),
    signals: () => ({ occupancy: 0.9, turns: 10, ageMs: 0, idleMs: 0 }),
  } as typeof h2.base);
  expect(h2.ledger.listContextEvents()[0]).toMatchObject({ verdict: "clear", reason: "emergency", boundary: "resume" });
  expect(alerts.some(([t, pr]) => pr === "alert" && t.includes("emergency context clear"))).toBe(true);
});

test("a resumed session that ends before any edit records how far it got, with no success verdict", async () => {
  const dir = gitScratch();
  writeFileSync(neoNotePath(dir), "## Goal\nx\n");
  const { f, h, base } = sweetHarness(0.1);
  const handoffId = h.ledger.recordContextEvent(dir, "handoff", 0.7, 1);
  await handleMessage(`/open ${dir} just a question`, 9, base);
  f.runs[0].h.onUsage?.("claude-opus-5-5", { input_tokens: 1 });
  f.runs[0].finish(ok("s9"));
  await tick();
  expect(h.ledger.listContextEvents().find((e) => e.verdict === "resumed")?.detail).toEqual({ handoffId, productive: false, steps: 1 });
});

// ---- code review 2026-10-06 (ADR-0021 follow-ups) ----

test("a message that arrives during the handoff turn starts ONE fresh session — no second, context-free handoff", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.7);
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const calls: string[] = [];
  const b = {
    ...base,
    handoff: async (s: { id: string; sdkSessionId: string; order: { folder: string } }) => {
      calls.push(s.sdkSessionId);
      await slow;
      h.registry.setSdkSessionId(s.id, "");
      h.ledger.clearSessionsFor(s.order.folder);
    },
  } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.();
  f.runs[0].finish(ok("s1")); // run ended; the (slow) handoff turn is now running, the control detached
  await tick();
  const sent = handleMessage("next thing", 9, b);
  await tick();
  release();
  await sent;
  await tick();
  expect(calls).toEqual(["s1"]);
  expect(f.runs).toHaveLength(2);
  expect(f.runs[1].resume).toBeUndefined();
  expect(f.runs[1].task).toContain("next thing");
});

test("a settle while an API retry is pending never closes the run — the retried brief is not lost", async () => {
  const dir = gitScratch();
  const { f, base } = sweetHarness(0.7);
  let wake!: () => void;
  const b = { ...base, sleep: () => new Promise<void>((r) => (wake = r)) } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  const run = f.runs[0];
  run.h.onTurnComplete?.({ ok: false, sessionId: "s1", summary: "", costUsd: 0, apiError: "rate_limit" });
  run.h.onSettled?.();
  expect(run.closed).toBe(false);
  wake();
  await tick();
  expect(run.followUps.length).toBe(1); // the retry reached the open channel
});

test("a message for a closing run whose end never comes is answered, not left hanging", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.7);
  const b = { ...base, cfg: { ...base.cfg, contextPolicy: { ...base.cfg.contextPolicy, handoffTimeoutMs: 10 } } } as typeof base;
  const replies: string[] = [];
  const b2 = { ...b, reply: (_c: number, t: string) => void replies.push(t) } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b2);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.(); // closed; the test never finishes the run
  await handleMessage("hello?", 9, b2);
  expect(replies.some((r) => r.includes("still closing"))).toBe(true);
  expect(f.runs[0].followUps).toEqual([]);
});

test("an armed checkpoint that cannot complete (work appeared) tells the operator", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.1);
  const replies: string[] = [];
  const b = { ...base, reply: (_c: number, t: string) => void replies.push(t) } as typeof base;
  h.ledger.recordModelWindow("claude-opus-5-5", 1_000_000);
  await handleMessage(`/open ${dir} long task`, 9, b);
  const run = f.runs[0].h;
  run.onUsage?.("claude-opus-5-5", { input_tokens: 820_000 });
  run.onToolUse?.("c1", "Bash", { command: "git commit -m x" });
  run.onToolResult?.("c1", false);
  writeFileSync(join(dir, "late.ts"), "written after the checkpoint");
  run.onTurnComplete?.(ok("s1"));
  run.onSettled?.();
  expect(f.runs[0].closed).toBe(false);
  expect(replies.some((r) => r.includes("could not complete"))).toBe(true);
});

test("a resume gate whose wait ended on the bound holds delivery and preserves the possibly-live session", async () => {
  const dir = gitScratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  h.ledger.recordOrder({ id: "t1", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h.ledger.recordSession("t1", "old-id");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "old-id", ...profileDeps(h.base.cfg, "project") });
  trackHandoff(dir, new Promise<void>(() => {}), 10); // a handoff whose worker never ends
  let handedOff = false;
  await handleMessage(`/open ${dir} continue`, 9, {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async () => void (handedOff = true),
  });
  expect(handedOff).toBe(false);
  expect(f.resumeSeen()).toBeUndefined(); // no run started
  expect(h.registry.list()).toHaveLength(0);
  expect(h.ledger.lastSessionFor(dir, 9)).toBe("old-id");
  expect(h.replies.some((text) => text.includes("not delivered"))).toBe(true);
});

// ADR-0043 (AC6): a fresh operator session in a project with open notes starts with the notes block.
test("notes: a fresh operator session gets the notes block for its project", async () => {
  const { createProjectNotes, DEFAULT_NOTES_CFG } = await import("../src/engine/project-notes");
  const dir = scratch();
  const root = dirname(dir);
  const sender = join(root, `sender-${Date.now()}`);
  mkdirSync(sender);
  let seenTask = "";
  const start = (o: Order): SessionRun => {
    seenTask = o.task;
    return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
  };
  const h = harness({ start });
  const notes = createProjectNotes({ ledger: h.base.ledger, cfg: DEFAULT_NOTES_CFG, workRoot: root, desksDir: join(root, "none"), companyFolder: join(root, "agent") });
  const r = notes.send({ project: basename(sender), folder: sender, chatId: 1 }, { to: basename(dir), kind: "fyi", severity: "low", ref: "n", title: "heads up", body: "b" }, 1);
  expect(r.ok).toBe(true);
  await handleMessage(`/open ${dir} continue the work`, 9, { ...h.base, notes });
  expect(seenTask).toContain("[PROJECT NOTES");
  expect(seenTask).toContain("heads up");
});

// ADR-0044 (spec A4): an operator session gets the tools hint only when its path is in `hintPaths`.
test("tools hint: an operator path gets it only when listed in hintPaths", async () => {
  const { DEFAULT_TOOLS_CFG } = await import("../src/engine/tools-catalogue");
  const run = async (hintPaths: string[]): Promise<string> => {
    const dir = scratch();
    let seenTask = "";
    const start = (o: Order): SessionRun => {
      seenTask = o.task;
      return { followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) } as unknown as SessionRun;
    };
    const h = harness({ start });
    const tools = { cfg: { ...DEFAULT_TOOLS_CFG, hintPaths }, hint: () => "Tools that may help:\n- x (cli): y\nAsk tools_for for more.\n\n" } as never;
    await handleMessage(`/open ${dir} take a screenshot`, 9, { ...h.base, tools });
    return seenTask;
  };
  expect(await run(["project"])).toContain("Ask tools_for for more.");
  expect(await run(["dispatch"])).not.toContain("Ask tools_for");
});

for (const steersMidTurn of [true, false]) {
  test(`an operator message during tool approval explains the hold and preserves the request (steer=${steersMidTurn})`, async () => {
    const f = fakeStart({ steersMidTurn });
    const h = harness({ start: f.start });
    await handleMessage(`/open ${scratch()} start`, 5, h.base);
    const s = h.registry.list()[0]!;
    h.registry.setFocus(5, s.id, "pinned");
    const block = { kind: "approval" as const, label: "PRIVATE COMMAND", since: 1 };
    h.registry.noteBlocked(s.id, block);
    await handleMessage("continue", 5, h.base);
    const line = h.replies.find(r => r.startsWith("↩︎"))!;
    expect(line).toContain("waiting for approval");
    expect(line).toContain("Allow or Deny");
    expect(line).not.toContain("next step");
    expect(line).not.toContain("PRIVATE COMMAND");
    expect(f.followUps()).toEqual(["continue"]);
    expect(h.registry.get(s.id)?.blockedOn).toEqual(block);
  });
}

test("an operator follow-up to a worker that steers mid-turn is sent as steer and says it lands at the next step", async () => {
  const dir = scratch();
  const f = fakeStart({ steersMidTurn: true });
  const h = harness({ start: f.start });
  await handleMessage(`/open ${dir} start`, 5, h.base);
  h.registry.setFocus(5, h.registry.list()[0].id, "pinned");
  await handleMessage("also write a README", 5, h.base);
  const line = h.replies.find((r) => r.startsWith("↩︎"))!;
  expect(line).toContain("it'll see this at its next step");
  expect(f.followUps()).toContain("also write a README");
  expect(f.timings().at(-1)).toBe("steer");
});

test("a follow-up to a worker that can't steer (Codex) says honestly it runs after the current turn", async () => {
  const dir = scratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  await handleMessage(`/open ${dir} start`, 5, h.base);
  h.registry.setFocus(5, h.registry.list()[0].id, "pinned");
  await handleMessage("also write a README", 5, h.base);
  const line = h.replies.find((r) => r.startsWith("↩︎"))!;
  expect(line).toContain("runs after its current turn");
});

test('SDK switching waits for a pending API retry before closing the old worker', async () => {
  const { createWorkerSdkSelection } = await import('../src/engine/sdk-choice');
  const dir = gitScratch();
  const { f, base } = sweetHarness(0.3);
  let wake!: () => void;
  const b = { ...base, sleep: () => new Promise<void>((resolve) => { wake = resolve; }) } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  const run = f.runs[0];
  run.h.onTurnComplete?.({ ok: false, sessionId: 's1', summary: '', costUsd: 0, apiError: 'rate_limit' });
  createWorkerSdkSelection(b.cfg, b.ledger, b.registry).set('codex');
  expect(run.closed).toBe(false);
  wake(); await tick();
  expect(run.followUps).toHaveLength(1);
  run.h.onTurnComplete?.(ok('s1')); run.h.onSettled?.();
  expect(run.closed).toBe(true);
});

test("ADR-0094 item 17: the handoff of an operator session runs without an instruction guard", async () => {
  const dir = scratch();
  let guard: unknown = "unset";
  const start = (): SessionRun => ({ followUp: () => {}, interrupt: async () => {}, queued: () => 0, done: new Promise<never>(() => {}) }) as unknown as SessionRun;
  const h = harness({ start });
  h.ledger.recordOrder({ id: "p17", source: "neo", folder: dir, task: "x", chatId: 9, createdAt: 0 });
  h.ledger.recordSession("p17", "fat-17");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "fat-17", ...profileDeps(h.base.cfg, "project") });
  await handleMessage(`/open ${dir} continue`, 9, {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async (s, _p, hd) => {
      guard = (hd as { runDeps?: { instructionFiles?: unknown } }).runDeps?.instructionFiles;
      h.ledger.clearSessionsFor(s.order.folder);
    },
  });
  expect(guard).toBeNull();
});

// ADR-0108: a smaller next profile must cross the existing continuity boundary.
for (const scenario of ["clean", "dirty", "legacy", "legacy-missing-count", "failed-note", "helper-error", "missing-count", "same", "codex"] as const) {
  test(`worker transition resume: ${scenario}`, async () => {
    const dir = gitScratch();
    let starts = 0;
    let seen: unknown;
    const f = fakeStart();
    const h = harness({ start: (o, handlers, deps) => { starts++; seen = deps; return f.start(o, handlers, deps); } });
    const { recordSessionContextLaunch } = await import("../src/engine/context-policy");
    const { profileDeps } = await import("../src/engine/worker-profile");
    const old = { id: `old-${scenario}`, source: "neo" as const, folder: dir, task: "original unfinished request", chatId: 42, createdAt: 0 };
    const live = h.registry.add(old, 0);
    h.registry.setStatus(live.id, "idle");
    h.registry.setSdkSessionId(live.id, "big-old", scenario === "codex" ? "codex" : "subscription");
    h.registry.setFocus(42, live.id, "once");
    h.ledger.recordOrder(old);
    h.ledger.recordSession(old.id, "big-old");
    if (scenario === "codex") h.base.cfg.providers.ownWork = "codex";
    const target = profileDeps(h.base.cfg, "project");
    if (scenario !== "legacy" && scenario !== "legacy-missing-count") recordSessionContextLaunch(h.ledger, { sdkSessionId: "big-old", ...target, contextTokens: scenario === "same" ? 200000 : 1000000, orderSize: scenario === "same" ? undefined : "big" });
    if (scenario === "dirty") writeFileSync(join(dir, "owned.txt"), "unfinished edits");
    let handoffs = 0;
    const result = await handleMessage("continue the original request", 42, {
      ...h.base,
      signals: () => {
        if (scenario === "helper-error") throw new Error("context source unavailable");
        return { occupancy: 0.25, turns: 10, ageMs: 0, idleMs: 0, ...(scenario === "legacy-missing-count" ? { windowTokens: 1000000, windowKnown: true } : scenario === "missing-count" || scenario === "same" ? {} : { contextTokens: 250000 }) };
      },
      handoff: async (s, _cfg, d) => {
        handoffs++;
        expect(d.requireContinuity).toBe(true);
        if (scenario === "failed-note") return;
        h.registry.setSdkSessionId(s.id, "");
        h.ledger.clearSessionsFor(dir);
      },
    });
    // An old-build session with a measured context above 200k is proven 1M: it hands off like a
    // recorded one (operator 2026-11-11). Without a measurement it is still held.
    const held = scenario === "dirty" || scenario === "legacy-missing-count" || scenario === "failed-note" || scenario === "helper-error";
    expect(starts).toBe(held ? 0 : 1);
    expect(handoffs).toBe(scenario === "clean" || scenario === "legacy" || scenario === "missing-count" || scenario === "failed-note" ? 1 : 0);
    if (held) {
      expect(result).toBeNull();
      expect(h.registry.get(live.id)?.sdkSessionId).toBe("big-old");
      expect(h.registry.get(live.id)?.status).toBe("idle");
      expect(h.registry.getFocus(42)?.session.id).toBe(live.id);
      expect(h.ledger.listRecent()).toHaveLength(1);
      expect(h.registry.causeOf(live.id)).toBeUndefined();
    } else {
      if (scenario === "codex") expect(seen).toMatchObject({ provider: "codex", resume: "big-old" });
      else expect(seen).toMatchObject({ model: target.model, effort: target.effort });
    }
  });
}

test("sized new project order queues once without steering a live old selection", async () => {
  const dir = gitScratch();
  const f = fakeStart();
  const h = harness({ start: f.start });
  await handleMessage(`/open ${dir} original quick work`, 77, h.base);
  const s = h.registry.list()[0]!;
  h.registry.setSdkSessionId(s.id, "live-small");
  h.registry.setFocus(77, s.id, "once");
  const { profileDeps } = await import("../src/engine/worker-profile");
  const { recordSessionContextLaunch } = await import("../src/engine/context-policy");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "live-small", ...profileDeps(h.base.cfg, "project", { orderSize: "quick" }) });
  const queued: unknown[] = [];
  const cause = { msgId: h.ledger.insertMessage({ chatId: 77, role: "user", content: "/full a distinct big order", at: 1, surface: "telegram" }), threadId: 772 };
  const result = await handleMessage("/full a distinct big order", 77, {
    ...h.base,
    todo: { submit: async (p: unknown) => { queued.push(p); return "queued existing todo"; } } as never,
  }, "neo", cause);
  expect(result).toBeNull();
  expect(queued).toEqual([{ project: s.name, brief: "/full a distinct big order", workClass: "interactive", lane: "queue", operatorMessageId: cause.msgId, operatorSize: "big", cause }]);
  expect(f.followUps()).toEqual([]);
  expect(h.registry.get(s.id)?.sdkSessionId).toBe("live-small");
  expect(h.registry.getFocus(77)?.session.id).toBe(s.id);
});

test("held company resume retains dispatcher inbox and reports an undelivered wake", async () => {
  let starts = 0;
  const f = fakeStart();
  const h = harness({ start: (o, handlers, deps) => { starts++; return f.start(o, handlers, deps); } });
  const company = idleCompany(h);
  h.ledger.setMeta("worker-context-launch:sdk-def", null, 0); // this fixture intentionally lacks launch provenance
  h.ledger.queueDispatcherReport("project", "pending owned result", 1);
  const base = { ...h.base, handoff: async () => { throw new Error("legacy hold must not launch a handoff"); }, signals: () => ({ contextTokens: 250000, occupancy: 0.25, turns: 5, ageMs: 0, idleMs: 0 }) };
  expect(await handleMessage("status please", 9, base)).toBeNull();
  // The held operator message is saved behind the pending report, never dropped, and the operator is told.
  expect(h.ledger.pendingDispatcherReports().map((r) => r.text)).toEqual(["pending owned result", "[operator message, held while the company switched sessions] status please"]);
  expect(h.replies.join("\n")).toContain("your message is saved");
  expect(await deliverToCompany("new report", 9, base, { wake: true })).toBe(false);
  expect(h.ledger.pendingDispatcherReports()).toHaveLength(2);
  expect(h.registry.get(company.id)?.sdkSessionId).toBe("sdk-def");
  expect(h.registry.get(company.id)?.status).toBe("idle");
  expect(starts).toBe(0);
});

test("absolute pipeline checkpoints ignore helper frames and wait for owned helpers before one durable continuation", async () => {
  const { HANDOFF_SECTIONS } = await import("../src/engine/context-policy");
  const dir = gitScratch();
  const { f, h, base, handoffs } = sweetHarness(.1);
  h.base.cfg.contextPolicy.checkpointTokens = 200000;
  await handleMessage(`/open ${dir} finish all phases`, 9, base);
  const run = f.runs[0]!.h;
  run.onUsage?.("claude-opus-5-5", { input_tokens: 250000 }, false);
  run.onToolUse?.("c0", "Bash", { command: "git commit -m initial" }, dir, true);
  run.onToolResult?.("c0", false, undefined, true);
  expect(h.ledger.listEvents({ kind: "context_checkpoint_armed" })).toHaveLength(0);
  run.onUsage?.("claude-opus-5-5", { input_tokens: 250000 }, true);
  run.onToolUse?.("helper", "Agent", { run_in_background: true }, dir, true);
  run.onToolResult?.("helper", false, "Async agent launched successfully.", true);
  run.onToolUse?.("c1", "Bash", { command: "git commit -m waiting" }, dir, true);
  run.onToolResult?.("c1", false, undefined, true);
  run.onSettled?.(); // even an early SDK background wait ceiling cannot discard owned work
  expect(f.runs[0]!.closed).toBe(false);
  expect(h.ledger.listEvents({ kind: "context_checkpoint_armed" })).toHaveLength(0);
  run.onTask?.({ subtype: "task_started", task_id: "helper-task", tool_use_id: "helper", task_type: "local_agent" });
  run.onTask?.({ subtype: "task_notification", task_id: "helper-task", tool_use_id: "helper", status: "completed" });
  run.onToolUse?.("child-commit", "Bash", { command: "git commit -m child" }, dir, false);
  run.onToolResult?.("child-commit", false, undefined, false);
  expect(h.ledger.listEvents({ kind: "context_checkpoint_armed" })).toHaveLength(0);
  run.onToolUse?.("c2", "Bash", { command: "git commit -m ready" }, dir, true);
  run.onToolResult?.("c2", false, undefined, true);
  expect(h.ledger.listEvents({ kind: "context_checkpoint_armed" })[0]?.data?.reason).toBe("absolute-checkpoint");
  writeFileSync(neoNotePath(dir), HANDOFF_SECTIONS.map((s) => `## ${s}\nowned facts`).join("\n\n"));
  run.onTurnComplete?.(ok("absolute-old")); run.onSettled?.();
  f.runs[0]!.finish(ok("absolute-old"));
  await tick(15);
  expect(handoffs).toEqual([]);
  expect(h.ledger.listContextEvents({ folder: dir }).filter((e) => e.verdict === "handoff")).toHaveLength(1);
  expect(f.runs).toHaveLength(2);
  expect(f.runs[1]!.resume).toBeUndefined();
});

test("absolute checkpoint persistence failure keeps its SDK ID and recovers into exactly one fresh continuation", async () => {
  const { runHandoff, HANDOFF_SECTIONS, setNeoNotesDir } = await import("../src/engine/context-policy");
  const dir = gitScratch(); const { f, h, base } = sweetHarness(.15);
  h.base.cfg.contextPolicy.checkpointTokens = 100000;
  const previousRoot = dirname(neoNotePath(dir));
  const blocker = join(dir, ".git", "note-path-blocker"); writeFileSync(blocker, "file blocks directory");
  const fullNote = HANDOFF_SECTIONS.map((section) => `## ${section}\nfinish original phases, preserving owned progress`).join("\n\n");
  let handoffs = 0;
  const deps = { ...base,
    signals: (_folder: string, id: string) => ({ occupancy: id === "absolute-owned" ? .15 : 0, contextTokens: id === "absolute-owned" ? 150000 : 0, turns: 1, ageMs: 0, idleMs: 0 }),
    handoff: async (...args: Parameters<typeof runHandoff>) => { handoffs++; await runHandoff(args[0], args[1], { ...args[2], run: async () => ({ ok: true, sessionId: "absolute-owned", summary: fullNote, costUsd: 0 }) }); },
  };
  try {
    await handleMessage(`/open ${dir} finish original phases`, 9, deps);
    const run = f.runs[0]!.h;
    run.onUsage?.("claude-opus-5-5", { input_tokens: 150000 }, true);
    run.onToolUse?.("ready", "Bash", { command: "git commit -m ready" }); run.onToolResult?.("ready", false);
    expect(h.ledger.listEvents({ kind: "context_checkpoint_armed" })[0]?.data?.reason).toBe("absolute-checkpoint");
    run.onTurnComplete?.(ok("absolute-owned")); run.onSettled?.();
    setNeoNotesDir(join(blocker, "nested"));
    f.runs[0]!.finish(ok("absolute-owned")); await tick(15);
    const session = h.registry.list()[0]!;
    expect(f.runs).toHaveLength(1);
    expect(session.sdkSessionId).toBe("absolute-owned");
    expect(h.ledger.listContextEvents({ folder: dir }).filter((event) => event.verdict === "handoff")).toHaveLength(0);
    setNeoNotesDir(previousRoot); h.registry.setFocus(9, session.id, "once");
    await handleMessage("continue original work", 9, deps); await tick();
    expect(f.runs).toHaveLength(2);
    expect(f.runs[1]!.resume).toBeUndefined();
    expect(f.runs[1]!.task).toContain("finish original phases");
    expect(handoffs).toBe(2);
    expect(h.ledger.listContextEvents({ folder: dir }).filter((event) => event.verdict === "handoff")).toHaveLength(1);
  } finally { setNeoNotesDir(previousRoot); }
});

test("absolute resume of an oversized old-build session hands off once at its proven 1M size", async () => {
  const dir = gitScratch(); let handoffs = 0;
  const f = fakeStart(); const h = harness({ start: f.start });
  h.base.cfg.contextPolicy.checkpointTokens = 200000;
  const s = h.registry.add({ id: "legacy-absolute", source: "neo", folder: dir, task: "unfinished legacy work", chatId: 9, createdAt: 0 }, 0);
  h.registry.setSdkSessionId(s.id, "legacy-absolute-id"); h.registry.setStatus(s.id, "idle"); h.registry.setFocus(9, s.id, "once");
  const { handoffContextDeps } = await import("../src/engine/context-policy");
  await handleMessage("/full finish legacy work", 9, { ...h.base,
    signals: () => ({ occupancy: .25, contextTokens: 250000, windowTokens: 1000000, turns: 1, ageMs: 0, idleMs: 0 }),
    handoff: async (_s, _cfg, d) => { handoffs++; expect(d.requireContinuity).toBe(true); },
  });
  expect(handoffs).toBe(1);
  expect(handoffContextDeps(h.ledger, "legacy-absolute-id")).toMatchObject({ orderSize: "big", contextTokens: 1000000 });
});

for (const kind of ["ignored", "unreadable", "dirty"] as const) test(`absolute resume of an old-build session: a ${kind} folder ${kind === "ignored" ? "hands off" : kind === "dirty" ? "defers like handoffDeferred" : "is held"} (ADR-0128)`, async () => {
  let folder: string;
  if (kind === "unreadable") folder = scratch();
  else {
    const repo = gitScratch();
    if (kind === "ignored") { writeFileSync(join(repo, ".gitignore"), "desk/\n"); mkdirSync(join(repo, "desk")); folder = join(repo, "desk"); }
    else { writeFileSync(join(repo, "wip.ts"), "half done"); folder = repo; }
  }
  let handoffs = 0;
  const f = fakeStart(); const h = harness({ start: f.start });
  h.base.cfg.contextPolicy.checkpointTokens = 200000;
  const s = h.registry.add({ id: "abs-adr128", source: "neo", folder, task: "unfinished legacy work", chatId: 9, createdAt: 0 }, 0);
  h.registry.setSdkSessionId(s.id, "abs-adr128-id"); h.registry.setStatus(s.id, "idle"); h.registry.setFocus(9, s.id, "once");
  await handleMessage("/full finish legacy work", 9, { ...h.base,
    signals: () => ({ occupancy: .25, contextTokens: 250000, windowTokens: 1000000, turns: 1, ageMs: 0, idleMs: 0 }),
    handoff: async () => { handoffs++; },
  });
  expect(handoffs).toBe(kind === "ignored" ? 1 : 0);
});

import {createQueueMainWorkspace,type QueueAdmissionFacts} from '../src/engine/queue-main-workspace';
import {readParallelCfg} from '../src/engine/parallel-cfg';
const admissionClear:QueueAdmissionFacts={paused:false,conflict:false,draining:false,cooldown:false,reserve:false,handoff:false,commitFinish:false};
function admissionHarness(){
 const f=fakeStart(),h=harness({start:f.start});
 const admission=createQueueMainWorkspace({ledger:h.ledger,registry:h.registry,cfg:readParallelCfg({},()=>{}),now:()=>10,
 facts:t=>({project:t.project,projectFolder:t.folder,configuredSlots:2,hostCap:3,provider:'subscription',gitAvailable:true,sealedProfileAvailable:true,localExecutorAvailable:true,checkImageLocal:true,dockerAvailable:true,frozenChecksAvailable:true})});
 return {...h,f,admission,base:{...h.base,admission,reply:h.base.reply as import('../src/engine/pipeline').PipelineDeps['reply']}};
}
test("shared admission starts one worker and accepts a follow-up during a slow opening acknowledgement", async () => {
  const h = admissionHarness(), folder = scratch();
  let release!: () => void;
  const waiting = new Promise<void>(r => release = r);
  let opening = false;
  h.base.reply = (_c, t) => {
    if (t.startsWith("opening")) { opening = true; return waiting; }
    h.replies.push(t);
  };
  const launch = handleMessage(`/open ${folder} first`, 1, h.base);
  expect(h.admission.hostRuns()).toBe(1);
  try {
    await tick();
    expect(opening).toBe(true);
    expect(h.admission.claimCanonical(folder, { ...admissionClear, hostCap: 3 })).toHaveProperty("wait");
    expect(h.registry.list()).toHaveLength(1);
    expect(await handleMessage(`/open ${folder} second`, 1, h.base)).toBeNull();
    expect(h.f.followUps()).toEqual(["second"]);
    expect(h.registry.list()).toHaveLength(1);
    expect(h.admission.hostRuns()).toBe(1);
  } finally { release(); }
  const run = await launch;
  h.f.finish({ ok: true, sessionId: "sdk", summary: "done", costUsd: 0 });
  await run!.done; await tick();
  expect(h.admission.hostRuns()).toBe(0);
});

test("held canonical open is refused, while a failed acknowledgement leaves an admitted worker running", async () => {
  const h = admissionHarness(), folder = scratch();
  const claim = h.admission.claimCanonical(folder, { ...admissionClear, hostCap: 3 });
  if ("wait" in claim) throw Error(claim.wait);
  expect(await handleMessage(`/open ${folder} held`, 1, h.base)).toBeNull();
  expect(h.registry.list()).toHaveLength(0);
  expect(h.admission.hostRuns()).toBe(1);
  h.admission.releaseCanonical(claim);
  h.base.reply = (_c, t) => { if (t.startsWith("opening")) return Promise.reject(Error("reply unavailable")); };
  const run = await handleMessage(`/open ${folder} accepted`, 1, h.base);
  expect(h.admission.hostRuns()).toBe(1);
  expect(h.registry.list()).toHaveLength(1);
  h.f.finish({ ok: true, sessionId: "sdk", summary: "done", costUsd: 0 });
  await run!.done; await tick();
  expect(h.admission.hostRuns()).toBe(0);
});

test("a resume and a follow-up do not wait on warning or acknowledgement delivery", async () => {
  const h = admissionHarness(), folder = scratch();
  const s = h.registry.add({ id: "ack-session", folder, task: "", source: "neo", chatId: 1, createdAt: 1 });
  h.registry.setStatus(s.id, "idle"); h.registry.setFocus(1, s.id, "pinned");
  const now = 1_000_000;
  const usage = { rateLimits: () => [{ status: "rejected", rateLimitType: "five_hour", resetsAt: now / 1000 + 3600 }] } as never;
  let release!: () => void;
  const waiting = new Promise<void>(r => release = r);
  h.base.reply = (_c, t) => { h.replies.push(t); return waiting; };
  const deps = { ...h.base, now: () => now, usage };
  let resumed = false, delivered = false;
  const launch = handleMessage("first", 1, deps).then(r => { resumed = true; return r; });
  try {
    await tick();
    expect(h.replies.some(t => t.includes("rate-limit"))).toBe(true);
    expect(h.replies.some(t => t.includes("resuming"))).toBe(true);
    expect(resumed).toBe(true);
    void handleMessage("second", 1, deps).then(() => { delivered = true; });
    await tick();
    expect(h.f.followUps()).toEqual(["second"]);
    expect(delivered).toBe(true);
    expect(h.admission.hostRuns()).toBe(1);
  } finally { release(); }
  const run = await launch;
  h.f.finish({ ok: true, sessionId: "sdk", summary: "done", costUsd: 0 });
  await run!.done; await tick();
  expect(h.admission.hostRuns()).toBe(0);
});

test('idle seeded company reserves synchronously before context or announcement and reuses its exact identity',async()=>{
 const h=admissionHarness(),folder=scratch();const s=h.registry.add({id:'stable-company',folder,task:'',source:'neo',chatId:1,createdAt:1});h.registry.setStatus(s.id,'idle');h.registry.setDefault(s.id);
 let release!:()=>void;const wait=new Promise<void>(r=>release=r);h.base.reply=()=>wait;
 const launch=handleMessage('wake up',1,h.base);expect(h.admission.hostRuns()).toBe(1);expect(h.admission.claimCanonical(folder,{...admissionClear,hostCap:3},s)).toHaveProperty('wait');
 release();const run=await launch;expect(run).not.toBeNull();expect(h.registry.list()).toHaveLength(1);expect(h.registry.get(s.id)).toBe(s);expect(h.admission.hostRuns()).toBe(1);
 h.f.finish({ok:true,sessionId:'sdk',summary:'done',costUsd:0});await run!.done;await tick();expect(h.admission.hostRuns()).toBe(0);
});

test('canonical admission precedes the advisory exhaustion reply and a real queue claim sees that reservation',async()=>{
 const h=admissionHarness(),folder=scratch();let release!:()=>void;const wait=new Promise<void>(r=>release=r);let warned=false;
 const usage=createUsageMeter({projectsDir:scratch()});usage.noteRateLimit({status:'rejected',rateLimitType:'five_hour',resetsAt:Date.now()/1000+3600});
 const deps={...h.base,usage,reply:(_c:number,t:string)=>{if(t.includes('rate-limit')){warned=true;return wait;}}};
 const launch=handleMessage(`/open ${folder} interactive`,1,deps);expect(warned).toBe(true);expect(h.admission.hostRuns()).toBe(1);
 const todo=h.ledger.addTodo({project:'p',folder,brief:'background',workClass:'background',createdBy:'company'},1);
 expect(h.admission.claim(todo,admissionClear,()=>admissionClear)).toHaveProperty('wait');expect(h.registry.list()).toHaveLength(1);
 release();const run=await launch;expect(run).not.toBeNull();h.f.finish({ok:true,sessionId:'sdk',summary:'done',costUsd:0});await run!.done;await tick();expect(h.admission.hostRuns()).toBe(0);
});
test('context-policy handoff wait retains early canonical ownership before a session exists',async()=>{
 const h=admissionHarness(),folder=scratch();let release!:()=>void;const wait=new Promise<void>(r=>release=r);
 h.ledger.recordOrder({id:'prior',folder,task:'x',source:'neo',chatId:1,createdAt:1});h.ledger.recordSession('prior','fat');
 recordSessionContextLaunch(h.ledger,{sdkSessionId:'fat',...profileDeps(h.base.cfg,'project')});
 const launch=handleMessage(`/open ${folder} continue`,1,{...h.base,signals:()=>({occupancy:0.7,turns:10,ageMs:0,idleMs:0}),handoff:async s=>{await wait;h.ledger.clearSessionsFor(s.order.folder);}});
 expect(h.admission.hostRuns()).toBe(1);await tick();expect(h.registry.list()).toHaveLength(0);
 expect(h.admission.claimCanonical(folder,{...admissionClear,hostCap:3})).toHaveProperty('wait');release();const run=await launch;expect(run).not.toBeNull();
 h.f.finish({ok:true,sessionId:'sdk',summary:'done',costUsd:0});await run!.done;await tick();expect(h.admission.hostRuns()).toBe(0);
});
test("an idle project seeded by a reply during /open preflight prevents a second entry", async () => {
  const h = admissionHarness(), folder = scratch();
  const prior = { id: "prior", folder, task: "x", source: "neo" as const, chatId: 1, createdAt: 1 };
  h.ledger.recordOrder(prior);
  h.ledger.recordSession(prior.id, "fat");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "fat", ...profileDeps(h.base.cfg, "project") });
  const run = await handleMessage(`/open ${folder} continue`, 1, {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async () => {
      h.ledger.clearSessionsFor(folder);
      const seeded = h.registry.add({ ...prior, id: "seeded" });
      h.registry.setStatus(seeded.id, "idle");
    },
  });
  expect(run).toBeNull();
  expect(h.registry.list().map(s => s.id)).toEqual(["seeded"]);
  expect(h.admission.hostRuns()).toBe(0);
  expect(h.replies.join(" ")).toContain("admission changed");
});
test('a failed idle resume startup restores SDK identity and focus while releasing exact preparation',async()=>{
 const h=admissionHarness(),folder=scratch();const s=h.registry.add({id:'idle-stable',folder,task:'old',source:'neo',chatId:1,createdAt:1});h.registry.setStatus(s.id,'idle');h.registry.setSdkSessionId(s.id,'old-sdk','subscription');recordSessionContextLaunch(h.ledger,{sdkSessionId:'old-sdk',...profileDeps(h.base.cfg,'project')});h.registry.setFocus(1,s.id,'pinned');
 const deps={...h.base,start:()=>{throw Error('SDK startup unavailable');}};
 await expect(handleMessage('continue',1,deps)).rejects.toThrow('SDK startup unavailable');
 expect(h.registry.get(s.id)).toBe(s);expect(s.status).toBe('idle');expect(s.sdkSessionId).toBe('old-sdk');expect(h.registry.getFocus(1)?.session).toBe(s);expect(h.admission.hostRuns()).toBe(0);
});

test("with launch admission wired, a message during the settle handoff goes straight into the fresh session", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.7);
  const admission = createQueueMainWorkspace({ ledger: h.ledger, registry: h.registry, cfg: readParallelCfg({}, () => {}), now: () => 10,
    facts: (t) => ({ project: t.project, projectFolder: t.folder, configuredSlots: 2, hostCap: 3, provider: "subscription", gitAvailable: true, sealedProfileAvailable: true, localExecutorAvailable: true, checkImageLocal: true, dockerAvailable: true, frozenChecksAvailable: true }) });
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const replies: string[] = [];
  const b = {
    ...base,
    admission,
    reply: (_c: number, t: string) => void replies.push(t),
    handoff: async (s: { id: string; order: { folder: string } }) => {
      await slow;
      h.registry.setSdkSessionId(s.id, "");
      h.ledger.clearSessionsFor(s.order.folder);
    },
  } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.();
  f.runs[0].finish(ok("s1"));
  await tick();
  const sent = handleMessage("next thing", 9, b);
  await tick();
  release();
  await sent;
  for (let i = 0; i < 10; i++) await tick();
  expect(replies.filter((r) => r.includes("held") || r.includes("not delivered"))).toEqual([]);
  expect(f.runs).toHaveLength(2);
  expect(f.runs[1].resume).toBeUndefined();
  expect(f.runs[1].task).toContain("next thing");
});

test("with launch admission wired, every message sent during the settle handoff lands in the one fresh session, in order", async () => {
  const dir = gitScratch();
  const { f, h, base } = sweetHarness(0.7);
  const admission = createQueueMainWorkspace({ ledger: h.ledger, registry: h.registry, cfg: readParallelCfg({}, () => {}), now: () => 10,
    facts: (t) => ({ project: t.project, projectFolder: t.folder, configuredSlots: 2, hostCap: 3, provider: "subscription", gitAvailable: true, sealedProfileAvailable: true, localExecutorAvailable: true, checkImageLocal: true, dockerAvailable: true, frozenChecksAvailable: true }) });
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const replies: string[] = [];
  const b = {
    ...base,
    admission,
    reply: (_c: number, t: string) => void replies.push(t),
    handoff: async (s: { id: string; order: { folder: string } }) => {
      await slow;
      h.registry.setSdkSessionId(s.id, "");
      h.ledger.clearSessionsFor(s.order.folder);
    },
  } as typeof base;
  await handleMessage(`/open ${dir} work`, 9, b);
  h.registry.setFocus(9, h.registry.list()[0].id, "pinned");
  f.runs[0].h.onTurnComplete?.(ok("s1"));
  f.runs[0].h.onSettled?.();
  f.runs[0].finish(ok("s1"));
  await tick();
  const first = handleMessage("first words", 9, b);
  await tick();
  await handleMessage("second words", 9, b);
  release();
  await first;
  for (let i = 0; i < 10; i++) await tick();
  expect(replies.some((r) => r.includes("handing off") && r.includes("will follow"))).toBe(true);
  expect(replies.filter((r) => r.includes("held") || r.includes("send that again"))).toEqual([]);
  expect(f.runs).toHaveLength(2);
  const got = [f.runs[1].task, ...f.runs[1].followUps.map((x: unknown) => String(typeof x === "string" ? x : (x as { text?: string }).text ?? x))].join("\n");
  expect(got.indexOf("first words")).toBeGreaterThanOrEqual(0);
  expect(got.indexOf("second words")).toBeGreaterThan(got.indexOf("first words"));
});

// A message that meets a held worker transition is never dropped: it is saved in the todo queue (durable, FIFO per
// project) and the operator is told it will be sent by itself.
function idleProjectHeldByTransition(h: ReturnType<typeof harness>) {
  const s = h.registry.add({ id: "proj-1", source: "neo", folder: "/home/neo/agent/held-proj", task: "init", chatId: 77, createdAt: 1 }, 1);
  h.registry.setStatus(s.id, "idle");
  h.registry.setSdkSessionId(s.id, "sdk-proj"); // no launch provenance recorded: the resume gate holds it
  const base = { ...h.base, handoff: async () => { throw new Error("a held transition must not launch a handoff"); }, signals: () => ({ contextTokens: 250000, occupancy: 0.25, turns: 5, ageMs: 0, idleMs: 0 }) };
  return { s, base };
}

test("a message held by a worker transition is saved in the todo queue and the operator is told", async () => {
  const h = harness();
  const { s, base } = idleProjectHeldByTransition(h);
  h.registry.setFocus(77, s.id, "once");
  const queued: Array<Record<string, unknown>> = [];
  const cause = { msgId: h.ledger.insertMessage({ chatId: 77, role: "user", content: "ship the fix", at: 1, surface: "telegram" }), threadId: 6 };
  const todo = { submit: async (p: Record<string, unknown>) => { queued.push(p); return `queued as #${queued.length} for ${p.project}`; } } as never;
  expect(await handleMessage("ship the fix", 77, { ...base, todo }, "neo", cause)).toBeNull();
  expect(queued).toEqual([{ project: s.name, brief: "ship the fix", workClass: "interactive", lane: "queue", operatorMessageId: cause.msgId, cause }]);
});

test("an engine-marked cause whose msgId is an operator message does not carry operatorMessageId to the todo queue (ADR-0125)", async () => {
  const h = harness();
  const { s, base } = idleProjectHeldByTransition(h);
  h.registry.setFocus(77, s.id, "once");
  const queued: Array<Record<string, unknown>> = [];
  const msgId = h.ledger.insertMessage({ chatId: 77, role: "user", content: "ship the fix", at: 1, surface: "telegram" });
  const cause = { msgId, threadId: 6, engine: true as const };
  const todo = { submit: async (p: Record<string, unknown>) => { queued.push(p); return `queued as #${queued.length} for ${p.project}`; } } as never;
  expect(await handleMessage("ship the fix", 77, { ...base, todo }, "neo", cause)).toBeNull();
  expect(queued).toHaveLength(1);
  expect("operatorMessageId" in queued[0]!).toBe(false);
  const said = h.replies.join("\n");
  expect(said).toContain("saved");
  expect(said).not.toContain("not delivered");
  expect(h.registry.getFocus(77)?.session.id).toBe(s.id); // focus stays: nothing was consumed
  expect(h.registry.get(s.id)?.sdkSessionId).toBe("sdk-proj");
});

test("two messages held by a worker transition are saved in the order they were sent", async () => {
  const h = harness();
  const { s, base } = idleProjectHeldByTransition(h);
  const queued: string[] = [];
  const todo = { submit: async (p: { brief: string }) => { queued.push(p.brief); return `queued as #${queued.length}`; } } as never;
  for (const words of ["first", "second"]) {
    h.registry.setFocus(77, s.id, "once");
    await handleMessage(words, 77, { ...base, todo }, "neo");
  }
  expect(queued).toEqual(["first", "second"]);
});

test("with no todo queue a held message is quoted back, never dropped silently", async () => {
  const h = harness();
  const { s, base } = idleProjectHeldByTransition(h);
  h.registry.setFocus(77, s.id, "once");
  await handleMessage("keep these words", 77, base, "neo");
  expect(h.replies.join("\n")).toContain("keep these words");
});

test("a failed SDK start closes the attempted order and frees the project", async () => {
  const h = admissionHarness(), folder = scratch();
  let attempted = "";
  const start = (order: Order): never => { attempted = order.id; throw Error("SDK launch failed"); };
  await expect(handleMessage(`/open ${folder} resume`, 1, { ...h.base, start })).rejects.toThrow("SDK launch failed");
  expect(h.admission.hostRuns()).toBe(0);
  expect(h.registry.list()).toHaveLength(0);
  expect(h.ledger.getOutcome(attempted)?.status).toBe("error");
});

for (const failure of ["rejected worker", "failed bookkeeping"]) {
  test(`interactive completion releases the project after a ${failure}`, async () => {
    const h = admissionHarness(), folder = scratch();
    const done = Promise.withResolvers<RunResult>();
    const start: typeof h.f.start = (...args) => ({ ...h.f.start(...args), done: done.promise });
    const cause = { msgId: 31, threadId: 12 };
    const run = await handleMessage(`/open ${folder} first`, 1, { ...h.base, start }, "neo", cause);
    const session = h.registry.list()[0]!;
    expect(h.admission.hostRuns()).toBe(1);
    expect(h.registry.pendingCauses(session.id)).toEqual([cause]);
    if (failure === "rejected worker") {
      done.reject(new Error("provider failed before first event"));
      await expect(run!.done).rejects.toThrow("provider failed");
    } else {
      h.ledger.recordOutcome = () => { throw Error("ledger write failed"); };
      done.resolve({ ok: true, sessionId: "", summary: "finished", costUsd: 0 });
      await run!.done;
    }
    await tick();
    expect(h.admission.hostRuns()).toBe(0);
    expect(h.registry.getControl(session.id)).toBeUndefined();
    expect(session.status).toBe("idle");
    expect(h.registry.pendingCauses(session.id)).toEqual([]);
    expect(h.replies.some(t => /unexpect|could not save/i.test(t))).toBe(true);
    if (failure === "rejected worker") {
      expect(h.ledger.getOutcome(session.id)?.status).toBe("error");
      h.registry.setFocus(1, session.id, "pinned");
      expect(await handleMessage("retry", 1, h.base)).not.toBeNull();
      expect(h.f.followUps()).toEqual([]);
    }
  });
}

test("interactive completion of a rejected old worker leaves a replacement control and its turn intact", async () => {
  const h = admissionHarness(), folder = scratch();
  const done = Promise.withResolvers<RunResult>();
  let obsolete!: RunHandlers;
  const start: typeof h.f.start = (...args) => {
    obsolete = args[1];
    return { ...h.f.start(...args), done: done.promise };
  };
  const run = await handleMessage(`/open ${folder} first`, 1, { ...h.base, start });
  const session = h.registry.list()[0]!;
  const replacement = { followUp() {}, interrupt: async () => {} };
  h.registry.attachControl(session.id, replacement);
  const cause = { msgId: 32, threadId: 17 };
  h.registry.deliver(session.id, cause);
  obsolete.onTurnEnd?.(); // Claude settles its turn in finally before run.done rejects.
  done.reject(new Error("obsolete"));
  await expect(run!.done).rejects.toThrow("obsolete");
  await tick();
  expect(h.registry.getControl(session.id)).toBe(replacement);
  expect(h.registry.pendingCauses(session.id)).toEqual([cause]);
  expect(session.status).toBe("running");
  expect(h.admission.hostRuns()).toBe(1); // The replacement still owns its active slot.
  h.registry.remove(session.id);
  expect(h.admission.hostRuns()).toBe(0); // No leftover reservation from the previous worker.
});

test("a held opening releases its reservation before a stalled refusal reaches chat", async () => {
  const h = admissionHarness(), folder = scratch();
  h.ledger.recordOrder({ id: "legacy", folder, task: "x", source: "neo", chatId: 1, createdAt: 1 });
  h.ledger.recordSession("legacy", "unknown-sdk");
  const reply = Promise.withResolvers<void>();
  let notified = false;
  const opening = handleMessage(`/open ${folder} first`, 1, {
    ...h.base,
    signals: () => ({ contextTokens: 250000, occupancy: 0.25, turns: 5, ageMs: 0, idleMs: 0 }),
    reply: (_c, t) => { if (t.includes("not delivered")) { notified = true; return reply.promise; } },
  });
  try {
    await tick();
    expect(notified).toBe(true);
    expect(h.admission.hostRuns()).toBe(0);
  } finally { reply.resolve(); }
  expect(await opening).toBeNull();
});

for (const why of ["reload", "bind", "recheck"]) {
  test(`an opening refused at final admission by ${why} has no false acknowledgement or unfinished order`, async () => {
    const h = admissionHarness(), folder = scratch();
    let checks = 0;
    const lifecycle = { draining: () => why === "reload" && ++checks > 2 };
    const attempted: string[] = [];
    const record = h.ledger.recordOrder;
    h.ledger.recordOrder = (...args) => { attempted.push(args[0].id); return record(...args); };
    if (why === "bind") h.admission.bindCanonical = () => false;
    if (why === "recheck") h.admission.recheckCanonical = () => ({ wait: "canonical_open_held" });
    expect(await handleMessage(`/open ${folder} first`, 1, { ...h.base, lifecycle })).toBeNull();
    expect(h.registry.list()).toHaveLength(0);
    expect(h.admission.hostRuns()).toBe(0);
    expect(h.replies.some(t => t.startsWith("opening"))).toBe(false);
    expect(h.replies.some(t => /not started|refused|send .*again/i.test(t))).toBe(true);
    if (why === "bind") expect(attempted).toHaveLength(1);
    for (const id of attempted) expect(h.ledger.getOutcome(id)?.status).toBe("error");
  });
}

test("a closing dispatch with no pipeline completion promise never accepts a steer", async () => {
  const h = admissionHarness(), folder = scratch();
  const live = h.registry.add({ id: "dispatch", folder, task: "work", source: "neo", chatId: 1, createdAt: 1 });
  h.registry.setFocus(1, live.id, "pinned");
  let deliveries = 0;
  h.registry.attachControl(live.id, { closed: () => true, interrupt: async () => {}, followUp: () => { deliveries++; } });
  expect(await handleMessage("more", 1, h.base)).toBeNull();
  expect(deliveries).toBe(0);
  expect(h.replies.some(t => /still closing|send .*again/i.test(t))).toBe(true);
  expect(h.registry.getFocus(1)?.session).toBe(live);
});

test("a failed handoff resume reports joined words and survives a throwing failure notice", async () => {
  const h = admissionHarness(), folder = scratch();
  const live = h.registry.add({ id: "idle-joined", folder, task: "old", source: "neo", chatId: 1, createdAt: 1 });
  h.registry.setStatus(live.id, "idle");
  h.registry.setSdkSessionId(live.id, "joined-sdk", "subscription");
  recordSessionContextLaunch(h.ledger, { sdkSessionId: "joined-sdk", ...profileDeps(h.base.cfg, "project") });
  h.registry.setFocus(1, live.id, "pinned");
  const gate = Promise.withResolvers<void>();
  let attempted = "";
  const deps = {
    ...h.base,
    signals: () => ({ occupancy: 0.7, turns: 10, ageMs: 0, idleMs: 0 }),
    handoff: async () => { await gate.promise; },
    start: (o: Order): never => { attempted = o.task; throw Error("blocked start"); },
    reply: (_c: number, t: string) => {
      h.replies.push(t);
      if (t.includes("not delivered")) throw Error("chat offline");
    },
  };
  const first = handleMessage("first", 1, deps);
  await tick();
  await handleMessage("next request", 1, deps);
  expect(h.replies.some(t => t.includes("added"))).toBe(true);
  gate.resolve();
  await expect(first).rejects.toThrow("blocked start");
  expect(attempted).toContain("next request");
  expect(h.replies.some(t => t.includes("not delivered") && t.includes("next request"))).toBe(true);
  expect(live.status).toBe("idle");
  expect(h.admission.hostRuns()).toBe(0);
  expect(await handleMessage("another request", 1, { ...h.base, signals: () => ({ occupancy: 0.1, turns: 1, ageMs: 0, idleMs: 0 }) })).not.toBeNull();
});

for (const why of ["start", "recheck", "asynchronous startup", "live steer"]) {
  test(`a company delivery rejected during ${why} restores exactly its own reports`, async () => {
    const h = admissionHarness();
    const company = idleCompany(h);
    const queued = (text: string) => h.ledger.queueDispatcherReport("demo", text, 1);
    queued("owned");
    const fail = () => {
      const other = queued("unrelated");
      h.ledger.setDispatcherReportsDelivered([other], 7);
      queued("after");
    };
    const done = Promise.withResolvers<RunResult>();
    const start: typeof h.f.start = (...args) => {
      if (why === "start") { fail(); throw Error("blocked start"); }
      return { ...h.f.start(...args), done: done.promise };
    };
    if (why === "recheck") h.admission.recheckCanonical = () => { fail(); return { wait: "canonical_open_held" }; };
    if (why === "live steer") {
      h.registry.setStatus(company.id, "running");
      h.registry.attachControl(company.id, { interrupt: async () => {}, followUp: () => { fail(); throw Error("blocked steer"); } });
    }
    const attempt = handleMessage("hello", 9, { ...h.base, start });
    if (why === "recheck") expect(await attempt).toBeNull();
    else if (why === "asynchronous startup") {
      const run = await attempt;
      fail();
      done.reject(new Error("blocked asynchronously"));
      await expect(run!.done).rejects.toThrow("blocked asynchronously");
    } else await expect(attempt).rejects.toThrow("blocked");
    await tick();
    const texts = h.ledger.pendingDispatcherReports().map(r => r.text);
    expect(texts.filter(t => t === "owned" || t === "unrelated" || t === "after")).toEqual(["owned", "after"]);
    if (why !== "live steer") expect(h.admission.hostRuns()).toBe(0);
  });
}

test("the company never replays an inbox block already taken by the SDK even if its stream then fails", async () => {
  const { startOrder } = await import("../src/engine/session-runner");
  const h = admissionHarness();
  idleCompany(h);
  h.ledger.queueDispatcherReport("demo", "inbox block", 1);
  let received = false;
  const query = ({ prompt }: { prompt: AsyncIterable<unknown> }) => (async function* () {
    const first = await prompt[Symbol.asyncIterator]().next();
    received = JSON.stringify(first.value).includes("inbox block");
    throw new Error("stream ended after input");
  })();
  const run = await handleMessage("hello", 9, {
    ...h.base,
    start: (order, handlers, deps) => startOrder(order, handlers, { ...deps, query: query as never }),
  });
  expect((await run!.done).ok).toBe(false);
  await tick();
  expect(received).toBe(true);
  expect(h.ledger.pendingDispatcherReports()).toEqual([]);
});

const RAW_DIAGNOSTIC = "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use";

async function directRun() {
  const dir = scratch();
  let handlers!: RunHandlers;
  const f = fakeStart({ onStart: (h) => void (handlers = h) });
  const h = harness({ start: f.start });
  const lines: Array<{ text: string; priority?: string }> = [];
  h.base.reply = (_c: number, text: string, _p?: string, priority?: string) => void lines.push({ text, priority });
  const run = await handleMessage(`/open ${dir} do the thing`, 9, h.base);
  const session = h.registry.list()[0]!;
  const orderId = h.ledger.listRecent()[0]!.id;
  const finish = async (r: RunResult) => { f.finish(r); await run!.done; await Bun.sleep(1); };
  return { h, handlers, lines, session, orderId, finish };
}

test("a direct session stopped by the operator ends stopped, with a non-alert line and no diagnostic", async () => {
  const t = await directRun();
  await t.h.registry.getControl(t.session.id)!.interrupt({ by: { kind: "operator", surface: "telegram" }, code: "operator_stop", at: Date.now() });
  await t.finish({ ok: false, sessionId: "sdk-s", summary: RAW_DIAGNOSTIC, costUsd: 0 });

  expect(t.h.ledger.getOutcome(t.orderId)?.status).toBe("stopped");
  const last = t.lines.at(-1)!;
  expect(last.text).toContain("stopped by you from Telegram at");
  expect(last.priority).not.toBe("alert");
  expect(t.lines.some((l) => l.text.includes("ede_diagnostic"))).toBe(false);
  expect(t.h.ledger.listEvents({ kind: "run_stopped", orderId: t.orderId })[0]?.data).toMatchObject({ error: RAW_DIAGNOSTIC });
});

test("a direct session error without a stop replies in plain words and keeps the raw text in the ledger", async () => {
  const t = await directRun();
  await t.finish({ ok: false, sessionId: "sdk-s", summary: RAW_DIAGNOSTIC, costUsd: 0 });

  expect(t.h.ledger.getOutcome(t.orderId)).toMatchObject({ status: "error", summary: RAW_DIAGNOSTIC });
  const last = t.lines.at(-1)!;
  expect(last.text).toContain("ended in the middle of a step");
  expect(last.priority).toBe("alert");
  expect(t.lines.some((l) => l.text.includes("ede_diagnostic"))).toBe(false);
});

test("only a progress heartbeat moves lastProgressAt in a direct session", async () => {
  const t = await directRun();
  const before = t.h.registry.get(t.session.id)!.lastProgressAt;
  await Bun.sleep(2);
  t.handlers.onHeartbeat!(false);
  expect(t.h.registry.get(t.session.id)!.lastProgressAt).toBe(before);
  t.handlers.onHeartbeat!(true);
  expect(t.h.registry.get(t.session.id)!.lastProgressAt).toBeGreaterThan(before ?? 0);
  await t.finish({ ok: true, sessionId: "sdk-s", summary: "done", costUsd: 0 });
});
