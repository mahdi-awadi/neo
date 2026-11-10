# W7 "Index the why" — design spec (ADR-0099, ADR-0100)

**Source:** the approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W7, tasks 7.1–7.3,
7.6, 7.7; review focus 9 belongs to 7.5), narrowed by the operator-approved roadmap
`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` §3.1–3.2 and §4 step 23, and roadmap decision 9
(`docs/HISTORY.md`, "2026-11-06 — roadmap decisions"). **ADRs:**
`docs/adr/0099-the-why-is-indexed-in-the-task-history-with-provenance-and-each-commit-is-linked-to-its-run.md` and
`docs/adr/0100-auto-memory-is-the-one-project-memory-and-a-repeated-correction-becomes-a-proposed-rule.md` (both
proposed). **Plan:** none; built from spec §23 (no separate plan file). **Terms:** §21 lists the new and changed terms
for `CONTEXT.md` (the build adds them; this spec does not edit `CONTEXT.md`).

**In scope:** 7.1 commit trailers, 7.2 new history sources, 7.3 provenance on hits, 7.6 `/memory` and typed
corrections, 7.7 corrections → checks, and decision 9 (auto-memory is the one project memory; Neo memory Phase 2 is
retired, its recall and dream budgets re-pointed). It folds in `2026-07-23-memory-phase2.md` (built, off) and
`2026-10-06-one-project-memory.md` (step 1 built; steps 2–5 here).

**Out of scope:** 7.4 (a per-project code index) is **cut**: codebase-memory and grep cover it, and ADR-0067 refused a
second search store. 7.5 (protected instruction files) is designed on its own as **ADR-0094**; §9.9 states the
contract this spec needs from it.

**Builds after:** W0 (`runCommand`), W1 (claim, verdict, `verify()`, profiles, ledger v19), W2 (`incidents`, `causes`,
loop gates and the fire controller, ledger v20), and per roadmap §4 step 23 after W4, W5 and W3. It uses W5.4's
governor rules for one proposal kind only when they exist (§10.6). **Publication hold (ADR-0081):** nothing here
pushes, merges, pulls or launches CI. **Done means live (ADR-0054):** built on `dev` is not live until the operator's
reload.

## 0. Goal, and what stays the same

When it is on, a worker or the operator can ask "why is this like this?" and find the ADR, the term, the commit, the
incident, the cause record, the auto-memory note and Neo's own work that explain it, by words, by ids and (when the
embedder runs) by meaning. Each hit says where its text came from and whether it may be stale. Every commit a Neo
run makes is linked to that run by the engine, and, when the project asks for it, carries trailers that name the
work. Auto-memory is the one project memory; the operator can see it, correct it and keep it inside the part the CLI
loads. A correction that repeats becomes a proposed rule or check that the operator applies with one tap.

**Defaults.** These are on by default, because they only read, record or index: the six new history kinds (§4),
provenance (§6), `run_commits` recording (§8.1), recording of corrections (§10.1), `/memory` and `/correct` (§9), and
the memory health items (§9.6). These are off by default: trailers (`history.trailers.mode: "off"`), the
`corrections-review` loop, the follow-up correction window, and a schedule for `memory-tidy` (it runs only when the
operator asks). The retirement of Neo memory Phase 2 changes no live behaviour: it was off.

**Works keyword-only.** The embedder is down (#886). Everything in this spec answers by words and exact ids without
it, and each reply says that meaning search is off (ADR-0067 modes, unchanged).

### 0.1 Where the code disagrees with the plan's wording (re-mapped here, recorded in the ADRs)

| Plan says | The code has | This spec does |
|---|---|---|
| 7.1 "the preamble names `Neo-Trace` and `Neo-Plan`" | The preambles are at their ceiling; W1/W2 put per-order rules in a section after the brief; trailer values change per order | A per-order section after the brief (§8.3); no preamble change, no ceiling ADR |
| 7.1 "`Neo-Trace: <thread>` and `Neo-Plan: <id\|none>`" | One thread holds many orders; the todo is the operator's unit of work | Three lines: `Neo-Trace`, `Neo-Todo` (or `Neo-Order` without a todo), `Neo-Plan` (§8.2) |
| 7.1 "the gate refuses `ready` when HEAD lacks them" | A run makes several commits; verification is off for most projects | All of the run's own commits are checked; `ask` = one trailer finish, `require` = W1 evidence `trailers` (§8.4–8.5) |
| 7.1 "values come from the order, not the worker" | Nothing links a commit to its run today; W1 records a base only with verification on | The engine records each run's commits itself (`run_commits`, §8.1); trailers are the portable copy it checks |
| 7.2 sources `incident`, `adr`, `commit`, `context` | `causes` hold the why of each bug fix (W2 keeps them "for W7"); auto-memory replaces Neo memory's recall | Kinds `incident`, `cause`, `commit`, `adr`, `term` (CONTEXT terms), `memory` (§4) |
| 7.2 "the change feed and the firewall apply unchanged" | The feed reads ledger tables; ADRs, terms, commits and notes live in files and git | Ledger kinds use the feed (v22 triggers); file and git kinds use a second, cursor-based **repo feed** (§5) |
| 7.3 "re-checked against the current checkout" | A search must stay fast (p95 182 ms); git calls under load are slow | Anchored at index time, re-checked when HEAD moves, read from `history.db` at query time (§6.3) |
| 7.6 "`/memory` over the auto-memory dir and Phase 2 files if kept" | Decision 9: Phase 2 is retired | `/memory` covers auto-memory only (§9.3) |
| 7.6 "a typed correction is stored as `feedback`" | Auto-memory notes have `type: feedback` | `/correct` writes a feedback note, an index line, a remembered entry and a correction row (§9.5) |
| 7.7 "the dream loop proposes … as a decision card" | The dream loop is retired; an engine-raised accept/reject with an exact hash is W1's attention pattern (`policy_changed`) | A gated built-in loop `corrections-review`; each proposal is an attention item with Apply/Reject (§10) |
| 7.7 "`correction` events" | `events` is pruned at 50,000 rows; W2 moved causes to their own table for the same reason | A `corrections` table (ledger v22), plus a small event per row (§10.1) |
| 7.7 "a `.claude/rules/*.md` line" | `.claude/**` becomes protected (ADR-0094) | Applied by an operator-caused todo through ADR-0094's approved route (§10.6, §9.9) |

## 1. Vocabulary

Terms used as `CONTEXT.md` defines them: Task history, History entry, Archived entry, Remembered entry, Forget,
Change feed, Hybrid search, Keyword-only mode, Model tag, Auto-memory, Neo memory (now retired), Project docs, Thread,
Message ref, Cause, Trace, Attention item, Needs you, Housekeeping, Order, Todo, Dispatch, Commit finish, Report
finish, Claim, Verdict, Verification, Verification policy, Evidence, Incident, Cause record, Loop gate, Observe mode
for loops, Bounded command, Tainted brief. New terms (§21): Repo feed, Repo source, Provenance, Stale reference, Run
commits, Neo trailers, Trailer finish, Correction, Typed correction, Proposal, Memory tidy, Load limit, Embed priority.

## 2. Switches

| Switch | Default | When on |
|---|---|---|
| `history.sources.kinds` | every kind, the six new ones included | the indexer keeps those kinds (ADR-0067's switch, unchanged meaning) |
| `history.repos.enabled` | `true` | the repo feed reads commits, ADRs, terms and auto-memory notes of the tracked repositories |
| `history.provenance.enabled` | `true` | code references are anchored and re-checked; hits carry stale references |
| `history.runCommits.enabled` | `true` | each run's commits are recorded in `run_commits` |
| `history.trailers.mode` (+ `projects.<name>`) | `"off"` | `ask`: section + trailer finish; `require`: + W1 evidence `trailers` |
| `autoMemory.health` | `true` | the near/over load limit attention items |
| `autoMemory.tidy.cron` | `""` | a schedule for `memory-tidy` (else only `/memory tidy` and the item's tap) |
| `corrections.record` | `true` | corrections are recorded |
| `corrections.followUpWindowMs` | `0` | a message soon after a project's result is a `follow_up` correction |
| loop `corrections-review` | disabled | `/loop corrections-review on` |

## 3. The seams

Each new module has one small interface. Pure cores parse, decide and validate; thin I/O modules read git and files
through the existing bounded readers; the indexer, dispatch, the pipeline, commands, attention and loops gain calls,
not logic.

### 3.1 `src/engine/history/repo-parse.ts` — pure parsers

```ts
export type AdrStatus = "accepted" | "proposed" | "superseded" | "deprecated" | "rejected" | "unknown";
export interface ParsedAdr { title: string; number?: string /* 4 digits */; status: AdrStatus; supersededBy: string[]; supersedes: string[] }
export function parseAdr(path: string, text: string): ParsedAdr;                       // §4.4
export interface ParsedTerm { term: string; qualifier?: string; slug: string; section?: string; text: string; line: number }
export function parseTerms(path: string, text: string): ParsedTerm[];                  // §4.5
export interface ParsedCommit {
  sha: string; at: number; author: string; parents: string[]; subject: string; body: string; files: string[];
  trailers: TrailerValues; // §8.2
}
export const COMMIT_LOG_FORMAT: string;                                                   // the one git --format string
export function parseCommitLog(out: string): ParsedCommit[];                             // records split by \x1e
export interface ParsedNote { name?: string; description?: string; type: string; modified?: number; body: string }
export function parseMemoryNote(file: string, text: string): ParsedNote;                 // §4.6
```

### 3.2 `src/engine/history/repo-feed.ts` — the repo feed (I/O)

```ts
export interface RepoTarget { project: string; folder: string /* the repository's main folder */; memoryDir?: string }
export interface RepoFeedDeps {
  read: GitRead;                                   // createGitRead({ timeoutMs: cfg.repos.gitTimeoutMs })
  targets(): Promise<RepoTarget[]>;                // repoTargets() (producers/scan.ts): trackedRepos + include/exclude + autoMemoryDir
  ledger: Pick<Ledger, "runCommitsOf" | "historyRows">;
  fs: NoteFs;                                      // list/stat/read of an auto-memory folder (memory-dir.ts)
  store: HistoryStore; cfg: HistoryCfg; now(): number;
}
export type RepoOp =
  | { op: "put"; source: SourceExtract }
  | { op: "gone"; refs: string[] }                 // archived (ADR-0067 §4.4), never deleted
  | { op: "relink"; ref: string; meta: Partial<SourceMeta> };
export interface HeadMove { project: string; from?: string; to: string; changed: Array<{ path: string; status: "A" | "M" | "D" | "R"; newPath?: string }> }
export interface RepoBatch {
  ops: RepoOp[];
  /** Cursor writes; the indexer runs it inside the transaction of the batch's last slice. */
  commit(store: HistoryStore): void;
  moves: HeadMove[];                               // for the provenance re-check (§6.3)
  backlog: number;                                 // repo items still waiting (pending shas, changed files)
  report: { scanned: number; failed: number; items: number };
}
export interface RepoFeed { next(now: number, budget: number): Promise<RepoBatch> }  // never throws
export function createRepoFeed(d: RepoFeedDeps): RepoFeed;
```

### 3.3 `src/engine/history/code-refs.ts` and `provenance.ts`

```ts
// code-refs.ts (pure)
export interface CodeRef { project: string; path: string; from: number; to: number } // 0/0 = the whole file
export function findCodeRefs(text: string, ownProject: string | undefined, workRoot: string): CodeRef[];
export type RefState = "ok" | "changed" | "moved" | "gone" | "unknown";
export function lineWindowState(atAnchor: string[] | undefined, atHead: string[] | undefined, from: number, to: number):
  { state: RefState; nowFrom?: number; nowTo?: number };

// provenance.ts
export interface Provenance {
  origin: "ledger" | "repo" | "memory" | "remembered";
  file?: string; readAt?: string; changedIn?: string; indexedAt: number;
  adr?: { number?: string; status: AdrStatus; supersededBy: string[]; mentionedBy: string[] };
  link?: CommitLink; unreachable?: boolean; noteType?: string;
  stale: StaleRef[];
}
export interface CommitLink { via: "trailer" | "run" | "both"; agree: boolean; thread?: number; todo?: number; order?: string; plan?: number | null }
export interface StaleRef { path: string; from?: number; to?: number; state: "changed" | "moved" | "gone"; nowPath?: string; nowFrom?: number; nowTo?: number; head: string }
export function createPathChecker(d: { read: GitRead; store: HistoryStore; cfg: HistoryCfg }): {
  /** Anchor pending rows and re-check rows whose paths a HEAD move touched; bounded by checksPerPass. */
  step(moves: HeadMove[], now: number): Promise<{ checked: number; stale: number; backlog: number }>;
};
export function provenanceOf(src: SourceRow, rows: SourcePathRow[], inbound: Map<string, string[]>): Provenance; // pure
```

### 3.4 `src/engine/trailers.ts` (pure) and `src/engine/run-commits.ts` (I/O)

```ts
// trailers.ts
export const TRAILER_KEYS = { trace: "Neo-Trace", todo: "Neo-Todo", order: "Neo-Order", plan: "Neo-Plan" } as const;
export type TrailerMode = "off" | "ask" | "require";
export interface TrailerSet { trace: string /* m-ref */; todo?: number; order?: string /* 8 hex */; plan: number | "none" }
export interface TrailerValues { trace: string[]; todo: string[]; order: string[]; plan: string[] } // as git parsed them
export function trailerSetFor(o: { threadId?: number; todoId?: number; orderId: string; planId?: number }): TrailerSet;
export function trailerLines(s: TrailerSet): string[];               // ["Neo-Trace: m4f2", "Neo-Todo: 1189", "Neo-Plan: none"]
export const TRAILERS_START = "## Commit trailers (Neo)";
export const TRAILERS_END = "(end of Neo's commit trailers)";
export function trailersSection(s: TrailerSet, mode: Exclude<TrailerMode, "off">): string;
export type TrailerVerdict = "ok" | "carried" | "missing";
export function checkTrailers(commits: Array<{ sha: string; trailers: TrailerValues }>, expect: TrailerSet):
  { ok: string[]; carried: string[]; missing: string[] };
export function trailerFinishBrief(missing: string[], s: TrailerSet, startSha: string): string;

// run-commits.ts
export interface OwnCommit { sha: string; at: number; trailers: TrailerValues }
export async function ownCommits(read: GitRead, folder: string, range: { start: string; end: string; since: number; notPushed?: boolean }): Promise<OwnCommit[] | undefined>;
export function recordRunCommits(ledger: Pick<Ledger, "recordRunCommits">, rows: NewRunCommit[]): number;
```

### 3.5 `src/engine/memory-dir.ts` — the auto-memory folder (I/O behind `NoteFs`)

```ts
export function autoMemoryDir(folder: string, o: { env: Record<string, string | undefined>; home: string; gitCommonRoot(folder: string): string | undefined; settingsDir?(root: string): string | undefined }): string | undefined;
export interface MemoryNote { file: string; type: string; description?: string; modified?: number; bytes: number; linked: boolean }
export interface MemoryHealth {
  dir: string; notes: number; byType: Record<string, number>;
  index: { lines: number; bytes: number; maxLines: number; maxBytes: number; notLoadedLines: number; state: "ok" | "near" | "over" };
  dangling: string[]; unlinked: string[]; newest?: { file: string; at: number };
}
export function memoryHealth(dir: string, fs: NoteFs, limits: LoadLimit): MemoryHealth;
export function writeFeedbackNote(dir: string, fs: NoteFs, n: { text: string; at: number; thread?: string; heading: string }): { file: string; sha256: string; indexSha256: string };
export function removeNote(dir: string, fs: NoteFs, file: string, trashDir: string, at: number): { moved: string; indexSha256: string };
```

### 3.6 `src/engine/corrections.ts`, `memory-tidy.ts`, `proposals.ts`, `proposal-tools.ts`

```ts
// corrections.ts (pure)
export type CorrectionKind = "deny" | "kill" | "follow_up" | "typed";
export function correctionPattern(tool: string, input: Record<string, unknown>, folder: string): string; // §10.1
export function groupKey(c: Pick<CorrectionRow, "kind" | "project" | "tool" | "pattern">): string;
export interface ReviewGroup { key: string; project: string; rows: CorrectionRow[]; fresh: number }
export function reviewCandidates(rows: CorrectionRow[], settled: SettledGroup[], cfg: CorrectionsCfg, now: number): ReviewGroup[];
export type RuleProposalInput = { project: string; kind: "rule_line" | "check" | "policy_rule"; rule?: { file: string; text: string; paths?: string[] }; check?: { name: string; run: string[] }; policy?: { tool: string; pattern: string; effect: "ask" | "deny" }; why: string; evidence: number[] };
export function checkRuleProposal(p: RuleProposalInput, ctx: RuleCheckCtx): { ok: true; body: string; hash: string } | { ok: false; reason: string };

// memory-tidy.ts (pure validation + file layout)
export interface TidyInput { project: string; index: string; remove: string[]; rewrite: Array<{ file: string; text: string }>; why: string }
export function checkTidy(t: TidyInput, before: DirSnapshot, cfg: TidyCfg, limits: LoadLimit): { ok: true; diff: string; stats: TidyStats } | { ok: false; reason: string };

// proposals.ts (attention-backed; I/O through deps)
export function raiseRuleProposal(deps: ProposalDeps, p: RuleProposalInput, runId: number): { ok: boolean; text: string };
export function raiseTidyProposal(deps: ProposalDeps, t: TidyInput, before: DirSnapshot): { ok: boolean; text: string };
export async function applyProposal(deps: ProposalDeps, row: AttentionRow, now: number): Promise<AttentionActionResult>;
export function rejectProposal(deps: ProposalDeps, row: AttentionRow, now: number): AttentionActionResult;

// proposal-tools.ts: the two loop-only tools (zod, text in/out, never throw)
export function proposeRuleTool(deps: ProposalDeps, runId: () => number): SdkMcpToolDefinition;      // "propose_rule"
export function proposeMemoryEditTool(deps: ProposalDeps, project: () => string): SdkMcpToolDefinition; // "propose_memory_edit"
```

### 3.7 Changes to existing seams

- `TaskHistory` keeps its five methods. `TaskHistoryDeps` gains `read: GitRead` and `targets()`. `HistoryHit` gains
  `provenance: Provenance` (always set). `HistoryKind` gains `incident`, `cause`, `commit`, `adr`, `term`, `memory`.
  `SourceMeta` gains `adr`, `status`, `supersededBy`, `supersedes`, `file`, `readAt`, `changedIn`, `noteType`,
  `incident`, `cause`, `runCommits`, `link`, `unreachable`.
- `IndexReport` gains `repos: { scanned, failed, items, backlog }` and `paths: { checked, stale, backlog }`;
  `backlogDrains` counts both as local work.
- `RunHandlers.onEscalation(reason, signal, call?: { tool: string; input: Record<string, unknown> })`;
  `patientApproval(…, opts)` gains `onVerdict?(v: "allow" | "deny", by: "operator" | "timeout" | "aborted")`.
- `RequiredKind` and `EvidenceKind` gain `"trailers"`; `VerifyInput` gains `trailers?: TrailerSet`.
- `AttentionAction` gains `"apply"` and `"tidy"`.
- `commitFinishBrief(files, trailerLines?)`.
- `LoopDef` loses `dreamMemory`, gains `proposer?: "corrections" | "memory-tidy"`; `BUILTIN_GATES` loses
  `memory-scope`, gains `corrections` and `memory-tidy` (not in `CUSTOM_BUILTIN_GATES`).

## 4. The why sources

All six kinds go through ADR-0067's `made()` rules: a safe title (a secret-shaped title becomes `<kind> <id>`), the
chunk rules (secret-shaped chunks dropped, injection shapes defanged and flagged), `meta.commits` from kept text, the
hash of every field. A source shorter than `chunk.minChars` is not indexed.

| Kind | Ref | Title | `at` | Read from |
|---|---|---|---|---|
| `incident` | `inc:<id>` | the incident title (prod: §4.1) | `first_seen` | ledger `incidents` (feed) |
| `cause` | `cause:<id>` | `causeLine(c)` | `recorded_at` | ledger `causes` (feed) |
| `commit` | `commit:<project>/<sha40>` | the subject | committer time | `git log` (repo feed) |
| `adr` | `adr:<project>/<repo path>` | the first `# ` heading | the commit that added the file | `git show HEAD:<path>` (repo feed) |
| `term` | `term:<project>/<repo path>#<slug>` | the term (+ its qualifier) | the file's last change when the term last changed | `git show HEAD:<path>` (repo feed) |
| `memory` | `memory:<project>/<file>` | the note's `description`, else `name`, else its first line | the note's `modified`, else its mtime | the repository's auto-memory folder (repo feed) |

A project name has no `/` (`isProjectName`), so the project of a repo ref is the text between the first `:` and the
first `/`.

### 4.1 `incident` (ledger)

Text: the title; the excerpt; `state <state>` with the opened, fix-verified, deployed, observed and resolved dates
that are set; `fingerprint <fp>`; the linked cause's `causeLine`; `fix <sha> (order <8 hex>)`; `test <path>`;
`deployed <sha>`; `what changed <from> → <to>`; `reopened N×`. Meta: `incident`, `commits` = [fix sha, deployed sha],
`order` = the fix order, `todo` = the newest linked todo. The volatile counters (`events`, `users`, `last_seen`,
`sweep_attempts`) are never in the text, so a sighting writes no feed row (§12.2) and changes no entry.

**Production text policy (fail closed).** For `env = "prod"`, the title and the excerpt are indexed only when
`history.sources.prodIncidentText` is `true` **and** `observability.prodTelemetry` is `"redacted"` (decision 5/D4:
structured fields only, filtered at ingest). Otherwise the title is `incident #<id> (<project>, prod)` and the text
holds only the structured fields above. The firewall rule name is `prod_incident_text`; the count of entries indexed
under it goes into `history_firewall_skip`.

### 4.2 `cause` (ledger)

Text: `causeLine(c)`; for a suspected cause: file and line (and the cause project), condition, first wrong state, why
it is upstream, the distinguishing experiment, the rejected hypotheses, each observation as `<kind> <ref>: <excerpt>`;
for no defect found: its summary and observations; the status and, when supported, the verification id. Meta:
`cause`, `order`, `todo`, `commits` = [head sha], and the file:line as a code reference (§6.3). Firewall:
`anchoredVerdict({ orderId })` as for results, so a cause of a consult or customer order is excluded. A
`markCauseSupported` update writes a feed row and the entry is extracted again.

### 4.3 `commit` (repo)

Text (in this order): the subject; the body (trailers included); `commit <sha40> · <author name> · <ISO date>`;
`files: <path>, …` (every changed file; `chunk.maxPerRef` still bounds the entry). The author's e-mail is never read.
Merge commits are skipped unless `history.repos.merges` is `true`. Meta: `commits` = [sha]; `link` (§6.4); `todo`,
`order`, `thread` and `plan` from the link (so `#1189` and `m4f2` find the commit through the existing meta lookups).

### 4.4 `adr` (repo)

Files: tracked files that match `history.repos.adrGlobs` (git pathspecs `:(glob)…`, so untracked files and
`node_modules` never match), read at the main checkout's HEAD (or `history.repos.fileRefs.<project>` when set).
`parseAdr` rules, first match wins:

1. **Status:** YAML front matter `status:`; else a line in the first 40 lines that is `**Status:** <x>`,
   `**Status**: <x>`, `Status: <x>` or `* Status: <x>`; else the first non-empty line after a `## Status` heading.
   The value's first word (lower case) is the status when it is one of `accepted`, `proposed`, `superseded`,
   `deprecated`, `rejected`; else `unknown`.
2. **Superseded by:** every `superseded by (\[)?ADR[- ]?(\d{1,5})` in the status value, zero-padded to 4 digits.
3. **Supersedes (a mention, never a status):** every `supersedes (\[)?ADR[- ]?(\d{1,5})` anywhere in the file.
4. **Number:** the leading digits of the file name (`0067-…`), zero-padded to 4; absent → none.
5. **Title:** the first `# ` line; else the file name.

Text: the whole file. Meta: `adr`, `status`, `supersededBy`, `supersedes`, `file`, `readAt` (the HEAD sha),
`changedIn` (the newest commit that changed the file). Two files with one number (as with the old duplicate 0067)
are two entries; an `ADR-0067` query returns both with their paths.

### 4.5 `term` (repo)

Files: tracked files that match `history.repos.termFiles` (default `CONTEXT.md`, `**/CONTEXT.md`). `parseTerms`:

- A term starts at a line `**<term>**` + optional ` (<qualifier>)` + `:` + optional text, **at the start of a
  paragraph** (the line before is blank, a heading, or the file's start). A bold-colon line inside a definition is
  not a term (CONTEXT.md line 58 has one).
- It runs to the next term start, the next heading, or the end of the file. Its `_Avoid_:` line is part of it.
- Its section is the nearest `##`/`###` heading above. Its slug: lower case, every run of characters that is not a
  letter or digit becomes `-`, at most 80 characters; a second slug in the same file gets `-2`, then `-3`.

Text: `<term>` + qualifier, the section, the definition, the avoid list. Meta: `file`, `readAt`, `changedIn`. An
unchanged term keeps its entry and its `at` when the file changes elsewhere.

### 4.6 `memory` (auto-memory)

Folder: `autoMemoryDir(<repository main folder>)` (§9.2) for each tracked repository with `history.repos.memory`. Files:
`*.md` directly in the folder, except `MEMORY.md` (the index is not a source; §9 reports on it). A file is read only
when its real path is inside the folder and it is a regular file opened with `O_NOFOLLOW`, at most
`sources.planMaxBytes` (the plan-file rule). `parseMemoryNote` reads the front matter (`name`, `description`,
`metadata.type`, `metadata.modified`) and the body. Text: description, body. Meta: `file`, `noteType`.

**Firewall note.** Auto-memory is own-work text: a tainted brief runs with auto-memory off (ADR-0020 item 1). Its
notes are already loaded into every Claude session in that repository, so indexing them opens no new path for
customer text. The secret and injection rules apply as to every entry.

### 4.7 Results gain their run's commits

The `result` extract reads `run_commits` of its order (§8.1) and stores their shas as `meta.runCommits` (shown with
the commits). A run's commits recorded after its outcome reach the entry through the `run_commits` feed row (§5.5).

## 5. The repo feed

### 5.1 Targets

`targets()` = `repoTargets()`, a new function beside `trackedRepos()` in `producers/scan.ts`: the git producer's list
(each folder the ledger has worked in that is a repository's top folder under `workRoot`, plus Neo) filtered by
`history.repos.include` (empty = all) and `exclude`, each with its `autoMemoryDir` (the git common root comes from the
same `rev-parse` read `trackedRepos` already makes). The project is the folder's base name (as the git producer names
it). The same list feeds the memory health items (§9.6): the attention scan tick keeps the newest list for the engine
producer. A target's state lives in `repo_heads` (§13).

### 5.2 One step, in order (`next(now, budget)`; never throws; each repository is its own unit)

1. **Due repositories.** A repository is due when `now - scanned_at ≥ repos.scanEveryMs`, or it has pending work
   (`repo_walk` rows or changed files not yet read). The budget (`repos.itemsPerPass`) is shared; the oldest
   `scanned_at` goes first.
2. **Branch tips.** `git for-each-ref` on `repos.commitRefs` (default local branches). New commits:
   `git rev-list [--no-merges] <new tips> --not <old tips>` → `repo_walk` rows. A first scan lists every reachable
   commit. Commits that the old tips reached and the new tips do not (`git rev-list <old> --not <new>`, only when
   both sets exist) → `gone` ops with `unreachable` (archived; a later scan that reaches them again puts them back).
3. **Commit pages.** Up to the budget, pending shas → `git log --no-walk=unsorted --name-only
   --format=<COMMIT_LOG_FORMAT> <shas>` → `parseCommitLog` → links (§6.4, one `runCommitsOf` read per page) → `put`
   ops; the page's `repo_walk` rows are deleted in `commit()`.
4. **Files at HEAD.** When the main checkout's HEAD (or the configured file ref) differs from `files_head`:
   `git diff --name-status -M <files_head> <HEAD>` (all paths) gives the `HeadMove`; `git ls-tree -r <HEAD> --
   <pathspecs>` gives each ADR and term file's blob sha; a file whose blob differs from `repo_files.sig` is read
   (`git show <HEAD>:<path>`) and parsed; its entries are `put`; the refs it gave before and does not give now go
   `gone`; a deleted file's refs go `gone`. `changedIn` and the add date come from one `git log -1` per changed file.
5. **Auto-memory notes.** List the folder; a note whose `<size>:<mtimeMs>` differs from its `repo_files.sig` is read
   and `put`; a note that is gone goes `gone` (`fileMissing`). A missing folder is no error (no notes yet).
6. **Cursors.** `commit()` writes `repo_heads` (tips, `files_head`, `scanned_at`, `ok_at`, `fails`) and `repo_files`
   in the same transaction as the batch's last slice, so a crash never loses or repeats work.

A git read that fails or times out ends that repository's step: `fails` +1, `history_repo_error {project, step,
code}` (one per project per hour), its entries and cursors stay as they were, and the other repositories go on. A
repository folder that no longer exists is marked at the weekly check: its repo entries go `gone`.

### 5.3 The weekly check (inside ADR-0067's weekly reconcile, phase `repos`)

For each target, bounded per pass: the full `git rev-list` of `commitRefs` is compared with the stored `commit:`
refs of that project — stored and not listed → `gone` (unreachable); listed and not stored (and not tombstoned) →
`repo_walk`. Every `repo_files` signature is read again. A target that is gone archives its entries.

### 5.4 Tombstones and forget

`putSource` already refuses a tombstoned ref, so a forgotten commit, ADR, term or note never comes back from a page,
a file read or the weekly check. `FORGETTABLE` gains `^(?:inc|cause):\d+$` and
`^(?:commit|adr|term|memory):[^/\s]{1,128}/\S+$`; `line:` stays not forgettable. Forgetting a `memory:` entry removes
it from the history only (the note stays in auto-memory and keeps loading); `/memory forget` removes the note (§9.4).

### 5.5 The ledger side (change feed, v22)

The feed gains rows for `incidents`, `causes` and `run_commits` (§12.2). The indexer maps them:

| `tbl` | key | op |
|---|---|---|
| `incidents` | `id` | extract `inc:<id>` (§4.1) |
| `causes` | `id` | extract `cause:<id>` (§4.2) |
| `run_commits` | `<folder>␟<sha>` (U+001F) | `relink` `commit:<basename(folder)>/<sha>`: its link and meta are read again; the chunks are kept (no new vector) |

`incidents` and `causes` join the reconcile's table walk. When the stored list of walked tables
(`history.db` state `reconcile.tables`) lacks a table, the next pass starts a reconcile with reason `added` that walks
only the missing tables, so the upgrade backfills the existing incidents and causes without walking the old tables.

## 6. Provenance

### 6.1 Every hit carries it

| Field | Ledger kinds | `commit` | `adr`, `term` | `memory` | `remembered` |
|---|---|---|---|---|---|
| `origin` | `ledger` | `repo` | `repo` | `memory` | `remembered` |
| `file` | plan path (as today) | — | repo path | note file | — |
| `readAt` / `changedIn` | — | — | HEAD sha / last change | — | — |
| `indexedAt` | yes | yes | yes | yes | yes |
| `adr` | — | — | `adr` only | — | — |
| `link`, `unreachable` | — | yes | — | — | — |
| `noteType` | — | — | — | yes | — |
| `stale` | named code (§6.3) | never | named code | named code | named code |

`archived` keeps its meaning (the ledger row is gone); for repo and memory entries it means the file or the commit is
gone, and the hit says which.

### 6.2 ADR status

`adr.status` and `adr.supersededBy` come only from the ADR's own status line (§4.4). `adr.mentionedBy` is computed at
query time: the ADR entries of the same project whose `supersedes` names this number (one SQL query on
`history.db`). A hit says "superseded by ADR-0089" only for the first; for the second it says "ADR-0090 says it
supersedes this" and keeps the ADR's own status.

### 6.3 Stale references

**What is named.** `findCodeRefs` finds, in the text of the kinds in `history.provenance.kinds`, repo paths with an
extension and an optional `:<line>` or `:<from>-<to>`: relative paths (the entry's project) and absolute paths under
`workRoot` (their project). A candidate is kept only if the path exists in that project's repository at the anchor or
at HEAD. `maxPathsPerSource` (0 = no limit) bounds how many one entry keeps.

**Index time (in `apply()`).** The entry's candidates are written to `source_paths` as `pending`; rows it no longer
names are deleted. No git call runs inside the write transaction.

**The paths step (after the repo step, at most `checksPerPass` rows):**
1. **Anchor:** the newest first-parent commit of HEAD at or before the entry's `at` (one
   `git log --first-parent --format=%H %ct HEAD` per project and HEAD, kept for the pass). An entry older than the
   repository's first commit, or a shallow history → `anchor` NULL, state `unknown` (never shown as stale).
2. **Anchor hash:** the named lines at the anchor (`git show <anchor>:<path>`, trailing spaces trimmed), or the
   file's blob for a whole-file reference.
3. **State at HEAD** (`lineWindowState`): the file (or its rename from the `HeadMove`) is absent → `gone`; the same
   lines are at the same place → `ok`; the same block of lines is elsewhere → `moved` with `now_from`/`now_to` (and
   `now_path` after a rename); not found → `changed`; a whole-file reference → `changed` when the blob differs.
4. **Re-check:** a `HeadMove` from the repo step marks every row of that project whose path (or old path) changed as
   `pending` again; the step re-checks it at the new HEAD.

**Query time.** `provenanceOf` reads the hit's `source_paths` rows (one query for all hits) and lists every row whose
state is `changed`, `moved` or `gone` as a `StaleRef`. No git call runs during a search (AC P.5).

### 6.4 Commit links

| Trailers in the message | `run_commits` row | `link` |
|---|---|---|
| a full Neo set | none | `{ via: "trailer", agree: true }` |
| none | one row | `{ via: "run", agree: true }` |
| a full set | a row, same todo or order | `{ via: "both", agree: true }` |
| a full set | a row, another todo/order | `{ via: "both", agree: false }` (a cherry-pick or a copied trailer) |
| none or partial | none | no link |

The trailer `Neo-Trace` m-ref resolves to the thread id; `Neo-Order` (8 hex) resolves within that thread's orders.
`thread`, `todo`, `order` and `plan` are copied into the entry's meta.

### 6.5 Rendering

- **Worker tool** (`history_search`): each hit keeps its head line and its sources line, gains one provenance line
  (`adr accepted · read at 0396c63 (changed in 5542848)`, `commit · linked by trailer + run · todo #1192`,
  `memory feedback note`, `indexed 2026-11-06`), and one `⚠` line per fact a reader must weigh:
  `⚠ superseded by ADR-0089`, `⚠ ADR-0090 says it supersedes this`, `⚠ stale: src/engine/plans.ts:815-822 moved to
  840-847 since this was written`, `⚠ stale: src/x.ts was deleted`, `⚠ this commit is on no branch now`. The data
  line stays last.
- **Telegram `/find`**: the same lines, within the 4,096-character reply, numbers as LTR isolates.
- **Console History tab**: chips for the new kinds; badges `superseded`, `stale`, `on no branch`, `linked`,
  `archived`; the stale lines under the snippet. AR+EN catalogues; shas, line numbers and dates are LTR isolates.

## 7. Keyword-only, ids and embed priority

1. **Ids.** New id rules in `extract.ts`, right after the `ref` rule and before the todo rules (so `incident #12` is
   never read as todo 12): `ADR[- ]?<1–5 digits>` (any case) → kind `adr` (meta lookup `adr`, zero-padded);
   `incident #?<n>` → ref `inc:<n>`. The ref rule accepts `inc:`/`cause:` numbers and the repo ref grammar (trailing
   `.,;:)]` trimmed). `refsByMeta` accepts the field `adr`. A full or
   short sha already finds a commit entry (its text holds the full sha). `Neo-Todo: 1189` already reads as todo 1189.
2. **Embed priority.** `textsWithoutVector` orders the waiting texts by the best rank of their sources' kinds in
   `history.indexer.embedPriority`, then by chunk id. Default:
   `todo, result, plan, decision, note, incident, cause, remembered, memory, adr, term, order, message, digest,
   attention, commit`. A kind not in the list ranks last.
3. **Keyword-only kinds.** Chunks whose sources are all of a kind in `history.sources.keywordOnlyKinds` get no vector
   and no point. `coverage()` counts only chunks that may be embedded, so the mode reaches `on`.
4. **No new failure mode.** With the embedder or Qdrant down, the new kinds are stored and word- and id-searchable at
   once; the waiting chunks are embedded later in priority order (ADR-0067 §4.8 unchanged).

## 8. Run commits and trailers

### 8.1 Run commits (the engine's link, always on)

- **Dispatch.** The run's start head is read when the run starts (the lane's base sha for a side lane; the folder's
  HEAD otherwise) with the start time. At the run's end, after the commit finish and the trailer finish and before the
  verdict: `ownCommits(read, repoFolder, { start, end: HEAD, since: startedAt - runCommits.clockSkewMs })` lists the
  non-merge commits in `start..end` whose committer time is at or after `since` (so commits merged in from older
  branches are left out). Each becomes a `run_commits` row: the repository's main folder, the sha, the order, its
  todo, thread and cause message, the committer time, the parsed trailers and `trailers_ok` (NULL when the mode is
  `off`).
- **Operator sessions (pipeline).** At each turn end (where the turn's plans are sent), the commits since the last
  mark (first mark = the run's start head) are recorded with the run's order and **that turn's** thread and message.
- **Never in the way.** A read that fails or a start that is not a commit records nothing and writes
  `run_commits_unreadable {orderId, reason}`. Recording never delays the run's end by more than its bounded git read.

### 8.2 The trailer set (values come from the order)

- `Neo-Trace: <message ref of the order's thread>` (`msgRef(threadId)`, e.g. `m4f2`).
- `Neo-Todo: <todo id>` when the order has a todo; otherwise `Neo-Order: <the first 8 hex of the order id>`.
- `Neo-Plan: <the todo's plan id>` when the todo has one (Approve & build sets it); otherwise `none`.

The keys are named constants (a commit format, like a column name), not config. Git's own parser reads them
(`%(trailers:key=<key>,valueonly,separator=%x1d)`), so a key in the body text or a trailer outside the last paragraph
does not count.

### 8.3 The section (modes `ask` and `require`)

Appended after the brief, after W1's verification section, never above the brief (W4's stable prefix):

```text
## Commit trailers (Neo)
End every commit message of this order with exactly these lines (git trailers, last paragraph):
Neo-Trace: m4f2
Neo-Todo: 1189
Neo-Plan: none
For example: git commit -m "<message>" --trailer "Neo-Trace: m4f2" --trailer "Neo-Todo: 1189" --trailer "Neo-Plan: none"
(end of Neo's commit trailers)
```

`require` adds one sentence: "Neo checks every commit of this run; a commit without them is not done." The history
strips the section as an engine block (`extract.ts`, tested against the real builder). The commit finish brief
(ADR-0037) gains "end the message with the Neo trailers of this order" when the mode is not `off`.

### 8.4 The trailer check and the trailer finish

**Check** (`checkTrailers`), over the run's own commits (`ownCommits` with `notPushed`: commits on a remote-tracking
branch are left out, because amending them would rewrite published history):
- all three keys present, each with one value equal to the set → `ok`;
- all three present, but naming another Neo todo or order (a cherry-pick or a rebase of other Neo work) → `carried`
  (accepted, listed in the event);
- anything else (a key missing, two values, a malformed value) → `missing`.

**Trailer finish** (modes `ask` and `require`; like the commit finish, ADR-0037): at a settled finish, after the commit
finish and before W1's verification finish, when `missing` is not empty and nothing blocks a follow-up (wrap-up,
draining, an armed checkpoint, an open decision): one follow-up in the same session —

```text
These commits of yours lack Neo's trailers: <sha7, …>. They are local and not pushed. Amend only these commits so each
message ends with exactly:
Neo-Trace: m4f2
Neo-Todo: 1189
Neo-Plan: none
Change nothing else (no file, no other commit). For example, when all of the run's commits need them and there is no
merge: git rebase --exec 'git commit --amend --no-edit --trailer "Neo-Trace: m4f2" --trailer "Neo-Todo: 1189" --trailer "Neo-Plan: none"' <start sha>
Then end.
```

At most once per run (`trailer_finish_sent {orderId, missing}`). After the run, the result line gains
`⚠ N commits without Neo trailers (<sha7>, …)` when some are still missing. `trailers_checked {orderId, ok, carried,
missing}` is recorded once per run.

### 8.5 `require`: the W1 evidence `trailers`

When the project's trailer mode is `require` and its verification mode is `observe` or `enforce`,
`requiredEvidence` adds `trailers`. The `trailers` producer runs `checkTrailers` over the non-merge commits in the
verification's `base..head` that no remote branch holds, against `VerifyInput.trailers` (frozen at dispatch start).
Evidence `{ kind: "trailers", name: "trailers", source: "engine", ok, note }`; `note` names up to 10 missing shas, then
`+N`. A failure is a normal W1 failure: enforce sends the failure brief (which carries the exact lines) up to
`verify.checkRetries` times. `require` with verification `off` behaves as `ask` and records one
`config_warning {key: "history.trailers", project}` at boot.

### 8.6 What workers see, by mode

| Mode | Section | Trailer finish | W1 evidence | Run commits |
|---|---|---|---|---|
| `off` | no | no | no | recorded, `trailers_ok` NULL |
| `ask` | yes | yes | no | recorded with `trailers_ok` |
| `require` | yes (+ the check sentence) | yes | yes (observe/enforce) | recorded with `trailers_ok` |

Operator sessions get no section in any mode; their commits are linked by `run_commits` only (§8.1).

## 9. Auto-memory (decision 9)

### 9.1 Neo memory Phase 2 is retired

Removed: `src/engine/memory.ts`, `memory-tool.ts`, `memory-recall.ts` (after its helper moves), `memory-bootstrap.ts`;
the `memory-dream` loop, its `memory-scope` gate built-in and `dreamMcpServers`; the frozen snapshot (pipeline and
dispatch), the daily log at idle close, `MEMORY_FLUSH_SENTENCE` and every `memoryFlush` path (pipeline, dispatch,
reload, context policy); `memory_search` in consult runs; `ledger.outcomesForFolder` if nothing else reads it; the
`memory` config section and its `docs/CONFIG.md` and `docs/loops.md` text; the tests that pin only Phase 2.

Moved, unchanged in behaviour: `safeFtsQuery` → `src/engine/fts-query.ts` (used by `ledger.ts`, `tools-catalogue.ts`,
`history/search.ts`); `scanMemoryText` and `MEMORY_INJECTION_PATTERNS` → `src/engine/text-scan.ts` as
`scanStoredText` and `STORED_TEXT_PATTERNS` (used by `history/index.ts` and `history/sources.ts`). The history's
`memorySnapshot` engine-block rule stays (old briefs may hold it) and its test uses a fixed sample instead of the
removed builder.

**Config left behind.** When `config.json` sets any `memory.*` key, the engine ignores it and sends one alert at boot:
"`memory.*` is retired (ADR-0100): auto-memory is the project memory; this setting does nothing. Remove it." Event
`memory_retired_config {keys}`.

**Where facts go.** The handoff prompt and the reload wrap-up carry, always, in place of the flush sentence:
"Before the handoff note: save durable facts you learned as auto-memory notes of this project — never another
project's, never a secret. The state of the work goes in the handoff note. A rule goes to CLAUDE.md or `.claude/rules/`
only through the operator." No preamble changes.

### 9.2 The auto-memory folder (`memory-dir.ts`)

`autoMemoryDir(folder)`: off (undefined) when `CLAUDE_CODE_DISABLE_AUTO_MEMORY` is truthy in the engine's worker
environment; `autoMemoryDirectory` from the user settings (`CLAUDE_CONFIG_DIR` or `~/.claude/settings.json`) or the repository's
`.claude/settings.local.json` when set, local first (the CLI's order). The checked-in `.claude/settings.json` is never
read: the SDK ignores the key there for security (`sdk.d.ts`, `autoMemoryDirectory`: "Ignored if set in projectSettings").
A setting that points inside a tracked repository or under a `.claude/` or `.codex/` folder is refused: the default
folder is used and one fault is reported. `CLAUDE_CODE_DISABLE_AUTO_MEMORY` is read as the CLI reads it (`1`, `true`,
`yes`, `on`; one exported reader, `autoMemoryOff`); else
`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<key>/memory` where `<key>` is the repository's main folder (the git common
root, so every worktree maps to one folder) with every character that is not a letter or digit replaced by `-`
(`/home/eticket-v3` → `-home-eticket-v3`; `/home/eticket-v3/.worktrees/x` → the same). A folder in no repository uses
its own path. A test checks the rule against this host's real folder names.

**Load limit.** `autoMemory.indexMaxLines` (200) and `autoMemory.indexMaxBytes` (25,000; ADR-0020 read "25KB"). T4
confirms both against the bundled CLI of the pinned SDK and sets the defaults to the exact values. A line past either
limit is **not loaded**.

`memoryHealth` reads the folder (names, sizes, front matter of each note; the index lines): notes by type, the index's
lines and bytes against the limit, the not-loaded line count, `state` (`over` when any line is not loaded; `near` when
lines or bytes reach `nearRatio` of their limit; else `ok`), dangling links (an index link to a missing file),
unlinked notes (a note no index line links), and the newest note.

### 9.3 `/memory` (Telegram, and the console chat box through the same command)

- `/memory` — one line per tracked repository with auto-memory:
  `eticket-v3 · 200 notes · index 21.7 KB / 25 KB, 131 / 200 lines · near the limit · newest 2026-11-06`. Repositories
  with auto-memory off say so; none at all → "No auto-memory notes yet."
- `/memory <project>` — the folder path, notes by type, the index state (and "lines 201–245 are not loaded" when
  over), dangling links and unlinked notes (at most 10 each, then `+N`), the 10 newest notes (`file · type · date`),
  and how many notes the history has indexed.
- `/memory show <project> <note>` — the note's front matter and its first `autoMemory.showChars` characters, quoted as
  data. The note name must be a plain file name in that folder (no `/`, no `..`).
- `/memory find <words>` — `/find <words> k:memory` (with `p:` passed through).
- `/memory forget <project> <note> [reason]` — §9.4. `/memory tidy <project>` — §9.7.

All numbers (sizes, counts, lines, dates) are LTR isolates. `forget` and `tidy` are admin-only (`isAdmin`); the
read-only views follow `/find`'s rule.

### 9.4 `/memory forget`

Returns the note's title and a **Remove** button (Telegram, like `/forget`'s card; the console chat box shows the same
confirm). The tap, once: moves the file to `autoMemory.trashDir/<project>/<UTC stamp>-<file>` (mode 0700 folder),
removes every index line that links to the file (atomic rewrite: a temp file in the folder, then rename, after reading
the index again), forgets the history entry `memory:<project>/<file>` (tombstone) and records `memory_write {project,
file: "MEMORY.md", sha256}` and `memory_forget {project, file}`. A second tap, or a tap after the file changed, does
nothing and says why.

### 9.5 `/correct` (a typed correction)

`/correct [<project>] <text>` or a reply `/correct <text>` to a Neo message (the project and the thread come from that
message; else the focused project; else the company's repository). In order, and nothing is written when a step before
the note fails:

1. The text is checked like `remember` (length, `findSecret`, `scanStoredText`).
2. A note `feedback_<slug of its first words>_<UTC date>.md` (a new name, never an overwrite) with front matter
   `name`, `description` (the first line, at most 150 characters), `metadata: { node_type: memory, type: feedback,
   originSessionId: neo-correct, modified: <ISO> }` and the body
   `Operator correction (<date>, via Neo /correct<, thread m4f2>): <text>`.
3. An index line `- [<description>](<file>) — operator correction <date>` inserted directly under the heading
   `## <autoMemory.correctionsHeading>`, which is created as the first section of `MEMORY.md` when missing; newest
   first. The index is read again just before the atomic rewrite.
4. A remembered history entry (`by: operator`, the project, the cause) with the same text.
5. A `corrections` row (`kind: typed`, the note file, the `mem:N` ref).
6. Events `memory_write` (the note's and the index's sha256) and `correction_recorded`.

The reply names the file, the `mem:` ref and, when the index is now over the load limit, says so and offers
`/memory tidy <project>`.

### 9.6 Memory health items (zero tokens)

The engine producer reads `memoryHealth` for each tracked repository on its cadence and reconciles (ADR-0018):

| Kind | Class | When | Taps |
|---|---|---|---|
| `memory_over_limit` | needs you | some index lines are not loaded | tidy, snooze, dismiss |
| `memory_near_limit` | housekeeping | `near` | tidy, snooze, dismiss |

One item per project, keyed by project; resolved when the state is back to `ok` (or `near` for the first). The plain
title names the project, the sizes and how many lines are not loaded. `tidy` = `/memory tidy <project>`.

### 9.7 Memory tidy (the re-pointed dream)

A built-in loop `memory-tidy`, company folder, read-only tools (`READONLY_DENY`), one iteration, fresh session,
`bounds.maxTokens = autoMemory.tidy.maxTokens` (a subscription guard), cron `autoMemory.tidy.cron` (default none).
Its MCP server has `history_search` and `propose_memory_edit` only.

- **Gate `memory-tidy`.** A requested project (ledger meta `memory-tidy:request`, written by `/memory tidy` or the
  `tidy` tap) wins; a scheduled fire takes the project with the highest index ratio at or above `nearRatio`; none →
  skip quietly. The gate output: the project, the folder, the index state, the notes (`file · type · bytes ·
  modified · linked`), and the rules below. The request is cleared when the fire ends.
- **`propose_memory_edit`** `{ project, index, remove[], rewrite[{file, text}], why }` → `checkTidy`, which refuses:
  another project than the gate's; a file name that is not a plain `.md` name in the folder or does not exist; a
  removal or a rewrite of a note whose type is in `autoMemory.tidy.keepTypes` (default `feedback`, `user`); an index
  link to a missing or removed file; a remaining note no index line links; an index over the load limit; a total size
  of the rewritten and removed notes and the index that grows; more changed notes than `maxNoteChanges` (0 = no
  limit); text with a secret or injection shape; a `why` over 600 characters. A refusal is the tool's answer, with the
  reason.
- **A valid proposal** is written to `autoMemory.tidy.proposalDir/memory-<project>-<UTC stamp>/` (mode 0700): the new
  index, the rewritten notes, a unified diff, and `snapshot.json` (the sha256 of every file the proposal reads or
  touches). One attention item `memory_tidy` (needs you), facts `{project, dir, hash, stats}`, taps apply, reject,
  snooze; the diff goes to the operator as a file with the card. An open `memory_tidy` item of the same project is
  resolved "replaced by a newer proposal".
- **Apply** (tap): every snapshot hash must still match (else refused: "memory changed since the proposal; run
  /memory tidy again"); the touched files are copied to the proposal's `before/`; each new file is written atomically;
  removed notes go to the trash folder; `memory_write` per file and `memory_tidy_applied {project, hash}`; the item
  resolves. **Reject**: `memory_tidy_rejected`; the item resolves; the files stay for the audit until the
  proposals folder's retention (`autoMemory.tidy.keepDays`).

### 9.8 Leftovers (`tools/memory/admin.ts`, operator-run, dry run by default)

- `status` — every tracked repository's `memoryHealth`, plus auto-memory folders whose key maps to no tracked
  repository.
- `migrate-agent-memory [--apply]` — each file of `agent/memory/` becomes a note in `-home-neo/memory`
  (type `project`, description from its first heading), one index line each; the originals go to the trash folder.
- `strays [--apply]` — auto-memory folders whose key is a temporary path (`-tmp-…`) with notes; `--apply` moves them
  to the trash folder.
- Each `--apply` prints what it did and records `memory_write` events; a rerun changes nothing.

### 9.9 Contract with ADR-0094 (W7.5, designed in parallel)

This spec needs, and assumes, that ADR-0094:
1. lets workers on **operator paths** write auto-memory notes and their index lines without an approval prompt
   (ADR-0020's decision; else every learned fact becomes a card). What autonomous paths may do is ADR-0094's call;
2. offers an **operator-approved route** that lets the todo created by a proposal's Apply write exactly the approved
   rule text to the approved `.claude/rules/` file (§10.6). Without it, that write escalates like any protected
   write, which is safe but asks twice;
3. treats the engine's own writes (`/correct`, `/memory forget`, a tidy, the admin tool) as known: each one records
   `memory_write {project, file, sha256}`, which ADR-0094's session-start change report can match.

If ADR-0094 decides otherwise on point 1, decision 9's premise breaks and the two ADRs must be reconciled before W7
builds.

## 10. Corrections → checks

### 10.1 Recording (`corrections.record`)

| Kind | When | Pointers kept |
|---|---|---|
| `deny` | the operator taps **Deny** on an approval (`patientApproval` verdict `deny` by `operator`) | tool, `correctionPattern`, project, folder, order, todo, thread, the approval's message |
| `kill` | `/kill <name>` stops a project session (not the company; not an unknown name) | project, folder, the session's order, todo, thread |
| `follow_up` | only when `followUpWindowMs > 0`: an operator message to a project within the window after that project's newest result line | project, the message id, the result's order |
| `typed` | `/correct` (§9.5) | project, note file, `mem:` ref, thread |

Never recorded: a deny by timeout or by an aborted run, an auto-approval, anything in a customer-driven session
(`registry.customerDriven`) or for an order whose source is `customer` or whose chat is `-3`. A row never holds text.

`correctionPattern(tool, input, folder)`: Bash → the first command word and its first argument that is not a flag,
read through `walkBash` (`git push`, `rm -rf`); a file tool → the path relative to the project folder with its last
segment replaced by `*` (`src/engine/*`); an MCP tool → its name; anything else → the tool name. A pattern that
`findSecret` matches is replaced by the tool name.

`groupKey`: `deny|<project>|<tool>|<pattern>`, `kill|<project>`, `text|<project>` (typed and follow-up corrections of
a project form one group; the worker splits them by meaning).

### 10.2 The `corrections-review` loop (built-in, disabled by default)

Company folder, read-only tools, one iteration, fresh session, cron `corrections.review.cron`,
`bounds.maxTokens = corrections.review.maxTokens` (a subscription guard). Its MCP server has `history_search` and
`propose_rule` only.

**Gate `corrections`** (`reviewCandidates`): a group is a candidate when, within `lookbackDays`, it has at least
`minRepeats` rows that no applied proposal used, at least one of them not yet reviewed, and no rejected proposal of
the group within `rejectCooldownDays` — unless at least `minRepeats` of its rows came after that rejection. No
candidate → skip quietly (no tokens). The gate output lists each candidate group: its key, and per row `#<id> <kind>
<date> thread <m-ref> [<tool> <pattern>]`, the operator's own text for `typed` and `follow_up` rows (from the
remembered entry or the message, at most `textMaxChars` each, quoted as data), and the note file. When the fire ends
normally, every listed row is marked reviewed (`reviewed_at`, `review_run`); after a gate error or an engine fault,
none is.

**The prompt** (engine text): find what the repeated corrections have in common; propose the smallest enforceable
rule or check that would have prevented them; one proposal per real pattern; none is a valid answer; never propose a
memory line; never `allow`.

### 10.3 `propose_rule`

Input (zod): `{ project, kind: "rule_line" | "check" | "policy_rule", rule?: { file, text, paths? }, check?: { name,
run: string[] }, policy?: { tool, pattern, effect: "ask" | "deny" }, why, evidence: number[] }`.

`checkRuleProposal` refuses, each with its reason: a kind not in `corrections.kinds`; `policy_rule` when W5.4's rule
store is absent ("governor rules are not available"); `effect: "allow"` (schema); fewer than `minRepeats` evidence ids,
an id that does not exist, belongs to another project, was not in this fire's gate output, or backs another open or
applied proposal; a `rule.file` that is not `.claude/rules/<name>.md` (`<name>` letters, digits and `-`); text over
`ruleMaxChars`; `paths` that are not valid globs; a `check.run` that is empty or not strings; a secret or injection
shape in any text; the same body hash already proposed for the project (open, applied, or rejected within the
cooldown); more proposals in this fire than `maxProposalsPerRun` (0 = no limit). For `check`, the engine never runs the command
when the proposal is raised: the command is chosen by a model, and a run before any operator tap would execute
model-chosen code unsandboxed (security review, 2026-11-07). The card shows the command as text. On Apply the tap queues
the todo, and when `corrections.verifyChecks` is on its brief tells the worker to run the check on a clean checkout of
HEAD first and to add nothing if it fails there ("it would block all work"). The worker runs under the governor like any
other work.

### 10.4 The proposal item

Kind `proposal` (needs you), key `<project>:<body hash>`, facts `{ kind, project, target, body, hash, why, evidence,
paths? }`. Plain title: "Turn 3 repeated corrections in eticket-v3 into a rule". Detail: the exact text as
quoted data, where it goes, the reason, the corrections (date, kind, thread ref). Taps: apply, reject, snooze. The
evidence rows get `proposal = att:<id>`.

### 10.5 Apply and reject

Apply first checks the item is open and its stored body still hashes to `hash`; then:

| Kind | Apply |
|---|---|
| `policy_rule` | one row in W5.4's rule store: the project's folder, the tool, the pattern, the effect, `created_by: "proposal:att:<id>"` |
| `rule_line` | an operator-caused **quick** todo in the project, cause = the tap: "Add exactly this rule to `<file>` (create it with front matter `paths: [...]` when it is missing): <text>. Change nothing else. Commit it." Through ADR-0094's approved route (§9.9 point 2) |
| `check` | an operator-caused quick todo: "Add exactly this check to `.neo/checks.json`: <json>. Run it. Commit." W1 marks the policy changed; its Accept tap is still needed (ADR-0085) |

Then: the item resolves with what was done (the rule id, or the todo number); the evidence rows get `outcome:
applied`; a remembered history entry records it ("Rule added for eticket-v3 at `.claude/rules/ui.md`: '<text>' — after
corrections #12, #15, #19; applied by the operator 2026-12-01"); event `proposal_applied`. **Reject**: rows `outcome:
rejected`, item resolved, `proposal_rejected`. A tap on a resolved item or a stale hash does nothing and says why.

### 10.6 Why each kind is safe

A learned governor rule can only ask or deny (stricter; the plan's global constraint). A rule line is text a later
session loads, written by a todo the operator caused, through the protected-file route. A proposed check is not run before Apply; the operator-caused todo
proves it at HEAD when verification is requested, and the policy still needs its own Accept. Nothing is applied without a tap.

## 11. Operator surfaces

### 11.1 Commands

| Command | Who | What |
|---|---|---|
| `/find … k:incident,cause,commit,adr,term,memory` | as today | the new kinds and provenance lines |
| `/forget <ref>` | admin | also the new refs (§5.4) |
| `/memory [<project>]`, `/memory show|find|forget|tidy …` | §9.3 | auto-memory |
| `/correct [<project>] <text>` | admin | §9.5 |
| `/loop corrections-review on|off`, `/loop memory-tidy …` | admin | W2's loop commands, unchanged |

### 11.2 Attention kinds (W7)

| Kind | Class | Producer | Taps |
|---|---|---|---|
| `proposal` | needs you | `propose_rule` (engine-validated) | apply, reject, snooze |
| `memory_tidy` | needs you | `propose_memory_edit` (engine-validated) | apply, reject, snooze |
| `memory_over_limit` | needs you | engine | tidy, snooze, dismiss |
| `memory_near_limit` | housekeeping | engine | tidy, snooze, dismiss |

Telegram labels come from `attentionLabel` (`apply`, `tidy`). Console labels, plain titles and details live in the AR
and EN catalogues.

### 11.3 Console

- History tab: §6.5. The forget dialog for a `memory:` ref says: "This removes it from the history only. The note
  stays in auto-memory; use Remove in the project's Memory panel to delete it."
- Project page, **Memory panel** (read-only data + two actions): the index state as a meter (lines and bytes against
  the limit), notes by type, the 10 newest notes, dangling and unlinked counts; **Tidy** (`POST /api/memory/tidy`) and
  **Remove** per note (`POST /api/memory/forget`, with a confirm). Admin session only; every field checked server-side
  before any read. AR+EN; every number an LTR isolate; one RTL screenshot (360 px) per state (ok, near, over).

### 11.4 Metrics (`tools/metrics-snapshot.ts`, read-only)

Per project: the share of run commits with `trailers_ok = 1` (when checked), commits linked by run and by trailer,
corrections by kind (30 days), proposals raised/applied/rejected, the auto-memory index ratio, history entries by new
kind.

## 12. Ledger v22 ("index the why"; frozen once shipped)

The roadmap reserves v22 for W7. If the ledger's newest version at build time is not v24, W7 takes the next free
version and the migration test pins its real predecessor.

### 12.1 Tables

```sql
CREATE TABLE run_commits (
  folder TEXT NOT NULL,            -- the repository's main folder
  sha TEXT NOT NULL,
  order_id TEXT NOT NULL,
  todo_id INTEGER, thread_id INTEGER, msg_id INTEGER,
  committed_at INTEGER NOT NULL,
  trailers TEXT,                   -- JSON TrailerValues as git parsed them; NULL = none
  trailers_ok INTEGER,             -- 1 ok or carried, 0 missing, NULL not checked
  at INTEGER NOT NULL,
  PRIMARY KEY (folder, sha, order_id)
);
CREATE INDEX idx_run_commits_order ON run_commits (order_id);
CREATE INDEX idx_run_commits_key ON run_commits ((folder || char(31) || sha));

CREATE TABLE corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,              -- deny | kill | follow_up | typed
  project TEXT NOT NULL, folder TEXT,
  order_id TEXT, todo_id INTEGER, thread_id INTEGER, msg_id INTEGER,
  tool TEXT, pattern TEXT,         -- deny only
  note TEXT, ref TEXT,             -- typed only: the note file, the mem: ref
  group_key TEXT NOT NULL,
  at INTEGER NOT NULL,
  reviewed_at INTEGER, review_run INTEGER,
  proposal TEXT,                   -- att:<id> of the proposal that used it
  outcome TEXT                     -- applied | rejected
);
CREATE INDEX idx_corrections_group ON corrections (group_key, at);
CREATE INDEX idx_corrections_project ON corrections (project, at);
```

### 12.2 Change-feed triggers (one INSERT each; every condition in WHEN, as in v17)

- `incidents`: AFTER INSERT; AFTER UPDATE OF `title, excerpt, state, env, cause_id, fix_sha, fix_order_id, test_path,
  deployed_sha, resolved_at, reopened_count, what_changed_from, what_changed_to` when one of them differs. Never on
  `events`, `users`, `last_seen`, `sweep_attempts`, `updated_at` alone.
- `causes`: AFTER INSERT; AFTER UPDATE OF `status, supported_at` when one differs.
- `run_commits`: AFTER INSERT; AFTER UPDATE OF `trailers_ok`; key `folder || char(31) || sha`.

`HistoryRowMap` and `HISTORY_SOURCES` gain `incidents`, `causes` and `run_commits`; `run_commits` is read by the
feed and by `runCommitsOf`, never walked by the reconcile.

### 12.3 Methods

`recordRunCommits(rows): number` (INSERT OR IGNORE), `runCommitsOf(folder, shas)`, `runCommitsForOrder(orderId)`,
`recordCorrection(c): number`, `correctionsSince(since, opts?)`, `markCorrectionsReviewed(ids, runId, at)`,
`linkCorrections(ids, proposalRef)`, `settleCorrections(proposalRef, outcome, at)`, `lastResultLineAt(project)`.

## 13. `history.db` v3

```sql
CREATE TABLE repo_heads (
  project TEXT PRIMARY KEY, folder TEXT NOT NULL,
  tips TEXT NOT NULL DEFAULT '{}',    -- JSON ref → sha at the last tip read
  files_head TEXT,                    -- the commit the file kinds were read at
  scanned_at INTEGER, ok_at INTEGER, fails INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE repo_walk (project TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (project, sha)) WITHOUT ROWID;
CREATE TABLE repo_files (
  project TEXT NOT NULL, path TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- adr | term | memory
  sig TEXT NOT NULL,                  -- blob sha, or "<size>:<mtimeMs>" for a note
  refs TEXT NOT NULL,                 -- JSON: the history refs the file gave
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (project, path)
);
CREATE TABLE source_paths (
  ref TEXT NOT NULL, project TEXT NOT NULL, path TEXT NOT NULL,
  line_from INTEGER NOT NULL DEFAULT 0, line_to INTEGER NOT NULL DEFAULT 0,  -- 0/0 = the whole file
  anchor TEXT, anchor_hash TEXT,
  state TEXT NOT NULL DEFAULT 'pending',   -- pending | ok | changed | moved | gone | unknown
  now_path TEXT, now_from INTEGER, now_to INTEGER, checked_head TEXT, checked_at INTEGER,
  PRIMARY KEY (ref, path, line_from, line_to)
);
CREATE INDEX source_paths_project_path ON source_paths (project, path);
CREATE INDEX source_paths_state ON source_paths (state);
```

`removeSource` also deletes the ref's `source_paths` rows. The state key `reconcile.tables` lists the tables of the
last full walk.

## 14. Security, firewall and isolation

- **Reads only.** The repo feed, the path checker and the trailer check read git through `createGitRead` (no prompt,
  no optional locks, no pager, bounded by `history.repos.gitTimeoutMs`); no git command writes. Only repositories from
  `trackedRepos()` are read. Files are read only through `git show` or, for notes, by real path inside the
  auto-memory folder with `O_NOFOLLOW`.
- **No secrets.** Every chunk and title passes `findSecret` (ADR-0043); commit author e-mails are never read; a
  proposal's text, a typed correction and a tidy's new text pass `findSecret` and `scanStoredText`; a correction
  pattern with a secret shape falls back to the tool name. `rescan-secrets` covers the new kinds.
- **Customer firewall.** Causes follow their order's lineage; production incident text follows §4.1; corrections are
  never recorded for customer-driven sessions; consult runs get no new tool. The loop tools are attached only to the
  two built-in loops; ingress and tainted runs never get them.
- **Engine writes.** Only on an operator command or tap: `/correct`, `/memory forget`, a tidy's Apply, the admin
  tool's `--apply`. Each write is atomic (temp file + rename in the same folder), inside the resolved auto-memory
  folder (real path checked), and recorded as `memory_write` with its sha256. The trash and proposal folders are under
  `data/` (mode 0700), which the disk-cleanup kit already protects.
- **Proposals widen nothing.** A governor rule can only ask or deny; trust never lifts it (ADR-0011). A rule line or a
  check is applied by a todo the operator caused; a check change still needs the verification policy's Accept.
- **Bounded engine work.** Every git read is bounded; every command the engine runs (a check's validation) goes
  through `runCommand` with the scrubbed environment (ADR-0084).

## 15. Config

All keys follow `config.json` → defaults, key by key; a bad value keeps its default (fail closed). Limits that stop
work default to "no limit" (`0`) unless they protect safety or the subscription (operator order 2026-11-06,
`docs/superpowers/plans/2026-11-06-remove-fixed-task-limits.md`). Pacing values (per pass) are not limits: they spread
work over passes.

| Key | Default | Note |
|---|---|---|
| `history.sources.kinds` | all kinds incl. `incident, cause, commit, adr, term, memory` | |
| `history.sources.keywordOnlyKinds` | `[]` | kinds never embedded |
| `history.sources.prodIncidentText` | `false` | §4.1 |
| `history.indexer.embedPriority` | §7.2 list | unknown kinds dropped |
| `history.repos.enabled` | `true` | |
| `history.repos.include` / `exclude` | `[]` / `[]` | project names |
| `history.repos.scanEveryMs` | `300000` | pacing |
| `history.repos.itemsPerPass` | `400` | pacing |
| `history.repos.commitRefs` | `["--branches"]` | `--remotes` may be added |
| `history.repos.merges` | `false` | |
| `history.repos.adrGlobs` | `["docs/adr/*.md", "**/docs/adr/*.md"]` | git pathspec globs; no `{}` |
| `history.repos.termFiles` | `["CONTEXT.md", "**/CONTEXT.md"]` | |
| `history.repos.fileRefs` | `{}` | per project: the ref for ADRs and terms (default HEAD) |
| `history.repos.memory` | `true` | index auto-memory notes |
| `history.repos.gitTimeoutMs` | `30000` | engine guard (keeps the indexer from hanging) |
| `history.provenance.enabled` | `true` | |
| `history.provenance.kinds` | all kinds except `commit`, `attention`, `line` | |
| `history.provenance.checksPerPass` | `200` | pacing |
| `history.provenance.maxPathsPerSource` | `0` | no limit |
| `history.runCommits.enabled` | `true` | |
| `history.runCommits.clockSkewMs` | `120000` | tolerance for "made during the run" |
| `history.trailers.mode` | `"off"` | `off` / `ask` / `require` |
| `history.trailers.projects` | `{}` | per-project mode |
| `autoMemory.indexMaxLines` | `200` | the CLI's load limit; T4 confirms |
| `autoMemory.indexMaxBytes` | `25000` | T4 confirms |
| `autoMemory.nearRatio` | `0.9` | |
| `autoMemory.health` | `true` | |
| `autoMemory.showChars` | `2000` | display only |
| `autoMemory.trashDir` | `"data/memory-trash"` | |
| `autoMemory.correctionsHeading` | `"Operator corrections"` | |
| `autoMemory.tidy.cron` | `""` | none |
| `autoMemory.tidy.keepTypes` | `["feedback", "user"]` | |
| `autoMemory.tidy.maxNoteChanges` | `0` | no limit |
| `autoMemory.tidy.maxTokens` | `300000` | subscription guard |
| `autoMemory.tidy.proposalDir` | `"data/proposals"` | |
| `autoMemory.tidy.keepDays` | `90` | retention of proposal folders |
| `corrections.record` | `true` | |
| `corrections.followUpWindowMs` | `0` | off |
| `corrections.minRepeats` | `2` | |
| `corrections.lookbackDays` | `30` | |
| `corrections.rejectCooldownDays` | `30` | |
| `corrections.maxProposalsPerRun` | `0` | no limit (each proposal uses ≥ `minRepeats` corrections) |
| `corrections.textMaxChars` | `600` | display size in the gate output |
| `corrections.ruleMaxChars` | `600` | size of one rule |
| `corrections.kinds` | `["rule_line", "check", "policy_rule"]` | |
| `corrections.verifyChecks` | `true` | |
| `corrections.review.cron` | `"0 9 * * 1"` | Monday 09:00, server time |
| `corrections.review.maxTokens` | `200000` | subscription guard |

Retired: every `memory.*` key (§9.1).

## 16. Acceptance criteria (each is one failing test first)

**F — Foundation**
- F.1 A ledger at the predecessor version with rows migrates to v22 with the same counts and a `.bak-v<pred>`; the
  new tables are empty; reopening runs nothing; the predecessor's migration test pins its list to `version <= pred`.
- F.2 Triggers: an incident insert writes one `incidents` feed row; an update of `title` or `state` writes one; an
  update of only `last_seen`, `events` or `updated_at` writes none; a cause insert and `markCauseSupported` write one
  each; a `run_commits` insert writes one with key `<folder>␟<sha>`.
- F.3 `recordRunCommits` twice with one (folder, sha, order) keeps one row; `runCommitsOf` and `runCommitsForOrder`
  return by key; `recordCorrection` stores no text column; the review, link and settle methods round-trip;
  `historyRows`/`historyScan` read `incidents` and `causes` in key order.
- F.4 `history.db` v2 migrates to v3 with its rows and a `.bak-v2`; `removeSource` deletes the ref's `source_paths`.
- F.5 Every config reader returns §15's defaults for `undefined` and keeps the default for each bad value (wrong type,
  negative, a glob with `{}`, an unknown kind or mode); a `memory.*` key yields the retired-keys list.
- F.6 `QUERY_KINDS` and `SOURCE_KINDS` hold the six new kinds; `AttentionAction` holds `apply` and `tidy`;
  `RequiredKind`/`EvidenceKind` hold `trailers`.
- F.7 `safeFtsQuery` and `scanStoredText` pass their moved tests unchanged.

**S — Sources**
- S.1 A dev incident gives `inc:<id>` with title, excerpt, state, cause line, fix, test and deploy in its text, the
  shas in `meta.commits`, `at` = first seen; a `last_seen` bump changes nothing.
- S.2 A prod incident with the defaults has the title `incident #<id> (<project>, prod)` and no excerpt or title text
  in any chunk; with `prodIncidentText` and `prodTelemetry: "redacted"` both, they are indexed.
- S.3 A suspected cause and a no-defect cause give `cause:<id>` entries with their fields; a cause of a `-3` order is
  excluded; `markCauseSupported` re-extracts it with status `supported`.
- S.4 A result entry lists its order's `run_commits` shas in `meta.runCommits`; a row recorded after the outcome
  reaches the entry.
- S.5 After the upgrade, the first pass reconciles only `incidents` and `causes` (reason `added`) and then marks them
  walked; the old tables are not walked again.
- S.6 A temp repository with commits on two branches yields one `commit:` entry per non-merge commit after enough
  passes, never more than `itemsPerPass` items per pass; the text holds subject, body, sha, author name and files;
  no e-mail; `at` is the committer time.
- S.7 A commit with a full trailer set links `via: trailer`; with a `run_commits` row `via: run`; both the same →
  `both, agree: true`; another order → `agree: false`; a row inserted after indexing relinks the entry without new
  chunks.
- S.8 After `git branch -f` drops commits, they are archived and marked `unreachable` and stay searchable; when a branch
  reaches them again they are restored.
- S.9 `parseAdr` reads each status form (bold line, `**Status**:`, front matter, `## Status` section,
  `Superseded by [ADR-0089](…)`), returns `unknown` without one, lists `supersedes` mentions, pads numbers; a blob
  change re-indexes only that file; a deleted ADR is archived; two files with one number are two entries.
- S.10 `parseTerms` on Neo's real `CONTEXT.md` (a fixture copy) yields at least 250 terms, none starting at a
  mid-paragraph bold line; `_Avoid_` lines are kept; a duplicate slug gets `-2`; a changed term is the only entry
  re-indexed; a removed term is archived.
- S.11 Notes: front matter parsed; title from `description`; `noteType` set; `MEMORY.md` never an entry; a
  secret-shaped chunk is dropped and the title stays safe; a symlinked note or a name with `/` is refused; a removed
  note is archived with `fileMissing`.
- S.12 Targets come from `trackedRepos()` with include/exclude; a repository whose git read fails keeps its entries
  and cursors, counts a failure and writes one `history_repo_error` per hour; a deleted repository is archived at the
  weekly check.
- S.13 `forget` works for `inc:`, `cause:`, `commit:`, `adr:`, `term:` and `memory:` refs; the tombstone holds against
  pages, file reads and the weekly check; `line:` stays refused.
- S.14 An uncommitted edit of an ADR is not indexed; after its commit it is.

**P — Provenance**
- P.1 Every hit has `provenance` with `origin` and `indexedAt`; repo kinds carry `file`, `readAt`, `changedIn`;
  memory carries `file` and `noteType`.
- P.2 A superseded ADR's hit names its successor; an ADR that another ADR "supersedes" shows `mentionedBy` and keeps its
  own status.
- P.3 For an entry that names `src/a.ts:10-12`: a later commit that edits those lines → `changed`; one that inserts
  lines above → `moved` with the new lines; a deletion → `gone`; a rename with the same lines → `moved` with `nowPath`;
  no change → no stale entry.
- P.4 A backfilled entry dated before a change anchors at the commit of its own date (not today's HEAD); a path that
  never existed is dropped; `/home/<project>/src/x.ts:5` maps to that project.
- P.5 A spy `GitRead` sees zero calls during `search`.
- P.6 A commit hit shows its link; an unreachable commit says so.
- P.7 The tool text has one provenance line and one `⚠` line per stale or superseded fact, with the data line last;
  `/find` stays within 4,096 characters; the console shows the badges in AR and EN with LTR isolates (RTL screenshot
  test).

**K — Keyword-only and ids**
- K.1 With the embedder down, `ADR-0067` returns the ADR entries (mode `skipped`); a word query finds commit, ADR, term,
  note and incident entries (mode `off: embedder_down`).
- K.2 With waiting chunks of `commit` and `todo`, the first embed batch takes the `todo` chunks.
- K.3 A `keywordOnlyKinds` kind gets no vector; coverage reaches 1 when every other chunk is uploaded.
- K.4 `ADR 67`, `adr-0067`, `incident #12`, `inc:12`, `cause:3` and the full repo refs are exact ids; `Neo-Todo: 1189`
  finds todo 1189 and its linked commits.

**T — Run commits and trailers**
- T.1 A dispatch run that makes two commits records two rows with its order, todo and thread; no commit → none; a
  merge and an older merged-in commit are not recorded.
- T.2 An operator-session turn that commits records rows with that turn's thread and message.
- T.3 A side-lane run records its rows under the repository's main folder.
- T.4 Mode `off`: no section, no trailer finish, no `trailers` evidence; rows recorded with `trailers_ok` NULL.
- T.5 Mode `ask`: the section follows the verification section and names the exact lines; `Neo-Todo` with a todo,
  `Neo-Order` (8 hex) without; `Neo-Plan` from the todo's plan or `none`; the history strips the section (tested
  against the real builder).
- T.6 `checkTrailers`: all equal → ok; one missing → missing; another order's full set → carried; two values or a
  malformed value → missing; commits on a remote branch and merges are not checked.
- T.7 The trailer finish is sent once at a settled end when own commits lack trailers, after the commit finish and
  before the verification finish; never again in that run; never when nothing is missing; the result line names the
  commits still missing.
- T.8 `require` with verification observe/enforce requires `trailers` evidence; enforce + missing → a failed
  verification whose reason names the shas, then the failure brief; fixed → pass. `require` with verification `off`
  acts as `ask` and records one `config_warning`.
- T.9 The commit finish brief names the trailers when the mode is not `off` and is byte-for-byte today's when `off`.
- T.10 A git failure in either read records `run_commits_unreadable` and never blocks the run's end or its verdict.

**M — Auto-memory**
- M.1 `autoMemoryDir`: `/home/eticket-v3` → `…/projects/-home-eticket-v3/memory`; a linked worktree → its main
  repository's folder; `CLAUDE_CONFIG_DIR` honoured; `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` → off; `autoMemoryDirectory`
  in the repository's or the user's settings wins; a fixture of this host's folder names all map.
- M.2 `memoryHealth` counts lines and bytes, not-loaded lines past either limit, dangling links and unlinked notes,
  and gives `ok`/`near`/`over`.
- M.3 `/memory` and `/memory <project>` texts (numbers LTR); auto-memory off says so; no folder → "no notes yet".
- M.4 `/memory show` quotes a note as data; `..`, `/` and unknown names are refused.
- M.5 `/memory forget` gives a Remove button; the tap moves the file to the trash, removes its index lines, forgets
  the history entry and records two events; a second tap does nothing; a non-admin is refused.
- M.6 `/correct` writes the note, the index line under the corrections heading at the top (made when missing), the
  remembered entry and the `typed` row; the reply form takes the project and thread of the replied message; secret-
  shaped text writes nothing; an index over the limit still gets the line and the reply says so.
- M.7 Health items: over → one `memory_over_limit` (needs you); near → one `memory_near_limit` (housekeeping); back to
  ok → resolved; `tidy` tap writes the request and fires the loop.
- M.8 Retirement: no source file imports the removed modules (a test reads the tree); `effectiveLoops` has no
  `memory-dream`; `BUILTIN_GATES` has no `memory-scope`; a consult run's tools have no `memory_search`; the handoff and
  wrap-up prompts carry the facts line; with `memory.scopes` set, one boot alert and no snapshot or flush.
- M.9 The admin tool: `status` lists folders and health; `migrate-agent-memory` and `strays` change nothing without
  `--apply`, do what they list with it, and change nothing on a rerun.
- M.10 Gate `memory-tidy`: a request wins; scheduled picks the worst at or over `nearRatio`; none → quiet skip; the
  request is cleared after the fire.
- M.11 `checkTidy` refuses each case of §9.7 with its reason and accepts a valid proposal; a valid one writes the
  proposal folder and one `memory_tidy` item, replacing an older open one.
- M.12 Apply with matching hashes backs up, writes atomically, trashes removed notes, records the events and resolves
  the item; a changed file refuses and writes nothing; reject resolves and keeps the files.

**C — Corrections**
- C.1 An operator Deny records one `deny` row with tool and pattern; a timeout deny, an aborted run, an auto-approval
  and a customer-driven session record none; a secret-shaped pattern becomes the tool name.
- C.2 `/kill <name>` records one `kill` row; the company or an unknown name records none.
- C.3 With the window `0` no `follow_up` row; with a window, a message inside it after the project's result records
  one with the message id; outside it, none.
- C.4 The gate: no candidate → skip with no worker; a deny group of two with one new row fires with that group; a
  rejected group in its cooldown is skipped unless `minRepeats` newer rows exist; a normal end marks the listed rows
  reviewed, a gate error marks none.
- C.5 `propose_rule` refuses each case of §10.3 with its reason and raises nothing; a valid one raises one `proposal`
  item with the exact body and hash and links its evidence; a proposed check is text only and runs no command before Apply.
- C.6 Apply: `policy_rule` writes one rule row (`created_by` set); `rule_line` and `check` queue one operator-caused
  quick todo with the exact text; the item resolves, the rows are `applied`, a remembered entry exists; a stale hash
  or a resolved item refuses.
- C.7 Reject marks the rows `rejected`, resolves the item, and the gate honours the cooldown.
- C.8 The loop worker's MCP tools are exactly `history_search` and its propose tool; its built-in tools are read-only;
  no other loop, dispatch, consult or ingress run gets a propose tool.

**D — Docs and ops**
- D.1 `docs/history.md` (new kinds, provenance, trailers, the repo feed), `docs/memory.md` (new operator guide),
  `docs/CONFIG.md` (a row per key of §15), `docs/loops.md` (the two built-ins), `docs/HISTORY.md` (an entry), ADR-0020's
  status line ("accepted; items 2–4 decided by ADR-0100").
- D.2 `tools/metrics-snapshot.ts` reports §11.4 against a fixture ledger and never writes.
- D.3 `tools/history/w7-check.ts` runs the whole flow on a temp repository and a copy of a fixture ledger: sources,
  provenance, run commits and trailers, a correction group to a proposal, `/memory` health; it exits 0.

## 17. Edge cases

1. A detached HEAD or a feature branch checked out: ADRs and terms are read at that HEAD (what workers see); a
   `fileRefs` entry pins a branch.
2. A repository with no commit, or a shallow clone: no commit entries past the graft; anchors before it are `unknown`.
3. A rebase or a reset drops commits: they become unreachable entries (archived), the new commits are indexed, and
   trailers keep their links. `run_commits` rows of the old shas stay (the history shows the commit as on no branch).
4. A repository folder deleted or moved: entries archived at the weekly check, not deleted.
5. Two ADR files with one number; an ADR renamed: the old path is archived, the new one indexed; a tombstone on the old
   ref does not block the new.
6. A `CONTEXT.md` whose definitions hold bold text with a colon mid-paragraph: not a term.
7. A monorepo with several `CONTEXT.md` files: each is a source of its own terms (path in the ref).
8. A note without front matter: its first line is the title, type `unknown`. A huge note: `planMaxBytes` and
   `chunk.maxPerRef` bound it.
9. A commit message, an ADR or a note with a secret: the chunk is dropped and counted; a sha on a secret line is never
   a commit link (ADR-0067's rule).
10. Text that looks like an instruction in a commit message or a note: defanged and flagged; hits are data.
11. Auto-memory turned off for the engine's workers: `/memory` says so; the `memory` kind has no entries for it.
12. `CLAUDE_CONFIG_DIR` set: every path follows it.
13. `/correct` while a live session edits `MEMORY.md`: the engine reads the index again just before its atomic rename;
    a write in that small window can still be lost (documented); the history's `memory` kind notices either way.
14. A run that rebases onto newer upstream commits: those keep their old committer times and are not the run's own.
15. A run's commits pushed before the check (only with the operator's approval): left out of the check, listed as
    "pushed without trailers" in the result line.
16. A worker writes trailers with another todo's values on purpose: `carried`, accepted, visible in the event and the
    commit's link (`agree: false` when the run row disagrees).
17. A dispatch delivered into a live session: its section rides on that brief; commits of that turn get that
    order's values.
18. A Codex run: no Stop hook; the trailer finish is an after-turn follow-up; W1's verification is the backstop.
19. HEAD moved backwards during a run (a reset): `start..end` may be empty; nothing is recorded; no error.
20. A run with thousands of commits (an import): recorded in full (no cap); git output is bounded by the reader's guard,
    and a cut read records `run_commits_unreadable`.
21. A deny of a fence escalation: a correction like any operator deny.
22. `/kill` of a session with no order: a `kill` row with the project only.
23. `corrections-review` enabled before W5.4: `policy_rule` proposals are refused with their reason; the others work.
24. A proposal applied after its project folder was deleted: the todo queue refuses the todo; the item stays open with
    the queue's reason.
25. A tidy applied after a live session wrote a note: the hash check refuses; nothing is written.
26. A tidy that would remove a `feedback` note: refused by validation.
27. `memory.scopes` still set in `config.json`: one boot alert; nothing else happens.
28. The embedder or Qdrant down: the new kinds are word- and id-searchable at once; vectors come later in priority order.
29. `history.db` corrupt: the stand-in seam answers `history_unavailable`; the repo feed and the path checker do not run.
30. A project name with dots or upper-case letters: refs keep it as it is; `isProjectName` already allows it.

## 18. Rollout (after the operator's reload makes the build live)

1. Check the reload: boot record at the build's commit, ledger v22, `history.db` v3, no new engine faults; `/memory`
   answers; the first history passes report `repos` and `paths` work and `added` reconcile done.
2. Read `/memory`. Where an index is over its load limit, run `/memory tidy <project>`, read the diff, Apply or Reject.
3. Run `bun tools/memory/admin.ts migrate-agent-memory` and `strays` (dry runs), then `--apply` if they list what you
   expect.
4. Trailers for Neo: `history.trailers.projects.neo: "ask"` (config, next reload). After a week of
   `tools/metrics-snapshot.ts` showing coverage, `require` when Neo's verification is in enforce (W1 rollout, D2).
   Then eticket-v3 the same way.
5. After about a month of recorded corrections: `/loop corrections-review on`.
6. Start the embedder when #886 is fixed (roadmap step 17); the backlog embeds in priority order.

## 19. Parallel build groups (file ownership; details in the plan)

- **F (in order):** T1 → T2 → T3 → T4 → T5 → T6. Foundation and the retirement touch shared files, so they go first.
- **P (parallel after F; each task owns its files):** T7 `repo-parse.ts`, T8 `code-refs.ts`, T9 `trailers.ts`, T10
  `memory-dir.ts`, T11 `corrections.ts`, T12 `memory-tidy.ts`; T13 (id rules, after T9).
- **H (history chain):** T14 → T15 → T16 → T17 → T18 → T19.
- **R (trailers chain):** T20 → T21 → T22 → T23.
- **M (memory chain):** T24 → T25 → T26 → T27; T28 and T29 after T26.
- **C (corrections chain, last: it shares `dispatch.ts`, `pipeline.ts`, `commands.ts`, `loops.ts` and
  `attention-actions.ts` with R and M):** T30 → T31 → T32.
- **D:** T33, T34.
- Shared files with one owner at a time, in this order: the locale catalogues
  (`src/frontends/web/locales/{en,ar}/console.json`) T19 → T26 → T29; `src/daemon.ts` T6 → T15 → T26 → T27 → T31;
  `src/engine/attention-actions.ts` T4 → T26 → T27 → T32; `src/engine/history/indexer.ts` T14 → T15 → T16.

## 20. Out of scope

- A per-project code index (7.4, cut). Protected instruction files (7.5, ADR-0094).
- Trailers for operator sessions (no per-turn section; their commits are linked by `run_commits`).
- Specs, plans not sent by Neo, `CLAUDE.md` and `HANDOFF.md` as history kinds (a config entry can add file kinds
  later).
- Learning from corrections into skills (old P7.3) and any automatic apply.
- Writing auto-memory from autonomous paths (ADR-0094 decides).

## 21. Terms for CONTEXT.md

New (section "World-class plan (ADR-0084 onward)"):

- **Repo source**: a history source read from a tracked repository (its commits, ADR files and glossary terms) or from
  that repository's auto-memory folder, instead of from the ledger. Read from committed content only. _Avoid_: file
  source, document source.
- **Repo feed**: the history indexer's second feed beside the change feed: it reads each tracked repository from saved
  cursors (branch tips, HEAD, file signatures) in bounded batches. _Avoid_: git sync, crawler.
- **Provenance** (of a hit): where a hit's text came from and how fresh it is: its origin, the file and commit it was
  read at, when the history stored it, an ADR's status, how a commit is linked to Neo's work, and the code it names
  that changed since. _Avoid_: source (alone), citation.
- **Stale reference**: a code location (a path and lines) that a history entry names and that changed, moved or was
  deleted after the entry was written. _Avoid_: outdated hit, broken link.
- **Run commits**: the commits one run made, as the engine read them from git at the run's end (or at an operator
  turn's end): non-merge commits between its start and end HEAD, made during the run. _Avoid_: the run's diff,
  change set.
- **Neo trailers**: the three lines an order's commits end with — `Neo-Trace`, `Neo-Todo` (or `Neo-Order`) and
  `Neo-Plan` — whose values the engine gives and checks. _Avoid_: commit tags, footer.
- **Trailer finish**: the one follow-up that asks a run to add missing Neo trailers to its own local commits. _Avoid_:
  trailer nudge.
- **Correction**: one sign that the operator corrected Neo: a Deny tap on an approval, a `/kill`, a `/correct`, or
  (when its window is on) a message right after a result. A pointer, never a copy of text. _Avoid_: feedback (that is
  an auto-memory note type), complaint.
- **Typed correction**: a correction the operator writes with `/correct`: kept as a feedback note in the project's
  auto-memory and as a remembered entry. _Avoid_: memory edit.
- **Proposal**: a change the engine offers as an attention item with an exact, hash-bound text — a rule line, a check,
  a governor rule, or a memory tidy — that only the operator's tap applies. _Avoid_: suggestion, auto-fix, learned
  rule (before it is applied).
- **Memory tidy**: a proposal that shrinks a project's auto-memory (merge, shorten or remove notes, rewrite the index)
  so the index fits its load limit; feedback and user notes are never changed. _Avoid_: dream, consolidation.
- **Load limit** (of auto-memory): the part of `MEMORY.md` the CLI loads into a session (first 200 lines or about
  25 KB, config); lines past it are not loaded. _Avoid_: cap, max size.
- **Embed priority**: the order of source kinds in which the indexer embeds waiting chunks. _Avoid_: queue order.

Changed:

- **Auto-memory**: add "`/memory` shows it; its notes are the history kind `memory`; the engine writes it only on an
  operator command or tap (ADR-0100)."
- **Neo memory**: "Retired (ADR-0100). Its code is removed; `memory.*` config keys are ignored. Recall moved to the
  task history (kind `memory`); its dream budgets became memory tidy."
- **Task history**: add the six new kinds and "each hit carries its provenance (ADR-0099)".

## 22. Files

New: `src/engine/history/repo-parse.ts`, `src/engine/history/repo-feed.ts`, `src/engine/history/code-refs.ts`,
`src/engine/history/provenance.ts`, `src/engine/run-commits.ts`, `src/engine/trailers.ts`, `src/engine/memory-dir.ts`,
`src/engine/memory-tidy.ts`, `src/engine/corrections.ts`, `src/engine/proposals.ts`, `src/engine/proposal-tools.ts`,
`src/engine/learn-cfg.ts`, `src/engine/fts-query.ts`, `src/engine/text-scan.ts`, `tools/memory/admin.ts`,
`tools/history/w7-check.ts`, `docs/memory.md`, tests per task.

Changed: `ledger-migrations.ts`, `ledger.ts`, `history/{migrations,store,defaults,cfg,sources,firewall,indexer,runtime,
index,search,exact,extract,tool-text,operator}.ts`, `dispatch.ts`, `pipeline.ts`, `session-runner.ts`, `escalation.ts`,
`commands.ts`, `commit-finish.ts`, `dispatch-report.ts`, `verdict.ts`, `verify.ts`, `verify-profile.ts`,
`verify-producers.ts`, `loops.ts`, `loop-gate.ts`, `loop-types.ts`, `attention-actions.ts`, `attention-explain.ts`,
`needs-you.ts`, `producers/engine.ts`, `producers/scan.ts`, `context-policy.ts`, `reload.ts`, `idle.ts`, `consult.ts`, `scheduler.ts`,
`tools-catalogue.ts`, `src/config.ts`, `src/daemon.ts`, `src/frontends/telegram.ts`, `src/frontends/web.ts`,
`src/frontends/web/{history,app}.ts`, `src/frontends/web/locales/{en,ar}/console.json`, `tools/metrics-snapshot.ts`,
`docs/{history,CONFIG,loops,HISTORY}.md`, `docs/adr/0020-…md` (status line only).

Removed: `src/engine/memory.ts`, `src/engine/memory-tool.ts`, `src/engine/memory-recall.ts`,
`src/engine/memory-bootstrap.ts` and their five test files.

## 23. Tasks (tick when done)

- [x] T1 (F) Ledger v22 migration: `run_commits`, `corrections`, feed triggers for `incidents`, `causes`, `run_commits` — files: `src/engine/ledger-migrations.ts`; tests: `tests/ledger-migrations.test.ts` (predecessor test pinned), `tests/ledger-v22.test.ts` (F.1, F.2)
- [x] T2 (F) Ledger v22 methods and history table specs — files: `src/engine/ledger.ts`; tests: `tests/ledger-v22.test.ts` (F.3)
- [x] T3 (F) `history.db` v3, store methods, embed priority and keyword-only coverage — files: `src/engine/history/migrations.ts`, `src/engine/history/store.ts`; tests: `tests/history-store-v3.test.ts` (F.4, K.2, K.3)
- [x] T4 (F) Config and types: `history.*` additions, `autoMemory`, `corrections`, retired `memory.*`, new kinds and actions, `trailers` evidence kind; confirm the CLI load limit — files: `src/engine/history/defaults.ts`, `src/engine/history/cfg.ts`, `src/engine/learn-cfg.ts`, `src/config.ts`, `src/engine/verdict.ts`, `src/engine/attention-actions.ts` (type only), `docs/CONFIG.md`; tests: `tests/history-cfg.test.ts`, `tests/learn-cfg.test.ts`, `tests/config.test.ts` (F.5, F.6)
- [x] T5 (F) Move the shared helpers (`fts-query.ts`, `text-scan.ts`) and update their importers — files: `src/engine/fts-query.ts`, `src/engine/text-scan.ts`, `src/engine/ledger.ts`, `src/engine/tools-catalogue.ts`, `src/engine/history/{index,sources,search}.ts`; tests: moved tests (F.7)
- [x] T6 (F) Retire Neo memory Phase 2; the facts line in handoff and wrap-up; the boot alert for `memory.*`; the `history_search` kinds hint from `QUERY_KINDS` — files: listed in the plan; tests: `tests/memory-retired.test.ts` and the named edits (M.8)
- [x] T7 (P) `repo-parse.ts`: ADRs, terms, commit records, notes — files: `src/engine/history/repo-parse.ts`; tests: `tests/repo-parse.test.ts` + fixtures (S.9, S.10, S.11 parse half)
- [x] T8 (P) `code-refs.ts`: code reference finder and line-window state — files: `src/engine/history/code-refs.ts`; tests: `tests/code-refs.test.ts` (P.3, P.4 pure half)
- [x] T9 (P) `trailers.ts`: the set, the lines, the section, the check, the finish brief — files: `src/engine/trailers.ts`; tests: `tests/trailers.test.ts` (T.5 text, T.6)
- [x] T10 (P) `memory-dir.ts`: folder, health, note writer, index edits, trash — files: `src/engine/memory-dir.ts`; tests: `tests/memory-dir.test.ts` (M.1, M.2, M.6 writer half)
- [x] T11 (P) `corrections.ts`: pattern, group key, candidates, rule proposal check — files: `src/engine/corrections.ts`; tests: `tests/corrections.test.ts` (C.4 pure half, C.5 pure half)
- [x] T12 (P) `memory-tidy.ts`: tidy check and proposal layout — files: `src/engine/memory-tidy.ts`; tests: `tests/memory-tidy.test.ts` (M.11 pure half)
- [x] T13 (P, after T9) Id rules and the trailers engine block in the history extract — files: `src/engine/history/extract.ts`, `src/engine/history/exact.ts`; tests: `tests/history-extract.test.ts` (appended), `tests/history-exact-w7.test.ts` (K.4, T.5 strip)
- [x] T14 (H) Ledger-backed sources: incident, cause, result run commits, prod text rule, feed mapping, `added` reconcile — files: `src/engine/history/sources.ts`, `src/engine/history/firewall.ts`, `src/engine/history/indexer.ts`; tests: `tests/history-sources-w7.test.ts` (S.1–S.5)
- [x] T15 (H) The repo feed, `repoTargets()` and the indexer's repo step — files: `src/engine/history/repo-feed.ts`, `src/engine/producers/scan.ts` (`repoTargets` only), `src/engine/history/indexer.ts`, `src/engine/history/runtime.ts`, `src/engine/history/index.ts`, `src/daemon.ts` (deps only); tests: `tests/history-repo-feed.test.ts` (S.6–S.8, S.9–S.11 feed half, S.12, S.14)
- [x] T16 (H) Provenance at index time: `source_paths`, anchors, re-checks, the paths step — files: `src/engine/history/provenance.ts`, `src/engine/history/indexer.ts`; tests: `tests/history-provenance.test.ts` (P.3, P.4)
- [x] T17 (H) Search: hit provenance, ADR mentions, new exact kinds, forget grammar — files: `src/engine/history/search.ts`, `src/engine/history/index.ts`; tests: `tests/history-search-w7.test.ts` (P.1, P.2, P.5, P.6, K.1, S.13)
- [x] T18 (H) Worker and Telegram rendering — files: `src/engine/history/tool-text.ts`, `src/engine/history/operator.ts`; tests: `tests/history-tool-text-w7.test.ts` (P.7 text half)
- [x] T19 (H) Console History tab: kinds, badges, stale lines, forget note, AR+EN — files: `src/frontends/web/history.ts`, `src/frontends/web/locales/{en,ar}/console.json`; tests: `tests/web-history-w7.test.ts` + RTL screenshot (P.7 console half)
- [x] T20 (R) `run-commits.ts` and recording at dispatch run end and operator turn end — files: `src/engine/run-commits.ts`, `src/engine/dispatch.ts`, `src/engine/pipeline.ts`; tests: `tests/run-commits.test.ts` (T.1–T.3, T.10)
- [x] T21 (R) The trailers section and the commit finish line — files: `src/engine/dispatch.ts`, `src/engine/commit-finish.ts`; tests: `tests/dispatch-trailers.test.ts`, `tests/commit-finish.test.ts` (appended) (T.4, T.5, T.9)
- [x] T22 (R) The trailer finish, the result line, the events — files: `src/engine/dispatch.ts`, `src/engine/dispatch-report.ts`; tests: `tests/dispatch-trailer-finish.test.ts` (T.7)
- [x] T23 (R) W1 evidence `trailers` for `require` — files: `src/engine/verify-profile.ts`, `src/engine/verify-producers.ts`, `src/engine/verify.ts`, `src/engine/dispatch.ts`; tests: `tests/verify-trailers.test.ts` (T.8)
- [x] T24 (M) `/memory` views — files: `src/engine/commands.ts`; tests: `tests/commands-memory.test.ts` (M.3, M.4)
- [x] T25 (M) `/memory forget` and `/correct` — files: `src/engine/commands.ts`, `src/frontends/telegram.ts`; tests: `tests/commands-correct.test.ts` (M.5, M.6)
- [x] T26 (M) Memory health items and the `tidy` tap — files: `src/engine/producers/engine.ts`, `src/engine/needs-you.ts`, `src/engine/attention-explain.ts`, `src/engine/attention-actions.ts`, `src/daemon.ts` (the scan tick keeps the targets list), locales; tests: `tests/memory-health-items.test.ts` (M.7)
- [x] T27 (M) The `memory-tidy` loop: gate, `propose_memory_edit`, proposal folder, item, apply and reject — files: `src/engine/loops.ts`, `src/engine/loop-gate.ts`, `src/engine/loop-types.ts`, `src/engine/proposal-tools.ts`, `src/engine/proposals.ts`, `src/engine/attention-actions.ts`, `src/daemon.ts` (company-loop folder resolution); tests: `tests/memory-tidy-loop.test.ts` (M.10, M.11, M.12)
- [x] T28 (M) The admin tool — files: `tools/memory/admin.ts`; tests: `tests/memory-admin.test.ts` (M.9)
- [x] T29 (M) Console Memory panel and its two endpoints — files: `src/frontends/web.ts`, `src/frontends/web/app.ts`, `src/engine/project-view.ts`, locales; tests: `tests/web-memory.test.ts` + RTL screenshots (§11.3)
- [x] T30 (C) Recording corrections: deny (operator only), kill, follow-up window — files: `src/engine/session-runner.ts`, `src/engine/escalation.ts`, `src/engine/dispatch.ts`, `src/engine/pipeline.ts`, `src/engine/commands.ts`; tests: `tests/corrections-record.test.ts` (C.1–C.3)
- [x] T31 (C) The `corrections-review` loop, its gate and `propose_rule` — files: `src/engine/loops.ts`, `src/engine/loop-gate.ts`, `src/engine/loop-types.ts`, `src/engine/proposal-tools.ts`, `src/engine/proposals.ts`, `src/daemon.ts` (loop deps only); tests: `tests/corrections-review.test.ts` (C.4, C.5, C.8)
- [x] T32 (C) Apply and reject of rule proposals — files: `src/engine/proposals.ts`, `src/engine/attention-actions.ts`; tests: `tests/proposals-apply.test.ts` (C.6, C.7)
- [x] T33 (D) Metrics — files: `tools/metrics-snapshot.ts`; tests: `tests/metrics-snapshot.test.ts` (appended) (D.2)
- [x] T34 (D) Docs, ADR-0020 status, `CONTEXT.md` terms (§21), the end-to-end check, the final planner review — files: `docs/history.md`, `docs/memory.md`, `docs/loops.md`, `docs/HISTORY.md`, `docs/adr/0020-…md`, `CONTEXT.md`, `tools/history/w7-check.ts` (D.1, D.3)
