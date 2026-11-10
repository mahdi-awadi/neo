import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { configureClaudeAuth, prepareClaudeAuth, readClaudeAuthCfg } from "../src/engine/claude-auth";
import { mergedSdkEnv, runConfig, runOrder, startOrder } from "../src/engine/session-runner";
import { createWorkerSdkSelection, workerSdkState } from "../src/engine/sdk-choice";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";

afterEach(() => configureClaudeAuth(undefined));
const secret = randomUUID();
const order = { id: "auth-test", source: "neo" as const, folder: "/tmp", task: "test", chatId: 1, createdAt: 1 };
const handlers = { onMessage() {}, onEscalation: async () => "deny" as const };

test("subscription is the fail-closed default, including invalid auth config", () => {
  expect(readClaudeAuthCfg(undefined)).toEqual({ mode: "subscription", apiKeyEnv: "NEO_CLAUDE_API_KEY" });
  expect(readClaudeAuthCfg({ mode: "typo", apiKeyEnv: "bad name" })).toEqual(readClaudeAuthCfg(undefined));
});

test("subscription workers cannot inherit ambient API or cloud credentials", () => {
  const env = { PATH: "/bin", ANTHROPIC_API_KEY: secret, ANTHROPIC_AUTH_TOKEN: secret,
    NEO_CLAUDE_API_KEY: secret, CLAUDE_CODE_OAUTH_TOKEN: "subscription-token", CLAUDE_CODE_USE_BEDROCK: "1" };
  const r = prepareClaudeAuth(env, readClaudeAuthCfg(undefined));
  expect(r.env.ANTHROPIC_API_KEY).toBe("");
  expect(r.env.ANTHROPIC_AUTH_TOKEN).toBe("");
  expect(r.env.NEO_CLAUDE_API_KEY).toBe("");
  expect(r.env.CLAUDE_CODE_USE_BEDROCK).toBe("0");
  expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("subscription-token");
  expect(r.settings.forceLoginMethod).toBe("claudeai");
  expect(r.settings.apiKeyHelper).toBe("");
  expect(env.ANTHROPIC_API_KEY).toBe(secret); // never mutate the daemon's environment
  const custom = prepareClaudeAuth({ NEO_CLAUDE_API_KEY: secret, ALT_CLAUDE_KEY: secret }, readClaudeAuthCfg({ apiKeyEnv: "ALT_CLAUDE_KEY" }));
  expect(custom.env.NEO_CLAUDE_API_KEY).toBe("");
  expect(custom.env.ALT_CLAUDE_KEY).toBe("");
});

test("API credits require the dedicated key and disable OAuth, without secrets in settings", () => {
  const cfg = readClaudeAuthCfg({ mode: "api" });
  expect(() => prepareClaudeAuth({ ANTHROPIC_API_KEY: secret }, cfg)).toThrow("NEO_CLAUDE_API_KEY");
  const r = prepareClaudeAuth({ NEO_CLAUDE_API_KEY: secret, CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_AUTH_TOKEN: "gateway" }, cfg);
  expect(r.env.ANTHROPIC_API_KEY).toBe(secret);
  expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
  expect(r.env.ANTHROPIC_AUTH_TOKEN).toBe("");
  expect(r.settings.forceLoginMethod).toBe("console");
  expect(JSON.stringify(r.settings)).not.toContain(secret);
});

test("API key survives the engine scrub only for its Claude worker; Codex never inherits it", () => {
  const cfg = readClaudeAuthCfg({ mode: "api", apiKeyEnv: "NEO_TEST_CREDITS_KEY" });
  configureClaudeAuth(cfg);
  const c = runConfig({ claudeAuth: cfg, env: { NEO_TEST_CREDITS_KEY: secret }, envScrub: {
    mode: "strip", engineKeys: new Set(["NEO_TEST_CREDITS_KEY"]), inherit: new Set(), relayKeys: new Set(),
  } });
  expect((c.env as Record<string, string>).ANTHROPIC_API_KEY).toBe(secret);
  expect(JSON.stringify(c.settings)).not.toContain(secret);
  const codex = mergedSdkEnv("codex", { NEO_TEST_CREDITS_KEY: secret, NEO_CLAUDE_API_KEY: secret, CODEX_API_KEY: "codex-own-key" });
  expect(codex.NEO_TEST_CREDITS_KEY).toBeUndefined();
  expect(codex.NEO_CLAUDE_API_KEY).toBeUndefined();
  expect(codex.CODEX_API_KEY).toBe("codex-own-key");
});

test("both runner entry points carry the selected auth and pin it for the run", async () => {
  const cfg = readClaudeAuthCfg({ mode: "api" });
  configureClaudeAuth(cfg);
  const calls: Array<Record<string, any>> = [];
  const query = (a: { options: Record<string, any> }) => {
    calls.push(a.options);
    return (async function* () { yield { type: "result", subtype: "success", result: "ok", session_id: "s", total_cost_usd: 0 }; })();
  };
  const deps = { query: query as never, env: { NEO_CLAUDE_API_KEY: secret } };
  expect((await runOrder(order, handlers, deps)).claudeBilling).toBe("api");
  const live = startOrder(order, handlers, deps);
  expect(live.claudeBilling).toBe("api");
  cfg.mode = "subscription";
  await live.done;
  for (const c of calls) {
    expect(c.env.ANTHROPIC_API_KEY).toBe(secret);
    expect(c.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
    expect(c.settings.forceLoginMethod).toBe("console");
  }
});

test("API mode without a key never invokes the SDK or falls back to subscription", async () => {
  configureClaudeAuth(readClaudeAuthCfg({ mode: "api", apiKeyEnv: "NEO_MISSING_TEST_KEY" }));
  let invoked = false;
  const deps = { query: (() => { invoked = true; throw Error("must not run"); }) as never };
  await expect(runOrder(order, handlers, deps)).rejects.toThrow("NEO_MISSING_TEST_KEY");
  expect(() => startOrder(order, handlers, deps)).toThrow("NEO_MISSING_TEST_KEY");
  expect(invoked).toBe(false);
});

test("SDK-reported authentication mismatch stops the run and suppresses subsequent output", async () => {
  for (const [mode, source] of [["subscription", "/login managed key"], ["api", "none"]] as const) {
    let interrupted = 0;
    const text: string[] = [];
    const query = () => Object.assign((async function* () {
      yield { type: "system", subtype: "init", apiKeySource: source };
      yield { type: "assistant", message: { content: [{ type: "text", text: "must not appear" }] } };
    })(), { interrupt: async () => { interrupted++; } });
    const r = await runOrder(order, { ...handlers, onMessage: t => { text.push(t); } }, {
      claudeAuth: readClaudeAuthCfg({ mode }), env: { NEO_CLAUDE_API_KEY: secret }, query: query as never,
    });
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("authentication does not match");
    expect(r.apiError).toBe("authentication_failed");
    expect(interrupted).toBe(1);
    expect(text).toEqual([]);
  }
});

test("billing choice persists atomically and remains the Claude SDK provider", () => {
  const ledger = openLedger(":memory:");
  const cfg = { providers: { ownWork: "subscription" as const }, claudeAuth: readClaudeAuthCfg(undefined) };
  const s = createWorkerSdkSelection(cfg, ledger, undefined, { NEO_CLAUDE_API_KEY: secret });
  const r = s.set("claude-api");
  expect(r.ok).toBe(true);
  expect(r.sdk).toMatchObject({ provider: "subscription", choice: "claude-api", claudeBilling: "api" });
  expect(cfg.claudeAuth.mode).toBe("api");
  expect(ledger.getMeta("worker_sdk_provider")?.value).toBe("claude-api");
  const fresh = { providers: { ownWork: "subscription" as const }, claudeAuth: readClaudeAuthCfg(undefined) };
  createWorkerSdkSelection(fresh, ledger);
  expect(fresh.claudeAuth.mode).toBe("api");
  expect(s.set("claude").sdk.choice).toBe("subscription");
  expect(cfg.claudeAuth.mode).toBe("subscription");
  expect(workerSdkState("subscription", "api").choices.filter(c => c.active).map(c => c.provider)).toEqual(["claude-api"]);
});

test("missing API key or failed persistence changes neither the provider nor billing", () => {
  const cfg = { providers: { ownWork: "subscription" as const }, claudeAuth: readClaudeAuthCfg(undefined) };
  const ledger = openLedger(":memory:");
  expect(createWorkerSdkSelection(cfg, ledger, undefined, {}).set("claude-api").ok).toBe(false);
  expect(cfg.claudeAuth.mode).toBe("subscription");
  expect(ledger.getMeta("worker_sdk_provider")).toBeUndefined();
  const store = { getMeta: () => undefined, setMeta: () => { throw Error("disk full"); } };
  expect(createWorkerSdkSelection(cfg, store, undefined, { NEO_CLAUDE_API_KEY: secret }).set("claude-api").ok).toBe(false);
  expect(cfg.claudeAuth.mode).toBe("subscription");
});

test("switching billing drains Claude work without interrupting accepted work", () => {
  const registry = createRegistry();
  const session = registry.add(order);
  let drained = 0;
  registry.attachControl(session.id, { claudeBilling: "subscription", followUp() {}, interrupt: async () => { throw Error("must drain"); }, switchProvider: () => { drained++; } });
  const cfg = { providers: { ownWork: "subscription" as const }, claudeAuth: readClaudeAuthCfg(undefined) };
  const selection = createWorkerSdkSelection(cfg, openLedger(":memory:"), registry, { NEO_CLAUDE_API_KEY: secret });
  expect(selection.set("claude-api").changed).toBe(true);
  expect(drained).toBe(1);
});
