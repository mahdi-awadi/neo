// Explicit Claude billing authentication. No balance guesses, credential logging or automatic fallback.
export type ClaudeBillingMode = "subscription" | "api";
export interface ClaudeAuthCfg { mode: ClaudeBillingMode; apiKeyEnv: string }
export const DEFAULT_CLAUDE_AUTH: Readonly<ClaudeAuthCfg> = { mode: "subscription", apiKeyEnv: "NEO_CLAUDE_API_KEY" };
export class ClaudeAuthMismatch extends Error {}

export function readClaudeAuthCfg(raw: unknown): ClaudeAuthCfg {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  return {
    mode: r.mode === "api" ? "api" : "subscription",
    apiKeyEnv: typeof r.apiKeyEnv === "string" && /^[A-Z_][A-Z0-9_]*$/.test(r.apiKeyEnv) && !["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN"].includes(r.apiKeyEnv)
      ? r.apiKeyEnv : DEFAULT_CLAUDE_AUTH.apiKeyEnv,
  };
}

// The daemon keeps the live config object: SDK selection mutates its mode. Each new run takes a copy.
let configured: ClaudeAuthCfg | undefined;
export function configureClaudeAuth(cfg: ClaudeAuthCfg | undefined): void { configured = cfg; }
export function currentClaudeAuth(): ClaudeAuthCfg { return readClaudeAuthCfg(configured); }

export function requireClaudeApiKey(cfg: ClaudeAuthCfg, env: Record<string, string | undefined>): string {
  const key = env[cfg.apiKeyEnv]?.trim();
  if (!key) throw new Error(`Claude API credits require ${cfg.apiKeyEnv} in the engine environment; subscription fallback is disabled.`);
  return key;
}

/** Check the pinned SDK's startup metadata as well as its launch environment. */
export function assertClaudeAuthSource(mode: ClaudeBillingMode, source: string): void {
  const allowed = mode === "api" ? source === "ANTHROPIC_API_KEY" : source === "none" || source === "oauth";
  if (!allowed) throw new ClaudeAuthMismatch(`Claude authentication does not match selected ${mode} mode (SDK source: ${source}); automatic billing fallback is disabled.`);
}

/** Applied AFTER the normal worker env scrub. Empty overrides also neutralize auth values from settings files.
 *  Secrets go only in the subprocess environment, never --settings (visible in process arguments).
 *  forceLoginMethod prevents a saved Console login being used for subscription work and vice versa. */
export function prepareClaudeAuth(env: Record<string, string>, cfg: ClaudeAuthCfg): { env: Record<string, string>; settings: { apiKeyHelper: string; forceLoginMethod: string; env: Record<string, string> } } {
  const key = cfg.mode === "api" ? requireClaudeApiKey(cfg, env) : undefined;
  const overrides: Record<string, string> = {
    ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", ANTHROPIC_CUSTOM_HEADERS: "",
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    ANTHROPIC_PROFILE: "", ANTHROPIC_FEDERATION_RULE_ID: "", ANTHROPIC_ORGANIZATION_ID: "",
    CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "0", CLAUDE_CODE_USE_MANTLE: "0",
    NEO_CLAUDE_API_KEY: "",
    [cfg.apiKeyEnv]: "",
  };
  if (cfg.mode === "api") {
    overrides.CLAUDE_CODE_OAUTH_TOKEN = "";
    overrides.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = "";
    overrides.CLAUDE_CODE_OAUTH_SCOPES = "";
    // Keep the real API key out of the settings JSON; it is injected in env below.
    delete overrides.ANTHROPIC_API_KEY;
  }
  return {
    env: { ...env, ...overrides, ...(key ? { ANTHROPIC_API_KEY: key } : {}) },
    settings: { apiKeyHelper: "", forceLoginMethod: cfg.mode === "api" ? "console" : "claudeai", env: overrides },
  };
}
