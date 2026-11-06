# W1 "Verified done" — design spec (ADR-0085)

**Source:** the approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W1, tasks
1.1–1.13; review focus 1–3 and 12; todo #1181). **ADR:**
`docs/adr/0085-done-is-assigned-by-the-engine-for-one-revision-under-a-frozen-policy.md` · **Plan:**
`docs/superpowers/plans/2026-11-06-wcca-w1.md` · **Terms:** `CONTEXT.md`, section "World-class plan (ADR-0084
onward)". Builds on `runCommand` (ADR-0084 D1, `src/engine/run-command.ts`, taken as given).

**Operator decisions that bind this spec:** workers run as the engine's user (ADR-0084 D3), so the held-out
suite is fenced by the governor only, at tool level (§9.6). Codex approval stays `on-request` (ADR-0084 D2).
Publication hold (ADR-0081): nothing in W1 pushes, merges, pulls or launches CI.

## 0. Goal, and what stays the same

When it is on for a project, no dispatch run of that project is `done` unless the engine ran the checks that
were frozen at the run's start against the run's final commit, in a clean checkout, and they passed. The worker's
words never decide the status. The evidence a run needs depends on its work kind. The ledger keeps the claim, the
verdict and the evidence. A worker that repeats the same failure gets a fresh diagnosis instead of the stall clock.

**Defaults keep today's behaviour.** `verify.mode` is `off` globally and for every project. With `off`, a
dispatch is byte-for-byte today's dispatch, except two invisible facts: `orders.todo_id` is recorded, and the
governor denies reads of the held-out folder (which does not exist until the operator makes one). The no-progress
detector (`noProgress.enabled`) and the verbatim order (`verbatimOrder.enabled`) have their own switches, also off.

### 0.1 Where the code disagrees with the plan's wording (re-mapped here, recorded in ADR-0085)

| Plan says | The code has | This spec does |
|---|---|---|
| "`dispatch_end` gains `claim`, `verdict`, …" | `dispatch_end` is an `events` row (JSON `data`), and `events` keeps only the newest 50,000 rows | Start facts on `orders`, end facts on `outcomes`, each verification in a new `verifications` table (§8). The event keeps a small copy for the trail |
| `kind: feature\|bug\|…` on `dispatch`/`todo add` | `kind` is already the side-lane kind argument (ADR-0057) | The argument and the term are **work kind** (`workKind`, column `work_kind`) |
| `Verdict = …` | `types.ts` `Verdict` (governor), `ExecuteVerdict`, `ContextVerdict`, the history firewall `Verdict` | The TypeScript type is `OrderVerdict`; the glossary term stays **Verdict** with an _Avoid_ note |
| `src/engine/checks.ts` | "checks" also means CI checks and `gh pr checks` | `src/engine/verify-policy.ts` |
| Preamble lines for `report` | Preamble headroom today: quick 4,036/4,100, standard 5,709/5,750, big 6,059/6,100 chars | No preamble change. A per-order **verification section** is appended after the brief only when the project's mode is not `off` (§6.4). The ceiling tests stay untouched |
| `## Resumed after an abnormal end` line | `retryBrief` (ADR-0027) already tells a re-run to check git, worktrees and files before repeating anything | 1.13's recovery note amends `retryBrief` (GitHub, and the `unreported` case). No second text |
| Reviewer on the `judge` profile | `workers.judge` is the loop judge's profile and may be set to a cheaper model (economy) | A new worker path **`review`** (default: the pinned model) |
| Held-out suite "unreadable by workers after 0.5" | 0.5 was declined (ADR-0084 D3); `Read`, `Grep`, `Glob` are safe tools allowed on any path | A governor read fence on the held-out root, ahead of the safe-tool allow. Tool level only; the limit is stated (§9.6) |
| `required-human` item ends `awaiting-operator` | `awaiting-operator` is already a **session state** (ADR-0003) | Todo status **`awaiting-acceptance`** |

## 1. Vocabulary

Defined in `CONTEXT.md`: **Claim**, **Verdict**, **Verification**, **Verification mode**, **Verification
policy** (accepted, frozen), **Verification profile**, **Work kind**, **Evidence**, **Acceptance item**,
**Held-out suite**, **Report finish**. This spec uses "verification" for one run of the checks at one revision
(the plan's "gate").

## 2. Modes (config `verify.mode`, per project `verify.projects.<name>.mode`)

| | `off` (default) | `observe` | `enforce` |
|---|---|---|---|
| `report` tool + verification section | no | yes | yes |
| Order start facts (`base_sha`, `policy_hash`, `work_kind`) | `todo_id` only | yes | yes |
| Report finish (one follow-up when no claim) | no | no | yes (`verify.reportFinish`) |
| Verification | no | once, after the run closed, in the background, at the final HEAD | at each settled finish, before the run closes |
| Follow-ups with the failing evidence | no | no | up to `checkRetries` (or the Stop hook's cap) |
| Stop hook | no | no | when `stopHook` is on for the project (Claude only) |
| Todo status follows the verdict | no | no (today's rule) | yes (§5) |
| Acceptance items hold the todo | no (stored, shown) | no (evaluated, shown) | yes |
| Attention items | none | `policy_changed` only | all four kinds (§7.2) |
| Extra operator line | none | one line, only when claim and verdict differ | the verdict line always |

The mode is read once per dispatch, at its start, and recorded on the order (`verify_mode`), like the worker SDK
(ADR-0072). A config change during a run never changes that run. A customer-driven dispatch (ingress,
`CUSTOMER_CHAT`) is always `off`: its deps carry no verify hub (§9.1).

## 3. The seams

One seam into dispatch: the **verify finish**, a per-run controller built like the commit finish (ADR-0037). One
seam for the work: **`verify(input, deps)`**. Everything else is a pure module behind them. `dispatch.ts` gains
calls, not logic.

### 3.1 `src/engine/verdict.ts` — the domain core (pure leaf; type-only imports)

```ts
export const CLAIM_STATUSES = ["ready", "blocked", "failed", "dropped", "no_change_needed", "handback"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export const CLAIM_EVIDENCE_KINDS = ["test", "log", "file", "capture", "doc", "command"] as const;

export interface Claim {
  status: ClaimStatus;
  summary: string;                                   // 1..240 chars
  ran: Array<{ cmd: string; exit: number }>;         // ≤ 30; what the worker says it ran (informational)
  changed: string[];                                 // ≤ 200 repo-relative paths (informational; git decides)
  ref: { pr?: string; commit?: string } | null;
  risks: string[];                                   // ≤ 10 × 200 chars
  assumptions: string[];                             // ≤ 10 × 200 chars
  evidence?: Array<{ kind: (typeof CLAIM_EVIDENCE_KINDS)[number]; ref: string }>; // ≤ 20; required for no_change_needed
  handback?: { reason: string };                     // required for, and only for, handback
  migration?: { compat: "backward" | "forward_only"; reason: string };
}

export const ORDER_VERDICTS = [...CLAIM_STATUSES, "unreported", "stale"] as const;
export type OrderVerdict = (typeof ORDER_VERDICTS)[number];

export const WORK_KINDS = ["feature", "bug", "chore", "docs", "ui", "migration", "contract", "investigate"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
// `VerifyMode` is declared in verify-cfg.ts (§10) and the acceptance types in acceptance.ts (§3.6), as built.

/** What a verification profile can require (§4.2). */
export type RequiredKind = "checks" | "review" | "captures" | "migration" | "contract" | "heldout" | "acceptance";
export type EvidenceKind = "setup" | "check" | "acceptance" | "heldout" | "capture" | "migration" | "contract" | "review" | "signals";

export interface Binding { headSha: string; baseSha?: string; policyHash?: string; envId: string }

export interface Evidence {
  kind: EvidenceKind;
  name: string;                       // check name, screen name, "review", "security"
  source: "engine" | "worker";        // engine ran it, or the engine validated an artifact the worker made
  ok: boolean;
  cmd?: string[];
  exit?: number | null;               // null: did not exit (timeout, spawn error)
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  excerpt?: string;                   // ≤ verify.excerptChars (head 1/4 + tail 3/4 of the kept output)
  ref?: string;                       // a file in the engine evidence store
  sha256?: string;
  note?: string;                      // "skipped: total time budget", "unavailable: …"
  private?: true;                     // held-out: kept in the ledger, never sent to the worker
}

export type LintRule = "test_file_deleted" | "assertion_deleted" | "skip_or_only_added" | "no_verify_added"
  | "type_ignore_added" | "policy_changed" | "history_rewritten";
export interface LintFinding { rule: LintRule; file: string; line?: number; detail: string }

export type VerificationTrigger = "settle" | "stop" | "stale" | "observe" | "reverify";
export type VerificationResult = "pass" | "fail" | "blocked" | "unavailable";

export interface Verification extends Binding {
  id?: number;
  orderId: string;
  trigger: VerificationTrigger;
  workKind: WorkKind;
  required: RequiredKind[];
  result: VerificationResult;
  reason: string;                     // one line
  evidence: Evidence[];
  findings: LintFinding[];
  tokens?: RunTokens;                 // the reviewer's
  startedAt: number;
  endedAt: number;
}

/** How a dispatch run ended, from dispatch's facts (never from text). */
export type RunEnd =
  | { kind: "settled" }                                   // a settled finish
  | { kind: "cut"; failure?: string }                     // stall, reload, checkpoint lost, api:*, launch, /kill, error
  | { kind: "no_task_end"; why: "handed_off" | "plan_held" | "decision_open" | "delivered" | "no_report_tool" };

export interface VerdictInput { end: RunEnd; claim?: Claim; last?: Verification; headNow?: string; treeClean?: boolean }
/** §4.1. Undefined = no verdict: the order did not end its task here. */
export function assignVerdict(i: VerdictInput): { verdict: OrderVerdict; reason: string; unavailable?: true } | undefined;

export interface TodoVerdictEnd { verdict: OrderVerdict; reason: string; claim?: ClaimStatus; unavailable?: true; verificationId?: number }
/** §5. Enforce only. `acceptanceComplete` from acceptance.ts. */
export function todoEndFor(v: TodoVerdictEnd, run: { failure?: string; transient: boolean }, acceptanceComplete: boolean):
  { ok: true } | { ok: true; awaitingAcceptance: true } | { ok: false; failure: string };
/** The operator/dispatcher line (§7.1); undefined in observe mode when claim and verdict agree. */
export function verdictLine(v: { verdict: OrderVerdict; reason: string; claim?: ClaimStatus; headSha?: string },
  mode: "observe" | "enforce"): string | undefined;
```

`TodoEnd` (dispatch.ts) gains `verdict?: TodoVerdictEnd` (set only in enforce mode).

### 3.2 `src/engine/report-tool.ts` — the claim (pure)

```ts
export const REPORT_TOOL = "report";
export const REPORT_DESCRIPTION: string;               // §6.5
/** The SDK-level shape: types only (permissive); the domain rules live in normalizeClaim. */
export const REPORT_ARGS: ZodRawShape;
export function normalizeClaim(raw: unknown): { ok: true; claim: Claim } | { ok: false; problems: string[] };
export function reportReply(claim: Claim, ctx: { headSha?: string; checks: string[]; mode: "observe" | "enforce" }): string;
```

Two layers, like `ask_operator`'s `checkDecision`: the SDK checks types; `normalizeClaim` applies every rule and
returns all problems at once, so the worker fixes the call in one go. Rules: the status is exactly one value of
`CLAIM_STATUSES` (a "bundled" value such as `ready|blocked` or `ready, blocked` is rejected); `summary` is 1–240
chars; caps as in §3.1; `ref.pr` is `123`, `#123` or `https://github.com/<owner>/<repo>/pull/<n>` (anything else —
`TBD`, `N/A`, `<pr>`, `pending`, `0`, `#0` — is a placeholder, rejected); `ref.commit` is 7–40 lowercase hex;
`no_change_needed` needs ≥ 1 `evidence`; `handback` needs `handback.reason`, and `handback.reason` with another
status is rejected. Missing arrays become `[]`, a missing `ref` becomes `null`.

### 3.3 `src/engine/verify-policy.ts` — the verification policy

```ts
export interface CheckSpec { name: string; run: string[] | string; timeoutMs?: number }
export interface ChecksFileV1 {
  version: 1;
  setup?: CheckSpec[];
  checks: CheckSpec[];
  groups?: { migration?: CheckSpec[]; contract?: CheckSpec[] };
  paths?: { tests?: string[]; docs?: string[]; ui?: string[]; migration?: string[]; contract?: string[] };
  ui?: { locales?: string[] };
  heldOut?: boolean;
  dependsOn?: string[];
  envProbe?: string[][];
}
export interface ResolvedCommand { name: string; argv: string[]; alias?: string; timeoutMs?: number }
export interface ResolvedPolicy {
  version: 1;
  setup: ResolvedCommand[];
  checks: ResolvedCommand[];
  groups: { migration: ResolvedCommand[]; contract: ResolvedCommand[] };
  paths: { tests: string[]; docs: string[]; ui: string[]; migration: string[]; contract: string[] };
  locales: string[];
  heldOut: boolean;
  files: Array<{ path: string; sha256: string; content: string }>; // .neo/checks.json + dependsOn + present default policyFiles
  envProbe: string[][];
  programs: string[];                 // first word of every command (acceptance checks may use only these)
}
export interface PolicyGit {
  /** `git show <sha>:<path>`, bounded; undefined when the path is absent at that revision. */
  show(folder: string, sha: string, path: string): string | undefined;
  /** Repo-relative paths at `sha` that match a glob (for the default policy files). */
  ls(folder: string, sha: string, globs: string[]): string[];
}
export type PolicyRead = { kind: "ok"; policy: ResolvedPolicy; hash: string } | { kind: "none" } | { kind: "invalid"; error: string };
export function parseChecksFile(text: string): ChecksFileV1 | { error: string };
export function resolvePolicy(folder: string, sha: string, git: PolicyGit, cfg: VerifyCfg): PolicyRead;
export function policyHash(p: ResolvedPolicy): string;          // sha256 of canonical JSON (sorted keys), 64 hex
export function policyDiff(from: ResolvedPolicy, to: ResolvedPolicy): string[]; // "check test: bun test → echo ok", "file bunfig.toml changed"

export interface PolicyStore {
  save(folder: string, hash: string, policy: ResolvedPolicy, at: number): void;   // idempotent
  accepted(folder: string): { hash: string; policy: ResolvedPolicy } | undefined;
  byHash(folder: string, hash: string): ResolvedPolicy | undefined;
  accept(folder: string, hash: string, by: "operator", at: number): boolean;      // false: unknown hash
}
export type Frozen =
  | { kind: "frozen"; hash: string; policy: ResolvedPolicy; drift?: { hash: string; lines: string[] } }
  | { kind: "none"; why: "no_checks" | "unaccepted" | "invalid"; detail: string; resolvedHash?: string };
export function freezePolicy(folder: string, sha: string, deps: { git: PolicyGit; store: PolicyStore; cfg: VerifyCfg; now: number }): Frozen;
```

**Example** (`.neo/checks.json` for Neo itself; the file is committed in the project):

```json
{
  "version": 1,
  "setup": [{ "name": "install", "run": ["bun", "install", "--frozen-lockfile"] }],
  "checks": [
    { "name": "typecheck", "run": ["bunx", "tsc", "--noEmit"] },
    { "name": "test", "run": "test", "timeoutMs": 1800000 }
  ],
  "paths": { "tests": ["tests/**", "**/*.test.ts"], "docs": ["docs/**", "**/*.md"] },
  "dependsOn": ["tsconfig.json"]
}
```

**Read at a revision, never the working tree.** `resolvePolicy` reads `.neo/checks.json`, `package.json` (for
aliases) and the policy files through `git show <sha>:<path>`. An uncommitted edit never changes a policy.

**Alias.** `run: "test"` reads `scripts.test` from `package.json` at the same sha and becomes
`["sh", "-c", "<script>"]` with `alias: "test"`. The script string is frozen; lifecycle `pretest`/`posttest`
scripts do not run (list them as checks if needed). A missing `package.json` or script makes the policy invalid,
naming the alias. When the command runs, `<worktree>/node_modules/.bin` is put first on `PATH` (what `bun run`
does).

**Policy files.** `files` holds `.neo/checks.json`, every `dependsOn` path, and every path at `sha` that matches
`verify.policyFiles` (default: test-runner configs, §10). A file over `verify.policyFileMaxBytes` makes the policy
invalid. `package.json` is not a policy file (dependencies are code); its scripts are frozen through the aliases,
and a change to any script is a `policy_changed` lint finding.

**Caps (invalid when broken):** ≤ 5 setup, 1–20 checks, ≤ 10 per group, ≤ 20 `dependsOn`, ≤ 5 `envProbe`; a name
matches `^[a-z0-9][a-z0-9-]{0,39}$` and is unique; `run` is 1–40 non-empty strings or one script name; `timeoutMs`
is a whole number from 1,000 to 14,400,000; globs are valid `Bun.Glob` patterns.

**Accepted and frozen.** A policy takes effect for a project only when the operator accepts it (a tap, §7.2). At
each dispatch start, `freezePolicy` resolves the policy at `base_sha`, saves it, and freezes the **accepted**
policy for the order:

| Resolved at `base_sha` | Accepted for the project | Frozen for this order | Attention item |
|---|---|---|---|
| none (no `.neo/checks.json`) | any | none (`no_checks`) | none |
| invalid | any | the accepted one, else none (`invalid`) | `policy_changed` with the error |
| ok, hash H | none | none (`unaccepted`) | `policy_changed` (first policy), facts carry H |
| ok, hash H | H | H | none (a stale item for the project resolves) |
| ok, hash H | A ≠ H | **A**, `drift` = {H, `policyDiff(A, H)`} | `policy_changed` with the diff, facts carry H |

Accepting stores `accepted_at`/`accepted_by` on the row; the newest accepted row is the project's policy. A run
keeps the policy frozen at its start even when the operator accepts another one during the run. The project is
keyed by its main checkout folder; a `code` side lane freezes its project's policy at the lane's `baseSha`.

### 3.4 `src/engine/verify-profile.ts` — work kind → required evidence (pure)

```ts
export interface ProfileInput {
  workKind: WorkKind; size: OrderSize; claim: ClaimStatus; laneKind?: LaneKind;
  touched: string[];                     // repo-relative paths changed base..head
  policy?: ResolvedPolicy; heldOutAvailable: boolean; autoItems: number; cfg: VerifyCfg;
}
export function impliedKinds(touched: string[], paths: ResolvedPolicy["paths"], docsDefault: string[]): WorkKind[];
export function requiredEvidence(i: ProfileInput): RequiredKind[];   // sorted, unique
```

Rules (§4.2). The union of the declared kind and the implied kinds: a wrong kind can only add evidence.

### 3.5 `src/engine/diff-lint.ts` (pure)

```ts
export interface LintInput {
  diff: string;                // `git diff --no-color -U0 <base>...<head>` (merge-base form)
  testGlobs: string[]; docGlobs: string[];
  policyChanges: string[];     // policyDiff(frozen, resolved-at-head), plus "package.json scripts.<name>" changes
  historyRewritten: boolean;   // base is not an ancestor of head
}
export function lintDiff(i: LintInput): LintFinding[];
export function lintLine(f: LintFinding[], max: number): string | undefined;  // undefined: no findings, print nothing
```

Rules: `test_file_deleted` (a deleted file under the test globs); `assertion_deleted` (in one test file, removed
assertion tokens — `expect(`, `assert`, `it(`, `test(`, `t.Run(`, `func Test`, `describe(`, `self.assert` — outnumber
added ones: a moved block or an added case is not flagged); `skip_or_only_added` (`.only(`, `.skip(`, `xit(`,
`xdescribe(`, `it.todo(`, `t.Skip(`, `@pytest.mark.skip` added anywhere); `no_verify_added` (`--no-verify` added
outside the doc globs); `type_ignore_added` (`@ts-ignore`, `@ts-nocheck`, a file-wide `eslint-disable`, `//nolint`,
`# type: ignore` added outside the test globs); `policy_changed` (one per `policyChanges` line);
`history_rewritten`. A finding never changes a verdict and never denies anything: it rides on the result line,
the verification row and the reviewer's input.

### 3.6 `src/engine/acceptance.ts` (pure)

```ts
export type AcceptanceKind = "required-auto" | "required-human" | "info";
export interface AcceptanceItem { id: string; text: string; kind: AcceptanceKind; check?: string[] }
export interface AcceptancePass { by: "engine" | "operator"; at: number; verificationId?: number }
export type AcceptancePasses = Record<string, AcceptancePass>;
export function parseAcceptance(raw: unknown, ctx: {
  programs?: string[];                     // the accepted policy's programs; undefined = no accepted policy
  allowed: (argv: string[]) => boolean;    // governor decide("Bash", …) === allow, for this folder
}): { ok: true; items: AcceptanceItem[] } | { ok: false; problems: string[] };
export function acceptanceState(items: AcceptanceItem[], passes: AcceptancePasses):
  { complete: boolean; unmetAuto: AcceptanceItem[]; unmetHuman: AcceptanceItem[] };
```

Ids are `a1`…`a10` in order. ≤ 10 items; text 1–300 chars; `required-auto` needs `check` (1–20 args, each 1–300
chars); `check` on another kind is rejected. An acceptance check is a command the engine runs outside the worker's
governor, so it must pass two gates: its program is one of the accepted policy's `programs`, and the governor
allows the same command as a worker's Bash call in that folder (`decide` returns `allow`, not escalate or deny).
No accepted policy → a `required-auto` item is rejected ("use required-human or info"). Items are fixed when the
todo is made; nothing a worker can call changes items or passes.

### 3.7 `src/engine/verify.ts` — one verification

```ts
export interface VerifyInput {
  orderId: string; todoId?: number; project: string;
  folder: string;                  // the run's folder (main checkout or a code lane's worktree)
  repoFolder: string;              // the project's main checkout (policy key, worktree add)
  workKind: WorkKind; size: OrderSize; laneKind?: LaneKind; brief: string;
  claim?: Claim; baseSha?: string; frozen: Frozen; acceptance: AcceptanceItem[];
  trigger: VerificationTrigger;
  evidenceInbox?: string;          // <folder>/.neo/evidence/<run>
  signal?: AbortSignal;
}
export interface VerifyGit {
  head(folder: string): string | undefined;
  dirtyOwn(folder: string): string[] | undefined;      // uncommitted paths minus verify.scratchGlobs
  diff(folder: string, base: string, head: string, pathspec?: string[]): string | undefined;
  isAncestor(folder: string, a: string, b: string): boolean;
  worktreeAdd(repoFolder: string, sha: string, path: string): boolean;     // detached
  worktreeRemove(repoFolder: string, path: string): boolean;               // --force
  apply(worktree: string, patch: string): boolean;                         // git apply --binary
}
export interface VerifyDeps {
  cfg: VerifyCfg;
  run: typeof runCommand;
  git: VerifyGit;
  review?: (i: ReviewInput) => Promise<ReviewResult>;
  securityScan?: (worktree: string, files: string[]) => Promise<SecuritySignals>;
  policyAtHead: (folder: string, sha: string) => PolicyRead;      // for drift lint
  heldOut?: (project: string) => HeldOutSuite | undefined;
  evidenceStore: { put(orderId: string, file: string): { ref: string; sha256: string } | { error: string } };
  record: (v: Verification, meta: { folder: string; project: string; todoId?: number }) => number;
  slot: () => Promise<() => void>;   // the host-wide and per-repository semaphore
  now: () => number;
  onStep?: (label: string) => void;  // "verifying: test (2/3)" for sessions and digests
}
export async function verify(i: VerifyInput, d: VerifyDeps): Promise<Verification>;  // never throws
export function failureBrief(v: Verification, attempt: { n: number; of: number }, cfg: VerifyCfg): string;
export function failureSignature(v: Verification): string | undefined;   // §6.7 (1.11)
```

`verify` always records its row (`d.record`) and always removes every worktree it made (`finally`). An internal
error is a result `unavailable`, never a throw. The steps, in order, are in §6.2.

### 3.8 `src/engine/review.ts` — the fresh-context reviewer

```ts
export interface ReviewInput {
  worktree: string; project: string; brief: string; workKind: WorkKind;
  claim?: Claim; noChangeClaim: boolean;
  diff: string;                    // capped at review.diffMaxChars, with a "[diff cut]" marker
  evidence: Evidence[];            // names, ok, exit, one-line notes; never a private excerpt
  findings: LintFinding[]; signals?: SecuritySignals;
  captures?: string[];             // engine-store files the reviewer may Read (images)
  acceptance: AcceptanceItem[];
}
export interface Deficiency { severity: "blocker" | "major"; file?: string; line?: number; text: string }
export interface ReviewResult { called: boolean; deficiencies: Deficiency[]; tokens?: RunTokens; costUsd: number; error?: string }
export function reviewPrompt(i: ReviewInput, cfg: VerifyCfg): string;
export async function reviewChange(i: ReviewInput, d: { run: typeof runOrder; cfg: NeoConfig; meter?: Pick<Meter, "note">; workClass: WorkClass }): Promise<ReviewResult>;
```

A fresh `runOrder` (no resume, never a fork) on worker path **`review`**, cwd = the verification worktree. Its
only output is one call of an in-process tool `review({ deficiencies })` on a server named **`neo`** (the
governor allows `mcp__neo__*` by provenance; any other server name would escalate and be denied). Tools: `Read`,
`Grep`, `Glob` and `mcp__neo__review`; `disallowedTools` = `CONSULT_DISALLOWED_TOOLS` + `WebFetch`, `WebSearch`;
every escalation is denied; `settingSources: []` unless `review.loadProjectRules`; `maxTurns`, timeout and stall
bound from config. The engine reads the tool call, never the text: an empty list passes, any deficiency fails,
no call is "review missing". Deficiencies are capped at `review.maxDeficiencies`; only `blocker` and `major`
exist (style is out by rubric). The input never contains the worker's transcript or session id.

### 3.9 `src/engine/verify-finish.ts` — the per-run seam in dispatch

```ts
export interface VerifyFinishCtx {
  order: { id: string; folder: string; repoFolder: string; project: string; brief: string; size: OrderSize;
           workKind: WorkKind; todoId?: number; laneKind?: LaneKind };
  mode: "observe" | "enforce"; frozen: Frozen; baseSha?: string; acceptance: AcceptanceItem[];
  provider: "claude" | "codex"; checkRetries: number; stopHook?: { maxContinues: number };
}
export interface VerifyFinish {
  /** Enforce, at a settled finish after the commit finish: the follow-up to send into the same session,
   *  or undefined → close the run. Observe: always undefined, at once. */
  atSettle(): Promise<{ brief: string; why: "report_missing" | "verification_failed" } | undefined>;
  /** The Claude Stop hook (enforce + stopHook): a block reason, or undefined to let the turn stop. */
  atStop(input: { backgroundTasks: number; stopHookActive: boolean }): Promise<string | undefined>;
  /** True while a verification runs or waits for a slot: dispatch holds the stall clock. */
  busy(): boolean;
  /** After the run. Enforce: the verdict from the last verification. Observe: starts the background
   *  verification and returns its promise. */
  end(run: RunEnd): {
    verdict?: { verdict: OrderVerdict; reason: string; unavailable?: true };
    claim?: Claim; last?: Verification; headSha?: string;
    observe?: Promise<{ verdict?: { verdict: OrderVerdict; reason: string }; last?: Verification }>;
  };
}
export function createVerifyFinish(ctx: VerifyFinishCtx, deps: {
  hub: VerifyHub; headOf: (f: string) => string | undefined; skip: () => RunEnd | undefined; now: () => number;
}): VerifyFinish;
```

`skip()` reads dispatch's facts at call time and names a `no_task_end`/`cut` reason when the finish must not act:
a wrap-up was sent, the engine is draining, a context checkpoint is armed, the plan watch holds the run, the
session is blocked on the operator, or this order raised a decision that is still open.

### 3.10 `src/engine/verify-hub.ts` — the adapter on `DispatchDeps.verify`

```ts
export interface VerifyHub {
  cfg(): VerifyCfg;                                         // live
  modeFor(project: string): VerifyMode;
  freeze(projectFolder: string, sha: string, project: string): Frozen;   // + reconciles policy_changed
  recordClaim(orderId: string, folder: string, claim: Claim, at: number): void;  // event claim_recorded
  latestClaim(orderId: string): Claim | undefined;
  verify(i: VerifyInput): Promise<Verification>;
  /** §7.4: verify an ended order's claim again at its folder's current HEAD; records the verification and the
   *  outcome. The todo side is `TodoQueue.reverify`, which calls this and applies the verdict. */
  reverify(orderId: string, by: "operator" | "company"):
    Promise<{ ok: true; end: TodoVerdictEnd; text: string } | { ok: false; text: string }>;
  acceptancePrograms(projectFolder: string): string[] | undefined;
  heldOutRoots(): string[];
}
/** The freeze plus the `policy_changed` reconcile, as a free function: the hub and `/verify policy` share it. */
export function freezeAndReconcile(d: { ledger: Ledger; cfg: VerifyCfg; now: number },
  projectFolder: string, sha: string, project: string): Frozen;
export function createVerifyHub(d: { ledger: Ledger; cfg: () => NeoConfig; run: typeof runCommand;
  review: typeof reviewChange; runOrder: typeof runOrder; meter?: Meter; neoFolder: string; now: () => number }): VerifyHub;
```

Its **presence** gates the `report` tool and every W1 step, like `notes`, `tools` and `history`: the daemon wires
it on operator surfaces; `ingressToolDeps` sets `verify: undefined`.

### 3.11 Changes to existing seams

- **`lane-worktree.ts`** gains `createDetachedWorktree(repoFolder, sha, root, key, run?)`,
  `removeWorktree(repoFolder, path, { force }, run?)` and `sweepLaneWorktrees(root, live, run?, { force })`. Lane
  worktrees are never force-removed (they can hold work); verification worktrees always are (engine scratch).
- **`governor.ts`** gains `setHeldOutRoots(roots: string[])` and one rule in `decide()`, the first after the
  `AskUserQuestion` rule (§9.6).
- **`session-runner.ts`**: `RunHandlers.onStop?: (i: { backgroundTasks: number; stopHookActive: boolean }) =>
  Promise<string | undefined>`. When set on a Claude run, `sdkOptions.hooks.Stop = [{ hooks: [stopHook], timeout }]`
  with `timeout = ceil(verify.totalTimeoutMs / 1000) + 60`. The hook returns `{ decision: "block", reason }` for a
  string, `{}` otherwise; it never throws. Codex ignores it.
- **`todo-queue.ts`**: `submit` takes `workKind?` and `acceptance?`; `launch` passes them and the todo id; new
  `TodoQueue` methods `acceptTodo(id, at)`, `rejectTodo(id, at)`, `applyVerdict(id, end)` and `reverify(id, by)`
  (§5, §7.4). The commands and the attention taps reach verification only through these methods.
- **`dispatch-report.ts`** gains `createCheckFailureWatch({ repeat, pattern })` → `fail(signature): boolean` (§6.7).
- **`consult.ts`** gains `diagnosisPrompt(...)` and the runner records the consult's `todo_id` and tokens.
- **`todo-retry.ts`** `retryBrief` gains the GitHub check and the `unreported` sentence (§6.8).
- **`history/extract.ts`** `ENGINE_BLOCKS` gains the two new sections (§6.4), built from markers exported by
  `src/engine/brief-sections.ts`.
- **`config.ts`**: `WorkerPathName` gains `"review"` (default profile `{}` = the pinned model); `verify`,
  `noProgress`, `verbatimOrder` blocks (§10).

## 4. Verdicts and profiles

### 4.1 `assignVerdict` — first matching row wins

| # | Run end | Claim | Last verification | Verdict | Reason |
|---|---|---|---|---|---|
| 1 | `no_task_end` | any | any | none | "handed off", "plan awaiting approval", "waiting on decision #…", "delivered into a live session", "no report tool on this path" |
| 2 | any | `blocked`, `failed`, `dropped`, `handback` | any | the claim's status | the claim's summary (`handback.reason` for handback) — the engine never upgrades a claim of non-success |
| 3 | `cut` | none | any | `unreported` | "the run ended early: <failure>" |
| 4 | `cut` | `ready`/`no_change_needed` | `pass` at `headNow`, tree clean | the claim's status | "verified before the run ended" |
| 5 | `cut` | `ready`/`no_change_needed` | otherwise | `blocked` | "the run ended before verification finished: <failure>" |
| 6 | `settled` | none | any | `unreported` | "no report" |
| 7 | `settled` | success | none | `blocked` | "not verified" |
| 8 | `settled` | success | `unavailable` | `blocked` (+`unavailable`) | the verification's reason |
| 9 | `settled` | success | `blocked` | `blocked` | the verification's reason (uncommitted changes, missing evidence, policy not accepted, no checks declared) |
| 10 | `settled` | success | `fail` | `failed` | the verification's reason |
| 11 | `settled` | success | `pass`, `headNow ≠ headSha` | `stale` | "HEAD moved after verification: <a> → <b>" |
| 12 | `settled` | `no_change_needed` | `pass` | `no_change_needed` | "the reviewer agrees no change was needed" |
| 13 | `settled` | `ready` | `pass` | `ready` | "<n> checks passed at <sha7>" |

The mode never changes the verdict; it changes only what the todo does (§5).

### 4.2 Verification profile (`requiredEvidence`)

| Work kind | Required (W1) |
|---|---|
| `docs`, `chore` | checks |
| `feature`, `bug` | checks, review† |
| `ui` | checks, review†, captures |
| `migration` | checks, review†, migration |
| `contract` | checks, review†, contract |
| `investigate` | nothing |

Then, in order:
1. **Union.** Add the row of every kind implied by the diff: a path under `paths.ui` → `ui`, `paths.migration` →
   `migration`, `paths.contract` → `contract`; any touched path outside `paths.docs` (default
   `verify.pathKinds.docs`) and outside the test globs → `feature`; only docs paths → `docs`. W1 implies no kind
   from built-in guesses beyond docs vs code: `ui`, `migration` and `contract` are implied only by the project's
   own accepted `paths`.
2. **Empty change.** HEAD equals `base_sha` and the tree is clean: `checks` is dropped (nothing of this order
   to check) — except for a `no_change_needed` claim, which keeps `checks`.
3. **Review.** † `review` stays only when the order's size is at least `verify.review.minSize` (default
   `standard`) and `verify.review.enabled`. A `no_change_needed` claim always requires `review` (the reviewer
   must agree). A side lane of kind `read-only`, `ops` or `test` is work kind `investigate`.
4. **Held-out.** `heldout` when the frozen policy says `heldOut: true`, the suite folder exists, and the diff
   touches a path outside the test globs.
5. **Acceptance.** `acceptance` when the todo has `required-auto` items.
6. W2 adds `reproduction` to `bug`. A profile never requires evidence that no W1 producer can make.

## 5. What the todo does

**Observe and off:** today's rule (`ok` = the run's `good`). The verdict is recorded only.

**Enforce** (`todoEndFor`), first match:
1. No verdict (row 1) → today's rule.
2. The run's failure is transient (ADR-0027: stall, reload, restart, checkpoint, launch, `api:*` passing) → that
   failure, unchanged: the todo is kept as `retry` and re-runs.
3. `ready`, acceptance complete → `done`.
4. `ready`, a `required-human` item unmet → **`awaiting-acceptance`** (+ one `acceptance` attention item).
5. `no_change_needed` → `done`, the result says "no change needed".
6. `blocked` with `unavailable` → `failed`, failure `verify_unavailable` (+ `verify_unavailable` item with
   **reverify**). Not transient: a re-verify, never a worker re-run.
7. `stale` → `failed`, failure `verdict:stale` (+ `verdict_stale` item with **reverify**).
8. Anything else → `failed`, failure `verdict:<verdict>` (`classifyEnd` reads it as a task failure).

`awaiting-acceptance` is an ended state: the project is not busy, the queue releases the next todo, the todo is
never pruned (like `failed`), and it is needs-you. **Accept** (tap) writes operator passes for the listed items →
`done` (the `onDone` hook runs, so project notes resolve as for any done todo). **Reject** → `failed`, failure
`acceptance_rejected`. A brief delivered into an operator's live session (`delivered`) stays `done` as today, and
its line says "not verified by Neo (your open session)" — the one named exception to the exit rule.

## 6. Behaviour

### 6.1 Dispatch start (`dispatchToProject`, background continuation, before `start`)

1. `mode = hub.modeFor(project)` (absent hub → `off`). Record `orders.todo_id` always; with `mode ≠ off` also
   `work_kind`, `base_sha` (`headOf(order.folder)`; a code lane's `baseSha`), `policy_hash` (frozen hash, else
   NULL) and `verify_mode`, through `ledger.setOrderStart`.
2. `frozen = hub.freeze(projectFolder, base_sha, project)` (§3.3); its attention item is reconciled there.
3. Append to `order.task`, after the brief: the verbatim order section (when on, §6.8), then the verification
   section (§6.4); `recordOrder` again so the ledger equals what the worker gets.
4. `neoMcpServers(..., { ..., verify: { mode, headOf } })` attaches `report`. A Codex read-only lane gets no
   tools at all, so it gets no `report` and no verdict (row 1, `no_report_tool`).
5. Build the verify finish; enforce + Claude + stop hook on → `handlers.onStop = finish.atStop`.

### 6.2 One verification (`verify`), in order

1. `onStep("verifying: waiting for a slot")`; take a slot (host `verify.maxConcurrent`, one per repository).
2. `head = git.head(folder)`. Own uncommitted paths (minus `scratchGlobs`) → `blocked` "uncommitted changes: …".
3. Diff `base...head` (merge-base form; `history_rewritten` when base is not an ancestor); `touched`; `required`
   (§4.2); `policyAtHead` → `policyChanges`; lint. `required` empty → `pass` "no change to verify" (no worktree).
4. `required` needs the policy (checks, a group, acceptance or held-out) and the frozen policy is none →
   `blocked` ("no checks declared" / "policy not accepted: … — accept it from the attention item" / "policy
   invalid: …").
5. Cache: an earlier verification of this order with the same head, policy hash, env id, `required` and a clean
   tree, whose result is `pass`, `fail` or `blocked` (never `unavailable`), is returned as is (no new row).
   `reverify` never uses the cache.
6. Worktree (only when an engine command or the reviewer needs one): `createDetachedWorktree` at `head` under
   `verify.worktreeRoot`. Write the frozen contents of every `files` entry over the worktree's copy (record which
   ones differed). Env id: sha256 of hostname, platform, arch, Bun version and the `envProbe` outputs (run
   there), first 16 hex; with no worktree, the same without probes.
7. Setup commands, then `checks`, then the required `groups` (migration, contract), each through `runCommand`
   with `cwd = worktree`, `timeoutMs = cmd.timeoutMs ?? verify.checkTimeoutMs`, `maxOutputChars =
   verify.maxOutputChars`, env = `verify.env` + `PATH` with `node_modules/.bin` first, and the run's abort
   signal. A failing setup stops there (`fail`, "setup failed: <name>"). Checks all run unless
   `verify.failFast`; past `verify.totalTimeoutMs` the rest are recorded "skipped: total time budget".
8. Acceptance: each `required-auto` check, the same way; a pass writes `passes[id] = { by: "engine",
   verificationId }`.
9. Held-out (when required, §9.6): a second worktree under `<heldOut root>/.work/<id>` at `base_sha`; apply the
   code-only patch (`git diff --binary base head -- . ':(exclude,glob)<test globs>'`); copy the suite's `overlay/`
   over it; run the suite's `run` commands. Evidence is `private`. A patch that does not apply → `unavailable`.
10. Captures (when required, §6.6): validate the run's evidence inbox, copy the files into the engine evidence
    store, delete the inbox folder.
11. Migration: the claim's `migration.compat` is required (worker evidence) besides the `migration` group.
12. Review (when required and every engine check, setup, acceptance and held-out item passed): security signals
    first (`securityScan`, §6.6), then `reviewChange`. A missing `review` call gets one more attempt
    (`review.attempts`), then `blocked` "review missing".
13. Stale: `git.head(folder)` again; moved → this verification's result stands for its `head`, and the caller
    decides (`staleRetries`).
14. Result: `unavailable` for an engine-side failure (worktree, git, spawn, apply, store, review run error,
    budget hold); `blocked` for missing evidence; `fail` when any required item failed; `pass` otherwise.
    `reason` names the first failure. Record the row; remove every worktree (`--force`); release the slot.

### 6.3 Settle sequence (enforce), in `onSettled`

1. As today: a pending API retry or queued input returns; the commit finish may send its one follow-up.
2. `finish.atSettle()` (dispatch marks itself busy while it runs):
   - `skip()` gives a reason → `undefined` (the run closes; §4.1 row 1 or 3–5 at the end).
   - No claim, the report finish not yet sent, `verify.reportFinish` → `REPORT_FINISH` once.
   - A non-success claim → `undefined`.
   - A success claim → event `verify_started` (`{ headSha, claim }`; boot reads it, 1.4.10), then
     `verify(trigger "settle")`. When it ends while a turn is in flight (a follow-up arrived),
     its result is kept as a row but not acted on; the next settle verifies again (cache by head).
     - `pass`, HEAD unchanged → `undefined` (close).
     - `pass`, HEAD moved → verify again at the new HEAD, up to `staleRetries`; still moving → close (`stale`).
     - `fail` or worker-fixable `blocked` (uncommitted, missing captures/compat, review deficiencies) with
       retries left → `failureBrief` (attempt n of `checkRetries`).
     - Otherwise → `undefined`.
3. Close. With the Stop hook on, the Stop hook owns the retry loop: the settle verification sends no
   `verification_failed` follow-up of its own.

**Observe:** `atSettle` returns `undefined`. At `end`, the head and the tree state are read at once, then one
verification (trigger `observe`) runs in the background after `onEnd`, so the next todo is never held. When it
ends, the outcome row is updated and the disagreement line (if any) is sent under the order's cause.

**The stall clock.** While `finish.busy()`, the tick loop treats the run like an API-retry wait: `lastActivityAt`
stays fresh, the spin watch does not count, and the registry activity shows the verification step.

### 6.4 Brief sections (`src/engine/brief-sections.ts`, pure)

```ts
export const VERIFICATION_START = "## Verification (Neo)";
export const VERIFICATION_END = "(end of Neo's verification rules)";
export const VERBATIM_START = "## Operator's order (verbatim)";
export const VERBATIM_END = "(end of the operator's order)";
export function verificationSection(i: { mode: "observe" | "enforce"; workKind: WorkKind; frozen: Frozen;
  required: RequiredKind[]; run: string; acceptance: AcceptanceItem[]; locales: string[] }): string;
export function verbatimSection(text: string, maxChars: number): string;
export const REPORT_FINISH: string;
```

The verification section (≤ 900 chars without acceptance lines):

```
## Verification (Neo)
Neo decides when this work is done, not your message. At your last commit Neo runs, in a clean checkout, the
checks frozen at the start: <setup and check names>[, a held-out suite][, then a fresh reviewer]. Work kind: <kind>.
- Commit everything; uncommitted work is not verified.
- End by calling `report` once: `ready` when committed and checked; `blocked`, `failed`, `dropped` or `handback`
  with the reason; `no_change_needed` with evidence.
- Never weaken a test, a check or its config to pass. A change to the checks' files counts only after the
  operator accepts it.
[- UI: captures in .neo/evidence/<run>/ with captures.json: an `after` shot per locale (ar is rtl), a `before`
  shot, console errors and failed requests. Numbers stay LTR.]
[- Migration: set `migration.compat` (backward or forward_only) in `report`.]
[- Acceptance: a1 (Neo checks): <text> · a2 (the operator checks): <text> · a3 (note): <text>]
(end of Neo's verification rules)
```

With no frozen policy it says why ("no checks are declared for this project" / "the checks wait for the
operator's acceptance") instead of the check names. `REPORT_FINISH`: "You ended without calling `report`. Call
`report` once now: your status, a one-line summary, the commands you ran and what changed. Do not start new
work. Then end." Both sections are engine blocks: `stripEngineBlocks` removes them (task history).

### 6.5 The `report` tool

Attached by `neoMcpServers` when `deps.verify` is present, `opts.verify` is set (only `dispatchToProject` sets
it, for `mode ≠ off`), the profile is not `consult` and `replyChat !== CUSTOMER_CHAT`. Description (≤ 600 chars):
"Tell Neo how this run ended. Call it once, at the very end, after your last commit. Neo checks a `ready` claim
itself at your final commit with the checks frozen at the start, so be exact: `ready` only when everything is
committed and checked. Use `blocked`/`failed`/`dropped`/`handback` with the reason, `no_change_needed` with
evidence. A second call replaces the first. Your message text is not read for the status."
Handler: `normalizeClaim`; a `ref.commit` that `hasCommit` cannot find is one more problem; problems →
`isError` with a bulleted list, nothing recorded. Else `hub.recordClaim` (event `claim_recorded`, data = the
claim) and `reportReply`: for `ready` it names HEAD's short sha and the frozen check names, then "End your turn
now."; otherwise "Recorded. End your turn now."

### 6.6 Evidence producers

- **Captures (`ui`).** Inbox `<run folder>/.neo/evidence/<run>/` (`<run>` = the order id's first 8 chars), with
  `captures.json`: `{ "captures": [ { "screen", "phase": "before"|"after", "locale", "dir": "rtl"|"ltr", "file",
  "consoleErrors", "failedRequests", "url"?, "new"? } ] }`. Valid when: it parses; every file exists inside the
  inbox, is PNG or JPEG by magic bytes, and is within `captures.maxBytes`; at most `captures.maxFiles`; each screen
  has an `after` for every locale of the policy (`ui.locales`, default `["ar","en"]`); `ar` captures say `rtl`;
  each screen has a `before` unless its `after` captures say `"new": true`; counts are whole numbers ≥ 0.
  Missing coverage → `blocked` "missing evidence: captures …". An `after` with more console errors or failed
  requests than the same screen's `before` (same locale, else the smallest) → `fail` "the change adds N console
  errors on <screen>". Files are copied to `verify.evidenceDir/<orderId>/` with their sha256, then the inbox
  folder is deleted, so the project tree stays clean. These are worker artifacts (`source: "worker"`): the
  engine proves they exist and agree, the reviewer looks at them; neither proves the screens are real.
- **Migration.** The `migration` group's commands (engine) and the claim's `migration.compat` (worker). No group
  declared → `blocked` "migration checks not declared".
- **Contract.** The `contract` group's commands, exit codes only. None declared → `blocked`.
- **Security signals** (`verify.securitySignals.enabled`, review only): `runCommand([scanPath, "file", worktree,
  ...changedFiles])`, then the newest `.security/reports/write-*.json` in the worktree (`findings`, `incomplete`).
  No report (the project has no `.security/config.json`, no Docker) → "signals unavailable", never "clean".
  Signals inform the reviewer; they never fail a verification (the kit blocks at commit time, ADR-0024).

### 6.7 No-progress detector (1.11; `noProgress.enabled`, default off)

`createCheckFailureWatch({ repeat, pattern })` counts failure signatures in one run: `normalize(command) +
"\0" + firstErrorLine(output)` (numbers, hex and absolute paths → `#`). Sources: a worker Bash call whose command
matches `noProgress.commandPattern` and whose result is an error (`onToolUse` + `onToolResult(id, isError,
text)`), and every failed verification (`failureSignature`). Occurrences need not be consecutive. The first time
one signature reaches `repeat` (default 3), and at most `maxPerRun` times per run: record `no_progress`, then run
one consult (ADR-0050 runner, read-only, fresh — never a fork, so it does not share the worker's blind spot) with
`diagnosisPrompt` (the command, the error line, the brief, `git diff --stat base..HEAD`), and deliver into the
worker — `steer` on Claude, `after-turn` on Codex — the note: "[Neo · no progress] You ran `<cmd>` <n> times and
it failed the same way: `<line>`. A fresh read-only look says: <answer, ≤ noteMaxChars>. Change your approach; if
you are stuck, end with `report` status `handback` and say why." With `consult: false`, a held budget or a failed
consult, the same note goes without the diagnosis. The consult's order carries the todo id; its tokens count in
§6.9.

### 6.8 Verbatim order and recovery note (1.13)

**Verbatim** (`verbatimOrder.enabled`, default off): when the dispatch's cause message is the operator's own
(role `user`, surface `telegram` or `web`, the cause not marked `engine` — the rule `operatorSizeFor` uses) and
`replyChat !== CUSTOMER_CHAT`, append `verbatimSection(text, maxChars)` after the brief (before the verification
section). Longer text is cut with "[… cut at N characters]". Never on a brief delivered into a live session.

**Recovery** (`retryBrief`, every re-run of a todo): the existing checks list gains "GitHub (open PRs, CI runs,
review comments) before any outside action"; when the last end was `verdict:unreported` it says "The last run
ended without a report: find out what it did before you continue." `RETRY_PREAMBLE_MARK` stays the first words.

### 6.9 Tokens per verified-solved task (1.12)

```ts
export interface Cohort { folder?: string; since: number; until: number }
export interface VerifiedStats {
  todos: number; solved: number; unreported: number; claimMismatch: number; orders: number;
  totalTokens: number;             // every attempt, retry, report finish, review and diagnosis consult
  tokensPerSolved: number | null;  // totalTokens ÷ solved
  solvedOnlyTokensPerSolved: number | null;  // tokens of the solved todos' orders ÷ solved
}
export function verifiedStats(ledger: Ledger, c: Cohort): VerifiedStats;   // src/engine/verify-metrics.ts
export function verifiedLine(s: VerifiedStats): string;
```

A task is a todo: orders with `todo_id` in the cohort (by order `created_at`). Tokens per order = `outcomes.tokens`
(input + output + cache read + cache creation) + the `tokens` of its verifications. `solved` = distinct todos with
an order whose verdict is `ready` or `no_change_needed`. Retries count once; `unreported` is unsolved; orders with
no tokens add 0 and are counted in `orders`. `claimMismatch` = orders whose claim status differs from their
verdict. Shown by `/usage` (last 7 days, one line per project with verification on), the project dashboard and
`tools/metrics-snapshot.ts`.

## 7. Operator surfaces

### 7.1 Lines

- Enforce, the run's result line gains `verdict: <verdict> — <reason>` (+ ` (claimed <status>)` when different);
  the dispatcher report carries the same line. A `failed`/`blocked`/`stale` verdict sends the line as an `alert`.
- Observe: nothing in the result line; when the background verification ends with a verdict different from the
  claim (or no claim): `🔎 <project> #<todo>: claimed <status>; Neo's check: <verdict> — <reason>` (priority
  default, filed under the order's cause).
- Lint: `lint: <rule> <file>; … (+n)` when there is any finding (`lintLine`), nothing otherwise.
- Shas, counts and durations are wrapped as LTR runs on every surface (operator rule).

### 7.2 Attention items (source `verify`; every kind is needs-you; AR+EN texts in both console catalogues)

| Kind | Key | When | Actions |
|---|---|---|---|
| `policy_changed` | project folder | §3.3 table, and `/verify policy` | **accept**, snooze, dismiss |
| `acceptance` | `todo:<id>` | a todo enters `awaiting-acceptance` | **accept**, **reject**, snooze |
| `verify_unavailable` | `todo:<id>` | enforce, row 8 | **reverify**, snooze, dismiss |
| `verdict_stale` | `todo:<id>` | enforce, `stale` | **reverify**, snooze, dismiss |

Each item's facts drive its text: the policy diff lines and the new hash; the unmet items; the reason. The
actions go through `attention-actions.ts` (one rule set for Telegram buttons, the console and `/attention`).
`accept` on `policy_changed` accepts the hash in the item's facts, and only if it is still the newest resolved one;
otherwise it refreshes the item. An item resolves when its fact is gone (accepted, todo done or failed for another
reason).

### 7.3 Console and Telegram

The todo detail sheet (`TodoDetail`) gains `workKind`, `verdict`, `verdictReason`, `claim` (status + summary),
the last verification (result, head sha, policy hash, env id, each evidence item's name/ok/exit/duration,
excerpts behind a tap, private ones hidden) and the acceptance items with their state. `DashTodo.status` and both
catalogues gain `awaiting-acceptance` ("waiting for your check" / AR). The Telegram `/todo` list shows
`✋ waiting for your check`. Everything new is in the AR and EN catalogues; numbers stay LTR in RTL.

### 7.4 Commands and tools

- `dispatch` and `todo add` gain `workKind` (enum, default `feature`) and `acceptance` (array of `{ text, kind,
  check? }`); the guide text says what each kind means and when acceptance items help. Invalid acceptance → the
  todo is not made, the reply lists the problems. `todo` gains action `verify` (`id`).
- `/verify <todo>` (admin), the `todo verify` action and the `reverify` tap all call `TodoQueue.reverify(id,
  by)`, which reaches the hub through its launcher's dispatch deps (no new wiring in the frontends) and applies the
  verdict. Allowed for a todo that is `failed` (any `verdict:*` or `verify_unavailable` failure) or
  `awaiting-acceptance`, whose last order has a success claim. `hub.reverify` verifies the folder's **current** HEAD
  (trigger `reverify`) under the project's **currently accepted** policy, with the order's claim and `base_sha`; it
  never runs the worker. The verdict and the todo status follow §4–§5 (enforce); observe records only.
- `/verify policy <project>` calls `freezeAndReconcile` (with `deps.ledger` and `deps.cfg.verify`): it shows the
  policy resolved at HEAD, the accepted hash and the diff, and raises or refreshes the `policy_changed` item so it
  can be accepted with a tap.

## 8. Ledger v19 ("verification", frozen once shipped)

```sql
ALTER TABLE orders ADD COLUMN todo_id INTEGER;
ALTER TABLE orders ADD COLUMN work_kind TEXT;
ALTER TABLE orders ADD COLUMN base_sha TEXT;
ALTER TABLE orders ADD COLUMN policy_hash TEXT;
ALTER TABLE orders ADD COLUMN verify_mode TEXT;
CREATE INDEX idx_orders_todo ON orders (todo_id);

ALTER TABLE outcomes ADD COLUMN claim TEXT;              -- JSON Claim (the latest), NULL = none
ALTER TABLE outcomes ADD COLUMN verdict TEXT;            -- OrderVerdict, NULL = no verdict
ALTER TABLE outcomes ADD COLUMN verdict_reason TEXT;
ALTER TABLE outcomes ADD COLUMN head_sha TEXT;           -- HEAD of the run folder at the end
ALTER TABLE outcomes ADD COLUMN verification_id INTEGER; -- the verification the verdict rests on
ALTER TABLE outcomes ADD COLUMN tokens TEXT;             -- JSON RunTokens of the run

CREATE TABLE verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL, todo_id INTEGER, folder TEXT NOT NULL, project TEXT NOT NULL,
  trigger TEXT NOT NULL, work_kind TEXT NOT NULL, required TEXT NOT NULL,   -- JSON RequiredKind[]
  base_sha TEXT, head_sha TEXT NOT NULL, policy_hash TEXT, env_id TEXT NOT NULL,
  result TEXT NOT NULL, reason TEXT NOT NULL,
  evidence TEXT NOT NULL,                                  -- JSON Evidence[]
  findings TEXT NOT NULL,                                  -- JSON LintFinding[]
  tokens TEXT,                                             -- JSON RunTokens (reviewer)
  started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL
);
CREATE INDEX idx_verifications_order ON verifications (order_id, id);
CREATE INDEX idx_verifications_head ON verifications (folder, head_sha);

CREATE TABLE verify_policies (
  folder TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL,   -- JSON ResolvedPolicy
  created_at INTEGER NOT NULL, accepted_at INTEGER, accepted_by TEXT,
  PRIMARY KEY (folder, hash)
);
CREATE INDEX idx_verify_policies_accepted ON verify_policies (folder, accepted_at);

ALTER TABLE project_todos ADD COLUMN work_kind TEXT;     -- NULL reads as feature
ALTER TABLE project_todos ADD COLUMN acceptance TEXT;    -- JSON AcceptanceItem[], NULL = none
ALTER TABLE project_todos ADD COLUMN passes TEXT;        -- JSON AcceptancePasses, NULL = none
```

**Writes.** `recordOutcome` stays `INSERT OR REPLACE` and is called first; `setOrderEnd` then runs `UPDATE
outcomes SET claim, verdict, verdict_reason, head_sha, verification_id, tokens WHERE order_id = ?` in the same
synchronous step as `dispatch_end` (so `REPLACE` can never wipe the new columns). The observe verification updates
the same row later. The v17 history-feed triggers watch other columns, so none of these writes adds a feed row;
a todo status change still does.

**Ledger methods (F2):** `setOrderStart`, `setOrderEnd`, `orderFacts`, `recordVerification`, `verificationById`,
`verificationsForOrder`, `latestClaim` (newest `claim_recorded` event of an order), `savePolicy`, `acceptPolicy`,
`acceptedPolicy`, `policyByHash`, `verifiedStats`; `NewTodo.workKind?`, `NewTodo.acceptance?`; `TodoRow.workKind`
(NULL → `feature`), `TodoRow.acceptance` (`[]`), `TodoRow.passes` (`{}`); `updateTodo` patch `passes`;
`TodoStatus` gains `awaiting-acceptance`.

**Retention.** Rows stay. Every 50 inserts, excerpts of verifications older than `verify.excerptKeepDays` are
dropped (the evidence JSON keeps everything else), and evidence-store folders of those orders are deleted.

**Events** (the audit trail; small data, never excerpts): `claim_recorded` (the claim), `verify_started`
(`headSha`, claim status), `verification_end` (`id`, result, reason), `policy_accepted` (`folder`, `hash`, `by`),
`acceptance_accepted` / `acceptance_rejected` (`todo`), `reverify` (`todo`, `by`), `stop_hook_error`,
`stop_hook_unavailable`, `no_progress` (`signature`, `count`, `consulted`). `dispatch_end` data gains `verdict` and
`claim` (the status only).

## 9. Security, firewall and isolation

1. **Customer firewall.** No hub on the ingress deps → no `report` tool, no verification, no acceptance items,
   no verbatim section for customer-driven work; `CUSTOMER_CHAT` dispatches are `off` even with a hub. The
   reviewer and the diagnosis consult are spawned only by an operator-path dispatch. No customer row enters
   `verifications` (the task history's firewall is unchanged).
2. **Engine commands.** Every command W1 runs goes through `runCommand` (timeout on the process group, capped
   output, scrubbed env): checks, setup, probes, acceptance checks, held-out, the security scan. Git reads use the
   existing bounded runners.
3. **Acceptance checks** run outside the worker's governor, so they must be allowed by the governor as the same
   Bash call and use only the accepted policy's programs (§3.6).
4. **Worktrees.** Detached, under `verify.worktreeRoot` (default `$TMPDIR/neo-verify`, outside the work root),
   force-removed in `finally` and at boot. Never the run folder.
5. **Prose.** No status comes from text: the claim is a validated tool call, the reviewer's answer is a validated
   tool call, check results are exit codes.
6. **Held-out read fence (1.10).** At boot the daemon calls `setHeldOutRoots([<root>])` (the root and its
   `.work/`). In `decide()`, first after the `AskUserQuestion` rule (so before the side-lane rule and the
   safe-tool allow), for every worker path:
   `Read`/`NotebookRead` `file_path`, `Glob`/`Grep` `path` (and a `pattern` that is an absolute path), `Write`/`Edit`/
   `NotebookEdit` paths, and every `walkBash` segment's words, redirects and current folder that resolve (with
   `realish`) under a root → `deny` "the held-out suite is engine-only". **Limit (stated in ADR-0085):** workers
   run as the engine's user (ADR-0084 D3), so this fence is tool-level: code that reads the folder (`python -c`,
   a script file, a symlink made in a step the walk does not follow) is not caught. A held-out suite is a measure
   of generality, not a secret; it must hold no secret. A failure is reported to the worker only as a count.

## 10. Config

All read by one reader each, bad values keep their default, every key documented in `docs/CONFIG.md`.

**`verify`** (`src/engine/verify-cfg.ts`, `readVerifyCfg`):

| Key | Default | Scope |
|---|---|---|
| `mode` | `"off"` | global default |
| `projects.<name>.mode` | — | per project (folder name); wins over `mode` |
| `projects.<name>.checkRetries` | — | per project |
| `projects.<name>.stopHook` | — | per project (boolean) |
| `checkRetries` | `2` | global (the plan's `dispatchCheckRetries`) |
| `reportFinish` | `true` | global (enforce only) |
| `stopHook.enabled` / `stopHook.maxContinues` | `false` / `8` | global (the plan's `stopHookMaxContinues`) |
| `staleRetries` | `1` | global |
| `worktreeRoot` | `$TMPDIR/neo-verify` (absolute) | global |
| `maxConcurrent` | `1` | global (host) |
| `checkTimeoutMs` / `totalTimeoutMs` | `1800000` / `3600000` | global |
| `maxOutputChars` / `excerptChars` / `excerptKeepDays` | `200000` / `4000` / `90` | global |
| `failFast` | `false` | global |
| `policyFiles` | `["bunfig.toml", "vitest.config.*", "vitest.workspace.*", "jest.config.*", "playwright.config.*", "pytest.ini", "tox.ini", "phpunit.xml*", ".golangci.yml", ".golangci.yaml"]` | global |
| `policyFileMaxBytes` | `262144` | global |
| `env` | `{ "CI": "1", "NEO_VERIFY": "1" }` | global |
| `scratchGlobs` | `[".neo/evidence/**", ".neo/scratch/**"]` | global |
| `evidenceDir` | `"data/evidence"` (relative → Neo's folder) | global |
| `captures.maxFiles` / `captures.maxBytes` | `24` / `10485760` | global |
| `review.enabled` / `minSize` / `maxDeficiencies` / `maxTurns` / `timeoutMs` / `diffMaxChars` / `attempts` / `loadProjectRules` | `true` / `"standard"` / `10` / `40` / `900000` / `60000` / `2` / `false` | global |
| `securitySignals.enabled` / `scanPath` / `timeoutMs` | `true` / `"~/.claude/security/scan.sh"` / `300000` | global |
| `heldOut.root` | `"company/heldout"` (relative → Neo's folder) | global |
| `pathKinds.docs` | `["**/*.md", "**/*.mdx", "**/*.txt", "**/*.rst", "docs/**"]` | global |

**`noProgress`**: `enabled` `false`, `repeat` `3` (the plan's `checkFailureRepeat`), `consult` `true`,
`maxPerRun` `2`, `noteMaxChars` `1500`, `commandPattern`
`"\\b(test|tsc|vitest|jest|pytest|go (test|vet|build)|cargo (test|build|check)|eslint|lint|build|check)\\b"`.

**`verbatimOrder`**: `enabled` `false`, `maxChars` `4000`.

**`workers.review`**: `{}` (the pinned model).

The commit finish's default `ignore` gains the two `scratchGlobs` (a project without `.neo/` sees no change).

## 11. Acceptance criteria (each is one failing test first)

**Ledger and config (foundation)**
- F.1 A v18 ledger with rows migrates to 19 with the same row counts and a `.bak-v18`; every new column reads
  NULL; reopening runs nothing. The v18 test pins its list to `version <= 18` (two calls).
- F.2 `setOrderEnd` after `recordOutcome` keeps both; a second `recordOutcome` is never made after it in dispatch.
- F.3 `readVerifyCfg(undefined)` equals the §10 defaults; a bad mode, a negative retry count, a relative
  `worktreeRoot`, a bad glob, a non-object `projects` entry each keep their default; `verifyModeFor` takes the
  project's mode over the global one. `workers.review` exists. `noProgress`/`verbatimOrder` defaults hold.
- F.4 `assignVerdict` matches every row of §4.1 (table-driven); `todoEndFor` matches §5 rows 2–8.

**1.1 `report` tool**
- 1.1.1 A minimal valid `ready` claim normalizes with `[]` arrays and `ref: null`.
- 1.1.2 Missing status, `ready|blocked`, `ready, blocked` and `done` are each rejected.
- 1.1.3 `TBD`, `N/A`, `<pr>`, `pending`, `0`, `#0`, `12a` are rejected as `ref.pr`; `12`, `#12` and a GitHub PR URL
  pass; a commit that is not 7–40 hex is rejected.
- 1.1.4 An empty or 241-char summary and each over-cap array are rejected; all problems come back together.
- 1.1.5 `no_change_needed` without evidence is rejected, with evidence it passes.
- 1.1.6 `handback` without a reason is rejected; a `handback.reason` on a `ready` claim is rejected.
- 1.1.7 The tool is attached for a dispatch run with a hub and `mode ≠ off`; it is absent with mode `off`, with
  no hub, on `ingressToolDeps` deps, on `CUSTOMER_CHAT`, on the consult profile and on pipeline project sessions.
- 1.1.8 A valid call records one `claim_recorded` event for the run's order; `latestClaim` returns it; a second
  call replaces it and both events stay; an invalid call records nothing and returns `isError` listing problems;
  an unknown `ref.commit` is a problem.
- 1.1.9 The reply to a `ready` claim names HEAD's short sha and the frozen check names.

**1.2 Frozen verification policy** (review focus 1)
- 1.2.1 `parseChecksFile` accepts the §3.3 example and rejects bad JSON, `version: 2`, no checks, a duplicate
  name, a bad name, an empty `run`, a timeout out of range.
- 1.2.2 An uncommitted edit of `.neo/checks.json` does not change `resolvePolicy(folder, base_sha)`.
- 1.2.3 `run: "test"` with `scripts.test = "bun test"` resolves to `["sh","-c","bun test"]`, alias `test`; a
  missing script → invalid naming it.
- 1.2.4 No `.neo/checks.json` → `none` → a `ready` claim is `blocked` "no checks declared", never `ready`.
- 1.2.5 `policyHash` ignores key order and changes with a command, a policy file's content or a `dependsOn` entry.
- 1.2.6 `freezePolicy` follows every row of the §3.3 table, and a second freeze reconciles the same item (one
  row, refreshed facts).
- 1.2.7 Review focus 1: during the run a worker changes `.neo/checks.json`, `package.json` `scripts.test` and
  `bunfig.toml` and commits. The verification runs the frozen commands, writes the frozen `bunfig.toml` into the
  worktree, and lints `policy_changed` three times. The next dispatch still freezes the old policy; after
  `acceptPolicy` the one after that freezes the new one.
- 1.2.8 A policy file over `policyFileMaxBytes` makes the policy invalid.
- 1.2.9 With `mode ≠ off` the order row gets `work_kind`, `base_sha`, `policy_hash`, `verify_mode`; with `off`
  only `todo_id`.

**1.3 Claim stored, verdict assigned** (review focus 2 and 3)
- 1.3.1 Enforce: a settle with no claim sends `REPORT_FINISH` exactly once into the same session; a later claim
  leads to a verification; no second ask in the run.
- 1.3.2 Enforce: still no claim → verdict `unreported`; the operator line and the dispatcher report both say
  "unreported"; the todo is `failed` with `verdict:unreported`. Observe: same verdict, todo as today, one 🔎 line.
- 1.3.3 `ready` + an uncommitted file after the commit finish → `blocked` "uncommitted changes"; the line says
  "(claimed ready)".
- 1.3.4 A `failed` claim with passing checks → verdict `failed`, and no verification runs.
- 1.3.5 The outcome row holds the claim JSON, verdict, reason, head sha, verification id and tokens; the
  `dispatch_end` event data has `verdict` and `claim` (status).
- 1.3.6 No verdict for: a checkpoint handoff, a run held at its plan, a run that ended with its own open
  decision, a delivered brief, a Codex read-only lane; no report finish is sent to any of them.
- 1.3.7 Enforce: a stall-aborted run keeps failure `stall` (the todo goes to `retry`) and records `unreported`.

**1.4 Clean-checkout verification**
- 1.4.1 Checks run in a detached worktree at the head sha under `worktreeRoot`, never in the run folder; the
  worktree is gone afterwards — also after a check timeout, an abort and an internal throw.
- 1.4.2 A hanging check ends at its timeout (`timedOut`, result `fail`); output over the cap keeps the runner's
  marker in the excerpt; the env has `CI=1`, `NEO_VERIFY=1`, `node_modules/.bin` first on `PATH`, no engine key.
- 1.4.3 A failing setup command → `fail` "setup failed: install"; no check runs.
- 1.4.4 Enforce: a failing check → `failureBrief` follow-up (attempt 1 of 2, then 2 of 2) into the same session,
  then verdict `failed`; three verification rows, each with its own head.
- 1.4.5 Each row carries head sha, base sha, policy hash and env id; each item its command, exit, duration and
  excerpt (head 1/4 + tail 3/4).
- 1.4.6 The env id is stable for the same host and probes and changes when a probe's output changes.
- 1.4.7 A worktree that cannot be made, a git failure or a spawn error → `unavailable` → verdict `blocked`;
  enforce: todo `failed` `verify_unavailable` + a `verify_unavailable` item with `reverify`. Never `pass`.
- 1.4.8 HEAD moves during the verification → one more at the new HEAD; moves again → `stale` (enforce: item
  `verdict_stale`).
- 1.4.9 With `maxConcurrent: 1`, a second verification waits; its run shows "verifying: waiting for a slot" and
  is not aborted by the stall clock (fake clock past `dispatchStallMs`).
- 1.4.10 Boot: worktrees under `worktreeRoot` are force-removed; an order with `verify_started` and no
  `dispatch_end` → enforce: the todo becomes `failed` `verify_unavailable` with a reverify item, not `retry`.

**1.5 Verification profiles**
- 1.5.1 `requiredEvidence` matches §4.2 for every kind at quick, standard and big, and for `no_change_needed`.
- 1.5.2 Declared `docs` + a touched `src/x.ts` (standard) → checks + review; declared `feature` + a path under
  `paths.ui` → + captures; declared `ui` with only docs touched still needs captures (a kind only adds).
- 1.5.3 A `ui` claim without an `ar` `after`, without a `before`, or with an `ar` capture marked `ltr` → `blocked`
  "missing evidence: captures …"; more console errors after than before → `fail`.
- 1.5.4 `migration` without `claim.migration.compat` → `blocked`; without a `migration` group → `blocked`.
- 1.5.5 `contract` without a `contract` group → `blocked`.
- 1.5.6 `workKind` is stored on the todo (default `feature`) and the order; `read-only`/`ops`/`test` lanes are
  `investigate`; an empty diff with an `investigate` claim `ready` → verdict `ready` with no check run.
- 1.5.7 Captures are copied to the evidence store with their sha256 and the inbox folder is deleted; a non-image
  file or an over-size file → `blocked` with the reason.

**1.6 Stop hook**
- 1.6.1 Off by default: `sdkOptions.hooks` has no `Stop` entry.
- 1.6.2 On (enforce, Claude): a failing verification returns `{ decision: "block", reason }` with the failure
  brief; a pass returns `{}`; `background_tasks` not empty → `{}` without verifying; no success claim → `{}`.
- 1.6.3 After `maxContinues` blocks it returns `{}`; the settle verification then decides with no follow-up →
  `failed`.
- 1.6.4 An internal error returns `{}`, records `stop_hook_error`, and the settle verification fails closed.
- 1.6.5 The settle verification reuses the Stop verification when head, tree, policy hash and env id are
  unchanged (one row, not two).
- 1.6.6 Codex: never attached; one `stop_hook_unavailable` event per run when it is on.
- 1.6.7 The hook's `timeout` is `ceil(totalTimeoutMs / 1000) + 60`.

**1.7 Diff lint**
- 1.7.1 A deleted `tests/a.test.ts` → `test_file_deleted`.
- 1.7.2 Removed `expect(` lines without added ones → `assertion_deleted`; an added test case → nothing; a moved
  block → nothing.
- 1.7.3 An added `.only(`, `.skip(`, `xit(`, `t.Skip(` → `skip_or_only_added`.
- 1.7.4 `--no-verify` added in a script → `no_verify_added`; in a `.md` → nothing.
- 1.7.5 `@ts-ignore` added in `src/` → `type_ignore_added`; in a test file → nothing.
- 1.7.6 A `package.json` `scripts.test` change → `policy_changed`.
- 1.7.7 No findings → `lintLine` is undefined and the result line has no `lint:` part; findings never change
  the verdict.
- 1.7.8 A head that does not contain base → `history_rewritten`.

**1.8 Fresh-context reviewer**
- 1.8.1 The reviewer run has no resume, cwd = the verification worktree, worker path `review`, the §3.8
  disallowed list, `settingSources: []`, and its only `neo` tool is `review`.
- 1.8.2 Its prompt holds the brief, the claim, the capped diff, evidence names/results, lint findings and
  signals; no private excerpt, no session id, no transcript text.
- 1.8.3 The rubric says to skip style; more than `maxDeficiencies` are cut; only `blocker` and `major` pass the
  schema.
- 1.8.4 No `review` call twice → `blocked` "review missing".
- 1.8.5 Deficiencies → `fail`; the follow-up lists them; after the retries → `failed` "review: N deficiencies".
- 1.8.6 `no_change_needed` + no deficiency → verdict `no_change_needed`; + a deficiency → `failed`.
- 1.8.7 A `docs` order and a quick `feature` never start a reviewer; the reviewer's tokens are on the
  verification row and in §6.9.
- 1.8.8 Signals come from `scanPath file <worktree> <files>` through `runCommand`; no report → "signals
  unavailable".
- 1.8.9 No reviewer when a check failed.

**1.9 Acceptance items**
- 1.9.1 `parseAcceptance` rejects: `required-auto` without `check`, `check` on `info`, 11 items, a 301-char text,
  a program the policy does not use, a command the governor escalates (`curl`, `rm -rf x`), any auto item with no
  accepted policy.
- 1.9.2 A passing auto check writes an engine pass with the verification id; a failing one → verdict `failed`.
- 1.9.3 Enforce: `ready` + an unmet `required-human` → `awaiting-acceptance` + one `acceptance` item; **accept** →
  `done` with operator passes and `onDone` called; **reject** → `failed` `acceptance_rejected`.
- 1.9.4 `info` items never hold a todo.
- 1.9.5 No tool a worker has writes items or passes (`report` ignores unknown fields).
- 1.9.6 `awaiting-acceptance` is not busy (the next todo starts), is never pruned, is needs-you, makes its thread
  `waiting`, and renders in AR and EN.
- 1.9.7 Mode `off`: items are stored and the reply says they are not checked.

**1.10 Held-out suite**
- 1.10.1 No `heldOut: true` or no `<root>/<project>/` → no `heldout` evidence.
- 1.10.2 With both: the suite runs at base + the code-only patch + its overlay in a worktree under
  `<root>/.work/`; its evidence is private; a failing suite → `failed`; the follow-up says only "N held-out
  checks failed".
- 1.10.3 The governor denies, for dispatch, loop, consult and review paths: `Read`, `Grep`, `Glob`, `Write` and
  `Edit` under the root, and Bash `cat <root>/x`, `cd <root> && ls`, `cp <root>/x .`, `echo x > <root>/y` —
  before the safe-tool allow. A path outside the root is unaffected.
- 1.10.4 A code-only patch that does not apply → `unavailable` (never `pass`).

**1.11 No-progress detector**
- 1.11.1 The same signature 3 times (not consecutive) triggers once; another first error line counts on its
  own; a command outside `commandPattern` never counts; `enabled: false` → nothing.
- 1.11.2 A trigger runs one consult (consult profile, no resume) with the command, the line and the brief, and
  delivers the note (`steer` on Claude, `after-turn` on Codex); event `no_progress`.
- 1.11.3 With `consult: false` or a failed consult the note goes without a diagnosis.
- 1.11.4 At most `maxPerRun` notes per run.
- 1.11.5 The consult's order has the todo id and its tokens, so §6.9 counts it.
- 1.11.6 Failed verifications feed the same counter.

**1.12 Tokens per verified-solved task**
- 1.12.1 Fixture: todo A (two orders, the second `ready`, one review), B (`unreported`), C (`ready`) →
  `tokensPerSolved` = all tokens ÷ 2, `solvedOnlyTokensPerSolved` = (A + C) ÷ 2, `unreported` 1; by hand.
- 1.12.2 Retries count once; orders without a todo are outside the cohort; `claimMismatch` counts ready claims
  with another verdict.
- 1.12.3 `/usage` shows one line per project with verification on; `tools/metrics-snapshot.ts --json` has the
  same numbers.

**Re-verify and commands (§7.4)**
- C.1 `/verify <todo>` on a `failed` `verify_unavailable` todo verifies the current HEAD without starting a worker
  and moves the todo per §5 (enforce); a running todo, or one whose last order has no success claim, is refused
  with the reason.
- C.2 The `todo verify` action and the `reverify` tap call the same `TodoQueue.reverify`.
- C.3 `/verify policy <project>` prints the resolved policy, the accepted hash and the diff, and raises or refreshes
  the `policy_changed` item; accepting it makes the next dispatch freeze the new policy.

**1.13 Verbatim order and recovery**
- 1.13.1 On: a dispatch whose cause is the operator's Telegram message gets the verbatim section after the brief
  and before the verification section; long text is cut with the marker; the recorded order task equals what
  the worker got.
- 1.13.2 No section for an engine-caused todo, a `CUSTOMER_CHAT` dispatch, a delivered brief, or `enabled: false`.
- 1.13.3 `stripEngineBlocks` removes both sections.
- 1.13.4 `retryBrief` names GitHub, keeps `RETRY_PREAMBLE_MARK` first, and adds the `unreported` sentence only
  when the last failure was `verdict:unreported`.
- 1.13.5 The preamble ceiling tests pass unchanged.

## 12. Edge cases

1. **A worker calls `report` and keeps working.** The latest claim stands; the verification checks HEAD at
   settle, not `ref.commit`; the line notes a different `ref.commit`.
2. **A worker reports twice with different statuses.** The latest wins; every claim is an event.
3. **A follow-up arrives while the settle verification runs.** Its result is recorded but not acted on; the next
   settle verifies again.
4. **A worker rewrites history (rebase, reset).** Diff and lint use the merge-base; `history_rewritten` is a
   finding; the checks still run at head.
5. **A worker switches branches.** HEAD at settle is what is verified; the base is the dispatch start's HEAD.
6. **A binary file or a rename between test and code paths.** `git diff --binary` and pathspec exclusion; a
   patch git cannot apply → `unavailable`, never a guess.
7. **Output larger than the runner's cap.** The runner keeps the head; the excerpt shows the marker; the result
   uses the exit code only.
8. **A check prints a secret.** The scrubbed env holds no engine key; excerpts are capped. A project secret a
   check prints itself is the project's leak; the excerpt is stored in the ledger like any worker output.
9. **Disk.** One worktree per verification, force-removed in `finally` and at boot; `maxConcurrent` bounds load;
   the disk guard (ADR-0068) covers `/tmp`.
10. **Docker checks.** A compose project name is derived from the worktree folder, so a verification's
    containers do not collide with the worker's. Docker not running → the check fails or the probe errors: the
    reason says so.
11. **The engine reloads during a verification.** The worktree is swept at boot; enforce turns the todo into
    `failed` `verify_unavailable` with a reverify item (1.4.10).
12. **The operator accepts a new policy during a run.** The run keeps its frozen policy; a reverify uses the new
    one.
13. **A project with no accepted policy in enforce.** Every success claim is `blocked` "policy not accepted"; the
    `policy_changed` item is the way out.
14. **A side lane of kind `code`.** Verified in its own detached worktree at the side branch's head; the lane's
    own worktree is removed by the lane end as today.
15. **A todo moved up to big that ends in plan first** (ADR-0072 requeue): the queue re-queues it before it reads
    a verdict; at most one wasted verification.
16. **Acceptance item check that needs a service.** It runs with the policy's programs only; anything the
    governor escalates is refused when the todo is made.
17. **`no_change_needed` with commits.** Allowed: the diff is reviewed like any diff; the reviewer must agree no
    production change was needed.
18. **Codex worker.** `report` reaches it through the MCP bridge; no Stop hook; follow-ups are `after-turn`; the
    reviewer runs on the configured own-work SDK with the read-only deny list.
19. **Interactive vs background.** The reviewer and the diagnosis consult run in the dispatch's work class; a
    background one held by the interactive reserve → `unavailable` (enforce: reverify item), never a silent pass.
20. **The verification itself is slow.** Per-check and total budgets; budget overrun → remaining checks
    "skipped", result `fail` if any ran check failed, else `blocked` "verification budget exceeded".
21. **A held-out suite that reads the project's fixtures.** It runs at base + the code-only patch, so the worker's
    test-file changes do not reach it.
22. **Evidence inbox left behind** (no verification reached). The git producer's `dirty` item names it, as for any
    leftover file.
23. **Two projects share one repository** (worktrees): the per-repository slot serializes their verifications.
24. **Observe verification fails after the next todo already moved HEAD.** It verifies its recorded head sha in a
    detached worktree, so later commits do not matter; observe never reports `stale`.

## 13. Rollout order (after the operator's restart makes the build live)

1. Restart with everything off: v19 migrates; nothing visible changes (`/gated` names ADR-0085).
2. Neo itself: commit `.neo/checks.json` (typecheck + tests), set `verify.projects.neo.mode = "observe"`, run
   `/verify policy neo`, tap **accept**. Watch 🔎 lines, `/usage` and the metrics snapshot for a week.
3. Turn on `noProgress` and `verbatimOrder` (independent, cheap).
4. Move Neo to `enforce`; later turn its `stopHook` on if the retry loop proves useful.
5. Per project, in the operator's order: write and accept its policy, observe, then enforce. Add a held-out
   suite only where it pays.

## 14. Parallel build groups (file ownership; details in the plan)

- **F (sequential):** F1 `verdict.ts` (+ the `TodoEnd.verdict` field) → F2 ledger v19 → F3 config (F3 may run
  beside F2).
- **P (parallel after F; disjoint files):** `report-tool.ts` · `verify-policy.ts` · `verify-profile.ts` ·
  `diff-lint.ts` · `acceptance.ts` · `lane-worktree.ts` extension · `governor.ts` held-out fence · `brief-sections.ts`
  + `history/extract.ts` + `todo-retry.ts` · `review.ts` · `verify-metrics.ts`.
- **G (sequential):** `verify.ts` core → `verify.ts` producers + `verify-hub.ts`.
- **W (T17 first, then two lanes that share no file):** lane α (`dispatch.ts`, `session-runner.ts`,
  `verify-finish.ts`, `dispatch-report.ts`, `consult.ts`, `ingress.ts`, `pipeline.ts`, `daemon.ts`): tools and
  `report` → the verify finish and the Stop hook mechanism → dispatch wiring (with the verbatim section) →
  no-progress. Lane β (`todo-queue.ts`, `attention-actions.ts`, `attention-explain.ts`, `needs-you.ts`,
  `thread-state.ts`, `trace.ts`, `dashboard.ts`, the catalogues, `commands.ts`, the metrics tool): the todo end →
  the operator surfaces → re-verify, `/verify`, `/usage`. Lane β reaches the hub only through the todo queue's
  launcher deps, so it changes no frontend wiring.
- **D:** docs, the company's rules, the end-to-end check and the final review (§17 T25).

## 15. Out of scope (later phases)

Reproduction gate and `cause` (W2); engine-made UI captures (a later W1 follow-up: the engine would drive the
shared browser against a dev URL); window-share accounting (W4.1 may replace the token source of §6.9 behind
`verifiedStats`); `ready` checks before a deploy (W5); contract checks against a deployed version (W6.4);
verification of the operator's own project sessions (pipeline path).

## 16. Files

New: `src/engine/verdict.ts`, `report-tool.ts`, `verify-cfg.ts`, `verify-policy.ts`, `verify-profile.ts`,
`diff-lint.ts`, `acceptance.ts`, `brief-sections.ts`, `review.ts`, `verify.ts`, `verify-finish.ts`,
`verify-hub.ts`, `verify-metrics.ts`; tests for each. Changed: `ledger-migrations.ts`, `ledger.ts`, `config.ts`,
`dispatch.ts`, `dispatch-report.ts`, `session-runner.ts`, `todo-queue.ts`, `todo-retry.ts`, `lane-worktree.ts`,
`governor.ts`, `consult.ts`, `ingress.ts`, `pipeline.ts`, `daemon.ts`, `commands.ts`, `attention-actions.ts`,
`attention-explain.ts`, `needs-you.ts`, `thread-state.ts` (+ its facts in `trace.ts`), `dashboard.ts`,
`history/extract.ts`, `commit-finish.ts` (default ignore), the console catalogues (`locales/en|ar/console.json`)
and renderers, `tools/metrics-snapshot.ts`, `docs/CONFIG.md`, `docs/metrics.md`, `docs/HISTORY.md`,
`/home/neo/agent/CLAUDE.md` (untracked: the chief of staff's work-kind and acceptance rules).

## 17. Build tasks (tick when done)

In build order. The brief of each task is in `docs/superpowers/plans/2026-11-06-wcca-w1.md`. The P tasks run in
parallel after F. After T17, lane α (T18–T21) and lane β (T22–T24) run side by side; they share no file. Each task
is test-first and is committed with its box ticked here.

- [x] T1 (F) Domain core: claim, verdict, evidence types and the verdict table — files: `src/engine/verdict.ts`, `src/engine/dispatch.ts` (`TodoEnd.verdict` only); tests: `tests/verdict.test.ts` (F.4)
- [x] T2 (F) Ledger v19 and its methods — files: `src/engine/ledger-migrations.ts`, `src/engine/ledger.ts`; tests: `tests/ledger-migrations.test.ts` (v18 test pinned), `tests/ledger-verification.test.ts` (F.1, F.2)
- [x] T3 (F) Config: `verify`, `noProgress`, `verbatimOrder`, `workers.review` — files: `src/engine/verify-cfg.ts`, `src/config.ts`, `src/engine/commit-finish.ts`, `docs/CONFIG.md`; tests: `tests/verify-cfg.test.ts`, `tests/config.test.ts` (F.3)

**Checkpoint:** tsc + tests green, commit

- [x] T4 (P) The `report` claim schema and normaliser — files: `src/engine/report-tool.ts`; tests: `tests/report-tool.test.ts` (1.1.1–1.1.6, 1.1.9)
- [x] T5 (P) Verification policy: read at a commit, aliases frozen, accepted before use — files: `src/engine/verify-policy.ts`; tests: `tests/verify-policy.test.ts` (1.2.1–1.2.3, 1.2.5, 1.2.6, 1.2.8)
- [x] T6 (P) Verification profiles by work kind — files: `src/engine/verify-profile.ts`; tests: `tests/verify-profile.test.ts` (1.5.1, 1.5.2)
- [x] T7 (P) Diff lint — files: `src/engine/diff-lint.ts`; tests: `tests/diff-lint.test.ts` (1.7.1–1.7.8)
- [x] T8 (P) Acceptance items with governor-checked auto checks — files: `src/engine/acceptance.ts`; tests: `tests/acceptance.test.ts` (1.9.1, 1.9.4)
- [x] T9 (P) Detached verification worktrees, force-removed — files: `src/engine/lane-worktree.ts`; tests: `tests/lane-worktree.test.ts` (parts of 1.4.1, 1.4.10)
- [x] T10 (P) Held-out read fence in the governor — files: `src/engine/governor.ts`; tests: `tests/governor-heldout.test.ts` (1.10.3)
- [x] T11 (P) Brief sections, history stripping, recovery note — files: `src/engine/brief-sections.ts`, `src/engine/history/extract.ts`, `src/engine/todo-retry.ts` (+ its one caller line); tests: `tests/brief-sections.test.ts`, the history-extract and todo-retry tests, the unchanged ceiling tests (1.13.3–1.13.5)
- [x] T12 (P) Fresh-context reviewer — files: `src/engine/review.ts`; tests: `tests/review.test.ts` (1.8.1–1.8.4)
- [x] T13 (P) Tokens per verified-solved task — files: `src/engine/verify-metrics.ts`; tests: `tests/verify-metrics.test.ts` (1.12.1, 1.12.2)

**Checkpoint:** tsc + tests green, commit

- [x] T14 (G) Verification core: worktree, frozen files, checks, evidence, cleanup — files: `src/engine/verify.ts`; tests: `tests/verify.test.ts` (1.2.4, 1.2.7, 1.4.1–1.4.3, 1.4.5–1.4.7, 1.4.9, 1.5.6, 1.7.7)
- [ ] T15 (G) Evidence producers: acceptance, held-out, captures, migration, contract, signals, review — files: `src/engine/verify.ts`; tests: `tests/verify-producers.test.ts` (1.5.3–1.5.5, 1.5.7, 1.8.5–1.8.7, 1.8.9, 1.9.2, 1.10.1, 1.10.2, 1.10.4)
- [ ] T16 (G) The verify hub and `freezeAndReconcile` — files: `src/engine/verify-hub.ts`; tests: `tests/verify-hub.test.ts` (1.2.6, 1.2.7, 1.8.8)

**Checkpoint:** tsc + tests green, commit

- [x] T17 (W) Todos carry work kind and acceptance; `TodoQueue.reverify` placeholder — files: `src/engine/todo-queue.ts`, `src/engine/dispatch.ts` (options type only); tests: the todo-queue tests (1.5.6)
- [ ] T18 (W-α) `report` tool, work kind and acceptance on the company tools, hub wiring — files: `src/engine/dispatch.ts`, `src/engine/ingress.ts`, `src/engine/pipeline.ts`, `src/daemon.ts`; tests: `tests/report-wiring.test.ts`, the dispatch/todo tool tests (1.1.7, 1.1.8, 1.9.1, 1.9.5, 1.9.7)
- [ ] T19 (W-α) Verify finish and the Stop hook mechanism — files: `src/engine/verify-finish.ts`, `src/engine/session-runner.ts`; tests: `tests/verify-finish.test.ts`, `tests/session-runner.test.ts` (1.6.2–1.6.5, 1.6.7)
- [ ] T20 (W-α) Dispatch: start facts, sections, settle sequence, end and observe — files: `src/engine/dispatch.ts`; tests: `tests/dispatch-verify.test.ts` (1.2.9, 1.3.1–1.3.7, 1.4.4, 1.4.8, 1.6.1, 1.6.6, 1.13.1, 1.13.2, F.2)
- [ ] T21 (W-α) No-progress detector — files: `src/engine/dispatch-report.ts`, `src/engine/consult.ts`, `src/engine/dispatch.ts`; tests: `tests/no-progress.test.ts` (1.11.1–1.11.6)

**Checkpoint (lane α):** tsc + tests green, commit

- [ ] T22 (W-β) The todo end in enforce mode, `awaiting-acceptance`, boot recovery — files: `src/engine/todo-queue.ts`; tests: `tests/todo-verify.test.ts` (1.3.2, 1.3.7, 1.4.7, 1.4.10, 1.9.3, 1.9.4, 1.9.6)
- [ ] T23 (W-β) Operator surfaces: taps, explanations, needs-you, thread state, dashboard, AR+EN catalogues — files: `src/engine/attention-actions.ts`, `src/engine/attention-explain.ts`, `src/engine/needs-you.ts`, `src/engine/thread-state.ts`, `src/engine/trace.ts`, `src/engine/dashboard.ts`, the console renderer, `src/frontends/web/locales/{en,ar}/console.json`; tests: the attention, needs-you, thread-state and dashboard tests (1.9.6, the tap half of 1.2.7)
- [ ] T24 (W-β) Re-verify, `/verify`, `/verify policy`, `/usage`, the metrics tool — files: `src/engine/todo-queue.ts` (`reverify`), `src/engine/verify-hub.ts` (`reverify`), `src/engine/commands.ts`, `src/engine/dashboard.ts`, `tools/metrics-snapshot.ts`, `docs/metrics.md`; tests: the hub, commands and metrics-snapshot tests (C.1–C.3, 1.12.3)

**Checkpoint (lane β):** tsc + tests green, commit

- [ ] T25 (D) Docs, the company's rules, end-to-end check, final planner review — files: `docs/CONFIG.md`, `docs/HISTORY.md`, `docs/metrics.md`, `/home/neo/agent/CLAUDE.md` (untracked); tests: the full suite, the review findings fixed test-first

**Checkpoint (final):** tsc + tests green, commit; report "built on `dev`, not live" (ADR-0054); the restart and any
push or merge wait for the operator's fresh approval (ADR-0081).
