// ADR-0130. An operator can confirm account-level spending settings, a login cannot.
// No secrets or inferred credit balances. Evidence is provider-specific and expires.
import type { Provider } from "../types";
import type { ClaudeBillingMode } from "./claude-auth";

export interface SoloConfig {
  enabled: boolean;
  overageDisabledUntil?: Partial<Record<"subscription" | "codex", string>>;
  /** Runtime only. A rejected restore must never silently launch the configured default. */
  selectionRequired?: boolean;
}

export function readSoloConfig(raw: unknown): SoloConfig {
  if (raw === undefined) return { enabled: false };
  const s = raw as Partial<SoloConfig>;
  if (!s || typeof s.enabled !== "boolean") throw new Error("config.solo.enabled must be true or false");
  if (!s.enabled) return { enabled: false };
  const until = s.overageDisabledUntil;
  return { enabled: true, overageDisabledUntil: { subscription: until?.subscription, codex: until?.codex } };
}

// Date.parse alone normalizes some invalid dates into a later month.
export function currentUtcExpiry(value: unknown, now: number): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return false;
  const at = Date.parse(value);
  return at > now && new Date(at).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function soloRefusal(solo: SoloConfig | undefined, provider: Provider, billing: ClaudeBillingMode | undefined,
  now = Date.now(), selecting = false): string | undefined {
  if (!solo?.enabled) return;
  if (!selecting && solo.selectionRequired) return "Solo mode blocked a saved SDK choice. Select a verified subscription with /sdk.";
  if (provider !== "subscription" && provider !== "codex") return "Solo mode requires a subscription SDK.";
  if (provider === "subscription" && billing !== "subscription") return "Solo mode blocks API credits. Select /sdk claude for subscription use.";
  const until = solo.overageDisabledUntil?.[provider];
  if (!currentUtcExpiry(until, now)) {
    return `Solo mode requires current confirmation that paid overage is disabled for ${provider}.`;
  }
}
