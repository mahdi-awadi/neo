// Deterministic context policy — NO AI. Measures a session's real context load from its own
// transcript JSONL (same source of truth as usage.ts) and decides, at safe boundaries only,
// whether to keep it, hand off + clear it, or clear it immediately. Fail OPEN on read errors:
// a measurement problem must never destroy a session.
import { startLimitTimer, timerMs } from "./limits";
import { encodeCwd } from "./encode-cwd";
import { assistantCacheRead } from "./resume-cache";
import { decodeUsageLines, inspectTranscript, mayContainUsage, readTranscript, sessionTranscriptPath, transcriptTail, type TranscriptState } from "./transcript-reader";
import { CLAUDE_TIER_MODELS } from "./model-resolver";
import type { IntegrationGap } from "./producers/restart";
import { lstatSync, existsSync, readFileSync, statSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { nodeNoteFs } from "./memory-dir";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Order, SessionInfo, Provider } from "../types";
import type { Registry } from "./registry";
import type { Ledger, ContextEventRow, Cause } from "./ledger";
import type { WorkClass } from "./budget";
import { measureContext, type ContextFacts } from "./context-meter";
import { instructionEventSink } from "./instruction-files";
import { runOrder, startOrder, type RunResult, type RunDeps, type EffortLevel } from "./session-runner";
import { gitFacts, gitState, type GitState } from "./dispatch-report";
import { humanAge } from "./liveness";
// The first sentence every continuation brief starts with (the leaf todo-title.ts defines it, ADR-0059).
import { CONTINUATION_MARK } from "./todo-title";

/** Context-window size is a reported session fact, separate from the applied launch budget.
 * Native models can have different capabilities under the same canonical ID. This table holds
 * only the unknown-window fallback, which never becomes a known SDK fact. */
const MODEL_WINDOW_TOKENS: Record<string, number> = { default: 200_000 };

/** Actual SDK windows for one session take precedence over historical model-wide facts.
 * When a session is supplied, never borrow another session's window: native model IDs can
 * represent both 200k and 1M queries. Explicit operator overrides retain their precedence. */
export function contextWindows(
  ledger: Pick<Ledger, "modelWindows"> & Partial<Pick<Ledger, "getMeta">>,
  overrides?: Record<string, number>,
  sessionId?: string,
): Record<string, number> {
  let windows: Record<string, number> = {};
  if (sessionId !== undefined) {
    const raw = ledger.getMeta?.(`sdk-context-window:${sessionId}`)?.value;
    if (raw && typeof raw === "object") {
      for (const [model, tokens] of Object.entries(raw)) {
        if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) windows[model] = tokens;
      }
    }
  } else windows = ledger.modelWindows();
  return { ...windows, ...overrides };
}

/** Store only reported SDK facts in the existing metadata table, with no model-global mutation. */
export function recordSessionWindow(ledger: Pick<Ledger, "getMeta" | "setMeta">, sessionId: string, model: string, tokens: number): void {
  if (!sessionId || !model || !Number.isFinite(tokens) || tokens <= 0) return;
  const key = `sdk-context-window:${sessionId}`;
  const prior = ledger.getMeta(key)?.value;
  // Every result still journals its activity. The session's current value only
  // needs a write on the first observation or a real change.
  if (prior && typeof prior === "object" && (prior as Record<string, unknown>)[model] === tokens) return;
  ledger.setMeta(key, { ...(prior && typeof prior === "object" ? prior : {}), [model]: tokens }, Date.now());
}

/** Engine-recorded selection; observed SDK windows never grant launch authority. */
export type WorkerSelection = {
  provider: Provider;
  model?: string;
  effort?: EffortLevel;
  contextTokens: 200000 | 1000000;
};
export type WorkerTransition =
  | { kind: "keep" }
  | { kind: "handoff"; reason: "context-downgrade" | "model-change" }
  | { kind: "wait"; reason: "active" | "unsafe" | "legacy-context" };

export function workerSelection(deps: RunDeps): WorkerSelection {
  return { provider: deps.provider ?? "subscription", model: deps.model, effort: deps.effort,
    contextTokens: deps.orderSize === "big" && deps.contextTokens === 1000000 ? 1000000 : 200000 };
}

export function decideWorkerTransition(input: {
  previous?: WorkerSelection; target: WorkerSelection; measuredContextTokens?: number;
  active: boolean; safe: boolean | (() => boolean); canResumeOldForHandoff: boolean;
}): WorkerTransition {
  const { previous, target } = input;
  if (target.provider !== "subscription" || (previous && previous.provider !== "subscription")) return { kind: "keep" };
  const measured = typeof input.measuredContextTokens === "number" && Number.isFinite(input.measuredContextTokens) && input.measuredContextTokens >= 0 ? input.measuredContextTokens : undefined;
  if (!previous && measured === undefined) return { kind: "wait", reason: "legacy-context" };
  const downgrade = (measured !== undefined && measured >= target.contextTokens) ||
    (previous !== undefined && previous.contextTokens > target.contextTokens && measured === undefined);
  const canonical = (model?: string) => model?.toLowerCase().replace(/\[1m\]$/, "");
  const changed = previous !== undefined && canonical(previous.model) !== canonical(target.model);
  if (!downgrade && !changed) return { kind: "keep" };
  if (input.active) return { kind: "wait", reason: "active" };
  if (!(typeof input.safe === "function" ? input.safe() : input.safe)) return { kind: "wait", reason: "unsafe" };
  if (!input.canResumeOldForHandoff) return { kind: "wait", reason: "legacy-context" };
  return { kind: "handoff", reason: downgrade ? "context-downgrade" : "model-change" };
}

export function recordSessionContextLaunch(ledger: Pick<Ledger, "setMeta">, data: Record<string, unknown>): void {
  if (typeof data.sdkSessionId !== "string" || !data.sdkSessionId) return;
  const big = data.orderSize === "big" && data.contextTokens === 1000000;
  ledger.setMeta(`worker-context-launch:${data.sdkSessionId}`, {
    orderSize: big ? "big" : "ordinary", contextTokens: big ? 1000000 : 200000,
    provider: data.provider ?? "subscription", model: data.model, effort: data.effort,
    ...(data.claudeBilling === "api" || data.claudeBilling === "subscription" ? { claudeBilling: data.claudeBilling } : {}),
  }, Date.now());
}

/** A reader that sees a new worker selection must see the launch that supplied it. */
export function recordWorkerLaunch(
  ledger: Pick<Ledger, "setMeta" | "transaction" | "recordEvent">,
  data: Record<string, unknown>,
  source: { folder: string; orderId?: string; cause?: Cause },
): void {
  ledger.transaction(() => {
    recordSessionContextLaunch(ledger, data);
    ledger.recordEvent("worker_context_launch", { ...source, data });
  });
}

export function sessionWorkerSelection(ledger: Pick<Ledger, "getMeta">, sessionId: string): WorkerSelection | undefined {
  const value = ledger.getMeta(`worker-context-launch:${sessionId}`)?.value as Record<string, unknown> | undefined;
  if (!value || (value.contextTokens !== 200000 && value.contextTokens !== 1000000)) return undefined;
  if (value.contextTokens === 1000000 && value.orderSize !== "big") return undefined;
  if (value.provider !== undefined && !["subscription", "codex", "gemini"].includes(String(value.provider))) return undefined;
  if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim())) return undefined;
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  if (value.effort !== undefined && !efforts.includes(String(value.effort))) return undefined;
  return { provider: (value.provider ?? "subscription") as Provider, contextTokens: value.contextTokens,
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(efforts.includes(String(value.effort)) ? { effort: value.effort as EffortLevel } : {}) };
}

/** The recorded launch selection, or, for a session launched before launch records existed, the
 *  one its measured context proves: more than 200k tokens can only fit a 1M launch. That fact is
 *  recorded once so the existing safe handoff resumes the session at its real size (ADR-0108
 *  transition; before this, such sessions were held with no way out). No proof = no inference. */
export function legacyAwareWorkerSelection(
  ledger: Pick<Ledger, "getMeta" | "setMeta">, sessionId: string, measuredContextTokens: number | undefined, target: WorkerSelection,
): WorkerSelection | undefined {
  const known = sessionWorkerSelection(ledger, sessionId);
  if (known || target.provider !== "subscription") return known;
  if (typeof measuredContextTokens !== "number" || !Number.isFinite(measuredContextTokens) || measuredContextTokens < 200000) return undefined;
  recordSessionContextLaunch(ledger, { sdkSessionId: sessionId, orderSize: "big", contextTokens: 1000000, provider: "subscription", model: CLAUDE_TIER_MODELS.opus });
  return sessionWorkerSelection(ledger, sessionId);
}

/** Only a warm note in this SAME SDK session inherits its previous selection. */
export function handoffContextDeps(ledger: Pick<Ledger, "getMeta">, sessionId: string): Pick<RunDeps, "orderSize" | "contextTokens" | "model" | "effort"> {
  const previous = sessionWorkerSelection(ledger, sessionId);
  return { orderSize: previous?.contextTokens === 1000000 ? "big" : undefined,
    contextTokens: previous?.contextTokens ?? 200000,
    ...(previous?.model ? { model: previous.model } : {}), ...(previous?.effort ? { effort: previous.effort } : {}) };
}

/** The context-window size (tokens) for `model`, from the facts map, with `overrides` (config)
 *  winning per model. `model === undefined` (no model found in the transcript yet) falls back to
 *  the default fact — fail-open, never throws. */
export function windowTokensFor(model: string | undefined, overrides?: Record<string, number>): number {
  return knownWindowFor(model, overrides) ?? MODEL_WINDOW_TOKENS.default;
}

/** The window for `model` when one is actually known — reported, overridden or a model fact, or a
 *  `default` the operator set — and `undefined` when windowTokensFor would only be guessing. */
export function knownWindowFor(model: string | undefined, overrides?: Record<string, number>): number | undefined {
  const m: Record<string, number> = { ...MODEL_WINDOW_TOKENS, ...overrides };
  if (model !== undefined && model !== "default" && m[model]) return m[model];
  return overrides?.default || undefined;
}

export interface ContextSignals {
  /** Measured input-side tokens, never reconstructed from occupancy. */
  contextTokens?: number;
  occupancy: number; // last turn's input-side tokens / the model's context window (windowTokensFor)
  turns: number;
  ageMs: number;
  /** How long the session has sat idle since its transcript was last written (ms). 0 = fail-open
   *  (unmeasurable — e.g. no transcript yet). Used to gate the stale-resume rule below. */
  idleMs: number;
  /** `false` when a turn was measured but its model's window is only the default guess — no window
   *  reported or overridden yet (ADR-0013). Unset means known, or nothing measured. */
  windowKnown?: boolean;
  /** The model of the last measured turn and the window `occupancy` was divided by — so an impossible
   *  occupancy (> 1) can name both (spec §8.5). Set once a turn was measured. */
  model?: string;
  windowTokens?: number;
}

export type ContextVerdict = "keep" | "handoff" | "clear";

/** WHERE the policy is asked (ADR-0021). A number crossing a line says THAT a session should be
 *  replaced, never WHEN — so the engine only asks at one of these moments:
 *  - `resume`: an idle session is about to be reused for a new task (often a cold cache);
 *  - `settled`: a task just finished and the session is at rest (warm cache);
 *  - `checkpoint`: mid-task, right after a commit or a completed plan step, with a clean tree. */
export type ContextBoundary = "resume" | "settled" | "checkpoint";

/** Where occupancy sits, in one word (CONTEXT.md "Context band"). */
export type ContextBand = "healthy" | "above" | "heavy" | "emergency";

export type ContextReason =
  | "absolute-checkpoint"
  | "context-downgrade"
  | "expired-session"
  | "model-change"
  | "emergency"
  | "above-sweet-spot"
  | "heavy"
  | "projected-overflow"
  | "stale-resume"
  | "max-turns"
  | "max-age";

export interface ContextDecision {
  verdict: ContextVerdict;
  /** Why — set on every `handoff`/`clear`, recorded in the ledger and shown to the operator. */
  reason?: ContextReason;
  band: ContextBand;
}

export interface ContextPolicyCfg {
  /** Measured input-side tokens requesting a safe handoff. Zero disables this trigger.
   * Optional only for legacy low-level callers; loadConfig always supplies the validated 200k default. */
  checkpointTokens?: number;
  /** RATIO (0-1): the top of the sweet spot. Above it a session is handed off at its next task
   *  boundary (`resume` / `settled`). Was `handoffPct` 0.65; 0.40 from transcript data (ADR-0021). */
  sweetSpotPct: number;
  /** RATIO (0-1): above it a session is also handed off at the next SAFE CHECKPOINT, mid-task.
   *  Set it to 1 or more to turn ratio-based mid-task handoffs off; the token trigger remains independent. */
  checkpointPct: number;
  /** RATIO (0-1): the last-resort line, below the SDK's own auto-compaction (~0.97). */
  emergencyPct: number;
  /** Max characters of a handoff note inlined into a continuation's first brief. */
  handoffNoteMaxChars: number;
  /** A resumed session that reaches its first productive action (an edit or a commit) within this
   *  many model calls counts as a successful handoff (CONTEXT.md "Orientation"). */
  handoffOrientationMaxSteps: number;
  maxTurns: number;
  maxAgeMs: number;
  /** ms; engine guard, default 180000: a stuck handoff must not hold the folder. 0 = no limit (the operator's choice). */
  handoffTimeoutMs: number;
  /** A required (worker-transition or absolute-checkpoint) handoff that wrote no note this many times on one
   *  session is not tried again by itself (default 2): each try resumes the fat session for up to
   *  `handoffTimeoutMs`. `todo retry` or the window below allows another try. */
  handoffFailureLimit?: number;
  /** ms, default 1800000: failures older than this stop counting, so the block never lasts for ever. */
  handoffFailureWindowMs?: number;
  /** RATIO (0-1): occupancy above which a resume idle past the effective cache TTL is treated as
   *  stale enough to hand off (avoids paying a cold, unwarmed-cache resume on a fat transcript). */
  staleResumePct: number;
  /** PROVIDER-FACT FALLBACK (ms): the provider-documented prompt-cache TTL, used only until enough
   *  real observations exist to derive a learned TTL (see effectiveCacheTtlMs). */
  cacheTtlFallbackMs: number;
  /** OPERATOR CHOICE: minimum number of (gapMs, hit) observations required before the learned TTL
   *  is trusted over cacheTtlFallbackMs. */
  cacheTtlMinObservations: number;
  /** OPERATOR CHOICE: rolling sample size for the learned-cache-TTL window — how many of the most
   *  recent (gapMs, hit) observations the learner keeps. Optional; falls back to CACHE_OBS_WINDOW
   *  when unset (e.g. a hand-built test fixture). */
  cacheObsWindow?: number;
  /** OPERATOR CHOICE: per-model context-window overrides, layered over the built-in facts map
   *  (windowTokensFor's MODEL_WINDOW_TOKENS). Optional — absent/unset models fall back to the
   *  facts map's own default. Not a new fixed knob: the window is still derived from the model
   *  the transcript reports; this only lets an operator correct or extend the facts map. Threaded
   *  into every sessionContext call that feeds a keep/handoff/clear decision — dispatch.ts's
   *  gate, pipeline.ts's pre- and post-resume gates, loops.ts's loop-resume gate, and
   *  runHandoff's own re-measurement — so a configured override actually changes gate verdicts,
   *  not just the number shown for /status ctx%. */
  windowTokensByModel?: Record<string, number>;
}

/** OPERATOR-CHOICE-style rolling sample size bounding the LEARNED-cache-TTL observation window
 *  (effectiveCacheTtlMs's `obs`): how many of the most recent (gapMs, hit) observations the
 *  learner keeps in its rolling memory. Not a provider fact — a deliberately small, easy-to-reason-
 *  about bound, supersedable by real telemetry later. One constant, used everywhere an observation
 *  window is read (the ledger's own default + every call site that passes an explicit limit), so
 *  they can never drift apart. */
export const CACHE_OBS_WINDOW = 50;

export { encodeCwd };

/** Where Neo keeps its handoff notes (ADR-0029): OUTSIDE every project repo, so Neo never writes a
 *  project's own HANDOFF.md. Set at boot from config `handoffNotesDir`; tests point it at a tmp dir. */
let neoNotesDir = resolve("data/handoffs");
/** The engine's own repo and its deploy gap (ADR-0054), set once at boot like the notes dir: a handoff
 *  of the Neo repo then says plainly which finished work does not run, so "done on dev" is never
 *  mistaken for live. */
let deployFacts: { neoFolder: string; gap: () => IntegrationGap | undefined } | undefined;
export function setDeployFacts(f: { neoFolder: string; gap: () => IntegrationGap | undefined }): void {
  deployFacts = { neoFolder: resolve(f.neoFolder), gap: f.gap };
}

const withNotLive = (folder: string): { notRunning?: string } => {
  const f = deployFactFor(folder);
  return f ? { notRunning: f } : {};
};

/** The "Not live" fact for a handoff of `folder`: only the Neo repo, only when something does not run. */
export function deployFactFor(folder: string): string | undefined {
  if (!deployFacts || resolve(folder) !== deployFacts.neoFolder) return undefined;
  const g = deployFacts.gap();
  if (!g) return undefined;
  return `${g.commits} commit${g.commits === 1 ? ` on ${g.integration} is` : `s on ${g.integration} are`} not running (oldest ${g.days} day${g.days === 1 ? "" : "s"}); the running build is ${g.running} on ${g.branch}`;
}

export function setNeoNotesDir(dir: string): void {
  neoNotesDir = resolve(dir);
  try {
    mkdirSync(neoNotesDir, { recursive: true }); // the worker writes into it with a plain Write
  } catch {
    // the engine's own writes create it again on demand
  }
}
/** Neo's handoff note for `folder`: one file per folder, named by the folder path. */
export function neoNotePath(folder: string): string {
  return join(neoNotesDir, `${encodeCwd(folder)}.md`);
}
/** A missing file can be created. A redirected or special file must never
 *  be passed on to the worker or replaced as if it were absent. */
function inspectNote(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("Expected a regular handoff note");
  return st;
}
function readNoteFile(path: string): string {
  const text = nodeNoteFs.read(path);
  if (text === undefined) throw new Error("Cannot read handoff note");
  return text;
}
function writeNoteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  inspectNote(path);
  nodeNoteFs.writeAtomic(path, content);
}
function writeNeoNote(folder: string, content: string): void {
  writeNoteFile(neoNotePath(folder), content);
}

/** Deterministic learned TTL: midpoint between the longest idle gap that still hit the prompt
 *  cache and the shortest gap that missed. Falls back to the provider-documented TTL until
 *  cacheTtlMinObservations exist or the observations don't yet bracket the boundary. */
export function effectiveCacheTtlMs(
  obs: { gapMs: number; hit: boolean }[],
  cfg: ContextPolicyCfg,
): number {
  if (obs.length < cfg.cacheTtlMinObservations) return cfg.cacheTtlFallbackMs;
  const hits = obs.filter((o) => o.hit).map((o) => o.gapMs);
  const misses = obs.filter((o) => !o.hit).map((o) => o.gapMs);
  if (!hits.length || !misses.length) return cfg.cacheTtlFallbackMs;
  const hi = Math.max(...hits);
  const lo = Math.min(...misses);
  return lo > hi ? (hi + lo) / 2 : cfg.cacheTtlFallbackMs; // overlapping data → not learnable yet
}

export function contextBand(
  occupancy: number,
  cfg: Pick<ContextPolicyCfg, "sweetSpotPct" | "checkpointPct" | "emergencyPct">,
): ContextBand {
  if (occupancy >= cfg.emergencyPct) return "emergency";
  if (occupancy >= cfg.checkpointPct) return "heavy";
  if (occupancy >= cfg.sweetSpotPct) return "above";
  return "healthy";
}

/** The three lines a band is read against. */
export type BandCfg = Pick<ContextPolicyCfg, "sweetSpotPct" | "checkpointPct" | "emergencyPct">;

/** Lines that make a band unreachable (e.g. a legacy `handoffPct` 0.65 above the 0.60 checkpoint).
 *  The daemon prints them at boot; the policy still runs (fail open). A checkpointPct ≥ 1 is the
 *  documented "mid-task handoffs off" and is never flagged. */
export function contextPolicyWarnings(cfg: BandCfg): string[] {
  const out: string[] = [];
  if (cfg.checkpointPct < 1) {
    if (cfg.sweetSpotPct >= cfg.checkpointPct) out.push(`contextPolicy: sweetSpotPct ${cfg.sweetSpotPct} ≥ checkpointPct ${cfg.checkpointPct} — the "above" band can never be reached`);
    if (cfg.checkpointPct >= cfg.emergencyPct) out.push(`contextPolicy: checkpointPct ${cfg.checkpointPct} ≥ emergencyPct ${cfg.emergencyPct} — the "heavy" band can never be reached`);
  } else if (cfg.sweetSpotPct >= cfg.emergencyPct) {
    out.push(`contextPolicy: sweetSpotPct ${cfg.sweetSpotPct} ≥ emergencyPct ${cfg.emergencyPct} — boundary handoffs never fire before the emergency line`);
  }
  return out;
}

/** `ctx 52% above` — the one ctx% label (/status, console). Inside the sweet spot, just the number. */
export function contextLabel(occupancy: number, cfg?: BandCfg): string {
  if (occupancy > 1) return "ctx ?%"; // impossible by definition: a wrong window, not a full context (spec §8.5)
  const label = `ctx ${Math.round(occupancy * 100)}%`;
  const band = cfg ? contextBand(occupancy, cfg) : "healthy";
  return band === "healthy" ? label : `${label} ${band === "emergency" ? "EMERGENCY" : band}`;
}

/** Verdicts that replaced a session (a `deferred` or `resumed` row is not a reset). */
const RESET_VERDICTS = ["handoff", "clear", "fresh"] as const;

/** The folder's newest context reset, if any. */
export function lastContextReset(ledger: Pick<Ledger, "listContextEvents">, folder: string): ContextEventRow | undefined {
  return ledger.listContextEvents({ folder, verdicts: RESET_VERDICTS, limit: 1 })[0];
}

/** `↻ handoff 2h ago (above-sweet-spot)` */
export function resetLabel(e: Pick<ContextEventRow, "verdict" | "reason" | "at">, now: number): string {
  return `↻ ${e.verdict} ${humanAge(now - e.at)} ago${e.reason ? ` (${e.reason})` : ""}`;
}

/** THE context policy (one, deterministic). `at` says where it is asked (ADR-0021); `projected` is
 *  the occupancy the current plan is on course to reach (checkpoint only). */
export function decideContext(
  sig: ContextSignals,
  cfg: ContextPolicyCfg,
  ttlMs: number,
  at: { boundary: ContextBoundary; projected?: number } = { boundary: "resume" },
): ContextDecision {
  const band = contextBand(sig.occupancy, cfg);
  const known = sig.windowKnown !== false;
  const handoff = (reason: ContextReason): ContextDecision => ({ verdict: "handoff", reason, band });
  // The last resort. Only a cold resume of a known-full session is cleared: everywhere else a note
  // still fits, and a guessed window must never destroy a session (ADR-0013).
  if (band === "emergency") return at.boundary === "resume" && known ? { verdict: "clear", reason: "emergency", band } : handoff("emergency");
  if (at.boundary === "resume" && sig.idleMs >= ttlMs && sig.occupancy >= cfg.staleResumePct) return handoff("stale-resume");
  const absolute = typeof cfg.checkpointTokens === "number" && Number.isFinite(cfg.checkpointTokens) && cfg.checkpointTokens > 0 && Number.isInteger(cfg.checkpointTokens) &&
    typeof sig.contextTokens === "number" && Number.isFinite(sig.contextTokens) && sig.contextTokens >= cfg.checkpointTokens;
  if (at.boundary === "checkpoint") {
    // Mid-task: only a heavy session, or one its own plan will carry past the emergency line.
    if (!known) return absolute ? handoff("absolute-checkpoint") : { verdict: "keep", band };
    if (band === "heavy") return handoff("heavy");
    if (band === "above" && (at.projected ?? 0) >= cfg.emergencyPct) return handoff("projected-overflow");
    return absolute ? handoff("absolute-checkpoint") : { verdict: "keep", band };
  }
  if (known && band !== "healthy") return handoff("above-sweet-spot");
  if (absolute) return handoff("absolute-checkpoint");
  if (sig.turns >= cfg.maxTurns) return handoff("max-turns");
  if (sig.ageMs >= cfg.maxAgeMs) return handoff("max-age");
  return { verdict: "keep", band };
}

/** Running context totals. No transcript text is retained. */
interface TranscriptTally {
  turns: number;
  firstTs: number;
  lastInputSide: number;
  lastModel?: string;
  /** Message ids already counted: a response streams as several lines with one id and counts once. */
  seen?: Set<string>;
  lastId?: string;
}

// Keep only the tally and cursor. The shared reader detects replacements
// and keeps an unterminated record separate until its newline arrives.
const tallies = new Map<string, TranscriptState<TranscriptTally>>();

function copyTally(prior?: TranscriptTally): TranscriptTally {
  if (!prior) return { turns: 0, firstTs: 0, lastInputSide: 0 };
  return { ...prior, ...(prior.seen ? { seen: new Set(prior.seen) } : {}) };
}

function foldLines(t: TranscriptTally, text: string): void {
  for (const line of text.split("\n")) {
    // Any record can supply the first timestamp, including the operator's prompt.
    if (t.firstTs && !mayContainUsage(line)) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: { type?: string; timestamp?: string; message?: { usage?: Record<string, number>; model?: string } };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj) continue;
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (!t.firstTs && Number.isFinite(ts)) t.firstTs = ts;
    const u = obj.type === "assistant" ? obj.message?.usage : undefined;
    if (!u) continue;
    const readings = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens];
    if (!readings.some((n) => n !== undefined) || readings.some((n) => n !== undefined && (typeof n !== "number" || !Number.isFinite(n) || n < 0))) continue;
    const side = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    if (!Number.isFinite(side)) continue;
    const id = (obj.message as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && id) {
      t.seen ??= new Set();
      if (t.seen.has(id)) {
        if (id === t.lastId) t.lastInputSide = Math.max(t.lastInputSide, side); // the same response again: its largest reading
        continue;
      }
      t.seen.add(id);
      t.lastId = id;
    } else t.lastId = undefined; // a line without an id counts once
    t.turns++;
    t.lastInputSide = side;
    t.lastModel = obj.message?.model ?? t.lastModel;
  }
}

/** Measured signals for one session, from ~/.claude/projects/<encodeCwd(folder)>/<id>.jsonl. */
export function sessionContext(
  folder: string,
  sdkSessionId: string,
  opts: { projectsDir?: string; now?: () => number; windowTokensByModel?: Record<string, number> } = {},
): ContextSignals {
  const none: ContextSignals = { occupancy: 0, turns: 0, ageMs: 0, idleMs: 0 };
  const path = sessionTranscriptPath(folder, sdkSessionId, opts.projectsDir);
  if (!path) return none;
  const now = opts.now ?? (() => Date.now());
  try {
    const state = readTranscript(path, tallies.get(path), {
      copy: copyTally, add: foldLines,
      decode: (block, tally) => tally.firstTs ? decodeUsageLines(block) : block.toString("utf8"),
    });
    if (!state) {
      tallies.delete(path);
      return none;
    }
    tallies.set(path, state);
    const view = state.current;
    const windowTokens = windowTokensFor(view.lastModel, opts.windowTokensByModel);
    return {
      occupancy: view.lastInputSide / windowTokens,
      ...(view.turns > 0 && Number.isFinite(view.lastInputSide) && view.lastInputSide >= 0 ? { contextTokens: view.lastInputSide } : {}),
      ...(view.turns > 0 && knownWindowFor(view.lastModel, opts.windowTokensByModel) === undefined ? { windowKnown: false } : {}),
      ...(view.turns > 0 ? { windowTokens, ...(view.lastModel ? { model: view.lastModel } : {}) } : {}),
      turns: view.turns,
      ageMs: view.firstTs ? Math.max(0, now() - view.firstTs) : 0,
      idleMs: Math.max(0, now() - state.mtimeMs),
    };
  } catch {
    tallies.delete(path);
    return none; // fail OPEN
  }
}

// Legacy offline comparisons use line offsets. Remove one trailing newline
// in both reads, otherwise the appended turn's index would be one too high.
function transcriptLines(folder: string, sid: string, projectsDir?: string): string[] | undefined {
  const path = sessionTranscriptPath(folder, sid, projectsDir);
  return path ? inspectTranscript(path, fd => readFileSync(fd, "utf8").replace(/\n$/, "").split("\n")) : undefined;
}

/** Count lines before an offline resume comparison. Interactive callers use captureResumeCache. */
export function transcriptLineCount(
  folder: string,
  sdkSessionId: string,
  opts: { projectsDir?: string } = {},
): number | undefined {
  return transcriptLines(folder, sdkSessionId, opts.projectsDir)?.length;
}

/** The FIRST assistant turn strictly after line index `afterLine` that carries usage — i.e. the
 *  FIRST post-resume turn, whose `cache_read_input_tokens` is the only turn that actually reflects
 *  whether the prompt cache survived the idle gap (a later turn in the same run would already hit
 *  the cache that first turn just recreated, so scanning past it would starve the misses bucket and
 *  defeat the learned TTL). Pass `afterLine: 0` to read a transcript from its start (e.g. when the
 *  SDK forked a new transcript file for the resume). Returns `undefined` when the transcript can't
 *  be read or has no matching turn (yet), so a caller can skip recording rather than misrecord a
 *  false miss; fail-open, never throws. */
export function firstAssistantCacheReadAfter(
  folder: string,
  sdkSessionId: string,
  afterLine: number,
  opts: { projectsDir?: string } = {},
): number | undefined {
  const lines = transcriptLines(folder, sdkSessionId, opts.projectsDir);
  if (!lines) return undefined;
  for (let i = Math.max(0, afterLine); i < lines.length; i++) {
    const tokens = assistantCacheRead(lines[i]);
    if (tokens !== undefined) return tokens;
  }
  return undefined;
}

/** The sections every handoff note carries (CONTEXT.md "Handoff note"). */
export const HANDOFF_SECTIONS = ["Goal", "Done", "Next steps", "Branch / commit", "Open decisions", "Gotchas"] as const;

const SECTION_GUIDE: Record<(typeof HANDOFF_SECTIONS)[number], string> = {
  Goal: "what this work is for, in one or two lines",
  Done: "what is finished, with commit hashes",
  "Next steps": "numbered, concrete, the next one first; say so if anything is uncommitted",
  "Branch / commit": "the branch and the last commit",
  "Open decisions": "what waits on the operator or is still undecided",
  Gotchas: "traps, failed approaches, facts that took effort to find",
};

const NOTE_SHAPE = HANDOFF_SECTIONS.map((h) => `## ${h} — ${SECTION_GUIDE[h]}`).join("\n");

// A waiting order already has the old worker's context. Neo can persist its
// answer and add fresh Git facts without another round of file tools.
const RESUME_NOTE_PROMPT = [
  "Return the full handoff note in your final reply for the session taking over. Neo will save it and add the current Git facts.",
  "Use your existing context. Do not edit files for the note or run commands. Leave the project's HANDOFF.md alone.",
  "Write a short, factual note even if nothing changed. Include known commits, name uncommitted work and number the next steps.",
  "Use these exact Markdown headings and put the answer below each. Mark anything you cannot confirm as unknown.",
  ...HANDOFF_SECTIONS.map(h => `## ${h}`),
].join("\n");

/** The handoff turn's brief: write Neo's note — at its own path, outside the repo (ADR-0029). The
 *  project's own HANDOFF.md, if it has one, is the project's and is left alone. */
export function handoffPrompt(folder: string, destination = `${neoNotePath(folder)} (Neo's note, outside the repo — replace that file)`): string {
  return (
    "Write the state-of-work handoff for the fresh session that takes over from you. Write it to " +
    `${destination} with exactly these sections:\n` +
    NOTE_SHAPE +
    "\nKeep it short and factual. Do not touch the project's own HANDOFF.md. If you cannot write that file, " +
    "reply with the note itself as your final message instead. Then stop — do not continue other work."
  );
}

/** The governor-hook deny reason at an armed safe checkpoint (ADR-0021): the worker writes the note in
 *  its own warm context, then ends its turn; every other tool is denied until it does. */
export function checkpointSteer(occupancy: number, folder: string): string {
  return (
    `Neo context checkpoint: this session is at ${Math.round(occupancy * 100)}% of its context window, ` +
    "and your work so far is committed. A fresh session will finish this task. Do NOT start the next step. " +
    `Now write Neo's handoff note to ${neoNotePath(folder)} (outside the repo; replace that file) with exactly these sections:\n` +
    NOTE_SHAPE +
    "\nDo not touch the project's own HANDOFF.md. You may read files. Then end your turn — every other tool is blocked until you do."
  );
}


/** True for a continuation brief: the same task carried on in a fresh session, not new work. */
export const isContinuationBrief = (brief: string): boolean => brief.startsWith(CONTINUATION_MARK);

const CONTINUATION_HEAD =
  CONTINUATION_MARK + " Neo handed the previous session off; its handoff note (above) " +
  "says what is done and what is next. Do not redo work it lists as done. Continue only with next steps " +
  "inside the original brief or an approved plan; before starting anything else, ask with ask_operator and stop.";

/** The first brief of a CONTINUATION. Carries the original brief (when there is one) exactly once,
 *  however many times a task is continued. */
export function continuationBrief(task?: string): string {
  const original = task?.startsWith(CONTINUATION_HEAD) ? task.slice(CONTINUATION_HEAD.length).replace(/^\n\nOriginal brief:\n/, "") : task;
  return original?.trim() ? `${CONTINUATION_HEAD}\n\nOriginal brief:\n${original}` : CONTINUATION_HEAD;
}

/** The required sections a note does not have as a `## ` heading. */
export function missingSections(note: string): string[] {
  const heads = new Set(note.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3).trim().toLowerCase()));
  return HANDOFF_SECTIONS.filter((h) => !heads.has(h.toLowerCase()));
}

// The resume prompt itself contains all six headings. A successful turn
// that copies the template must not discard the only resumable session.
function answeredResumeNote(reply: string): boolean {
  const answers = new Set<string>();
  let section = "";
  for (const line of handoffNoteBody(reply).split("\n")) {
    if (line.startsWith("## ")) section = line.slice(3).trim().toLowerCase();
    else if (section && line.trim()) answers.add(section);
  }
  return HANDOFF_SECTIONS.every(h => answers.has(h.toLowerCase()));
}

export interface HandoffFacts {
  branch?: string;
  head?: string;
  uncommitted?: string[];
  /** The Neo repo only (ADR-0054): finished work that the running build does not have. */
  notRunning?: string;
  occupancy: number;
  at: number;
  boundary: ContextBoundary;
  reason?: ContextReason;
}

const FACTS_HEAD = "## Engine facts";
const UNCOMMITTED_SHOWN = 20;

/** The block of facts the engine itself vouches for (git + its own measurement), never the worker. */
export function engineFactsBlock(f: HandoffFacts): string {
  const files = f.uncommitted ?? [];
  const dirty = files.length === 0 ? "none" : files.slice(0, UNCOMMITTED_SHOWN).join(", ") + (files.length > UNCOMMITTED_SHOWN ? ` (+${files.length - UNCOMMITTED_SHOWN} more)` : "");
  return [
    FACTS_HEAD,
    "_Written by Neo from git and its own measurement, not by the worker._",
    `- Branch: ${f.branch ?? "(not a git repo)"}`,
    `- HEAD: ${f.head ?? "(none)"}`,
    `- Uncommitted: ${f.uncommitted === undefined ? "(unknown)" : dirty}`,
    ...(f.notRunning ? [`- Not live: ${f.notRunning}`] : []),
    `- Handed off: ${new Date(f.at).toISOString()} at ${Math.round(f.occupancy * 100)}% of the context window (${f.reason ?? "policy"}, ${f.boundary})`,
  ].join("\n");
}

/** Shared canonical/scoped formatting. Worker-supplied engine facts never survive. */
export function handoffNoteBody(body: string): string {
  const cut = body.indexOf(FACTS_HEAD);
  return (cut >= 0 ? body.slice(0, cut) : body).trimEnd();
}
export function finalizedHandoffText(body: string, facts: HandoffFacts): string {
  return `${handoffNoteBody(body)}\n\n${engineFactsBlock(facts)}\n`;
}

/** Engine-owned scoped storage: implementations acknowledge only a durable publication.
 * No default path or private-repository reader is permitted. */
export interface ScopedHandoffNoteStore {
  read(scope: string): Promise<string | undefined>;
  persistDurable(scope: string, note: string): Promise<void>;
}

/** Required handoff persistence before the caller may clear its exact continuity owner. */
export async function finalizeScopedHandoffNote(store: ScopedHandoffNoteStore, scope: string, body: string, facts: HandoffFacts): Promise<boolean> {
  if (missingSections(handoffNoteBody(body)).length) return false;
  await store.persistDurable(scope, finalizedHandoffText(body, facts));
  return true;
}

/** The note's identity right now (file, mtime and size), or undefined when there is none. Taken BEFORE a
 *  handoff turn and compared after it: comparing the mtime with the wall clock is wrong, because file
 *  times come from a coarse kernel clock that can lag `Date.now()` by milliseconds. */
export function noteStamp(folder: string): string | undefined {
  try {
    const st = inspectNote(neoNotePath(folder));
    return st && `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

/** After a handoff: make sure HANDOFF.md was (re)written since `before` (its noteStamp when the
 *  handoff began) — else write `fallback()` — then append the engine facts, replacing an older facts
 *  block. Best-effort: never throws. */
export function finalizeHandoffNote(
  folder: string,
  facts: HandoffFacts,
  opts: { before: string | undefined; fallback: () => string },
): { written: boolean; missing: string[]; note?: string } {
  const path = neoNotePath(folder);
  try {
    const now = noteStamp(folder);
    const written = now !== undefined && now !== opts.before;
    const body = written ? readNoteFile(path) : opts.fallback();
    const note = handoffNoteBody(body);
    writeNeoNote(folder, finalizedHandoffText(note, facts));
    return { written, missing: missingSections(note), note };
  } catch {
    return { written: false, missing: [...HANDOFF_SECTIONS] };
  }
}

/** For a fresh start in `folder`: when a handoff is pending there, the note itself (capped at
 *  `handoffNoteMaxChars`) to put at the top of the first brief, and a `resumed` row recording that
 *  this session started from it. A pointer line is not enough — 8 of 47 measured sessions told to
 *  "Read HANDOFF.md first" never did (ADR-0021). undefined when nothing is pending. Never throws. */
export function handoffPreamble(
  folder: string,
  ledger: Pick<Ledger, "pendingHandoff" | "recordContextEvent">,
  cfg: Pick<ContextPolicyCfg, "handoffNoteMaxChars">,
  now: number,
  owns?: (event: NonNullable<ReturnType<Ledger["pendingHandoff"]>>) => boolean,
): { text: string; eventId: number } | undefined {
  try {
    const pending = ledger.pendingHandoff(folder);
    if (!pending || (owns && !owns(pending))) return undefined;
    const path = neoNotePath(folder);
    let note = inspectNote(path) ? readNoteFile(path).trim() : "(the handoff note is missing — check the git log)";
    if (note.length > cfg.handoffNoteMaxChars) note = `${note.slice(0, cfg.handoffNoteMaxChars)}\n\n(note truncated — read ${path} for the rest)`;
    const own = existsSync(join(folder, "HANDOFF.md"));
    const eventId = ledger.recordContextEvent(folder, "resumed", 0, now, { reason: pending.reason, boundary: "resume", detail: { handoffId: pending.id } });
    const text = handoffPreambleText(note, pending, own);
    return { text, eventId };
  } catch {
    return undefined;
  }
}

/** Shared continuity wording; private callers supply the project HANDOFF fact explicitly. */
function handoffPreambleText(note: string, pending: {reason?: string; occupancy: number}, projectHandoffExists: boolean): string {
  const own = projectHandoffExists
    ? "\n\nThe project also has its own HANDOFF.md. It belongs to the project, not to Neo: read it too, and keep it up to date as the project's rules say."
    : "";
  const why = `${pending.reason ?? "context policy"}, ${Math.round(pending.occupancy * 100)}%`;
  return `This session continues earlier work: Neo handed the previous session off (${why}). Its handoff note ` +
    "follows. It is your starting point — do not redo what it lists as done.\n\n" +
    `--- Neo's handoff note ---\n${note}\n--- end of handoff note ---${own}`;
}

/** No canonical ledger or filesystem fallback: a retry reads only its logical-root note. */
export async function scopedHandoffPreamble(store: ScopedHandoffNoteStore, scope: string, input: {
  maxChars: number; projectHandoffExists: boolean; reason?: string; occupancy: number;
}): Promise<string | undefined> {
  const body = await store.read(scope);
  if (body === undefined) return undefined;
  let note = body.trim();
  if (note.length > input.maxChars) note = `${note.slice(0, input.maxChars)}\n\n(note truncated)`;
  return handoffPreambleText(note, input, input.projectHandoffExists);
}

/** The longest a folder is held as "handing off": the handoff turn's own bound, twice. */
export function handoffHoldMs(cfg: Pick<ContextPolicyCfg, "handoffTimeoutMs">): number {
  // 0 = the handoff turn has no bound, so the hold has none either (never a 0 ms hold).
  return timerMs(cfg.handoffTimeoutMs > 0 ? 2 * cfg.handoffTimeoutMs : 0);
}

// One handoff per folder at a time (ADR-0021). A gate about to reuse or replace a folder's session
// first awaits the folder's in-flight handoff, so a settle-time handoff and an incoming message (or a
// dispatch end and the todo queue's next release) can never run two handoffs on one folder at once.
const handoffsInFlight = new Map<string, Promise<void>>();

// Folders whose handoff outlived its hold (a hung interrupt): its worker may still be alive and
// its resume id is not cleared yet. Until it settles, a gate must start fresh — never measure or
// hand off that session a second time.
const hungHandoffs = new Set<string>();

/** Register `p` as the folder's in-flight handoff (chained after any earlier one). It holds the folder
 *  for at most `maxMs`: a handoff whose worker never ends (a hung interrupt) must not wedge every
 *  later gate on the folder. */
export function trackHandoff(folder: string, p: Promise<unknown>, maxMs: number): void {
  const prev = handoffsInFlight.get(folder) ?? Promise.resolve();
  const bounded = (): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((res) => (timer = setTimeout(res, maxMs))).then(() => {
      hungHandoffs.add(folder);
      void p.then(
        () => hungHandoffs.delete(folder),
        () => hungHandoffs.delete(folder),
      );
    });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
  };
  const next: Promise<void> = prev.then(bounded).then(
    () => undefined,
    () => undefined, // a failed handoff still releases its waiters
  );
  handoffsInFlight.set(folder, next);
  void next.then(() => {
    if (handoffsInFlight.get(folder) === next) handoffsInFlight.delete(folder);
  });
}

/** True while a handoff of the folder is being waited on. */
export function handoffInFlight(folder: string): boolean {
  return handoffsInFlight.has(folder);
}

/** Resolves once the folder has no handoff in flight: `clear`, or `timed-out` when a handoff
 *  outlived its hold and has still not settled (start fresh — see hungHandoffs). Never rejects. */
export async function awaitHandoff(folder: string): Promise<"clear" | "timed-out"> {
  for (let p = handoffsInFlight.get(folder); p; p = handoffsInFlight.get(folder)) await p;
  return hungHandoffs.has(folder) ? "timed-out" : "clear";
}

// One `deferred` row per (session, boundary): a session sitting on uncommitted work settles many times.
// Bounded: the oldest key is forgotten past DEFERRED_SEEN_MAX (worst case, one repeated row).
const deferredSeen = new Set<string>();
const DEFERRED_SEEN_MAX = 1_000;

function stateOf(files: string[] | undefined): GitState {
  return files === undefined ? { kind: "unreadable" } : { kind: "repo", files };
}

/** "Never with uncommitted work" (ADR-0021): true when a handoff the policy wants must wait because
 *  the folder has uncommitted changes (HANDOFF.md aside) — except in the emergency band, which goes
 *  ahead anyway. A non-git folder never blocks a boundary. Records one `deferred` per session and
 *  boundary. Never throws; absolute checkpoints also defer when safety cannot be read. */
export function handoffDeferred(
  folder: string,
  decision: ContextDecision,
  ctx: {
    ledger: Pick<Ledger, "recordContextEvent">;
    boundary: ContextBoundary;
    occupancy: number;
    sessionId?: string;
    uncommitted?: (folder: string) => string[] | undefined;
  },
): boolean {
  try {
    if (decision.band === "emergency") return false;
    // ADR-0128: an injected reader that returns undefined is "unreadable"; the real one tells an unversioned
    // folder (nothing to lose) from git that did not answer (unknown: hold at the absolute checkpoint).
    const state: GitState = ctx.uncommitted ? stateOf(ctx.uncommitted(folder)) : gitState(folder);
    if (state.kind === "unreadable") return decision.reason === "absolute-checkpoint";
    if (state.kind === "unversioned") return false;
    const dirty = state.files;
    if (dirty.length === 0) return false;
    const key = `${folder}\0${ctx.sessionId ?? ""}\0${ctx.boundary}`;
    if (!deferredSeen.has(key)) {
      deferredSeen.add(key);
      if (deferredSeen.size > DEFERRED_SEEN_MAX) deferredSeen.delete(deferredSeen.values().next().value!);
      ctx.ledger.recordContextEvent(folder, "deferred", ctx.occupancy, undefined, {
        reason: decision.reason,
        boundary: ctx.boundary,
        sessionId: ctx.sessionId,
        detail: { uncommitted: dirty.length },
      });
    }
    return true;
  } catch {
    return decision.reason === "absolute-checkpoint";
  }
}

const REASON_TEXT: Record<ContextReason, (cfg: ContextPolicyCfg) => string> = {
  "absolute-checkpoint": (c) => `measured context reached the ${c.checkpointTokens} token checkpoint`,
  "expired-session": () => "the finished session's transcript is missing or cannot be measured",
  "context-downgrade": () => "the next worker has a smaller context limit",
  "model-change": () => "the next order requires a different model",
  emergency: (c) => `EMERGENCY — past ${pct(c.emergencyPct)}`,
  "above-sweet-spot": (c) => `above the ${pct(c.sweetSpotPct)} sweet spot`,
  heavy: (c) => `heavy — past ${pct(c.checkpointPct)}`,
  "projected-overflow": () => "the plan would overflow the window",
  "stale-resume": () => "idle past the prompt-cache lifetime",
  "max-turns": (c) => `${c.maxTurns}+ model calls`,
  "max-age": () => "session too old",
};
const BOUNDARY_TEXT: Record<ContextBoundary, string> = { resume: "before resuming", settled: "task done", checkpoint: "at a safe checkpoint" };
const pct = (r: number) => `${Math.round(r * 100)}%`;

/** One operator line for a context reset: what, how full, why, where. */
/** What happens after a handoff at the "task done" boundary (ADR-0029), decided from facts only. */
export type HandoffNext =
  | { kind: "continue" }
  | { kind: "blocked"; decision: { id: string; question: string } }
  /** Waiting on a plan card: its Execute tap queues the work itself (ADR-0019), so nothing is parked. */
  | { kind: "plan"; decision: { id: string; question: string } }
  | { kind: "idle" };

/** A "Next steps" line that names no work: empty, a dash, or one that starts with none / nothing / n/a. */
const NO_WORK_RE =
  /^(?:(?:none|nothing|n\/a|not applicable|done|complete|completed|finished|all done|task complete)\b.*|no (?:further|next|more|remaining|open|pending|outstanding|action|work)\b.*|[—–-]*)$/i;
/** A "Next steps" line without its list marker, checkbox and markdown emphasis. */
const bare = (l: string) => l.trim().replace(/^(\d+[.)]|[-*•])\s+/, "").replace(/^\[[ xX]\]\s*/, "").replace(/[*_()[\]`]/g, "").trim();

/** A "Next steps" line that waits for the operator, not for the engine: it is conditional on the operator or says
 *  to ask first. Queueing a continuation for it only spins (bug 2026-11-13: four copies of a finished brief). */
const OPERATOR_GATED_RE = /\bonly if (?:the )?(?:operator|neo|asked|requested|needed)|\bif the operator\b|\b(?:ask|wait for|waiting for|confirm with) (?:the )?operator\b|\boutside (?:this|the) (?:brief|task|order)\b/i;

/** The lines of the note's "Next steps" section, bare; undefined when the note has none. */
function nextStepLines(note: string): string[] | undefined {
  const lines = note.split("\n");
  const at = lines.findIndex((l) => /^#{2,4}\s+(?:\d+[.)]\s*)?next steps\b/i.test(l.trim()));
  if (at < 0) return undefined;
  const section: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,4}\s/.test(l.trim())) break;
    section.push(bare(l));
  }
  return section;
}

/** A stable fingerprint of the note's work lines (letters only, lower case). A continuation whose note has the same
 *  fingerprint as the note it started from made no progress: the engine stops the chain (bug 2026-11-13). */
export function nextStepsKey(note: string): string {
  return (nextStepLines(note) ?? [])
    .filter((l) => l && !NO_WORK_RE.test(l) && !OPERATOR_GATED_RE.test(l))
    .map((l) => l.toLowerCase().replace(/[^\p{L}]+/gu, " ").trim())
    .join("|");
}

/** Blocked beats more work (never spin on an open question); more work = the note's Next steps list
 *  something the engine can start; otherwise idle. `openDecisions`: the decisions THIS run raised that are still open. */
export function nextAfterHandoff(p: { note: string; openDecisions: Array<{ id: string; question: string; plan?: boolean }> }): HandoffNext {
  const ask = p.openDecisions.find((d) => !d.plan);
  if (ask) return { kind: "blocked", decision: { id: ask.id, question: ask.question } };
  const plan = p.openDecisions.find((d) => d.plan);
  if (plan) return { kind: "plan", decision: { id: plan.id, question: plan.question } };
  const section = nextStepLines(p.note);
  if (!section) return { kind: "idle" };
  return section.some((l) => l && !NO_WORK_RE.test(l) && !OPERATOR_GATED_RE.test(l)) ? { kind: "continue" } : { kind: "idle" };
}

export function describeContextReset(
  kind: "handoff" | "clear",
  occupancy: number,
  cfg: ContextPolicyCfg,
  reason?: ContextReason,
  boundary?: ContextBoundary,
  next?: string,
): string {
  const why = [reason ? REASON_TEXT[reason](cfg) : undefined, boundary ? BOUNDARY_TEXT[boundary] : undefined].filter(Boolean).join(", ");
  return kind === "clear"
    ? `⚠️ emergency context clear at ${pct(occupancy)}${why ? ` (${why})` : ""} — no handoff note; the next session starts cold`
    : `🔁 context handoff at ${pct(occupancy)}${why ? ` (${why})` : ""} — ${next ?? "your next message starts a fresh session from Neo's note"}`;
}

/** Where durable facts go (ADR-0100 §9.1): the handoff turn and the reload wrap-up both carry this line, in front of
 *  the handoff note's prompt. Auto-memory notes of the project are the one place for facts; the state of the work
 *  goes in the note; a rule goes to CLAUDE.md or `.claude/rules/` only through the operator. */
export const FACTS_LINE =
  "Before the handoff note: save durable facts you learned as auto-memory notes of this project — never another " +
  "project's, never a secret. The state of the work goes in the handoff note. A rule goes to CLAUDE.md or " +
  "`.claude/rules/` only through the operator.";

/** How a worker writes its WIP note at a wrap-up (stall limit or reload). A WIP.md may already hold an earlier
 *  run's resume state and is often untracked, so a blind overwrite loses it for good (operator, 2026-11-13). */
export const WIP_NOTE_LINE =
  "Commit any green work and write a brief WIP note (plan doc or WIP.md) so a follow-up run can resume. " +
  "If the note already exists, read it first and append a new dated section under it; never replace or " +
  "overwrite its content (drop an item only when you verified it is done).";

/** A short, DETERMINISTIC state-of-work note (no worker/AI) for HANDOFF.md, written when a quiet
 *  session is idle-closed — so the next run knows where it left off even when no context-boundary
 *  handoff (the richer, worker-written HANDOFF_PROMPT above) fired. Reuses the SAME single HANDOFF.md
 *  file that the fresh-start path already tells a worker to "Read first" (pipeline.startSession) and
 *  that the dispatch preamble surfaces as a root-level .md — so it's discoverable with no extra wiring. */
export function idleStateNote(session: SessionInfo, now: number, cause = "this session was idle-closed"): string {
  const activity = session.activity?.label;
  return [
    `# HANDOFF — ${session.name}`,
    "",
    `_Auto-written by Neo when ${cause} (a deterministic engine note, not a`,
    "worker turn). It records where the session left off so the next run can pick up; it is",
    "overwritten each time the session is closed._",
    "",
    `- Folder: ${session.order.folder}`,
    `- Opening brief: ${session.order.task || "(none)"}`,
    `- Last activity: ${activity || "(unknown)"}`,
    `- Idle-closed at: ${new Date(now).toISOString()}`,
    "",
    "## Outstanding",
    "The session went quiet and was closed to free the subscription pool. If work was mid-flight,",
    "re-read this and continue from the last activity above; otherwise treat the opening brief as done.",
  ].join("\n");
}

export interface WriteNoteOpts {
  now?: () => number;
  /** Injectable writer (tests). The default replaces a regular note atomically. */
  write?: (path: string, content: string) => void;
}

/** Best-effort: write idleStateNote as Neo's note for the folder (outside the repo, ADR-0029). NEVER
 *  throws — a failed note must not break the idle-close sweep. */
export function writeIdleStateNote(session: SessionInfo, opts: WriteNoteOpts = {}): void {
  const now = opts.now ?? (() => Date.now());
  const save = opts.write ?? writeNoteFile;
  try {
    save(neoNotePath(session.order.folder), idleStateNote(session, now()));
  } catch {
    // best-effort — idle-close must proceed regardless
  }
}

export interface HandoffDeps {
  /** Durable owner of a queued dispatch note, checked again before it is read. */
  dispatchOrderId?: string;
  /** Required policy changes preserve the old ID unless a complete worker note was obtained. */
  requireContinuity?: boolean;
  /** The old session is idle at a todo start: no later boundary will come, so a dirty tree must not defer
   *  this handoff for ever (ADR-0021 amendment, 2026-11-18). Git must still be readable; the note lists the files. */
  allowUncommitted?: boolean;
  registry: Registry;
  ledger: Ledger;
  /** Preferred seam: a live, interruptible run (so a timed-out handoff can be aborted instead
   *  of abandoned as an unbounded background worker on the folder). */
  start?: typeof startOrder;
  /** Legacy single-shot seam (still accepted for old callers/tests) — wrapped so it can still
   *  be raced against the timeout, but it has no interrupt handle (best-effort no-op). */
  run?: typeof runOrder;
  now?: () => number;
  /** Path-profile RunDeps (model/effort/skills/env) for this handoff turn, e.g.
   *  `profileDeps(cfg, "handoff")`. Merged over the fixed resume/effort base below. */
  runDeps?: RunDeps;
  /** The policy decision that called this handoff (its reason + band are recorded and reported). */
  decision?: ContextDecision;
  /** Where the decision was taken (ADR-0021). */
  boundary?: ContextBoundary;
  /** Tell the operator (the caller binds chat + project). `"alert"` for an emergency. */
  notify?: (text: string, priority?: "alert") => void;
  /** Test seam: git facts for the note (default: gitFacts). */
  facts?: (folder: string) => ReturnType<typeof gitFacts>;
  /** What happens next, given the finished note (ADR-0029): the caller acts on it (queues a
   *  continuation, parks one on a decision) and returns the notice's tail ("continuing as #12"). */
  next?: (note: string) => string | undefined;
  /** The work class of the session being handed off, for the run's spend label (spec §4.5). Default `interactive`. */
  workClass?: WorkClass;
}

/** The journal reader `measureContext` takes, over a ledger: the session's newest context reading, or undefined. */
export function journalFacts(ledger: Pick<Ledger, "sessionFacts">): (sessionId: string) => ContextFacts | undefined {
  return (sid) => {
    const f = ledger.sessionFacts?.(sid);
    return f ? { ...(f.contextTokens !== undefined ? { contextTokens: f.contextTokens } : {}), ...(f.model ? { model: f.model } : {}), responses: f.apiCalls, firstAt: f.firstAt, lastAt: f.lastAt } : undefined;
  };
}

/** True only when git did not answer for the folder (ADR-0128, AC6: no repo and a failed read both count). A folder git
 *  ignores is `unversioned`: nothing to lose, so it is not unreadable. A dirty repo is not unreadable either; the
 *  caller's `handoffDeferred` decides that. The one check the absolute-checkpoint holds share. */
export function gitUnreadable(folder: string): boolean {
  return gitState(folder).kind === "unreadable";
}

/** Whether an absolute-checkpoint handoff must wait. An idle session at a todo start (`allowUncommitted`) needs only a
 *  readable git tree; otherwise ADR-0021 rule 4 defers it on uncommitted work. */
export function absoluteHeld(folder: string, deps: HandoffDeps, occupancy: number, sessionId: string | undefined): boolean {
  if (deps.allowUncommitted) return gitUnreadable(folder);
  return handoffDeferred(folder, deps.decision!, { ledger: deps.ledger, boundary: deps.boundary ?? "resume", occupancy, ...(sessionId ? { sessionId } : {}) });
}

/** Run the handoff turn against the fat session (bounded), then ALWAYS complete the handoff (see
 *  completeHandoff). If the turn doesn't finish within `cfg.handoffTimeoutMs`, it is INTERRUPTED (not
 *  abandoned) — an abandoned handoff would leave an unbounded worker running on the folder, which
 *  could race with a subsequent fresh session on the same folder. Tracked as the folder's in-flight
 *  handoff for its whole length (awaitHandoff). */
export async function runHandoff(session: SessionInfo, cfg: ContextPolicyCfg, deps: HandoffDeps): Promise<void> {
  if (deps.decision?.reason === "absolute-checkpoint") {
    if (!sessionWorkerSelection(deps.ledger, session.sdkSessionId) || absoluteHeld(session.order.folder, deps, 0, session.sdkSessionId)) return;
    deps = { ...deps, requireContinuity: true };
  }
  const work = handoffTurnThenComplete(session, cfg, deps);
  trackHandoff(session.order.folder, work, handoffHoldMs(cfg));
  const done = await work;
  // A required handoff that wrote no note leaves the old session as it was. Record that, so the next
  // attempt can see it and the queue does not repeat the same failing turn for ever.
  if (!done && deps.requireContinuity && session.sdkSessionId) {
    try { deps.ledger.recordContextEvent(session.order.folder, "handoff-failed", 0, (deps.now ?? (() => Date.now()))(), { sessionId: session.sdkSessionId, ...(deps.decision?.reason ? { reason: deps.decision.reason } : {}) }); } catch {}
    console.log(`  handoff   -> FAILED in ${session.order.folder}: session ${session.sdkSessionId.slice(0, 8)} wrote no complete note (${deps.decision?.reason ?? "policy"})`);
  }
}

const DEFAULT_HANDOFF_FAILURE_LIMIT = 2;
const DEFAULT_HANDOFF_FAILURE_WINDOW_MS = 1_800_000;

/** Whether more handoffs of `sessionId` must wait: it failed `handoffFailureLimit` times within the window and
 *  no `todo retry` (a `handoff-failed-reset` row) came after. Reads only the ledger, so it survives a restart. */
export function handoffFailureBlock(
  ledger: Pick<Ledger, "listContextEvents">,
  folder: string,
  sessionId: string,
  cfg: Pick<ContextPolicyCfg, "handoffFailureLimit" | "handoffFailureWindowMs">,
  nowMs: number,
): { blocked: boolean; failures: number; lastAt?: number; windowMs: number } {
  const limit = cfg.handoffFailureLimit ?? DEFAULT_HANDOFF_FAILURE_LIMIT;
  const windowMs = cfg.handoffFailureWindowMs ?? DEFAULT_HANDOFF_FAILURE_WINDOW_MS;
  const rows = ledger.listContextEvents({ folder, limit: 200 }); // newest first
  let failures = 0; let lastAt: number | undefined;
  for (const r of rows) {
    if (r.at < nowMs - windowMs) break;
    if (r.verdict === "handoff-failed-reset") break;
    if (r.verdict === "handoff-failed" && r.sessionId === sessionId) { failures++; lastAt ??= r.at; }
  }
  return { blocked: limit > 0 && failures >= limit, failures, ...(lastAt !== undefined ? { lastAt } : {}), windowMs };
}

const ENGINE_NOTE_MARK = "_This note was written by Neo, not by the worker";
const ENGINE_NOTE_TAIL = 3;
const ENGINE_NOTE_MSG_CHARS = 1500;

/** The last assistant texts of a session transcript, oldest first. Empty when unreadable. */
function lastAssistantTexts(folder: string, sessionId: string, n: number, projectsDir: string): string[] {
  const path = sessionTranscriptPath(folder, sessionId, projectsDir);
  if (!path) return [];
  return transcriptTail(path, n, line => {
    if (!line.includes('"assistant"') && !line.includes("\\u")) return undefined;
    try {
      const j = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
      if (j?.type !== "assistant" || !Array.isArray(j.message?.content)) return undefined;
      const text = j.message.content.filter(c => c?.type === "text" && typeof c.text === "string" && c.text)
        .map(c => c.text).join("\n").trim();
      if (text) return text.length > ENGINE_NOTE_MSG_CHARS ? `${text.slice(0, ENGINE_NOTE_MSG_CHARS)} …` : text;
    } catch { /* skip a malformed record and look for the preceding message */ }
    return undefined;
  });
}

export type EngineNoteCause = "write-failed" | "transcript-missing" | "transcript-unreadable";

/** D9 (operator, 2026-11-19): the handoff note Neo writes itself after the old session failed to write one
 *  `failures` times, so a handoff never holds a queue for ever. A complete saved note is kept (marked); otherwise
 *  the note is built from the open order and the session's last messages. The engine facts block is added later
 *  by finalizeHandoffNote, as for every note. */
export function engineHandoffNote(
  folder: string,
  sessionId: string | undefined,
  o: { task?: string; failures: number; saved: string | undefined; projectsDir?: string; cause: EngineNoteCause },
): string {
  const lost = o.cause === "write-failed" ? undefined : o.cause === "transcript-missing" ? "is missing" : "cannot be measured";
  const mark = lost
    ? `${ENGINE_NOTE_MARK} because the finished session's transcript ${lost}._`
    : `${ENGINE_NOTE_MARK}: the session failed to write one ${o.failures} times._`;
  if (o.saved && missingSections(handoffNoteBody(o.saved)).length === 0) {
    return `${mark} It keeps the last complete note the worker saved; check it against the engine facts below.\n\n${handoffNoteBody(o.saved)}`;
  }
  // A transcript that is missing or refused is never read into the note.
  const said = !lost && sessionId ? lastAssistantTexts(folder, sessionId, ENGINE_NOTE_TAIL, o.projectsDir ?? join(homedir(), ".claude", "projects")) : [];
  return [
    mark,
    "",
    "## Goal",
    o.task?.trim() || "(the earlier order's brief is not known; see Done)",
    "",
    "## Done",
    said.length ? "Not confirmed by the worker. Its last messages:\n\n" + said.map((t) => t.split("\n").map((l) => `> ${l}`).join("\n")).join("\n\n") : "Not known: the transcript could not be read.",
    "",
    "## Next steps",
    `1. ${said.length ? "Read the last messages above, " : "Check "}\`git log -5\` and \`git status\`.\n2. Continue the open todo from there; do not repeat finished steps.`,
    "",
    "## Branch / commit",
    "See the engine facts below.",
    "",
    "## Open decisions",
    "Not known; check the project notes and open questions.",
    "",
    "## Gotchas",
    lost ? "All recorded orders in this session have ended; some may have failed or been stopped, and Neo does not know what they finished. Verify the current tree before continuing." :
    `The old session could not write its own note (${o.failures} tries), so this note is less certain than usual.`,
  ].join("\n");
}

/** Recover a finished session that no worker can hand off: its transcript is missing, or cannot be
 *  measured (ADR-0141, ADR-0167). Require an accessible transcript store, ended operator orders and an
 *  idle session. The old session is never resumed and its launch size is never guessed. */
export function recoverExpiredSession(
  folder: string, chatId: number, sessionId: string, existing: SessionInfo | undefined,
  cfg: ContextPolicyCfg, deps: Pick<HandoffDeps, "ledger" | "registry" | "notify">,
): boolean {
  const { ledger, registry } = deps;
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || folder.length > 200 ||
      ledger.getMeta(`worker-context-launch:${sessionId}`) || ledger.pendingHandoff(folder)) return false;
  if (existing && (existing.status === "running" || existing.blockedOn || existing.customerDriven ||
      existing.sdkSessionId !== sessionId || existing.order.chatId !== chatId)) return false;
  if (registry.list().some(s => s.order.folder === folder && s.status === "running")) return false;
  const siblings = registry.list().filter(s => s.order.folder === folder && s.order.chatId === chatId);
  if (siblings.some(s => s.blockedOn || s.customerDriven)) return false;
  if (ledger.lastSessionFor(folder, chatId, "subscription") !== sessionId || !ledger.endedResumes(folder, chatId)) return false;
  const projects = join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "projects");
  if (!statSync(projects).isDirectory()) return false;
  const cause = lostTranscript(folder, sessionId, projects);
  if (!cause) return false;
  if (gitUnreadable(folder)) return false;
  const session: SessionInfo = existing ?? {
    id: "", name: "", sdkSessionId: sessionId, status: "idle", startedAt: 0, lastActivityAt: 0,
    order: { id: "", source: "neo", folder, task: "", chatId, createdAt: 0 },
  };
  const done = engineWrittenHandoff(session, cfg, {
    ...deps, boundary: "resume", decision: { verdict: "handoff", band: "healthy", reason: "expired-session" },
  }, 0, cause);
  // Every ledger ID is retired; no idle session in this chat may still hold an older one.
  if (done) for (const s of siblings) if (s.sdkProvider !== "codex" && s.sdkSessionId) registry.setSdkSessionId(s.id, "");
  return done;
}

/** Why the transcript cannot serve a handoff; undefined when it can, or when the store gives no clear answer. */
function lostTranscript(folder: string, sessionId: string, projectsDir: string): EngineNoteCause | undefined {
  try {
    lstatSync(join(projectsDir, encodeCwd(folder), `${sessionId}.jsonl`));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "transcript-missing" : undefined;
  }
  // Zero usage records covers an empty, malformed or refused (not a regular file) transcript.
  return sessionContext(folder, sessionId, { projectsDir }).turns === 0 ? "transcript-unreadable" : undefined;
}

/** Hand off with the engine's own note (D9). True when the handoff completed, as `completeHandoff` reports it. */
export function engineWrittenHandoff(
  session: SessionInfo, cfg: ContextPolicyCfg, deps: HandoffDeps, failures: number, cause: EngineNoteCause = "write-failed",
): boolean {
  const folder = session.order.folder;
  const saved = deps.dispatchOrderId ? undefined : nodeNoteFs.read(neoNotePath(folder));
  const reply = engineHandoffNote(folder, session.sdkSessionId, { task: session.order.task, failures, saved, cause });
  return completeHandoff(session, cfg, { ...deps, requireContinuity: true }, { before: noteStamp(folder), occupancy: 0, reply, writtenBy: "engine" });
}

/** A required handoff accepts only a note this turn wrote. A worker that finds its complete note already saved may
 *  rightly write nothing ("nothing has changed"), and then every try fails (prod-ops #1435, 2026-11-19). So the old
 *  note moves to `<note>.prev` first: the worker reads it there and must write a fresh one. `settle` keeps the new
 *  note on success and puts the old one back on failure. */
function setNoteAside(folder: string): { prev?: string; settle: (ok: boolean) => void } {
  const path = neoNotePath(folder);
  const prev = `${path}.prev`;
  try {
    if (!inspectNote(path)) return { settle: () => {} };
    renameSync(path, prev);
  } catch {
    return { settle: () => {} };
  }
  return {
    prev,
    settle: (ok) => {
      try {
        if (ok) rmSync(prev, { force: true });
        else renameSync(prev, path);
      } catch {}
    },
  };
}

async function handoffTurnThenComplete(session: SessionInfo, cfg: ContextPolicyCfg, deps: HandoffDeps): Promise<boolean> {
  try { inspectNote(neoNotePath(session.order.folder)); } catch { return false; }
  const aside = deps.requireContinuity ? setNoteAside(session.order.folder) : { settle: () => {} };
  let ok = false;
  try {
    ok = await handoffTurn(session, cfg, deps, aside.prev);
    return ok;
  } finally {
    aside.settle(ok);
  }
}

async function handoffTurn(session: SessionInfo, cfg: ContextPolicyCfg, deps: HandoffDeps, prevNote: string | undefined): Promise<boolean> {
  const now = deps.now ?? (() => Date.now());
  const sig = measureContext(session.order.folder, session.sdkSessionId, { facts: journalFacts(deps.ledger), windowTokensByModel: contextWindows(deps.ledger, cfg.windowTokensByModel, session.sdkSessionId), now });
  const before = noteStamp(session.order.folder);
  const prevLine = prevNote && !deps.dispatchOrderId
    ? `\n\nYour previous note is at ${prevNote}; read it if it helps. Write the file again in full even if nothing changed: Neo accepts only a note written in this turn.`
    : "";
  const directReply = deps.requireContinuity && deps.boundary === "resume";
  const prompt = directReply
    ? RESUME_NOTE_PROMPT
    : handoffPrompt(session.order.folder) + prevLine;
  const order: Order = {
    id: crypto.randomUUID(),
    source: "neo",
    folder: session.order.folder,
    // A guarded turn is denied every instruction/memory write (ADR-0094): it must not be asked to save memory.
    task: deps.runDeps?.instructionFiles ? prompt : FACTS_LINE + "\n\n" + prompt,
    chatId: session.order.chatId,
    createdAt: now(),
  };
  const start = deps.start ?? (deps.run ? wrapRunAsStart(deps.run) : startOrder);
  const sink = instructionEventSink(deps.ledger, { orderId: order.id, folder: order.folder });
  let reply: string | undefined; // the turn's final text: the note, when the worker could not write the file
  // startOrder keeps its input open for follow-ups. A handoff has just one brief.
  // Wait for settlement (including background work), then close input and still
  // await done for the final reply and instruction checks. A result alone is too early.
  let run: ReturnType<typeof startOrder> | undefined;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onSettled = () => {
    if (settled) return;
    settled = true;
    run?.close();
  };
  try {
    run = start(
      order,
      { onMessage: () => {}, onEscalation: async () => "deny", onSettled, ...(sink ? { onEvent: sink } : {}) },
      {
        resume: session.sdkSessionId || undefined,
        // The handoff's own spend, under the session's class (spec §4.5). A caller that labelled the run keeps its label.
        spend: { labels: { source: "handoff", workClass: deps.workClass ?? "interactive", folder: order.folder, ...(session.order.id ? { orderId: session.order.id } : {}) } },
        ...deps.runDeps,
        ...handoffContextDeps(deps.ledger, session.sdkSessionId),
        restrictedWorkerNetwork: deps.runDeps?.restrictedWorkerNetwork === true || session.customerDriven === true || session.lane?.customer === true || session.order.source === "customer",
      },
    );
    if (settled) run.close(); // settlement may be synchronous during start()
    const timeout = new Promise<"timeout">((res) => {
      timer = startLimitTimer(cfg.handoffTimeoutMs, () => res("timeout")); // 0 = no limit, no timer
    });
    const result = await Promise.race([run.done, timeout]);
    if (result === "timeout") {
      settled = true;
      await run.interrupt();
    } else if (result.ok && !result.apiError && result.instructionObservation !== "unavailable") {
      // Failed SDK results also have a summary. Error text is never a note,
      // even if it quotes the entire template from the request.
      if (!directReply || answeredResumeNote(result.summary)) reply = result.summary;
    }
  } catch {
    // completing the handoff below is the point; a failed handoff turn must not prevent it
  } finally {
    settled = true;
    clearTimeout(timer);
  }
  if (deps.requireContinuity) {
    const written = noteStamp(session.order.folder) !== undefined && noteStamp(session.order.folder) !== before;
    let complete = false;
    try { complete = written && missingSections(readNoteFile(neoNotePath(session.order.folder))).length === 0; } catch {}
    if (!complete && !(reply && missingSections(reply).length === 0)) return false;
  }
  return completeHandoff(session, cfg, deps, { before, occupancy: sig.occupancy, reply });
}

/** The end of every handoff, with or without a handoff turn (a safe checkpoint's worker already
 *  wrote its note): make the note complete (fallback + engine facts), forget the session's resume
 *  id, record the handoff with its reason, and tell the operator — an emergency as an alert.
 *  Never throws. */
export function completeHandoff(
  session: SessionInfo,
  cfg: ContextPolicyCfg,
  deps: Pick<HandoffDeps, "registry" | "ledger" | "now" | "decision" | "boundary" | "notify" | "facts" | "next" | "requireContinuity" | "dispatchOrderId" | "runDeps">,
  opts: { before: string | undefined; occupancy: number; reply?: string; writtenBy?: "engine" },
): boolean {
  const now = deps.now ?? (() => Date.now());
  const folder = session.order.folder;
  const boundary = deps.boundary ?? "resume";
  const reason = deps.decision?.reason;
  const sessionId = session.sdkSessionId || undefined; // read before the reset below clears the entry
  const strict = deps.requireContinuity === true || reason === "absolute-checkpoint";
  if (reason === "absolute-checkpoint" && absoluteHeld(folder, deps, opts.occupancy, sessionId)) return false;
  if (strict) {
    let valid = false;
    try {
      const stamp = noteStamp(folder);
      valid = stamp !== undefined && stamp !== opts.before && missingSections(readNoteFile(neoNotePath(folder))).length === 0;
    } catch {}
    if (!valid && !(opts.reply && missingSections(opts.reply).length === 0)) return false;
  }
  let detail: Record<string, unknown> = {};
  let noteText = "";
  try {
    const git = (deps.facts ?? gitFacts)(folder);
    const note = finalizeHandoffNote(
      folder,
      { ...git, ...withNotLive(folder), occupancy: opts.occupancy, at: now(), boundary, reason },
      {
        before: opts.before,
        // If a write is denied, a reply containing the note itself wins.
        fallback: () => (opts.reply && missingSections(opts.reply).length < HANDOFF_SECTIONS.length ? opts.reply.trim() : idleStateNote(session, now(), "the handoff turn wrote no note")),
      },
    );
    // A required transition may clear its only resume ID only after a complete note is
    // persisted at the canonical path. A valid in-memory reply alone is insufficient.
    if (strict && (note.note === undefined || note.missing.length > 0 || missingSections(readNoteFile(neoNotePath(folder))).length > 0)) return false;
    noteText = note.note ?? "";
    const { note: _text, ...rest } = note;
    detail = { ...rest, branch: git.branch, head: git.head, uncommitted: git.uncommitted?.length, ...(opts.writtenBy ? { writtenBy: opts.writtenBy } : {}) };
  } catch {
    if (strict) return false;
    // Ordinary historical handoffs keep their best-effort reset contract.
  }
  if (deps.dispatchOrderId && noteText) {
    detail.dispatchOrderId = deps.dispatchOrderId;
    detail.provider = deps.runDeps?.provider ?? "subscription";
    detail.claudeBilling = deps.runDeps?.claudeAuth?.mode;
    detail.noteStamp = noteStamp(folder);
  }
  const record = () => deps.ledger.recordContextEvent(folder, "handoff", opts.occupancy, now(), { reason, boundary, sessionId, detail });
  if (reason === "expired-session") {
    if (!sessionId || !strict || opts.writtenBy !== "engine") return false;
    deps.ledger.transaction(() => {
      deps.ledger.retireEndedResumes(folder, session.order.chatId);
      record();
    });
    deps.registry.setSdkSessionId(session.id, "");
  } else {
    try {
      deps.registry.setSdkSessionId(session.id, "");
      deps.ledger.clearSessionsFor(folder);
      record();
    } catch {
      // Ordinary historical handoffs keep their best-effort bookkeeping.
    }
  }
  // Decided AFTER the reset above, so a continuation it queues starts a fresh session from the note.
  let tail: string | undefined;
  try {
    tail = deps.next?.(noteText);
  } catch {
    tail = undefined; // the notice still goes out, with the plain tail
  }
  try {
    deps.notify?.(describeContextReset("handoff", opts.occupancy, cfg, reason, boundary, tail), deps.decision?.band === "emergency" ? "alert" : undefined);
  } catch {
    // a failed notice never undoes the handoff
  }
  return true;
}

/** Adapt a legacy single-shot `runOrder`-shaped function into the `startOrder` SessionRun shape,
 *  so old `run:` test seams keep working while the main path prefers the interruptible `start`. */
function wrapRunAsStart(run: typeof runOrder): typeof startOrder {
  return (order, handlers, runDeps) => {
    const done: Promise<RunResult> = run(order, handlers, runDeps);
    return {
      followUp: () => {},
      close: () => {}, // a single-shot run has no input queue
      interrupt: async () => {
        // best-effort — the legacy single-shot seam has no real interrupt handle
      },
      queued: () => 0,
      active: () => false,
      done,
    } as unknown as ReturnType<typeof startOrder>;
  };
}
