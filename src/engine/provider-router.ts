// THE COMPLIANCE FIREWALL. Maps an order to the provider allowed to run it.
//   source "neo"      -> the configured own-work provider (default: subscription, via the SDK)
//   source "customer" -> NEVER the subscription. only the isolated Gemini email handler.
// The customer->subscription block is a HARD rule here, independent of config, so a
// misconfigured `customerWork` can never leak customer work onto the subscription.
import { soloRefusal } from "./solo";
import type { NeoConfig } from "../config";
import type { Order, RouteResult } from "../types";

export function route(order: Order, cfg: NeoConfig, purpose?: "email-draft"): RouteResult {
  if (purpose === "email-draft") {
    if (order.source === "customer" && !cfg.solo?.enabled && cfg.providers.customerWork === "gemini"
      && cfg.geminiApiKey?.trim() && /^gemini-[a-zA-Z0-9._-]{1,100}$/.test(cfg.geminiEmailModel ?? "")) {
      return { provider: "gemini" };
    }
    return { refuse: "Gemini email drafting is unavailable." };
  }
  if (order.source === "customer") {
    return { refuse: "customer-direct work cannot use the Claude subscription or an operator SDK" };
  }
  const refuse = soloRefusal(cfg.solo, cfg.providers.ownWork, cfg.claudeAuth?.mode);
  if (refuse) return { refuse };
  return { provider: cfg.providers.ownWork };
}
