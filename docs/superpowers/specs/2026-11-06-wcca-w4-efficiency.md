# W4 "Efficiency" — design spec (ADR-0090, ADR-0091)

**Source.** The approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W4, tasks 4.1–4.7,
review focus 10, the metrics). The roadmap `docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (§3.1, step
19, decision D5 = a).

**ADRs** (both proposed):
- `docs/adr/0090-spend-is-booked-per-result-against-the-session-total-in-the-ledger.md`
- `docs/adr/0091-the-standing-rules-ride-in-the-cached-system-prompt-and-the-brief-carries-the-order.md`

**Plan:** `docs/superpowers/plans/2026-11-06-wcca-w4.md`.

**Terms:** §21 lists the new terms for `CONTEXT.md`. This design does not edit `CONTEXT.md`; task T26 adds them.

W4 builds on and reuses:
- W0: `runCommand`, tokens on results, the `rate_limit_sample` events, `tools/metrics-snapshot.ts`.
- W1: claims, verdicts, `verify()`, the verify hub, tokens per verified-solved task.
- W2: loop gates, script-only loops, `loop_runs`, judge tokens.
- #1194: `src/engine/limits.ts`, where every limit is config and "0 = no limit".

**When it is built.** All four conditions must hold first:
1. The W1 observe week on Neo has started (roadmap step 12; step 19 says W4 comes after it). There are two reasons:
   - The replay cohort needs todos with recorded verdicts.
   - W4 changes the token numbers that the week reads. The build changes nothing that runs. W4 goes live only at a
     reload the operator chooses, after the week. The corrected view (§4.8) lets the week's numbers be read without
     double counts anyway.
2. #1194 is committed (`limits.ts`, `workerShell`, the stall abort off by default, the new stay-alive text). W4 keeps
   its texts, defaults and tests unchanged.
3. The W7 foundation has landed or been dropped. On 2026-11-07 it was uncommitted and held ledger v22. W4 touches some
   of the same files (`dispatch.ts`, `context-policy.ts`, `consult.ts`, `config.ts`, `daemon.ts`, `history/*`). W4
   takes the next free ledger version (v23 today).
4. `bunx tsc --noEmit` and `bun test` are green on `dev`.

**Operator decisions:** two, each with a recommendation (§0.2). The build does not wait for them: both switches are
built and stay off.

**Publication hold** (ADR-0081): nothing in W4 pushes, merges, pulls or runs CI. The replay cohort works only in local
worktrees.

## 0. Goal, and what stays the same

W4 makes Neo spend its subscription windows on work, and shows where they go. When it is live:
- **Spend is booked once.** Every SDK result is booked once, as tokens, to the session, the run and the work class that
  spent it. Today's double counts end: resumed sessions, consult forks, loop iterations, repeated transcript lines and
  Codex cached input.
- **Spend is visible.** The window budget survives a new engine process. `/usage` and the console show Neo's spend in
  each limit window, split interactive/background and by source, beside the window share Anthropic reports. An
  optional window guard holds background work near the limit.
- **The rules can be cached.** Behind a switch, the standing rules ride in the cached system prompt instead of every
  brief. One ceilings file ends the brief-length fights.
- **Context comes from the SDK.** The context reading comes from the stream and the SDK, not from transcript files. A
  transcript is archived before compaction, so the CLI may trim it.
- **Helper agents** get configurable caps (none by default), one return contract and a cache-lifetime knob.
- **Docs.** A zero-token docs audit raises housekeeping items. The docs sweep wakes a model only on days with commits.
- **SDK facts.** Live probes answer the open SDK questions before the build relies on them.
- **Replay.** A replay cohort runs past todos again under the current harness and compares verdict, tokens,
  interventions and time.

**Defaults keep today's behaviour,** with eight deliberate exceptions (1 to 4 correct a measurement; 5 to 8 were forced by the build and are on by default):
1. Spend is booked in the journal, and the meter reads it (ADR-0090). A resumed run no longer counts twice, and a new
   engine process keeps the window. `budgetWindowUsd` keeps its meaning.
2. `RunResult.tokens` and `RunResult.costUsd` are the run's own spend. Every reader gets corrected numbers with no
   change of meaning.
3. Transcript readers count each response once. `contextPolicy.maxTurns` drops from 200 to 100 so the rule fires at
   about the same point: it counted transcript lines, about two per response.
4. The checkpoint watch reads the main session only. Today it also reads the context of helper agents.
5. The return contract (§7.3) is added to the planner, implementer, backend and frontend prompts with no switch.
6. The `docs-sweep` built-in has the `docs-changed` gate (§8.3) with no switch: it skips a day with no commits.
7. Context readings are journal-first: the spend book's session facts answer before the transcript is read (the
   transcript stays the fallback). The reading is the same fact, from a cheaper source.
8. The rate-limit sampler also samples at once on every status or reset change, besides the `rateLimitSampleEveryMs` interval (§0.1, W0.7).

The meter's `note` is removed (§4.6, A.12), so the tests that called `meter.note(...)` were edited to book through the
journal instead. Those test edits are part of the change, not a loosening of what they check.

Every other new behaviour is a switch, off by default: `briefs.carrier`, `spend.windowGuard`, `context.live`,
`context.compactFacts`, `transcripts.archive.enabled`, `transcripts.localGc` and `replay.enabled`. The helper-agent
caps are unset.

### 0.1 Where the code disagrees with the plan's wording (re-mapped here)

| The plan says | The code has | This spec does |
|---|---|---|
| 4.1 window rows keyed by SDK session id; "a resumed result **replaces** its row" | Results are running totals per `query()`. A resumed or forked query starts from the saved totals (SDK 0.3.316). The meter adds each run's total; loops add each iteration's total | A spend journal: one entry per result, holding the change from the session's booked total (ADR-0090). Replacing a row would put a whole session's spend at its last moment |
| 4.1 "`loop-runner.ts` adds judge tokens" | W2 (2.0.5) did it | Iteration tokens become the run's own spend (they grew with the square of the iterations); judge runs are labelled |
| 4.1 "`usage.ts` exposes window share" | `usage.ts` walks transcripts and keeps samples in memory. Transcripts repeat one response's usage once per block (about 2×) | Window share = the samples (persisted, read at boot). Spend shares come from the journal. Transcript totals count each response once |
| W0.7 key `windowShare` in `tools/metrics-snapshot.ts` | It holds the highest sampled utilization per day | Kept as is (its test pins it). The class split is a new key, `spendShare` |
| 4.2 assembly order "preamble → …"; "the first N chars of two briefs for the same folder are identical" | The prompt cache writes an entry only at a breakpoint. The SDK names the system prompt as the part cached across sessions | The rules ride in `systemPrompt.append` behind a switch (ADR-0091). The brief has one fixed order. Codex gets the rules first in its input |
| 4.2 "`ephemeral_1h_input_tokens` recorded per run into `cache_observations`" | `modelUsage` has `cacheCreationEphemeral1hInputTokens` and `…5mInputTokens`. `cache_observations` is the learner for the cache lifetime of resumed sessions | 1-hour and 5-minute cache writes are columns on spend entries. The learner keeps its job, fed from the stream |
| 4.2 "`workers.<path>.subagentCacheTtl`" | SDK setting `subagentPromptCacheTtl` (env `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`) | The profile field reaches the SDK's settings flag layer |
| 4.3 "`getContextUsage` when offered; JSONL fallback" | Seven call sites read transcripts. The tally counts lines as turns (about 2×). The checkpoint watch also reads helper agents' usage | `measureContext`: journal first, live at a settle (switch), transcript fallback counting each response once. `maxTurns` 200 → 100 |
| 4.3 PreCompact archive, "then `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1` in `workerEnv`" | The CLI trims only when the env is true (else a server flag, default off). `workerEnv` is the operator's own map | An archive switch. Trimming is refused without the archive, and the runner sets the env (like #1194's shell timeouts) on archived paths only |
| 4.4 `maxTurns` …, "`omitClaudeMd` for searchers" | Neo ships planner, implementer, backend and frontend. None is a searcher; the lead uses the built-in `Explore` | Caps are configurable (none by default). There is no searcher, so no `omitClaudeMd` |
| 4.4 "`workers.<path>.maxBudgetTokens` → the SDK's budget option" | The SDK has `maxBudgetUsd` (dollars) and `taskBudget: { total }` (tokens, alpha) | `taskBudgetTokens` → `taskBudget`. No dollar knob |
| 4.4 "`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` in `workerEnv`" | The CLI allows 20 at once and refuses the 21st ("Do not retry") | A profile field. Unset keeps the CLI's 20 (it protects the window); 0 = no limit |
| 4.5 "`docs-sweep` gains a script gate … report-only" | `docs-sweep` is a built-in LLM loop with a judge goal | A script-only `docs-audit` built-in raises items (zero tokens). `docs-sweep` gets a `docs-changed` gate |
| 4.6 spike | `task_*` messages are read. Every streamed event counts as activity. #1194 treats a call with a task as alive | A live probe plus `docs/sdk-notes.md`. No code, unless K.3 says otherwise; then a follow-up todo |
| 4.7 "a cohort file" | Todo ids and shas are machine-local, and tracked files never hold machine-local state | Cohorts live in the ledger, built by `tools/replay.ts`. Runs go through `dispatchToProject` with replay deps |
| W0.7: the sample interval becomes a knob in W4.1 | A constant (`rateLimitSampleEveryMs`) | `spend.rateLimitSampleEveryMs`, plus a sample at once on every status or reset change |
| ADR "0089" | Taken (scoped Codex tools) | ADR-0090 and ADR-0091 |
| Ledger "v21" for W3 | v21 = W3 (built); v22 = the W7 foundation (uncommitted) | The next free version: v23 today |

### 0.2 Operator decisions this spec needs

Neither has a recommendation in the world-class plan. Both are rollout choices: the switches are built and stay off.

**D-W4-1: Pause background work when a limit window is nearly used up (`spend.windowGuard`).** Anthropic reports how
much of the 5-hour and 7-day windows is used. Today Neo's reserve only watches its own dollar estimate, which says
nothing about the real window. With the guard on, Neo holds background work (loops, scheduled jobs, background
dispatches) while a window is at or above the reserve line (`1 − subscriptionInteractiveReservePct`, 80 % today). It
never holds the operator's own work.
- (a) Off, as today.
- (b) Watch for one week (`observe`: record when it would have held), then switch it on (`enforce`).
- (c) Switch it on now.

**Recommendation: (b).** A week of records shows how often it would have paused, before it can delay work.

**D-W4-2: Move the standard worker rules into the cached system prompt (`briefs.carrier: "system"`).** Today every
brief repeats about 3,800 characters of rules, and every resumed session collects another copy. In the cached system
prompt the rules cost a cache read, and they are never repeated.
- (a) Keep them in the brief.
- (b) Switch after one replay comparison shows the same or better verdicts with fewer tokens.
- (c) Switch now.

**Recommendation: (b).** The world-class plan suggested only reordering the brief. ADR-0091 records why that alone
gives Claude no cache hit.

## 1. Vocabulary

§21 holds the new terms (Spend entry, Booked total, Limit window, Window share, Spend share, Window guard, Stable
prefix, Transcript archive, Docs audit, Replay cohort, Replay run, Return contract). These W1/W2 terms are used as
`CONTEXT.md` defines them: Claim, Verdict, Verification, Verification policy, Work kind, Loop gate, Script-only loop,
Observe mode for loops, Context occupancy, Context handoff, Window budget, Interactive reserve, Throttle, Rate limit.

## 2. Switches and limits

### 2.1 Switches (all off by default)

| Switch | Default | When on |
|---|---|---|
| `briefs.carrier` | `"brief"` | `"system"`: the rules block rides in the system prompt (Claude) or first in the input (Codex); the brief carries only the order (§5) |
| `briefs.excludeDynamicSections` | `true` | Used only with `carrier: "system"`: the working folder, memory path and git status leave the system prompt |
| `spend.windowGuard` | `"off"` | `"observe"` records would-be holds; `"enforce"` holds background work (§4.7) |
| `context.live` | `false` | At a settle, the reading comes from `getContextUsage` (§6.1) |
| `context.compactFacts` | `false` | After a compaction, the engine's task facts go back to the model (§6.5) |
| `transcripts.archive.enabled` | `false` | A transcript is archived before each compaction (§6.4) |
| `transcripts.localGc` | `false` | The CLI may trim archived transcripts. Read as `false` unless the archive is on |
| `replay.enabled` | `false` | `/replay run` may start a batch (§10) |

### 2.2 Limits

The operator's order of 2026-11-06 (#1194): every limit is config, and the default is no limit unless the limit
protects the subscription or safety.

| Limit | Default | Why |
|---|---|---|
| `subagents.<agent>.maxTurns`, `.autoCompactWindow` | 0 = none | It stops work |
| `workers.<path>.taskBudgetTokens` | unset = none | It stops work |
| `workers.<path>.maxConcurrentSubagents` | unset = the CLI's own 20; 0 = no limit | **Kept:** it guards the 5-hour window against a runaway fan-out. The CLI refuses the 21st spawn with "Do not retry" |
| `spend.keepDays` | 0 = keep | Data, not work |
| `transcripts.archive.keepDays` | 30 | **Kept:** it protects the disk; same as Claude Code's `cleanupPeriodDays` |
| `engineTimeouts.contextUsageMs` | 5,000 | **Kept:** an engine-internal guard, so the daemon never waits on a stuck control call; 0 = none |
| `engineTimeouts.archiveHookMs` | 60,000 | **Kept:** a worker never waits on a stuck archive copy; 0 = none |
| `docsAudit.maxFiles` | 0 = none | — |
| `docsAudit.maxFileBytes` | 1,048,576 | **Kept:** an engine-internal guard; one huge file never fills the daemon's memory; 0 = none |
| Window-guard line | `1 − subscriptionInteractiveReservePct` | It protects the subscription (D-W4-1) |

## 3. The seams

Six seams, each behind a small interface. `dispatch.ts`, `pipeline.ts`, the loops and `daemon.ts` gain calls, not
logic.
- **Spend:** `spendDelta` and the stream tally (`spend.ts`, pure) inside the runner; one sink (`spend-book.ts`), set
  at boot; the meter reads the sink's journal.
- **Brief:** `standingRulesBlock`, `orderBody`, `assembleBrief` (pure), and one RunDeps field, `systemPrompt`.
- **Context:** `measureContext` (`context-meter.ts`) over the journal, the live control and the transcript.
- **Archive:** a PreCompact handler (`transcript-archive.ts`).
- **Docs:** `auditDocs` (pure) behind two built-in gates.
- **Replay:** `replay.ts` over `dispatchToProject` with a deps transformer, the way `ingressToolDeps` works.

### 3.1 `src/engine/spend.ts` (pure leaf; type-only imports)

```ts
import type { RunTokens } from "./session-runner";

export interface Usage extends RunTokens { write1h: number; write5m: number; costUsd: number }
/** One SDK result (Claude: the running total of the query) or one turn (Codex). */
export interface Reading extends Usage { byModel: Record<string, Usage> }
export type SpendRule = "zeroed" | "turn" | "next" | "reset" | "fresh" | "unknown_base" | "continued" | "restarted" | "partial";
export interface Delta { rule: SpendRule; spent: Reading; booked: Reading /* the session's booked total after this entry */ }
export interface DeltaInput {
  provider: "claude" | "codex";
  reading: Reading;
  streamed: Reading;        // the tally of this span (§4.2)
  first: boolean;           // the first reading of this query()
  resumed: boolean;         // the query started with `resume` (with or without forkSession)
  previous?: Reading;       // not first: this query's previous reading · first: the resume source's booked total
}
export function spendDelta(i: DeltaInput): Delta;                                   // §4.1, first match
export function partialDelta(booked: Reading | undefined, streamed: Reading): Delta; // a span with no result
export function modelUsageReading(modelUsage: unknown, totalCostUsd: unknown): Reading | undefined;
export function codexReading(usage: unknown): Reading | undefined;                  // §4.3
export function sumReadings(a: Reading | undefined, b: Reading | undefined): Reading | undefined;
export function readingTotal(r: Reading | undefined): number;   // input + output + cache read + cache write (W1 §6.9 rule)

export interface TallyMessage { id?: string; model?: string; mainThread: boolean; usage: Record<string, number> }
export interface TallySpan {
  streamed: Reading; apiCalls: number; subagentCalls: number;
  context?: { tokens: number; model?: string };                                      // the last main-thread call's input side
  firstCall?: { input: number; cacheRead: number; cacheWrite: number; model?: string }; // once per query
}
export interface StreamTally { add(m: TallyMessage): void; take(): TallySpan; pending(): boolean }
export function createStreamTally(): StreamTally;
```

### 3.2 `src/engine/spend-book.ts` — the sink and the queries

```ts
export type SpendSource = "dispatch" | "project" | "company" | "loop" | "judge" | "review" | "consult" | "ingress"
  | "summary" | "handoff" | "secretary" | "dream" | "replay" | "unlabelled";
export interface SpendLabels {
  source: SpendSource; workClass: WorkClass; folder?: string; project?: string;
  orderId?: string; todoId?: number; loopRunId?: number; replayRunId?: number;
}
export interface BookInput {
  provider: "claude" | "codex"; sessionId: string; resumedFrom?: string; runKey: string; seq: number; at: number;
  reading?: Reading /* absent for a partial span */; span: TallySpan; first: boolean; previous?: Reading; labels: SpendLabels;
}
/** Never throws. A ledger fault books nothing, returns the delta computed from `previous`, and is reported once per process. */
export interface SpendSink { book(e: BookInput): Delta }
export interface WindowSpend {
  total: number; entries: number;
  byClass: Record<WorkClass, number>; bySource: Partial<Record<SpendSource, number>>;
  cacheRead: number; inputSide: number;                              // input + cache read + cache write
  freshStarts: number; freshCacheRead: number; freshInputSide: number; // first calls of fresh queries
}
export interface SpendBook extends SpendSink {
  costUsdIn(since: number, until: number): number;
  window(q: { since: number; until: number; folder?: string }): WindowSpend;
  inLimitWindow(type: "five_hour" | "seven_day", resetsAt: number): WindowSpend;
  orderTokens(orderId: string): RunTokens | undefined;
  sessionFacts(sessionId: string): ContextFacts | undefined;
}
export function createSpendBook(d: { ledger: SpendLedger; limits: () => RateLimitInfo[]; now: () => number }): SpendBook;
// The types SpendSource, SpendLabels, BookInput, SpendSink and the boot registry live in the small leaf
// `src/engine/spend-sink.ts` (so the runner never imports the ledger); spend-book.ts re-exports them:
export function configureSpend(sink: SpendSink | undefined): void;   // set once at boot (like configureLoopBuiltins)
export function spendSink(): SpendSink | undefined;
```

### 3.3 The session runner (`session-runner.ts`)

```ts
// RunDeps gains (engine-side only; never sent to the SDK as such):
spend?: { labels: SpendLabels; sink?: SpendSink };   // absent → the boot sink and the `unlabelled` labels
systemPrompt?: { append: string; excludeDynamicSections: boolean };   // §5.3; absent → today's preset
subagentCacheTtl?: "5m" | "1h";       // → settings flag layer: subagentPromptCacheTtl
maxConcurrentSubagents?: number;      // → env CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS (0 → MAX_COUNT)
taskBudgetTokens?: number;            // → SDK option taskBudget: { total }
transcriptGc?: boolean;               // → env CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1 (set only on archived paths, §6.4)

// RunHandlers gains:
onPreCompact?: (i: { sessionId: string; transcriptPath: string; trigger: "auto" | "manual" }) => Promise<void>;
onCompacted?: (m: { sessionId: string; trigger: string; preTokens: number; postTokens?: number; durationMs?: number }) => void;
onSessionStartCompact?: (sessionId: string) => string | undefined;   // additionalContext after a compaction (§6.5)
// onUsage gains a third argument: mainThread (parent_tool_use_id === null)

// RunResult: tokens and costUsd = the run's own spend (the sum of its deltas, ADR-0090); it gains
firstCall?: TallySpan["firstCall"];   spendRule?: SpendRule;   // the rule of the run's first entry

// SessionControl gains (Claude only; undefined on Codex, a closed session or an error; bounded by engineTimeouts.contextUsageMs):
contextUsage?(): Promise<LiveContext | undefined>;
```

`takeRateLimitSample(info, now, everyMs)` is due when the status or `resetsAt` differs from the last sample of that
type, else when `everyMs` has passed.

### 3.4 The meter (`budget.ts`)

```ts
export interface Meter {   // `note` leaves the interface
  shouldThrottleBackground(now?: number): boolean;
  spent(now?: number): number; allowance(): number; remaining(now?: number): number;
  hold(now?: number): Hold | undefined;   // why background work is held right now
}
export type Hold = { kind: "budget"; spentUsd: number; allowanceUsd: number }
                 | { kind: "window"; type: string; share: number; resetsAt: number };
export function createLedgerMeter(o: {
  costUsdIn: (since: number, until: number) => number; windowBudgetUsd: number; reservePct: number; windowMs: number;
  guard: () => "off" | "observe" | "enforce"; limits: () => RateLimitInfo[];
  onWouldHold?: (h: Extract<Hold, { kind: "window" }>) => void; now?: () => number;
}): Meter;
export function holdMessage(h: Hold): string;   // the budget text stays today's budgetHoldMessage; the window text is new
// createMeter (in memory) stays for tests and the bot's default parameter, with `note` on its own return type.
```

### 3.5 Usage (`usage.ts`)

- `parseTranscriptUsage` keeps one entry per message id, with the largest value of each field. A line without an id
  counts once.
- `UsageMeter.seed(samples: RateLimitInfo[])` sets the latest per type. The daemon reads them from the ledger at
  boot.

### 3.6 `src/engine/context-meter.ts`

```ts
export interface ContextFacts { contextTokens?: number; model?: string; responses: number; firstAt: number; lastAt: number }
export interface LiveContext { totalTokens: number; maxTokens: number; percentage: number; model: string; categories: Partial<Record<string, number>> }
export type MeasuredContext = ContextSignals & { source: "live" | "journal" | "transcript" | "none"; categories?: LiveContext["categories"] };
/** Synchronous: journal → transcript (each response once) → none. */
export function measureContext(folder: string, sessionId: string, d: {
  facts?: (sid: string) => ContextFacts | undefined; transcript?: typeof sessionContext;
  windowTokensByModel?: Record<string, number>; now?: () => number;
}): MeasuredContext;
/** Live first; on a timeout or an error, the fallback. Never throws. */
export async function measureLive(live: (() => Promise<LiveContext | undefined>) | undefined, fallback: () => MeasuredContext, timeoutMs: number): Promise<MeasuredContext>;
```

`ContextSignals` keeps its fields. `turns` means responses.

### 3.7 The brief carrier (`standing-rules.ts`, `brief-sections.ts`)

```ts
// standing-rules.ts — the shared paragraph constants move here from dispatch.ts, byte for byte
export function standingRulesBlock(): string;                              // §5.1
export function loopRulesBlock(opts?: { silentToken?: string }): string;   // loopBrief's rules, without the prompt
export const RETURN_CONTRACT: string;                                      // §7.3

// brief-sections.ts
export interface BriefParts {
  size: OrderSize; task: string /* lane or team text + task, as dispatch builds it today */;
  codebaseLine?: string; verbatim?: string; handoff?: string; notes?: string; tools?: string; memory?: string; verification?: string;
}
export type Carrier = "brief" | "system";
export function orderBody(size: OrderSize, task: string): string;   // the size's workflow paragraphs + the task
export function assembleBrief(p: BriefParts, carrier: Carrier, provider: "claude" | "codex"): { prompt: string; systemAppend?: string };
```

`briefForSize` (in `dispatch.ts`) stays and keeps its bytes. `brief` mode is built from it.

### 3.8 `src/engine/transcript-archive.ts`

```ts
export interface ArchiveCtx { sessionId: string; folder: string; project: string; orderId?: string; todoId?: number; source: SpendSource }
export interface TaskFacts {
  branch?: string; head?: string; dirty: number; dirtySample: string[];
  plan?: { path: string; done: number; total: number }; todoId?: number; openDecisions: number; verifyMode?: string;
}
export interface ArchiveDeps {
  ledger: ArchiveLedger; cfg: () => TranscriptsCfg; now: () => number; facts: (c: ArchiveCtx) => TaskFacts;
  copy?: (src: string, dst: string) => void; compress?: (src: string, dst: string) => Promise<{ bytes: number; sha256: string }>;
}
export function preCompact(d: ArchiveDeps, c: ArchiveCtx): (i: { transcriptPath: string; trigger: "auto" | "manual" }) => Promise<void>; // never throws
export function compacted(d: ArchiveDeps, c: ArchiveCtx, m: { trigger: string; preTokens: number; postTokens?: number; durationMs?: number }): void;
export function compactFacts(f: TaskFacts, maxChars: number): string;
export function pruneArchives(d: ArchiveDeps): { removed: number };   // once per local day, from the heartbeat
export function gcAllowed(cfg: TranscriptsCfg, source: SpendSource): boolean;
```

### 3.9 Helper agents (`worker-profile.ts`, `agent-teams.ts`)

- `WorkerProfile` gains `subagentCacheTtl?`, `maxConcurrentSubagents?` and `taskBudgetTokens?` (§14). `profileDeps`
  copies them to `RunDeps`. A field the provider does not support is dropped with today's compatibility warning.
- New config key `subagents`: `{ planner, implementer, backend, frontend }`, each `{ maxTurns, autoCompactWindow }`;
  0 = none. `profileDeps` and `frontendBackend` set them on the `AgentDefinition` only when > 0.
- Every engine-shipped agent's prompt ends with `RETURN_CONTRACT`.

### 3.10 `src/engine/docs-audit.ts` and the gates

```ts
export type DocsFindingKind = "claude_md_long" | "rule_unscoped" | "adr_supersede_unmarked"
  | "adr_number_duplicate" | "doc_link_missing";
export interface DocsFinding { kind: DocsFindingKind; path: string; detail: string; key: string /* stable, for reconcile */ }
export interface DocsReader {
  read(rel: string): string | undefined;   // bounded by docsAudit.maxFileBytes
  list(relDir: string): string[]; exists(rel: string): boolean;
}
export function auditDocs(r: DocsReader, cfg: DocsAuditCfg): DocsFinding[];   // pure over the reader; never throws
export function fsDocsReader(folder: string, cfg: DocsAuditCfg): DocsReader;
```

`loop-types.ts`: `BUILTIN_GATES` gains `"docs-audit"` and `"docs-changed"`; `CUSTOM_BUILTIN_GATES` gains
`"docs-audit"`.

### 3.11 `src/engine/replay.ts`

```ts
export type ReplayLabel = "bug" | "feature" | "cross-service" | "no-defect" | "other";
export interface ReplayEntry {
  cohort: string; todoId: number; label: ReplayLabel; project: string; folder: string;
  workKind: WorkKind; size: OrderSize; brief: string; baseSha: string; policyHash: string;
  acceptance: AcceptanceItem[]; verifyMode: VerifyMode;
  recorded: { verdict: OrderVerdict; tokens: number; tokensSource: "journal" | "corrected" | "raw"; interventions: number; minutes: number; orderIds: string[] };
}
export function buildEntry(l: ReplayLedger, cohort: string, todoId: number, label: ReplayLabel): ReplayEntry | { skip: string };
export interface ReplayDeps {
  ledger: ReplayLedger; dispatch: (e: ReplayEntry, run: { runId: number; batch: string }) => Promise<ReplayOutcome>;
  cfg: () => ReplayCfg; harness: () => { sha: string; cfgHash: string }; now: () => number;
  stopRequested: () => boolean; heldByReserve: () => boolean;
}
export async function runBatch(cohort: string, d: ReplayDeps, opts?: { label?: string; only?: number[] }): Promise<ReplayBatch>; // one at a time; never throws
export function replayToolDeps(deps: DispatchDeps, sink: ReplaySink): DispatchDeps;   // strips side effects, like ingressToolDeps
export function compareBatches(entries: ReplayEntry[], runs: ReplayRunRow[]): ReplayReport;
export function renderReport(r: ReplayReport): string;
```

Other changes for replay:
- `chats.ts` gains `REPLAY_CHAT = -6`. The ids -1 (loop, judge, review), -2, -3, -4, -5 and -7 are taken.
- `dispatchToProject` options gain `replay?: { runId: number; baseSha: string; policyHash: string; verifyMode: VerifyMode }`.
- `createLaneWorktree` gains `opts?: { baseSha?: string; branch?: string }`.
- The verify hub gains `freezeHash(folder, hash, project): Frozen`, which reads the recorded body from
  `verify_policies`.

### 3.12 Surfaces

- `commands.ts`: `/usage` (§11.1) and `/replay` (§11.3).
- `dashboard.ts`: the snapshot gains `spend: SpendSummary | null`. `limits` now come from persisted samples.
- `tools/replay.ts`, `tools/metrics-snapshot.ts`, `verify-metrics.ts` (§11.5).

## 4. Accounting (W4.1, ADR-0090)

### 4.1 The delta rule (`spendDelta`, first match)

| # | Rule | When | Spent | Booked total after |
|---|---|---|---|---|
| 1 | `zeroed` | every count of the reading is 0 (tokens and cost) | nothing | unchanged (`previous`) |
| 2 | `turn` | provider `codex` | the reading | the reading (unused) |
| 3 | `next` | not first, and no count below `previous` | reading − previous | the reading |
| 4 | `reset` | not first, and some count below `previous` (a `/clear`) | the reading | the reading |
| 5 | `fresh` | first, not resumed | the reading | the reading |
| 6 | `unknown_base` | first, resumed, no `previous` (the engine never booked the source session) | the streamed tally | the reading |
| 7 | `continued` | first, resumed, no count below `previous`, and total(reading) − total(previous) ≥ total(streamed) | reading − previous | the reading |
| 8 | `restarted` | first, resumed, otherwise (it started again from zero) | the reading | the reading |

- **Partial spans.** `partialDelta` handles a span with streamed usage and no result (an interrupt or a crash). It
  books the tally, and the booked total becomes `previous` + tally.
- **Per model.** The same row applies to each model key; a model missing from `previous` counts 0. For
  `unknown_base` and `partial` the per-model figures come from the tally.
- **The USD proxy** follows the same row. For Codex it is 0.

### 4.2 The stream tally

- Every streamed assistant message with `message.usage` goes into the tally: id = `message.id`, model =
  `message.model`, main thread = `parent_tool_use_id === null` (the SDK sets it on helper frames).
- There is one entry per id. A repeated id keeps the largest value of each field, because the SDK streams one
  response as several messages.
- `take()` runs at each result. It returns:
  - the span's streamed reading, over all messages;
  - `apiCalls`, the main-thread ids;
  - `subagentCalls`, the helper ids;
  - `context`, the last main-thread message's input + cache read + cache write, and its model;
  - `firstCall`, the first main-thread message of the query (once per query).

  Then the next span starts empty.
- `pending()` is true when messages arrived after the last `take()`. A pending span at the end of the stream books a
  `partial` entry.

### 4.3 Codex

- **One reading per turn.** Each `turn.completed.usage` is one reading (rule 2).
- **Cached input.** If probe K.5 confirms that input includes cached input, input = `input_tokens −
  cached_input_tokens`, clamped at 0. That fact is one named constant that points to `docs/sdk-notes.md`. If K.5 says
  otherwise, the constant flips.
- **Cost and cut turns.** The cost is 0. A turn cut before `turn.completed` is not booked, because Codex sends no
  usage per message. The run's result line says so.

### 4.4 Booking (the runner and the sink)

1. The runner makes a `runKey` (a uuid) for each `query()`, with `seq` counting from 1.
2. At each Claude `result`:
   - It builds the reading, `modelUsageReading(msg.modelUsage, msg.total_cost_usd)`, and the span, `tally.take()`.
   - It calls `sink.book({ …, first: seq === 1, resumedFrom: deps.resume, previous })`, where `previous` is this run's
     last reading (none at the first result).
   - For the first reading of a resumed query, the sink reads the source session's booked total, applies
     `spendDelta`, inserts the entry and returns the delta.
   - The runner adds `delta.spent` to the run's own spend and keeps the reading as `previous`.
3. At each Codex `turn.completed`, rule 2 applies.
4. When the stream ends with a pending span, the runner books a `partial` entry.
5. With no sink (a bare test), the runner works out the same deltas with no ledger lookup (a resumed first reading
   falls to rule 6) and books nothing.
6. `RunResult.tokens` and `RunResult.costUsd` are the run's own spend. `spendRule` is the rule of the first entry.
7. The labels come from `RunDeps.spend.labels`. With none, the entry is booked as `{ source: "unlabelled",
   workClass: "background" }`, and one `spend_unlabelled` event is recorded per source and local day.
8. The sink books each entry in one ledger transaction. If that fails, it books nothing for the entry but still
   returns the computed delta, so the run's numbers stay right, and it reports the fault once per process.
9. Each entry records the latest known reset times of the `five_hour` and `seven_day` windows (`w5h_reset`,
   `w7d_reset`; null when unknown).

### 4.5 Labels by launch path

| Path | Source | Work class | Ids |
|---|---|---|---|
| Dispatch (todo queue, the company's dispatch tool, side lanes, teams) | `dispatch` | the order's class | order, todo |
| Project session (`pipeline.ts`) | `project` | `interactive` | order |
| Company (chief of staff) | `company` | the cause's class (interactive when the operator wrote) | order |
| Loop iteration | `loop` | `background` | loop run |
| Loop goal judge | `judge` | `background` | loop run |
| Reviewer (W1) | `review` | the order's class | order |
| Consult run | `consult` | `background` | order |
| Ingress / inbox drafting | `ingress` | `background` | order |
| Todo summary | `summary` | `background` | — |
| Context handoff run | `handoff` | the session's class | order |
| Secretary / dream loops | `secretary` / `dream` | `background` | loop run |
| Replay run | `replay` | `background` | replay run |
| Anything else | `unlabelled` | `background` | — |

### 4.6 The meter

- `spent(now)` is `costUsdIn(now − budgetWindowMs, now)`.
- `allowance()` is `budgetWindowUsd × (1 − reservePct)`.
- `shouldThrottleBackground` is true when `spent ≥ allowance` (ADR-0001, unchanged), or when the guard is `enforce`
  and §4.7 holds.
- The per-site `meter.note(...)` calls go: dispatch, pipeline, consult, review, ingress and the todo-summary gate.
- If the ledger cannot be read, the meter reports it once and answers "hold" for background work. This fails closed,
  like ADR-0001's default class. It never holds interactive work.

### 4.7 Window share, spend share and the window guard

- **Window share** is the latest sampled utilization of a limit window type, as a fraction. A value over 1 is read as
  a percent and divided by 100. A window counts only while its reset time is in the future.
- **Spend share** is `byClass` and `bySource` divided by `total`, over three ranges:
  - the current 5-hour window: entries with that `w5h_reset`. If no 5-hour sample was ever seen, it is the last 5
    hours, labelled "no 5-hour sample yet";
  - the current 7-day window: entries with that `w7d_reset`;
  - each UTC day, in the metrics.
- **Window guard.** The line is `1 − subscriptionInteractiveReservePct`.
  - `off`: nothing.
  - `observe`: when a current window's share is at or over the line, one `window_guard_would_hold` event per (type,
    reset).
  - `enforce`: `shouldThrottleBackground` is true while that holds. `hold()` names the window, and the hold message
    names the window, its share and its reset time. Interactive work is never held. A held dispatch is refused as
    today ("re-send it after the window resets").

### 4.8 Samples and the corrected view

- **Samples.** They follow §3.3. At boot the usage meter is seeded with the newest `rate_limit_sample` of each type,
  so `/usage` shows the limits right after a new engine process.
- **Corrected view.** `tools/metrics-snapshot.ts --corrected` handles the days before the journal. It books old
  `dispatch_end` tokens again, session by session, with `spendDelta`: a resumed run's tokens minus the session's
  previous run. That way the observe week can be read without double counts.

## 5. Stable prefix (W4.2, ADR-0091)

### 5.1 The rules block

- `standingRulesBlock()` returns today's shared block, byte for byte: engineering baseline, security, delivery policy,
  publication permission, project fence, challenge, stay alive. On 2026-11-07 it was 3,825 characters, the same for
  big and standard. It is one text for every size.
- `loopRulesBlock()` is `loopBrief`'s rules sentence without the prompt. The silence-token sentence is added only when
  it is configured, so the block stays stable for one config.

### 5.2 The body (`system` mode)

`assembleBrief` puts the parts in this order:
1. the workflow (`orderBody(size, task)`);
2. the codebase-memory line;
3. the operator's own words;
4. the handoff note;
5. the notes block, or the held live notes on a kept resume;
6. the tools hint;
7. the memory snapshot;
8. the verification section.

Each part that exists appears once, separated by a blank line. A missing part leaves no header.

`orderBody(size, task)` holds the size's workflow paragraphs in today's text, then the task:
- big: read the files, DESIGN/BUILD, where plans and specs go;
- standard: the header and PLAN/BUILD/SIZE/RESULT, then "The order:";
- quick: the header and FIND/CHECK/COMMIT/SIZE/RESULT, then "The order:".

`COMPLETE_THEN_ACT_RULE`, `PUSH_RULE`, `LEAD_RULE` and `FINISH_RULE` stay where they are, in the workflow
paragraphs.

### 5.3 The run (`system` mode)

- **Claude.** `RunDeps.systemPrompt = { append: block, excludeDynamicSections: cfg }`. The runner sends
  `systemPrompt: { type: "preset", preset: "claude_code", append, excludeDynamicSections, snapshot: false }`, and the
  prompt is the body.
- **Codex.** A new thread's input is the block, a blank line, then the body. A resumed thread gets the body only,
  because the block is already in its history.
- **Paths.** Dispatch (every size, side lanes, teams) and loop workers. Project sessions, the company, consult,
  review, judge, ingress, summary and handoff are unchanged.
- **What the ledger records.** `orders.task` is the prompt the worker gets. `dispatch_start` data gains `carrier` and
  `rulesHash` (sha256 of the block, first 12 hex).
- **Size-up.** `runBig` (the fail-closed size-up before the start) swaps only the workflow part of the body.

### 5.4 Ceilings (one file, `tests/brief-ceilings.test.ts`)

| Quantity | `brief` mode | `system` mode |
|---|---|---|
| Rules block | — | < 8,000 |
| Big body / with the long codebase-memory line | today's big brief values | < 2,800 / < 3,500 |
| Standard body / with the line | today's standard brief values | < 2,400 / < 3,100 |
| Quick body / with the line | today's quick brief values | < 1,900 / < 2,600 |

**How the move works:**
- The builder copies today's `brief`-mode values at build time. Where two tests bound the same quantity, the stricter
  value wins. On 2026-11-07, big plus the long line was bounded by 6,500 in `tests/tools-for.test.ts` and by 6,750 in
  two other tests.
- The length assertions in `tests/dispatch.test.ts`, `tests/standing-rules.test.ts`, `tests/size-briefs.test.ts` and
  `tests/tools-for.test.ts` move into the new file. Only the length assertions move; the rest of each test stays.
- The allowed edits of existing tests in W4 are: this move, the migration pin (T3), and, only if an existing
  assertion pins the old `contextPolicy.maxTurns` default of 200, that one value (T5; §0, exception 3).

### 5.5 Measurement

- **First call.** The first spend entry of a fresh query holds `first_call`: input, cache read, cache write and model,
  from the tally.
- **Fresh-start cache share** is the sum of first-call cache reads divided by the sum of first-call input sides, per
  carrier (from the order's `dispatch_start.carrier`) and per source.
- **Cache-read share** is the sum of cache reads divided by the sum of input sides, over all entries.
- `/usage` and the metrics show both. The replay report shows them per batch.

### 5.6 Helper-agent cache lifetime

`workers.<path>.subagentCacheTtl` (`"5m"` or `"1h"`) reaches the settings flag layer: the runner merges
`subagentPromptCacheTtl` into `WORKER_SETTINGS`. When it is unset, the setting is absent. The SDK default is then 5
minutes, unless `ENABLE_PROMPT_CACHING_1H=1`.

## 6. Context (W4.3)

### 6.1 Where a reading comes from (`measureContext`, `measureLive`)

1. **Live.** Only through `measureLive`, at a settle, with `context.live` on and a live control. `getContextUsage({
   detail: "summary" })` gives occupancy = totalTokens ÷ maxTokens and window = maxTokens, and the categories are
   kept.
2. **Journal.** The session's newest entry with a context reading gives occupancy = contextTokens ÷ window(model),
   using ADR-0013's windows. turns = the sum of `api_calls`, age = now − the first entry, idle = now − the last entry.
3. **Transcript.** Today's `sessionContext`, counting each response once (by message id).
4. **None.**

`source` says which one gave the reading. An occupancy over 1 follows ADR-0013's rule: the window is wrong.

### 6.2 Call sites

- **These call sites move to `measureContext`:**
  - the dispatch gate;
  - the project-session gates (before a resume, at a settle, after a resume);
  - the loop resume gate;
  - the handoff run;
  - the attention tick (the console's ctx%);
  - the notes fork check.
- **At a settle,** for a project session or a dispatch with `context.live` on, `measureLive` runs first. One
  `context_usage` event then records totalTokens, maxTokens, the model and the categories.

### 6.3 Cache observations (the resume lifetime learner)

- A resumed project session records `(gapMs, hit)` from its first main-thread call (`RunResult.firstCall.cacheRead >
  0`). It no longer counts transcript lines.
- `transcriptLineCount` and `firstAssistantCacheReadAfter` stay only as a fallback for when `firstCall` is missing.
- A fork that gets a new session id still records nothing.

### 6.4 Transcript archive and trimming

- **Which runs.** With `transcripts.archive.enabled`, dispatch, project-session and loop runs get a PreCompact hook.
  Ingress, inbox drafting, consult, review, judge and summary runs never do.
- **The hook.**
  - It copies `transcript_path` to `<archive.dir>/<project>/<sessionId>/<at>-<trigger>.jsonl` (file mode 0600,
    folders 0700) and records a `copied` row with the source size and the task facts (§6.5). Then it returns.
  - In the background it compresses the copy to `.jsonl.gz` (streamed), records the bytes and the sha256, sets the
    row to `compressed` and removes the plain copy.
  - The hook is bounded by `engineTimeouts.archiveHookMs` and never throws.
  - A failure records `transcript_archive_failed` and sends one alert line per session and local day.
- **Compaction.** `compact_boundary` records one `context_compacted` event (trigger, pre and post tokens, duration,
  archived yes or no) and fills the archive row's pre and post tokens.
- **Trimming.** With `transcripts.localGc` true, the runner sets `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1` for the archived
  paths only. The reader keeps the flag false unless the archive is on (F.3). The scrub keeps the env name, like
  #1194's shell timeouts.
- **Pruning.** Once per local day, files and rows older than `archive.keepDays` are removed. 0 keeps them.
- **Not searched.** The archive is never searched or indexed; the task history stays the one archive (ADR-0067). It
  is a raw copy, kept so the CLI may trim the live file.

### 6.5 Task facts and compact facts

- **Task facts** come from bounded git reads (`git-read.ts`):
  - the branch and the short head;
  - the dirty count, with up to `transcripts.factsDirtySample` paths;
  - the newest plan path, with done/total from the plans registry;
  - the todo id, the open decisions of the order and the verify mode.
- **Compact facts.** With `context.compactFacts` on, a SessionStart hook whose source is `compact` returns the facts
  as `additionalContext`, at most `transcripts.factsMaxChars` characters. The model then knows where it stands after
  a compaction.

### 6.6 The checkpoint watch

`onUsage` gains `mainThread`. The watch ignores helper-agent frames, because they report the helper's own context.

## 7. Helper agents (W4.4)

### 7.1 Caps

- `subagents.<agent>.maxTurns` sets `AgentDefinition.maxTurns` when it is > 0. `autoCompactWindow` sets
  `AgentDefinition.autoCompactWindow` the same way. The default is 0: none.
- `workers.<path>.maxConcurrentSubagents` sets `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`:
  - unset: the variable is not set, so the CLI's 20 applies;
  - 0: `MAX_COUNT` (no limit);
  - N: N.

  A refused spawn: the CLI tells the lead "Concurrent subagent limit reached … Do not retry". The runner records one
  `subagent_refused` event per refusal by matching the CLI's text on the Agent tool result. If that text changes,
  only the count is lost.
- `workers.<path>.taskBudgetTokens` sets the SDK's `taskBudget: { total }` (alpha; the model paces itself). When a
  result's `terminal_reason` is `budget_exhausted`, the summary ends with "stopped at its token budget
  (workers.<path>.taskBudgetTokens = N)".

### 7.2 Cache lifetime

See §5.6.

### 7.3 Return contract

`RETURN_CONTRACT` = "End with a short report: what you found or changed as `path:line` items, the commands you ran and
their result, and what is still open. Never paste whole files." It is added once to the planner, implementer, backend
and frontend prompts. The planner's and implementer's own last lines stay.

### 7.4 No searcher of Neo's own

The lead uses Claude Code's built-in `Explore` for broad searches (ADR-0083). Neo ships no second search agent, so it
does not use `omitClaudeMd`: Neo's agents follow the project's conventions and need its CLAUDE.md.

## 8. Docs audit (W4.5)

### 8.1 Checks (`auditDocs`, report only)

| Kind | Rule | Default |
|---|---|---|
| `claude_md_long` | the root `CLAUDE.md` has more than `claudeMdMaxLines` lines | 200 |
| `rule_unscoped` | a `<rulesDir>/*.md` without `paths:` in its front matter, so it loads in every session | `.claude/rules` |
| `adr_supersede_unmarked` | ADR A says "supersedes ADR-NNNN" and ADR NNNN's status line lacks "superseded"; or an ADR says "superseded by ADR-NNNN" and NNNN does not exist | `docs/adr` |
| `adr_number_duplicate` | two ADR files share one number | — |
| `doc_link_missing` | `CLAUDE.md` links to a repo path that does not exist (a markdown link, or a backticked path with a slash and an extension or a trailing slash) | `checkLinks: true` |

`memory_index_long` was dropped from this audit: W7's memory health items own the auto-memory `MEMORY.md` size check
(one owner, no duplicate item). Each finding has the key `<kind>:<path>[:<detail key>]` and a detail in plain words.

### 8.2 The `docs-audit` built-in (script-only)

- **The gate.** The built-in gate `docs-audit` runs `auditDocs` on the loop's folder and reconciles attention items
  (source `docs`, housekeeping): a new finding raises an item, and a fixed one resolves it. It costs zero tokens.
- **The built-in loop.** `docs-audit` runs on Neo's folder, script-only, cron `30 4 * * *` (code-defined like the
  other built-ins), with `enabledByDefault: false`. It runs while the folder is busy (W2).
- **Custom loops.** A custom loop may use `gateBuiltin: "docs-audit"` for another project; see
  `docs/loops/docs-audit.example.json`. In observe mode it lists the findings it would raise.

### 8.3 The docs sweep's gate (`docs-changed`)

- The built-in gate runs `git log --since=<lookbackHours> hours --name-only --no-merges` through the bounded git
  reader, with capped output.
- With no commit, the loop skips quietly and costs zero tokens.
- With commits, it fires, and its context is the commit list plus the audit findings.
- The `docs-sweep` built-in gains `gate: { kind: "builtin", name: "docs-changed" }`. Its prompt and judge stay.

## 9. SDK live probes (W4.6 and the facts W4 rests on)

**How the probes run:**
- **Where.** `tests/sdk-live/*.live.test.ts`, with shared helpers in `tests/sdk-live/probe-kit.ts`.
- **When.** They are skipped unless `NEO_SDK_LIVE=1` (`test.skipIf`). The builder runs them once, in T1.
- **Cost.** They spend a little window share on the pinned small model: `NEO_SDK_LIVE_MODEL`, or the haiku pin.
- **Setup.** Each runs in an empty temp folder with an allow-all `canUseTool` and `allowedTools`; as root,
  `bypassPermissions` is refused (see `docs/sdk-notes.md`).
- **Output.** Each one writes its answer into `docs/sdk-notes.md` under "W4 probes", with the date and the SDK
  version.

| Probe | Question | If the answer differs |
|---|---|---|
| K.1 resume totals | Does the first result after `resume` carry the earlier totals? | Rule 8 covers it; record it only |
| K.2 fork totals | Does a fork's first result carry the parent's totals? | The same |
| K.3 parked session | A streaming session ends its turn while a background task runs. Does `task_notification` arrive while it is idle? Does a new turn start with no input? When does `idle` arrive? | "No wake": file a follow-up todo (an engine nudge for an unread background result); W4 builds nothing more. ADR-0055 is unchanged either way |
| K.4 trimming | With `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1` and `/compact`: does the PreCompact hook run before the file changes? What is trimmed? | If the hook does not run first, `transcripts.localGc` stays refused (the reader and CONFIG.md say why) and that rollout step is dropped |
| K.5 Codex input | Is `cached_input_tokens ≤ input_tokens` on a cached second turn? | The constant in `codexReading` follows the answer |
| K.6 carrier | What is the first-call cache read of a second fresh query, in `brief` vs `system` mode? | Recorded as ADR-0091's evidence; nothing changes |
| K.7 live context | What do `getContextUsage({ detail: "summary" })` and its latency look like on a session at rest? | `context.live` stays off if the call fails |

K.8 is a unit test, not live. The build stops after T1 if K.1, K.2 or K.4 contradict this spec, and this spec is
amended first.

## 10. Replay cohort (W4.7)

### 10.1 Cohorts and entries

- **Where cohorts live.** A cohort is a named set of past todos in the ledger (`replay_entries`). It is
  machine-local, never a tracked file.
- **Building an entry.** `tools/replay.ts cohort add <name> <todoId>[:label] …` builds each entry with `buildEntry`:
  - **recorded verdict:** the todo's newest order verdict (W1). If there is none, the entry is skipped: "no recorded
    verdict".
  - **base commit:** the todo's first base (`todoBaseSha`, W1), else its first order's `base_sha`. If there is none,
    or git does not know the commit, the entry is skipped.
  - **policy:** the first order's `policy_hash`, with its body in `verify_policies`. If there is none, the entry is
    skipped.
  - **brief, size, work kind and acceptance:** from the todo. **Verify mode:** from the first order.
  - **recorded tokens:** the journal's sum over the todo's orders (`journal`); else the corrected `dispatch_end` sums
    (`corrected`); else `outcomes.tokens` (`raw`).
  - **interventions:** the W0.7 definition (operator decisions plus approval timeouts) over the todo's orders, plus
    plan approvals.
  - **minutes:** from the first order's start to the last order's end.
- **Labels.** `bug`, `feature`, `cross-service`, `no-defect` and `other`. The operator picks them; the report groups
  by them.
- **Other commands.** `cohort list` and `cohort remove`, and `report <name> [--batch <id>] [--json]` (read-only).

### 10.2 A batch

- **Starting one.** `/replay run <cohort> [label]` is admin-only, on Telegram and the console, and needs
  `replay.enabled`. It is refused, with the reason, while another batch runs.
- **Pacing.** One entry runs at a time, as background work. Before each entry the meter and the window guard decide;
  a hold waits for the next scheduler tick. `/replay stop` ends the batch after the current entry.
- **Each entry** runs as `dispatchToProject(project, entry.brief, replayToolDeps(deps), REPLAY_CHAT, { replay: {
  runId, baseSha, policyHash, verifyMode }, size, workKind, acceptance, workClass: "background" })`:
  - **Worktree.** It starts at the recorded base, on branch `replay/<batch>-<todo>`, under `replay.worktreeRoot`.
    There is no side-lane text: the brief is the todo's own.
  - **Harness.** The recorded policy is frozen (`freezeHash`) and the recorded verify mode is used. Everything else
    is the current harness.
  - **Interventions.** Escalations are denied automatically and counted. The `ask_operator` stub answers "No operator
    in a replay: choose your recommended option, say so in your report, and continue.", and each answer counts.
    There is no plan watch, so plans never hold; each plan the run writes counts as one intervention, matching the
    recorded run's approval.
  - **Stripped:** project notes and project messages, the company's dispatch tool, file sending,
    `remember`/`forget`, attention items and the todo hooks. **Kept:** `history_search`, `tools_for`,
    `what_changed`, `report` and `cause`.
- **After each run.**
  - The worktree is force-removed and its branch deleted.
  - The row gets the verdict, the tokens (from the journal, by `replay_run_id`), the interventions and the minutes.
  - It also gets `harness_sha` (the engine's HEAD), `harness_cfg` and the label. `harness_cfg` is the sha256 of the
    harness config sections: `models`, `workers`, `planner`, `implementer`, `subagents`, `briefs`, `verify` and
    `contextPolicy`.
- **At boot.** Rows still `running` become `unavailable` ("cut by a new engine process"). Leftover worktrees under
  `replay.worktreeRoot` are removed.
- **At the end of a batch,** one line goes to the operator (priority `info`): the cohort, the batch, the number of
  entries, how many verdicts are the same, better or worse, the token change and the intervention change.
- **Isolation.** Replay orders use `REPLAY_CHAT`, and the task-history firewall excludes them. They have no todo, so
  W1's tokens per verified-solved task never counts them.

### 10.3 The report

- **Per entry,** the recorded run against each batch:
  - the verdict: "better" means unsolved → solved, "worse" means solved → unsolved, otherwise "same". `ready` and
    `no_change_needed` count as solved;
  - the tokens and their change in %;
  - the interventions;
  - the minutes.
- **Per batch and per label:** totals, and the fresh-start cache share.
- **Each batch** shows its harness sha, its config hash and its label. `--json` gives the same data.

## 11. Operator surfaces

### 11.1 `/usage`

```text
📊 subscription usage
⚠️ 7-day: 33% used · 67% left · resets Sat, 14 Nov 2026 07:00 UTC
Neo in this 7-day window: 41.2M tokens · background 63% · interactive 37%
  dispatch 52% · project 31% · loop 7% · review 5% · consult 3% · other 2%
Neo in the last 5 hours (no 5-hour sample yet): 3.1M tokens · background 70% · interactive 30%
cache: 92% of input read from cache · fresh starts 58% from cache (40 starts, 7 days)
window guard: observe — would have held 0 times in 7 days
measured on this host (Claude Code transcripts, each response once): hourly 0.9M · daily 18M · weekly 96M · context 412k
spend counted once per result since <date> (ADR-0090)
verified, last 7 days: …
```

Every number is an LTR isolate (`ltrIsolate`). Lines with no data are left out.

### 11.2 Console usage view

- **Subscription limits:** the existing card, now fed from persisted samples.
- **Neo spend (new):** per current window, the total tokens, a class bar (interactive/background), the top sources,
  and the window share beside them.
- **Cache (new):** the cache-read share and the fresh-start share.
- **Measured on this host:** the existing gauges, now counting each response once.

All texts come from AR and EN keys under `usage.*`. Numbers are LTR (`ltr()`). An RTL render test checks every number.

### 11.3 `/replay`

`/replay list` · `/replay run <cohort> [label]` · `/replay stop` · `/replay report <cohort> [batch]`. Admin only. The
replies are English engine text, like other command replies; numbers are LTR isolates.

### 11.4 Attention kinds (source `docs`, housekeeping)

- The kinds: `docs_claude_md_long`, `docs_rule_unscoped`, `docs_adr_supersede_unmarked`,
  `docs_adr_number_duplicate`, `docs_link_missing`.
- Each kind is in the needs-you table as housekeeping (ADR-0065) and has AR+EN `att.kind.*`, `att.why.*` and
  `att.next.*` keys.
- `→ todo` makes a `docs` todo.

### 11.5 Metrics

- `tools/metrics-snapshot.ts` reports, per day and in total:
  - `tokens` (from the journal);
  - `spendShare`, by class and by source;
  - `windowShare`, unchanged: the highest sampled utilization;
  - `cacheReadShare` and `freshStartCacheShare`;
  - `minutesPerSolved`.
- It takes `--corrected` and `--json`.
- `verify-metrics.ts` takes each order's tokens from the journal when the order has rows. Otherwise it uses
  `outcomes.tokens` and counts that order as uncorrected.
- `docs/metrics.md` gains the definitions and the date the journal started.

## 12. Ledger (the next free version, v23 today; "efficiency"; frozen once shipped)

```sql
CREATE TABLE spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  provider TEXT NOT NULL,                      -- claude | codex
  sdk_session_id TEXT NOT NULL,
  resumed_from TEXT,
  run_key TEXT NOT NULL, seq INTEGER NOT NULL,
  rule TEXT NOT NULL,                          -- §4.1
  source TEXT NOT NULL, work_class TEXT NOT NULL,
  folder TEXT, project TEXT, order_id TEXT, todo_id INTEGER, loop_run_id INTEGER, replay_run_id INTEGER,
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,            -- input + output + cache_read + cache_write
  cost_usd REAL NOT NULL DEFAULT 0,            -- the USD proxy (ADR-0001)
  reading TEXT NOT NULL,                       -- JSON Reading as reported: the session's booked total after this entry
  by_model TEXT,                               -- JSON: the change per model
  streamed INTEGER NOT NULL DEFAULT 0, api_calls INTEGER NOT NULL DEFAULT 0, subagent_calls INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER, model TEXT,
  first_call TEXT,                             -- JSON; the first entry of a fresh query only
  w5h_reset INTEGER, w7d_reset INTEGER         -- epoch seconds as reported; NULL = unknown
);
CREATE INDEX idx_spend_at ON spend (at);
CREATE INDEX idx_spend_session ON spend (sdk_session_id, id);
CREATE INDEX idx_spend_order ON spend (order_id);
CREATE INDEX idx_spend_loop_run ON spend (loop_run_id);
CREATE INDEX idx_spend_replay_run ON spend (replay_run_id);
CREATE INDEX idx_spend_w5h ON spend (w5h_reset);
CREATE INDEX idx_spend_w7d ON spend (w7d_reset);

CREATE TABLE transcript_archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sdk_session_id TEXT NOT NULL, folder TEXT NOT NULL, project TEXT NOT NULL,
  order_id TEXT, todo_id INTEGER, source TEXT NOT NULL,
  trigger TEXT NOT NULL, at INTEGER NOT NULL,
  path TEXT NOT NULL, state TEXT NOT NULL,     -- copied | compressed | failed | pruned
  source_bytes INTEGER NOT NULL, bytes INTEGER, sha256 TEXT,
  pre_tokens INTEGER, post_tokens INTEGER,
  facts TEXT,                                  -- JSON TaskFacts
  detail TEXT
);
CREATE INDEX idx_tarch_session ON transcript_archives (sdk_session_id, id);
CREATE INDEX idx_tarch_at ON transcript_archives (at);

CREATE TABLE replay_entries (
  cohort TEXT NOT NULL, todo_id INTEGER NOT NULL, label TEXT NOT NULL,
  project TEXT NOT NULL, folder TEXT NOT NULL, work_kind TEXT NOT NULL, size TEXT NOT NULL,
  brief TEXT NOT NULL, base_sha TEXT NOT NULL, policy_hash TEXT NOT NULL, acceptance TEXT, verify_mode TEXT NOT NULL,
  recorded TEXT NOT NULL,                      -- JSON: verdict, tokens, tokensSource, interventions, minutes, orderIds
  added_at INTEGER NOT NULL,
  PRIMARY KEY (cohort, todo_id)
);

CREATE TABLE replay_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch TEXT NOT NULL, cohort TEXT NOT NULL, todo_id INTEGER NOT NULL, label TEXT,
  harness_sha TEXT NOT NULL, harness_cfg TEXT NOT NULL,
  order_id TEXT, state TEXT NOT NULL,          -- queued | running | done | skipped | unavailable | failed
  verdict TEXT, tokens INTEGER, interventions INTEGER, minutes REAL,
  fresh_cache_read INTEGER, fresh_input_side INTEGER,
  detail TEXT, started_at INTEGER, ended_at INTEGER
);
CREATE INDEX idx_replay_runs_cohort ON replay_runs (cohort, batch);
CREATE INDEX idx_replay_runs_state ON replay_runs (state);
```

**Ledger methods** (on the `Ledger` interface; parameterized SQL only):
- **Spend:** `bookSpend(row) → id`, `bookedTotal(sessionId) → Reading | undefined`,
  `spendIn({ since, until, folder? }) → rows` (for the book's sums), `costUsdIn(since, until)`,
  `spendByLimitWindow(type, resetsAt)`, `orderTokens(orderId)`, `loopRunTokens(runId)`,
  `sessionFacts(sessionId)`, `pruneSpend(before) → count`.
- **Samples:** `latestRateLimitSamples() → RateLimitInfo[]` (the newest `rate_limit_sample` event per type).
- **Archives:** `insertArchive`, `updateArchive`, `archivesBefore(at)`.
- **Replay:** `putReplayEntry`, `replayEntries(cohort)`, `removeReplayEntry`, `cohorts()`, `startReplayRun`,
  `endReplayRun`, `replayRuns(cohort, batch?)`, `cutRunningReplays(at)`.
- **For `buildEntry`:** `todoReplayFacts(todoId)` gives the newest verdict, the first base, the policy hash, the
  verify mode, the order ids and the minutes. `interventionsFor(orderIds)` uses W0.7's definition plus plan approvals.

`AttentionSource` gains `"docs"`.

## 13. Security, firewall and isolation

1. **Customer firewall.** Ingress, inbox-drafting and `CUSTOMER_CHAT` runs are booked (source `ingress`, background).
   They are never archived and never get the carrier change. Replay deps strip the side-effect tools, and replay
   orders stay out of the task history.
2. **The archive holds raw transcripts.** It sits under the engine's data folder, with folders 0700 and files 0600.
   It is never sent anywhere, never indexed, and it is pruned. Workers run as the engine's user (ADR-0084 D3), so a
   worker can read it the same way it can read `~/.claude/projects` today: the fence is tool-level only.
3. **Env.** The scrub keeps the new env names (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`,
   `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`), like #1194's shell timeouts. No secret is added.
4. **Replay.** It uses local worktrees only, and the engine runs no git remote command. The governor still denies
   `git push` on this autonomous path (ADR-0069/0081). Branches are deleted after each run.
5. **Engine commands.** The `git log` of the docs gate and the reads for the task facts go through the bounded git
   readers. The probes are tests; the engine never runs them.
6. **Governor.** It is unchanged. The system-prompt append carries the same rules the brief carried, so no rule gets
   weaker, and `snapshot: false` keeps them on resumed sessions.
7. **SQL** is parameterized only.

## 14. Config

There is one reader for each section; a bad value keeps its default. Every key gets a `docs/CONFIG.md` row. Config is
read at boot.

- **`spend`** (`src/engine/efficiency-cfg.ts`, `readSpendCfg`): `keepDays` 0 (keep) · `rateLimitSampleEveryMs`
  900000 · `windowGuard` `"off"` (`"off"`, `"observe"` or `"enforce"`).
- **`briefs`** (`readBriefsCfg`): `carrier` `"brief"` (`"brief"` or `"system"`) · `excludeDynamicSections` `true`
  (used in `system` mode only).
- **`context`** (`readContextCfg`): `live` `false` · `compactFacts` `false`.
- **`transcripts`** (`readTranscriptsCfg`):
  - `archive`: `{ enabled: false, dir: "data/transcripts", keepDays: 30 }`. A relative `dir` is resolved against the
    engine folder; an absolute one is kept.
  - `localGc` `false`. It reads as `true` only together with `archive.enabled`; otherwise it reads as false and one
    `config_warning` event is recorded at boot (`recordConfigRefusals`).
  - `factsDirtySample` 10 · `factsMaxChars` 1500.
- **`subagents`** (`readSubagentsCfg`): `planner`, `implementer`, `backend` and `frontend`, each `{ maxTurns: 0,
  autoCompactWindow: 0 }` (0 = none).
- **`workers.<path>`** (the existing reader in `config.ts`) gains:
  - `subagentCacheTtl`: unset, `"5m"` or `"1h"`;
  - `maxConcurrentSubagents`: unset or an integer ≥ 0 (0 = no limit);
  - `taskBudgetTokens`: unset or an integer ≥ 1.
- **`docsAudit`** (`readDocsAuditCfg`): `claudeMdMaxLines` 200 ·
  `adrDir` `"docs/adr"` · `rulesDir` `".claude/rules"` · `checkLinks` `true` · `lookbackHours` 24 ·
  `maxFiles` 0 (none) · `maxFileBytes` 1048576.
- **`replay`** (`readReplayCfg`): `enabled` `false` · `worktreeRoot` = `<tmpdir>/neo-replay`, read when the config is
  read; an absolute path is kept.
- **`contextPolicy.maxTurns`**: 100 (was 200). It now counts responses.
- **`engineTimeouts`** (`limits.ts`, `readEngineTimeoutsCfg`) gains `contextUsageMs` 5000 and `archiveHookMs` 60000
  (0 = none).
- **`limits.ts`** gains `MAX_COUNT = 2_147_483_647` (no limit for a count an API needs as a number) and `nonNegCount(v,
  dflt)`.

## 15. Acceptance criteria (each is one failing test first)

**K — SDK facts** (K.1–K.7 are live: skipped without `NEO_SDK_LIVE=1`; each records its answer in `docs/sdk-notes.md`)
- K.1 A one-turn query ends with total T1. A `resume` of it, with one more turn, records whether its first result's
  total is ≥ T1. The same is recorded for `total_cost_usd`.
- K.2 `resume` + `forkSession`: the fork's first result total is compared with T1, and the fork's session id differs.
- K.3 A streaming session starts `sleep 20 && echo <nonce>` with `run_in_background` and ends its turn. The probe
  records whether `task_notification` streams while the session is idle, whether a new turn starts with no input, and
  when `session_state_changed: idle` arrives.
- K.4 With `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1`, a forced `/compact`: the PreCompact hook's copy has the size from
  before compaction. The probe records the transcript's line count and size before and after, and whether the old
  content is gone.
- K.5 (only when Codex is configured) Two turns with the same long prefix: turn 2 reports `cached_input_tokens ≤
  input_tokens`.
- K.6 Two fresh queries in two folders, with the same rules and different order text: the second query's first-call
  cache read, in `brief` mode and in `system` mode.
- K.7 `getContextUsage({ detail: "summary" })` on a session at rest returns `totalTokens`, `maxTokens`, `percentage`
  and the categories. Its latency is recorded.
- K.8 (unit) `task_started`, `task_progress` and `task_notification` each pulse `onHeartbeat` once.
  `runningCallAlive` counts a call that has a task id. This pins today's handling.

**F — Foundation**
- F.1 A ledger at the previous version, with rows, migrates to the new version: the same row counts and a
  `.bak-v<prev>` file. The four tables are empty. Reopening runs nothing. The previous version's migration test is
  pinned to its version.
- F.2 The §12 methods:
  - `bookSpend` inserts one row and returns its id.
  - `bookedTotal` returns the newest row's reading for the session.
  - `spendIn` respects its bounds and its folder.
  - `costUsdIn` sums the proxy.
  - `orderTokens` and `loopRunTokens` sum their rows.
  - `sessionFacts` gives the newest context reading, the response count and the first and last times.
  - `pruneSpend` keeps newer rows.
  - Archive and replay rows round-trip.
  - `latestRateLimitSamples` gives the newest event per type.
  - `todoReplayFacts` and `interventionsFor` match a fixture.
- F.3 Each §14 reader returns its defaults for `undefined` and keeps the default for each bad value. 0 means none for
  the caps. `transcripts.localGc: true` without `archive.enabled: true` reads as `false`, and one `config_warning` event
  (`key: transcripts.localGc`) is recorded at boot: `loadConfig` returns the refusals in `configRefusals` and the daemon
  writes them with `recordConfigRefusals` (as for W7's `memory_retired_config`).
- F.4 The default of `contextPolicy.maxTurns` is 100; an explicit value wins.

**A — Accounting** (review focus 10)
- A.1 `spendDelta`: one case per row of §4.1, plus `partialDelta`, per-model deltas and the USD proxy.
- A.2 The tally:
  - Two messages with one id count once, with the largest value of each field.
  - A helper frame counts toward `subagentCalls` and the streamed total, never toward the context reading.
  - The first main-thread call of a query is kept.
  - A message without an id counts once.
  - `pending()` is true after a message and false after `take()`.
- A.3 `codexReading` maps input net of cached input, clamped at 0, under the documented constant. Junk gives
  `undefined`.
- A.4 A fresh query with two results books two entries whose sum equals the last reading. `RunResult.tokens` equals
  that sum.
- A.5 Resumed and other first readings:
  - A resumed query whose first reading is the booked total + x books x (review focus 10).
  - A restarted query books its reading.
  - An unknown base books the streamed tally, with the reading's cost prorated by tokens (so the meter counts it once).
  - A fork books from the parent's booked total.
  - A zeroed final result books nothing and keeps `RunResult.tokens`.
- A.6 A `/kill` after the last result, with streamed messages pending, books one `partial` entry. The session's
  booked total stays at the last result's reading: the CLI's saved total leaves the aborted turn out, so adding the
  tally would send the next resume to `restarted` and book the history again. A partial with no earlier result keeps
  an empty booked total.
- A.7 A loop of three iterations at 100 each books 300, not 600. `maxTokens`, `dailyTokens` and `loop_runs` see 300.
- A.8 A consult fork books only its own spend.
- A.9 The meter:
  - `spent()` equals the journal's USD over `budgetWindowMs`.
  - A second meter on the same ledger reports the same.
  - `shouldThrottleBackground` follows ADR-0001.
  - `Meter` has no `note`.
  - A ledger read error holds background work and never holds interactive work.
- A.10 The window guard:
  - `off` never holds.
  - `observe` never holds, and records one `window_guard_would_hold` per (type, reset).
  - `enforce` holds background work (never interactive) while a window with a future reset is at or over the line.
  - A window whose reset has passed is ignored.
  - `hold()` and the hold message name the window, its share and its reset time.
- A.11 Samples:
  - A status or reset change records a sample at once; otherwise at most one per type per
    `rateLimitSampleEveryMs`.
  - `UsageMeter.seed` sets the latest per type, and the daemon seeds it from the ledger at boot.
- A.12 Labels:
  - Each launch path of §4.5 books its source and work class (a table test).
  - A run with no labels books `unlabelled` as background, with one `spend_unlabelled` event per source and local
    day.
  - The sink never throws.
- A.13 `parseTranscriptUsage` counts each response once (a fixture with repeated ids). `contextOccupancy` is
  unchanged.
- A.14 `verifiedStats` takes order tokens from the journal when the order has rows. Otherwise it uses
  `outcomes.tokens` and counts the order as uncorrected.
- A.15 The metrics snapshot:
  - `spendShare` per class and source per day.
  - `windowShare` unchanged: W0.7's test passes unedited.
  - `cacheReadShare`, `freshStartCacheShare` and `minutesPerSolved`.
  - `--corrected` books old `dispatch_end` tokens again per session with `spendDelta`.
  - `--json` matches the text output.
- A.16 The spend book:
  - `window` sums per class and source, and the cache figures.
  - `inLimitWindow` groups by `w5h_reset` and `w7d_reset`.
  - The last-5-hours fallback is labelled.
  - `orderTokens` and `sessionFacts` match a fixture.

**P — Stable prefix**
- P.1 `standingRulesBlock()` is the same string for every size and every call. It holds no folder, project, date, id
  or size word, and it equals today's shared block byte for byte.
- P.2 Nothing lost:
  - For big and standard, every paragraph of `briefForSize(size, t)` is in `standingRulesBlock()` or in
    `orderBody(size, t)`.
  - For quick, the quick workflow text is in `orderBody("quick", t)`. `PUSH_RULE` and `COMPLETE_THEN_ACT_RULE`
    appear exactly once in the body, and the block holds the security, delivery, publication and fence paragraphs.
- P.3 In `brief` mode, `assembleBrief` equals today's dispatch bytes for a matrix of parts (each part present or
  absent), and the existing brief tests pass unedited.
- P.4 In `system` mode the run's `systemPrompt` is `{ type: "preset", preset: "claude_code", append: block,
  excludeDynamicSections: true, snapshot: false }`. The prompt holds no rules paragraph, and the body follows the
  order of §5.2.
- P.5 Codex in `system` mode: a new thread's input starts with the block; a resumed thread's input does not.
- P.6 Loops in `system` mode: the append is the loop rules block, and the iteration prompt is the loop prompt only.
- P.7 The ceilings are in one file with §5.4's numbers. The four old length assertions are gone, and the rest of
  those tests is unchanged.
- P.8 `dispatch_start` records `carrier` and `rulesHash`. A fresh query's first spend entry holds `first_call`.
- P.9 `workers.<path>.subagentCacheTtl` reaches the settings flag layer as `subagentPromptCacheTtl`; unset, it is
  absent.

**C — Context**
- C.1 `measureContext` from the journal: occupancy is the context tokens ÷ the window, `turns` is responses, and age
  and idle come from the first and last entries. It matches the fixture.
- C.2 With no journal rows it reads the transcript, counting each response once (a fixture with repeated ids).
- C.3 Live reading:
  - With `context.live` and a live control, the settle decision uses `getContextUsage`.
  - A timeout or an error falls back.
  - One `context_usage` event records the categories.
- C.4 The checkpoint watch ignores helper-agent frames.
- C.5 A resumed project session records `(gap, hit)` from its first main-thread call, without counting transcript
  lines.
- C.6 A compact boundary records one `context_compacted` event with pre and post tokens and fills the archive row.
- C.7 The archive:
  - PreCompact copies the transcript and records the row (sizes, task facts).
  - Compression runs in the background; it records the bytes and the sha256 and removes the plain copy.
  - It never runs on ingress, consult, review, judge or summary paths.
  - The hook never throws.
- C.8 An archive failure records `transcript_archive_failed` and sends one alert line per session and local day.
- C.9 The GC env is set only when the archive and GC are both on and the path archives; it is absent otherwise.
- C.10 Pruning removes files and rows older than `keepDays`; 0 keeps them.
- C.11 With compact facts on, a SessionStart hook with source `compact` returns the facts as `additionalContext`
  within the cap; with them off, it returns nothing.

**S — Helper agents**
- S.1 The caps default to none. A configured `maxTurns` or `autoCompactWindow` reaches the agent definition.
- S.2 `maxConcurrentSubagents`: unset → no env; 0 → `MAX_COUNT`; N → N. The scrub keeps the name.
- S.3 `taskBudgetTokens` → `taskBudget: { total }`; unset, it is absent. A `budget_exhausted` result ends with the
  line that names the knob. On Codex it is dropped with a compatibility warning.
- S.4 Every engine-shipped agent's prompt ends with `RETURN_CONTRACT`, exactly once.
- S.5 A spawn the CLI refuses at its cap records one `subagent_refused` event.

**D — Docs audit**
- D.1 Each finding kind appears on a fixture folder. A clean folder has none. An unreadable file gives no finding and
  one event. The audit never throws.
- D.2 The `docs-audit` built-in:
  - It is script-only, books zero spend and runs while the folder is busy.
  - It raises items for new findings and resolves them when they are fixed.
  - In observe mode, it lists the items without raising them.
- D.3 The `docs-changed` gate:
  - With no commit in the lookback, it skips quietly.
  - With commits, it fires, and its context is the commit list and the findings.
  - A non-git folder is a gate error.
  - `docs-sweep` uses this gate.
- D.4 A custom loop with `gateBuiltin: "docs-audit"` validates. `docs/loops/docs-audit.example.json` validates
  through `tools/create-loop.ts`.

**R — Replay cohort**
- R.1 `buildEntry` fills every field of §10.1. A todo with no verdict, no base or no policy is skipped with its
  reason.
- R.2 `tools/replay.ts cohort add|list|remove` and `report` work against a temp ledger, and `report --json` matches
  the text.
- R.3 A batch run:
  - With `replay.enabled: false`, `/replay run` is refused with the reason. Only the admin may use it.
  - One entry runs at a time, as background work.
  - The worktree starts at the recorded base on `replay/<batch>-<todo>` and carries no side-lane text.
  - The recorded policy is frozen, and the recorded verify mode is used.
- R.4 Replay deps:
  - There are no notes, no project messages, no dispatch tool, no file sending and no `remember`/`forget`.
  - The `ask_operator` stub answers and counts.
  - Escalations are denied and counted.
  - Plans never wait.
- R.5 After each run the worktree is gone and its branch deleted, also after a throw. No git remote command runs, and
  `git push` is denied on this path.
- R.6 Each entry of each batch gets one row with the verdict, tokens, interventions, minutes, harness sha and config
  hash. A run cut by a new engine process is marked `unavailable` at boot, and its worktree is removed.
- R.7 The report compares the recorded run with each batch, per entry, per label and in total.
- R.8 A replay order never enters the task history (`REPLAY_CHAT`).

**U — Surfaces**
- U.1 `/usage` shows the §11.1 lines, from the persisted limits, the journal and the counted-once transcripts.
  Numbers are LTR isolates, and lines with no data are left out.
- U.2 The console usage view shows the new cards from the AR and EN catalogues, and the RTL render test shows every
  number LTR.
- U.3 `/replay list|run|stop|report` is admin-only. A refusal names its reason.
- U.4 Each docs attention kind has a needs-you table entry (housekeeping) and AR+EN `att.kind.*`, `att.why.*` and
  `att.next.*` keys.

## 16. Edge cases

1. **A resumed session whose transcript saved no totals** (an older CLI): rule 8 books the reading. The streamed floor
   keeps "continued" and "restarted" apart.
2. **A fork of a session the engine never booked** (the operator's own CLI session): rule 6 books the streamed tally.
3. **A `/clear` inside a project session:** rule 4.
4. **A crash result with zeros:** rule 1. The run keeps its last numbers.
5. **`/kill` in the middle of a turn:** a `partial` entry from the tally.
6. **A result with the same counts as the last one:** a `next` entry with zero spend is still booked. It carries the
   time used for idle and the limits.
7. **A Codex id resumed under Claude:** today's `resumeMissing` path. The fresh start books `fresh`.
8. **A Codex turn with no `turn.completed`:** it is not booked, and the result line notes it.
9. **A loop with `freshSession`:** every iteration is `fresh`.
10. **A consult fork of an idle session:** `continued` from the parent's booked total, so it books its own spend only.
11. **The first hours after go-live:** the journal starts empty, so the window counts from go-live. That is lower
    than today's double-counted figure, and `/usage` names the start date.
12. **The ledger is locked while booking:** nothing is booked for that entry. The run's numbers stay right, and one
    fault is reported.
13. **An entry whose `at` lies in the future** (clock skew): windows use `at` as recorded.
14. **A sample with utilization over 1:** it is read as a percent.
15. **A window whose reset has passed:** the guard ignores it. The next sample brings the new reset.
16. **The guard holds while the operator works:** interactive work runs. Background work is held, and the message
    gives the reset time.
17. **No 5-hour sample has ever been seen:** the "last 5 hours" label is used.
18. **`system` mode on a session first started in `brief` mode:** its history keeps the old brief's rules, and the
    append adds them to the system prompt. The text appears twice, which is harmless.
19. **`system` mode with a size change on a resumed session:** only the body changes.
20. **`system` mode on Codex:** the block leads only the first input of a thread.
21. **Team dispatch and side lanes:** the body carries the team or lane text; the block is the same.
22. **`excludeDynamicSections`:** the working folder moves to the first user message. The governor fences in code
    either way.
23. **A missing brief part** (no notes, no tools hint): no empty header.
24. **A huge transcript** (hundreds of MB): `copyFile`, then a streamed gzip in the background. The hook waits only
    for the copy, bounded by `archiveHookMs`.
25. **A full disk:** the copy fails, so an event and an alert follow. If GC is on, the CLI still trims, because the
    hook cannot stop it. That is why GC is off by default and needs a week of clean archives first (§17).
26. **Two compactions in one session:** two rows and two files.
27. **A compaction during a replay run:** archived like a dispatch, when the archive is on.
28. **A repository with no `docs/adr`:** no ADR findings. With no `CLAUDE.md`: no `claude_md_long`.
29. **A docs finding that gets fixed:** the next audit resolves its item.
30. **The `docs-changed` gate on a folder that is not a git repository:** a gate error (W2's convention), and no
    worker runs.
31. **A replay base commit that git has garbage-collected:** skipped when the entry is added; `unavailable` at run
    time.
32. **A replay while the project's main lane works:** the replay has its own worktree, the governor fences writes to
    it, and the main checkout is never touched.
33. **A replayed bug todo:** the cause tool and the reproduction run as in a real bug order, under the recorded
    policy.
34. **A replay batch cut by a new engine process:** the rows become `unavailable`, and the worktrees are removed at
    boot.
35. **A cap of 0 against an unset cap:** 0 means no limit (`MAX_COUNT`); unset means the CLI's default. `CONFIG.md`
    says so.
36. **`taskBudgetTokens` on a Codex path:** dropped with a compatibility warning.
37. **A helper refused by the concurrency cap:** the lead sees the CLI's text, and one event is recorded.
38. **The operator sets `contextPolicy.maxTurns: 200` explicitly:** it is kept, and it now counts responses.

## 17. Rollout (the operator's steps after the build is live)

1. Go live with everything off. The migration runs, with a backup first. The journal and the journal meter start.
   Numbers drop because the double counts are gone. `/gated` names ADR-0090 and ADR-0091.
2. The probe answers are already in `docs/sdk-notes.md` (T1).
3. For one week, read the spend shares and cache shares in `/usage`, with `spend.windowGuard: "observe"` (D-W4-1 b).
   Then set `"enforce"` if the records support it.
4. Build a first cohort from the observe week's Neo todos: one each of bug, feature, cross-service and no-defect where
   they exist. Set `replay.enabled: true` and run batch A with `briefs.carrier: "brief"`. Set `"system"`, make it
   live, run batch B and read the report (D-W4-2 b).
5. Set `transcripts.archive.enabled: true`. After a week of clean archives (no failure events), and if K.4 allows it,
   set `transcripts.localGc: true`.
6. Set `context.live: true` and `context.compactFacts: true` after reading a week of `context_usage` events.
7. `/loop docs-audit on`; `/loop docs-sweep on`. The sweep now skips quiet days.
8. Set the helper caps and `subagentCacheTtl` only when the journal shows a reason, for example cache misses of the
   implementer.
9. Once `system` mode has proven itself, file a todo to remove `brief` mode and its ceilings.

## 18. Parallel build groups (file ownership; details in the plan)

- **K:** T1 (the probes) comes first.
- **F, partly in order:** T2 → T3 → T4. T5 runs beside T3–T4. T6 runs after T2 and T5, and T7 after T6.
- **P, in parallel after F,** each task owning its files: T8 `spend-book.ts` · T9 `budget.ts` · T10 `usage.ts` · T11
  `context-meter.ts` + `context-policy.ts` + `context-checkpoint.ts` · T12 `standing-rules.ts` + `brief-sections.ts`
  + the `dispatch.ts` constants + the ceiling tests · T13 `transcript-archive.ts` · T14 `docs-audit.ts` · T15
  `replay.ts` + `chats.ts` · T16 `worker-profile.ts` + `agent-teams.ts` (after T12).
- **G, in lanes after P:**
  - α: T17 → T18 → T19 (`dispatch.ts`, `ingress.ts`, `lane-worktree.ts`, `verify-hub.ts`,
    `history/firewall.ts`);
  - β: T20 (`pipeline.ts`, `consult.ts`, `review.ts`, `todo-summary.ts`, `context-policy.ts`);
  - γ: T21 (`project-loop.ts`, `loops.ts`, `goal.ts`, `loop-gate.ts`, `loop-types.ts`).
- **W, after G:**
  - δ: T22 → T23 → T24 (the attention files, the catalogues, `commands.ts`, `dashboard.ts`, `app.ts`, the tools,
    `verify-metrics.ts`);
  - ε: T25 (`daemon.ts`).
- **D:** T26.

## 19. Out of scope and rejected

- **Later phases:** W5 hosts, W6 cross-project and W8. A code index is cut (roadmap §3.1).
- **Removing `brief` mode** is a later todo, after `system` mode has proven itself.
- **A second search agent,** and with it `omitClaudeMd` (§7.4).
- **Rejected in ADR-0090:** estimating a window's capacity; the SDK's experimental usage call; credit or overflow
  accounting; dollars as a metric.
- **Rejected in ADR-0091 and the world-class plan:** cheaper models on code-writing paths; a model router in the
  engine.
- **An engine nudge for an unread background result:** only if K.3 says "no wake", and then as its own todo.
- **A note for a separate check:** `CONSULT_CHAT` (`consult.ts`) and `CUSTOMER_CHAT` (`chats.ts`) are both -3. This is
  outside W4. `REPLAY_CHAT` avoids both.

## 20. Files

**New:**
- `src/engine/spend.ts`, `spend-sink.ts`, `spend-book.ts`, `efficiency-cfg.ts`, `context-meter.ts`,
  `transcript-archive.ts`, `docs-audit.ts`, `replay.ts`;
- `tools/replay.ts`;
- `tests/sdk-live/probe-kit.ts` and `tests/sdk-live/*.live.test.ts`;
- `docs/loops/docs-audit.example.json`;
- tests for each new module, plus `tests/brief-carrier.test.ts` and `tests/brief-ceilings.test.ts`.

**Changed:**
- `src/engine/`: `ledger-migrations.ts`, `ledger.ts`, `limits.ts`, `session-runner.ts`, `worker-env.ts`,
  `budget.ts`, `usage.ts`, `context-policy.ts`, `context-checkpoint.ts`, `standing-rules.ts`, `brief-sections.ts`,
  `dispatch.ts`, `ingress.ts`, `lane-worktree.ts`, `verify-hub.ts`, `history/firewall.ts`, `chats.ts`,
  `pipeline.ts`, `consult.ts`, `review.ts`, `todo-summary.ts`, `worker-profile.ts`, `agent-teams.ts`,
  `project-loop.ts`, `loops.ts`, `goal.ts`, `loop-gate.ts`, `loop-types.ts`, `attention-actions.ts`,
  `attention-explain.ts`, `needs-you.ts`, `commands.ts`, `dashboard.ts`, `verify-metrics.ts`;
- `src/config.ts`, `src/daemon.ts`;
- `src/frontends/web/app.ts` and the catalogues (`locales/en|ar/console.json`);
- `tools/metrics-snapshot.ts`;
- `docs/CONFIG.md`, `docs/metrics.md`, `docs/loops.md`, `docs/sdk-notes.md`, `docs/HISTORY.md`, `CONTEXT.md` (§21, in
  T26);
- the length assertions of `tests/dispatch.test.ts`, `tests/standing-rules.test.ts`, `tests/size-briefs.test.ts` and
  `tests/tools-for.test.ts`;
- the previous version's migration test.

## 21. Terms for CONTEXT.md

For the "World-class plan (ADR-0084 onward)" section. Task T26 adds them; this design does not edit `CONTEXT.md`.

**Spend entry** (ADR-0090):
What one SDK result (a Claude turn) or one Codex turn cost, booked once in the ledger: its tokens, the USD proxy, the
session, the run and the work class that spent it. It holds the change from the session's booked total, never the
running total.
_Avoid_: cost row, usage row, charge (the window budget's word)

**Booked total**:
The last running total booked for an SDK session. The next result of that session is measured from it, also after a
resume or a fork, so no history is booked twice.
_Avoid_: watermark, baseline, cumulative

**Limit window**:
One of the subscription's rate-limit windows (5-hour, 7-day, per-model 7-day), known by its reset time. Anthropic
reports how much of it is used.
_Avoid_: window budget (the engine's own USD device), quota, rate limit (that is a refusal)

**Window share**:
How much of a limit window is used, as Anthropic reports it: a fraction from 0 to 1, given near the limit or with a
warning. One per limit window.
_Avoid_: utilisation (fine as the SDK field name in code), usage, quota

**Spend share**:
A part of the tokens Neo booked in one limit window: interactive against background, or one source against the rest.
Measured from spend entries and shown beside the window share. It never estimates how big the window is.
_Avoid_: window share (that is Anthropic's figure), cost split

**Window guard**:
A throttle on the window share instead of the window budget. While a limit window is at or over the reserve line, the
engine holds background work. Off, observing or enforcing; it never holds the operator's own work.
_Avoid_: rate limit (Anthropic's refusal), cap, pause

**Stable prefix** (ADR-0091):
The start of a worker's prompt that is the same for every dispatch: Claude Code's system prompt with Neo's rules block
appended, holding no folder, order, time or id, so the prompt cache serves it to each new session. In a Codex run, it
is the rules block at the start of the input.
_Avoid_: preamble (the brief-carried form), header

**Transcript archive**:
The engine's compressed copy of a worker's transcript, taken just before the SDK compacts it and kept for a set time,
so the CLI may trim the live file. It is never searched; the task history is the one searchable archive.
_Avoid_: backup, history, log

**Docs audit**:
The engine's zero-token check of a project's instruction and decision files: a long CLAUDE.md or memory index, a rule
file without path scopes, an ADR superseded without saying so, a duplicate ADR number, a link to a missing file. Its
findings are housekeeping items.
_Avoid_: docs sweep (the model loop that edits docs), lint

**Replay cohort**:
A named, fixed set of past todos with recorded verdicts. Each is run again from its starting commit, under its frozen
policy, with the current harness, so a harness change is compared like for like on verdict, tokens, interventions and
time.
_Avoid_: benchmark, test set, eval

**Replay run**:
One cohort entry run again in its own worktree, with no operator surfaces. Its questions get a fixed answer and are
counted, and nothing leaves the host.
_Avoid_: rerun, retry (that is a todo's)

**Return contract**:
The shape of the final report every helper agent Neo ships must give: findings or changes as `path:line` items, the
commands run and their result, what is open, and no pasted files.
_Avoid_: summary format, output spec

## 22. Build tasks (tick when done)

In build order. The brief of each task is in `docs/superpowers/plans/2026-11-06-wcca-w4.md`. Each task is test-first
and is committed with its box ticked here.

- [x] T1 (K) SDK facts first: resume and fork totals, a parked session with a background task, transcript trimming and the PreCompact order, Codex cached input, the carrier's first-call cache read, the live context call — files: `tests/sdk-live/probe-kit.ts`, `tests/sdk-live/*.live.test.ts`, `docs/sdk-notes.md`; tests: K.1–K.7 (live, skipped without `NEO_SDK_LIVE=1`)

**Checkpoint K:** the answers are in `docs/sdk-notes.md`; stop and amend this spec if K.1, K.2 or K.4 contradict it

- [x] T2 (F) Spend core: the delta rule, the stream tally, the Codex reading — files: `src/engine/spend.ts`; tests: `tests/spend.test.ts` (A.1–A.3)
- [x] T3 (F) Ledger migration at the next free version (v23 today): spend, transcript archives, replay entries and runs — files: `src/engine/ledger-migrations.ts`; tests: `tests/ledger-migrations.test.ts`, the previous version's test pinned (F.1)
- [x] T4 (F) Ledger methods: spend, booked totals, windows, archives, replays, latest samples; the `docs` attention source — files: `src/engine/ledger.ts`; tests: `tests/ledger-w4.test.ts` (F.2)
- [x] T5 (F) Config: spend, briefs, context, transcripts, helper agents, docs audit, replay, engine timeouts, `maxTurns` 100 — files: `src/engine/efficiency-cfg.ts`, `src/engine/limits.ts`, `src/config.ts`, `docs/CONFIG.md`; tests: `tests/efficiency-cfg.test.ts`, `tests/limits.test.ts`, `tests/config.test.ts` (F.3, F.4)
- [x] T6 (F) Session runner, accounting: one entry per result and turn, own-spend results, labels, main-thread usage, the first call, partial spans, refused helper spawns — files: `src/engine/session-runner.ts`, `src/engine/spend-sink.ts`; tests: `tests/session-runner-spend.test.ts` (A.4–A.6, K.8, S.5, the runner halves of C.4 and P.8)
- [x] T7 (F, after T6) Session runner, context and options: PreCompact and SessionStart hooks, the compact boundary, the live context call, the system prompt option, helper-agent settings and env, samples on change — files: `src/engine/session-runner.ts`, `src/engine/worker-env.ts`; tests: `tests/session-runner-context.test.ts` (P.9, S.2, S.3, the sample half of A.11, the runner halves of C.6, C.7, C.9, C.11 and P.4)

**Checkpoint F:** tsc + tests green, commit

- [x] T8 (P) Spend book: the ledger sink, the default sink, windows, shares, cache figures — files: `src/engine/spend-book.ts`; tests: `tests/spend-book.test.ts` (A.16, the sink half of A.12)
- [x] T9 (P) The meter on the journal and the window guard — files: `src/engine/budget.ts`; tests: `tests/budget-ledger.test.ts` (A.9, A.10)
- [x] T10 (P) Transcript usage counted once per response; limits seeded from samples — files: `src/engine/usage.ts`; tests: `tests/usage.test.ts` appended (A.13, the seed half of A.11)
- [x] T11 (P) Context meter: journal first, live when offered, transcript fallback once per response; the checkpoint watch on the main session only — files: `src/engine/context-meter.ts`, `src/engine/context-policy.ts`, `src/engine/context-checkpoint.ts`; tests: `tests/context-meter.test.ts`, `tests/context-checkpoint.test.ts` appended (C.1, C.2, the unit half of C.3, C.4)
- [x] T12 (P) Rules block, order bodies, one brief assembly, one ceilings file — files: `src/engine/standing-rules.ts`, `src/engine/brief-sections.ts`, `src/engine/dispatch.ts` (paragraph constants only), `tests/brief-carrier.test.ts`, `tests/brief-ceilings.test.ts`, the length assertions of four test files (P.1, P.2, P.3, P.7)
- [x] T13 (P) Transcript archive: copy, compress, record, prune, task facts, compact facts — files: `src/engine/transcript-archive.ts`; tests: `tests/transcript-archive.test.ts` (C.7, C.8, C.10, the core half of C.11)
- [x] T14 (P) Docs audit checks — files: `src/engine/docs-audit.ts`; tests: `tests/docs-audit.test.ts` (D.1)
- [x] T15 (P) Replay core: entries, the replay deps, the comparison and the report — files: `src/engine/replay.ts`, `src/engine/chats.ts`; tests: `tests/replay.test.ts` (R.1, the unit half of R.4, R.7)
- [x] T16 (P, after T12) Helper-agent caps and return contracts — files: `src/engine/worker-profile.ts`, `src/engine/agent-teams.ts`; tests: `tests/worker-profile.test.ts`, `tests/agent-teams.test.ts` appended (S.1, S.4)

**Checkpoint P:** tsc + tests green, commit

- [x] T17 (G-α) Dispatch accounting and context: labels, the meter without `note`, the context meter at the gate, the ingress labels — files: `src/engine/dispatch.ts`, `src/engine/ingress.ts`; tests: `tests/dispatch-spend.test.ts` (the dispatch and ingress rows of A.12, the call-site half of A.9, the gate half of C.1)
- [x] T18 (G-α, after T17) Dispatch carrier: `assembleBrief`, the system prompt, the Codex input, the carrier on `dispatch_start` — files: `src/engine/dispatch.ts`; tests: `tests/dispatch-carrier.test.ts` (P.4, P.5, P.8)
- [x] T19 (G-α, after T18) Dispatch archive hooks and replay runs: the recorded base commit, the recorded policy, the replay sink, the history exclusion — files: `src/engine/dispatch.ts`, `src/engine/lane-worktree.ts`, `src/engine/verify-hub.ts`, `src/engine/history/firewall.ts`; tests: `tests/dispatch-replay.test.ts`, `tests/lane-worktree.test.ts` appended (R.3, R.5, R.8, the dispatch half of C.7)
- [x] T20 (G-β) Project sessions, consult, review, summary and handoff: labels, the context meter, the live measure at settle, cache observations from the stream, archive hooks — files: `src/engine/pipeline.ts`, `src/engine/consult.ts`, `src/engine/review.ts`, `src/engine/todo-summary.ts`, `src/engine/context-policy.ts`; tests: `tests/pipeline-spend.test.ts`, `tests/consult-spend.test.ts` (A.8, the wiring half of C.3, C.5, the matching rows of A.12, the project half of C.7)
- [x] T21 (G-γ) Loops: iteration and judge labels, the loop rules carrier, the `docs-audit` and `docs-changed` built-ins, the docs sweep's gate — files: `src/engine/project-loop.ts`, `src/engine/loops.ts`, `src/engine/goal.ts`, `src/engine/loop-gate.ts`, `src/engine/loop-types.ts`, `docs/loops/docs-audit.example.json`; tests: `tests/loops-w4.test.ts`, `tests/loop-gate.test.ts` appended (A.7, P.6, D.2, D.3, D.4, the loop rows of A.12)

**Checkpoint G:** tsc + tests green, commit

- [x] T22 (W-δ) Attention kinds for docs findings, AR+EN — files: `src/engine/attention-actions.ts`, `src/engine/attention-explain.ts`, `src/engine/needs-you.ts`, `src/frontends/web/locales/{en,ar}/console.json`; tests: `tests/needs-you.test.ts`, `tests/attention-explain.test.ts` appended (U.4)
- [x] T23 (W-δ, after T22) The usage command, the dashboard and the console usage view: spend shares, cache figures, persisted limits, AR+EN, numbers LTR — files: `src/engine/commands.ts`, `src/engine/dashboard.ts`, `src/frontends/web/app.ts`, the catalogues; tests: the commands and dashboard tests appended, an RTL render test (U.1, U.2)
- [x] T24 (W-δ, after T23) The replay command and tool, the metrics snapshot and verified stats on the journal — files: `src/engine/commands.ts`, `tools/replay.ts`, `tools/metrics-snapshot.ts`, `src/engine/verify-metrics.ts`, `docs/metrics.md`; tests: `tests/replay-tool.test.ts`, the metrics tests appended (U.3, R.2, A.14, A.15)
- [x] T25 (W-ε) Daemon wiring: the spend book, the journal meter, the default sink, seeded limits, archive pruning, the docs and replay deps, the replay boot sweep — files: `src/daemon.ts`; tests: a daemon wiring test with fakes (R.6, the boot halves of A.11, C.10 and D.2)

**Checkpoint W:** tsc + tests green, commit

- [ ] T26 (D) Docs, examples, the CONTEXT terms, an end-to-end check and the final planner review — files: `docs/CONFIG.md`, `docs/HISTORY.md`, `docs/loops.md`, `docs/metrics.md`, `CONTEXT.md` (§21), the ADR status lines; tests: the full suite and the end-to-end check

**Checkpoint (final):** tsc + tests green, commit; report "built on `dev`, not live" (ADR-0054). Going live, any
merge and the rollout of §17 are the operator's, each with fresh approval (ADR-0081).
