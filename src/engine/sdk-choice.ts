import type { Provider } from "../types";
import { soloRefusal, type SoloConfig } from "./solo";
import type { Registry } from "./registry";
import { readClaudeAuthCfg, requireClaudeApiKey, type ClaudeAuthCfg, type ClaudeBillingMode } from "./claude-auth";

export type WorkerSdkProvider = Extract<Provider, "subscription" | "codex">;
export type WorkerSdkChoice = WorkerSdkProvider | "claude-api";

export interface WorkerSdkState {
  provider: Provider;
  label: string;
  choice: WorkerSdkChoice;
  claudeBilling: ClaudeBillingMode;
  switching?: Array<{ name: string; provider: WorkerSdkProvider | "unknown"; blocked: boolean }>;
  choices: Array<{ provider: WorkerSdkChoice; label: string; active: boolean }>;
}

export interface WorkerSdkConfig {
  providers: { ownWork: Provider };
  solo?: SoloConfig;
  claudeAuth?: ClaudeAuthCfg;
  workerEnv?: Record<string, string>;
}

const SDK_LABELS: Record<WorkerSdkChoice, string> = {
  subscription: "Claude Agent SDK",
  "claude-api": "Claude Agent SDK · API credits",
  codex: "OpenAI Codex SDK",
};

const SDK_ALIASES: Record<string, WorkerSdkProvider> = {
  anthropic: "subscription",
  claude: "subscription",
  "claude-agent-sdk": "subscription",
  "claude_sdk": "subscription",
  subscription: "subscription",
  codex: "codex",
  "codex-sdk": "codex",
  "codex_sdk": "codex",
  openai: "codex",
};

export function normalizeWorkerSdk(input: string): WorkerSdkProvider | undefined {
  if (["claude-api", "claude-credits", "credits"].includes(input.trim().toLowerCase())) return "subscription";
  return SDK_ALIASES[input.trim().toLowerCase()];
}

function sdkChoice(raw: string): WorkerSdkChoice | undefined {
  return ["claude-api", "claude-credits", "credits"].includes(raw.trim().toLowerCase()) ? "claude-api" : normalizeWorkerSdk(raw);
}
const configState = (cfg: WorkerSdkConfig) => workerSdkState(cfg.providers.ownWork, readClaudeAuthCfg(cfg.claudeAuth).mode, cfg.solo?.enabled);

/**
 * May `worker` resume a session id minted by `mintedBy`?
 *
 * A session id is private to the SDK that issued it: a Codex thread id handed to the Claude SDK
 * dies instantly with "No conversation found with session ID: …" (and vice versa), which before
 * this check read as an API failure and left the project unreachable — every message resumed the
 * same dead id, and the run never survived long enough to mint a live one.
 *
 * A KNOWN mismatch is refused here, so the doomed attempt never happens. An id with no recorded
 * owner (written before ids carried their SDK) is still tried on Claude, whose runner recovers
 * from a missing conversation. Codex has no equivalent missing-thread recovery, so an unowned id
 * starts fresh there instead of potentially leaving the project unreachable.
 */
export function canResumeWith(mintedBy: Provider | undefined, worker: Provider | undefined): boolean {
  return mintedBy === worker || (mintedBy === undefined && worker !== "codex");
}

export function workerSdkLabel(provider: Provider, billing: ClaudeBillingMode = "subscription"): string {
  if (provider === "subscription" && billing === "api") return SDK_LABELS["claude-api"];
  if (provider === "subscription" || provider === "codex") return SDK_LABELS[provider];
  return `${provider} (not an operator SDK)`;
}

export function workerSdkState(provider: Provider, claudeBilling: ClaudeBillingMode = "subscription", solo = false): WorkerSdkState {
  const choice: WorkerSdkChoice = provider === "codex" ? "codex" : claudeBilling === "api" ? "claude-api" : "subscription";
  return {
    provider,
    choice, claudeBilling,
    label: workerSdkLabel(provider, claudeBilling),
    choices: (Object.keys(SDK_LABELS) as WorkerSdkChoice[]).filter(item => !solo || item !== "claude-api").map((item) => ({
      provider: item,
      label: SDK_LABELS[item],
      active: item === choice,
    })),
  };
}

export function setWorkerSdk(cfg: WorkerSdkConfig, raw: string): { ok: boolean; error?: string; sdk: WorkerSdkState; changed: boolean } {
  const provider = normalizeWorkerSdk(raw);
  const choice = sdkChoice(raw);
  const previous = configState(cfg).choice;
  if (!provider) {
    return {
      ok: false,
      error: "Use claude or codex.",
      sdk: configState(cfg),
      changed: false,
    };
  }
  const error = soloRefusal(cfg.solo, provider, choice === "claude-api" ? "api" : "subscription", Date.now(), true);
  if (error) return { ok: false, error, sdk: configState(cfg), changed: false };
  if (cfg.solo?.enabled) delete cfg.solo.selectionRequired;
  cfg.providers.ownWork = provider;
  if (provider === "subscription") {
    cfg.claudeAuth ??= readClaudeAuthCfg(undefined);
    cfg.claudeAuth.mode = choice === "claude-api" ? "api" : "subscription";
  }
  return { ok: true, sdk: configState(cfg), changed: previous !== configState(cfg).choice };
}

/** Durable operator SDK selection shared by all entry points. */
export function createWorkerSdkSelection(
  cfg: WorkerSdkConfig,
  store: { getMeta(key: string): { value: unknown } | undefined; setMeta(key: string, value: unknown, at: number): void },
  registry?: Pick<Registry, "list" | "getControl">,
  env: Record<string, string | undefined> = process.env,
): { get(): WorkerSdkProvider; set(raw: string): ReturnType<typeof setWorkerSdk> } {
  const key = "worker_sdk_provider";
  const saved = store.getMeta(key)?.value;
  if (saved !== undefined) {
    const restored = typeof saved === "string" && sdkChoice(saved) && setWorkerSdk(cfg, saved).ok;
    if (!restored && cfg.solo?.enabled) cfg.solo.selectionRequired = true;
  }
  return {
    get() {
      return normalizeWorkerSdk(cfg.providers.ownWork) ?? "subscription";
    },
    set(raw) {
      const provider = normalizeWorkerSdk(raw);
      const choice = sdkChoice(raw);
      if (!provider || !choice) return { ok: false, error: "Use claude or codex. For API credits use claude-api.", sdk: configState(cfg), changed: false };
      const error = soloRefusal(cfg.solo, provider, choice === "claude-api" ? "api" : "subscription", Date.now(), true);
      if (error) return { ok: false, error, sdk: configState(cfg), changed: false };
      if (choice === "claude-api") {
        try { requireClaudeApiKey(readClaudeAuthCfg(cfg.claudeAuth), { ...env, ...(cfg.workerEnv ?? {}) }); }
        catch (e) { return { ok: false, error: (e as Error).message, sdk: configState(cfg), changed: false }; }
      }
      try {
        store.setMeta(key, choice, Date.now());
      } catch {
        return { ok: false, error: "Could not save the worker SDK selection.", sdk: configState(cfg), changed: false };
      }
      const result = setWorkerSdk(cfg, raw);
      if (result.changed && registry) {
        for (const session of registry.list()) {
          if (session.order.source !== "neo" || session.customerDriven) continue;
          const control = registry.getControl(session.id);
          const runningProvider = control?.tools?.provider === "claude" ? "subscription" : control?.tools?.provider ?? session.sdkProvider;
          const billingChanged = provider === "subscription" && (control?.claudeBilling ?? "subscription") !== result.sdk.claudeBilling;
          if (control && (runningProvider !== provider || billingChanged)) {
            try {
              if (!control.closed?.()) {
                if (control.switchProvider) control.switchProvider();
                else control.close?.();
              }
            } catch { /* dashboard shows the blocked session */ }
          }
        }
      }
      return result;
    },
  };
}
