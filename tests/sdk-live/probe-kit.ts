/**
 * W4 T1 live-probe kit (spec §9). Probes test the SDK itself and never import the engine's runner.
 * Each probe is skipped unless NEO_SDK_LIVE=1. Each runs in a fresh temp folder OUTSIDE /home that it removes.
 * As root `bypassPermissions` is refused (docs/sdk-notes.md), so every query uses an allow-all `canUseTool`
 * plus `allowedTools`.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TIER_MODELS } from "../../src/engine/model-resolver";

export const LIVE = process.env.NEO_SDK_LIVE === "1";
export const SKIP_LIVE = !LIVE;
/** Codex counts as configured when the CLI has a login or an API key in the environment. */
export const CODEX_CONFIGURED = existsSync(join(homedir(), ".codex", "auth.json")) || !!process.env.CODEX_API_KEY || !!process.env.OPENAI_API_KEY;
export const SKIP_CODEX = SKIP_LIVE || !CODEX_CONFIGURED;
/** Per-test timeout for a probe that calls the real CLI. */
export const PROBE_TIMEOUT_MS = 240_000;

export const probeModel = (): string => process.env.NEO_SDK_LIVE_MODEL?.trim() || CLAUDE_TIER_MODELS.haiku;

export const ALLOWED_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep"];

export interface Msg {
  type: string;
  subtype?: string;
  session_id?: string;
  state?: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: Record<string, number>;
  modelUsage?: Record<string, Record<string, number>>;
  message?: { id?: string; usage?: Record<string, number>; content?: unknown };
  status?: string;
  [k: string]: unknown;
}
export interface Stamped { t: number; msg: Msg }

/** A fresh temp folder outside /home, always removed. */
export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-w4-probe-")));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

export const allowAll = async (_tool: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input });

/** The sum of a usage object's four token fields. */
export function usageTotal(u: Record<string, number> | undefined): number {
  if (!u) return 0;
  return (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}
/** The sum of every model's token fields in a result's `modelUsage`. */
export function modelUsageTotal(mu: Record<string, Record<string, number>> | undefined): number {
  let n = 0;
  for (const e of Object.values(mu ?? {})) n += (e.inputTokens ?? 0) + (e.outputTokens ?? 0) + (e.cacheReadInputTokens ?? 0) + (e.cacheCreationInputTokens ?? 0);
  return n;
}

export interface Collected {
  all: Stamped[];
  results: Msg[];
  system: Msg[];
  /** Usage of each assistant message, in order. */
  assistantUsage: Array<Record<string, number>>;
  sessionId?: string;
}

function collect(c: Collected, t0: number, msg: Msg): void {
  c.all.push({ t: Date.now() - t0, msg });
  if (msg.session_id) c.sessionId = msg.session_id;
  if (msg.type === "result") c.results.push(msg);
  else if (msg.type === "system") c.system.push(msg);
  else if (msg.type === "assistant" && msg.message?.usage) c.assistantUsage.push(msg.message.usage);
}
const emptyCollected = (): Collected => ({ all: [], results: [], system: [], assistantUsage: [] });

function baseOptions(cwd: string, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    cwd, model: probeModel(), settingSources: [], permissionMode: "default", allowedTools: ALLOWED_TOOLS,
    canUseTool: allowAll, ...extra,
  };
}

/** One single-prompt query to its end. */
export async function runOnce(cwd: string, prompt: string, extra: Record<string, unknown> = {}): Promise<Collected> {
  const c = emptyCollected();
  const t0 = Date.now();
  const q = query({ prompt, options: baseOptions(cwd, extra) as never });
  for await (const m of q as AsyncIterable<Msg>) collect(c, t0, m);
  return c;
}

/** A streaming-input session: the input stays open until `close()`. */
export interface LiveSession {
  collected: Collected;
  t0: number;
  send(text: string): void;
  /** Resolves when `pred` holds over everything collected so far, or rejects at `ms`. */
  waitFor(pred: (c: Collected) => boolean, ms: number, label: string): Promise<void>;
  /** The underlying query (for control calls such as getContextUsage). */
  q: ReturnType<typeof query>;
  close(): void;
}

export function liveSession(cwd: string, extra: Record<string, unknown> = {}): LiveSession {
  const collected = emptyCollected();
  const t0 = Date.now();
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  async function* input(): AsyncGenerator<unknown> {
    while (!closed) {
      const next = queue.shift();
      if (next === undefined) { await new Promise<void>((r) => { wake = r; }); continue; }
      yield { type: "user", message: { role: "user", content: next }, parent_tool_use_id: null };
    }
  }
  const q = query({ prompt: input() as never, options: baseOptions(cwd, extra) as never });
  const waiters = new Set<() => void>();
  void (async () => {
    try { for await (const m of q as AsyncIterable<Msg>) { collect(collected, t0, m); for (const w of [...waiters]) w(); } }
    catch (e) { collected.all.push({ t: Date.now() - t0, msg: { type: "probe_error", result: String(e) } }); }
    for (const w of [...waiters]) w();
  })();
  return {
    collected, t0, q,
    send(text) { queue.push(text); wake?.(); },
    waitFor(pred, ms, label) {
      return new Promise<void>((resolve, reject) => {
        const check = () => { if (pred(collected)) { cleanup(); resolve(); } };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${label}`)); }, ms);
        const cleanup = () => { clearTimeout(timer); waiters.delete(check); };
        waiters.add(check);
        check();
      });
    },
    close() { closed = true; wake?.(); try { (q as unknown as { close?: () => void }).close?.(); } catch { /* already closed */ } },
  };
}

/** One JSON line per probe, picked up from the test log. */
export function report(name: string, facts: Record<string, unknown>): void {
  console.log(`PROBE ${JSON.stringify({ probe: name, model: probeModel(), ...facts })}`);
}
