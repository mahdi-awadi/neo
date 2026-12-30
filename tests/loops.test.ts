import { DEFAULT_WORKER_TOOL_OUTPUT } from "../src/engine/worker-tool-output";
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { handleLoop, startLoop, startScheduledLoop, matchLoop, listLoops, loopProjectTag, createLoop, updateLoop, deleteLoop, effectiveLoops, type LoopDef } from "../src/engine/loops";
import { openLedger } from "../src/engine/ledger";
import { encodeCwd } from "../src/engine/context-policy";
import type { LoopInput } from "../src/engine/loop-validate";
import type { RunResult, RunDeps } from "../src/engine/session-runner";
import type { NeoConfig } from "../src/config";
import { DEFAULT_FAULTS, DEFAULT_HEALTH, DEFAULT_MODELS, DEFAULT_UPDATES, DEFAULT_WORKER_SHELL } from "../src/config";

const okRun = (sid = "s"): RunResult => ({ ok: true, sessionId: sid, summary: "", costUsd: 0 });
const defMethods = { listLoopDefs: () => [], saveLoopDef: () => {}, deleteLoopDef: () => {}, listCacheObservations: () => [], modelWindows: () => ({}) };
const cinput = (over: Partial<LoopInput> = {}): LoopInput => ({
  name: "nightly-fmt",
  summary: "fmt",
  folder: "/home/neo",
  prompt: "do it",
  goalKind: "command",
  goalCommand: "true",
  triggerKind: "cron",
  cronExpr: "0 4 * * *",
  maxIterations: 3,
  ...over,
});

test("matchLoop normalizes '<project> <goal>' and finds the loop", () => {
  expect(matchLoop("docs sweep")?.name).toBe("docs-sweep");
  expect(matchLoop("docs-sweep")?.name).toBe("docs-sweep");
  expect(matchLoop("DOCS   SWEEP")?.name).toBe("docs-sweep"); // case + extra spaces
  expect(matchLoop("nope")).toBeUndefined();
});

test("listLoops returns the available loops with name/usage/summary", () => {
  const ls = listLoops();
  const sweep = ls.find((l) => l.name === "docs-sweep");
  expect(sweep).toBeTruthy();
  expect(sweep?.usage).toContain("/loop");
  expect(typeof sweep?.summary).toBe("string");
});

test("handleLoop ignores non-loop text", () => {
  expect(handleLoop("hello there", 1, { reply: () => {} })).toBe(false);
  expect(handleLoop("/list", 1, { reply: () => {} })).toBe(false);
});

test("/loop with no args lists the available loops", () => {
  const replies: string[] = [];
  expect(handleLoop("/loop", 1, { reply: (_c, t) => void replies.push(t) })).toBe(true);
  expect(replies.join("\n").toLowerCase()).toContain("green");
});

test("/loop with an unknown loop replies with the list", () => {
  const replies: string[] = [];
  handleLoop("/loop wat huh", 1, { reply: (_c, t) => void replies.push(t) });
  expect(replies.join("\n").toLowerCase()).toContain("green");
});

test("startLoop runs the loop, streams progress, and reports the outcome", async () => {
  const replies: string[] = [];
  let ran = 0;
  let n = 0;
  const out = await startLoop(matchLoop("green")!, 1, {
    reply: (_c, t) => void replies.push(t),
    run: async (_o, h) => {
      ran++;
      h.onMessage("formatting");
      return okRun();
    },
    check: async () => ({ met: n++ > 0, detail: `c${n}` }), // not met, then met
  });
  expect(out.met).toBe(true);
  expect(ran).toBe(1);
  expect(replies.some((r) => r.toLowerCase().includes("start"))).toBe(true);
  expect(replies.some((r) => r.toLowerCase().includes("goal met"))).toBe(true);
});

// A fire-once reminder-style scheduled loop (like a nightly hearings reminder): one iteration,
// goal never met on its own, folder under /home so its project tag is the basename.
const remLoop = (folder = "/home/acme"): LoopDef => ({
  name: "rem",
  usage: "/loop rem",
  summary: "reminder",
  folder,
  prompt: "check hearings",
  goal: { kind: "command", command: ["sh", "-c", "false"] },
  trigger: { kind: "cron", expr: "0 4 * * *" },
  bounds: { maxIterations: 1 },
});

test("startScheduledLoop forwards worker text to the operator channel tagged with the loop's project, no chrome", async () => {
  const replies: Array<{ chatId: number; text: string; project?: string }> = [];
  const out = await startScheduledLoop(remLoop(), {
    chatId: 4242,
    reply: (chatId, text, project) => void replies.push({ chatId, text, project }),
    run: async (_o, h) => {
      h.onMessage("You have a hearing tomorrow at 9am (case #123).");
      return okRun();
    },
    check: async () => ({ met: false, detail: "no hearings check" }),
  });
  expect(out.iterations).toBe(1);
  // Exactly the worker's line reaches the operator, tagged with the folder-derived project.
  expect(replies).toEqual([
    { chatId: 4242, text: "You have a hearing tomorrow at 9am (case #123).", project: "acme" },
  ]);
  // No starting / iteration / outcome chrome — only real worker output.
  expect(replies.some((r) => /start|iteration|goal met|⚠️|🔁/i.test(r.text))).toBe(false);
});

test("startScheduledLoop stays silent when the worker produces no text (silent success)", async () => {
  const replies: string[] = [];
  await startScheduledLoop(remLoop(), {
    chatId: 1,
    reply: (_c, t) => void replies.push(t),
    run: async () => okRun(), // worker emits no assistant text
    check: async () => ({ met: false, detail: "" }),
  });
  expect(replies).toEqual([]); // nothing forwarded → no per-iteration spam
});

// ADR-0045: a `report: "goal"` loop sends only its goal's output, once, never the worker's text.
test("startScheduledLoop with report goal sends the goal detail once and no worker text", async () => {
  const replies: Array<{ text: string; project?: string }> = [];
  let checks = 0;
  const out = await startScheduledLoop({ ...remLoop(), report: "goal", bounds: { maxIterations: 2 } }, {
    chatId: 7,
    reply: (_c, text, project) => void replies.push({ text, project }),
    run: async (_o, h) => {
      h.onMessage("Let me look at the threads first.");
      return okRun();
    },
    check: async () => (++checks === 1 ? { met: false, detail: "exit 1", output: "not yet" } : { met: true, detail: "exit 0: • m1 acme — approve?", output: "⏳ Waiting on you (1):\n• m1 acme — approve?" }),
  });
  expect(out.met).toBe(true);
  expect(replies).toEqual([{ text: "⏳ Waiting on you (1):\n• m1 acme — approve?", project: "acme" }]);
});

test("startScheduledLoop with report goal sends nothing when the goal prints nothing (no worker run when met first)", async () => {
  const replies: string[] = [];
  let ran = 0;
  await startScheduledLoop({ ...remLoop(), report: "goal" }, {
    chatId: 7,
    reply: (_c, t) => void replies.push(t),
    run: async () => (ran++, okRun()),
    check: async () => ({ met: true, detail: "exit 0", output: "   " }),
  });
  expect(ran).toBe(0);
  expect(replies).toEqual([]);
});

test("a manual run of a report-goal loop also sends the goal output (the fingerprint is spent either way)", async () => {
  const replies: string[] = [];
  await startLoop({ ...remLoop(), report: "goal" }, 7, {
    reply: (_c, t) => void replies.push(t),
    run: async () => okRun(),
    check: async () => ({ met: true, detail: "exit 0: • m1 acme — approve?", output: "⏳ Waiting on you (1):\n• m1 acme — approve?" }),
  });
  expect(replies).toContain("⏳ Waiting on you (1):\n• m1 acme — approve?");
});

// Full NeoConfig fixture (2026-07-23 review finding #7): loopRunExtras derives BOTH the per-path
// worker profile (profileDeps(cfg, "loop")) and the context-policy resume gate from `cfg` — this
// proves a real `cfg` actually reaches runProjectLoop's iterate() call, not just that the plumbing
// compiles.
function loopCfg(over: Partial<NeoConfig> = {}): NeoConfig {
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
    companyFolder: "/tmp/agent",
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
    workers: { company: {}, project: {}, dispatch: {}, loop: { model: "loop-test-model" }, judge: {}, ingress: {}, handoff: {}, secretary: {}, consult: {}, review: {}, tester: {}, "review-vote": {} },
    workerContext: { defaultTokens: 200000, bigTokens: 1000000, plannerTokens: 200000 },
    workerToolOutput: { ...DEFAULT_WORKER_TOOL_OUTPUT },
    workerEnv: {},
    telegramToolSteps: false,
    telegramFloodMaxWaitMs: 30_000,
    ...over,
  };
}

test("startScheduledLoop wires loopRunExtras' runDeps + context-policy resume gate into runProjectLoop's iterate() calls", async () => {
  const folder = "/home/neo-loop-gate-fixture";
  const sdkId = "sdk-loop-gate-fat";
  const transcriptDir = join(homedir(), ".claude", "projects", encodeCwd(folder));
  mkdirSync(transcriptDir, { recursive: true });
  // A fat pre-resume transcript: 150k input-side tokens against a configured 200k window = 0.75
  // occupancy, ≥ contextPolicy.sweetSpotPct (0.65) → the gate should drop this resume. (The window is
  // set, not guessed: a guessed window drives no band rule — ADR-0021.)
  writeFileSync(
    join(transcriptDir, `${sdkId}.jsonl`),
    JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: { usage: { input_tokens: 150_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) + "\n",
  );
  const loop: LoopDef = { ...remLoop(folder), bounds: { maxIterations: 5 } };
  try {
    // Case 1 (a 200k window): the gate sees the fat transcript and drops the resume —
    // iteration 2 must run WITHOUT the sdk id it would otherwise have carried.
    const dropped: Array<{ resume?: string; model?: string }> = [];
    let n1 = 0;
    const out1 = await startScheduledLoop(loop, {
      chatId: 1,
      reply: () => {},
      cfg: loopCfg({ contextPolicy: { ...loopCfg().contextPolicy, windowTokensByModel: { default: 200_000 } } }),
      run: async (_o, _h, runDeps) => {
        dropped.push({ resume: runDeps?.resume, model: runDeps?.model });
        return okRun(sdkId);
      },
      check: async () => ({ met: n1++ >= 2, detail: "" }),
    });
    expect(out1.iterations).toBe(2);
    expect(dropped).toHaveLength(2);
    expect(dropped[0].resume).toBeUndefined(); // first iteration: nothing to resume yet
    expect(dropped[1].resume).toBeUndefined(); // second: the gate saw sdkId and dropped it (fat transcript)
    // profileDeps(cfg, "loop") reached the run call on BOTH iterations.
    expect(dropped[0].model).toBe("loop-test-model");
    expect(dropped[1].model).toBe("loop-test-model");

    // Case 2 — same transcript, but a windowTokensByModel override widens the window so occupancy
    // drops well under sweetSpotPct: the SAME gate now KEEPS the resume, proving case 1 wasn't a
    // no-op (the gate is actually wired to cfg, not bypassed).
    const kept: Array<{ resume?: string; model?: string }> = [];
    let n2 = 0;
    const wideCfg = loopCfg({ contextPolicy: { ...loopCfg().contextPolicy, windowTokensByModel: { default: 1_000_000 } } });
    await startScheduledLoop(loop, {
      chatId: 1,
      reply: () => {},
      cfg: wideCfg,
      run: async (_o, _h, runDeps) => {
        kept.push({ resume: runDeps?.resume, model: runDeps?.model });
        return okRun(sdkId);
      },
      check: async () => ({ met: n2++ >= 2, detail: "" }),
    });
    expect(kept[1].resume).toBe(sdkId); // gate kept it — the resume id actually reached iterate()
  } finally {
    rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test("a named project loop receives only that project's explicit Codex Docker socket", async () => {
  let socket: string | false | undefined;
  await startScheduledLoop(remLoop("/home/eticket-v3"), {
    chatId: 1,
    reply: () => {},
    cfg: loopCfg({ projects: { "eticket-v3": { codexDockerSocket: "/run/neo/eticket-docker.sock" } } }),
    run: async (_order, _handlers, runDeps) => {
      socket = runDeps?.codexDockerSocket;
      return okRun();
    },
    check: async () => ({ met: false, detail: "run once" }),
  });
  expect(socket).toBe("/run/neo/eticket-docker.sock");
});

test("a named project loop preserves an explicit Codex Docker opt-out", async () => {
  let seen: RunDeps | undefined;
  await startScheduledLoop(remLoop("/home/eticket-v3"), {
    chatId: 1, reply: () => {},
    cfg: loopCfg({ projects: { "eticket-v3": { codexDockerSocket: false } } }),
    run: async (_order, _handlers, runDeps) => { seen = runDeps; return okRun(); },
    check: async () => ({ met: false, detail: "run once" }),
  });
  expect(seen?.codexDockerSocket).toBe(false);
});

test("named project loop receives its network-only grant", async () => {
  let seen: RunDeps | undefined;
  await startScheduledLoop(remLoop("/home/eticket-v3"), {
    chatId: 1, reply: () => {},
    cfg: loopCfg({ projects: { "eticket-v3": { codexNetworkDomains: ["github.com"] }, other: { codexNetworkDomains: ["other.example"] } } }),
    run: async (_o, _h, runDeps) => { seen = runDeps; return okRun(); },
    check: async () => ({ met: false, detail: "run once" }),
  });
  expect(seen?.codexNetworkDomains).toEqual(["github.com"]);
  expect(seen?.codexDockerSocket).toBeUndefined();
});

test("an observing project loop never receives its configured network grant", async () => {
  let seen: RunDeps | undefined;
  await startScheduledLoop({ ...remLoop("/home/eticket-v3"), observe: true }, {
    chatId: 1, reply: () => {},
    cfg: loopCfg({ projects: { "eticket-v3": { codexNetworkDomains: ["github.com"] } } }),
    run: async (_o, _h, runDeps) => { seen = runDeps; return okRun(); },
    check: async () => ({ met: false, detail: "run once" }),
  });
  expect(seen).toBeDefined();
  expect(seen?.codexNetworkDomains).toBeUndefined();
});

test("company loop cannot inherit a same-named project network grant", async () => {
  let seen: RunDeps | undefined;
  await startScheduledLoop(remLoop("/tmp/company-network/../agent"), {
    chatId: 1, reply: () => {},
    cfg: loopCfg({ companyFolder: "/tmp/agent", projects: { agent: { codexNetworkDomains: ["github.com"] } } }),
    run: async (_o, _h, runDeps) => { seen = runDeps; return okRun(); },
    check: async () => ({ met: false, detail: "run once" }),
  });
  expect(seen).toBeDefined();
  expect(seen?.codexNetworkDomains).toBeUndefined();
});

test("missing or malformed company identity leaves project networking closed while the loop still runs", async () => {
  for (const companyFolder of [undefined, "", "   ", 7]) {
    let seen: RunDeps | undefined;
    await startScheduledLoop(remLoop("/home/eticket-v3"), {
      chatId: 1, reply: () => {},
      cfg: loopCfg({ companyFolder: companyFolder as unknown as string, projects: { "eticket-v3": { codexNetworkDomains: ["github.com"] } } }),
      run: async (_o, _h, runDeps) => { seen = runDeps; return okRun(); },
      check: async () => ({ met: false, detail: "run once" }),
    });
    expect(seen).toBeDefined();
    expect(seen?.codexNetworkDomains).toBeUndefined();
  }
});

test("/loop <name> on enables a scheduled loop via the store", () => {
  const replies: string[] = [];
  const enabled = new Map<string, boolean>();
  const store = {
    getLastRun: () => undefined,
    setLastRun: () => {},
    isEnabled: (n: string) => enabled.get(n),
    setEnabled: (n: string, on: boolean) => void enabled.set(n, on),
    ...defMethods,
  };
  const handled = handleLoop("/loop docs-sweep on", 1, { reply: (_c, t) => void replies.push(t), store });
  expect(handled).toBe(true);
  expect(enabled.get("docs-sweep")).toBe(true);
  expect(replies.join("\n").toLowerCase()).toContain("on");
});

test("/loop <name> off disables it", () => {
  const enabled = new Map<string, boolean>([["docs-sweep", true]]);
  const store = {
    getLastRun: () => undefined,
    setLastRun: () => {},
    isEnabled: (n: string) => enabled.get(n),
    setEnabled: (n: string, on: boolean) => void enabled.set(n, on),
    ...defMethods,
  };
  handleLoop("/loop docs-sweep off", 1, { reply: () => {}, store });
  expect(enabled.get("docs-sweep")).toBe(false);
});

test("createLoop persists a custom loop that then appears in the merged set", () => {
  const led = openLedger(":memory:");
  const r = createLoop(cinput(), led);
  expect(r.ok).toBe(true);
  expect(matchLoop("nightly-fmt", led)?.name).toBe("nightly-fmt");
  expect(effectiveLoops(led).some((l) => l.name === "nightly-fmt")).toBe(true);
  expect(listLoops(led).find((l) => l.name === "nightly-fmt")?.custom).toBe(true);
});

test("createLoop rejects a name that collides with a built-in", () => {
  const led = openLedger(":memory:");
  expect(createLoop(cinput({ name: "green" }), led).ok).toBe(false);
});

test("built-ins win over a custom row with the same name", () => {
  const led = openLedger(":memory:");
  led.saveLoopDef("green", JSON.stringify({ name: "green", folder: "/x", goal: {}, trigger: {}, bounds: {} }));
  expect(effectiveLoops(led).filter((l) => l.name === "green")).toHaveLength(1);
  expect(matchLoop("green", led)?.folder).toBe(process.cwd()); // the built-in (self-repo), not the custom row
});

test("updateLoop and deleteLoop reject built-ins, accept custom", () => {
  const led = openLedger(":memory:");
  createLoop(cinput(), led);
  expect(updateLoop("green", cinput(), led).ok).toBe(false);
  expect(deleteLoop("green", led).ok).toBe(false);
  expect(updateLoop("nightly-fmt", cinput({ summary: "fmt v2" }), led).ok).toBe(true);
  expect(matchLoop("nightly-fmt", led)?.summary).toBe("fmt v2");
  expect(deleteLoop("nightly-fmt", led).ok).toBe(true);
  expect(matchLoop("nightly-fmt", led)).toBeUndefined();
});

test("effectiveLoops skips unparseable custom rows", () => {
  const led = openLedger(":memory:");
  led.saveLoopDef("broken", "{not json");
  expect(effectiveLoops(led).some((l) => l.name === "broken")).toBe(false);
});

test("mywellbeing-checkin is a fire-once daily-morning wellbeing loop", () => {
  const loop = matchLoop("mywellbeing-checkin");
  expect(loop).toBeTruthy();
  // Fire-once: a NEVER-met command goal + a single iteration. runLoop checks the goal BEFORE each
  // iteration, so a truthy/met goal would skip the run entirely — the check-in must use a goal that
  // never holds so exactly one iteration fires (docs/loops.md gotcha; mirrors the remLoop fixture).
  expect(loop!.goal).toEqual({ kind: "command", command: ["sh", "-c", "false"] });
  expect(loop!.bounds.maxIterations).toBe(1);
  // Small budget cap, in line with the other built-ins (green 5, sweeps 10).
  expect(loop!.bounds.budgetUsd).toBeGreaterThan(0);
  expect(loop!.bounds.budgetUsd).toBeLessThanOrEqual(5);
  // Scheduled: cron, once each morning (06:00 server-local ≈ 09:00 Asia/Baghdad under a UTC clock).
  expect(loop!.trigger).toEqual({ kind: "cron", expr: "0 6 * * *" });
  // Project tag = folder basename, so a scheduled fire streams its text tagged #mywell-being.
  expect(loop!.folder).toBe("/home/mywell-being");
  expect(loopProjectTag(loop!)).toBe("mywell-being");
  // Disabled until the operator turns it on with `/loop mywellbeing-checkin on`.
  expect(loop!.enabledByDefault).toBe(false);
  // The action drives the project's daily check-in (diabetes/sleep) and emits it AS TEXT — only the
  // worker's text reaches the operator, so the prompt must make it write the questions/proposals out.
  const p = loop!.prompt.toLowerCase();
  expect(p).toContain("check-in");
  expect(p).toContain("glucose");
  expect(p).toContain("text"); // instructs the worker to emit its check-in as its text reply
});

// Reads a `tool()`-built SDK tool's handler off an in-process McpServer instance the same way
// dispatch.test.ts's neoToolNames helper does (createSdkMcpServer exposes its registered tools on
// `.instance._registeredTools` at runtime — there's no public API to call a tool without going
// through the full MCP wire protocol).
function toolHandler(
  servers: Record<string, unknown> | undefined,
  serverName: string,
  toolName: string,
): ((args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }>) | undefined {
  const server = servers?.[serverName] as { instance?: { _registeredTools?: Record<string, unknown> } } | undefined;
  const tool = server?.instance?._registeredTools?.[toolName] as
    | { handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ type: string; text?: string }> }> }
    | undefined;
  return tool?.handler;
}

test("startLoop gives a normal loop (green) no extra MCP server (the dream loop's memory server is gone, ADR-0100)", async () => {
  const cfg = loopCfg({});
  let greenRunDeps: RunDeps | undefined;
  let n = 0;
  await startLoop(matchLoop("green")!, 1, {
    reply: () => {},
    cfg,
    run: async (_o, _h, runDeps) => {
      greenRunDeps = runDeps;
      return okRun();
    },
    check: async () => ({ met: n++ > 0, detail: "" }),
  });
  expect(greenRunDeps?.mcpServers).toBeUndefined();
});

// ADR-0021: a loop iteration that starts fresh instead of resuming is a context reset — recorded with
// its reason, like every other one.
test("a loop resume dropped by the context gate is recorded as a fresh start with its reason", async () => {
  const folder = "/home/neo-loop-fresh-fixture";
  const sdkId = "sdk-loop-fresh";
  const transcriptDir = join(homedir(), ".claude", "projects", encodeCwd(folder));
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(
    join(transcriptDir, `${sdkId}.jsonl`),
    JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { usage: { input_tokens: 150_000 } } }) + "\n",
  );
  const store = openLedger(":memory:");
  try {
    let n = 0;
    await startScheduledLoop({ ...remLoop(folder), bounds: { maxIterations: 5 } }, {
      chatId: 1,
      reply: () => {},
      cfg: loopCfg({ contextPolicy: { ...loopCfg().contextPolicy, windowTokensByModel: { default: 200_000 } } }),
      store,
      run: async () => okRun(sdkId),
      check: async () => ({ met: n++ >= 2, detail: "" }), // the goal is checked before the first iteration too
    });
    expect(store.listContextEvents({ folder })[0]).toMatchObject({ verdict: "fresh", reason: "above-sweet-spot", boundary: "resume", sessionId: sdkId });
  } finally {
    rmSync(transcriptDir, { recursive: true, force: true });
  }
});

// ---- T20 (W2): loops run through the fire controller ----
import { readFileSync } from "node:fs";
import { DEFAULT_LOOPS_CFG } from "../src/engine/loop-cfg";
import { READONLY_DENY } from "../src/engine/loop-fire";
import { loopPreambleBrief, LOOPS } from "../src/engine/loops";
import { LOOP_PUSH_RULE, PUSH_RULE, FINISH_RULE, QUALITY_RULE } from "../src/engine/standing-rules";

const withLoops = (silentToken = "", over: Partial<NeoConfig> = {}): NeoConfig =>
  loopCfg({ loops: { ...DEFAULT_LOOPS_CFG, silentToken }, ...over });

test("T20: the silence token drops a worker message that equals it, and nothing is sent", async () => {
  const replies: string[] = [];
  await startScheduledLoop(remLoop(), {
    chatId: 1, reply: (_c, t) => void replies.push(t), cfg: withLoops("NEO_SILENT"),
    run: async (_o, h) => { h.onMessage("  NEO_SILENT \n"); h.onMessage("real news"); return okRun(); },
    check: async () => ({ met: false, detail: "" }),
  });
  expect(replies).toEqual(["real news"]);
});

test("T20: the brief names the silence token once when one is set, and not otherwise", async () => {
  const tasks: string[] = [];
  const run = async (o: { task: string }) => { tasks.push(o.task); return okRun(); };
  const base = { chatId: 1, reply: () => {}, run: run as never, check: async () => ({ met: false, detail: "" }) };
  await startScheduledLoop(remLoop(), { ...base, cfg: withLoops("NEO_SILENT") });
  await startScheduledLoop(remLoop(), { ...base, cfg: withLoops("") });
  expect(tasks[0]!.split("NEO_SILENT").length - 1).toBe(1);
  expect(tasks[1]).not.toContain("NEO_SILENT");
});

test("T20: a scheduled observe fire hands the run READONLY_DENY, one iteration, and prefixes its messages", async () => {
  const led = openLedger(":memory:");
  led.setObserve("rem", true);
  const replies: string[] = [];
  const seen: Array<string[] | undefined> = [];
  const out = await startScheduledLoop({ ...remLoop(), bounds: { maxIterations: 4 } }, {
    chatId: 1, reply: (_c, t) => void replies.push(t), store: led, cfg: withLoops(),
    run: async (_o, h, d) => { seen.push((d as RunDeps | undefined)?.disallowedTools); h.onMessage("I would edit a.ts"); return okRun(); },
    check: async () => ({ met: false, detail: "" }),
  });
  expect(out.iterations).toBe(1);
  expect(seen).toHaveLength(1);
  for (const t of READONLY_DENY) expect(seen[0]).toContain(t);
  expect(replies).toEqual(["🔎 observe · I would edit a.ts"]);
});

test("T20: a script-only loop never calls the worker run", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-t20-script-"));
  try {
    let ran = false;
    const replies: string[] = [];
    const loop: LoopDef = { ...remLoop(folder), prompt: "", gate: { kind: "command", command: ["echo", "hello"] } };
    await startScheduledLoop(loop, { chatId: 1, reply: (_c, t) => void replies.push(t), cfg: withLoops(), run: async () => { ran = true; return okRun(); } });
    expect(ran).toBe(false);
    expect(replies).toEqual(["hello"]);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("T20: the built-in error-sweep and incident-actions loops are script-only and off by default", () => {
  for (const [name, gate, cron] of [["error-sweep", "incident-sweep", "30 3 * * *"], ["incident-actions", "incident-actions", "15 4 * * *"]] as const) {
    const l = LOOPS.find((x) => x.name === name)!;
    expect(l.prompt).toBe("");
    expect(l.gate).toEqual({ kind: "builtin", name: gate });
    expect(l.trigger).toEqual({ kind: "cron", expr: cron });
    expect(l.enabledByDefault).toBe(false);
  }
  expect(LOOPS.find((x) => x.name === "secretary")!.gate).toEqual({ kind: "builtin", name: "open-decisions" });
});

test("T20: loopPreambleBrief holds the standing rules once, the loop push rule once, no PUSH_RULE, and ends with the prompt", () => {
  const b = loopPreambleBrief("Do the thing.");
  for (const rule of [FINISH_RULE, QUALITY_RULE, LOOP_PUSH_RULE]) expect(b.split(rule).length - 1).toBe(1);
  expect(b).not.toContain(PUSH_RULE);
  expect(b.endsWith("Do the thing.")).toBe(true);
});

test("T20: /loop <name> live and observe set the override with an in-memory ledger; without one they say so", async () => {
  const led = openLedger(":memory:");
  const replies: string[] = [];
  const deps = { reply: (_c: number, t: string) => void replies.push(t), store: led as never };
  expect(handleLoop("/loop green observe", 1, deps)).toBe(true);
  expect(led.getObserve("green")).toBe(true);
  expect(handleLoop("/loop green live", 1, deps)).toBe(true);
  expect(led.getObserve("green")).toBe(false);
  expect(replies.length).toBe(2);
  const bare: string[] = [];
  handleLoop("/loop green live", 1, { reply: (_c, t) => void bare.push(t) });
  expect(bare).toEqual(["Observe control is unavailable right now."]);
});

test("T20: daemon.ts no longer imports secretaryGateOutcome and passes opensFolder", () => {
  const src = readFileSync(join(import.meta.dir, "../src/daemon.ts"), "utf-8");
  expect(src).not.toContain("secretaryGateOutcome");
  expect(src).toContain("opensFolder");
  expect(src).toContain("configureLoopBuiltins");
});

test("review 1: an observed report-goal loop still delivers the worker's report and prefixes the goal output", async () => {
  const led = openLedger(":memory:");
  led.setObserve("rem", true);
  const replies: string[] = [];
  let n = 0;
  await startScheduledLoop({ ...remLoop(), report: "goal", bounds: { maxIterations: 2 } }, {
    chatId: 1, reply: (_c, t) => void replies.push(t), store: led, cfg: withLoops(),
    run: async (_o, h) => { h.onMessage("I would edit a.ts"); return okRun(); },
    check: async () => (++n === 1 ? { met: false, detail: "" } : { met: true, detail: "exit 0", output: "goal says hi" }),
  });
  expect(replies).toContain("🔎 observe · I would edit a.ts");
  expect(replies).toContain("🔎 observe · goal says hi");
});

test("review 1: a manual observe fire does not cut the worker's report at 220 characters", async () => {
  const led = openLedger(":memory:");
  led.setObserve("rem", true);
  const replies: string[] = [];
  const long = `I would change ${"x".repeat(400)}`;
  await startLoop(remLoop(), 1, {
    reply: (_c, t) => void replies.push(t), store: led as never, cfg: withLoops(),
    run: async (_o, h) => { h.onMessage(long); return okRun(); },
    check: async () => ({ met: false, detail: "" }),
  });
  expect(replies.some((r) => r.includes(long))).toBe(true);
});

// ---- T30 (W2, decision 4): ask_operator for loop workers ----

{
  const askLoop = (over: Partial<LoopDef> = {}): LoopDef => ({ ...remLoop("/home/acme"), askOperator: true, ...over });
  const cfgWith = (askOperator: boolean): NeoConfig => loopCfg({ loops: { ...DEFAULT_LOOPS_CFG, askOperator } });
  const posted: Array<{ id: string; folder?: string; project?: string }> = [];
  const post = async (d: { id: string; folder?: string; project?: string }) => { posted.push(d); return { chatId: 9, messageId: 1 }; };
  const card = {
    title: "Ship it?", context: "The nightly check found a drift and a choice is needed.",
    options: [{ label: "Yes", explanation: "It ships tonight." }, { label: "No", explanation: "It waits." }],
    recommended: { option: "Yes", reason: "safe" },
  };
  async function fireWith(loop: LoopDef, cfg: NeoConfig, led = openLedger(":memory:"), tasks: string[] = []) {
    const seen: RunDeps[] = [];
    await startScheduledLoop(loop, {
      chatId: 1, reply: () => {}, store: led, cfg, postDecision: post as never,
      run: async (o, _h, d) => { tasks.push(o.task); seen.push(d as RunDeps); return okRun(); },
      check: async () => ({ met: false, detail: "" }),
    });
    return { seen, led };
  }

  test("T30: both switches on -> the loop worker has a neo server with ONLY ask_operator", async () => {
    const { seen } = await fireWith(askLoop(), cfgWith(true));
    const server = seen[0]!.mcpServers?.neo as { instance?: { _registeredTools?: Record<string, unknown> } } | undefined;
    expect(Object.keys(server?.instance?._registeredTools ?? {})).toEqual(["ask_operator"]);
  });

  test("T30: either switch off -> no neo server", async () => {
    expect((await fireWith(askLoop(), cfgWith(false))).seen[0]!.mcpServers?.neo).toBeUndefined();
    expect((await fireWith(askLoop({ askOperator: false }), cfgWith(true))).seen[0]!.mcpServers?.neo).toBeUndefined();
    expect((await fireWith({ ...remLoop("/home/acme") }, cfgWith(true))).seen[0]!.mcpServers?.neo).toBeUndefined();
  });

  test("T30: the raised decision carries the loop's project, folder and marker", async () => {
    const { seen, led } = await fireWith(askLoop(), cfgWith(true));
    const h = toolHandler(seen[0]!.mcpServers, "neo", "ask_operator")!;
    const res = await h(card as never, {});
    expect(res.content[0]?.text).toContain("next fire");
    const [d] = led.listOpenDecisions();
    expect(d).toMatchObject({ project: "acme", folder: "/home/acme", orderId: "loop:rem" });
    expect(posted.at(-1)?.folder).toBe("/home/acme");
  });

  test("T30: the next fire's brief has only this loop's answered decisions since the mark, and the mark advances", async () => {
    const led = openLedger(":memory:");
    const mk = (marker: string, q: string, a?: string, at = 1000) => {
      const id = led.openDecision({ kind: "decision", project: "acme", folder: "/home/acme", orderId: marker, question: q });
      if (a) led.resolveDecision(id, a, at);
      return id;
    };
    mk("loop:rem", "Old one?", "old", 500);
    led.setMeta("loop:rem:answersThrough", 600, 0);
    mk("loop:rem", "Ship it?", "Yes", 1000);
    mk("loop:rem", "Still open?");
    mk("loop:other", "Other loop?", "nope", 1000);
    mk("order-1", "Not a loop?", "nope", 1000);
    const tasks: string[] = [];
    await fireWith(askLoop(), cfgWith(true), led, tasks);
    expect(tasks[0]).toContain("## Operator answers since the last fire");
    expect(tasks[0]).toContain("Ship it?");
    expect(tasks[0]).toContain("Yes");
    for (const x of ["Old one?", "Still open?", "Other loop?", "Not a loop?"]) expect(tasks[0]).not.toContain(x);
    expect(led.getMeta("loop:rem:answersThrough")?.value).toBe(1000);
    const again: string[] = [];
    await fireWith(askLoop(), cfgWith(true), led, again);
    expect(again[0]).not.toContain("Operator answers");
  });

  test("T30: with a switch off the brief has no answers block and the mark stays", async () => {
    const led = openLedger(":memory:");
    const id = led.openDecision({ kind: "decision", orderId: "loop:rem", question: "Q?" });
    led.resolveDecision(id, "A", 1000);
    const tasks: string[] = [];
    await fireWith(askLoop(), cfgWith(false), led, tasks);
    expect(tasks[0]).not.toContain("Operator answers");
    expect(led.getMeta("loop:rem:answersThrough")).toBeUndefined();
  });
}

// ADR-0094 (IF.14): a loop run's deps carry the deny guard, an observe fire's too.
test("IF.14 a loop run and an observe fire both carry the instruction-file deny guard", async () => {
  const seen: Array<string | null | undefined> = [];
  const run = async (_o: unknown, _h: unknown, d?: RunDeps) => {
    seen.push(d?.instructionFiles === null ? null : d?.instructionFiles?.mode);
    return okRun();
  };
  await startScheduledLoop(remLoop("/home/neo-if14"), { chatId: 1, reply: () => {}, cfg: loopCfg(), run, check: async () => ({ met: false, detail: "" }) });
  const led = openLedger(":memory:");
  led.setObserve("rem", true);
  await startScheduledLoop({ ...remLoop("/home/neo-if14"), bounds: { maxIterations: 1 } }, { chatId: 1, reply: () => {}, store: led, cfg: withLoops(), run, check: async () => ({ met: false, detail: "" }) });
  expect(seen).toEqual(["deny", "deny"]);
});

test("IF.19 a loop iteration records the instruction check's event in the ledger", async () => {
  const led = openLedger(":memory:");
  await startScheduledLoop({ ...remLoop("/home/neo-if19"), bounds: { maxIterations: 1 } }, {
    chatId: 1, reply: () => {}, store: led, cfg: withLoops(),
    run: async (_o, h) => { h.onEvent?.("instruction_files_changed", { project: "neo-if19", folder: "/home/neo-if19", launch: "loop", paths: ["/home/neo-if19/CLAUDE.md"], count: 1, truncated: false }); return okRun(); },
    check: async () => ({ met: false, detail: "" }),
  });
  const ev = led.listEvents({ kind: "instruction_files_changed" });
  expect(ev).toHaveLength(1);
  expect(ev[0]!.data).toMatchObject({ count: 1 });
});

test("a loop keeps every SDK window event and writes only changed model readings", async () => {
  const ledger = openLedger(":memory:");
  let changes = 0;
  const put = ledger.setMeta;
  ledger.setMeta = (key, value, at) => {
    if (key === "sdk-context-window:worker") changes++;
    return put(key, value, at);
  };
  await startScheduledLoop({ ...remLoop(mkdtempSync(join(tmpdir(), "neo-loop-windows-"))), bounds: { maxIterations: 1 } }, {
    chatId: 1, reply: () => {}, store: ledger, cfg: withLoops(),
    run: async (_order, h) => {
      h.onEvent?.("worker_context_launch", { sdkSessionId: "worker", model: "main" });
      for (let i = 0; i < 2; i++) h.withWindowBatch!(() => {
        h.onEvent?.("worker_context_window", { sdkSessionId: "worker", model: "main", tokens: 200000 });
        h.onEvent?.("worker_context_window", { sdkSessionId: "worker", model: "alias", tokens: 200000 });
      });
      return okRun();
    },
    check: async () => ({ met: false, detail: "" }),
  });
  expect(ledger.listEvents({ kind: "worker_context_window" })).toHaveLength(4);
  expect(ledger.getMeta("worker-context-launch:worker")?.value).toMatchObject({ model: "main" });
  expect(ledger.getMeta("sdk-context-window:worker")?.value).toEqual({ main: 200000, alias: 200000 });
  expect(changes).toBe(2);
});

test("IF.19 a loop records only instruction_files_changed from its run events", async () => {
  const led = openLedger(":memory:");
  await startScheduledLoop({ ...remLoop("/home/neo-if19b"), bounds: { maxIterations: 1 } }, {
    chatId: 1, reply: () => {}, store: led, cfg: withLoops(),
    run: async (_o, h) => { h.onEvent?.("session_start", { folder: "/x" }); h.onEvent?.("instruction_files_changed", { paths: ["/x/CLAUDE.md"], count: 1 }); return okRun(); },
    check: async () => ({ met: false, detail: "" }),
  });
  expect(led.listEvents({ kind: "instruction_files_changed" })).toHaveLength(1);
  expect(led.listEvents({ kind: "session_start" })).toHaveLength(0);
});

for (const dirty of [false, true]) test(`oversized loop iteration ${dirty ? "holds owned dirty work" : "starts a clean standing-brief iteration"}`, async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-loop-transition-"));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  git("init", "-q");
  writeFileSync(join(folder, "owned.txt"), "initial");
  git("add", "."); git("commit", "-qm", "fixture");
  if (dirty) writeFileSync(join(folder, "owned.txt"), "unfinished edits");
  const store = openLedger(":memory:");
  const seen: Array<string | undefined> = [];
  let checks = 0;
  const out = await startScheduledLoop({ ...remLoop(folder), bounds: { maxIterations: 3 } }, {
    chatId: 1, reply: () => {}, store, cfg: loopCfg(),
    spendBook: { sessionFacts: () => ({ contextTokens: 250000, responses: 5, firstAt: Date.now(), lastAt: Date.now(), model: "claude-opus-5-5" }) },
    check: async () => ({ met: ++checks >= 3, detail: "unfinished" }),
    run: async (_o, h, d) => {
      seen.push(d?.resume);
      h.onEvent?.("worker_context_launch", { sdkSessionId: "old-big-loop", provider: "subscription", orderSize: "big", contextTokens: 1000000, model: d?.model, effort: d?.effort });
      return okRun("old-big-loop");
    },
  });
  expect(seen).toEqual(dirty ? [undefined] : [undefined, undefined]);
  expect(out.reason).toBe(dirty ? "stopped" : "goal-met");
});

for (const state of ["clean", "dirty", "unknown-git", "ignored"] as const) test(`absolute loop checkpoint ${state === "clean" || state === "ignored" ? "rereads its standing brief" : "holds unfinished context"} (${state})`, async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-loop-absolute-"));
  let loopFolder = folder;
  if (state !== "unknown-git") {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
    git("init", "-q"); writeFileSync(join(folder, "base.txt"), "clean"); git("add", "."); git("commit", "-qm", "fixture");
    if (state === "dirty") writeFileSync(join(folder, "owned.txt"), "unfinished owned edits");
    if (state === "ignored") { writeFileSync(join(folder, ".gitignore"), "desk/\n"); mkdirSync(join(folder, "desk")); loopFolder = join(folder, "desk"); }
  }
  const store = openLedger(":memory:"); const resumed: Array<string | undefined> = []; let checks = 0;
  const cfg = loopCfg(); cfg.contextPolicy.checkpointTokens = 100000;
  const out = await startScheduledLoop({ ...remLoop(loopFolder), bounds: { maxIterations: 3 } }, {
    chatId: 1, reply: () => {}, store, cfg,
    spendBook: { sessionFacts: () => ({ contextTokens: 150000, responses: 1, firstAt: Date.now(), lastAt: Date.now(), model: "unknown-capacity" }) },
    check: async () => ({ met: ++checks >= 3, detail: "unfinished" }),
    run: async (_order, handlers, selected) => { resumed.push(selected?.resume); handlers.onEvent?.("worker_context_launch", { sdkSessionId: "absolute-loop", provider: selected?.provider, model: selected?.model, effort: selected?.effort, orderSize: selected?.orderSize, contextTokens: selected?.contextTokens }); return okRun("absolute-loop"); },
  });
  const rereads = state === "clean" || state === "ignored";
  expect(resumed).toEqual(rereads ? [undefined, undefined] : [undefined]);
  expect(out.reason).toBe(rereads ? "goal-met" : "stopped");
  if (rereads) expect(store.listContextEvents({ folder: loopFolder })[0]?.reason).toBe("absolute-checkpoint");
});
