# W2 "Find the bug" — design spec (ADR-0086, ADR-0087 accepted)

**Source:** the approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W2, tasks 2.0.1–2.0.8
and 2.1–2.11; review focus 4 and 5; todo #1181). **ADRs:**
`docs/adr/0086-a-bug-fix-starts-with-a-suspected-cause-and-ends-with-a-supported-one.md` (accepted) and
`docs/adr/0087-production-is-diagnosed-through-read-only-tools-fenced-at-the-data-layer.md` (accepted; source implementation now complete).
**Plan:** `docs/superpowers/plans/2026-11-06-wcca-w2.md`. **Terms:** `CONTEXT.md`, section "World-class
plan (ADR-0084 onward)". Builds on W0 (`runCommand`, ADR-0084) and W1 (claim, verdict, `verify()`, the verify hub,
work kind `bug`, the verification section; ADR-0085, ledger v19), taken as given.

**Operator decisions that bind this spec:** workers run as the engine's user (ADR-0084 D3), so the cause gate and
the bisect guard are tool-level, like the W1 held-out fence. Publication hold (ADR-0081): nothing in W2 pushes,
merges, pulls or launches CI; the error sweep only queues local work.

**Historical design dependencies (source implementation now complete; see reconciliation below):**
- **Decision 4** — `ask_operator` for loop workers (plan 2.0.7; ADR-0004 rejected it for cost). Only T30 waits on it.
  Everything else in 2.0 builds without it, behind `loops.askOperator: false`.
- **Decision 5** — the observability stack (Grafana/Loki/Tempo vs SigNoz; GlitchTip vs self-hosted Sentry) and the
  data policy (may redacted production telemetry reach a subscription worker at all). T31 (telemetry tools) and T32
  (tracker incident source) wait on it. The policy gate itself (`observability.prodTelemetry`, default `never`) is
  built now, so nothing built in W2 can leak production data before the decision.

## 0. Goal, and what stays the same

When it is on for a project, a `bug` order cannot edit code before it states a suspected cause with an observation,
and it is `ready` only when its test-only change fails on the base commit with an assertion and passes at its last
commit; the cause is then `supported`. A worker can ask what changed since a sha, a date or the last deploy. Errors
are tracked as incidents whose state follows deploy and verdict facts, a sweep queues bug todos for new ones, and a
nightly sweep keeps their action items honest. Loops wake a model only when a gate says so, start read-only, count
their tokens and stay within caps.

**Defaults keep today's behaviour,** with one deliberate exception. Every new switch is off (`verify.bug.enabled`,
`whatChanged.enabled`, `incidents.enabled`, `bisect.guard`, the new `loops` knobs, `observability.prodTelemetry:
"never"`). The built-in dream and secretary loops move onto the new gate path with identical outcomes. Existing loop
definitions are untouched. **The exception:** `loops.observeNewLoops` defaults to `true`, so a loop created after the
build is live starts in observe mode (plan 2.0.8, dsh E). It only removes power, only from new loops, and the
operator's tap or `/loop <name> live` lifts it.

W2's plan exit criterion "can read production telemetry through a fenced read-only tool" is met only after decision 5
(T31). The rest of the exit criterion is met by this spec.

### 0.1 Where the code disagrees with the plan's wording (re-mapped here, recorded in ADR-0086)

| Plan says | The code has | This spec does |
|---|---|---|
| A cause is stored "in `events` as `cause_recorded`" | `events` keeps the newest 50,000 rows; incidents point at causes | A `causes` table (v20); the event stays as the small trail |
| "two disagreeing runs → `flaky`" | W1's results are `pass`/`fail`/`blocked`/`unavailable`, and its verdict table is final | `flaky` is a reason of `blocked` ("missing evidence: … flaky"), not a new result or verdict |
| 2.7 count-first and hypothesis lines in the preamble (decision 11) | The preambles have tens of characters of headroom; W1 put its rules in a per-order section | The bug lines go into W1's verification section, for bug orders only (§6.3). Count-first lives in the telemetry tools' descriptions and in code (T31). No preamble change, no ceiling change |
| 2.9 the error-sweep loop's worker outputs a todo or a PR | A loop worker has no `report`, no cause gate and no verification: loops bypass dispatch | The sweep is a script-only loop whose built-in action queues `bug` todos; the fix runs through dispatch with every gate. "A PR" = a `ready` verdict with commits on the branch; the operator pushes |
| 2.9 "gate = new fingerprint … from the tracker read" | No tracker is chosen (decision 5) and no error source exists | Ingest is an engine job on the heartbeat over configured incident sources (§7.1); the sweep reads the ledger |
| 2.8 `deployed` from W5 `deploys` | W5 is not built; the `deploy:<project>` probe keeps only the latest sha | The probe's sha plus a new `deploy_seen` event on change; "contains the fix" = ancestor, or the regression test's blob is at the deployed sha (squash merges) |
| 2.5 "`codex_action`" events | No such event exists | Tool calls from `tool_actions`, approvals from `auto_approvals` |
| 2.6 Grafana MCP per worker with enforced matchers | Workers run as the engine's user; a token in a worker's MCP env is readable by the worker | ADR-0087 (proposed): engine-owned read-only telemetry tools, engine-held credentials (T31) |
| 2.3 "`Edit`/`Write` under the project" | Bash also writes files | The gate also reads Bash write targets through `bash-walk`; `git apply`/`patch` are denied before a cause |
| 2.0.5 "judge tokens counted; `judgeGoal` honours `timeoutMs`" | Judge cost (USD) and the timeout were built 2026-10-27 | W2 adds judge tokens, a per-fire token cap and the daily caps |
| 2.10 "a script-only loop" | A loop in `/home/neo` is skipped while the folder is busy (it starved for 19 h on 2026-10-30, ADR-0068) | A script-only loop ignores the busy-folder and throttle checks (it opens no session) |
| 2.11 "the oracle is linted; runs in a worktree" | An engine-run oracle would run worker code outside the governor | The worker runs the bisect; an opt-in governor rule lints the oracle and refuses `git bisect` in the main checkout |
| `errorSweepMaxSessionsPerDay`, `incidentObserveDays`, `incidentActionGraceDays`, `loopQuietAlertAfter` | — | `incidents.sweep.maxTodosPerDay`, `incidents.observeDays`, `incidents.actionGraceDays`, `loops.quietAlertAfter` |

## 1. Vocabulary

Defined in `CONTEXT.md`: **Cause record**, **Observation**, **Reproduction gate**, **Incident**, **Incident source**,
**What-changed window**, **Observability profile**, **Loop gate**, **Script-only loop**, **Silence token**, **Observe
mode for loops**. W1 terms used as defined there: Claim, Verdict, Verification, Verification policy, Work kind,
Evidence. "The bug flow" in this spec = the cause tool, the cause gate and the reproduction evidence of one bug order.

## 2. Switches

### 2.1 The bug flow (config `verify.bug`, per project `verify.projects.<name>.bug`)

The bug flow applies to an order when all hold: its work kind is `bug` (not a `read-only`/`ops`/`test` side lane,
which are `investigate`), its project's verification mode is `observe` or `enforce` (W1), and `bugFor(project)` is
true (the project's `bug` value, else `verify.bug.enabled`, default `false`). The mode decides what it does:

| | bug flow off (default) | observe | enforce |
|---|---|---|---|
| `cause` tool (beside `report`) | no | yes | yes |
| Cause gate (Claude) | no | records `cause_gate` events, never denies | denies code writes until a suspected cause exists |
| Reproduction evidence | no (W1 `bug` = checks + review) | runs in the background verification; recorded | required for `ready` |
| Cause becomes `supported` | — | yes, on an overall pass | yes, on an overall pass |
| Bug lines in the verification section | no | yes (observe wording) | yes |
| Codex worker | — | cause tool via the bridge; no gate (`cause_gate_unavailable`) | same; the verification is the backstop |

`verify.bug.causeGate: false` keeps the cause tool and the reproduction but turns the gate off.

### 2.2 The other switches

| Switch | Default | When on |
|---|---|---|
| `loops.silentToken` | `""` | a scheduled worker message that is exactly the token is not sent; the loop rules name the token |
| `loops.quietAlertAfter` | `0` | after N quiet worker fires in a row, one alert |
| `loops.reportDenials` | `false` | a scheduled fire with permission denials sends one line |
| `loops.observeNewLoops` | **`true`** | `createLoop` stores `observe: true` unless the input says otherwise (the deliberate exception) |
| `loops.askOperator` | `false` | decision 4 (T30) |
| `whatChanged.enabled` | `false` | the `what_changed` tool on dispatch and project sessions |
| `incidents.enabled` | `false` | the incident tick (ingest + derive); the incident built-ins act |
| `observability.prodTelemetry` | `"never"` | `"redacted"` only after decision 5 |
| `bisect.guard` | `false` | the governor lints a bisect oracle and refuses `git bisect` in the main checkout |

A loop gate, a script-only loop, the `at` trigger, the token caps and observe mode on a definition are new
capabilities a definition opts into; an existing definition has none of them.

## 3. The seams

Four seams, each a small interface. **Loops:** `preFire`/`finishFire` (`loop-fire.ts`) wrap every fire; `runGate`
(`loop-gate.ts`) is the one gate path. **Bug flow:** the `cause` tool, the governor's `CauseGateCtx`, and one new
evidence producer `reproduction` inside W1's `verify()`; the verify hub owns the cause store. **Diagnosis:**
`whatChanged()` (`what-changed.ts`), pure over a git reader and the ledger. **Incidents:** a pure state machine
(`incidents.ts`) driven by one heartbeat step (`incident-tick.ts`), plus two built-in loop actions
(`incident-sweep.ts`). `dispatch.ts` and `daemon.ts` gain calls, not logic.

### 3.1 `src/engine/loop-types.ts` — loop domain types (pure leaf; type-only imports)

```ts
export const BUILTIN_GATES = ["memory-scope", "open-decisions", "incident-sweep", "incident-actions"] as const;
export type BuiltinGateName = (typeof BUILTIN_GATES)[number];
/** The built-ins an operator-authored loop may name; the others belong to code-defined loops. */
export const CUSTOM_BUILTIN_GATES: readonly BuiltinGateName[] = ["incident-sweep"];

export type LoopGate =
  | { kind: "command"; command: string[]; timeoutMs?: number }   // run through runCommand in the loop folder
  | { kind: "builtin"; name: BuiltinGateName };                   // code in loop-gate.ts / incident-sweep.ts

/** fire: wake the worker (or, script-only, the fire happened). context: the gate's stdout for the prompt or the
 *  report. error: a gate that could not answer (timeout, spawn error, exit ≥ 2, a built-in fault). */
export type GateResult = { fire: true; context?: string } | { fire: false; detail: string; error?: true };

export type FireHow = "manual" | "scheduled";
export type FireMode = "worker" | "script" | "builtin";
export type GateMark = "none" | "fire" | "skip" | "error" | "not_run";
export type LoopRunOutcome =
  | "goal-met" | "max-iterations" | "over-budget" | "stopped"   // LoopOutcome.reason of a worker fire
  | "gated" | "gate-error" | "capped" | "done" | "error";

export interface LoopRunRow {
  id: number; loop: string; folder: string; how: FireHow; mode: FireMode; observe: boolean;
  startedAt: number; endedAt?: number; gate: GateMark; gateDetail?: string; outcome?: LoopRunOutcome;
  iterations: number; tokens?: RunTokens; totalTokens: number; costUsd: number;
  denials?: Record<string, number>; output: boolean; detail?: string; threadId?: number;
}
```

### 3.2 Loop definitions (`loops.ts`, `project-loop.ts`, `trigger.ts`, `loop-validate.ts`)

```ts
// LoopDef (loops.ts) gains, all optional (absent = today):
gate?: LoopGate;
observe?: boolean;      // effective value = loop_state override ?? this ?? false
preamble?: boolean;     // the big dispatch preamble with the loop push rule, instead of the loop standing rules
askOperator?: boolean;  // decision 4: also needs loops.askOperator
// `prompt` stays a string. Script-only: prompt.trim() === "" && gate !== undefined.
export function isScriptOnly(d: Pick<LoopDef, "prompt" | "gate">): boolean;

// Bounds (project-loop.ts) gains:
maxTokens?: number;     // per fire, worker + judge tokens; over → "over-budget" before the next iteration
dailyFires?: number;    // scheduled fires per server-local day
dailyTokens?: number;   // tokens per server-local day, summed from loop_runs

// Trigger (trigger.ts) gains:
| { kind: "at"; atMs: number }   // one shot

// LoopInput (loop-validate.ts) gains:
prompt?: string;                  // optional only with a gate
gateCommand?: string;             // wrapped ["sh","-c", cmd]
gateTimeoutMs?: number;
gateBuiltin?: "incident-sweep";   // CUSTOM_BUILTIN_GATES only
triggerKind: … | "at"; atTime?: string;   // ISO 8601
observe?: boolean; preamble?: boolean; askOperator?: boolean;
maxTokens?: number; dailyFires?: number; dailyTokens?: number;
```

Validation (all problems are first-error, like today): `gateCommand` 1–2,000 chars; `gateTimeoutMs` a whole number
1,000–600,000; `gateBuiltin` in `CUSTOM_BUILTIN_GATES`; not both `gateCommand` and `gateBuiltin`; `prompt` required
unless a gate is set; a script-only loop needs no goal (stored as `{kind:"command", command:["true"]}`) and its
`maxIterations` defaults to 1; `atTime` parses with `Date.parse` and is in the future at create and update time;
the three token/fire caps are whole numbers ≥ 1; the booleans are booleans. `createLoop(input, store, root?, opts?:
{ observeDefault?: boolean; now?: number })` stores `observe: input.observe ?? opts.observeDefault ?? false`.
`updateLoop` keeps the stored `observe` unless the input sets it. `listLoops` rows gain `observe`, `scriptOnly` and
`lastFire?: { at, outcome, tokens }`; `triggerDesc` for `at` is `at <ISO time>`.

### 3.3 `src/engine/loop-gate.ts` — the one gate path

```ts
export interface BuiltinGateDeps {
  cfg: () => NeoConfig; ledger: Ledger; now: () => number;
  todo?: TodoQueue; trace?: Trace;      // incident-sweep queues todos through these
}
/** Set once by the daemon at boot (like setHeldOutRoots); absent → every built-in answers a gate error. */
export function configureLoopBuiltins(d: BuiltinGateDeps | undefined): void;
export interface GateCtx { observe: boolean; how: FireHow }
export type BuiltinGate = (loop: LoopDef, ctx: GateCtx, d: BuiltinGateDeps) => Promise<GateResult>;
export async function runGate(loop: LoopDef, ctx: GateCtx, d: { cfg: LoopsCfg; run?: typeof runCommand }): Promise<GateResult>; // never throws
export function gateSection(context: string): string; // "## Gate output (what changed)\n<context>"
```

**Command gate** (`runCommand(command, { cwd: loop.folder, timeoutMs: gate.timeoutMs ?? cfg.gateTimeoutMs,
maxOutputChars: cfg.gateMaxOutputChars })`, scrubbed env, ADR-0084): spawn error or timeout → `{fire:false, error}`;
exit 0 and non-empty trimmed stdout → `{fire:true, context}` (a truncated output keeps the runner's marker); exit 0 and
empty → `{fire:false, detail:"gate: nothing to do"}`; exit 1 → `{fire:false, detail:"gate: nothing to do (exit 1)"}`;
exit ≥ 2 → `{fire:false, error:true, detail:"gate: exit N: <last stderr line ≤ 200>"}` (grep's convention).

**Built-ins:** `memory-scope` is `dreamGateOutcome`'s rule moved here (`fire:false, error:true, detail:"memory
disabled (company not in memory.scopes)"` when the company folder is not in scope); `open-decisions` is
`secretaryGateOutcome`'s rule moved here (`fire:false, detail:"no open decisions — nothing to digest"`);
`incident-sweep` and `incident-actions` are added by T24 (§7.4, §7.5). A built-in that throws is a gate error.

### 3.4 `src/engine/loop-fire.ts` — the fire controller

```ts
export interface FireStore extends LoopStateStore {
  startLoopRun(r: NewLoopRun): number;  endLoopRun(id: number, end: LoopRunEnd): void;
  loopDaySpend(name: string, dayStart: number): { fires: number; tokens: number };
  getObserve(name: string): boolean | undefined;  setObserve(name: string, on: boolean): void;
  quietRuns(name: string): number;  setQuietRuns(name: string, n: number): void;
  noticeDay(name: string, kind: "cap" | "gate"): string | undefined;  setNoticeDay(name: string, kind: "cap" | "gate", day: string): void;
}
export interface FireDeps { cfg: LoopsCfg; store?: FireStore; ledger?: Ledger; run?: typeof runCommand; now: () => number }
export type FirePlan =
  | { kind: "skip"; outcome: LoopOutcome; notice?: string; runId?: number }                 // gated, capped, gate error
  | { kind: "done"; outcome: LoopOutcome; report?: string; alert?: string; runId?: number } // script-only or built-in fire
  | { kind: "worker"; loop: LoopDef; observe: boolean; readOnly: boolean; runId?: number }; // run the worker with this def
export async function preFire(loop: LoopDef, how: FireHow, d: FireDeps): Promise<FirePlan>;          // never throws
export interface FireEnd { outcome: LoopOutcome; delivered: boolean }
export function finishFire(loop: LoopDef, plan: Extract<FirePlan, { kind: "worker" }>, end: FireEnd, d: FireDeps):
  { alert?: string; denialsLine?: string };
export function setLoopObserve(d: { store: FireStore; ledger: Ledger; now: number }, loop: LoopDef, on: boolean, by: "operator"): void;
export function effectiveObserve(loop: LoopDef, store?: FireStore): boolean;
export function dayKey(at: number): string;   // server-local YYYY-MM-DD (cron's clock)
export function dayStart(at: number): number;
export const OBSERVE_NOTE: string;            // §4.4
```

`LoopOutcome` (loop-runner.ts) gains `tokens?: RunTokens` and `denials?: Record<string, number>`; its `reason` union
does not change (a gated or capped fire is `stopped`, as dream and secretary are today).

### 3.5 `src/engine/cause.ts` — cause domain (pure leaf)

```ts
export const OBSERVATION_KINDS = ["log", "trace", "test", "repro"] as const;
export interface Observation { kind: (typeof OBSERVATION_KINDS)[number]; ref: string; excerpt: string }
export interface SuspectedCause {
  status: "suspected";
  file: string; line: number;                  // relative to the run folder (or to `project`'s folder)
  project?: string;                            // another project's name when the cause lives there (cross-service)
  condition: string; firstWrongState: string; whyUpstream: string;
  observations: Observation[]; distinguishingExperiment: string; rejected: string[];
}
export interface NoDefectFound { noDefectFound: { summary: string; observations: Observation[] } }
export type CauseInput = SuspectedCause | NoDefectFound;
export type CauseStatus = "suspected" | "supported" | "no_defect";
export interface CauseRow {
  id: number; orderId: string; todoId?: number; project: string; folder: string; revision: number;
  kind: "suspected" | "no_defect"; status: CauseStatus; file?: string; line?: number; causeProject?: string;
  body: CauseInput; headSha?: string; recordedAt: number; supportedAt?: number; supportedBy?: number;
}
export const CAUSE_LIMITS = { file: 300, ref: 300, excerpt: 400, condition: 300, firstWrongState: 300,
  whyUpstream: 400, experiment: 300, rejected: 10, rejectedChars: 200, observations: 10, summary: 240 } as const;
/** What the governor needs for one bug run (built in dispatch, carried in RunDeps.causeGate). */
export interface CauseGateCtx {
  mode: "observe" | "enforce";
  root: string;                 // the run folder; allow globs match paths relative to it
  allow: string[];              // test globs + docs globs + verify.scratchGlobs
  open(): boolean;              // a suspected (or supported) cause exists for this brief
  onBlock?(tool: string, path: string): void;   // records a cause_gate event (deduped by the caller)
}
export function causeLine(c: CauseRow): string; // "suspected #2 src/cart.ts:41 — the total is read before the discount"
```

### 3.6 `src/engine/cause-tool.ts` — the `cause` tool (pure)

```ts
export const CAUSE_TOOL = "cause";
export const CAUSE_DESCRIPTION: string;       // ≤ 700 chars, §5.1
export const CAUSE_ARGS: ZodRawShape;          // permissive types; the rules live in normalizeCause
export interface CauseCheckCtx {
  folder: string; testGlobs: string[]; scratchGlobs: string[];
  projectFolder(name: string): string | undefined;   // resolveProject under workRoot
  lineCount(abs: string): number | undefined;          // bounded read (verify.bug.causeFileMaxBytes); undefined = missing/unreadable
  isFile(abs: string): boolean;
}
export function normalizeCause(raw: unknown, ctx: CauseCheckCtx):
  { ok: true; cause: CauseInput; target?: { project: string; folder: string; file: string } } | { ok: false; problems: string[] };
export function causeReply(row: CauseRow, ctx: { mode: "observe" | "enforce" }): string;
```

### 3.7 Governor (`governor.ts`) and `src/engine/bisect-guard.ts`

```ts
// governor.ts
GovernorCtx.causeGate?: CauseGateCtx;   // type added in T1, rule in T14
export function causeGateTarget(tool: string, input: Record<string, unknown>, folder: string, gate: CauseGateCtx): string | undefined;
export function causeGateReason(allow: string[]): string;
export function setBisectGuard(g: { enabled: boolean; oracleMaxBytes: number } | undefined): void;

// bisect-guard.ts (pure)
export type OracleFinding = "oracle_missing" | "oracle_too_big" | "oracle_empty" | "oracle_constant";
export function lintOracle(text: string | undefined, maxBytes: number): OracleFinding[];
export function bisectCall(seg: BashSegment): { sub: string; oracle?: string } | undefined;  // `git bisect <sub>`; run → its script
```

### 3.8 The `reproduce` block of the verification policy (`verify-policy.ts`)

```ts
export interface ReproduceSpec {
  run: string[];              // 2–40 words; exactly one word is "{files}" or "{dirs}"; the first word is a program
  timeoutMs?: number;         // 1,000–14,400,000 (default verify.checkTimeoutMs)
  failExit?: number[];        // ≤ 10 whole numbers 1–255 (default verify.bug.failExit)
  setupPatterns?: string[];   // ≤ 20 regexes, each ≤ 200 chars, must compile (default verify.bug.setupPatterns)
  assertionPatterns?: string[]; // same limits (default verify.bug.assertionPatterns)
  junit?: string;             // a repo-relative path the run writes a JUnit XML report to
}
ChecksFileV1.reproduce?: ReproduceSpec;
ResolvedPolicy.reproduce?: ReproduceSpec;   // absent when not declared: the canonical hash of every old policy is unchanged
```

`programs` gains `run[0]`. `policyDiff` adds `reproduce changed: <old> → <new>` (or `added`/`removed`).
`describePolicy` adds `reproduce: <run>` so the operator sees it before accepting (ADR-0085). Example:

```json
{ "version": 1,
  "checks": [{ "name": "typecheck", "run": ["bunx", "tsc", "--noEmit"] }, { "name": "test", "run": "test" }],
  "paths": { "tests": ["tests/**", "**/*.test.ts"] },
  "reproduce": { "run": ["bun", "test", "{files}"], "junit": ".neo/scratch/junit.xml" } }
```

(With `junit`, the project's command must write the report there, e.g. `["bun", "test", "--reporter=junit",
"--reporter-outfile=.neo/scratch/junit.xml", "{files}"]`; the engine deletes the file before each run.)

### 3.9 `src/engine/reproduce.ts` — the reproduction producer

```ts
export type RunClass = "pass" | "assertion_failure" | "setup_error";
export interface Classifier { failExit: number[]; setupPatterns: RegExp[]; assertionPatterns: RegExp[] }
export interface JunitCounts { tests: number; failures: number; errors: number; skipped: number }
export function parseJunitCounts(xml: string): JunitCounts | undefined;     // sums <testsuite …> attributes; bounded input
export function classifierFor(spec: ReproduceSpec, bug: VerifyCfg["bug"]): Classifier;
export function classifyRun(r: { exit: number | null; timedOut: boolean; output: string }, c: Classifier,
  junit?: JunitCounts | "missing"): RunClass;                                // §5.4
export function testOnlyChange(diff: string): { files: string[]; deleted: string[] };   // from a base..head diff of the test paths
export function expandRun(run: string[], files: string[]): string[];         // {files} → "./a", "./b"; {dirs} → "./d"
export interface ReproduceCtx {
  input: VerifyInput; cfg: VerifyCfg; head: string; baseSha: string; worktree: string; policy: ResolvedPolicy;
  testGlobs: string[]; git: VerifyGit;
  /** One engine command like a check (env, cap, budget, abort), returning the kept output too. */
  execOut(name: string, argv: string[], timeoutMs: number | undefined, cwd: string): Promise<{ ev: Evidence; output: string }>;
  /** A worktree at `sha` with the frozen policy files written over it and the frozen setup run there. */
  prepare(sha: string, key: string): Promise<{ ok: true; path: string; evidence: Evidence[] } | { ok: false; reason: string; evidence: Evidence[] }>;
  release(path: string): void;   // force-remove (verify's finally also sweeps)
}
export async function reproduce(ctx: ReproduceCtx): Promise<ProducerOut>;   // never throws
```

### 3.10 Changes to W1's verification (`verdict.ts`, `verify-profile.ts`, `verify.ts`, `verify-producers.ts`, `verify-hub.ts`, `review.ts`)

- `verdict.ts`: `RequiredKind` gains `"reproduction"`; `EvidenceKind` gains `"cause" | "reproduction"`. §4.1 row 13's
  reason appends `; the regression test fails on the base commit and passes here` when the last verification has a
  passing `reproduction` item named `reproduced`.
- `verify-profile.ts`: `ProfileInput.bug?: boolean`; with `bug` and a declared (not lane-forced) work kind `bug`,
  `reproduction` is required for every claim. Implied kinds never add `bug`.
- `verify.ts`: `VerifyInput` gains `bug?: boolean` and `cause?: CauseRow` (the latest cause of the brief); both go into
  the cache key's input signature. `NEEDS_POLICY` gains `reproduction`. The producer order becomes acceptance, held-out,
  captures, migration, contract, then **reproduction only when nothing failed so far**, then review (as today).
  `ProducerCtx` gains `execOut` and `prepare` (§3.9); `restoreFrozenFiles` and the setup loop are reused, not copied.
- `verify-producers.ts`: `makeProducers` adds `reproduction` (always; it fails closed on its own).
- `verify-hub.ts`: `bugFor(project): boolean`; `recordCause(c: NewCause): CauseRow` (event `cause_recorded`);
  `latestCause(ref: { todoId?: number; orderId: string }): CauseRow | undefined`; `causeOpen(ref): boolean`;
  `verify(i)` sets `i.bug ??= bugFor(project)` and `i.cause ??= latestCause(…)`; `record()` marks the cause
  `supported` (bound to the new verification id, event `cause_supported`) when the result is `pass` and the evidence
  holds an ok `cause` item `ref: "cause:<id>"` and an ok `reproduction` item named `reproduced`.
- `review.ts`: `ReviewInput.cause?: CauseRow`; the prompt quotes it as data and adds one rubric line: "For a bug: does
  the change fix the cause the record names, upstream, and not a symptom downstream of it? Does the regression test
  check the bug's condition?" For a no-defect record the reviewer judges its observations.

### 3.11 `src/engine/what-changed.ts`

```ts
export interface WhatChangedInput { project: string; folder: string; since: string; until?: string }
export interface WhatChangedDeps {
  read: GitRead;                                   // createGitRead({ timeoutMs: whatChanged.gitTimeoutMs })
  ledger: Pick<Ledger, "getMeta" | "deployHistory" | "eventsInWindow" | "loopRunsInWindow" | "toolActionsInWindow"
    | "ordersInWindow" | "incidentsOpenedInWindow" | "historyLineage" | "acceptedPolicy">;
  cfg: WhatChangedCfg; now: () => number;
}
export interface WindowEnd { sha?: string; at: number; label: string }   // label: "HEAD", "deployed abc1234", "2026-11-01"
export interface DepChange { file: string; name: string; from?: string; to?: string }   // from/to absent = added/removed
export interface FileChange { path: string; status: "A" | "M" | "D" | "R"; added?: number; deleted?: number }
export interface EventLine { at: number; kind: string; text: string }
export interface WhatChanged {
  window: { from: WindowEnd; to: WindowEnd }; repo: boolean;
  commits: CommitLine[]; moreCommits: number;
  dependencies: DepChange[]; lockfiles: FileChange[]; config: FileChange[]; envKeys: { added: string[]; removed: string[] };
  migrations: FileChange[]; events: EventLine[]; notes: string[];
}
export async function whatChanged(i: WhatChangedInput, d: WhatChangedDeps): Promise<WhatChanged | { error: string }>;
export function renderWhatChanged(w: WhatChanged, maxChars: number): string;   // capped; says so
export function packageJsonDeps(before?: string, after?: string): DepChange[];   // dependencies, devDependencies, peer, optional
export function goModDeps(before?: string, after?: string): DepChange[];          // require lines
export function requirementsDeps(before?: string, after?: string): DepChange[];   // name==version / name>=version lines
export function envExampleKeys(before?: string, after?: string): { added: string[]; removed: string[] };
export const WHAT_CHANGED_TOOL = "what_changed"; export const WHAT_CHANGED_DESCRIPTION: string; export const WHAT_CHANGED_ARGS: ZodRawShape;
```

### 3.12 `src/engine/incidents.ts` — incident core (pure)

```ts
export const INCIDENT_STATES = ["open", "fix_verified", "deployed", "observed", "resolved"] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];
export interface IncidentRow {
  id: number; project: string; folder: string; fingerprint: string; source: string; env: "dev" | "prod";
  title: string; excerpt?: string; url?: string; traceId?: string; events: number; users?: number;
  firstSeen: number; lastSeen: number; causeId?: number; fixSha?: string; fixOrderId?: string; testPath?: string;
  whatChangedFrom?: string; whatChangedTo?: string; state: IncidentState; openedAt: number;
  fixVerifiedAt?: number; deployedAt?: number; deployedSha?: string; deployedBy?: "engine" | "operator";
  observedUntil?: number; observedAt?: number; resolvedAt?: number; resolvedBy?: "engine" | "operator";
  reopenedCount: number; sweepAttempts: number; ticketNoteId?: string; updatedAt: number;
}
export interface IncidentFacts {
  fix?: { orderId: string; headSha: string; at: number; causeId?: number; testPath?: string };  // newest `ready` of a linked todo
  deploy?: { sha: string; at: number; contains: boolean };   // the project's deployed sha now and whether it holds the fix
  sourceOkAt?: number;                                       // the last successful read of its source
  openTodo: boolean;                                         // a linked todo is queued, running, retry or awaiting-acceptance
}
export interface IncidentStep { patch: Partial<IncidentRow>; event: { kind: string; data: Record<string, unknown> }; reopened?: true }
export function advanceIncident(row: IncidentRow, f: IncidentFacts, cfg: { observeDays: number; reopenGraceMs: number }, now: number): IncidentStep | undefined;
export function operatorStep(row: IncidentRow, action: "resolve" | "deployed", cfg: { observeDays: number }, now: number): IncidentStep | { refusal: string };
export function sweepScore(row: IncidentRow, now: number, halfLifeDays: number): number;
export interface SweepTodoFacts { open: boolean; lastFailedAt?: number; cancelledAt?: number }
export function selectForSweep(rows: IncidentRow[], todos: Map<number, SweepTodoFacts>, cfg: SweepCfg, room: number, now: number): IncidentRow[];
export function incidentBrief(row: IncidentRow): string;                           // §7.4
export function incidentDrafts(rows: IncidentRow[], facts: Map<number, IncidentFacts & { linkedTodos: number }>,
  refused: Array<{ project: string; folder: string; key: string; why: string }>, cfg: IncidentsCfg, now: number): AttentionDraft[]; // §7.5
```

### 3.13 `src/engine/incident-sources.ts`

```ts
export interface SourceIssue { fingerprint: string; title: string; count: number; users?: number; firstSeen: number;
  lastSeen: number; traceId?: string; url?: string; excerpt?: string }
export type SourceRead = { ok: true; issues: SourceIssue[]; invalid: number; truncated: boolean } | { ok: false; error: string };
export interface IncidentSourceCfg { project: string; kind: "engine-faults" | "command" | "tracker"; env: "dev" | "prod";
  command?: string[]; timeoutMs?: number; maxItems?: number }
export function sourceAllowed(s: IncidentSourceCfg, prodTelemetry: "never" | "redacted"): { ok: true } | { ok: false; why: string };
export function parseSourceLines(stdout: string, maxItems: number): { issues: SourceIssue[]; invalid: number };
export async function readCommandSource(s: IncidentSourceCfg, d: { run: typeof runCommand; folder: string; timeoutMs: number; maxOutputChars: number; maxItems: number }): Promise<SourceRead>;
export function readEngineFaults(d: { ledger: Pick<Ledger, "eventsInWindow" | "historyLineage">; since: number; until: number;
  exclude: string[]; lineageDepth: number; maxItems: number }): SourceRead;
// fault.ts:
export function faultSignature(component: string, message: string): string;   // the reporter's existing `sig` expression, moved
```

### 3.14 `src/engine/incident-tick.ts` and `src/engine/incident-sweep.ts`

```ts
// incident-tick.ts
export interface IncidentTickDeps {
  ledger: Ledger; cfg: () => NeoConfig; run: typeof runCommand; neoFolder: string; workRoot: string; now: () => number;
  git?: GitRunner;                                     // fix containment reads (default git-read's bounded git)
  notes?: Pick<ProjectNotes, "send">;                  // the cross-project ticket (§7.6)
}
export function createIncidentTick(d: IncidentTickDeps): () => Promise<void>;   // single-flight; never throws
export function fixContained(folder: string, fixSha: string, deployedSha: string, testPath: string | undefined, git: GitRunner): boolean;

// incident-sweep.ts — registered in loop-gate.ts as built-ins
export const incidentSweepGate: BuiltinGate;     // §7.4
export const incidentActionsGate: BuiltinGate;   // §7.5
```

### 3.15 Changes to other existing seams

- **`session-runner.ts`:** `RunResult.permissionDenials?: Array<{ tool: string }>` from the Claude result's
  `permission_denials` (tool names only, never inputs); Codex leaves it absent. `RunDeps.causeGate?: CauseGateCtx`
  (engine-side, never sent to the SDK) goes into the `GovernorCtx` of both `buildGovernorHook` and `buildCanUseTool`.
- **`scheduler.ts`:** `TickDeps.opensFolder?: (def: T) => boolean` (default true); when false the busy-folder and
  throttle checks are skipped. After `setLastRun`, an `at` loop is disabled (`setEnabled(name, false)`) before start.
- **`goal.ts` / `loop-runner.ts` / `project-loop.ts`:** the judge check returns `tokens`; `runLoop` sums worker and
  judge tokens and denials; `maxTokens`; `ProjectLoopOpts.brief?: (prompt: string) => string` (default `loopBrief`).
- **`loops.ts`:** `startLoop`/`startScheduledLoop` go through `preFire`/`finishFire`; `dreamGateOutcome` and
  `secretaryGateOutcome` are deleted (moved to `loop-gate.ts`); `MEMORY_DREAM` gets `gate: memory-scope`, `SECRETARY`
  gets `gate: open-decisions`; `ERROR_SWEEP` is redefined as a script-only loop with `gate: incident-sweep`; a new
  built-in `incident-actions`; `loopPreambleBrief(prompt)` = `briefWithProjectDocs(prompt)` with `PUSH_RULE`
  replaced by `LOOP_PUSH_RULE`; `/loop <name> live|observe`; `ScheduledLoopDeps.alert?` and `fire?: FireDeps`.
- **`standing-rules.ts`:** `loopBrief(prompt, opts?: { silentToken?: string })` adds one sentence naming the token
  when it is set; without it the text is byte for byte today's.
- **`producers/scan.ts`:** `runProbes` records `deploy_seen` through `ledger.recordDeploySeen` when a probe's sha
  differs from the previous `deploy:<project>` sha.
- **`todo-queue.ts`:** `submit` takes `incidentId?: number` and stores it; nothing else changes.
- **`attention-briefs.ts`:** templates for `incident_no_todo`, `incident_reopened`, `incident_stuck` (size `standard`).
- **`attention-actions.ts`:** actions `golive`, `resolve`, `deployed`; `→ todo` on an `incident` item passes
  `workKind: "bug"` and `incidentId` (from the item's facts).
- **`needs-you.ts`, `attention-explain.ts`, the console catalogues:** the new kinds (§8.2).
- **`commands.ts`:** `/incidents [project]`, `/incident <id>` (admin).
- **`dashboard.ts`:** the project view's incident line; `TodoDetail` gains `cause` and `incident`.
- **`dispatch.ts`:** the `cause` tool beside `report`; `RunDeps.causeGate`; the bug lines; `what_changed`.
- **`pipeline.ts` / `ingress.ts`:** `dispatchDepsFrom` passes `whatChanged: cfg.whatChanged`; `ingressToolDeps` sets
  `whatChanged: undefined`.
- **`daemon.ts`:** `configureLoopBuiltins`, `setBisectGuard`, the incident tick step, no secretary gate code.

## 4. Loops

### 4.1 One fire, in order

1. **Scheduler** (scheduled only): enabled, due, and — only for a loop that opens a worker — folder not busy and not
   throttled. `setLastRun` first (a gated fire never spins); an `at` loop is then disabled.
2. **`preFire`:**
   1. `observe = effectiveObserve(loop)`; `mode` = `builtin` (gate kind builtin and no prompt), `script` (command gate
      and no prompt) or `worker`.
   2. Daily cap (scheduled only; a manual fire is never blocked, but counts): `loopDaySpend(name, dayStart(now))`;
      `fires ≥ dailyFires` or `tokens ≥ dailyTokens` → a `capped` row, plan `skip` with the notice "🔁 <loop>: paused
      at its daily cap (<n> fires · <t> tokens) until tomorrow", sent at most once per local day (`cap_notice_day`).
   3. Start the `loop_runs` row.
   4. Gate: none → fire. Script-only in observe mode → not run: plan `done` with report "🔎 observe · would run:
      <command or built-in name>", gate mark `not_run`. Otherwise `runGate` (a built-in gets `{ observe, how }` and
      must have no side effect in observe mode).
   5. Gate skip → plan `skip` (`gated`), silent. Gate error → plan `skip` (`gate-error`); a scheduled fire sends
      "🔁 <loop>: gate error — <detail>" at most once per local day (`gate_notice_day`) and records `loop_gate_error`;
      a manual fire always replies.
   6. Script-only fire: plan `done`; the report is the gate's context (sent word for word when non-empty).
   7. Worker fire: the prompt becomes `[OBSERVE_NOTE + "\n\n"] + prompt + ["\n\n" + gateSection(context)]`; observe
      forces `maxIterations` to 1 and `readOnly` (the run's `disallowedTools` gain `READONLY_DENY`).
3. **Run** (worker plans): `runProjectLoop` as today, plus `brief` (`loopPreambleBrief` when `preamble`, else `loopBrief`
   with the silence token), the token cap, and the sinks below.
4. **`finishFire`:** end the row (outcome, iterations, tokens, cost, denials, `output` = any text was delivered); quiet
   counter; denials line; for an observe fire, raise the `loop_observing` item.

### 4.2 What the operator sees (scheduled fires)

| Situation | Sent |
|---|---|
| Worker text | as today; with `silentToken` set, a message equal to it (trimmed) is dropped |
| Observe fire | each message prefixed `🔎 observe · `; one `loop_observing` needs-you item (§8.2) |
| Gate skip, cap after the first notice of the day | nothing |
| Gate error | one line per local day |
| Script-only report | the output, word for word, when not empty |
| Script exit ≥ 2, timeout or spawn error | one alert line: `🔁 <loop>: script failed (exit N): <last stderr line>` |
| Permission denials (`reportDenials`) | `#<project> loop <name>: 3 actions were denied (Bash ×2, WebFetch)` |
| `quietAlertAfter` = N quiet fires in a row | `🔁 <loop>: <N> fires produced nothing and never met the goal (<t> tokens). Check its prompt or turn it off: /loop <name> off`, then the counter resets |

A quiet fire is a worker fire that delivered no text and did not meet its goal. A fire with text, a met goal, a
script or built-in fire, a skip or a cap leaves the counter unchanged except text or a met goal, which reset it.
Manual fires keep today's start, progress and outcome lines; their gate skip text is today's (`🔁 <loop>: ⚠️ <detail>`).

### 4.3 Built-in loops after W2

| Loop | Change |
|---|---|
| `memory-dream` | `gate: { kind: "builtin", name: "memory-scope" }`; same outcome object as `dreamGateOutcome` today |
| `secretary` | `gate: open-decisions`; the daemon still routes it to the Decisions chat and interpolates its prompt; same outcome as `secretaryGateOutcome` |
| `error-sweep` | was a prompt over a log nothing writes; now script-only, `gate: incident-sweep`, cron `30 3 * * *`, folder Neo, off by default |
| `incident-actions` | new, script-only, `gate: incident-actions`, cron `15 4 * * *`, off by default |
| `green`, `docs-sweep`, `mywellbeing-checkin` | unchanged |

### 4.4 Observe mode

`OBSERVE_NOTE`: "[Neo · observe mode] This loop has not been approved to act. You are read-only this time: no edits,
no shell. Investigate, then write as your reply exactly what you would change and why (files, commands, expected
result). The operator reads it and decides whether this loop may act." `setLoopObserve(…, false)` (the `golive` tap
or `/loop <name> live`) writes the override, resolves the `loop_observing` item and records `loop_observe_off`;
`/loop <name> observe` sets it on (`loop_observe_on`). A command **goal** still runs in observe mode: it is the
loop's own engine check, not the worker. Built-in loops start live (their definitions have no `observe`).

### 4.5 Decision 4 (T30, waits): `ask_operator` for loop workers

With `loops.askOperator` and `LoopDef.askOperator` both true, `loopRunExtras` attaches a `neo` server with only
`ask_operator` (no `dispatch`, `todo`, notes or relay). The decision carries the loop's project and folder and a
`loop <name>` marker. The iteration that raised it stops (its escalations stay auto-denied). The answer is never
resumed as a session and never re-dispatched: the loop's next fire gets an engine-rendered `## Operator answers since
the last fire` block (decisions raised by this loop and answered since the mark kept in `meta`
`loop:<name>:answersThrough`). Either switch off → today's behaviour (no `neo` server). The decision row mechanism
(how a loop decision is found again) is settled in T30's brief once decision 4 is answered; it must not let a loop
decision resume or dispatch anything.

## 5. The bug flow

### 5.1 The `cause` tool

Attached by `neoMcpServers` beside `report` when `opts.verify.bug` is set (dispatch sets it for a bug-flow order),
never on a consult, a customer chat, ingress deps or a Codex read-only lane. Description: "Before you change code
for this bug, state what you believe is wrong. Give the file and line, the condition, the first wrong state, why it
is upstream of the symptom, a distinguishing experiment, the hypotheses you rejected, and at least one observation
(log, trace, test or repro: where it is plus a short quoted excerpt). If you find no defect, send noDefectFound with
your observations instead. Neo marks the cause supported only when your regression test fails on the base commit and
passes at your last commit. A second call is a new revision."

`normalizeCause` returns every problem at once: exactly one of the two shapes; `status` must be `suspected` (any other
value, `supported` included, is refused: "Neo sets supported itself, after the reproduction gate passes"); text
fields 1–limit chars (§3.5); `line` a whole number ≥ 1; `file` relative, no `..`, inside the folder (or the named
project's folder), a regular file, and `line ≤ lineCount(file)`; `project`, when set, resolves under `workRoot`;
1–10 observations; each `ref` 1–300 and `excerpt` 1–400 chars; a `test` observation's `ref` is an existing file
matching the test globs; a `repro` observation's `ref` is an existing file under the test globs or the scratch globs;
`log`/`trace` refs are free text; any text field or excerpt that `findSecret` matches is refused ("quote it without
the secret"); `rejected` ≤ 10 × 200; `noDefectFound.summary` 1–240. Unknown fields are ignored.

Handler: normalize → `hub.recordCause({ orderId, todoId, project, folder, input, causeProject, headSha })` →
`causeReply`. Revisions count per todo (else per order). The reply: "Cause recorded (revision 2): src/cart.ts:41 — …
You may now edit code. Neo marks it supported only when your regression test fails on the base commit and passes at
your last commit." (observe: "…Neo notes code edits made before a cause."); no-defect: "Recorded: no defect found.
End with `report` status `no_change_needed` and evidence; a reviewer must agree."

### 5.2 The cause gate

Built in `dispatchToProject` for a bug-flow order on a Claude worker when `verify.bug.causeGate` is on:
`{ mode, root: order.folder, allow: [...testGlobs, ...docGlobs, ...cfg.scratchGlobs], open: () =>
hub.causeOpen({ todoId, orderId }), onBlock }`. Test globs: the frozen policy's `paths.tests`, else
`verify.bug.testGlobs`; docs globs: the policy's `paths.docs`, else `verify.pathKinds.docs`. The same test globs feed
the reproduction (§5.3), so the gate and the gate's proof agree. `onBlock` records one `cause_gate` event per (order,
path) with `{ tool, path, mode }`. On a Codex worker: one `cause_gate_unavailable` event per run instead.

The rule, in `decide()` right after the side-lane rule (before the safe-tool allow), only when `ctx.causeGate` is set:

1. `causeGateTarget` (pure, cheap) finds the first written path that resolves (with `realish`) inside `root` and does
   not match an allow glob (matched on the root-relative path):
   - `Write`, `Edit`, `MultiEdit`: `file_path`; `NotebookEdit`: `notebook_path`.
   - `Bash` through `walkBash`: each segment's redirects, `writeTargets(seg)`, the paths after `--` of `git checkout` and
     `git restore`; and `git apply`, `git am` or `patch` in any segment → the target `(hidden targets: <command>)`.
   - Anything else → none. Paths outside `root` → none (the fence rules judge them).
2. Only for a target: `open()`. Open → no opinion. Closed → `onBlock(tool, target)`; enforce → `{ deny:
   causeGateReason(allow) }`; observe → no opinion.

`causeGateReason`: "This is a bug fix: before you change code, record the suspected cause with the `cause` tool (file,
line, condition, the first wrong state, why it is upstream of the symptom, and at least one observation). You may
already write a reproduction test (<up to 3 test globs>), docs, and files under .neo/scratch/." A deny never escalates
and trust never lifts it. A `noDefectFound` record does not open the gate.

### 5.3 The reproduction producer, in order (`reproduce(ctx)`)

1. **Cause.** `c = ctx.input.cause`. Claim `ready`: `c` missing → blocked "missing evidence: no cause recorded — call
   the `cause` tool first"; `c.kind === "no_defect"` → blocked "missing evidence: the cause record says no defect was
   found; record the suspected cause you fixed". Claim `no_change_needed`: `c?.kind === "no_defect"` → evidence `cause`
   ok, **stop** (no runs); else blocked "missing evidence: a no-change claim on a bug needs a cause record with
   noDefectFound". Every path adds the `cause` evidence item (`source: "worker"`, `ref: "cause:<id>"`, note = `causeLine`).
2. **Command.** `policy.reproduce` absent → blocked "reproduction command not declared (.neo/checks.json `reproduce`) —
   the operator adds and accepts it" (not worker-fixable).
3. **Test-only change.** `diff = git.diff(folder, base, head, [":(glob)<g>" for each test glob], full)`;
   `{ files, deleted } = testOnlyChange(diff)` (added and modified files under the test globs; deleted ones are not
   tests to run). No files → blocked "missing evidence: no regression test in the change (test paths: …)". More than
   `verify.bug.maxTestFiles` → blocked "missing evidence: N test files changed; keep the regression test to at most M
   files". A file name with a control character → blocked.
4. **Base worktree.** `prepare(baseSha, key)`: a detached worktree under `verify.worktreeRoot`, the frozen policy files
   written over it, the frozen setup run there. Failure → unavailable "reproduction: setup failed at the base commit:
   <name>" (never pass; the worker cannot fix the base).
5. **Control run** (when `verify.bug.controlRun` and at least one file exists at the base): `expandRun(run, the files
   present at base)` once in the base worktree. Not `pass` → blocked "missing evidence: reproduction not established —
   the tests fail on the base commit without your change: <first error line>". All files new → evidence note "control:
   skipped (every test file is new)".
6. **Apply** the test-only diff (`git.apply`, binary). Fails → unavailable "reproduction: the test-only change does not
   apply at the base commit".
7. **Experiment:** `reproRuns` runs of `expandRun(run, files)` in the base worktree, each classified. All
   `assertion_failure` → continue. All `pass` → blocked "missing evidence: reproduction not established — the
   regression test passes on the base commit". Any `pass` and any failure → blocked "missing evidence: reproduction not
   established — the regression test is flaky on the base commit (fail, pass)". Otherwise (a `setup_error`, none
   passing) → blocked "missing evidence: reproduction not established — setup error on the base commit: <first error
   line>" (review focus 5).
8. **Head:** `reproRuns` runs in the verification worktree at head. All `pass` → continue. Mixed with a pass → blocked
   "missing evidence: the regression test is flaky at your commit". Otherwise → **fail** "the regression test fails at
   your commit".
9. **Summary item** `{ kind: "reproduction", name: "reproduced", ok: true, source: "engine", ref: files.join(","),
   note: "fails on the base commit (assertion), passes at <sha7>" }`.
10. `release` the base worktree in `finally` (the W1 boot sweep of `worktreeRoot` catches a crash).

Each run is an evidence item (`kind: "reproduction"`, names `control`, `base-1`…, `head-1`…, `ok` = the expected class,
`note` = the class). Every reason a worker can fix starts with "missing evidence:", so W1's `WORKER_FIXABLE` rule
(`verify-finish.ts`) sends the follow-up with no change there. The runs share the verification's total time budget.
Cost: 1 control + 2 × `reproRuns` targeted runs plus one base setup.

### 5.4 The classifier (`classifyRun`, first match)

| # | Input | Class |
|---|---|---|
| 1 | timed out | `setup_error` |
| 2 | JUnit declared and the report is missing after the run | `setup_error` |
| 3 | JUnit counts: `tests` = 0 | `setup_error` |
| 4 | JUnit: `errors` > 0 | `setup_error` |
| 5 | JUnit: `failures` > 0 | `assertion_failure` |
| 6 | JUnit: no failure, exit 0 | `pass` |
| 7 | JUnit: no failure, exit ≠ 0 | `setup_error` |
| 8 | no JUnit: exit 0 | `pass` |
| 9 | no JUnit: a setup pattern matches the output | `setup_error` |
| 10 | no JUnit: exit ∈ `failExit` and an assertion pattern matches | `assertion_failure` |
| 11 | otherwise | `setup_error` |

A spawn error is engine-side: the run's evidence note says `unavailable: spawn error`, and the producer returns
`unavailable`. Defaults (`verify.bug`): `failExit [1]`; `setupPatterns`: `Cannot find module`, `Cannot find package`,
`ModuleNotFoundError`, `ImportError`, `SyntaxError`, `error TS\d+`, `is not a function`, `is not exported`, `does not
provide an export named`, `has no exported member`, `undefined: \w+`, `\[build failed\]`, `no test files`, `No tests
found`, `collected 0 items`, `0 pass\b[\s\S]*0 fail\b`; `assertionPatterns`: `expect\(`, `AssertionError`,
`\bassert`, `Expected`, `Received`, `--- FAIL:`, `\(fail\)`, `✗`. The project's `reproduce` lists replace them.

`expandRun`: `{files}` becomes one word per file, each `./` + the repo-relative path (a file named `--x.test.ts` can
never become an option); `{dirs}` becomes the unique folders as `./<dir>` (`./` for the top folder). Words go to
`runCommand` as an argv, never through a shell.

### 5.5 Verdicts for bug orders

No change to `assignVerdict` except row 13's reason (§3.10). A `ready` bug claim is `ready` only when the last
verification passed, which now needs the reproduction. `flaky`, `setup error` and "passes on base" are `blocked`
reasons, so enforce sends them back up to `checkRetries` times. A cause in another project ends best with `report`
status `handback` and the reason; the verdict is `handback` (W1 row 2).

## 6. Diagnosis

### 6.1 `what_changed`

Attached by `neoMcpServers` on dispatch and project sessions when `deps.whatChanged?.enabled`, never on a consult, a
customer chat or ingress deps. Arguments: `project?` (default the session's own; any project under `workRoot`),
`since` (required), `until?`. The handler resolves the folder with `resolveProject`, calls `whatChanged`, renders it,
and records `what_changed` `{ project, since, commits, chars }`.

| `since` | from | to (default) | ledger window |
|---|---|---|---|
| a sha (7–40 hex, must exist) | that commit | `until` sha, else HEAD | the commit's time → now |
| an ISO date (not in the future) | the last commit before it on HEAD (none → the empty tree) | HEAD | the date → now |
| `last-deploy` | the `deploy:<project>` sha | HEAD | its `deploy_seen` time (else the probe's time) → now |
| `previous-deploy` | the deploy before the current one | the current deployed sha | between the two `deploy_seen` times |

`until` accepts a sha, a date or `deployed`. A project without a deploy probe or history gets the error "no deploy
recorded for <project>". A folder that is not a git repository gets the ledger part only, with the note "not a git
repository". Every git call goes through `createGitRead({ timeoutMs: whatChanged.gitTimeoutMs })`; a timeout becomes a
note, never a throw.

Sections (each capped, "[… N more]"): **commits** (`git log --max-count=maxCommits+1`, newest first, short sha, time,
subject); **dependencies** (`git diff --numstat --name-status` over the range, then for each changed file matching
`dependencyFiles`: `package.json` → `packageJsonDeps`; `go.mod` → `goModDeps`; `requirements*.txt` → `requirementsDeps`;
other lockfiles → numstat only); **config** (files matching `configGlobs`, numstat only, never contents; `.env.example`
→ key names added and removed, never values); **migrations** (files matching the folder's accepted policy
`paths.migration`, else `migrationGlobs`); **engine events in the window, for this project**: deploys seen (from → to),
updater runs (host-wide, labelled "host"), loop fires of loops in this folder (name, outcome, tokens), approvals
(`auto_approvals` and `tool_actions` with verdict `auto`/`escalate` in this folder: count by tool, first labels),
dispatch ends (order, verdict, sha7; orders whose lineage the history firewall excludes are left out), incidents opened.
Manifest files over `whatChanged.maxFileBytes` are listed, not parsed. The text ends with "(capped at N characters)"
when cut.

### 6.2 Observability (ADR-0087 proposed; T31/T32 wait on decision 5)

**Built now (T5, T18):** `observability.prodTelemetry: "never" | "redacted"` (default `never`). An incident source with
`env: "prod"` is refused unless it is `redacted` (§7.1). Nothing else reads production data in W2.

**Designed for T31 (after decision 5):** in-process tools on the `neo` server, attached on dispatch and project
sessions only when `observability.enabled` and the project has a profile: `telemetry_count({ labels?, contains?, level?,
since, until })`, `telemetry_logs({ …same, limit? })`, `telemetry_trace({ traceId })`. The engine composes the selector
from `observability.projects.<name>` (`env`, fixed matchers) and only the `allowLabels` names from the arguments (values
as literals); a raw query string is never accepted. `telemetry_logs` is refused unless a `telemetry_count` with the same
selector ran in the session within `countFreshMs` and returned at most `maxLines`. Lines are capped, each line passes
`findSecret` and the configured `piiPatterns` (a hit is withheld and counted), every call records `telemetry_query`.
Credentials: engine `.env` variables named in `observability.adapter.tokenEnv`, added to the worker env scrub. A `prod`
environment needs `prodTelemetry: "redacted"`. A missing or failing backend answers "observability unavailable: …".
The tool descriptions carry count-first and one-hypothesis-per-query (plan 2.7).

**Designed for T32:** an incident source `kind: "tracker"` that lists issues through the chosen tracker's API with an
engine-held read-only token and maps them to `SourceIssue` (fingerprint = the tracker's issue id or fingerprint;
events, users, first and last seen, a permalink). Same policy gate.

### 6.3 The bug lines (plan 2.7, in W1's verification section)

`verificationSection` gains `bug?: { testGlobs: string[]; reproduce?: string; whatChanged: boolean }`. When set, after
the W1 lines and before the UI/migration/acceptance lines:

```
- Bug: find the cause before you change code. Reproduce it, trace it back to the first wrong state, then call `cause`
  (file, line, condition, why it is upstream of the symptom, at least one observation). Until then Neo refuses code
  edits; tests (<≤ 3 globs>), docs and .neo/scratch/ stay open.
- Prove the fix: your new or changed test must fail on the base commit with an assertion (not a missing import or a
  setup error) and pass at your last commit. Neo runs both[ with `<reproduce run>`][; no reproduce command is
  declared, so Neo cannot prove it yet].
- One hypothesis at a time: name the hypothesis each query or experiment tests; list the ones you rejected in `cause`.
  No defect? Call `cause` with noDefectFound, then `report` `no_change_needed` with evidence.
[- `what_changed` lists commits, dependency, config and migration changes and Neo's events since a commit, a date or
  the last deploy.]
```

In observe mode the first line ends "…Neo notes code edits made before it." instead of "refuses". The section stays
≤ 1,800 characters with every optional line except acceptance. Orders that are not bug-flow orders get exactly W1's
section. The preamble does not change (decision 11 met by not touching it).

## 7. Incidents

### 7.1 Sources and ingest (an engine job, ADR-0009)

The tick (`createIncidentTick`, a heartbeat step, single-flight) reads every source in `incidents.sources` at most
every `incidents.readEveryMs`:

1. `sourceAllowed(s, prodTelemetry)` false → no read; one `incident_source_refused` event per source per local day;
   the nightly reconcile shows an `incident_source_refused` item (§7.5).
2. `engine-faults` (Neo's own folder): `engine_fault` events from `max(last ok read, now − lookbackDays)` to now,
   grouped by `faultSignature(component, message)`: count, first and last time, title `<component>: <first line>` (≤ 200).
   Left out: components starting with an `engineFaults.excludeComponents` prefix (default `ingress`, `inbox`), and
   events whose order lineage the history firewall excludes (`historyLineage` + `orderVerdict`, ADR-0067). `env` is
   `dev`.
3. `command`: `runCommand(command, { cwd: project folder, timeoutMs, maxOutputChars })`. Output: one JSON object per
   line `{ fingerprint (1–200), title (1–200), count (≥ 0), users?, firstSeen, lastSeen (ms or ISO), traceId? (≤ 200),
   url? (http/https, stored redacted like the probes), excerpt? (≤ 400) }`; at most `maxItems` lines; an invalid line is
   skipped and counted. Exit ≠ 0, timeout or spawn error → `{ ok: false }`.
4. `tracker`: T32, after decision 5.
5. Every title and excerpt passes `findSecret`: a hit stores "[withheld: looks like a secret (<pattern>)]".
6. Upsert by `(project, fingerprint)`: a new row is `open` (event `incident_opened`), with `whatChangedFrom/To` = the
   deployed shas before and at its `firstSeen` from `deployHistory`; an existing row refreshes counts, `lastSeen`,
   title, excerpt, trace and url (never its state). The source's read result goes to `meta`
   `incident-source:<project>:<kind>` `{ lastReadAt, lastOkAt?, error?, invalid }`; a failure records
   `incident_source_error` once per source per local day.

### 7.2 The state machine (`advanceIncident`, first match; derived on every tick for rows not `resolved`, and for
`resolved` rows only rule 1)

| # | State | Fact | New state | Patch |
|---|---|---|---|---|
| 1 | `deployed`, `observed`, `resolved` | `lastSeen > (deployedAt ?? resolvedAt) + reopenGraceMs` | `open` | `reopenedCount+1`, `sweepAttempts 0`, fix, deploy, observe and resolve fields cleared (kept in the `incident_reopened` event) |
| 2 | `open` | `fix` (a linked todo's newest order has verdict `ready`, observe or enforce) | `fix_verified` | `fixSha`, `fixOrderId`, `causeId`, `testPath`, `fixVerifiedAt` |
| 3 | `fix_verified` | a newer `fix` | `fix_verified` | the fix fields |
| 4 | `fix_verified` | `deploy.contains` | `deployed` | `deployedAt = now`, `deployedSha`, `deployedBy "engine"`, `observedUntil = now + observeDays` |
| 5 | `deployed` | `now ≥ observedUntil`, `sourceOkAt ≥ observedUntil`, `lastSeen ≤ deployedAt + reopenGraceMs` | `observed` | `observedAt` |
| 6 | `observed` | `testPath` set and no open todo | `resolved` | `resolvedAt`, `resolvedBy "engine"` |

`operatorStep`: `resolve` from any state but `resolved` → `resolved` (`resolvedBy "operator"`); `deployed` only from
`fix_verified` → `deployed` (`deployedBy "operator"`, no sha). Every step writes one `incident_state` event
`{ id, from, to, why }`; rule 1 also raises the `incident_reopened` item at once (`raise`, ADR-0018).

**Facts.** `fix` = `ledger.incidentFixFacts(id)`: over todos with this `incident_id`, the newest order whose outcome
verdict is `ready`, with its head sha, its verification's `reproduced` item (`testPath` = the first file) and its `cause`
item (`causeId`). `deploy` = `deploy:<project>` meta; `contains = fixContained(folder, fixSha, deployedSha, testPath)`:
`isAncestor(fixSha, deployedSha)`, or `git rev-parse <deployedSha>:<testPath>` equals the same at `fixSha` (a squash or
rebase merge). Each pair's answer is cached for the tick. `sourceOkAt` from the source's meta. A deploy fact never comes
from a merge, a branch name or a claim.

### 7.3 The cross-project ticket (plan 2.9 "a cross-service finding opens a ticket")

When an incident is `open`, its newest linked todo ended `failed` with verdict `handback` or `blocked`, the cause row of
that todo names a `causeProject` other than the incident's project, and `ticketNoteId` is empty: the tick sends one
project note through `notes.send` from the incident's project to `causeProject` (`kind: "request"`, severity
`normal`, `ref: "incident-<id>"`, title "Incident #<id> in <project> traces to your code", body = the incident title,
fingerprint and counts, and the cause's file, line, condition and why-upstream as quoted data). It stores the note id
and records `incident_ticket`. A refused note (a secret shape) is recorded, never retried in a loop.

### 7.4 The error sweep (built-in `incident-sweep`)

For the loop's folder's project, when `incidents.enabled`:
1. Refuse (gate error, once-a-day line) when verification is `off` or the bug flow is off for the project: "the sweep
   needs verify mode observe or enforce and the bug flow for <project>".
2. `room = maxTodosPerDay − todos made today with an incident_id in this project`; `room ≤ 0` → `{ fire: false,
   detail: "paused at the daily cap" }` (the fire controller's once-a-day notice).
3. `selectForSweep`: rows `open`, `sweepAttempts < maxAttempts`, no open linked todo, no linked todo failed within
   `retryAfterDays`, no linked todo cancelled after the incident's `lastSeen`; sorted by `sweepScore` (events ×
   max(1, users) × 0.5^(age days / halfLifeDays), age from `lastSeen`) descending, then `firstSeen`, then `id`; at most
   `min(topN, room)`.
4. Observe: `{ fire: true, context: "🔎 observe · would queue bug todos for: #12 …, #9 …" }`; nothing is written.
5. Live: for each, a thread under the loop fire's cause when there is one (else a `loop` root), then
   `todo.submit({ project, brief: incidentBrief(row), workClass: "background", cause, workKind: "bug", engineSize:
   sweep.size, incidentId: row.id }, launcher.deps, launcher.replyChat)`; `sweepAttempts+1`; the report lists
   "#<incident> → todo #<n>". No launcher → gate error "the todo queue is not ready".

`incidentBrief`: "Fix the error behind incident #<id> in <project> (<env>). Title (quoted data): "<title>".
Fingerprint: <fp>. Seen <n> times[ by <u> users], first <date>, last <date>.[ Trace: <id>.][ Sample (quoted data):
"<excerpt>".] Start with `what_changed` since <whatChangedFrom or first-seen date>. Find the cause first (`cause`),
write a regression test that fails before your fix, then fix it. If the cause is in another project, record it with
`project` set and end with `report` status `handback`." Values are JSON-quoted, never instructions. The sweep never
pushes: its todos are dispatches under ADR-0069/0081.

### 7.5 The action-item sweep (built-in `incident-actions`)

Reconciles source `incident` over every project (`reconcileAll`, ADR-0018) with `incidentDrafts`. Zero tokens; its
fire is silent. Kinds (key `incident:<id>` unless stated):

| Kind | When |
|---|---|
| `incident_reopened` | `open` with `reopenedCount > 0` and no verified fix yet |
| `incident_no_todo` | `open`, no linked todo at all (cancelled ones count as none), `openedAt + actionGraceDays` passed |
| `incident_stuck` | `open`, `sweepAttempts ≥ maxAttempts` |
| `incident_no_test` | `fix_verified`, `deployed` or `observed` with no `testPath`, `fixVerifiedAt + actionGraceDays` passed |
| `incident_undeployed` | `fix_verified` for longer than `actionGraceDays` |
| `incident_source_refused` (key `source:<project>:<kind>`) | a configured source the data policy refuses |

### 7.6 Retention

Incident and cause rows stay (the record W7 indexes). `loop_runs` older than `loops.runsKeepDays` are pruned every 50
inserts.

## 8. Operator surfaces

### 8.1 Lines and commands

- Loop lines: §4.2. The result line of a bug order in enforce: W1's verdict line, whose reason now names the
  reproduction (§3.10).
- `/incidents [project]` (admin): one line per non-resolved incident, newest activity first, at most 20: `#12 open ·
  neo · dispatch: cannot read HEAD … · 14× · last 2h ago · todo #881 running`, then counts by state.
- `/incident <id>` (admin): every field, the linked todos and their verdicts, the cause line, the fix sha and test,
  the deploy facts and the last `incident_state` events.
- `/loop <name> live` / `observe`; `/loop` lists `· observe` and `· script` markers.
- Numbers, shas and dates are LTR isolates (`bidi.ts`) on every surface; AR and EN texts live in the console catalogues.

### 8.2 Attention items

| Source | Kind | Class | Actions |
|---|---|---|---|
| `loop` | `loop_observing` (key = loop name) | needs_you | **golive**, snooze, dismiss |
| `incident` | `incident_reopened` | needs_you | todo, **resolve**, snooze |
| `incident` | `incident_no_todo` | needs_you | todo, **resolve**, snooze, dismiss |
| `incident` | `incident_stuck` | needs_you | todo, **resolve**, snooze |
| `incident` | `incident_no_test` | needs_you | snooze, dismiss |
| `incident` | `incident_undeployed` | needs_you | **deployed**, **resolve**, snooze |
| `incident` | `incident_source_refused` | needs_you | snooze, dismiss |

`golive` → `setLoopObserve(false)`; `resolve`/`deployed` → `operatorStep` (a refusal keeps the buttons); `→ todo`
on an incident item queues a `bug` todo with its `incidentId` (a second tap shows the existing todo, as today). Facts
carry `incident`, `project`, `fingerprint`, `state` and counts; `explainAttention` texts in AR and EN.

### 8.3 Console

- Loops tab: the form gains a gate command, the `at` time (an LTR datetime field), observe (checked by default, from
  `loops.observeNewLoops`), daily fires, daily tokens, max tokens per fire, and preamble; a loop row shows `observe`,
  `script-only` and its last fire (time, outcome, tokens); a **go live** button on an observed loop
  (`POST /api/loop/observe { name, on }`, admin-gated).
- Todo detail: `cause` (status, `file:line`, condition, revision) and `incident` (id, state).
- Project view: "N open incidents · M reopened".

## 9. Ledger v20 ("find the bug", frozen once shipped)

```sql
CREATE TABLE causes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL, todo_id INTEGER, project TEXT NOT NULL, folder TEXT NOT NULL,
  revision INTEGER NOT NULL,                 -- 1, 2, … per todo (else per order)
  kind TEXT NOT NULL,                        -- 'suspected' | 'no_defect'
  status TEXT NOT NULL,                      -- 'suspected' | 'supported' | 'no_defect'
  file TEXT, line INTEGER,                   -- NULL for no_defect
  cause_project TEXT,                        -- set when the cause lives in another project
  body TEXT NOT NULL,                        -- JSON CauseInput (validated)
  head_sha TEXT,                             -- HEAD of the run folder when recorded
  recorded_at INTEGER NOT NULL, supported_at INTEGER, supported_by INTEGER   -- verifications.id
);
CREATE INDEX idx_causes_order ON causes (order_id, id);
CREATE INDEX idx_causes_todo ON causes (todo_id, id);

CREATE TABLE incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL, folder TEXT NOT NULL, fingerprint TEXT NOT NULL,
  source TEXT NOT NULL,                      -- 'engine-faults' | 'command' | 'tracker'
  env TEXT NOT NULL,                         -- 'dev' | 'prod'
  title TEXT NOT NULL, excerpt TEXT, url TEXT, trace_id TEXT,
  events INTEGER NOT NULL DEFAULT 0, users INTEGER,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  cause_id INTEGER, fix_sha TEXT, fix_order_id TEXT, test_path TEXT,
  what_changed_from TEXT, what_changed_to TEXT,
  state TEXT NOT NULL,                       -- open | fix_verified | deployed | observed | resolved
  opened_at INTEGER NOT NULL, fix_verified_at INTEGER,
  deployed_at INTEGER, deployed_sha TEXT, deployed_by TEXT,
  observed_until INTEGER, observed_at INTEGER,
  resolved_at INTEGER, resolved_by TEXT,
  reopened_count INTEGER NOT NULL DEFAULT 0, sweep_attempts INTEGER NOT NULL DEFAULT 0,
  ticket_note_id TEXT, updated_at INTEGER NOT NULL,
  UNIQUE (project, fingerprint)
);
CREATE INDEX idx_incidents_state ON incidents (state, project);

ALTER TABLE project_todos ADD COLUMN incident_id INTEGER;
CREATE INDEX idx_todos_incident ON project_todos (incident_id);

CREATE TABLE loop_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  loop TEXT NOT NULL, folder TEXT NOT NULL,
  how TEXT NOT NULL,                         -- 'manual' | 'scheduled'
  mode TEXT NOT NULL,                        -- 'worker' | 'script' | 'builtin'
  observe INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL, ended_at INTEGER,
  gate TEXT NOT NULL,                        -- 'none' | 'fire' | 'skip' | 'error' | 'not_run'
  gate_detail TEXT,
  outcome TEXT,                              -- LoopRunOutcome
  iterations INTEGER NOT NULL DEFAULT 0,
  tokens TEXT,                               -- JSON RunTokens (worker + judge)
  total_tokens INTEGER NOT NULL DEFAULT 0,   -- totalTokens(tokens), summed by the daily cap
  cost_usd REAL NOT NULL DEFAULT 0,
  denials TEXT,                              -- JSON { tool: count }
  output INTEGER NOT NULL DEFAULT 0,
  detail TEXT, thread_id INTEGER
);
CREATE INDEX idx_loop_runs_loop ON loop_runs (loop, started_at);
CREATE INDEX idx_loop_runs_folder ON loop_runs (folder, started_at);

ALTER TABLE loop_state ADD COLUMN observe INTEGER;            -- NULL: the definition's value
ALTER TABLE loop_state ADD COLUMN quiet_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE loop_state ADD COLUMN cap_notice_day TEXT;        -- server-local YYYY-MM-DD
ALTER TABLE loop_state ADD COLUMN gate_notice_day TEXT;
```

`AttentionSource` (a TypeScript union; the column has no CHECK) gains `"loop" | "incident"`. No history-feed trigger
watches these tables or columns (v17 triggers watch other columns), so none of these writes adds a feed row; a todo
status change still does.

**Ledger methods (T4):** causes: `recordCause` (revision in one transaction), `latestCause(ref)`, `causesFor(ref)`,
`causeById`, `hasSuspectedCause(ref)`, `markCauseSupported(id, verificationId, at)` (only a `suspected` row; idempotent).
Incidents: `upsertIncidentFromSource(issue & { project, folder, source, env }, at): { row; created }`, `incidentById`,
`incidentByFingerprint`, `listIncidents({ project?, states?, limit })`, `updateIncident(id, patch, at)`,
`todosForIncident(id)`, `incidentFixFacts(id)`, `incidentTodosMadeSince(project, since)`,
`incidentsOpenedInWindow(project, since, until)`. Todos: `NewTodo.incidentId?`, `TodoRow.incidentId?`. Loop runs and
state: `startLoopRun`, `endLoopRun`, `loopDaySpend`, `lastLoopRun(name)`, `loopRunsInWindow(folder, since, until,
limit)`, `pruneLoopRuns(before)`, `getObserve`/`setObserve`, `quietRuns`/`setQuietRuns`, `noticeDay`/`setNoticeDay`;
`deleteLoopDef` keeps the runs. Deploys: `DEPLOY_SEEN = "deploy_seen"`, `recordDeploySeen(project, folder, from, to,
at)`, `deployHistory(project, limit)` (newest first). Windows: `eventsInWindow({ kinds, folder?, project?, since,
until, limit })`, `toolActionsInWindow(folder, since, until, verdicts, limit)`, `ordersInWindow(folder, since, until,
limit)` (with outcome verdict and head sha).

**Events** (small data, never excerpts): `cause_recorded` `{ id, revision, kind, file, line }`, `cause_supported`
`{ id, verification }`, `cause_gate` `{ tool, path, mode }`, `cause_gate_unavailable`, `deploy_seen` `{ project, from,
to, branch }`, `incident_opened`, `incident_state`, `incident_reopened`, `incident_ticket`, `incident_source_error`,
`incident_source_refused`, `what_changed`, `loop_gate_error`, `loop_cap_paused`, `loop_quiet_alert`,
`loop_observe_off`, `loop_observe_on`, `bisect_refused` `{ finding }`.

## 10. Security, firewall and isolation

1. **Customer firewall.** The cause tool rides on the verify hub (ingress strips it); `what_changed` is stripped in
   `ingressToolDeps` and never attached on `CUSTOMER_CHAT`; the incident sweep queues only operator-surface todos;
   engine-fault incidents leave out customer-lineage orders and the `ingress`/`inbox` components; production sources
   are refused until decision 5; incident text reaches a worker only as JSON-quoted data.
2. **Engine commands.** Gate commands, script-only loops, command sources and reproduction runs all go through
   `runCommand` (timeout on the process group, capped output, scrubbed env). Git reads use the bounded readers.
3. **What runs outside the governor.** Reproduce commands are frozen, accepted policy (ADR-0085's rule). Gate commands
   and sources come from operator-authored loop definitions or `config.json`. No worker-written code runs engine-side
   (bisect oracles stay worker actions).
4. **Secrets.** `findSecret` refuses secret-shaped cause text and withholds secret-shaped incident text;
   `what_changed` shows `.env.example` key names only and config files as numstat only.
5. **Governor.** Both new rules only make decisions stricter, are default-off or bug-flow-only, never escalate, and are
   tool-level (ADR-0084 D3). The verification backstop (no cause → never `ready`) holds for every path, Codex included.
6. **Worktrees.** The reproduction's base worktree lives under `verify.worktreeRoot`, is force-removed in `finally`,
   and is swept at boot by W1's sweep.
7. **Loops.** Observe adds `READONLY_DENY`; a loop's escalations stay auto-denied; built-ins are code.

## 11. Config

All read by one reader each; a bad value keeps its default; every key gets a `docs/CONFIG.md` row (Restart-gated).

**`loops`** (`src/engine/loop-cfg.ts`, `readLoopsCfg`): `gateTimeoutMs` 60000 · `gateMaxOutputChars` 4000 ·
`silentToken` `""` · `quietAlertAfter` 0 · `reportDenials` false · `observeNewLoops` **true** · `askOperator` false ·
`runsKeepDays` 90.

**`verify.bug`** (`verify-cfg.ts`): `enabled` false · `causeGate` true · `reproRuns` 2 · `controlRun` true ·
`maxTestFiles` 10 · `testGlobs` `["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "test/**", "tests/**",
"**/*_test.go", "**/test_*.py", "**/*_test.py"]` · `failExit` `[1]` · `setupPatterns` / `assertionPatterns` (§5.4) ·
`junitMaxBytes` 1048576 · `causeFileMaxBytes` 2097152. Per project: `verify.projects.<name>.bug` (boolean).
`bugFor(cfg, project)`.

**`whatChanged`** (`src/engine/diagnose-cfg.ts`): `enabled` false · `maxCommits` 50 · `maxEvents` 30 · `maxChars`
6000 · `gitTimeoutMs` 10000 · `maxFileBytes` 262144 · `dependencyFiles` `["package.json", "bun.lock", "bun.lockb",
"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "go.mod", "go.sum", "requirements*.txt", "pyproject.toml",
"poetry.lock", "Cargo.toml", "Cargo.lock", "composer.json", "composer.lock", "Gemfile", "Gemfile.lock"]` (basenames) ·
`configGlobs` `["**/.env.example", "**/docker-compose*.y*ml", "**/compose*.y*ml", "**/Dockerfile*", "**/*.config.*",
"config/**", ".github/workflows/**", "**/*.ini"]` · `migrationGlobs` `["**/migrations/**", "**/migrate/**",
"**/*.sql"]`.

**`incidents`** (`diagnose-cfg.ts`): `enabled` false · `readEveryMs` 3600000 · `observeDays` 7 · `reopenGraceMs`
600000 · `actionGraceDays` 3 · `sources` `[]` (each `{ project, kind, env, command?, timeoutMs? (default 60000),
maxItems? (default 200) }`; an entry with an unknown kind, a missing command for `command`, or an `env` other than
`dev`/`prod` is dropped and logged) · `engineFaults` `{ excludeComponents: ["ingress", "inbox"], lookbackDays: 7 }` ·
`sweep` `{ topN: 3, maxTodosPerDay: 3, halfLifeDays: 2, retryAfterDays: 7, maxAttempts: 2, size: "standard" }` ·
`projects.<name>.sweep` (a partial override).

**`observability`** (`diagnose-cfg.ts`): `prodTelemetry` `"never"` (built now). The rest (`enabled`, `adapter`,
`projects`, `allowLabels`, `maxLines`, `countFreshMs`, `piiPatterns`) is added by T31 after decision 5.

**`bisect`** (`diagnose-cfg.ts`): `guard` false · `oracleMaxBytes` 65536.

## 12. Acceptance criteria (each is one failing test first)

**Foundation**
- F.1 A v19 ledger with rows migrates to v20 with the same row counts and a `.bak-v19`; the new tables are empty; the
  new columns read NULL or their default; reopening runs nothing. The v19 test pins its list to `version <= 19`.
- F.2 `recordCause` numbers revisions per todo (else per order) inside one transaction; `latestCause` returns the
  newest; `hasSuspectedCause` is true only for `suspected`/`supported` rows of the brief; `markCauseSupported` sets
  status, `supported_by` and `supported_at` once and refuses a `no_defect` row.
- F.3 `upsertIncidentFromSource` never makes a second row for one (project, fingerprint) and never changes the state;
  `incidentFixFacts` returns the newest `ready` order of a linked todo with its test path and cause id.
- F.4 `loopDaySpend` sums the fires and tokens of the server-local day; `pruneLoopRuns` keeps newer rows; deleting a
  custom loop keeps its runs.
- F.5 The loop-state methods round-trip; `recordDeploySeen` and `deployHistory` keep order; `eventsInWindow`,
  `toolActionsInWindow`, `ordersInWindow` respect their bounds and limits.
- F.6 Every reader returns §11's defaults for `undefined`, and keeps the default for each bad value (wrong type,
  negative, a regex that does not compile, an unknown source kind). `bugFor` takes the project's value over the global.
- F.7 `RunResult.permissionDenials` lists the SDK result's tool names; Codex leaves it absent; `RunDeps.causeGate`
  reaches `decide()` from both the hook and `canUseTool` (a spy ctx sees it on both paths).
- F.8 `assignVerdict` row 13 names the reproduction when the last verification has a passing `reproduced` item, and is
  W1's text otherwise.
- F.9 `advanceIncident` matches every row of §7.2 (table-driven) and `operatorStep` its two actions and refusals.

**2.0.1 Loop gate**
- 2.0.1.1 A command gate: exit 0 with output fires and the prompt ends with `gateSection(output)`; exit 0 empty and exit
  1 skip quietly; exit 2, a timeout and a missing binary are gate errors; huge output keeps the runner's marker; it
  never throws.
- 2.0.1.2 The gate runs through `runCommand` in the loop folder with the scrubbed env and the configured bounds (the
  def's `timeoutMs` wins).
- 2.0.1.3 `memory-scope` gives the same `LoopOutcome` as today's `dreamGateOutcome` and the same manual reply;
  `open-decisions` the same as `secretaryGateOutcome`; `daemon.ts` imports no secretary gate; the existing secretary and
  dream tests pass unedited.
- 2.0.1.4 Validation: `gateCommand` empty or over 2,000 chars, `gateBuiltin: "memory-scope"`, both gate fields, and no
  prompt without a gate are each refused.
- 2.0.1.5 A gated scheduled fire writes `lastRun`, records a `gated` row and sends nothing; a gate error sends one line
  per local day and records `loop_gate_error`.

**2.0.2 Script-only loops**
- 2.0.2.1 A gate with no prompt never calls the worker runner; non-empty output is delivered word for word; empty is
  silent; exit ≥ 2 sends one alert line with the exit and the last stderr line.
- 2.0.2.2 `tickScheduler` starts a script-only loop while its folder is busy and while the meter throttles; a worker
  loop still waits for both.
- 2.0.2.3 Its row has mode `script` (or `builtin`) and zero tokens.
- 2.0.2.4 Validation: no goal needed (stored `["true"]`), `maxIterations` defaults to 1.

**2.0.3 Silence token and quiet-loop alert**
- 2.0.3.1 With `silentToken: "NEO_SILENT"`, a scheduled message `"  NEO_SILENT\n"` is not sent and the row has
  `output 0`; `"done. NEO_SILENT"` is sent; with `""` nothing changes.
- 2.0.3.2 `loopBrief(p, { silentToken })` names the token once; `loopBrief(p)` equals today's text.
- 2.0.3.3 After `quietAlertAfter` quiet fires in a row, one alert, then the counter is 0; a fire with text or a met goal
  resets it; `0` never alerts.

**2.0.4 `at` trigger**
- 2.0.4.1 `isDue({kind:"at", atMs:1000}, undefined, 999)` false; at 1000 true; after a run at or past 1000 false.
- 2.0.4.2 `tickScheduler` disables an `at` loop before it starts it; a time missed while the daemon was down fires at
  the next tick, once.
- 2.0.4.3 Validation: `atTime` must parse and be in the future; `triggerDesc` says `at <ISO>`; `heartbeatMs` ignores
  `at` loops.

**2.0.5 Honest budget**
- 2.0.5.1 `judgeGoal` returns the judge run's tokens; `runLoop` adds worker and judge tokens into `LoopOutcome.tokens`.
- 2.0.5.2 `maxTokens`: the fire stops `over-budget` before the next iteration once reached.
- 2.0.5.3 `dailyFires`/`dailyTokens`: a scheduled fire at the cap records `capped` and sends one "paused at its daily cap"
  line per local day; a manual fire still runs and counts.
- 2.0.5.4 The existing judge-cost and judge-timeout tests stay green unedited.

**2.0.6 Denials in the digest**
- 2.0.6.1 The loop row stores denials by tool; with `reportDenials` one line `… 3 actions were denied (Bash ×2,
  WebFetch)`; none → no line; off → no line.

**2.0.7 Preamble for loops**
- 2.0.7.1 `preamble: true`: the iteration brief is `loopPreambleBrief(prompt)`: every standing rule once,
  `LOOP_PUSH_RULE` once, `PUSH_RULE` absent, ending with the prompt; without it today's `loopBrief`.
- 2.0.7.2 (decision 4, T30) both switches on → the loop worker's `neo` server has only `ask_operator`; the answer reaches
  the next fire's prompt, never a session resume or a dispatch; either switch off → no `neo` server.

**2.0.8 Observe mode**
- 2.0.8.1 `createLoop` stores `observe: true` by default and `false` when `loops.observeNewLoops` is false or the input
  says false; `updateLoop` keeps the stored value; built-ins are live.
- 2.0.8.2 An observed worker fire: `disallowedTools` hold `READONLY_DENY`, one iteration, the prompt starts with
  `OBSERVE_NOTE`, every message is prefixed `🔎 observe · `, and one `loop_observing` item exists.
- 2.0.8.3 An observed script-only loop does not run its command and reports "would run: …"; an observed `incident-sweep`
  queues nothing and lists what it would queue.
- 2.0.8.4 The `golive` tap and `/loop <name> live` turn the override off, resolve the item and record
  `loop_observe_off`; the next fire is live; `/loop <name> observe` turns it on.

**2.1 Bug kind**
- 2.1.1 A `feature` order gets no cause tool, no gate and no reproduction; a `bug` order with the bug flow off is
  exactly W1's (same tools, same section, same required kinds); a `bug` order with it on gets all three; a `read-only`
  side lane never does.

**2.2 The `cause` tool**
- 2.2.1 Refused, all problems at once: no observation; no `whyUpstream`; `status: "supported"`; `line: 0`; a file outside
  the folder; a missing file; a line past the end; a `test` observation whose file is missing or not under the test
  globs; an excerpt of 401 chars; a secret-shaped excerpt.
- 2.2.2 `noDefectFound` with one observation and a summary is accepted.
- 2.2.3 A valid call stores revision 1, then 2 on the next call (same todo), records `cause_recorded`, and the reply
  names the revision and the reproduction rule.
- 2.2.4 `project: "other"` checks the file in that project's folder and stores `cause_project`; an unknown project is a
  problem.
- 2.2.5 Attached only for a bug-flow dispatch order; absent with the bug flow off, on a consult, on `CUSTOMER_CHAT`, on
  ingress deps, on a Codex read-only lane.

**2.3 The cause gate** (review focus 4)
- 2.3.1 Enforce, no cause: `Write`/`Edit`/`MultiEdit` of `src/x.ts` and `NotebookEdit` of `nb/a.ipynb` are denied with a
  reason naming `cause`; through the hook the verdict becomes "ask" and `canUseTool` denies.
- 2.3.2 Allowed before a cause: `tests/a.test.ts`, `src/a.test.ts`, `docs/x.md`, `.neo/scratch/o.sh`; a path outside the
  run folder gets the existing rules' verdict.
- 2.3.3 Bash denied: `echo x > src/a.ts`, `sed -i s/a/b/ src/a.ts`, `cp /tmp/a src/a.ts`, `git checkout -- src/a.ts`,
  `git apply fix.diff`, `sh -c "cat > src/a.ts"`; allowed: `bun test tests/a.test.ts`, `cat src/a.ts`,
  `echo x > tests/a.test.ts`.
- 2.3.4 After a suspected cause (this run or an earlier attempt of the same todo) every write is allowed; a
  `noDefectFound` record keeps it closed; `open()` is not called for a call with no target.
- 2.3.5 Observe: never denies; one `cause_gate` event per (order, path).
- 2.3.6 No `causeGate` on the ctx → every existing governor test passes unedited; a Codex bug order records one
  `cause_gate_unavailable` event.

**2.4 The reproduction gate** (review focus 5)
- 2.4.1 A new test file that fails at base with an assertion and passes at head (two runs each) → the verification passes
  with a `reproduced` item, and the cause row becomes `supported` with that verification's id.
- 2.4.2 The new test imports a module that does not exist at base → `setup_error` → blocked "missing evidence:
  reproduction not established — setup error on the base commit: …"; never counted as the failure.
- 2.4.3 The test passes at base → blocked "… passes on the base commit".
- 2.4.4 Base runs fail then pass → blocked "flaky"; head runs pass then fail → blocked "flaky at your commit".
- 2.4.5 Head runs fail → `fail` "the regression test fails at your commit".
- 2.4.6 An existing test file whose old version already fails at base → blocked "the tests fail on the base commit
  without your change"; all-new files skip the control run with a note.
- 2.4.7 No test file changed → blocked "no regression test"; no `reproduce` → blocked "reproduction command not
  declared" (not worker-fixable); no cause → blocked "no cause recorded"; a `noDefectFound` cause with a `ready` claim →
  blocked.
- 2.4.8 `no_change_needed` with a `noDefectFound` cause → a `cause` item, no runs, the reviewer runs; with a suspected
  cause → blocked.
- 2.4.9 JUnit: with `reproduce.junit`, each of §5.4 rows 2–7 holds whatever the output says.
- 2.4.10 `expandRun` writes `./--x.test.ts` for a file named `--x.test.ts`; `{dirs}` writes unique `./<dir>`; over
  `maxTestFiles` → blocked.
- 2.4.11 A test-only diff that does not apply at base → `unavailable`; a failing base setup → `unavailable`; the base
  worktree is gone afterwards, also after a throw and an abort.
- 2.4.12 The `reproduce` block: `parseChecksFile` refuses no placeholder, two placeholders, a bad regex, an exit code
  of 0, a `junit` path with `..`; the W1 example policy's hash is unchanged; `describePolicy`, `policyDiff` and
  `programs` include it.
- 2.4.13 The reproduction runs only when the checks and every earlier producer passed; the reviewer's prompt quotes the
  cause record and the upstream rubric line.
- 2.4.14 A new cause revision at the same head makes the next verification run again (no cache hit).

**2.5 `what_changed`**
- 2.5.1 Each `since` form of §6.1 against a temp repo with a fake ledger; an unknown sha, a future date, an unknown
  project and `previous-deploy` with one deploy each return their error text.
- 2.5.2 `packageJsonDeps` reports added, removed and changed versions across all four dependency maps; `goModDeps` and
  `requirementsDeps` the same; a lockfile is numstat only.
- 2.5.3 `.env.example` shows key names added and removed, never a value; config files are numstat only.
- 2.5.4 Migrations follow the accepted policy's `paths.migration`, else the defaults.
- 2.5.5 Ledger events of the window and project are listed; an order whose lineage the firewall excludes is left out.
- 2.5.6 A non-repo folder returns the ledger part with "not a git repository"; output over `maxChars` ends with the cap
  note; a git timeout becomes a note.
- 2.5.7 The tool is attached on dispatch and project sessions with `whatChanged.enabled`, never on a consult, a customer
  chat or ingress deps; each call records `what_changed`.
- 2.5.8 The scan records `deploy_seen` once per sha change and never for an unchanged sha or a failed probe.

**2.6 Observability**
- 2.6.1 (now) With `prodTelemetry: "never"` a `prod` source is never read, records `incident_source_refused` once per
  local day, and the nightly sweep shows its item; a `dev` source is read.
- 2.6.2 (decision 5, T31) The fixed matchers come from config, never from arguments; only `allowLabels` pass;
  `telemetry_logs` is refused without a fresh count; caps and redaction hold; never on ingress, customer, consult or
  loops; the token names are in the worker env scrub; `prod` needs `redacted`; a dead backend answers "observability
  unavailable".

**2.7 Count-first and hypothesis lines**
- 2.7.1 A bug-flow order's section has the bug lines (observe and enforce wording), ≤ 1,800 chars without acceptance;
  every other order's section is byte for byte W1's.
- 2.7.2 The preamble ceiling tests (`tests/dispatch.test.ts`, `tests/size-briefs.test.ts`,
  `tests/standing-rules.test.ts`) pass unedited.
- 2.7.3 (T31) The telemetry tool descriptions carry count-first; 2.6.2 enforces it.

**2.8 Incident lifecycle**
- 2.8.1 Two ingests of the same fingerprint leave one row with refreshed counts.
- 2.8.2 `open` → `fix_verified` only from a `ready` verdict of a linked todo (observe or enforce); a `ready` claim with a
  `failed` verdict changes nothing.
- 2.8.3 `fix_verified` → `deployed` when the deployed sha has the fix as an ancestor, or holds the test file's blob (a
  squash merge in a temp repo); a merge into another branch alone never does; the operator's `deployed` tap does.
- 2.8.4 `deployed` → `observed` only after `observeDays` and a successful source read after `observedUntil` with no
  event since the deploy; a source that fails keeps it `deployed`.
- 2.8.5 `observed` → `resolved` with a test path and no open todo.
- 2.8.6 An event after the deploy reopens it: `open`, `reopenedCount` 1, fix fields cleared, one `incident_reopened`
  item.
- 2.8.7 Engine faults group by `faultSignature` (`#` for digits), skip `ingress*`/`inbox*` components and
  customer-lineage orders, and withhold a secret-shaped message.
- 2.8.8 A command source: valid lines become issues, invalid lines are counted, `maxItems` holds, exit 1 and a timeout
  are source errors recorded in meta once a day.
- 2.8.9 The tick does nothing with `incidents.enabled: false`; two overlapping calls run once; ingest respects
  `readEveryMs`; derive runs every call.

**2.9 Error sweep**
- 2.9.1 `selectForSweep` keeps only open rows with no open todo, attempts below the cap, no recent failure and no
  cancel since the last event, ordered by score, first seen, id.
- 2.9.2 A live fire queues one `bug` todo per selected incident with `incident_id`, background, the configured size and
  the brief template; a second fire queues none while those are open.
- 2.9.3 At `maxTodosPerDay` the fire says "paused at the daily cap" once per day; observe queues nothing and lists them.
- 2.9.4 Verification off or the bug flow off → a gate error naming why; no todo.
- 2.9.5 The built-in has no git, push, merge or CI path (it only calls `todo.submit`).
- 2.9.6 A linked todo that ends `handback` with a cause in another project makes the tick send one note to that
  project (`ref incident-<id>`); a second tick sends none.
- 2.9.7 The built-in `error-sweep` is script-only on `incident-sweep`; a custom loop with `gateBuiltin:
  "incident-sweep"` validates; `docs/loops/error-sweep.example.json` validates through `tools/create-loop.ts`.

**2.10 Action-item sweep**
- 2.10.1 `incidentDrafts` yields each §7.5 kind exactly when its rule holds; the reconcile resolves an item whose rule no
  longer holds.
- 2.10.2 The `incident-actions` fire spends zero tokens, sends nothing, and runs while `/home/neo` is busy.

**2.11 Bisect**
- 2.11.1 `lintOracle`: undefined → `oracle_missing`; over the cap → `oracle_too_big`; only comments → `oracle_empty`;
  only `exit`/`true`/`false`/`:`/`echo`/`printf`/`set` lines → `oracle_constant`; `bun test tests/a.test.ts` passes.
- 2.11.2 Guard on: `git bisect run sh .neo/scratch/o.sh` with a stub oracle → deny naming the finding (`bisect_refused`);
  any `git bisect` in the main worktree → deny "run bisect in a separate worktree"; a good oracle in a linked worktree →
  the existing rules' verdict; guard off → unchanged verdicts.
- 2.11.3 `docs/loops/bisect.prompt.md` names `what_changed`, a verified oracle at both ends, `exit 125` for an
  untestable commit, the separate worktree, and `git bisect reset` plus `git worktree remove` at the end.

**Surfaces**
- S.1 Every new kind is in the needs-you table with its class; AR and EN `att.kind.*`, `att.why.*`, `att.next.*` exist.
- S.2 `golive`, `resolve` and `deployed` work from Telegram, the console and `/attention` (one rule set); a refusal keeps
  the buttons; `→ todo` on an incident item makes a `bug` todo with the incident id.
- S.3 `/incidents` and `/incident` are admin-only; numbers and shas are LTR isolates; the project view and the todo
  detail show the incident and cause fields in AR and EN.
- S.4 The console loop form sends the new fields; the `at` field and every number render LTR in RTL (render test); the
  go-live button calls the admin-gated endpoint.
- S.5 `tools/metrics-snapshot.ts` reports `reopenedIncidents` from the ledger (no longer a constant 0), and `--json`
  matches.

## 13. Edge cases

1. **A worker records a cause, then a better one.** Revision 2; the latest decides the verification; the gate stays
   open.
2. **No defect, then a code edit.** Enforce denies (no suspected cause); a `ready` claim is blocked.
3. **Codex bug order.** No gate (one event); the cause tool through the bridge; the verification backstop.
4. **A script or `python -c` writes code before a cause.** Not caught by the gate (tool level, stated in ADR-0086); the
   verification still needs a cause and a reproduction.
5. **The regression test extends an existing test file.** The control run uses the old file at base, the experiment the
   new one.
6. **The new test needs a fixture outside the test globs.** Setup error at base → blocked with the reason; the worker
   moves the fixture or the operator widens `paths.tests`.
7. **Inline tests in code files (Rust `mod tests`).** No test-only change → blocked; documented: regression tests go
   under the test paths.
8. **A fix that changes only tests.** The test passes at base → blocked; the work kind was wrong or there is no defect.
9. **A bug no test can show (config, infra).** Blocked in enforce; the operator changes the work kind or uses a
   `required-human` acceptance item.
10. **A flaky test.** Two runs per side catch most; `reproRuns` raises it.
11. **Base needs a service.** The frozen setup runs at base; a failing setup is `unavailable` (re-verify), never pass.
12. **Squash merge.** The test blob at the deployed sha counts as "contains".
13. **No deployed-version endpoint.** The incident stops at `fix_verified`; `incident_undeployed` after grace; the
    `deployed` tap.
14. **A source that cannot be read for days.** The incident stays `deployed`; never `observed` without a read.
15. **The same error in two projects.** Two rows.
16. **A fingerprint with a changing number.** The engine-fault signature turns digits into `#`; command sources own
    their fingerprints.
17. **An incident reopens while its todo still runs.** The todo continues; its `ready` verdict sets `fix_verified` again.
18. **Two sweep fires close together.** The open-todo check and the ledger count prevent a second todo.
19. **The operator cancels a sweep todo.** Not re-queued until a new event arrives after the cancel.
20. **A gate script prints megabytes or hangs.** Capped with the marker; a hang is a gate error at the timeout.
21. **A script-only loop in a busy folder.** It runs; worker loops still wait.
22. **An `at` loop in the past.** Refused at create; one missed while down fires once at the next tick.
23. **A capped loop run by hand.** It runs and counts.
24. **The silence token inside a sentence.** Sent.
25. **Observe mode and a command goal with side effects.** The goal still runs: it is the loop's own engine check.
26. **A new loop created with `observe: false`.** Live at once (the operator's explicit choice).
27. **`what_changed` over a huge range.** Commits, numstat, events and text are each capped and say so.
28. **`what_changed` for another project.** Allowed (read-only), resolved under `workRoot` only.
29. **A `reproduce` block without a placeholder.** The policy is invalid; the accepted one stays frozen and
    `policy_changed` shows the error (W1 §3.3).
30. **A cause in another project.** `project` set, the file checked there read-only, `handback`, one note.
31. **The engine reloads during a reproduction.** The base worktree is under `worktreeRoot`; the boot sweep removes it;
    enforce makes the todo `verify_unavailable` (W1 1.4.10).
32. **History rewritten during the run.** The test-only change is a `base head` tree diff, so it still applies at base.
33. **A run folder below the repository top (a desk).** Cause paths are folder-relative; reproduction paths come from
    git (repo-relative); `prefix` mapping as W1's `dirtyOwn`.
34. **Two bug orders on one repository verify at once.** W1's per-repository slot serialises them.

## 14. Rollout (after the operator's restart makes the build live)

1. Restart with everything off: v20 migrates; nothing visible changes (`/gated` names ADR-0086). New loops start
   observed (the exception, §0).
2. Loops: set `loops.silentToken: "NEO_SILENT"`, `quietAlertAfter: 3`, `reportDenials: true`. Turn `bisect.guard` on.
3. Neo: add `reproduce` to `.neo/checks.json`, `/verify policy neo`, accept; `verify.projects.neo.bug: true` while Neo is
   in `observe`; read the 🔎 lines and the `cause_gate` events for a week; then enforce.
4. `whatChanged.enabled: true`.
5. Incidents for Neo: `incidents.enabled: true`, `sources: [{ "project": "neo", "kind": "engine-faults", "env": "dev"
   }]`; `/loop incident-actions on`; then `/loop error-sweep on` (live; it is a built-in).
6. Per project, in the operator's order: `reproduce` + bug flow (observe, then enforce), a dev `command` source, an
   error-sweep loop made from `docs/loops/error-sweep.example.json` (it starts observed; go live after reading it).
7. Decision 5 → T31/T32, then production sources with `prodTelemetry: "redacted"`. Decision 4 → T30.

## 15. Parallel build groups (file ownership; details in the plan)

- **F (in order; T5 may run beside T3–T4):** T1 domain types → T2 incident core → T3 migration → T4 ledger methods;
  T5 config; T6 session runner.
- **P (parallel after F; disjoint files; T8 starts after T7):** T7 `trigger.ts`+`scheduler.ts` · T8
  `loop-validate.ts`+`loops.ts` (definitions)+`tools/create-loop.ts` · T9 `goal.ts`+`loop-runner.ts`+`project-loop.ts` ·
  T10 `loop-gate.ts` · T11 `cause-tool.ts` · T12 `verify-policy.ts` · T13 `verify-profile.ts` · T14 `governor.ts`+
  `bisect-guard.ts` · T15 `brief-sections.ts` · T16 `what-changed.ts` · T17 `producers/scan.ts` · T18
  `incident-sources.ts`+`fault.ts`.
- **G (three chains, side by side):** loops T19 `loop-fire.ts` → T20 `loops.ts`+`daemon.ts`+`standing-rules.ts`; bug
  T21 `reproduce.ts` → T22 `verify.ts`+`verify-producers.ts`+`verify-hub.ts`+`review.ts`; incidents T23
  `incident-tick.ts` → T24 `incident-sweep.ts`+`loop-gate.ts`+`todo-queue.ts`+`attention-briefs.ts` (T24 after T20,
  because both touch the loop built-ins).
- **W (after G; lanes share no file):** α T25 `dispatch.ts`+`pipeline.ts`+`ingress.ts`; β T26 attention files+
  catalogues → T27 `commands.ts`+`dashboard.ts`+renderer+metrics → T28 console loops (`app.ts`, `web.ts`,
  `web-channel.ts`); γ T29 `daemon.ts` (incident tick, bisect guard).
- **DEC:** T30 (decision 4), T31 and T32 (decision 5), each after W.
- **D:** T33 docs, examples, the end-to-end check, the final review.

## 16. Out of scope (later phases)

Indexing incidents, causes and ADRs into the task history (W7.2); deploy facts from a `deploys` table and per-environment
probes (W5); `dependsOn` projects in `what_changed` (W6.1); PR creation and reactions (W3); engine-made UI captures
(W1 follow-up); mutation testing (rejected, ADR-0086).

## 17. Files

New: `src/engine/loop-types.ts`, `loop-cfg.ts`, `loop-gate.ts`, `loop-fire.ts`, `cause.ts`, `cause-tool.ts`,
`reproduce.ts`, `bisect-guard.ts`, `what-changed.ts`, `diagnose-cfg.ts`, `incidents.ts`, `incident-sources.ts`,
`incident-tick.ts`, `incident-sweep.ts`; `docs/loops/error-sweep.example.json`, `docs/loops/bisect.prompt.md`,
`docs/tools/what-changed.md` (status `candidate`); tests for each. Changed: `ledger-migrations.ts`, `ledger.ts`,
`config.ts`, `verify-cfg.ts`, `verdict.ts`, `verify-profile.ts`, `verify-policy.ts`, `verify.ts`, `verify-producers.ts`,
`verify-hub.ts`, `review.ts`, `brief-sections.ts`, `governor.ts`, `session-runner.ts`, `trigger.ts`, `scheduler.ts`,
`goal.ts`, `loop-runner.ts`, `project-loop.ts`, `loop-validate.ts`, `loops.ts`, `standing-rules.ts`,
`producers/scan.ts`, `fault.ts`, `todo-queue.ts`, `attention-briefs.ts`, `attention-actions.ts`,
`attention-explain.ts`, `needs-you.ts`, `commands.ts`, `dashboard.ts`, `dispatch.ts`, `pipeline.ts`, `ingress.ts`,
`daemon.ts`, `web-channel.ts`, `src/frontends/web.ts`, `src/frontends/web/app.ts`, the console catalogues
(`locales/en|ar/console.json`), `tools/create-loop.ts`, `tools/metrics-snapshot.ts`, `docs/CONFIG.md`, `docs/loops.md`,
`docs/metrics.md`, `docs/HISTORY.md`, `/home/neo/agent/CLAUDE.md` (untracked: work kind `bug`, incidents).

## 18. Build tasks (tick when done)

In build order. The brief of each task is in `docs/superpowers/plans/2026-11-06-wcca-w2.md`. Each task is test-first
and is committed with its box ticked here. Tasks marked **DEC-4** / **DEC-5** wait for operator decision 4 / 5 and are
not started before it.

- [x] T1 (F) Domain types: loop types, cause types, verdict unions, the ready reason — files: `src/engine/loop-types.ts`, `src/engine/cause.ts`, `src/engine/verdict.ts`, `src/engine/loops.ts` (`LoopDef` fields only), `src/engine/project-loop.ts` (`Bounds` fields only), `src/engine/governor.ts` (`GovernorCtx.causeGate` type only); tests: `tests/cause.test.ts`, `tests/verdict.test.ts` (F.8)
- [x] T2 (F) Incident core: state machine, sweep selection, brief, drafts — files: `src/engine/incidents.ts`; tests: `tests/incidents.test.ts` (F.9, 2.9.1, 2.10.1 unit half)
- [x] T3 (F) Ledger v20 migration — files: `src/engine/ledger-migrations.ts`; tests: `tests/ledger-migrations.test.ts` (v19 test pinned) (F.1)
- [x] T4 (F) Ledger v20 methods — files: `src/engine/ledger.ts`; tests: `tests/ledger-w2.test.ts` (F.2–F.5)
- [x] T5 (F) Config: `loops`, `verify.bug`, `whatChanged`, `incidents`, `observability.prodTelemetry`, `bisect` — files: `src/engine/loop-cfg.ts`, `src/engine/diagnose-cfg.ts`, `src/engine/verify-cfg.ts`, `src/config.ts`, `docs/CONFIG.md`; tests: `tests/loop-cfg.test.ts`, `tests/diagnose-cfg.test.ts`, `tests/verify-cfg.test.ts`, `tests/config.test.ts` (F.6)
- [x] T6 (F) Session runner: denials, the cause-gate context on both governor paths — files: `src/engine/session-runner.ts`; tests: `tests/session-runner.test.ts`, `tests/governor-hook.test.ts` (F.7)

**Checkpoint F:** tsc + tests green, commit

- [x] T7 (P) The `at` trigger; script-only loops skip the busy and throttle checks — files: `src/engine/trigger.ts`, `src/engine/scheduler.ts`; tests: `tests/trigger.test.ts`, `tests/scheduler.test.ts`, `tests/heartbeat.test.ts` (2.0.4.1, 2.0.4.2, 2.0.2.2)
- [x] T8 (P, after T7) Loop definitions: gate, script-only, `at`, caps, observe default, listing — files: `src/engine/loop-validate.ts`, `src/engine/loops.ts` (create/update/list/`isScriptOnly`), `tools/create-loop.ts`; tests: `tests/loop-validate.test.ts`, `tests/loop-defs.test.ts`, `tests/create-loop-tool.test.ts` (2.0.1.4, 2.0.2.4, 2.0.4.3, 2.0.8.1)
- [x] T9 (P) Honest budget: judge tokens, token cap, denials, the brief option — files: `src/engine/goal.ts`, `src/engine/loop-runner.ts`, `src/engine/project-loop.ts`; tests: `tests/goal.test.ts`, `tests/loop-runner.test.ts`, `tests/project-loop.test.ts` (2.0.5.1, 2.0.5.2, 2.0.5.4)
- [x] T10 (P) Loop gates: the command gate and the moved built-ins — files: `src/engine/loop-gate.ts`; tests: `tests/loop-gate.test.ts` (2.0.1.1, 2.0.1.2, 2.0.1.3 gate half)
- [x] T11 (P) The `cause` tool — files: `src/engine/cause-tool.ts`; tests: `tests/cause-tool.test.ts` (2.2.1–2.2.4)
- [x] T12 (P) The `reproduce` block of the policy — files: `src/engine/verify-policy.ts`; tests: `tests/verify-policy.test.ts` (2.4.12)
- [x] T13 (P) The bug profile — files: `src/engine/verify-profile.ts`; tests: `tests/verify-profile.test.ts` (2.1.1 profile half)
- [x] T14 (P) The cause gate and the bisect guard in the governor — files: `src/engine/governor.ts`, `src/engine/bisect-guard.ts`; tests: `tests/governor-cause-gate.test.ts`, `tests/bisect-guard.test.ts` (2.3.1–2.3.5, 2.3.6 first half, 2.11.1, 2.11.2)
- [x] T15 (P) The bug lines in the verification section — files: `src/engine/brief-sections.ts`; tests: `tests/brief-sections.test.ts`, the unedited ceiling tests (2.7.1, 2.7.2)
- [x] T16 (P) `what_changed`: windows, sections, rendering — files: `src/engine/what-changed.ts`; tests: `tests/what-changed.test.ts` (2.5.1–2.5.6)
- [x] T17 (P) The scan records `deploy_seen` — files: `src/engine/producers/scan.ts`; tests: `tests/attention-scan.test.ts` or `tests/project-probe.test.ts` (2.5.8)
- [x] T18 (P) Incident sources: engine faults, commands, the data-policy gate — files: `src/engine/incident-sources.ts`, `src/engine/fault.ts`; tests: `tests/incident-sources.test.ts`, the fault tests (2.8.7, 2.8.8, 2.6.1 source half)

**Checkpoint P:** tsc + tests green, commit

- [x] T19 (G-loop) The fire controller: observe, caps, gate marks, rows, quiet alert, denials — files: `src/engine/loop-fire.ts`; tests: `tests/loop-fire.test.ts` (2.0.1.5, 2.0.2.1, 2.0.2.3, 2.0.3.3, 2.0.5.3, 2.0.6.1, 2.0.8.2, 2.0.8.3 script half)
- [x] T20 (G-loop) Loops run through the fire controller; built-ins on gates; the secretary branch goes — files: `src/engine/loops.ts`, `src/engine/standing-rules.ts`, `src/daemon.ts` (loop part); tests: `tests/loops.test.ts`, `tests/secretary-loop.test.ts`, `tests/standing-rules.test.ts` (2.0.1.3, 2.0.3.1, 2.0.3.2, 2.0.7.1, 2.0.8.4 command half)
- [x] T21 (G-bug) The reproduction producer and classifier — files: `src/engine/reproduce.ts`; tests: `tests/reproduce.test.ts` (2.4.1–2.4.11 producer level, 2.4.9)
- [x] T22 (G-bug) Verification integration: profile input, producer order, cause in the hub, supported marking, reviewer — files: `src/engine/verify.ts`, `src/engine/verify-producers.ts`, `src/engine/verify-hub.ts`, `src/engine/review.ts`; tests: `tests/verify-producers.test.ts`, `tests/verify-hub.test.ts`, `tests/review.test.ts` (2.4.1 supported half, 2.4.13, 2.4.14, 2.2.3 hub half)
- [x] T23 (G-inc) The incident tick: ingest, derive, reopen, ticket — files: `src/engine/incident-tick.ts`; tests: `tests/incident-tick.test.ts` (2.8.1–2.8.6, 2.8.9, 2.6.1 tick half, 2.9.6)
- [x] T24 (G-inc, after T20) The sweep built-ins: `incident-sweep`, `incident-actions` — files: `src/engine/incident-sweep.ts`, `src/engine/loop-gate.ts` (register), `src/engine/todo-queue.ts` (`incidentId`), `src/engine/attention-briefs.ts`; tests: `tests/incident-sweep.test.ts`, the todo-queue tests (2.9.2–2.9.5, 2.9.7, 2.10.1, 2.10.2, 2.0.8.3 built-in half)

**Checkpoint G:** tsc + tests green, commit

- [x] T25 (W-α) Dispatch wiring: the `cause` tool, the cause gate, the bug lines, `what_changed` — files: `src/engine/dispatch.ts`, `src/engine/pipeline.ts`, `src/engine/ingress.ts`; tests: `tests/dispatch-bug.test.ts` (2.1.1, 2.2.5, 2.3.6 Codex half, 2.5.7)
- [x] T26 (W-β) Attention kinds and taps for loops and incidents, AR+EN — files: `src/engine/attention-actions.ts`, `src/engine/attention-explain.ts`, `src/engine/needs-you.ts`, `src/frontends/web/locales/{en,ar}/console.json`; tests: `tests/attention-actions.test.ts`, `tests/needs-you.test.ts`, `tests/attention-explain.test.ts` (S.1, S.2, 2.0.8.4 tap half)
- [x] T27 (W-β) Commands, project view, todo detail, metrics — files: `src/engine/commands.ts`, `src/engine/dashboard.ts`, the console renderer of the todo detail, `tools/metrics-snapshot.ts`, `docs/metrics.md`, the catalogues; tests: the commands, dashboard and metrics-snapshot tests (S.3, S.5)
- [x] T28 (W-β) The console loop form and list — files: `src/frontends/web/app.ts`, `src/frontends/web.ts`, `src/engine/web-channel.ts`, the catalogues; tests: the web loop API test and an RTL render test (S.4)
- [x] T29 (W-γ, after T20, T23, T24) Daemon: the incident tick step, the bisect guard, the built-in deps — files: `src/daemon.ts`; tests: a daemon wiring test with fakes (2.8.9 wiring, 2.11.2 boot)

**Checkpoint W:** tsc + tests green, commit

- [x] T30 (DEC-4) `ask_operator` for loop workers — files: `src/engine/loops.ts`, `src/engine/loop-fire.ts`, `src/engine/dispatch.ts` (`neoMcpServers` loop profile); tests: `tests/loops.test.ts` (2.0.7.2) — **waits on decision 4**
- [x] T31 (DEC-5) Telemetry tools and the chosen stack's adapter — files: `src/engine/telemetry.ts` (new), its adapter (new), `src/engine/diagnose-cfg.ts`, `src/engine/worker-env.ts` (scrub names), `src/engine/dispatch.ts`, `docs/CONFIG.md`, ADR-0087 status; tests: `tests/telemetry.test.ts` (2.6.2, 2.7.3) — **waits on decision 5**
- [x] T32 (DEC-5) The tracker incident source — files: `src/engine/incident-sources.ts`, `src/engine/diagnose-cfg.ts`; tests: `tests/incident-sources.test.ts` (tracker cases) — **waits on decision 5**

**Checkpoint DEC:** each decision-gated task ends with tsc + tests green and its own commit

- [x] T33 (D) Docs, examples, the end-to-end check, the final planner review — files: `docs/loops.md`, `docs/CONFIG.md`, `docs/HISTORY.md`, `docs/loops/error-sweep.example.json`, `docs/loops/bisect.prompt.md`, `docs/tools/what-changed.md`, `/home/neo/agent/CLAUDE.md` (untracked), the ADR status lines; tests: the full suite, the tools-catalogue test, the review findings fixed test-first (2.9.7 example half, 2.11.3)

**Checkpoint (final):** tsc + tests green, commit; report "built on `dev`, not live" (ADR-0054). The restart and any
push or merge wait for the operator's fresh approval (ADR-0081). T30–T32 stay open until their decisions.

## Implementation reconciliation — 2026-11-10

The decision-4/5 waits in the original design discussion above are historical. T30 shipped in `5cbcaf3625cc8ed90408917d57c948952bf32611`, with the named T30 cases in `tests/loops.test.ts`; T31/T32 shipped in `8ac50ce43f50e7a4d9720465f20e4b7475e926e5` under accepted ADR-0087, with the telemetry/tracker test evidence catalogued in the [completion checklist](../plans/2026-11-09-wcca-completion-status.md). These source completions do not enable loop questions or production telemetry. Preserve their opt-in defaults, fresh approval rules, data-layer credential scope and safe instrumentation prerequisites. Actual backend acceptance, effective configuration and live capability remain separately unverified.
