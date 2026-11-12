# P1 second part: no silent end, the done contract, the app tester, measured review (design)

ADR-0115 · Program steps 1.6–1.9 · Plan: `docs/superpowers/plans/2026-11-12-p1-done-contract-tester-review.md`.
**Intent:** make "done" a contract the worker states first, check UI and API items in the running app, learn which
reviewer findings were real, and show it per project from the ledger with no model call. Every switch defaults off.

## 2. What exists (verified 12 Nov) and what is missing

| Built | Where | Missing (this design) |
|---|---|---|
| Verdict `unreported`; enforce result line | `verdict.ts:98-136`, `dispatch.ts:2649-2652` | observe: only a later 🔎 line (`dispatch.ts:2811-2826`) |
| `/usage`: solved, unreported per todo, mismatch count | `verify-metrics.ts:84-112`, `commands.ts:1244-1256` | verdict counts, rates, contract, tester, fix rate; project view; `/verify score` |
| Acceptance items fixed at todo creation; finish reads them once | `acceptance.ts:1-78`, `dispatch.ts:1691,3168-3196`, `verify-finish.ts:27,120` | worker tool, freeze, contract rule, `required-tester`, live read |
| `report` attach, two paths | `dispatch.ts:3264-3281`, `:1652-1658` | `acceptance` beside it |
| Reviewer runner; producers and order | `review.ts:161-231`, `verify.ts:312,573-588`, `verify-producers.ts:356-427` | shared runner, `tester` producer, vote |
| Deficiencies as excerpt text only | `verify-producers.ts:388-392` | rows, resolution, fix rate |
| Risk rules; Playwright launch; worker paths | `order-size.ts:88-117,378`, `dispatch.ts:3044`, `config.ts:128-129` | `riskRulesHit`; origin-limited server; `tester`, `review-vote` |

## 3. Terms for CONTEXT.md (the lead adds them)

- **Done contract**: a todo's required acceptance items agreed before the first code edit. **Late item**: one
  added after it; graded, but it makes no contract.
- **First code edit**: the first change outside the docs globs and `scratchGlobs`, uncommitted or base..HEAD (git).
- **Tester**: the engine-launched fresh helper that checks `required-tester` items in the **app under test** (the
  project's app, started by the engine from the policy's `app` section in the verification worktree, on loopback).
- **Review finding** (one reviewer deficiency, a row) · **Fix rate** (fixed ÷ resolved-or-expired, per profile) ·
  **Review vote** (passes on reordered diffs; a quorum's shared findings are kept) · **Scorecard** (per-project
  counts of verdicts, mismatches, unreported runs, contracts, tester items and fixes).

## 4. Data model

JSON on `project_todos.acceptance` (no migration; old rows read as `origin: "company"`, `phase: "agreed"`):
```ts
export type AcceptanceKind = "required-auto" | "required-tester" | "required-human" | "info";
export interface AcceptanceItem {                // id, text, kind, check?, i18n? as today, plus:
  origin?: "operator" | "company" | "worker"; phase?: "agreed" | "late"; addedAt?: number;  // absent: company, agreed
  surface?: "ui" | "api"; visible?: boolean;    // required-tester only; visible = user text → every locale
}
```

Evidence (JSON in `verifications.evidence`; `EvidenceKind` gains `"tester"`, `RequiredKind` gains `"tester"`): one
`tester` item per graded item (`name` = item id, `ok`, `note` = `pass|fail|unknown — why`), engine captures as
`capture` items with `source: "engine"`, `name` = `<id>:<locale>`.

Ledger **v33** (needs v31, v32):
```sql
CREATE TABLE review_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, verification_id INTEGER NOT NULL, order_id TEXT NOT NULL,
  todo_id INTEGER, project TEXT NOT NULL, folder TEXT NOT NULL,
  profile TEXT NOT NULL,                 -- review | review-vote | review-settle
  pass INTEGER NOT NULL DEFAULT 0,       -- 0 = single review; 1..n = vote pass
  kept INTEGER NOT NULL DEFAULT 1,       -- counted in the result and the fix rate
  severity TEXT NOT NULL, file TEXT, line INTEGER, text TEXT NOT NULL, norm TEXT NOT NULL, head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- open | fixed | persisted | dropped
  resolved_by INTEGER, resolved_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX idx_review_findings_scope ON review_findings (todo_id, order_id, status);
CREATE INDEX idx_review_findings_created ON review_findings (created_at, profile);
```

`VerifiedRow` gains `verifyMode` (from `orders.verify_mode`). Ledger methods: `recordReviewFindings(vId, rows)`,
`openFindings(scope)`, `resolveFindings(updates)`, `findingStats(since, until, folder?)`.

## 5. Interfaces

```ts
// acceptance.ts (pure)
export function parseAcceptance(raw: unknown, ctx: { programs?: string[]; allowed: (a: string[]) => boolean;
  testerKinds?: boolean; origin?: AcceptanceItem["origin"]; firstId?: number }): ParseResult;   // + tester rules
export function mergeProposal(current: AcceptanceItem[], proposal: AcceptanceItem[],
  f: { codeEdited: boolean; now: number; maxItems: number }):
  { ok: true; items: AcceptanceItem[]; added: string[] } | { ok: false; problems: string[] };
export function codeEdited(paths: string[], globs: { docs: string[]; scratch: string[] }): boolean;
export function agreedRequired(items: AcceptanceItem[]): number;          // required, phase agreed
// acceptanceState: required-tester counts with the engine items (unmetAuto).

// acceptance-tool.ts (pure, like report-tool.ts)
export const ACCEPTANCE_TOOL = "acceptance"; export const ACCEPTANCE_DESCRIPTION: string; // ≤ 600 chars
export const ACCEPTANCE_ARGS: ZodRawShape;     // { items: [{ text, kind, check?, surface?, visible? }] }
export function acceptanceReply(items: AcceptanceItem[], f: { codeEdited: boolean }): string;

// review.ts: the shared fresh runner (reviewChange becomes its first caller; behaviour unchanged)
export interface FreshHelperSpec<T> { path: "review" | "review-vote" | "tester"; prompt: string; folder: string;
  project: string; orderId?: string; tools: SdkMcpToolDefinition<any>[]; extraServers?: Record<string, unknown>;
  allowEscalation?: (tool: string, input: Record<string, unknown>) => boolean; disallowed: string[];
  attempts: number; timeoutMs: number; maxTurns: number; accept(): T | undefined }
export function runFreshHelper<T>(s: FreshHelperSpec<T>, d: FreshHelperDeps):
  Promise<{ value?: T; tokens?: RunTokens; costUsd: number; error?: string }>;

// tester.ts
export interface TesterInput { orderId: string; project: string; worktree: string; brief: string; workKind: WorkKind;
  items: AcceptanceItem[]; url: string; locales: string[]; rtlLocales: string[]; localeUrl?: string;
  diffStat: string; captureDir: string; signal?: AbortSignal }
export interface TesterItemResult { id: string; result: "pass" | "fail" | "unknown"; note: string; requests?: number[];
  locales?: Array<{ locale: string; result: "pass" | "fail" | "unknown"; captures: string[]; dir?: "rtl" | "ltr" }> }
export interface TesterResult { called: boolean; items: TesterItemResult[]; requests: AppRequestRecord[];
  tokens?: RunTokens; costUsd: number; error?: string }
export function testerPrompt(i: TesterInput, cfg: VerifyCfg): string;
export function runTester(i: TesterInput, d: FreshHelperDeps): Promise<TesterResult>;
export function gradeTester(items: AcceptanceItem[], r: TesterResult, captures: Map<string, { ok: boolean; ref?: string }>,
  locales: string[]): { evidence: Evidence[]; passes: string[]; failed: string[]; unknown: string[] };   // pure

// app-under-test.ts
export interface AppSpec { start: string[]; url: string; ready: { path: string; timeoutMs: number }; localeUrl?: string }
export function startApp(spec: AppSpec, worktree: string, d: AppDeps):
  Promise<{ ok: true; url: string; stop(): Promise<void>; log(): string } | { ok: false; reason: string; log: string }>;

// review-findings.ts (pure). Ranges = Map<file, Array<[from, to]> | "deleted">
export function normaliseFinding(text: string): string;
export function shares(a: FindingLike, b: FindingLike, k: ShareKnobs): boolean;   // { lineSlack, textJaccard }
export function oldSideRanges(diffU0: string): Ranges;
export function resolveOpen(open: FindingRow[], next: FindingLike[], changed: Ranges, k: ShareKnobs):
  Array<{ id: number; status: "fixed" | "persisted" | "dropped" }>;
export function permuteHunks(diff: string, seed: string): string;         // stable, seeded, whole hunks only
export function vote(passes: FindingLike[][], k: ShareKnobs & { quorum: number }): { kept: FindingLike[]; singletons: FindingLike[] };
// order-size.ts
export function riskRulesHit(touched: string[], rules: SizeRules, names: string[]): string[];

// verify-scorecard.ts (pure over a reader)
export interface Scorecard { project: string; days: number; orders: number; verdicts: Partial<Record<OrderVerdict, number>>;
  mismatch: number; mismatchRate: number | null; unreported: number; contracts: { agreed: number; eligible: number };
  tester: { pass: number; fail: number; unknown: number }; fixRate: Record<string, { fixed: number; total: number }> }
export function scorecard(r: ScorecardReader, folder: string, since: number, until: number): Scorecard;
export function scorecardLine(s: Scorecard): string;                      // numbers wrapped LTR
```

## 6. Behaviour

**1.6 No silent end.** In observe with `verify.observeUnreportedLine`, when the run end is `settled` or `cut` and
there is no claim, dispatch adds `report: none — unreported` (and the cut reason) under the result line and in the
dispatcher report, and skips the 🔎 line whose verdict is `unreported` with no claim. The scorecard counts orders
with `verify_mode` set, by `outcomes.at` in the window. `/usage` gains, under each verified line, one
`verdicts …` line (`verify.scorecard.enabled`). `/verify score [project] [days]` prints the full card. The
console project view gets `DashProject.scorecard`; the card text uses catalogue keys (AR, EN), numbers LTR.

**1.7 Done contract.** The `acceptance` tool is attached when `verify.acceptance.workerItems` is on for the
project, beside `report`, and the order has a todo id. Per call: read the todo's items; compute `codeEdited` from
`dirtyOwn` plus `git diff --name-only base..HEAD`; validate (same programs and governor check as `todo add`;
`required-human` only with `workerHuman`; `required-tester` only for `tester.kinds`); `mergeProposal`: operator
and company items stay; before the first code edit the worker's own set is replaced; after it only new items are
appended, as `late`, and a missing or changed existing item is a problem. Write with `updateTodo({acceptance})`
and event `acceptance_proposed` (`{ added, late, codeEdited }`). The reply lists every item with id, kind and
phase. The verify finish reads items from the todo at each verification (not the start copy). With
`acceptance.minSize` set and the order at or above it, a success claim and `agreedRequired(items) === 0` →
`blocked` "no acceptance items agreed before the first code edit" (cacheable; not worker-fixable). With the rule
on, the verification section gets one line: "Call `acceptance` first, before any code edit."

**1.8 Tester.** Required when `verify.tester.enabled` (or the project's `tester`) and the order has a
`required-tester` item. Order in `verify()`: producers → reproduction → **tester** → review, each only when
nothing failed. The producer: `app` missing → `blocked`; provider check (decision 10) → `unavailable`;
`startApp` in the worktree (`{port}` = a free loopback port; env = `verify.env` + `PORT`); `runTester` with the
`playwright` server (`PLAYWRIGHT_MCP` + `--allowed-origins <origin> --output-dir <captureDir>`, or
`--cdp-endpoint <tester.cdpEndpoint>`) and the `neo` server (`tester_report`, `app_request`); validate each named
capture (inside `captureDir`, PNG/JPEG magic, ≤ `captures.maxBytes`, ≤ `tester.maxCaptures`), copy into the
evidence store; `gradeTester`; stop the app in `finally`. Fail → `fail` (follow-up). Unknown → `blocked`
"missing evidence: tester could not check <ids>" (follow-up). Passes → engine passes. The reviewer then gets the
tester evidence and engine captures. `app_request`: method, path, JSON body ≤ 16 KB, same origin, 30 s, response
≤ 8 KB kept, each call recorded with an id.

**1.9a Fix rate.** The review producer returns structured deficiencies; the hub writes them to `review_findings`
after it records the verification (profile, pass, kept). Then, for a verification whose review ran at head H2, it
loads open kept findings of the same todo (else order) with head ≠ H2, reads `git diff -U0 <H1> <H2> -- <files>`,
and applies `resolveOpen`. Never a model call.

**1.9b Vote.** In the review producer: eligible = `reviewVote.enabled` (or project's) ∧ size `big` ∧
`riskRulesHit(touched, compileSizeRules(sizes, project, []), reviewVote.rules)` non-empty. Then `passes` runs on
path `review-vote`, `concurrency` at a time, each with `permuteHunks(diff, orderId + ":" + n)`; `vote(...)`;
optional settle on singleton blockers. All pass findings are rows (`kept` = in result). Evidence name
`review-vote`, note `n of m passes · k kept`.

## 7. Knobs (reader `verify-cfg.ts`, worker paths in `config.ts`, all in `docs/CONFIG.md`)

| Key | Default | Note |
|---|---|---|
| `verify.observeUnreportedLine` · `scorecard.enabled` / `days` | `false` · `false` / `7` | result line; `/usage`, project view |
| `verify.acceptance.workerItems` · `minSize` | `false` · `"off"` | per project too (`projects.<p>.acceptance.*` wins); `off`/`standard`/`big` |
| `verify.acceptance.workerHuman` / `lateCounts` | `false` / `false` | late items make a contract only when true |
| `verify.tester.enabled` · `kinds` · `provider` | `false` · `["ui","contract"]` · `"ownWork"` | per project; `"claude"` pins Claude |
| `verify.tester.maxTurns` / `timeoutMs` / `attempts` / `maxCaptures` | `60` / `900000` / `1` / `24` | |
| `verify.tester.cdpEndpoint` · `tools` · `appStartTimeoutMs` / `appStopTimeoutMs` | `""` · ADR §7 list · `120000` / `10000` | empty = own headless browser; deny wins |
| `verify.reviewVote.enabled` / `passes` / `quorum` / `rules` / `concurrency` / `settle` | `false` / `3` / `2` / `["auth","money","migration"]` / `1` / `"off"` | per project too |
| `verify.reviewFix.lineSlack` / `textJaccard` · `workers.tester`, `workers.review-vote` | `3` / `0.6` · `{}` (role model `sonnet`) | share rule; model, effort |

## 8. Failure modes

| Case | Result |
|---|---|
| No todo id | no tool; contract rule on → `blocked` "no todo to hold acceptance items" |
| Weakening or removal after the first edit | `isError` with the problems; nothing stored |
| Git read fails at the call | treated as edited (fail closed): additions only |
| Tester item on a `feature` order | refused: "tester items need work kind ui or contract" |
| App start or ready fails (code, port, Docker) | `blocked` "tester unavailable: the app did not start" + log tail; one follow-up |
| No `tester_report`; pass with no capture | `unavailable` "tester: no answer"; `unknown` → `blocked` |
| Off-origin navigate, denied tool | escalation denied; the run continues |
| Codex own-work; sealed workspace | `unavailable` (reverify item in enforce) |
| Vote: fewer than quorum passes answered | `unavailable` "review vote: n of m passes" |
| Finding with no file; same head re-reviewed | text match only; no resolution |
| Customer path | no hub → no tool, no tester, no vote (ADR-0085 §12) |

## 9. Acceptance checks (each one failing test first)

- **S6.1** Observe, knob on, settled with no claim: the result line and the dispatcher report contain
  `report: none — unreported`; no 🔎 line. Knob off: today's output byte for byte.
- **S6.2** `scorecard` on fixture rows: verdict counts, mismatch 2/5 = 40%, unreported orders, contracts, tester,
  fix rate per profile; orders with no `verify_mode` are not counted; numbers LTR in `scorecardLine`.
- **S6.3** `/usage` with `scorecard.enabled` shows one `verdicts` line per verified project; off: unchanged.
  **S6.4** `/verify score neo 14` prints the card; an unknown project → usage text.
- **S6.5** The project view carries `scorecard`; EN and AR catalogues have the same keys (parity test).
- **S7.1** `mergeProposal`: before the edit a worker set replaces the worker set; company items stay. **S7.2** After
  it: additions are `late`; a removed, re-kinded or re-worded item is a problem. **S7.3** `codeEdited` ignores
  docs and scratch paths; a test file counts.
- **S7.4** Tool attached only with hub, mode ≠ off, `workerItems`, a todo, not consult, not `CUSTOMER_CHAT`.
- **S7.5** A call writes the todo's items and one `acceptance_proposed` event; an invalid call writes nothing.
- **S7.6** Enforce, `minSize: standard`, standard order, `ready`, no agreed item → verdict `blocked` with the
  reason; no follow-up. Observe: same verdict recorded, todo as today.
- **S7.7** A `late`-only contract fails S7.6's rule; with `lateCounts` it passes.
- **S7.8** The finish verifies with items added during the run (live read).
- **S8.1** `gradeTester`: fail → failed; missing item, missing AR capture on a visible item, bad capture → unknown.
  **S8.2** Producer: no `app` → blocked; start fails → blocked, worker-fixable; codex → unavailable.
- **S8.3** Escalation: allow-listed Playwright tools on the origin pass; `browser_run_code_unsafe`, off-origin
  navigate, Bash, Write are denied. **S8.4** `startApp` (fixture): ready on 127.0.0.1; group killed on stop/abort.
- **S8.5** Planted defect: fixture app with items a1 (EN title), a2 (AR phone number LTR, defect planted), a3 (API
  returns 200). Scripted tester: verification `fail` naming a2 only. Live probe (`tests/sdk-live`, opt-in): the
  real Sonnet tester fails a2 and does not pass a2.
- **S8.6** `reviewChange` behaviour unchanged after the `runFreshHelper` extraction (existing review tests).
- **S9.1** `resolveOpen`: overlapping change, not re-reported → fixed; re-reported → persisted; else dropped.
  **S9.2** `shares` by file+lines and by text Jaccard; `vote` keeps 2 of 3, drops singletons. **S9.3**
  `permuteHunks` keeps every hunk, is stable per seed, differs between seeds for ≥ 3 hunks.
- **S9.4** Vote only for big + rule hit + knob; fewer than quorum → unavailable; settle off by default.
- **S9.5** v33 migrates a v32 ledger with rows (`.bak-v32`); reopening runs nothing. **S9.6** Fix rate per profile
  in `/usage` and the card.

## 10. Rollout

Each step is a `config.json` edit and a reload by the operator. (1) Reload, all off: v33 migrates. (2) Step 1.1:
neo's policy accepted, first `pass`. (3) Neo: `scorecard.enabled`, `observeUnreportedLine`,
`acceptance.workerItems`; observe a week. (4) Neo: `acceptance.minSize: "standard"`; enforce with 1.5. (5) Tester:
`app` in neo's `.neo/checks.json` (the console), accepted; decision 10; `tester.enabled`; planted-defect probe; then
the 5 UI golden orders (ADR-0114). (6) Vote: after a golden-set baseline and a before-and-after table (step 1.4).
