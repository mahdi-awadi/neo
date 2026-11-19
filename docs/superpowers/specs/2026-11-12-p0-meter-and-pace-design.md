# P0 — See the whole subscription and pace it (design)

ADR-0113 · Plan: `docs/superpowers/plans/2026-11-12-p0-meter-and-pace.md` · Master plan: `2026-11-12-best-in-class-super-agent.md` §6 P0.
Approved by the operator on 2026-11-12 (D1: the direct guard is a config option, off by default).

## 1. Intent

Book direct sessions (81% of traffic on 12 Nov) in the same journal, read the real percent, show the weekly pace, alert
on costly patterns, and hold background work that is ahead of pace. Zero model tokens: a script, a control call, arithmetic.

## 2. Proposed CONTEXT.md terms (the lead adds them)

- **Direct session**: a Claude Code session the operator runs himself (entry point `cli`). _Avoid_: CLI session.
- **Meter pass**: one run of `tools/usage/meter.ts book`; it books the growth of changed direct transcripts. **Plan
  reading**: one answer of the SDK usage call, stored as rate-limit samples with `via: "usage"`. _Avoid_: scan, quota call.
- **Pace**: a window's reported share against its elapsed part. **Over pace**: share > elapsed + slack. **Projected
  share**: the share at reset if the last 24 hours repeat; arithmetic on reported shares only. _Avoid_: forecast.
- **Direct guard**: the optional hook that refuses a fork above a context limit in a direct session. **Brief file**
  (fan-out): the one file a lead writes for its helpers: facts, paths, output format.
- Change **Window share**: drop "given near the limit or with a warning"; it now has a number whenever the plan read works.

## 3. Data model

### 3.1 Spend rows for direct sessions (same table, ledger v32)

v32 adds `agent_kind TEXT` and `agent_type TEXT` (nullable) to `spend`, plus `CREATE INDEX idx_spend_run_key ON spend (run_key)`.

| Column | Direct row value |
|---|---|
| `at` | timestamp of the last booked response in the clock hour |
| `provider` / `source` / `work_class` | `claude` / `direct` / `interactive` |
| `sdk_session_id` | `direct:` + the transcript key: main = `direct:<sessionId>`; helper = `direct:<sessionId>/<agentId>` (never the bare id Neo rows use) |
| `run_key` | `direct:<sessionId>` (a session and its helpers share it: "top sessions" group by it) |
| `seq` | the hour number `floor(hourStart / 3,600,000)`; informative, not unique |
| `rule` | `metered` (growth) or `rebased` (zero tokens, new booked total after a shrink) |
| counters, `by_model` | the growth since the transcript's booked total; output is approximate (transcripts) |
| `cost_usd` · `reading` | 0 (ADR-0001 meter unchanged) · the transcript's cumulative reading to this hour (booked total) |
| `api_calls` · `context_tokens`, `model` | responses in the growth · input side and model of the hour's last response |
| `streamed`, `subagent_calls` · `first_call`, `resumed_from`, ids | 0 · NULL |
| `w5h_reset`, `w7d_reset` | the reset of the newest sample whose window holds `at` (`[R − L, R)`); else NULL |
| `agent_kind`/`agent_type` · `folder`, `project` | `main`/NULL, `fork`/`fork`, `helper`/`Explore` (`agent-<id>.meta.json`) · `cwd`, its basename |

### 3.2 A meter pass (idempotent)

1. Read `usage.*` (no `.env`). Open the ledger with `noMigrate` (wrong version → exit 2, a gate error).
2. `since` = meta `usage.meter.since`; on the first pass set it to `now − backfillDays`. It never moves, so every
   cumulative reading covers the same span. `mark` = meta `usage.meter.passAt` (absent: `since`).
3. A session group = `<project>/<sid>.jsonl` plus `<project>/<sid>/subagents/*.jsonl`. Take every group with any file
   whose mtime ≥ `mark − rescanSlackMs`. Read each file of the group whole.
4. Parse lines with the shared parser (`parseUsageLine`). Keep responses with `at ≥ since`. Merge one message id: the
   largest value per counter; the owner file is the one whose line came first (earliest timestamp; ties: main, then
   name). Drop an id that a line with an entry point not in `entrypoints` (or none) also carries in the group.
5. Per transcript: sort responses; build the cumulative reading `C_h` at the end of each clock hour that has responses.
6. Per transcript, inside one ledger transaction: `B = bookedTotal(key)`. For each `h` ascending: when no counter of
   `C_h` is below `B` and `total(C_h) > total(B)`, book `C_h − B` (rule `metered`) and set `B = C_h`. After the last
   hour: when the final reading has a counter below `B`, book a `rebased` row (zero tokens, `reading` = final).
   Unchanged files book nothing; a growing session books only the hours that grew (a late line in an old hour lands
   in the newest hour). A concurrent pass fails its write (SQLite snapshot) or books what is left; never twice.
7. Findings (§5, 0.3) over the last `usage.alerts.findingHours` → meta `usage.meter.findings`. Meta `usage.meter.passAt`
   = the pass start. Exit 0 with no output (a silent script-only loop); exit 2 on error.

### 3.3 Plan readings (events, ADR-0090 §8)

Data gains `via?: "event" | "usage"`. Types: the SDK's window keys, `model:<display name, lower case>` (`model:fable`),
`extra_usage` (utilization only). `utilization` = percent / 100; `resetsAt` in epoch seconds; money fields dropped.

## 4. Interfaces

```ts
// tools/claude-token-audit.ts (shared parser; the audit uses it too)
export interface UsageLine { id: string; model: string; at: number; entrypoint?: string; sessionId?: string; cwd?: string;
  sidechain: boolean; input: number; output: number; cacheRead: number; cacheWrite: number; write1h: number; write5m: number }
export function parseUsageLine(line: string): UsageLine | "malformed" | "bad-time" | undefined;
export function mergeMax(into: UsageLine, next: UsageLine): void;

// src/engine/direct-meter.ts (pure)
export type AgentKind = "main" | "helper" | "fork";
export interface TranscriptRef { key: string; sessionId: string; kind: AgentKind; agentType?: string; path: string }
export interface HourReading { hour: number; at: number; reading: Reading; responses: number; contextTokens?: number; model?: string }
export function transcriptHours(files: ReadonlyArray<{ ref: TranscriptRef; lines: UsageLine[] }>,
  o: { since: number; entrypoints: readonly string[] }): Map<string, HourReading[]>;
export function meterBookings(hours: readonly HourReading[], booked: Reading | undefined): Array<{ rule: "metered" | "rebased"; hour: HourReading; spent: Reading }>;
export interface MeterFinding { kind: "usage_fork_context" | "usage_session_burn"; key: string; runKey: string; project: string; value: number; at: number }
export function meterFindings(/* same files */, o: { since: number; helperStartTokens: number; sessionTokensPerHour: number }): MeterFinding[];
export const METER_KEYS = { since: "usage.meter.since", passAt: "usage.meter.passAt", findings: "usage.meter.findings" } as const;

// src/engine/plan-usage.ts — the ONLY file that names the unstable method
export const PLAN_USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";
export interface PlanWindow { type: string; utilization: number | null; resetsAt: number | null }
export function parsePlanUsage(raw: unknown): { available: boolean; subscriptionType: string | null; windows: PlanWindow[] } | undefined;
export function readPlanUsage(q: unknown, timeoutMs: number): Promise<PlanWindow[] | undefined>; // never throws
export function configurePlanUsage(c: { read: boolean; everyMs: number; timeoutMs: number }): void;
export function claimPlanUsage(now: number): boolean; // true at most once per everyMs, engine-wide

// src/engine/pace.ts (pure). WINDOW_LENGTH_MS: five_hour 5 h; seven_day*, model:* 7 days (definitions, not sizes)
export interface ShareSample { type: string; share: number; resetsAt: number; at: number }
export interface Pace { type: string; share: number; resetsAt: number; sampledAt: number; elapsed: number; daysLeft: number; gained24h?: number; projected?: number }
export function shareSamples(events: readonly EngineEvent[]): ShareSample[];
export function paceOf(samples: readonly ShareSample[], type: string, now: number, maxAgeMs: number): Pace | undefined;
export function overPace(p: Pace, slack: number): boolean;

// src/engine/budget.ts: Hold += { kind: "pace"; type; share; elapsed; resetsAt }
// createLedgerMeter({ ..., pace?: () => { mode: WindowGuardSetting; slack: number; windows: readonly string[]; facts(type: string, now: number): Pace | undefined } })
// src/engine/ledger.ts: SpendInput/SpendRow += { agentKind?: AgentKind; agentType?: string }; spendSums(f, opts?: { excludeSources?: readonly string[] })
spendTop(f: { limitWindow: SpendLimitWindow; resetsAt: number } | { since: number; until: number }, n: number):
  Array<{ runKey: string; source: string; project?: string; total: number; forkTotal: number }>;
latestRateLimitShares(): RateLimitInfo[]; // newest sample WITH a number per type
```

## 5. Behaviour per step

**0.1 Meter.** §3.2. Loop `usage-meter`: script-only, hourly, gate `bun --no-env-file tools/usage/meter.ts book`,
`gateTimeoutMs` 600000. `meter.ts report --since <iso> [--until <iso>] [--json]` writes nothing; it prints totals per
session, kind and model, and the findings (the acceptance and replay tool).

**0.2 Plan reading.** After a `result` message of a Claude run on subscription auth, the runner calls
`claimPlanUsage(now)`; when true it calls `readPlanUsage(queryObj, timeoutMs)` without awaiting the stream. Each window
goes to `rateLimitSampleSink()` (`via: "usage"`) and `handlers.onRateLimit` (the in-memory meter). `usage.ts`
`noteRateLimit`/`seed`: same type, same `resetsAt`, no number → keep the old number. Boot also seeds `latestRateLimitShares()`.

**0.3 Pace line, split, alerts.**
- Pace line (each window in `usage.pace.windows`, plus every `model:*` window with a number):
  `week 58% used (2.4 days left) · +18% in 24 h · 101% at reset if the last 24 h repeat`.
- Split line (the 7-day window by `w7d_reset`): `this week: Neo workers 34% · direct 66% · top: eticket-v3 fork 795M · …`
  (spend shares of booked tokens; top three by `run_key`).
- Where: `/usage` (`commands.ts` `renderMeter`), the console usage card and header (`dashboard.ts` `spendView` +
  `usage-render.ts`, `app.ts`, both locale catalogues), the daily digest (`renderDigest`, one line, only with a number).
  Numbers are LTR isolates (`ltrIsolate`; the console as `tests/console-usage-rtl.test.ts` checks today).
- Alert kinds (engine producer, project = the Neo folder's name, key in brackets):
  `usage_pace_projected` [type:resetsAt] when `projected ≥ usage.alerts.projectedShare`;
  `usage_model_week` [type:resetsAt] when a `model:*` share ≥ `usage.alerts.modelWeekShare`;
  `usage_fork_context` [transcript key] when a helper's first response has input side ≥ `usage.alerts.helperStartTokens`;
  `usage_session_burn` [runKey:hour] when one session's tokens in a clock hour ≥ `usage.alerts.sessionTokensPerHour`.
  When `runEngineProducer` opens one of these, the daemon sends one line with `alertOperator` (`daemon.ts:411`).
  Items resolve when the finding leaves the window. A `USAGE_KINDS` list of their own, like `MEMORY_KINDS` (no brief).

**0.5 Pace guard.** `createLedgerMeter` checks, after the budget and reserve-line rules, each window in
`usage.pace.windows`: `overPace` → `observe`: one `window_guard_would_hold` event with `rule: "pace"` per window, reset
and local day; `enforce`: hold `{kind:"pace"}`. Missing or stale share: no hold; one `pace_unknown` event per outage.
`heldByReserve` is unchanged, so interactive work never waits. Script-only loops skip throttle checks (`docs/loops.md`
§Gates), so the meter keeps running while background work is held.

**0.6 Direct guard.** `bun --no-env-file <repo>/tools/usage/direct-guard.ts`. Order: `NEO_WORKER=1` → exit 0;
`CLAUDE_CODE_ENTRYPOINT` set and not `cli` → exit 0; read only `usage.directGuard` from `config.json` next to the script's
repo (no `loadConfig`, no `.env`), off → exit 0; stdin `tool_name` `Agent` (or `Task`) with `subagent_type === "fork"`,
else exit 0; context = input side of the newest main-thread response in `transcript_path` (tail, counters only); at or
over the limit → print a PreToolUse `permissionDecision: "deny"` whose reason names the limit and the cheap way (a brief
file and a fresh helper on Sonnet or Opus). Any error → exit 0. Install steps: `docs/usage-meter.md`.

**0.7 Fan-out.** `docs/tools/fanout.md`: kind `cli`, status `candidate` (the operator promotes it), scope `all`. Body:
the lead writes one brief file (facts, paths, output format, where to write); each writer is a fresh helper, never a
fork, on Sonnet or Opus, that reads the brief; each returns a file path and a summary under 2,000 tokens; the lead
reads summaries, opens files only when needed. Active → `tools/catalogue/install.ts` writes `~/.claude/skills/neo-tool-fanout/`.

## 6. Knobs (`config.json` → default; no env layer; restart-gated, except `usage.meter.*` and `usage.directGuard.*`, read per run)

| Knob | Default | Meaning |
|---|---|---|
| `usage.meter.entrypoints` | `["cli"]` | entry points the meter books (read per pass) |
| `usage.meter.backfillDays` | 7 | first pass: how far back `since` starts |
| `usage.meter.rescanSlackMs` | 7200000 | files changed this long before the last pass are read again |
| `usage.meter.projectsDir` | `""` = `~/.claude/projects` | transcript root |
| `usage.plan.read` | false | read the plan windows through the adapter |
| `usage.plan.everyMs` | 3600000 | at most one plan reading per this span, engine-wide |
| `usage.plan.timeoutMs` | 5000 | the reading gives up after this |
| `usage.pace.windows` | `["seven_day"]` | windows the pace line and the pace rule use |
| `usage.pace.maxSampleAgeMs` | 10800000 | an older share counts as unknown |
| `usage.alerts.enabled` | false | raise the four alert kinds |
| `usage.alerts.projectedShare` | 1.0 | projected share that alerts |
| `usage.alerts.modelWeekShare` | 0.7 | per-model weekly share that alerts (Fable) |
| `usage.alerts.helperStartTokens` | 200000 | helper first-call context that alerts |
| `usage.alerts.sessionTokensPerHour` | 200000000 | one session's tokens in a clock hour (12 Nov: 370M to 1,000M per hour) |
| `usage.alerts.findingHours` | 24 | how long a meter finding stays |
| `usage.directGuard.enabled` | false | the hook acts (read by the hook on each call) |
| `usage.directGuard.forkContextTokens` | 200000 | context at or over which a fork is refused |
| `spend.paceGuard` | `"off"` | `off` / `observe` / `enforce` for the weekly pace rule |
| `spend.paceSlack` | 0.05 | share above the elapsed part still on pace |

## 7. Failure modes

- Ledger not at v32 (before the reload): the meter exits 2; the loop reports a gate error once per day.
- A transcript unreadable mid-pass: its group is skipped and counted; the others book; exit 2 after the pass.
- A transcript shrank: a `rebased` row, no tokens; growth after it books normally.
- Copied lines (resume, fork): merged by message id in the group; ids shared with a not-booked entry point dropped.
- No `entrypoint` on a line: not booked; counted as `unattributed` in `report`.
- Usage method missing, renamed, throwing or slow; API-key auth: no reading (no call for API-key auth); `/usage` shows
  the age of the last number.
- Share stale or missing: pace "unknown"; the guard holds nothing; one `pace_unknown` event per outage.
- Hook config unreadable or bad stdin: exit 0, the call goes through.
- Two passes at once: one transcript's write fails on the SQLite snapshot; the next pass completes it; no double booking.

## 8. Acceptance checks

- **A1** `meter.ts report --since 2026-11-12T00:00:00Z --until 2026-11-13T00:00:00Z` gives input-side totals for the
  12 Nov direct sessions within 2% of research §1.3 (eticket-v3 forks 795M, Explore 108M, main 108M; adminli 642M).
- **A2** Two passes, same fixture: the second books 0 rows. **A3** It grows between passes: pass 2 books only the new
  responses, in their hour. **A4** `sdk-ts` lines and ids they share: not booked; Neo sums unchanged. **A5** It shrinks:
  one `rebased` row with 0 tokens; later growth books only the growth.
- **A6** With direct rows present: `costUsdIn`, cache shares, `freshByCarrier`, `orderTokens`, `loopRunTokens` and the
  metrics `tokens` equal their values without them.
- **A7** Adapter: fixture answer → fractions and epoch seconds; money fields absent; missing method, throw, timeout and
  a wrong shape → `undefined` and no throw; at most one call per `everyMs` across sessions.
- **A8** Week over pace: a loop dispatch is held in `enforce`, recorded in `observe`; an interactive order never; a
  stale share holds nothing. **A9** Shares 0.40 (24 h ago), 0.58 now, 2.4 days left → projected 1.012 → one item.
- **A10** The 12 Nov fork fixture, one pass → one `usage_fork_context` item per fork transcript and one alert line each.
- **A11** Hook: knob off → no output; `NEO_WORKER=1` with knob on → no output; on + fork + context ≥ limit → deny JSON;
  `Explore` → no output; garbage stdin → exit 0.
- **A12** `bun test tests/tools-catalogue.test.ts` passes with `docs/tools/fanout.md`. **A13** The Arabic console render
  of the pace and split lines keeps every number in an LTR isolate.
- **A14** No message text, tool input or helper description reaches a spend row, meta, an event or `report` output.

## 9. Rollout

1. Build on `dev`; `bunx tsc --noEmit` and the touched tests green. 2. The operator reloads (v32 and all daemon code).
3. Live probes (§10). 4. The operator sets `usage.plan.read: true`, `usage.alerts.enabled: true`, `spend.paceGuard:
"observe"` for one day then `"enforce"` (step 0.5); each is a reload. 5. Create and enable the loop:
`bun --no-env-file tools/create-loop.ts docs/loops/usage-meter.json` (no reload). 6. Optional, operator only: the hook
and status line install (`docs/usage-meter.md`); promote the fan-out card and run `bun tools/catalogue/install.ts`.

## 10. Live probes (before code depends on unproven behaviour)

- **P1** (`tests/sdk-live/plan-usage.live.test.ts`): a session at rest after one short turn; the call with
  `skipBehaviors: true` returns numbers; print the week, `model_scoped` names, latency; no new assistant line and no
  new `result` (no model call). **P2** (same file): compare `seven_day.utilization` with a stream `rate_limit_event` of
  the same window (percent vs fraction). **P3** (same file): the call after the `result` of a one-shot query.
  P1 and P2 gate `usage.plan.read: true` and the `/100` rule.
- **P4** (manual, a direct session, written to `docs/sdk-notes.md`): the PreToolUse input for `Agent` with
  `subagent_type: "fork"`; the deny shape is honoured; `CLAUDE_CODE_ENTRYPOINT` and `NEO_WORKER` as the hook sees them,
  in a direct session and in a worker. Gate for documenting the hook as working. **P5** (optional): the status line
  input carries `rate_limits`, and its shape. Gate for the optional reader (plan T13).
