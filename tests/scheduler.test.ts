import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import { test, expect } from "bun:test";
import { tickScheduler, folderBusy, type SchedulableLoop, type LoopStateStore } from "../src/engine/scheduler";
import { createRegistry } from "../src/engine/registry";
import { matchLoop, resolveLoopCfg, resolveSecretaryLoop } from "../src/engine/loops";
import type { NeoConfig } from "../src/config";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";

function memStore(init: Record<string, { lastRun?: number; enabled?: boolean }> = {}): LoopStateStore {
  const s = new Map(Object.entries(init));
  return {
    getLastRun: (n) => s.get(n)?.lastRun,
    setLastRun: (n, at) => void s.set(n, { ...s.get(n), lastRun: at }),
    isEnabled: (n) => s.get(n)?.enabled,
    setEnabled: (n, on) => void s.set(n, { ...s.get(n), enabled: on }),
  };
}
const loop = (over: Partial<SchedulableLoop> = {}): SchedulableLoop => ({
  name: "l",
  folder: "/p",
  trigger: { kind: "interval", everyMs: 1000 },
  enabledByDefault: true,
  ...over,
});

test("fires a due, enabled, free, unthrottled loop and records lastRun before starting", () => {
  const started: string[] = [];
  const store = memStore();
  tickScheduler({ loops: [loop()], store, isFolderBusy: () => false, throttled: () => false, now: 10_000, start: (d) => started.push(d.name) });
  expect(started).toEqual(["l"]);
  expect(store.getLastRun("l")).toBe(10_000);
});

test("skips when the folder is busy", () => {
  const started: string[] = [];
  tickScheduler({ loops: [loop()], store: memStore(), isFolderBusy: () => true, throttled: () => false, now: 10_000, start: (d) => started.push(d.name) });
  expect(started).toEqual([]);
});

test("skips when throttled", () => {
  const started: string[] = [];
  tickScheduler({ loops: [loop()], store: memStore(), isFolderBusy: () => false, throttled: () => true, now: 10_000, start: (d) => started.push(d.name) });
  expect(started).toEqual([]);
});

test("explicit disabled overrides enabledByDefault", () => {
  const started: string[] = [];
  tickScheduler({ loops: [loop()], store: memStore({ l: { enabled: false } }), isFolderBusy: () => false, throttled: () => false, now: 10_000, start: (d) => started.push(d.name) });
  expect(started).toEqual([]);
});

test("skips manual loops entirely", () => {
  const started: string[] = [];
  tickScheduler({ loops: [loop({ trigger: { kind: "manual" } })], store: memStore(), isFolderBusy: () => false, throttled: () => false, now: 10_000, start: (d) => started.push(d.name) });
  expect(started).toEqual([]);
});

// --- Failure isolation: one loop crashing must NEVER take down the tick (and, in the daemon, the
// whole process). A loop's `start` throwing synchronously — or returning a rejecting promise (the
// real 2026-07-24 crash: a loop whose folder was deleted → Bun.spawn ENOENT → uncaught rejection →
// daemon exit 1 → every in-memory session dropped) — must be caught, reported via onError, and the
// remaining loops must still fire.

test("a loop whose start throws synchronously is caught (onError), and does not abort the tick", () => {
  const started: string[] = [];
  const errored: string[] = [];
  tickScheduler({
    loops: [loop({ name: "boom" }), loop({ name: "ok", folder: "/p2" })],
    store: memStore(),
    isFolderBusy: () => false,
    throttled: () => false,
    now: 10_000,
    start: (d) => {
      if (d.name === "boom") throw new Error("kaboom");
      started.push(d.name);
    },
    onError: (d, err) => errored.push(`${d.name}:${(err as Error).message}`),
  });
  expect(errored).toEqual(["boom:kaboom"]);
  expect(started).toEqual(["ok"]); // the tick kept going after the crash
});

test("a loop whose start REJECTS asynchronously is caught (onError), no unhandled rejection", async () => {
  const errored: string[] = [];
  tickScheduler({
    loops: [loop({ name: "async-boom" })],
    store: memStore(),
    isFolderBusy: () => false,
    throttled: () => false,
    now: 10_000,
    start: () => Promise.reject(new Error("ENOENT")),
    onError: (d, err) => errored.push(`${d.name}:${(err as Error).message}`),
  });
  await Promise.resolve(); // let the rejection settle
  await Promise.resolve();
  expect(errored).toEqual(["async-boom:ENOENT"]);
});

// --- folderBusy: the company-folder-aware busy predicate (daemon.ts's isFolderBusy) -------------
// The always-on default project is registered IDLE forever (registerDefaultProject), so a plain
// presence check ("is there an OPEN session for this folder") would see the company folder as
// permanently busy and starve any loop scheduled against it (e.g. memory-dream). folderBusy fixes
// this WITHOUT changing behavior for every other folder, which keeps today's presence semantics
// (an OPEN session — running OR idle — still counts as busy).

test("folderBusy: no session registered for the folder → not busy", () => {
  const registry = createRegistry();
  expect(folderBusy(registry, "/company")).toBe(false);
});

test("folderBusy: the COMPANY folder with only an IDLE session → NOT busy (the always-on default project must never starve a company-scheduled loop)", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "c", source: "neo", folder: "/company", task: "", chatId: -1, createdAt: 0 }, 0);
  registry.setStatus(s.id, "idle");
  expect(folderBusy(registry, "/company")).toBe(false);
});

test("folderBusy: the COMPANY folder with a RUNNING session → busy", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "c", source: "neo", folder: "/company", task: "", chatId: -1, createdAt: 0 }, 0);
  // registry.add() starts a session as "running" by default.
  expect(s.status).toBe("running");
  expect(folderBusy(registry, "/company")).toBe(true);
});

test("folderBusy: a closed (idle-status) session in any folder is not busy", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "p", source: "neo", folder: "/home/acme", task: "", chatId: 1, createdAt: 0 }, 0);
  registry.setStatus(s.id, "idle");
  expect(folderBusy(registry, "/home/acme")).toBe(false);
});

// --- Busy means MID-TURN (roadmap step 10). An open session between turns keeps status "running" for
// its whole life; counting it as busy starved every loop on 6 Nov 2026. ---

const ctl = (active: boolean) => ({ active: () => active }) as never;

test("folderBusy: an open session sitting BETWEEN turns does not block", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "p", source: "neo", folder: "/home/neo", task: "", chatId: 1, createdAt: 0 }, 0);
  registry.attachControl(s.id, ctl(false));
  expect(folderBusy(registry, "/home/neo")).toBe(false);
});

test("folderBusy: a session MID-TURN blocks", () => {
  const registry = createRegistry();
  const s = registry.add({ id: "p", source: "neo", folder: "/home/neo", task: "", chatId: 1, createdAt: 0 }, 0);
  registry.attachControl(s.id, ctl(true));
  expect(folderBusy(registry, "/home/neo")).toBe(true);
});

test("tickScheduler: a loop that cannot conflict with a session (conflictsWithSession=false) runs beside a busy folder", () => {
  const started: string[] = [];
  tickScheduler({
    loops: [loop()], store: memStore(), isFolderBusy: () => true, throttled: () => false, now: 10_000,
    conflictsWithSession: () => false, start: (d) => started.push(d.name),
  });
  expect(started).toEqual(["l"]);
});

test("tickScheduler: a writing loop (conflictsWithSession=true) is skipped while busy, and retried at the next tick", () => {
  const started: string[] = [];
  const store = memStore();
  let busy = true;
  const deps = () => ({
    loops: [loop()], store, isFolderBusy: () => busy, throttled: () => false,
    conflictsWithSession: () => true, start: (d: SchedulableLoop) => started.push(d.name),
  });
  tickScheduler({ ...deps(), now: 10_000 });
  expect(started).toEqual([]);
  expect(store.getLastRun("l")).toBeUndefined(); // a busy skip is NOT a run
  busy = false;
  tickScheduler({ ...deps(), now: 70_000 });
  expect(started).toEqual(["l"]);
});

test("tickScheduler: a loop skipped busy for longer than its period reports starvation once per streak", () => {
  const starved: Array<[string, number]> = [];
  const busySince = new Map<string, number>();
  let busy = true;
  const tick = (now: number) =>
    tickScheduler({
      loops: [loop({ trigger: { kind: "interval", everyMs: 1000 } })], store: memStore(), isFolderBusy: () => busy, throttled: () => false,
      now, busySince, onStarved: (d, ms) => starved.push([d.name, ms]), start: () => undefined,
    });
  tick(10_000); // first busy skip: streak starts
  tick(10_500); // 500ms < period
  expect(starved).toEqual([]);
  tick(11_500); // 1500ms > 1000ms period
  expect(starved).toEqual([["l", 1500]]);
  tick(12_500); // same streak: not reported again
  expect(starved.length).toBe(1);
  busy = false;
  tick(13_000); // fires: streak cleared
  expect(busySince.has("l")).toBe(false);
});

// --- Daemon-level wiring: resolve the loop's folder BEFORE the busy check ------------------------
// The bug: the scheduler tick used to check `isFolderBusy(def.folder)` against a company-folder
// loop's UNRESOLVED "company" sentinel (never the real company folder), so it could never observe
// the company session as busy — risking a concurrent run against a live operator session in
// the same folder. The fix resolves every loop (resolveLoopCfg) before scheduling, so this test
// exercises the exact pairing daemon.ts now wires: resolved loops + folderBusy.

function fakeNeoConfig(companyFolder: string): NeoConfig {
  return {
    telegramToken: "",
    telegramAllowFrom: [],
    geminiApiKey: "",
    botUsername: "",
    webHost: "127.0.0.1",
    webPort: 3003,
    webBindRetryMs: 15_000,
    publicUrl: "",
    providers: { ownWork: "subscription", customerWork: "gemini" },
    subscriptionInteractiveReservePct: 0.2,
    workRoot: "/home",
    companyFolder,
    budgetWindowUsd: 100,
    budgetWindowMs: 3_600_000,
    agentIngressSecret: "",
    gatewaySendUrl: "",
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
    workers: { company: {}, project: {}, dispatch: {}, loop: {}, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 },
    workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
    workerEnv: {},
    telegramToolSteps: false,
    telegramFloodMaxWaitMs: 30_000,
  };
}

test("scheduler wiring: the secretary (a company-folder loop) fires against an IDLE company session, but is skipped while it's RUNNING", () => {
  const companyFolder = "/tmp/neo-fake-company";
  const cfg = fakeNeoConfig(companyFolder);
  const registry = createRegistry();
  // The built-in's real trigger is a scheduled cron, which would make this test's
  // due-ness depend on wall-clock alignment — irrelevant to what's under test here (folder
  // resolution + the busy guard), so it's swapped for a plain interval trigger; the folder
  // resolution (the thing this test actually exercises) is untouched.
  const dreamLoop = { ...resolveSecretaryLoop(resolveLoopCfg(matchLoop("secretary")!, cfg), cfg), trigger: { kind: "interval" as const, everyMs: 1_000 } };
  expect(dreamLoop.folder).toBe(companyFolder); // sentinel resolved to the real folder

  // The always-on company session, IDLE (registerDefaultProject's steady state).
  const session = registry.add({ id: "company", source: "neo", folder: companyFolder, task: "", chatId: -1, createdAt: 0 }, 0);
  registry.setStatus(session.id, "idle");

  let started: string[] = [];
  tickScheduler({
    loops: [dreamLoop],
    store: memStore({ "secretary": { enabled: true } }),
    isFolderBusy: (folder) => folderBusy(registry, folder),
    throttled: () => false,
    now: 10_000,
    start: (d) => started.push(d.name),
  });
  expect(started).toEqual(["secretary"]); // idle company → not busy → fires

  // Now the company session is mid-turn (a live operator conversation).
  registry.setStatus(session.id, "running");
  registry.attachControl(session.id, ctl(true));
  started = [];
  tickScheduler({
    loops: [dreamLoop],
    store: memStore({ "secretary": { enabled: true } }), // fresh store — lastRun would otherwise block re-fire
    isFolderBusy: (folder) => folderBusy(registry, folder),
    throttled: () => false,
    now: 20_000,
    start: (d) => started.push(d.name),
  });
  expect(started).toEqual([]); // running company → busy → skipped
});

test("an at loop is disabled and started once, even hours late, and not again (AC 2.0.4.2)", () => {
  const started: string[] = [];
  const store = memStore();
  const at = loop({ trigger: { kind: "at", atMs: 1_000 } });
  const deps = { loops: [at], store, isFolderBusy: () => false, throttled: () => false, start: (d: SchedulableLoop) => started.push(d.name) };
  tickScheduler({ ...deps, now: 1_000 + 5 * 3_600_000 });
  expect(started).toEqual(["l"]);
  expect(store.isEnabled("l")).toBe(false);
  tickScheduler({ ...deps, now: 1_000 + 6 * 3_600_000 });
  expect(started).toEqual(["l"]);
});

test("opensFolder false skips the busy and throttle checks; the default does not (AC 2.0.2.2)", () => {
  const started: string[] = [];
  const base = { loops: [loop()], isFolderBusy: () => true, throttled: () => true, now: 10_000, start: (d: SchedulableLoop) => started.push(d.name) };
  tickScheduler({ ...base, store: memStore() });
  expect(started).toEqual([]);
  tickScheduler({ ...base, store: memStore(), opensFolder: () => false });
  expect(started).toEqual(["l"]);
  tickScheduler({ ...base, store: memStore(), opensFolder: () => true });
  expect(started).toEqual(["l"]);
});
