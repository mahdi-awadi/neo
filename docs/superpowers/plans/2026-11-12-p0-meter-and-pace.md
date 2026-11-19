# P0 — Meter and pace: implementation plan (12 Nov 2026)

ADR-0113 · Spec: `docs/superpowers/specs/2026-11-12-p0-meter-and-pace-design.md` (§ numbers below point there).
Master plan: `2026-11-12-best-in-class-super-agent.md` §6 P0, steps 0.1 to 0.7. Operator approval: 12 Nov 2026.

**Rules for every task.** TDD: write the named tests first and see them fail. Then the smallest code. Green means
`bunx tsc --noEmit` plus the task's test files (`bun --no-env-file test <files>`); the lead runs the full suite.
Use `bun --no-env-file` for every Bun command. Never read `.env`. Commit per task on `dev`, locally, no push. Every
change is "built on dev, not live" until the operator's reload (ADR-0054). New UI text goes in both locale catalogues;
numbers stay LTR. Every number is a knob from T4. A task touches only the files it owns.

## Order and parallel work

| Wave | Tasks (parallel inside a wave) | Why this order |
|---|---|---|
| 1 | T1, T2, T3, T4, T12 | no shared files |
| 2 | T5 (needs T2, T3, T4), T6 (needs T2, T4), T11 (needs T4) | no shared files |
| 3 | T7 (needs T2, T4, T6) | T7 wires T6's config call in `efficiency-boot.ts` |
| 4 | T8 (needs T2, T7), T10 (needs T5, T7) | no shared files |
| 5 | T9 (needs T8), T14 (needs T5, T11), T13 optional (needs T5 and probe P5) | T9 renders T8's view |

Single owners of shared files, so no two tasks edit them: `src/config.ts` and `docs/CONFIG.md` → T4 (all knobs at once);
`src/engine/ledger.ts` and `ledger-migrations.ts` → T2; the locale catalogues → T9; `session-runner.ts` → T6;
`efficiency-boot.ts` → T7; `src/daemon.ts` → T10; `tools/usage/meter.ts` → T5 (T13 edits it after T5).

## Tasks

### T1 — Live probes for the plan reading (quick) · reload: no
- [x] Goal: prove spec §10 P1 to P3 before T6 is switched on; write P4 and P5 steps for the operator.
- Owns: `tests/sdk-live/plan-usage.live.test.ts`, `docs/sdk-notes.md` (new section "P0 probes").
- Pattern: `tests/sdk-live/context-usage.live.test.ts` and `probe-kit.ts` (`liveSession`, `report`, `SKIP_LIVE`).
- Tests first (skipped without live mode): `P1 plan usage on a session at rest returns windows and makes no model call`;
  `P2 usage-call seven_day unit against a rate_limit_event`; `P3 usage call after a one-shot result`.
- Acceptance: the lead runs the live file once; `docs/sdk-notes.md` records keys, numbers, latency, unit, and whether
  the transcript gained an assistant line. P4 (hook input, deny shape, env in a direct session and a worker) and P5
  (status line `rate_limits`) are written as manual steps with a result line left open.
- Deps: none. Size: quick.

### T2 — Ledger v32 and the spend types (standard) · reload: yes (migration at boot)
- [x] Goal: direct rows fit the one journal (spec §3.1, §4 ledger part).
- Owns: `src/engine/ledger-migrations.ts`, `src/engine/ledger.ts`, `src/engine/spend.ts`, `src/engine/spend-sink.ts`,
  `tests/ledger-spend-direct.test.ts`.
- Adds: migration `{ version: 32, name: "direct sessions" }`: `ALTER TABLE spend ADD COLUMN agent_kind TEXT`,
  `ADD COLUMN agent_type TEXT`, `CREATE INDEX idx_spend_run_key ON spend (run_key)`. `SpendRule` += `"metered" | "rebased"`.
  `SpendSource` += `"direct"`. `RateLimitSampleData.via?: "event" | "usage"`. `SpendInput`/`SpendRow` +=
  `agentKind?`, `agentType?`; `bookSpend` writes them. `spendSums(f, opts?: { excludeSources?: readonly string[] })`.
  `spendTop(f, n)` (group by `run_key`, with `forkTotal` = rows with `agent_kind = 'fork'`). `latestRateLimitShares()`.
- Tests first: `v32 adds agent_kind and agent_type and keeps old rows`; `bookSpend stores agent kind and type`;
  `spendSums excludeSources leaves out direct rows`; `spendTop ranks run keys in a limit window and sums forks`;
  `latestRateLimitShares returns the newest sample with a number per type`; `LATEST_LEDGER_VERSION is 32`.
- Acceptance: `bun --no-env-file test tests/ledger-spend-direct.test.ts tests/ledger*.test.ts` and `bunx tsc --noEmit`.
- Note: v31 is taken by P1 ("golden entries", in the working tree on 12 Nov). If another phase takes v32 first, use the next free version; the lead decides at merge.
- Deps: none. Size: standard.

### T3 — One transcript line parser (quick) · reload: no (a tool)
- [x] Goal: the meter reuses the audit's scan rule (constraint: no second scanner).
- Owns: `tools/claude-token-audit.ts`, `tests/claude-token-audit.test.ts`.
- Adds: `UsageLine`, `parseUsageLine(line)`, `mergeMax(into, next)` (spec §4). The parser keeps output and the metadata
  fields `entrypoint`, `sessionId`, `cwd`, `isSidechain`; it never returns message text. `createClaudeAudit` uses it;
  its report is unchanged (output still left out of the audit's figures).
- Tests first: `parseUsageLine keeps counters and metadata only`; `parseUsageLine marks malformed and bad times`;
  `mergeMax keeps the largest value of each counter`; the four existing tests stay green unchanged.
- Acceptance: `bun --no-env-file test tests/claude-token-audit.test.ts`; `bunx tsc --noEmit`.
- Deps: none. Size: quick.

### T4 — All P0 knobs (standard) · reload: yes
- [x] Goal: every knob of spec §6 with its default, read once, documented.
- Owns: `src/engine/usage-cfg.ts` (new), `src/engine/efficiency-cfg.ts`, `src/config.ts`, `docs/CONFIG.md`,
  `tests/usage-cfg.test.ts`.
- Adds: `UsageCfg` and `readUsageCfg(raw): UsageCfg` (pure, key by key, a bad value keeps the default, like
  `readSpendCfg`); `USAGE_DEFAULTS`; `NeoConfig.usage: UsageCfg`. `SpendCfg` += `paceGuard: WindowGuardMode` (default
  `"off"`), `paceSlack: number` (default 0.05, range 0 to 1). `docs/CONFIG.md`: one `usage` row and the `spend` row text.
- Tests first: `defaults keep today's behaviour (plan read off, alerts off, guard off, pace guard off)`;
  `bad values fall back key by key`; `shares outside 0..1 are refused`; `entrypoints must be non-empty strings`;
  `loadConfig exposes usage and spend.paceGuard`.
- Acceptance: `bun --no-env-file test tests/usage-cfg.test.ts tests/config*.test.ts`; `bunx tsc --noEmit`.
- Deps: none. Size: standard.

### T5 — The meter (standard) · reload: no for the script; it runs only once v32 is live
- [x] Goal: step 0.1 (spec §3.2, §5 0.1) and the meter findings for T10.
- Owns: `src/engine/direct-meter.ts` (new, pure), `tools/usage/meter.ts` (new CLI), `tests/direct-meter.test.ts`,
  `tests/usage-meter-cli.test.ts`, `tests/fixtures/direct-meter/` (synthetic transcripts: counters and fake ids only).
- Adds: `transcriptHours`, `meterBookings`, `meterFindings`, `METER_KEYS`, `MeterFinding` (spec §4). CLI `book` and
  `report`; opens the ledger with `noMigrate`; reads `meta.json` for `agentType` only; per-transcript transaction.
- Tests first (`direct-meter.test.ts`): `books only cli lines`; `drops ids shared with sdk-ts lines in the group`;
  `merges streamed blocks by message id with the largest counter`; `owner of a copied id is the earliest line`;
  `cumulative readings per clock hour`; `meterBookings books growth since the booked total`;
  `meterBookings books nothing when unchanged`; `shrink gives one rebased row with zero tokens`;
  `growth after a rebase books only the growth`; `helper kinds main helper fork from meta`;
  `fork start above the limit is a finding`; `session tokens per hour above the limit is a finding`;
  `findings older than findingHours are dropped`.
  (`usage-meter-cli.test.ts`, temp ledger + temp projects dir): `two book passes book once` (A2);
  `a grown transcript books only new responses in their hour` (A3); `Neo journal sums unchanged` (A4, A6 part);
  `refuses a ledger at another version with exit 2`; `report writes nothing`; `no message text in rows, meta or output`
  (A14, fixture lines carry a secret-looking content string); `unreadable file: others book, exit 2`.
- Acceptance: the two test files; then, read-only on this host,
  `bun --no-env-file tools/usage/meter.ts report --since 2026-11-12T00:00:00Z --until 2026-11-13T00:00:00Z` within 2%
  of research §1.3 (A1). Record the output in the commit message.
- Deps: T2, T3, T4. Size: standard.

### T6 — The plan-usage adapter (standard) · reload: yes
- [x] Goal: step 0.2 (spec §3.3, §5 0.2). Off by default.
- Owns: `src/engine/plan-usage.ts` (new), `src/engine/session-runner.ts`, `src/engine/usage.ts`,
  `tests/plan-usage.test.ts`, `tests/usage.test.ts` (new cases only).
- Adds: `PLAN_USAGE_METHOD`, `parsePlanUsage`, `readPlanUsage`, `configurePlanUsage`, `claimPlanUsage`. In the runner,
  after a `result` on a Claude run with `claudeAuth.mode` subscription: `claimPlanUsage` then a fire-and-forget read;
  each window → `rateLimitSampleSink()` with `via: "usage"` and `handlers.onRateLimit`. `QueryObject` type gains the
  optional method by name from `plan-usage.ts`. `usage.ts`: `noteRateLimit`/`seed` keep the number for the same type
  and reset when the new info has none; samples carry `sampledAt`.
- Tests first: `parse converts percent to a fraction and ISO to epoch seconds`; `model_scoped becomes model:<name>`;
  `money fields are dropped`; `rate_limits null gives available false and no windows`; `wrong shape gives undefined`;
  `missing method gives undefined`; `a throw gives undefined`; `a timeout gives undefined`;
  `claim allows one read per everyMs across sessions`; `read off means no call`;
  `runner reads after a result on subscription and never on API-key auth` (fake query, `session-runner` seam);
  `a stream sample without a number keeps the last number for the same reset` (`usage.test.ts`);
  `a new reset replaces the old number`.
- Acceptance: `bun --no-env-file test tests/plan-usage.test.ts tests/usage.test.ts tests/session-runner-spend.test.ts`;
  `bunx tsc --noEmit`. `grep -rn usage_EXPERIMENTAL src` shows only `plan-usage.ts`.
- Deps: T2 (`via` type), T4. Size: standard.

### T7 — Pace arithmetic and the pace guard (standard) · reload: yes
- [x] Goal: steps 0.3 (arithmetic) and 0.5 (spec §5 0.5, ADR-0113 §6–§7).
- Owns: `src/engine/pace.ts` (new), `src/engine/budget.ts`, `src/engine/efficiency-boot.ts`, `tests/pace.test.ts`,
  `tests/budget-pace.test.ts`.
- Adds: `WINDOW_LENGTH_MS`, `ShareSample`, `Pace`, `shareSamples`, `paceOf`, `overPace`, and
  `currentPace(d: { ledger: Pick<Ledger, "listEvents">; limits: () => RateLimitInfo[]; cfg: () => UsageCfg; now: number }): Pace[]`.
  `Hold` kind `pace`; `holdMessage` text for it (numbers via `ltrIsolate`); `createLedgerMeter` option `pace`; observe
  event `window_guard_would_hold` with `rule: "pace"` once per type, reset and local day; one `pace_unknown` event per
  outage. `bootSpend`: pass `pace` from `cfg.spend.paceGuard`, `cfg.spend.paceSlack`, `cfg.usage.pace`; call
  `configurePlanUsage(cfg.usage.plan)`; seed `latestRateLimitShares()` after `latestRateLimitSamples()`.
- Tests first (`pace.test.ts`): `elapsed part from reset and window length`; `gain over 24 hours from the sample
  nearest 24 hours ago`; `young window uses zero at the window start`; `projection 0.40 → 0.58 with 2.4 days left is
  1.012` (A9); `stale share gives undefined`; `samples of another reset are ignored`; `days left rounds down to one
  decimal`. (`budget-pace.test.ts`): `enforce holds background work over pace` (A8); `observe records once per day and
  holds nothing`; `interactive work is never held over pace`; `missing share holds nothing and reports once`;
  `off ignores pace`; `the reserve-line rule still wins first`.
- Acceptance: the two files plus `tests/budget.test.ts tests/budget-ledger.test.ts`; `bunx tsc --noEmit`.
- Deps: T2, T4, T6. Size: standard.

### T8 — Pace line and split in `/usage`, views and metrics (standard) · reload: yes
- [x] Goal: step 0.3 views (spec §5 0.3) for Telegram and the dashboard data; Neo-only figures stay Neo-only (A6).
- Owns: `src/engine/dashboard.ts`, `src/engine/spend-book.ts`, `src/engine/commands.ts`, `tools/metrics-snapshot.ts`,
  `docs/metrics.md`, `tests/spend-view-direct.test.ts`, `tests/commands-usage-pace.test.ts`.
- Adds: `SpendView.pace?: Pace[]`, `SpendView.split?: { neo: number; direct: number; top: Array<{ runKey; project?;
  source; total; forkTotal }> }`; the cache figures and `freshByCarrier` use `excludeSources: ["direct"]`;
  `WindowSpend` gains nothing. `/usage`: the pace line and the split line, numbers via `ltrIsolate`; headings say
  "this 7-day window" (not "Neo in"). Metrics snapshot: `tokens` and shares leave out `direct`; new `directTokens`.
- Tests first: `cache shares ignore direct rows` (A6); `split gives Neo and direct parts and top three run keys`;
  `pace in the view only when a share is known`; `/usage shows the pace line with LTR numbers`;
  `/usage shows no pace line without a share`; `metrics tokens leave out direct and directTokens has them`.
- Acceptance: the two new files plus `tests/dashboard.test.ts tests/commands.test.ts tests/metrics-snapshot.test.ts`;
  `bunx tsc --noEmit`.
- Deps: T2, T7. Size: standard.

### T9 — Console usage card and header, AR and EN (standard) · reload: yes (the daemon serves the console)
- [x] Goal: step 0.3 in the web console (spec §5 0.3).
- Owns: `src/frontends/web/usage-render.ts`, `src/frontends/web/app.ts`, `src/frontends/web/locales/en/console.json`,
  `src/frontends/web/locales/ar/console.json`, `tests/console-usage-rtl.test.ts` (new cases),
  `tests/console-usage-pace.test.ts`.
- Adds: keys `usage.pace`, `usage.paceUnknown`, `usage.gained24h`, `usage.projected`, `usage.split`, `usage.top`,
  `usage.sources.direct`, `usage.spendTitleAll`, `usage.modelWeek` in both catalogues; the header shows the week share
  and the projection.
- Tests first: `pace and split render from the view`; `no pace block without a share`;
  `Arabic render wraps every number in an LTR isolate` (A13); `every new key exists in en and ar`.
- Acceptance: the two test files; `bunx tsc --noEmit`; a screenshot of the Arabic card at phone width, attached to the
  commit note by the lead (global RTL rule).
- Deps: T8. Size: standard.

### T10 — Alerts and the daily digest line (standard) · reload: yes
- [x] Goal: step 0.3 alerts and the digest (spec §5 0.3). Off by default (`usage.alerts.enabled`).
- Owns: `src/engine/producers/engine.ts`, `src/engine/needs-you.ts`, `src/engine/attention-actions.ts`, `src/daemon.ts`,
  `tests/usage-alerts.test.ts`, `tests/attention-digest.test.ts` (new cases).
- Adds: `USAGE_KINDS` = `usage_pace_projected`, `usage_model_week`, `usage_fork_context`, `usage_session_burn`;
  `EngineProducerDeps.usage?: { cfg: () => UsageCfg; pace: () => Pace[]; findings: () => MeterFinding[] }` (findings
  from meta `METER_KEYS.findings`); drafts with the keys of spec §5 0.3 on the Neo folder's project; `attentionClass`
  for the four kinds; `renderDigest(..., { paceLine?: string })` adds one line; daemon: wire `usage`, and after
  `runEngineProducer` send one `alertOperator` line per opened usage item.
- Tests first: `projected share at the threshold opens one item per window and reset` (A9);
  `model week at 70% opens one item`; `fork findings open one item per fork transcript and one alert each` (A10);
  `the same finding next tick opens nothing`; `a finding past findingHours resolves its item`;
  `alerts off raises nothing`; `digest carries the pace line only with a number`.
- Acceptance: the two test files plus `tests/attention-actions.test.ts`; `bunx tsc --noEmit`. Replay check:
  `meter.ts report` on the 12 Nov window lists the fork findings (the hour of the first fork).
- Deps: T5, T7. Size: standard.

### T11 — The direct guard hook script (quick) · reload: no (read on each call); install is the operator's
- [x] Goal: step 0.6 (spec §5 0.6, A11). The knob is off by default; Neo installs nothing.
- Owns: `tools/usage/direct-guard.ts` (new), `tests/direct-guard.test.ts`.
- Adds: `decideDirectGuard(input: { env: Record<string, string | undefined>; cfg: UsageCfg["directGuard"]; hook: unknown;
  contextTokens: () => number | undefined }): { deny?: string }` (pure) and the `main` that reads stdin, the config
  (`readUsageCfg` on `config.json` beside the repo) and the transcript tail. Exit 0 always.
- Tests first: `knob off: no output`; `NEO_WORKER=1: no output with the knob on`; `CLAUDE_CODE_ENTRYPOINT sdk-ts: no
  output`; `fork above the limit: deny JSON that names the limit`; `fork below the limit: no output`;
  `Explore helper: no output`; `garbage stdin: exit 0`; `missing transcript: no output`; `reads counters only`.
- Acceptance: `bun --no-env-file test tests/direct-guard.test.ts`; `bunx tsc --noEmit`. Probe P4 later confirms the
  live input and env.
- Deps: T4. Size: quick.

### T12 — The fan-out card (quick) · reload: no
- [x] Goal: step 0.7 (spec §5 0.7). One text for direct sessions and workers.
- Owns: `docs/tools/fanout.md` (new).
- Content: front matter `id: fanout`, `kind: cli`, `status: candidate`, `owner: neo`, `scope: all`, `env: []`,
  `cost`, `limits`, `dataLeavesHost: false`, tags (fanout, helpers, subagent, brief, parallel, tokens) and examples.
  Body `## How to call`: 1. the lead writes one brief file (facts, paths, the output format, where each writer writes);
  2. each writer is a fresh helper (never a fork) on Sonnet or Opus whose prompt is the brief's path and its part;
  3. each returns its file path and a summary under 2,000 tokens; 4. the lead reads the summaries and opens a file only
  when needed. `## When NOT to use`: one small task; work that needs the lead's full context (do it inline); a fork.
- Tests first: none new; `tests/tools-catalogue.test.ts` loads the folder and must stay green (A12).
- Acceptance: `bun --no-env-file test tests/tools-catalogue.test.ts`. The operator promotes it to `active` and runs
  `bun tools/catalogue/install.ts` (writes `~/.claude/skills/neo-tool-fanout/`). Proof of 0.7 (three plan parts under 25%
  of the tokens per part) is measured with `meter.ts report` after use.
- Deps: none. Size: quick.

### T13 — Optional: status line reader (quick) · only after probe P5 · reload: no
- [x] Goal: the second source of 0.2, when the operator installs a status line writer. Built 2026-11-19 after probe P5 was answered from the status line docs and the CLI binary (`docs/sdk-notes.md`). Off by default; the example writer `tools/usage/statusline-writer.ts` is never installed by Neo (D1).
- Owns: `tools/usage/statusline.ts` (new), `tools/usage/meter.ts` (after T5), `tests/usage-statusline.test.ts`.
- Adds: knob `usage.statusLine.path` (default `""` = off) — this one edit to `src/config.ts`/`docs/CONFIG.md` is
  done by T4 up front if the lead wants T13, else T13 waits. The meter reads the file, records `rate_limit_sample`
  events with `via: "statusline"` when the file is newer than the last one.
- Tests first: `no path: nothing read`; `stale file: nothing recorded`; `fresh file: fractions recorded once`.
- Deps: T5, P5. Size: quick.

### T14 — Loop definition and operator docs (quick) · reload: no
- [x] Goal: the loop file and the operator page.
- Owns: `docs/loops/usage-meter.json` (new), `docs/loops.md` (one section), `docs/usage-meter.md` (new).
- Content: the loop JSON (`name: usage-meter`, folder `/home/neo`, `triggerKind: interval`, `intervalMinutes: 60`,
  `gateCommand: "bun --no-env-file tools/usage/meter.ts book"`, `gateTimeoutMs: 600000`, empty prompt,
  `enabledByDefault: false`, `observe: false`). `docs/usage-meter.md`: what the meter books and never reads; `report`;
  the knobs (link to CONFIG.md); the hook install snippet for `~/.claude/settings.json` (PreToolUse, matcher `Agent`)
  with the warning that it is the operator's file; the optional status line writer; how the fan-out card is promoted.
- Tests first: `tests/loops-docs.test.ts` case `usage-meter.json validates with validateLoopInput` (if a loop-file
  test exists, add the case there instead).
- Acceptance: the test; the lead or operator later runs `bun --no-env-file tools/create-loop.ts docs/loops/usage-meter.json`.
- Deps: T5, T11. Size: quick.

## Program lead's answers to the open questions (12 Nov 2026)

- **Unknown share:** the pace guard fails open. A missing or stale share holds nothing and is reported once.
- **Burn alert:** the default of 200M tokens for one session in one hour stays. It is a knob.
- **Live probes (T1):** the phase lead runs the live file once. The turns are short. The result goes in `docs/sdk-notes.md`.
- **The `usage-meter` loop:** T14 ships the definition file. Nobody creates the loop before the operator's reload,
  because the meter refuses a ledger below v32.
- **T13 (status line reader):** built 2026-11-19 behind `usage.statusLine.path` (default off). Neo still changes none
  of the operator's files (decision D1); `docs/usage-meter.md` shows the writer install as an operator step.
- **Ledger version:** v31 belongs to the golden set (ADR-0114). This phase uses v32 and is built after that phase.

## Lead steps (not tasks)

- [ ] Add the CONTEXT.md terms of spec §2 and the "Window share" change.
- [ ] Add "Amended by ADR-0113 (§6, §7, one rejected option)" to ADR-0090's status line.
- [ ] After all tasks: full `bun test`, `bunx tsc --noEmit`, `/security-scan` (input handling: transcripts, hook stdin).
- [ ] Ask the operator for the reload, then run T1 live, then the config switches of spec §9 step 4.

## What needs the operator's reload

T2, T4, T6, T7, T8, T9, T10 (daemon code, config, ledger v32). Not: T1, T3, T5's script (it waits for v32), T11, T12,
T13, T14. Creating and enabling the loop needs no reload. Installing the hook or the status line writer and promoting
the card are the operator's own steps (ADR-0094).
