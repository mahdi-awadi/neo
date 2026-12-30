// ADR-0130. This process-wide gate also covers helpers and retries that have no router.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import type { NeoConfig } from "../config";
import type { Order } from "../types";
import type { RunDeps } from "./session-runner";
import type { RateLimitInfo } from "./usage";
import { USAGE_DEFAULTS } from "./usage-cfg";
import { soloWindowHold } from "./budget";
import { soloRefusal } from "./solo";
import { CUSTOMER_CHAT } from "./chats";
import { codexBinaryPath } from "./codex-mcp-bridge";

type Subscription = "subscription" | "codex";
type LoginProbe = (provider: Subscription, env: Record<string, string>) => Promise<boolean>;
export interface SoloRuntime {
  cfg: Pick<NeoConfig, "providers" | "claudeAuth" | "solo" | "subscriptionInteractiveReservePct" | "usage">;
  limits: () => RateLimitInfo[];
  noteRateLimit?: (info: RateLimitInfo) => void;
  login?: LoginProbe;
  now?: () => number;
}

let runtime: SoloRuntime | undefined;
export function configureSoloWorkers(r: SoloRuntime | undefined): void {
  runtime = r?.cfg.solo?.enabled ? r : undefined;
}
export const soloEnabled = () => !!runtime;
export const soloRateLimitSink = () => runtime?.noteRateLimit;

// Used both for engine subprocesses and after the per-worker environment merge.
export function soloDeniedKeys(customKey?: string): string[] {
  return [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BASE_URL",
    "CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_API_KEY_PATH",
    "GEMINI_API_KEY", "STITCH_API_KEY", "NEO_CLAUDE_API_KEY", ...(customKey ? [customKey] : []),
  ];
}

/** Status output is discarded. Neither diagnostics nor account identifiers enter a log or error. */
export function subscriptionLogin(provider: Subscription, output: string): boolean {
  if (provider === "codex") return output.trim() === "Logged in using ChatGPT";
  try {
    const s = JSON.parse(output);
    return s?.loggedIn === true && s.authMethod === "claude.ai" && s.apiProvider === "firstParty"
      && ["max", "pro", "ultra", "team", "enterprise"].includes(s.subscriptionType);
  } catch { return false; }
}

// Resolve the installed SDK release, never a program supplied by the project or PATH.
let claudePath: string | undefined;
function claudeBinaryPath(): string {
  if (claudePath) return claudePath;
  const local = createRequire(import.meta.url);
  const fromSdk = createRequire(local.resolve("@anthropic-ai/claude-agent-sdk"));
  const musl = process.platform === "linux" && !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
  claudePath = fromSdk.resolve(pkg + (process.platform === "win32" ? "/claude.exe" : "/claude"));
  return claudePath;
}
const probeLogin: LoginProbe = async (provider, env) => {
  const claude = provider === "subscription";
  const binary = claude ? claudeBinaryPath() : codexBinaryPath();
  const args = claude ? ["--setting-sources", "", "auth", "status", "--json"] : ["login", "status"];
  return new Promise(resolve => {
    execFile(binary, args, { env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 16384 },
      (error, out, err) => resolve(!error && subscriptionLogin(provider, claude ? out : out.trim() || err)));
  });
};

export class SoloHold extends Error {}

export function assertSoloWorker(order: Order, deps: RunDeps): void {
  if (!runtime) return;
  const { cfg } = runtime;
  const provider = deps.provider ?? "subscription";
  if (order.source !== "neo" || order.chatId === CUSTOMER_CHAT || deps.restrictedWorkerNetwork ||
      deps.lane?.customer || deps.workerPath === "ingress" || deps.spend?.labels.source === "ingress") {
    throw new SoloHold("Solo mode only permits the operator’s own work.");
  }
  if (provider !== cfg.providers.ownWork || (deps.requestedProvider && deps.requestedProvider !== provider)) {
    throw new SoloHold("Solo mode blocked a provider change. Select the intended SDK explicitly.");
  }
  const now = runtime.now?.() ?? Date.now();
  const reason = soloRefusal(cfg.solo, provider, cfg.claudeAuth?.mode, now);
  if (reason) throw new SoloHold(reason);
  if (provider === "subscription" && deps.claudeAuth && deps.claudeAuth.mode !== "subscription") {
    throw new SoloHold("Solo mode blocks API credits.");
  }
  const hold = soloWindowHold({
    provider, limits: runtime.limits(), now, workClass: deps.spend?.labels.workClass ?? "background",
    model: deps.model, reservePct: cfg.subscriptionInteractiveReservePct,
    maxSampleAgeMs: (cfg.usage ?? USAGE_DEFAULTS).pace.maxSampleAgeMs,
  });
  if (hold) throw new SoloHold(`Solo mode held this worker (${hold.kind === "solo" ? hold.reason : "interactive reserve"}).`);
}

export async function verifySoloLaunch(order: Order, deps: RunDeps, env: Record<string, string>): Promise<void> {
  if (!runtime) return;
  assertSoloWorker(order, deps);
  const provider = deps.provider === "codex" ? "codex" : "subscription";
  let verified = false;
  try { verified = await (runtime.login ?? probeLogin)(provider, env); } catch { /* fail closed */ }
  if (!verified) throw new SoloHold(`Solo mode could not verify the ${provider} subscription login.`);
  // A switch, new usage sample or expiry may have arrived while checking the local CLI.
  assertSoloWorker(order, deps);
}
