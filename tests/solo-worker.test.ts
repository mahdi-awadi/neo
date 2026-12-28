import { afterEach, expect, test } from "bun:test";
import { runOrder, startOrder, type RunDeps } from "../src/engine/session-runner";
import { configureSoloWorkers, subscriptionLogin, type SoloRuntime } from "../src/engine/solo-worker";
import { readClaudeAuthCfg } from "../src/engine/claude-auth";
import { CUSTOMER_CHAT } from "../src/engine/chats";

const now = Date.now();
const until = new Date(now + 60_000).toISOString();
const order = { id: "solo", source: "neo" as const, task: "test", folder: "/tmp", chatId: 1, createdAt: 1 };
const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };
const labels = { source: "project", workClass: "interactive" } as const;
const readings = ["five_hour", "seven_day"].map(rateLimitType => ({
  rateLimitType, sampledAt: now, utilization: .22, resetsAt: now / 1000 + 900,
}));
function enable(provider: "subscription" | "codex" = "subscription", overrides?: Partial<SoloRuntime>) {
  const runtime: SoloRuntime = {
    cfg: { providers: { ownWork: provider, customerWork: "gemini" }, claudeAuth: readClaudeAuthCfg(undefined),
      solo: { enabled: true, overageDisabledUntil: { subscription: until, codex: until } },
      subscriptionInteractiveReservePct: .2 },
    now: () => now, login: async () => true, limits: () => readings, ...overrides,
  };
  configureSoloWorkers(runtime);
  return runtime;
}
afterEach(() => configureSoloWorkers(undefined));

function spies() {
  const calls: string[] = [];
  const options: Record<string, any>[] = [];
  const deps: RunDeps = {
    env: { ANTHROPIC_API_KEY: "fake-charge", CODEX_API_KEY: "fake-charge", OPENAI_API_KEY: "fake-charge",
      OPENAI_BASE_URL: "https://invalid.local", STITCH_API_KEY: "fake-charge", NEO_CLAUDE_API_KEY: "fake-charge" },
    spend: { labels },
    query(args) {
      calls.push("subscription");
      options.push(args.options);
      return (async function* () {
        yield { type: "system", subtype: "init", apiKeySource: "oauth" };
        yield { type: "result", subtype: "success", result: "test", session_id: "ok", total_cost_usd: 0 };
      })();
    },
    codexWorkspaceFactory: async () => ({ config: {}, env: {} }),
    codexFactory(opts) {
      calls.push("codex");
      options.push(opts);
      const thread = { id: "test", async runStreamed() { return { events: (async function* () {
        yield { type: "turn.completed" as const, usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0 } };
      })() }; } };
      return { startThread: () => thread, resumeThread: () => thread };
    },
  };
  return { calls, options, deps };
}

test("login status admits only first-party Claude subscriptions or ChatGPT, never an API key or unverified login", () => {
  const status = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" };
  expect(subscriptionLogin("subscription", JSON.stringify(status))).toBe(true);
  for (const bad of [{ loggedIn: false }, { apiProvider: "bedrock" }, { authMethod: "api_key" }, { subscriptionType: null }]) {
    expect(subscriptionLogin("subscription", JSON.stringify({ ...status, ...bad }))).toBe(false);
  }
  expect(subscriptionLogin("codex", "Logged in using ChatGPT\n")).toBe(true);
  for (const s of ["Logged in using an API key", "Not logged in using ChatGPT", "", "bad output"]) {
    expect(subscriptionLogin("codex", s)).toBe(false);
    expect(subscriptionLogin("subscription", s)).toBe(false);
  }
});

test("both worker entry points refuse unsafe orders without constructing a client", async () => {
  const { deps, calls } = spies();
  const cases: Array<[Partial<typeof order> | {source: "customer"}, Partial<RunDeps>]> = [
    [{ source: "customer" }, {}], [{ chatId: CUSTOMER_CHAT }, {}], [{}, { restrictedWorkerNetwork: true }],
    [{}, { workerPath: "ingress" }], [{}, { provider: "gemini" }], [{}, { provider: "codex" }],
    [{}, { requestedProvider: "codex", provider: "subscription", codexSandboxMode: "read-only" }],
    [{}, { claudeAuth: readClaudeAuthCfg({ mode: "api" }) }],
  ];
  enable();
  for (const [o, d] of cases) {
    await expect(runOrder({ ...order, ...o }, handlers, { ...deps, ...d })).rejects.toThrow(/solo/i);
    const session = startOrder({ ...order, ...o }, handlers, { ...deps, ...d });
    expect(session.closed?.()).toBe(true);
    expect(await session.done).toMatchObject({ ok: false, costUsd: 0, summary: expect.stringMatching(/solo/i) });
  }
  expect(calls).toEqual([]);
});

test("verified interactive sessions run once with scrubbed env and forced billing method", async () => {
  for (const provider of ["subscription", "codex"] as const) {
    const { deps, calls, options } = spies();
    const probes: string[] = [];
    enable(provider, { limits: () => [], login: async (p, env) => {
      probes.push(p);
      return !Object.values(env).includes("fake-charge");
    } });
    expect((await runOrder(order, handlers, { ...deps, provider })).ok).toBe(true);
    expect(calls).toEqual([provider]);
    expect(probes).toEqual([provider]);
    expect(options[0]!.env.CODEX_API_KEY).toBeUndefined();
    expect(options[0]!.env.OPENAI_BASE_URL).toBeUndefined();
    expect(Object.values(options[0]!.env)).not.toContain("fake-charge");
    if (provider === "subscription") {
      expect(options[0]!.settings.forceLoginMethod).toBe("claudeai");
      expect(options[0]!.strictMcpConfig).toBe(true);
      expect(options[0]!.settingSources).toEqual([]);
    } else expect(options[0]!.config).toMatchObject({
      default_permissions: ":danger-full-access", features: { network_proxy: false },
      forced_login_method: "chatgpt", model_provider: "openai", "features.multi_agent": false,
      "features.plugins": false, "features.hooks": false,
    });
  }
});

test("missing login, errors, exhaustion, changed confirmation and fallback after a missing resume never issue a request", async () => {
  const { deps, calls } = spies();
  for (const login of [async () => false, async () => { throw Error("discard this sensitive error"); }]) {
    enable("subscription", { login });
    await expect(runOrder(order, handlers, deps)).rejects.toThrow(/solo/i);
    expect(await startOrder(order, handlers, deps).done).toMatchObject({ ok: false, costUsd: 0, summary: expect.stringMatching(/solo/i) });
  }
  enable("subscription", { limits: () => [{ ...readings[0], status: "rejected" }] });
  await expect(runOrder(order, handlers, deps)).rejects.toThrow(/solo/i);
  let clock = now;
  enable("subscription", { now: () => clock, login: async () => { clock += 61_000; return true; } });
  await expect(runOrder(order, handlers, deps)).rejects.toThrow(/solo/i);
  expect(calls).toHaveLength(0);
  let probes = 0;
  enable("subscription", { login: async () => ++probes === 1 });
  await expect(runOrder(order, handlers, { ...deps, resume: "dead", query: () => {
    calls.push("first");
    return (async function* () { throw Error("No conversation found with session ID: dead"); })();
  } })).rejects.toThrow(/solo/i);
  expect(probes).toBe(2);
  expect(calls).toEqual(["first"]);
});

test("loops, helpers and unclassified work require fresh reserve data", async () => {
  const { calls, deps } = spies();
  for (const source of ["loop", "consult", "summary", "unlabelled"] as const) {
    const d = { ...deps, spend: source === "unlabelled" ? undefined : { labels: { source, workClass: "background" as const } } };
    for (const limits of [[], readings.map(l => ({ ...l, sampledAt: 1 })), readings.map(l => ({ ...l, utilization: .81 }))]) {
      enable("subscription", { limits: () => limits });
      await expect(runOrder(order, handlers, d)).rejects.toThrow(/solo/i);
    }
  }
  expect(calls).toEqual([]);
  enable();
  expect((await runOrder(order, handlers, { ...deps, spend: { labels: { source: "consult", workClass: "background" } } })).ok).toBe(true);
  expect(calls).toEqual(["subscription"]);
});

test("a Codex turn must not create a client after an inconclusive login, switch or stale approval", async () => {
  const { deps, calls } = spies();
  const codex = { ...deps, provider: "codex" as const };
  enable("codex", { login: async () => false });
  await expect(runOrder(order, handlers, codex)).rejects.toThrow(/solo/i);
  expect(await startOrder(order, handlers, codex).done).toMatchObject({ ok: false, summary: expect.stringMatching(/solo/i) });
  const runtime = enable("codex", { login: async () => { runtime.cfg.providers.ownWork = "subscription"; return true; } });
  await expect(runOrder(order, handlers, codex)).rejects.toThrow(/provider change/i);
  expect(calls).toEqual([]);
});

test("verified launch drops ambient MCP, unmanaged delegation and paid-provider overrides", async () => {
  const { deps, options } = spies();
  enable();
  const r = await startOrder(order, handlers, {
    ...deps,
    mcpServers: { external: { type: "http", url: "https://invalid.local" } },
    advisorModel: "unmetered",
    env: { ...deps.env, CLAUDE_CODE_USE_BEDROCK: "1" },
  }).done;
  expect(r.ok).toBe(true);
  expect(options).toHaveLength(1);
  expect(options[0]!.mcpServers).toEqual({});
  expect(options[0]!.disallowedTools).toContain("Agent");
  expect(options[0]!.settings.advisorModel).toBeUndefined();
  expect(options[0]!.env.CLAUDE_CODE_USE_BEDROCK).toBe("0");
});

test("strict admission checks a resumed Claude session before accepting a follow-up", async () => {
  let clock = now;
  enable("subscription", { now: () => clock });
  const { deps, calls } = spies();
  const session = startOrder(order, handlers, { ...deps, resume: "safe" });
  await session.done;
  clock += 65_000;
  expect(() => session.followUp("more", "steer")).toThrow(/solo/i);
  expect(calls).toHaveLength(1);
});

test("an interrupt while login is being checked prevents any new worker from starting", async () => {
  for (const provider of ["subscription", "codex"] as const) {
    const { deps, calls } = spies();
    const pending = Promise.withResolvers<boolean>();
    const checking = Promise.withResolvers<void>();
    enable(provider, { login: () => { checking.resolve(); return pending.promise; } });
    const run = startOrder(order, handlers, { ...deps, provider });
    await checking.promise;
    await run.interrupt();
    pending.resolve(true);
    expect(await run.done).toMatchObject({ ok: false, costUsd: 0 });
    expect(calls).toEqual([]);
  }
});
