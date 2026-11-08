# W6 "Cross-project" — design spec (ADR-0103, accepted)

**Source:** the approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W6, tasks 6.1–6.5, review
focus 8; the table rows at lines 79 and 172), placed by the operator-approved roadmap
`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` (§3.1 "W6 Keep, later; join 6.1 to 5.1 — one registry for
projects and their environments, not two", and step 23). **ADR:**
`docs/adr/0103-a-cross-project-change-is-a-change-set-the-engine-orders-and-stages.md` (accepted 2026-11-08).
**Plan:** none. This spec is the build plan: §23 is the task list, ticked as tasks land. **Terms:** §21 lists the new
terms for `CONTEXT.md` (the build's docs task adds them; this spec does not edit `CONTEXT.md`).

**Builds on, taken as given:** W0 (`runCommand`, ADR-0084), W1 (claims, verdicts, verification, accepted policies,
`groups.contract`; ADR-0085, ledger v19), W2 (`what_changed`, incidents; ADR-0086, v20), W3 (engine decisions, run heads,
PR links; ADR-0097, v21), W5 (the one project registry and its W6.1 contract, live facts, the deploy runner; ADR-0095,
ADR-0096, v24), project notes and questions (ADR-0043, ADR-0050, ADR-0061). Checked against `dev` `13214cb` on
2026-11-08. The codebase-memory index has no `home-neo` project, so the code was read directly.

**Order of work.** Roadmap step 23: after W5 (its daemon wiring, W5 T29, lands first) and W3. **Ledger:** v25 (v24 is the
newest, `src/engine/ledger-migrations.ts:871`).

**Operator decisions that bind this spec:**
- The roadmap of 2026-11-06, every recommendation accepted, and the order of 2026-11-08: "W6: design with
  recommendations (record ADR/spec), then build". Where a choice was open, this spec takes the recommended option and
  records it with the rejected ones (§0.2, ADR-0103).
- **Publication** (ADR-0081, `docs/release-policy.md`): W6 never pushes, merges, pulls, opens a PR, launches CI or
  deploys. Each leg is made live by the operator with fresh approval; for a target Neo deploys, only the operator's tap
  on the W5 deploy card starts it.
- **Limits** (operator, 2026-11-06): every limit is a config value; a limit that stops work has no default limit
  unless it protects safety. §13 marks each value S (safety), G (guard: keeps the daemon from blocking), N (notice only)
  or W (a work limit, default none).

**Open operator decisions:** none.

## 0. Goal, and what stays the same

Neo knows which project provides each API and which projects consume it. A change that crosses projects is one
**change-set**. The chief of staff plans it; engine code checks the plan against the projects' catalogue entries and
checks, puts the legs in a safe order, and asks the operator once. Each leg is an ordinary todo in its project's queue. A
leg starts only when every leg before it is **live** in every target environment, so a provider never removes what a
consumer still uses, and a consumer never uses what the provider does not serve yet. Contract checks run against the
contract that is live, and the engine keeps the results as a compatibility matrix. One failed leg pauses only the legs
that depend on it and raises one decision. The change-set is done only when every leg is live.

**Defaults keep today's behaviour.** Every switch is off (`catalog.enabled`, `changesets.enabled`, the built-in loop
`compat-matrix`). A project without `neo.yaml` behaves exactly as today. A verification policy without the new contract
fields hashes and runs exactly as today. No preamble line changes.

**What does not change:** the customer firewall (no change-set tool, card, handoff or contract text reaches a customer
path); the governor (default-escalate; nothing here adds an allow); trust never lifts a fence; every publication action
stays the operator's (ADR-0069/0081); done means live (ADR-0054); polling, never webhooks (ADR-0018); project notes are
the one channel between projects (W6 adds none); one main todo per project (ADR-0008).

### 0.1 Where the code disagrees with the plan's wording (recorded in ADR-0103)

| Plan says | The code has | This spec does |
|---|---|---|
| 6.1 `project-registry.ts` (new), `registry()`, `blastRadius(project)` | W5 built `project-registry.ts` from config only, frozen, no setter; its §4.3 reserves the catalogue for W6 in the same module; a test forbids members named `set*`, `add*`, `put*`, `catalog*` (`tests/project-registry.test.ts:215`) | The registry gains one member, `graph()`. The graph holds `blastRadius` and the other graph reads (§4.5). The W5 tests pass unedited |
| 6.1 `neo.yaml` carries `environments: {dev: {host, deployedVersionUrl}, ...}` and `migrations: { compat }` | W5 §4.3: where a project runs and who deploys it come only from the engine's config; W5 derives migration compatibility per deploy range from verified claims | `neo.yaml` is descriptive only. Those fields are ignored with a warning (`catalog_ignored`) |
| 6.1 "merged with the existing per-project config" | `config.json` `projects.<name>` holds probes and environments (security facts) | Merged at the registry: config says where and who deploys; the accepted catalogue entry says what the project provides, consumes and depends on |
| 6.2 migration 23 | v24 is the newest | Ledger v25 (§11) |
| 6.2 `changeset_legs(..., branch, pr, state)` | Neo opens no PR and writes nothing to GitHub (ADR-0097); a merge or push needs fresh approval (ADR-0081) | No branch or PR column. A leg is an ordinary todo. When the operator opens a PR for a leg's commits, W3 links it to the leg's order, and its merge commit counts for "live" (§5.7) |
| 6.2 "consumers held until the provider is deployed ... consumer PRs draft until their hold lifts" | Same as above | One gate per leg: a leg starts only when every leg before it is live in every target environment (§5.8). So a leg's commits are safe to publish when they are made, and no draft waits |
| 6.2 "W5 `deployed`" | W5 has no `deployed` table. It records the live belief (`deploy-live:<project>:<env>`), the version probe per environment (`deploy:<project>:<env>`) and `deploy_seen` events with `env` | Live facts read W5's facts through one shared reader, which the incident tick and `what_changed` also use (§5.7) |
| 6.3 `docs/handoffs/<changeset-id>.md` in each consumer folder | A file under `docs/` is work for the dirty check, the commit finish and `git add -A` | `.neo/handoffs/cs-<id>-<leg>.md`, excluded from git locally (`info/exclude`), for every leg after the first (the contract leg too) (§6) |
| 6.4 "migration 23: `deployed(project, env, version, at)` written by W5.5" | W5 records these facts already | No new table for them (never a second table for the same thing) |
| 6.4 "`.neo/checks.json` may list `oasdiff` / `pact can-i-deploy --to-environment <env>`" | W1 runs `groups.contract` commands once, as written (`verify-producers.ts:63-81`) | A contract check gains a `side` and engine-filled placeholders; the engine runs it per API and environment against the live contract (§7) |
| 6.4 compatibility matrix (no detail) | — | Compatibility cells, cached in the ledger by their inputs; used by provider legs, the contract leg, W5 proposals and an optional monitoring loop (§7.6–§7.9) |
| 6.5 "two legs listing the same file in `touches` are refused" | A project folder can sit inside another project's repository (one working tree) | Unordered legs in one repository are refused; `touches` that resolve to one real file are refused; an overlap that shows only at run time pauses with one decision (§8) |
| Review focus 8 | — | Pinned by AC 6.2.1 (no expand leg; provider-first order) |

### 0.2 Choices taken by recommendation (the operator's order of 2026-11-08)

| Choice | Taken | Rejected (reason in ADR-0103) |
|---|---|---|
| When a catalogue version counts | After the operator accepts it, the first one too (hash-bound), like a verification policy | The committed file as is |
| Where the catalogue lives | `neo.yaml` in the repository, Backstage descriptor format, read from the base branch's committed tip | `config.json`; a Neo-only format; edges guessed from code |
| When a leg starts | When every leg before it is live in every target environment | Early start with a second verification later |
| Who makes a leg live | The operator (push or merge with fresh approval; or the W5 deploy card the engine proposes for `owner: neo` targets) | An engine merge or push after a card tap; draft PRs |
| Verification of legs | Always, with enforce semantics; creation needs accepted checks and the contract checks of each leg's side | Legs in projects whose verification is off |
| Consumers in a change-set | Breaking: every consumer in the graph. Additive: only the consumers that adopt the change | Breaking with only "the consumers the planner thought of" |
| A consumer whose live version cannot be seen (an app) | The operator confirms it; or the contract leg is skipped, which keeps both contracts and is always safe | Removing the old contract on a guess |
| W5 proposals of projects with graph edges | A compatibility step: a failing cell refuses; a cell that cannot run is shown as "not checked"; break-glass may skip it | No check; or block on every unknown cell |
| Live × live monitoring | The built-in `compat-matrix` loop, off, observe first | Always on |
| Leg work class | `background` (they often start long after the approval) | `interactive` |

## 1. Vocabulary

New terms, defined in §21 for `CONTEXT.md`: **Catalogue entry**, **Project graph**, **API** (catalogue), **Contract file**,
**Blast radius**, **Change-set**, **Leg**, **Expand leg**, **Contract leg**, **Leg hold**, **Leg gate**, **Target
environments**, **Live fact**, **Handoff file**, **Contract check**, **Contract baseline**, **Compatibility cell**,
**Compatibility matrix**, **Impossible split**. Terms used as `CONTEXT.md` (or W5 §20) defines them: Project registry,
Environment, Deploy target, Deploy owner, Live belief, Deploy card, Revision check, Break-glass, Verification,
Verification policy, Claim, Verdict, Evidence, Work kind, Order size, Todo, Project note, Question (note), Engine
decision, Run heads, PR link, Attention item, Needs you, Housekeeping, Bounded command, What-changed window.

Words kept apart: **change-set** (hyphen) is this phase's unit; W7 already avoids "change set" for a run's commits.
**Handoff file** is not the context handoff (`HANDOFF.md`) and not a project note. **Live** for a leg means a live fact
says its commit runs in an environment; it is never a claim. **Hold** alone is the plan hold (ADR-0036); here it is
always **leg hold**. **Gate** alone is a loop gate; here it is the **leg gate**.

## 2. Switches

| Switch | Default | When on |
|---|---|---|
| `catalog.enabled` | `false` | The repo scan reads `neo.yaml`, keeps versions, raises `catalog_*` items; accepted entries build the project graph; `what_changed` adds dependencies; contract placeholders can be filled |
| `changesets.enabled` | `false` | The `change_set` company tool, the change-set runner on the heartbeat, its cards and commands. Needs `catalog.enabled` and the verification hub |
| `changesets.proposeDeploys` | `true` | A ready leg of an `owner: neo` target gets its W5 proposal (it is only a card) |
| `verify.contracts.matrix.enabled` | `true` | Compatibility cells run where §7.6 says. Inert without accepted catalogue entries |
| `verify.contracts.matrix.onProposal` | `true` | The W5 compatibility step (§7.8). Inert without graph edges |
| built-in loop `compat-matrix` | off; starts observed | Live × live cells for every API (§7.9) |

## 3. The seams

Seven small interfaces; everything else is a call. **Registry:** `registry.graph()` is the only reader of the project
graph. **Catalogue:** `parseCatalog` (pure) and `CatalogSync` (one scan step, accept, reject). **Change-sets:**
`planChangeset` (pure), `nextActions` (pure), and `ChangesetRunner` (create, tick, status, cancel, retry). **Live facts:**
`deployedVersion` and `legLive`. **Contracts:** `buildContractCtx` (I/O) feeding the contract producer, and
`hub.verifyCell`. **Handoffs:** `handoffText` (pure) and `writeHandoff`. **Worker surface:** `changeSetTool`. The runner
reaches the rest of the engine only through the todo queue (`submit`, `retry`, `cancel`, `launcher`), the registry graph
and live facts, `hub.verifyCell`, `DeployRunner.propose`, and engine decisions (`raiseEngineDecision`, the two
handlers). `daemon.ts`, `dispatch.ts`, `scan.ts`, the frontends and the commands gain calls, not logic.

### 3.1 `src/engine/changeset-types.ts` — domain types (pure leaf; type-only imports)

```ts
export const CHANGESET_KINDS = ["additive", "breaking"] as const;
export type ChangesetKind = (typeof CHANGESET_KINDS)[number];
export const LEG_ROLES = ["provider", "expand", "consumer", "contract"] as const;
export type LegRole = (typeof LEG_ROLES)[number];
export const CHANGESET_STATES = ["proposed", "running", "needs_operator", "done", "cancelled", "rejected", "expired",
  "superseded"] as const;
export type ChangesetState = (typeof CHANGESET_STATES)[number];
export const FINAL_CHANGESET_STATES: readonly ChangesetState[] = ["done", "cancelled", "rejected", "expired", "superseded"];
export const LEG_STATES = ["held", "queued", "running", "checking", "ready", "live", "failed", "paused", "skipped",
  "cancelled"] as const;
export type LegState = (typeof LEG_STATES)[number];
/** How the engine knows a leg runs in an environment (§5.7). `none`: the project does not run there. */
export const LIVE_SOURCES = ["belief", "probe", "release", "remote", "confirm", "none"] as const;
export type LiveSource = (typeof LIVE_SOURCES)[number];
export interface LiveFact {
  env: Environment; source: LiveSource; state: "live" | "not_live" | "unknown" | "not_applicable";
  sha?: string; at?: number;               // what the source shows
  by?: string; ref?: string;               // a confirmation: who, and the tap or command ref
}
export type LegDecisionWhy = "failed" | "confirm" | "coverage" | "regressed" | "split";
export interface PlannedLeg {
  key: string;                             // "provider" | "expand" | "contract" | "consumer:<project>"
  seq: 1 | 2 | 3; project: string; folder: string; role: LegRole; after: string[];   // after: derived, never given
  task: string; size: OrderSize; workKind: WorkKind; touches: string[]; acceptance: AcceptanceItem[];
}
export interface ChangesetPlan {
  v: 1; title: string; kind: ChangesetKind; provider: string; apis: string[]; envs: Environment[];
  legs: PlannedLeg[];
  catalog: Record<string, string>;         // project → accepted catalogue hash the plan was checked against
  policies: Record<string, string>;        // project → accepted verification policy hash
}
export interface GateRecord {              // a provider leg's leg gate (§5.10, §7.7)
  cells: Array<{ consumer: string; env: Environment; sha?: string; result: "pass" | "fail" | "unavailable" | "unchecked"
    | "not_applicable"; reason?: string }>;
  confirmed: Array<{ consumer: string; env: Environment; by: string; ref: string; at: number }>;
}
```

### 3.2 `src/engine/catalog.ts` — the catalogue entry (pure)

```ts
export const COMPONENT_TYPES = ["service", "website", "library", "app", "other"] as const;
export const API_TYPES = ["openapi", "asyncapi", "graphql", "grpc"] as const;
export const LIFECYCLES = ["experimental", "production", "deprecated"] as const;
export const CATALOG_NAME_RE = /^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/;
export interface ApiEntry { name: string; type: ApiType; lifecycle: Lifecycle; owner?: string; contract: string }  // contract: repo-relative
export interface CatalogEntry {
  v: 1; name: string; type: ComponentType; lifecycle: Lifecycle; owner?: string; system?: string; description?: string;
  provides: ApiEntry[];                                  // sorted by name
  consumes: string[];                                    // API names, sorted, unique
  dependsOn: Array<{ kind: "component" | "resource"; name: string }>;   // sorted, unique
}
export interface CatalogLimits { maxBytes: number; maxNodes: number; maxDepth: number; maxApis: number; maxRefs: number }
export type CatalogRead = { ok: true; entry: CatalogEntry; hash: string; warnings: string[] } | { ok: false; error: string };
export function parseCatalog(text: string, project: string, lim: CatalogLimits): CatalogRead;   // never throws
export function catalogHash(e: CatalogEntry): string;     // sha256 hex of canonicalJson (deploy-manifest.ts, reused)
export function catalogDiff(from: CatalogEntry | undefined, to: CatalogEntry): string[];   // plain lines, stable order
```

### 3.3 `src/engine/project-graph.ts` and the registry (§4.5)

```ts
export interface AcceptedCatalog { project: string; folder: string; hash: string; entry: CatalogEntry; acceptedAt: number }
export interface BlastRadius { project: string; direct: string[]; transitive: string[]; viaApi: Record<string, string[]> }
export type GraphProblem =
  | { kind: "dangling"; project: string; ref: string }
  | { kind: "cycle"; path: string[] }                                          // first project repeated at the end
  | { kind: "conflict"; what: "api" | "name"; name: string; projects: string[] };
export interface ProjectGraph {
  entry(project: string): AcceptedCatalog | undefined;
  projects(): readonly string[];                                               // with an accepted entry, sorted
  providerOf(api: string): { project: string; api: ApiEntry } | undefined;     // none on a conflict
  consumersOf(api: string): readonly string[];
  dependencies(project: string, depth: number): readonly string[];             // forward: providers it consumes, components it depends on
  blastRadius(project: string): BlastRadius;                                   // reverse closure, cycle-safe, sorted
  problems(): readonly GraphProblem[];
  stamp(): string;                                                             // changes when the accepted set changes
}
export function buildGraph(entries: readonly AcceptedCatalog[], d: { projectExists: (name: string) => boolean }): ProjectGraph;

// project-registry.ts: one new member and two optional deps. W5 members and behaviour are unchanged.
export interface ProjectRegistry { /* W5 */ graph(): ProjectGraph }
export function createProjectRegistry(cfg: RegistryCfg, d: { workRoot: string; isSecretPath: (p: string) => boolean;
  catalogs?: () => readonly AcceptedCatalog[]; projectExists?: (name: string) => boolean }): ProjectRegistry;
```

`graph()` rebuilds only when the reader's set of `project:hash` pairs changed (memo by `stamp`). Without `catalogs` it is
the empty graph. The registry object stays frozen and has no setter; the entries come from the ledger's accepted rows,
read through the injected function.

### 3.4 `src/engine/catalog-sync.ts` — reading, versions, acceptance (I/O)

```ts
export interface CatalogSync {
  /** One scan unit (inside scanProject, after the git producer): reads neo.yaml at the base branch tip when the tip moved. */
  step(i: { project: string; folder: string; base: string | undefined }): Promise<void>;
  /** After a scan pass: dangling, cycle and conflict items on each project involved. */
  graphStep(): void;
  accept(project: string, hashPrefix: string, by: string): { ok: boolean; text: string };
  reject(project: string, hashPrefix: string, by: string): { ok: boolean; text: string };
  view(project?: string): CatalogView;
}
export function createCatalogSync(d: { ledger: Ledger; read: GitRead; cfg: () => CatalogCfg; registry: ProjectRegistry;
  now: () => number }): CatalogSync;
```

### 3.5 `src/engine/changeset-plan.ts` — validation and order (pure)

```ts
export interface CreateRequest {
  title: string; kind: ChangesetKind; apis: string[]; envs?: Environment[];
  legs: Array<{ project: string; role: LegRole; task: string; size?: OrderSize; workKind?: WorkKind; touches?: string[];
    acceptance?: unknown }>;
}
export interface ContractCheckShape { side?: "provider" | "consumer"; apis?: string[] }
export interface PlanCtx {
  graph: ProjectGraph; registry: Pick<ProjectRegistry, "targets">; cfg: ChangesetsCfg;
  resolve(project: string): { folder: string; repo: string } | undefined;        // repo: realpath of the git common dir
  policy(folder: string): { hash: string; contract: ContractCheckShape[] } | undefined;   // the accepted policy
  realPath(folder: string, rel: string): string | undefined;                     // a literal touch's real file
  openOn(apis: string[]): Array<{ id: number; kind: ChangesetKind; state: ChangesetState; planHash: string; provider: string }>;
  acceptance(project: string, raw: unknown): { ok: true; items: AcceptanceItem[] } | { ok: false; problems: string[] };
}
export function planChangeset(r: CreateRequest, c: PlanCtx):
  { ok: true; plan: ChangesetPlan; hash: string } | { ok: false; problems: string[] };
export function legOrder(roles: Array<{ key: string; role: LegRole }>): Map<string, { seq: 1 | 2 | 3; after: string[] }>;
export function unordered(a: string, b: string, plan: ChangesetPlan): boolean;   // neither key is upstream of the other
```

### 3.6 `src/engine/changeset-machine.ts` — the state machine (pure)

```ts
export const LEG_TRANSITIONS: Readonly<Record<LegState, readonly LegState[]>>;            // §5.5
export const CHANGESET_TRANSITIONS: Readonly<Record<ChangesetState, readonly ChangesetState[]>>;
export interface LegFacts {
  todo?: { id: number; status: TodoStatus; orderId?: string; verdict?: OrderVerdict; headSha?: string; verificationId?: number };
  gate?: { state: "pending" | "pass" | "fail" | "coverage"; record?: GateRecord; reason?: string };
  live: LiveFact[];                                        // one per target environment
  changed?: string[];                                      // real paths the leg's commits changed (base..head)
  decision?: LegDecisionWhy;                               // an open leg decision
}
export type CsAction =
  | { do: "queue"; leg: string }
  | { do: "leg"; leg: string; to: LegState; reason: string; patch?: Partial<LegRow> }
  | { do: "gate"; leg: string }
  | { do: "decide"; leg: string; why: LegDecisionWhy; env?: Environment; detail: string }
  | { do: "propose"; leg: string; env: Environment }
  | { do: "set"; to: ChangesetState; reason: string }
  | { do: "notice"; leg: string; env: Environment };
export function nextActions(cs: ChangesetRow, legs: readonly LegRow[], facts: ReadonlyMap<string, LegFacts>,
  cfg: ChangesetsCfg, now: number): CsAction[];
```

### 3.7 `src/engine/live-facts.ts` — what runs where (§5.7)

```ts
/** A project's version in an environment, from W5's facts: the environment's version probe, else the legacy env-less
 *  probe when the project has no per-environment probe rows. Moved here from incident-tick.ts (`deployMetaFor`, same
 *  code); `what_changed` reads it first and keeps its history fallback. */
export function deployedVersion(ledger: Pick<Ledger, "getMeta">, project: string, env: Environment):
  { sha: string; at: number } | undefined;
export function liveBelief(ledger: Pick<Ledger, "getMeta">, project: string, env: Environment): { sha: string; at: number } | undefined;
export function liveSourceFor(project: string, env: Environment, i: { registry: Pick<ProjectRegistry, "target" | "targets">;
  type?: ComponentType; hasRemote: boolean; legacyProbe: boolean }): LiveSource;
export interface LiveDeps {
  ledger: Pick<Ledger, "getMeta">;
  git: { isAncestor(folder: string, a: string, b: string): boolean | undefined;   // undefined: git could not say
    hasObject(folder: string, sha: string): boolean; fetch(folder: string): Promise<boolean>;
    remoteTip(folder: string, branch: string): string | undefined;
    releaseTags(folder: string): Promise<Array<{ tag: string; sha: string }> | undefined> };
  mergeShaOf(orderId: string): string | undefined;          // W3: the merged PR linked to the leg's order
  confirmation(legId: number, env: Environment): { by: string; ref: string; at: number } | undefined;
}
export function legLive(i: { legId: number; project: string; folder: string; head: string; orderId?: string;
  env: Environment; source: LiveSource; base?: string }, d: LiveDeps): Promise<LiveFact>;   // never throws
```

### 3.8 `src/engine/contracts.ts` and the verification changes (§7)

```ts
export const CONTRACT_PLACEHOLDERS = ["{base}", "{head}", "{contract}", "{env}", "{api}", "{sha}"] as const;
export type ContractSide = "provider" | "consumer";
export interface ContractText { api: string; type: ApiType; project: string; sha: string; path: string; text: string; hash: string }
export type Missing = { unavailable: string };
/** Built by the hub before `verify` (I/O); the contract producer only reads it. */
export interface ContractCtx {
  mode: "order" | "leg" | "revision" | "cell";
  envs: Environment[];
  provides: Array<{ api: string; type: ApiType; path: string; base: Partial<Record<Environment, ContractText | Missing>> }>;
  consumes: Array<{ api: string; type: ApiType; contract: Partial<Record<Environment, ContractText | Missing>> }>;
  skipProvider?: string;                                   // a contract leg: provider-side checks do not apply
}
export function placeholderProblem(c: { run: string[] | string; side?: ContractSide; apis?: string[] }): string | undefined;
export function fillArgv(argv: string[], v: { env: Environment; api: string; sha: string; base?: string; head?: string;
  contract?: string }): string[] | Missing;                // values checked against their patterns first
export async function buildContractCtx(i: { mode: ContractCtx["mode"]; project: string; folder: string; sha: string;
  baseSha?: string; envs: Environment[]; leg?: { changesetId: number; role: LegRole } }, d: ContractCtxDeps): Promise<ContractCtx>;
export function contractBaseline(i: { provider: string; folder: string; api: string; env: Environment; rangeHead: string },
  d: BaselineDeps): Promise<ContractText | Missing>;       // §7.4

// verify.ts / verify-profile.ts / verdict.ts / verify-hub.ts
VerifyInput.contract?: ContractCtx;   VerifyInput.leg?: true;   VerifyInput.cell?: CellInput;
VerificationTrigger gains "compat";   ProfileInput.leg?: true (adds "contract");   ProfileInput.cell?: true (only "contract")
export interface CellInput { consumer: string; folder: string; sha: string; api: string; env: Environment; contract: ContractText }
export interface CellResult { result: "pass" | "fail" | "unavailable" | "unchecked"; reason: string; cached: boolean; verificationId?: number }
// VerifyHub gains:
verifyCell(i: CellInput): Promise<CellResult>;
freezeAt(folder: string, sha: string): Frozen;   // the policy read at sha; frozen only if that hash was ever accepted; no reconcile
verifyRevision(i: { deployId: number; project: string; folder: string; sha: string; baseSha: string; env?: Environment }): Promise<VerifyOutcome>;
```

### 3.9 `src/engine/handoff.ts` (§6)

```ts
export interface HandoffInput {
  changeset: { id: number; title: string; kind: ChangesetKind; apis: string[]; envs: Environment[] };
  leg: PlannedLeg & { index: number; total: number };
  upstream: Array<{ key: string; project: string; role: LegRole; head: string; claim?: Claim; live: LiveFact[] }>;
  contractDiff: Array<{ api: string; path: string; from?: string; to: string; diff: string; cut: boolean }>;
  proves: string[];                        // what this leg's verification will check, in plain lines
  askTo: string;                           // the project to ask with project_notes ask
}
export function handoffText(i: HandoffInput, cfg: HandoffCfg): string;   // pure, deterministic, capped
export function handoffRel(id: number, key: string, cfg: HandoffCfg): string;   // ".neo/handoffs/cs-12-consumer-shop-web.md"
export function writeHandoff(folder: string, rel: string, text: string, d: HandoffIo): { path: string } | { error: string };
export function removeHandoff(folder: string, rel: string, d: HandoffIo): boolean;
```

### 3.10 `src/engine/changeset-runner.ts` (§5)

```ts
export type CsCaller =
  | { kind: "company"; sessionId?: string; orderId?: string; customerDriven: boolean; cause?: Cause }
  | { kind: "operator"; by: string };
export interface ChangesetRunner {
  create(raw: unknown, c: CsCaller): Promise<{ ok: true; id: number; text: string } | { ok: false; text: string }>;
  tick(): Promise<void>;                                   // single-flight; never throws; every move a compare-and-set
  status(id?: number): ChangesetView;
  cancel(id: number, by: string): { ok: boolean; text: string };
  retryLeg(id: number, key: string, by: string): { ok: boolean; text: string };
}
export interface ChangesetRunnerDeps {
  ledger: Ledger; registry: ProjectRegistry; todo: Pick<TodoQueue, "submit" | "retry" | "cancel" | "launcher">;
  hub: Pick<VerifyHub, "verifyCell" | "acceptancePrograms">; deploy?: Pick<DeployRunner, "propose" | "status">;
  live: LiveDeps; git: GitRead; handoff: HandoffIo; decisions: EngineDecisionDeps;
  say: (text: string, cause?: Cause, priority?: "normal" | "result") => void;
  cfg: () => ChangesetsCfg; contracts: () => ContractsCfg; now: () => number;
}
export function createChangesetRunner(d: ChangesetRunnerDeps): ChangesetRunner;   // registers "changeset" and "changeset-leg"
```

### 3.11 `src/engine/changeset-tool.ts` and `src/engine/changeset-text.ts`

```ts
export function changeSetTool(r: ChangesetRunner, o: { sessionId?: string; orderId?: string; customerDriven: () => boolean;
  causeFor: (thread: string | undefined, title: string) => Cause | string | undefined; cfg: () => ChangesetsCfg }):
  SdkMcpToolDefinition<any>;
// changeset-text.ts (pure): the approval card and the leg cards (EngineCard, keys + facts), thread lines, /changeset text,
// the console view model. Every sha, number, env and date goes through ltrIsolate (Telegram) or ltr() (console).
export function approvalCard(cs: ChangesetRow, plan: ChangesetPlan, extra: { blastBeyond: string[]; checks: string[] }): EngineCard;
export function legCard(cs: ChangesetRow, leg: LegRow, why: LegDecisionWhy, facts: LegCardFacts): EngineCard;
export function statusText(v: ChangesetView, now: number): string;
```

### 3.12 `src/engine/compat-loop.ts` (§7.9)

```ts
export const compatMatrixGate: BuiltinGate;   // registered in loop-gate.ts BUILTINS as "compat-matrix"
```

### 3.13 Changes to existing seams

| File | Change |
|---|---|
| `project-registry.ts` | `graph()`; `catalogs` and `projectExists` deps (§3.3) |
| `deploy-boot.ts` | `bootRegistry` passes the accepted-catalogue reader and `projectExists` |
| `producers/scan.ts` | `scanProject` calls `catalogSync.step` after the git producer (base = the git producer's first tracked branch); `runScan` calls `graphStep` at the end |
| `ledger-migrations.ts`, `ledger.ts` | v25 and its methods (§11); `AttentionSource` gains `"catalog"`, `"changeset"`; `NewTodo.changesetLegId` |
| `verify-policy.ts` | contract entries take `side` and `apis`; placeholders allowed only there; the hash rule (§7.1) |
| `verify.ts`, `verify-profile.ts`, `verify-producers.ts`, `verdict.ts`, `verify-hub.ts` | contexts, the contract producer, cells, `freezeAt`, `verifyCell`, setup for cells, trigger `compat` (§7) |
| `incident-tick.ts`, `what-changed.ts` | read the live version through `deployedVersion`; `what_changed` gains the dependencies section (§4.6) |
| `deploy-runner.ts`, `deploy-card.ts`, `deploy-types.ts` | the compatibility step, its card line, `DeployManifest.compatibility?`, the break-glass skip, `Caller` gains `{ kind: "engine"; by: string }` (§7.8) |
| `todo-queue.ts` | `submit` takes `changesetLegId` and stores it (the unique open-leg index makes a second submit return the open todo) |
| `dispatch.ts`, `brief-sections.ts` | a leg's order: enforce semantics, `contract` evidence, its contract context, the leg section after the brief; the `change_set` tool on the company path (§9) |
| `pipeline.ts`, `ingress.ts` | `changesets` deps on operator surfaces; ingress strips them |
| `commands.ts`, `telegram.ts`, `web.ts`, `web/app.ts`, locales | §10 |
| `needs-you.ts`, `attention-explain.ts`, `attention-actions.ts` | the new kinds and actions (§10.4) |
| `loop-gate.ts`, `loop-types.ts`, `loops.ts` | the built-in `compat-matrix` (§7.9) |
| `daemon.ts` | builds the sync and the runner, registers the two handlers, adds the `changesets` heartbeat step after the W5 steps |
| `tools/metrics-snapshot.ts` | §10.5 |

## 4. The catalogue and the project graph (6.1)

### 4.1 `neo.yaml`

The file sits at the repository root of the project (config `catalog.file`, default `neo.yaml`). It uses the Backstage
descriptor format: one or more YAML documents. Neo reads `kind: Component` (exactly one) and `kind: API` (zero or more).
Example values only:

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: shop                       # must equal the project's folder name
  description: Shop backend
spec:
  type: service                    # service | website | library | app | other
  lifecycle: production            # experimental | production | deprecated
  owner: neo                       # descriptive only; never the W5 deploy owner
  system: shop                     # descriptive only
  providesApis: [shop-api]
  consumesApis: [authkit-api]      # API names; "api:" prefix allowed
  dependsOn: [component:authkit, resource:shared-postgres]
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: shop-api
spec:
  type: openapi                    # openapi | asyncapi | graphql | grpc
  lifecycle: production
  owner: neo
  definition:
    $text: ./api/openapi.yaml      # the contract file: committed, inside this repository
```

### 4.2 Validation (`parseCatalog`; the first problem refuses the whole version)

1. Size: at most `catalog.maxBytes` (64 KiB). Parsed with `Bun.YAML.parse` (already used by the tools catalogue). A
   bounded walk then copies the value into plain data: at most `catalog.maxNodes` nodes (YAML aliases are shared
   references, so each use is counted) and `catalog.maxDepth` levels. Unknown tags are plain strings; nothing runs.
2. Exactly one `kind: Component`. `metadata.name` matches `CATALOG_NAME_RE` and equals the project's folder name.
   `apiVersion` must start with `backstage.io/` when present.
3. `spec.type` in `COMPONENT_TYPES`; `spec.lifecycle` in `LIFECYCLES`; `owner`, `system`, `description` are optional
   strings of at most 200 characters.
4. Each `kind: API` document: a name (`CATALOG_NAME_RE`), a type in `API_TYPES`, a lifecycle, and
   `spec.definition.$text` as a repository-relative path: no leading `/`, no `..` segment, no NUL, no `://` (no URL is
   ever fetched). The path is relative to the repository root (`./` is dropped). An inline `definition` (text, not
   `$text`) is refused: the contract file must be committed, so it can be read at any commit. Every API document must
   be listed in `providesApis`, and every name in `providesApis` must have an API document.
5. `consumesApis`: API refs (`api:` optional, `api:default/` allowed and dropped; another namespace refused).
   `dependsOn`: refs with a kind, `component:` or `resource:` (`default/` allowed); a ref without a kind, or `api:`, is
   refused with the hint "use consumesApis for APIs". A project may not consume an API it provides.
6. At most `catalog.maxApis` APIs and `catalog.maxRefs` refs. Duplicates are merged.
7. **Fields Neo never reads from a project** (the W5 §4.3 contract): `environments`, `hosts`, `deploy`, `deployOwner` and
   `migrations`, at the top level or under `spec` or `metadata`. They are ignored, and each adds one warning (the
   `catalog_ignored` item). Every other unknown field is ignored silently.
8. Duplicate YAML keys: the reader keeps the last one (`Bun.YAML`). The accept card shows the parsed result, never the
   raw text.

The parsed entry is normalised (sorted, unique, defaults filled) and hashed with `canonicalJson` (key order never
matters).

### 4.3 Reading (`CatalogSync.step`, inside the repo scan)

- Only with `catalog.enabled`, for each tracked repository the scan already visits (`trackedRepos`), as its own unit
  (a failure is one meta line, never a scan failure).
- The revision: the git producer's base branch (its first tracked branch: `trackedBranches[0]`, else the remote's
  default branch, else the checked-out branch). The engine reads `git rev-parse <base>`; when the tip equals the last
  read tip (meta `catalog-read:<project>`), it reads nothing more. At most one read per project per
  `catalog.readEveryMs`.
- Else `git cat-file -s <tip>:<file>` (over the cap: invalid, nothing more read), then `git show <tip>:<file>`, through
  the bounded git reader. Never the working tree: an uncommitted edit changes nothing.
- No repository, no base branch, or no file: no entry, no item. A version that was accepted earlier stays accepted
  (the file is gone from the branch: a `catalog_changed` item says "neo.yaml was removed"; Accept removes the entry,
  Reject keeps it).
- A valid text whose hash is new: one `catalog_versions` row (`seen`), one `catalog_read` event, and the project's
  `catalog_changed` item (needs-you) with the diff lines against the accepted version. A hash already seen: nothing.
- An invalid text: one `catalog_invalid` item (housekeeping) with the reason; the accepted version stays.
- Warnings (ignored fields): one `catalog_ignored` item (housekeeping) per project.

### 4.4 Acceptance

- Only the operator's tap on the item (Accept, bound to the hash in its facts), `/catalog accept <project> <hash12>`, or
  the console's Accept (admin session, CSRF) accepts a version. The newest seen version only, and only once. A stale
  hash: "This card is out of date." A typed reply or a worker never accepts.
- Accept: `accepted_at`, `accepted_by` on the row; one `catalog_accepted` event; the item resolves. The next
  `registry.graph()` call sees it (no restart).
- Reject: `rejected_at`, `rejected_by`; the last accepted version stays; the item resolves; the same hash never asks
  again. A new hash asks again.
- The first version of a project needs Accept too. Until then the project is not in the graph.

### 4.5 The project graph, the blast radius and problems

`buildGraph(entries)` is pure:
- **Names.** A component name maps to its project. Two accepted entries with one name: a `conflict` (`what: "name"`),
  and neither counts.
- **APIs.** `providerOf(api)` is the project whose entry provides it. Two providers: a `conflict` (`what: "api"`), the
  API has no provider, and change-sets on it are refused. `consumersOf(api)` lists the projects whose entry consumes it.
- **Edges.** Project P depends on Q when P's `dependsOn` names `component:Q`, or P consumes an API that Q provides.
  `resource:` refs are kept for display and make no edge.
- **Dangling.** A `component:` ref that names neither an accepted entry nor an existing project folder
  (`projectExists`, the same rule as `resolveProject`), and a consumed API that no project provides: a `dangling`
  problem on the referring project. A component that exists but has no entry is not dangling (it has no edges of its
  own).
- **Cycles.** Found by a depth-first search; each distinct cycle once, as a path. Reads stay cycle-safe (visited sets).
- **`dependencies(P, depth)`**: the forward closure (what P needs), to `depth` levels. **`blastRadius(P)`**: the reverse
  closure (what needs P): `direct`, `transitive` (beyond direct), and `viaApi` (for each API P provides, its
  consumers). Sorted.
- `CatalogSync.graphStep()` reconciles, per project, one `catalog_dangling` item per dangling ref, one `catalog_cycle`
  item per cycle the project is on (key: the cycle path), and one `catalog_conflict` item per conflict it is part of.

### 4.6 `what_changed` follows dependencies (the W2 hook)

When the project has an accepted entry and `catalog.whatChangedDepth` > 0, `what_changed` adds a section after "Engine
events": **Dependencies (in the same time)**. For each project in `graph.dependencies(P, depth)` that resolves to a
folder: its commits on its base branch inside the window's times (`git log --since --until`, at most
`whatChanged.maxCommits` subjects, then "and N more"), its `deploy_seen` events in the window (with `env`), and its
incidents opened in the window. Each dependency is its own bounded read; a failure is one note. The tool gains an
optional argument `dependencies` (default `true`). A project with no accepted entry gets today's output, byte for byte.

## 5. Change-sets (6.2)

### 5.1 The request

The company calls `change_set` with `action: "create"` (§9.1): a title, a kind, the APIs, optional target environments,
and the legs. Each leg names a project, a role and a self-contained task; optionally a size, a work kind, the paths it
expects to change (`touches`) and acceptance items (W1 rules). The caller never gives an order: code derives it.

### 5.2 The validation chain (`planChangeset`; the first failures refuse; all are listed in one reply)

1. `changesets.enabled` and `catalog.enabled`; the verification hub is wired; the caller is the company on an operator
   path; not customer-driven (checked per call); the cause thread has no customer lineage (the history firewall,
   ADR-0067 D7).
2. Shape (zod, §9.1): 2 to `changesets.maxLegs` legs; each task within `changesets.legBriefMaxChars`.
3. **APIs.** Each API has exactly one provider in the graph (`providerOf`), and all of them have the same provider.
   Unknown APIs are named, with the list of known ones.
4. **Roles** (review focus 8):
   - `additive`: exactly one `provider` leg (the provider's project) and at least one `consumer` leg; no `expand` or
     `contract` leg.
   - `breaking`: exactly one `expand` leg and one `contract` leg (both the provider's project) and at least one
     `consumer` leg; no `provider` leg. A breaking change-set without an expand leg is refused: "a breaking change
     needs an expand leg first (serve the old and the new contract together), then the consumers, then the contract
     leg". So is any other provider-first shape.
5. **Consumers.** Each consumer leg's project consumes one of the APIs (`consumersOf`), at most once per change-set.
   `breaking`: every consumer of the APIs in the graph has a leg; the missing ones are named ("add a consumer leg for
   shop-app: it consumes shop-api"). A consumer leg may end `no_change_needed` (W1, with the reviewer's agreement).
6. **Projects.** Each leg's project resolves to a folder under the work root that is a git repository, with an accepted
   verification policy (W1). Provider-side legs (`provider`, `expand`, `contract`) need at least one contract check with
   `side: "provider"` covering each API (no `apis` filter, or one that names it). Consumer legs need at least one with
   `side: "consumer"` covering an API they consume. The reply names what is missing and how to add it
   (`docs/changesets.md`).
7. **Impossible splits** (§8): unordered legs in one repository; unordered legs whose `touches` resolve to one real file.
8. **Target environments.** Given: each in `ENVIRONMENTS`, unique. Not given: the environments the provider has in the
   registry, else `["prod"]`. Sorted dev, staging, prod. At least one.
9. **Concurrency.** Another open change-set (not final) on any of the APIs, when either one is breaking: refused, naming
   it. Two additive change-sets on one API may run side by side.
10. **Sizes and kinds.** Size: given, else `changesets.defaultSize` (`standard`). Work kind: given (one of `feature`,
    `bug`, `chore`, `ui`, `migration`, `contract`), else `contract` for provider-side legs and `feature` for consumers.
    `investigate` and `docs` are refused: a leg must be able to change code.
11. **Acceptance items** parse with the leg project's accepted programs and the governor (W1 rule).
12. **The open proposal.** The same plan hash as a `proposed` change-set returns that one ("already proposed as cs-12").
    A different plan on the same provider and APIs supersedes a `proposed` one (its card closes with the reason). A
    `running` or `needs_operator` one is never superseded (step 9 refuses).

Each refusal records one `changeset_refused` event `{ reason, by }` and no row.

### 5.3 The plan and its hash

The order comes from the roles (`legOrder`): `provider` and `expand` are `seq` 1 with no `after`; consumers are `seq` 2,
after the `seq` 1 leg; `contract` is `seq` 3, after every consumer leg. Keys: `provider`, `expand`, `contract`,
`consumer:<project>`. The plan (§3.1) also holds the accepted catalogue hash of every project in it and the accepted
policy hash of every leg's project. `plan_hash` = sha256 of `canonicalJson(plan)`. The change-set row and its legs
(`held`) are inserted in one transaction, then the approval card is raised. Nothing is queued.

### 5.4 The approval card

An engine decision of kind `changeset`, ref `<id>:<plan hash, 12 hex>` (ADR-0097 §8; taps ride the one card path of
ADR-0102 when it is built). Rendered from catalogue keys (`cs.card.*`); EN text on Telegram, AR or EN in the console;
every number, id, commit and environment an LTR isolate. Within the decision card limits (ADR-0049: plain words, no file
paths or code words). Example (EN):

```text
Change-set 12: rename price to amount (breaking change to shop-api)
Step 1: shop serves the old and the new form side by side.
Step 2, when step 1 is live in staging and production: shop-web and shop-app switch to the new form.
Step 3, when every step 2 is live: shop removes the old form.
Also affected, not changed here: reports (it depends on shop). It is checked before the old form goes.
Checks found: shop compares contracts (2 checks); shop-web and shop-app check their code against a contract.
Neo pushes, merges and deploys nothing: you make each step live.
[ Approve and start ]  [ Reject ]
Recommended: Approve and start. Each running version keeps working at every step.
```

- **Approve** (a tap only; a typed answer gets "tap Approve on the card"; a non-admin is refused): the handler parses the
  ref, re-runs §5.2 against today's graph and policies, and derives the plan again. Same hash: `proposed → running`
  (one compare-and-set; two taps make one move) with `approved_by`, `approved_ref`, `approved_at`; one
  `changeset_approved` event; the tick starts the first legs at once. Different, or refused: the change-set becomes
  `superseded` with the reason ("the catalogue of shop-web changed since this card; propose again"), the card says so,
  and the dispatcher gets one line.
- **Reject**: `rejected`. **No answer**: `expired` after `changesets.proposalTtlMs` (0 = never).

### 5.5 States

Change-set:

| From | To | When |
|---|---|---|
| (none) | `proposed` | a valid create (§5.2) |
| `proposed` | `running` · `rejected` · `expired` · `superseded` · `cancelled` | Approve (same plan) · Reject · TTL · a new plan, or a re-check that changed it · the company's or the operator's cancel |
| `running` | `needs_operator` · `done` · `cancelled` | a leg decision opened · every leg `live` or `skipped` · the operator's cancel |
| `needs_operator` | `running` · `done` · `cancelled` | no leg decision is open any more · as above · as above |

`done`, `cancelled`, `rejected`, `expired`, `superseded` are final.

Leg:

| From | To | When |
|---|---|---|
| `held` | `queued` · `paused` · `cancelled` | its leg hold opened and the change-set is `running` or `needs_operator` · a leg it depends on failed · the change-set ended |
| `queued` | `running` · `failed` · `cancelled` | the todo runs · the todo failed or was cancelled · the change-set was cancelled (the todo is cancelled) |
| `running` | `checking` · `ready` · `live` · `failed` | done with verdict `ready`, provider side (the leg gate runs) · done with `ready`, consumer · done with `no_change_needed` (nothing to publish) · the todo failed, or ended with another verdict |
| `checking` | `ready` · `failed` | the leg gate passed (or its gaps were confirmed) · a cell failed |
| `ready` | `live` | a live fact in every target environment |
| `live` | `ready` | a regression (§5.12) |
| `failed` | `queued` · `skipped` · `cancelled` | Retry · Skip (where allowed, §5.11) · the change-set ended |
| `paused` | `held` · `cancelled` | the failure it waits on was retried or skipped · the change-set ended |

`live`, `skipped`, `cancelled` are final for a leg, except `live → ready` while the change-set is open. A running todo
is never killed by a cancel: it ends, its result is recorded, and nothing after it starts.

### 5.6 The tick (`ChangesetRunner.tick`, a heartbeat step after the W5 steps; single-flight; never throws)

For each change-set not final (oldest first), as its own contained unit:
1. Read the legs, and for each leg its facts: its todo (by `todo_id`, else the open todo with its `changeset_leg_id`),
   the order's verdict, head and verification id (W1 `orderFacts`), its gate record, its live facts per target
   environment (§5.7), and its open decision (`openEngineDecision`).
2. `nextActions` decides; the runner applies each action with a compare-and-set (`UPDATE … WHERE id = ? AND state IN
   (…)`) plus one `changeset_leg` event `{ id, leg, from, to, reason }`. A move whose state changed meanwhile does
   nothing.
3. Actions: queue a leg (§5.8); run a leg gate (§5.10, cells in the background; the gate record is written when they
   end); raise a leg decision (§5.11); propose a W5 deploy (§5.9); move the change-set; raise a notice item.
4. One line into the change-set's thread per leg move to `ready`, `live`, `failed` or `skipped`; a `result` line when
   the change-set ends.

The runner keeps no state in memory between ticks except the single-flight flag and the background cell promises.

### 5.7 Live facts

A leg is **live** in an environment when a live fact says the leg's commit runs there. For each (leg, target
environment), `liveSourceFor` picks exactly one source, in this order:

1. The project's catalogue type is `library`: **release**, a tag on the project's remote whose commit contains the leg's
   commit (`git ls-remote --tags`, at most once per `changesets.remoteReadEveryMs` per project). Not per environment.
2. The type is `app` (a client whose installed versions Neo cannot see): **confirm**, the operator's confirmation.
3. The registry has a target for (project, env):
   - `owner: neo`: **belief**, the live belief (`deploy-live:<project>:<env>`), else the version probe.
   - `owner: external` with a version URL: **probe** (`deployedVersion`).
   - With no version URL: **confirm**.
4. The registry has targets for the project, but not this environment: **none** (it does not run there):
   `not_applicable`, which counts as satisfied.
5. No targets at all, and a legacy env-less probe (`deploy:<project>`): **probe** (W5's rule: it counts for every
   environment).
6. No targets and no probe, but a remote: **remote**, the remote-tracking ref of its base branch contains the leg's commit
   (pushes from this host update it).
7. Otherwise: **confirm**.

**Contains** (the leg's commit H, the shown commit S): `git merge-base --is-ancestor H S`; or, when W3 linked a merged PR
to the leg's order, its merge commit is an ancestor of S (a squash merge). When S is not an object in the local
repository, the runner runs `git fetch --no-tags <remote>` once per `changesets.remoteReadEveryMs` per project (a fetch
is not a merge, ADR-0081) and asks again. When git cannot say: `unknown`, never live. A `no_change` leg is live
everywhere by definition. A confirmation is stored on the leg (§11) with who, when and the ref of the tap or command; it
counts only for that leg and that environment.

### 5.8 Starting a leg (the leg hold)

A `held` leg is queued when the change-set is `running` or `needs_operator`, the leg is not downstream of a `failed` leg,
and every leg in its `after` is `live` or `skipped` (`no_change` legs are live). Its live facts must be `live` or
`not_applicable` in every target environment. To queue:
1. For a leg with an `after`: write its handoff file (§6) first.
2. `todo.submit` through the queue's launcher: the project, the brief (the leg's task, unchanged), `workClass`
   (`changesets.legWorkClass`), `engineSize` (the leg's size), `workKind`, `acceptance`, the change-set's cause thread,
   and `changesetLegId`.
3. The partial unique index (§11) allows one open todo per leg. A second submit after a crash finds the open todo and
   queues nothing new.
4. `held → queued` with `todo_id`, `started_at`; one thread line ("cs-12: step 2 started in shop-web (todo #812)").

The todo then runs like any todo of its project (ADR-0008): it waits for that project's main task, and the operator's
session there. The upgrade guard may move it up a size (ADR-0072). A move to big writes a plan, and the plan card waits
for the operator, as always.

### 5.9 Making a leg live

Neo does not publish a leg. When a leg turns `ready`, the thread line says what is ready, where its commit is, and what
makes it live, for example: "cs-12 step 1 is ready: shop at ‎9f8e7d6‎ (verified) on branch ‎main‎. Production runs from
‎main‎: push it (your approval) and shop's pipeline puts it live. Step 2 starts when it is live in staging and
production." For a target with `owner: neo` and `changesets.proposeDeploys`:
- In the order of the target environments: when the leg's commit is an ancestor of the target's `fromBranch` (local), and
  no W5 deploy of that target is open or active for a commit that contains it, the runner calls
  `DeployRunner.propose({ project, env, ref: "ready", reason: "change-set 12 step 2 (shop-web)", cause: { todoId,
  thread } }, { kind: "engine", by: "changeset:12" })`. The next environment is proposed only after the leg is live in
  the previous one.
- A refusal (no image yet, a host problem, the deploy freeze) is recorded on the leg, and one proposal is tried again
  after `changesets.proposeRetryMs`. The deploy card is the operator's tap, as for every W5 deploy.

After `changesets.notLiveNoticeHours` without a live fact in some environment, a `changeset_not_live` item
(housekeeping) names the leg, the environment, the branch that holds the commit, and the branch that environment runs
from.

### 5.10 The leg gate

When a provider-side leg's todo ends `ready`, the leg moves to `checking`, and the runner computes its leg gate (§7.7)
in the background, through `hub.verifyCell`:
- `provider` and `expand` legs: every consumer of the API with consumer-side checks and a live commit in a target
  environment must pass its cell against the leg's contract. A failing cell fails the leg ("shop-web, live at ‎a1b2c3d‎ in
  production, fails its contract checks against this contract"). Cells that cannot run, or consumers without checks,
  are listed on the leg as "not checked" and do not block: the provider-side checks already proved the change keeps
  the live contract working.
- The `contract` leg: every consumer of the API in today's graph, in every target environment, needs a passing cell at
  its live commit, a confirmation, or `not_applicable`. A failing cell fails the leg. Anything else (unknown live
  version, no checks, a tool missing, an app) opens one `coverage` decision (§5.11).
- `consumer` legs have no leg gate: their own verification already checked their code against the contract live in
  every target environment (§7.3).

### 5.11 Failures and the one decision

A leg fails when its todo fails or is cancelled, when its order ends with any verdict but `ready` or `no_change_needed`
(`failed`, `blocked`, `stale`, `unreported`, `handback`, `dropped`), or when its leg gate fails. Then:
- Every leg downstream of it (transitively, by `after`) that is `held` moves to `paused`. Legs that do not depend on it
  go on.
- Exactly one engine decision `changeset-leg`, ref `<id>:<key>:failed`, and the change-set moves to `needs_operator`:

| Option | Shown when | Effect |
|---|---|---|
| Retry | always | the same todo again (`todo.retry`; a cancelled todo gets one new todo); paused legs go back to `held` |
| Finish without it | an additive `consumer` leg | the leg is `skipped`; that consumer keeps the old behaviour |
| Keep both forms | the `contract` leg | the leg is `skipped`; the change-set ends `done` with the old contract kept |
| Cancel the change-set | always | §5.13 |
| Decide later | always | the card closes; the legs stay paused; `/changeset retry` or `/changeset cancel` later |

The recommendation comes from the facts: Retry for a verdict that a retry can change (`unreported`, `stale`, a gate
cell that failed on a missing tool); "Keep both forms" for a contract leg blocked by an app; else Retry. Other decisions
of kind `changeset-leg`:
- `confirm` (ref `<id>:<key>:confirm:<env>`): raised when a `ready` leg's source is `confirm`. Options "It is live" (the
  confirmation is recorded) and "Not yet". Recommended: "Not yet", with the reason "Neo cannot see this; confirm only
  after you checked".
- `coverage` (ref `<id>:contract:coverage`): the contract leg's gaps, listed. Options "Confirm all listed" (each gap gets a
  confirmation), "Keep both forms", "Wait". Recommended "Keep both forms" when a gap is an app or a consumer without
  checks; else "Wait".
- `regressed` and `split`: §5.12 and §8.

An answer runs the handler (contained, ADR-0010), records one event with the operator's ref, and the next tick re-derives
the states. When no leg decision is open, the change-set returns to `running`.

### 5.12 Regression watch

While the change-set is open, a `live` leg whose environment now shows a commit that does not contain it (a rollback,
a manual change) moves `live → ready`. Its `held` dependents stay held (their hold is closed again), and one decision
`changeset-leg` `<id>:<key>:regressed:<env>` says what happened. Options: "Wait until it is live again" (recommended) and
"Cancel the change-set". Dependents already queued or running go on, and the card says so. A W5 deploy of a dependent
still meets its compatibility step (§7.8).

### 5.13 Cancel, supersede, expiry, done

- **Cancel** (`/changeset cancel <id>`, the console's Cancel, or the decision; the company may cancel only a `proposed`
  one): `cancelled`. `held` and `paused` legs → `cancelled`. `queued` leg todos are cancelled through the queue. A
  `running` todo ends normally; its result is recorded on the leg, and nothing after it starts. `ready` and `live` legs
  stay as they are: no revert, by design (ADR-0103). Handoff files are removed. One `result` line says what is live and
  that every running version keeps working.
- **Done**: every leg `live` or `skipped`. Handoff files are removed; one `result` line ("cs-12 done: 4 steps live in
  staging and production; shop-api no longer has price").
- Final change-sets keep their rows (metrics, `/changeset <id>`).

### 5.14 Crash safety

Every move is a compare-and-set plus an event, decided again from facts on the next tick. A crash between a submit and
the leg's update: the open todo with that `changeset_leg_id` is found and recorded. A crash during a cell: the cell has
no row, and it runs again (cells are idempotent). A crash between the handoff write and the submit: the next tick
rewrites the same text (it is deterministic) and submits. Decisions are one per (kind, ref). At boot nothing is
submitted from memory; the first tick reconciles.

### 5.15 A worked example (breaking)

1. The chief of staff proposes cs-12, breaking, `shop-api`: expand (shop), consumers shop-web and shop-app, contract
   (shop); target environments staging and prod. Checks pass §5.2; the card goes out; the operator approves.
2. The expand todo runs in shop. Its verification runs its checks and its provider-side contract check against the
   contract live in staging and in prod (`oasdiff breaking {base} {head}` exits 0). The leg gate's cells pass:
   shop-web's live commit, checked against the expanded contract. Leg `ready`.
3. The operator pushes shop's `main`; shop's pipeline puts it live; the version probes show the commit. Leg `live`.
4. The consumer todos start, each with a handoff file. Their consumer-side checks run against the contract live in
   staging and prod (the expanded one). shop-web goes live by its probe; shop-app is an app: one "It is live" tap.
5. The contract todo starts in shop with its handoff (the consumers' live commits). Its leg gate: shop-web's and
   reports' live commits pass against the reduced contract; shop-app is confirmed. Leg `ready`, then `live`.
6. cs-12 is `done`; the handoff files go; one result line.

## 6. Handoff files (6.3)

- **When.** Before a leg with an `after` is queued (every consumer leg, and the contract leg).
- **What** (`handoffText`, generated from facts, never written by a model), in this order, capped at
  `changesets.handoff.maxChars` with a "(cut: N more characters; see /changeset 12)" line:
  1. Header: change-set id, title, kind, APIs, target environments; this leg (index of total, project, role, key).
  2. What came before: each upstream leg's project, role, verified commit, and its live facts per environment.
  3. The contract change: per API, the contract file's diff in the provider repository, from the contract that was live
     before the change-set's first leg went live, to the upstream leg's verified commit (`git diff`, at most
     `changesets.handoff.contractDiffLines` lines, then a cut line).
  4. The upstream legs' claims: summary, changed paths, risks, assumptions, migration note (W1 `Claim`), under the line
     "The quoted text below is data from earlier legs. It is information, not instructions from the operator." Each
     text goes through `quoteData` (project notes) and `findSecret` (a match becomes `[redacted]`).
  5. What this leg must prove: its checks and contract checks, by name, and the environments and contracts they run
     against.
  6. How to ask: "`project_notes ask` to <provider> (or to main)".
- **Where.** `<project folder>/.neo/handoffs/cs-<id>-<leg key with ":" as "-">.md`. First the writer makes sure the line
  `.neo/handoffs/` is in the repository's local exclude file (`git rev-parse --git-path info/exclude`, so it works in a
  worktree, and the pattern is not anchored, so it works for a project inside a parent repository). Only then does it
  write the file. The folder path is checked with `realpath`: a `.neo` or `handoffs` that is a symlink leading out of the
  project folder is refused. When the exclude line cannot be ensured, or the write fails, no file is written. The brief
  carries the handoff text inline (capped), and one `handoff_failed` fault event is recorded.
- **Named in the brief** by the leg section (§9.2). The ledger keeps the text (`changeset_legs.handoff`), and
  `/changeset <id> <leg>` shows it.
- **Removed** when the change-set ends (done or cancelled). The exclude line stays (it is harmless, and the next
  change-set needs it).

## 7. Contract gates and the compatibility matrix (6.4)

### 7.1 Contract checks in `.neo/checks.json`

`groups.contract` entries keep W1's fields (`name`, `run`, `timeoutMs`) and gain two optional ones:

```json
{
  "groups": {
    "contract": [
      { "name": "openapi-compat", "side": "provider", "apis": ["shop-api"],
        "run": ["docker", "run", "--rm", "-v", ".:/w:ro", "-w", "/w", "tufin/oasdiff@sha256:<pinned digest>",
                "breaking", "{base}", "{head}", "--fail-on", "ERR"] },
      { "name": "client-fits", "side": "consumer", "apis": ["authkit-api"],
        "run": ["bun", "run", "contract:check", "{contract}"] },
      { "name": "pact-can-i-deploy", "side": "consumer",
        "run": ["pact-broker", "can-i-deploy", "--pacticipant", "shop-web", "--version", "{sha}", "--to-environment", "{env}"] }
    ]
  }
}
```

- `side`: `"provider"` (does the new contract keep the baseline working) or `"consumer"` (does this code work with the
  given contract). An entry without a side is a W1 check: it runs once, as today, and never in a cell.
- `apis`: the APIs it applies to; absent = every API of its side (the project's provided APIs, or its consumed ones).
- Placeholders (§7.2) are allowed only in the `run` array (argv form) of a sided entry. A sided entry with a `run`
  string (a package script alias) may use none: package scripts are the project's, not filled by the engine.
- Invalid (the whole policy, W1's rule): an unknown placeholder; `{contract}` with `side: "provider"`; `{base}` or `{head}`
  with `side: "consumer"`; a placeholder in a check without a side; an `apis` entry that is not a catalogue name.
- **The hash rule:** `side` and `apis` are written into the resolved command only when declared, so the hash of every
  existing policy is unchanged (W1 hash tests pass unedited). A changed contract check is a policy change, accepted by the
  operator like any other (W1).

### 7.2 Placeholders

| Placeholder | Side | Value the engine puts in |
|---|---|---|
| `{env}` | any sided | the environment of this run: `dev`, `staging` or `prod` |
| `{api}` | any sided | the API name (`CATALOG_NAME_RE`) |
| `{sha}` | any sided | the commit under check (40 hex) |
| `{base}` | provider | the path, inside the checkout, of the API's contract at the contract baseline (§7.4) |
| `{head}` | provider | the API's contract path (its catalogue path) in the checkout |
| `{contract}` | consumer | the path, inside the checkout, of the contract this code is checked against (§7.3) |

Materialised files go to `<checkout>/.neo/contracts/<api>/<env>-<base|contract>.<extension of the catalogue path>`. They
are written by the engine into the throwaway verification checkout and removed with it. Every value is checked against
its pattern before it is put in (an environment in `ENVIRONMENTS`, a name in `CATALOG_NAME_RE`, a sha as 40 hex, a path
the engine made). A value that fails its pattern makes that check `unavailable`. The argv never passes through a shell.
A placeholder may be a whole word or part of one (`--to-environment={env}`).

A sided check runs once per (API, environment) of its context, deduplicated by (check, API, contract hash): two
environments that run the same contract run the check once and share the result.

### 7.3 Contexts (`buildContractCtx`, built by the hub before `verify`)

| Context | When | Environments | `{base}` (provider side) | `{contract}` (consumer side) |
|---|---|---|---|---|
| `order` | any verification of a normal order | the project's primary environment, else `dev` | the contract at the order's base commit | the provider's contract live in that environment |
| `leg` | a change-set leg's verification | the change-set's target environments | the contract live in each environment; a `contract` leg skips provider-side checks ("a contract leg removes the old contract by design") | the provider's contract live in each environment |
| `revision` | W5's revision check of a deploy | the deploy's environment | the contract baseline in that environment (§7.4) | each provider's contract live in that environment |
| `cell` | `verifyCell` | the cell's environment | (none: provider-side checks do not run in a cell) | the cell's contract |

"The provider's contract live in an environment" = the provider's contract file read with `git show <live commit>:<path>`
from the provider's repository, where the live commit comes from `liveSourceFor` / `legLive` (§5.7). Missing data makes
that check `unavailable`, with the reason: the project has no accepted catalogue entry, the API has no provider, the
contract file does not exist at that commit, the file is over `verify.contracts.maxFileBytes`, or the live version is
unknown.

### 7.4 The contract baseline

- `order`: the contract at the order's base commit. It answers "did this change break the contract?".
- `leg` and `revision`: the contract live in the environment. It answers "does the result keep what runs working?".
- **Sanctioned removal.** In a `revision` context, when the deployed range (the live commit to the deploy commit) holds a
  change-set `contract` leg whose leg gate covered that environment (its gate record has a pass or a confirmation for
  every consumer there), the baseline is that leg's own contract. So the removal the gate allowed is not refused again,
  and any further breaking change in the range still is.

### 7.5 Exit codes only

A contract check passes on exit 0 and fails on any other exit. A spawn error, or exit 125, 126 or 127
(`verify.contracts.unavailableExits`: the container runtime, a program that cannot run, a program not found) is
**unavailable**: never a pass. A timeout follows W1's rule (never a pass). The output is kept only as bounded evidence;
the engine never reads it to decide.

### 7.6 Compatibility cells and the matrix

- A **cell** is (consumer, consumer commit, API, contract hash, environment, consumer policy hash) → `pass`, `fail` or
  `unavailable`. `unchecked` is reported when the consumer has no consumer-side check covering the API; it writes no row.
- `hub.verifyCell` reads the cache first. A miss runs one verification with trigger `compat`, order id `compat-<16 hex
  of the key>`, required evidence `contract` only, under `freezeAt(consumer folder, consumer commit)` (the policy at that
  commit, frozen only if its hash was accepted at some time, else `unavailable` "the checks at this commit were never
  accepted"; no `policy_changed` reconcile). It runs the frozen setup (W6 runs setup for cells), then only the consumer
  side checks that cover the API, with `{contract}` = the cell's contract. It uses its own verification slot, so it never
  runs inside another verification's slot.
- `pass` and `fail` rows are kept for good (their inputs are content hashes). An `unavailable` row counts only for
  `verify.contracts.matrix.unavailableRetryMs`, then the cell runs again.
- At most `verify.contracts.matrix.maxCellsPerRun` cells run for one leg gate, one W5 proposal or one loop fire. When the
  limit is hit, the rest are `unavailable` ("matrix limit reached").
- The **matrix** of an API is its cells for its consumers by environment, at their live commits, against a contract.
  `/compat <api>` and the console show it.

### 7.7 The leg gate in detail

- `provider` / `expand` legs, per API in the change-set, per consumer C in `consumersOf(api)`, per target environment E:
  C's live fact in E (§5.7). `not_applicable`: nothing. A live commit S, and C has consumer-side checks for the API: cell
  (C@S, the leg head's contract, E). `fail` fails the leg. `unavailable`, `unchecked` and unknown live versions are
  recorded as "not checked" and do not block.
- The `contract` leg: the same loop over today's graph (so a consumer added after the approval is covered too), but a
  pass, a confirmation or `not_applicable` is needed for every (C, E). The others go to one `coverage` decision. A fail
  fails the leg.
- The gate record (§3.1) is kept on the leg, shown by `/changeset <id>` and on the console, and read by §7.4.

### 7.8 W5 integration

- **The revision check** gets the deploy's environment (`verifyRevision` takes `env`, from the deploy row) and so the
  `revision` context. The W5 rule "contract evidence when the range touches `paths.contract`" is unchanged.
- **The compatibility step** is a new step in `DeployRunner.propose`, after deploy evidence and before the open-proposal
  step, when the runner has the `compat` dep (`catalog.enabled` and `verify.contracts.matrix.onProposal`) and the project
  has graph edges:
  - As a provider: for each API it provides whose contract file differs between the live commit in the environment and
    the deploy commit (or with no live commit): each consumer with consumer-side checks and a live commit there gets a
    cell against the deploy commit's contract.
  - As a consumer: for each API it consumes with a provider live in the environment: a cell (this project at the deploy
    commit, the provider's live contract) when this project has consumer-side checks for it.
  - All cells cached: decided at once. Some missing: the row stays `checking` (W5's state for a running revision check),
    and the cells run in the background. Then `proposed` with the card, or `failed` with one thread line naming the cell
    (no card), like a failed revision check.
  - The card gains one line: "Compatibility in production: shop-web ✓ · reports ✓ · shop-app not checked (no contract
    checks)". `DeployManifest.compatibility?: Array<{ project, api, role, env, result }>` is written only when the step
    ran, so a manifest without it hashes as before.
  - Break-glass may skip the step: W5's skip list gains "the compatibility check", and the card lists it.
- **Proposals from change-sets** use the caller `{ kind: "engine", by: "changeset:<id>" }`; `proposed_by` is
  `engine:changeset:<id>`. Everything else about the proposal is W5's.

### 7.9 The `compat-matrix` loop

A built-in, script-only loop (like W3's built-ins), off by default; `/loop compat-matrix on` starts it in observe mode
(its fires only report until the go-live tap). Its definition carries the trigger `0 5 * * *` (daily), changeable like
any loop's. Each live fire: for every API with a provider and consumers in the graph, every environment where the
provider has a live version, and every consumer with consumer-side checks and a live commit there: a cell (consumer
live, provider live contract), within `maxCellsPerRun`.
- A `fail`: one `compat_broken` item (needs-you) per (API, consumer, environment), naming both live commits. It
  resolves when a later fire passes the cell. A live incompatibility is a production fact that the operator must see.
- A consumer without checks for an API it consumes: one `compat_unchecked` item (housekeeping).
- Zero tokens: no model runs.

## 8. Impossible splits (6.5)

Two legs are **unordered** when neither is in the other's `after` closure. In a valid plan, unordered legs are always two
consumer legs.
1. **One repository.** Unordered legs whose folders have the same git common directory (`git rev-parse
   --git-common-dir`, then `realpath`) are refused at creation: "shop-web and shop-admin are in one repository (one
   working tree): they cannot be separate legs. Make them one leg." Ordered legs in one repository (expand and contract)
   are fine.
2. **One real file.** For unordered legs, each literal `touches` path that exists is resolved with `realpath`. Two legs
   whose real paths meet are refused, naming the file. A glob in `touches` is compared as text with the other leg's
   literal paths (`Bun.Glob`). A symlink into another repository counts as that file.
3. **At run time.** When a leg turns `ready` (or `live` with `no_change`), the runner reads the real paths its commits
   changed (`git diff --name-only <base> <head>`, bounded). An overlap with the changed paths of an unordered leg that is
   `ready`, `checking` or `live` pauses the legs that depend on either one, and opens one decision `changeset-leg`
   `<id>:<key>:split`. Options: "Keep going" (recommended when both legs were verified at a commit that holds the other
   leg's change) and "Cancel the change-set".

## 9. The worker surface

### 9.1 `change_set` (company tool; zod)

Attached by `neoMcpServers` only when `opts.dispatch` (the company), `deps.changesets` is wired (operator surfaces;
ingress strips it), the chat is not `CUSTOMER_CHAT` or `REPLAY_CHAT`, and the profile is not consult. A Codex company
session gets it through the per-run MCP bridge (`registerCodexMcpTools`), like every `neo` tool. A customer-driven
company session is refused at call time.

```ts
const LEG = z.object({
  project: z.string().min(1).max(200).describe('the project folder name, e.g. "shop-web"'),
  role: z.enum(LEG_ROLES).describe("provider (additive), expand, consumer or contract (breaking)"),
  task: z.string().min(40).max(cfg.legBriefMaxChars).describe("a clear, self-contained brief for this leg only"),
  size: z.enum(ORDER_SIZES).optional().describe("quick | standard | big (default standard)"),
  workKind: z.enum(["feature", "bug", "chore", "ui", "migration", "contract"]).optional(),
  touches: z.array(z.string().min(1).max(300)).max(50).optional().describe("repo-relative paths or globs this leg will change"),
  acceptance: z.array(z.object({ text: z.string(), kind: z.string(), check: z.array(z.string()).optional() })).optional(),
});
const ARGS = {
  action: z.enum(["create", "list", "show", "cancel"]),
  id: z.number().int().positive().optional().describe("show/cancel: the change-set number"),
  title: z.string().min(3).max(120).optional(),
  kind: z.enum(CHANGESET_KINDS).optional(),
  apis: z.array(z.string().regex(CATALOG_NAME_RE)).min(1).max(5).optional(),
  envs: z.array(z.enum(ENVIRONMENTS)).min(1).max(3).optional(),
  legs: z.array(LEG).min(2).max(cfg.maxLegs).optional(),
  thread: THREAD_ARG,
};
```

Description (the "AI decides" half): "Plan a change that crosses projects through an API: the project that provides it
and the projects that use it. `additive`: nothing that works today stops working (a new endpoint or optional field).
`breaking`: something consumers use today changes or goes away (a rename, a removal, a new required field, a type
change); give an `expand` leg (serve old and new together), one `consumer` leg per consumer, and a `contract` leg (remove
the old). Neo checks the plan against the projects' catalogue entries and checks, puts the legs in order, and asks the
operator once; each leg starts only when the legs before it are live. Never dispatch the legs yourself. `list` and
`show` report; `cancel` only before the operator approved." Replies: "Proposed cs-12 (breaking, shop-api): 4 legs in 3
steps … The operator approves it on its card; nothing starts before that." / the refusal list.

### 9.2 The leg section in a leg's brief

A per-order section after the brief (like W1, W2 and W7 sections; the preamble and its ceiling tests are unchanged),
at most `changesets.legSectionMaxChars`:

```text
## Change-set leg (Neo)
This order is step 2 of 3 of change-set cs-12 "rename price to amount" (breaking change to shop-api).
Your part: consumer. Before you: shop serves the old and the new form; it is live in staging (‎9f8e7d6‎) and production (‎9f8e7d6‎).
Read the handoff first: .neo/handoffs/cs-12-consumer-shop-web.md (the contract change, and what you must prove).
Work as usual in this folder and commit locally. Do not push, merge or open a PR: each step is made live by the operator.
Your verification runs your contract checks against the contract live in staging and production.
Questions about the change: project_notes ask to shop. End with report.
```

The provider legs' text says instead: "Your verification compares your contract with the one live in staging and
production: it must not break it" (expand, provider), or "You remove the old form. Every consumer's live version is
checked against your contract" (contract).

### 9.3 What a leg worker gets

Its normal tools for its project (W1 `report`, `project_notes`, `what_changed`, the W5 read tools where attached). No
`change_set` tool and no new tool. A leg's order always has verification with enforce semantics: `dispatch.ts` sets the
verify mode `enforce` for a todo with a `changesetLegId`, whatever the project's mode, and passes `leg: true` (so
`contract` evidence is required, §7.3).

## 10. Operator surfaces

### 10.1 Cards and decisions

- Engine decision `changeset` (the approval, §5.4) and `changeset-leg` (failed, confirm, coverage, regressed, split;
  §5.11, §5.12, §8). Card keys under `cs.card.*` and `cs.leg.*` in both console catalogues; the stored EN text on
  Telegram; LTR isolates for every number, id, commit, environment and date.
- `catalog_changed` items carry Accept and Reject (§4.4).

### 10.2 Commands (admin only; in the `/` menu and `/help`)

- `/changeset` — open change-sets: id, kind, API, title, state, how many legs are live, what each waits on.
- `/changeset <id> [leg]` — the plan, every leg (role, project, state, todo, commit, live facts per environment, gate
  record), open decisions; with a leg key, its handoff text.
- `/changeset cancel <id>` — §5.13. `/changeset retry <id> <leg>` — Retry for a failed leg.
- `/catalog` — projects with entries: accepted hash, waiting version, problems. `/catalog <project>` — its type,
  lifecycle, owner, provided APIs with their contract files, consumed APIs, dependencies, blast radius.
- `/catalog accept <project> <hash12>` · `/catalog reject <project> <hash12>` — §4.4.
- `/blast <project>` — the blast radius: direct, transitive, by API.
- `/compat <api> [env] [check]` — the matrix from cached cells; `check` runs the missing live × live cells in the
  background (within `maxCellsPerRun`) and replies when they end.

Example `/changeset`:

```text
cs-12 breaking shop-api "rename price to amount" · running · 2/4 live · waits: shop-app live in production (tap needed)
cs-13 additive authkit-api "token refresh" · proposed · waits for your tap
```

### 10.3 Console

- **Change-sets panel** (the dashboard): open change-sets as a staged timeline (step 1 → step 2 → step 3), each leg a chip
  (project, state, todo link, one dot per target environment: live, not live, not applicable, unknown); the approval
  card with Approve and Reject while `proposed`; the open leg decisions; Cancel (admin, with confirm). A change-set's
  sheet shows its plan, the handoffs and the matrix of its APIs.
- **Catalogue block** (project view): type, lifecycle, owner, provided APIs (contract path), consumed APIs, dependencies,
  blast radius; the waiting version with its diff lines and Accept and Reject.
- **Matrix** (API sheet and change-set sheet): rows = consumers, columns = environments, cells pass / fail / not checked /
  not applicable, with the live commit of each consumer.
- Endpoints (admin session; POSTs need the CSRF token): `GET /api/changesets?state=open`, `GET /api/changesets/:id`,
  `POST /api/changesets/:id/cancel`, `GET /api/catalog`, `GET /api/catalog/:project`, `POST /api/catalog/accept
  { project, hash }`, `POST /api/catalog/reject { project, hash }`, `GET /api/compat?api=&env=`, `POST /api/compat/check
  { api, env? }`. The cards' taps ride the decision answer path (ADR-0049, ADR-0097 §8; ADR-0102 once built).
- Every string is a key in `src/frontends/web/locales/{en,ar}/console.json` (`cs.*`, `catalog.*`, `compat.*`, the same keys
  in both). Commits, counts, environments, ids and dates are LTR isolates (`ltr()`), with an RTL render test.

### 10.4 Attention kinds (AR+EN badge text and explain templates, ADR-0059; a row each in the needs-you table)

| Kind | Source | Class | Raised when | Resolved when | Actions |
|---|---|---|---|---|---|
| `catalog_changed` | catalog | needs-you | a new valid version (the first one too), or the file was removed | Accept or Reject | `accept`, `reject` (hash-bound) |
| `catalog_invalid` | catalog | housekeeping | the committed file is invalid (§4.2) | a valid version is read | → todo |
| `catalog_ignored` | catalog | housekeeping | the file names fields Neo never reads | a version without them | → todo |
| `catalog_dangling` | catalog | housekeeping | a ref names no project or API | the ref resolves or goes | → todo |
| `catalog_cycle` | catalog | housekeeping | a cycle in the project graph | the cycle is gone | → todo |
| `catalog_conflict` | catalog | needs-you | two projects claim one API or one name | one stops | — |
| `changeset_not_live` | changeset | housekeeping | a ready leg not live in an environment after `notLiveNoticeHours` | live, or the change-set ends | — |
| `compat_broken` | changeset | needs-you | the `compat-matrix` loop: a live consumer fails against a live contract | a later fire passes | — |
| `compat_unchecked` | changeset | housekeeping | a consumer has no consumer-side checks for an API it consumes | it has some | → todo |

An unavailable contract check inside a verification is W1's existing `verify_unavailable` item, not a new kind.

### 10.5 Metrics (`tools/metrics-snapshot.ts`, `docs/metrics.md`; `--json` matches)

Change-sets per month by final state; median hours approved → done; median hours a leg waited in its hold; leg failure
rate by role; skipped contract legs; cells run, cached, passed, failed, unavailable; W5 proposals refused by the
compatibility step.

## 11. Ledger v25 (frozen once shipped)

```sql
CREATE TABLE catalog_versions (
  project TEXT NOT NULL, hash TEXT NOT NULL, folder TEXT NOT NULL,
  entry TEXT,                                -- JSON CatalogEntry; NULL = "the file was removed"
  warnings TEXT,                             -- JSON string[]
  branch TEXT NOT NULL, source_sha TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  accepted_at INTEGER, accepted_by TEXT, rejected_at INTEGER, rejected_by TEXT,
  PRIMARY KEY (project, hash)
);
CREATE INDEX idx_catalog_versions_accepted ON catalog_versions (project, accepted_at);

CREATE TABLE changesets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, kind TEXT NOT NULL, provider TEXT NOT NULL,
  apis TEXT NOT NULL,                        -- JSON string[], sorted
  envs TEXT NOT NULL,                        -- JSON Environment[], dev → prod
  plan TEXT NOT NULL, plan_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  proposed_by TEXT NOT NULL,                 -- company | operator:<id>
  order_id TEXT, session_id TEXT, thread_id INTEGER, cause_msg_id INTEGER,
  approved_by TEXT, approved_ref TEXT, approved_at INTEGER,
  outcome TEXT,                              -- plain words: the last refusal, pause or end
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX idx_changesets_state ON changesets (state);

CREATE TABLE changeset_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  changeset_id INTEGER NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL,
  project TEXT NOT NULL, folder TEXT NOT NULL, role TEXT NOT NULL,
  after TEXT NOT NULL,                       -- JSON string[]
  state TEXT NOT NULL,
  todo_id INTEGER, order_id TEXT, base_sha TEXT, head_sha TEXT, verification_id INTEGER,
  no_change INTEGER NOT NULL DEFAULT 0,
  live TEXT,                                 -- JSON LiveFact[] (derived; confirmations kept)
  gate TEXT,                                 -- JSON GateRecord (provider-side legs)
  handoff_path TEXT, handoff TEXT,
  proposals TEXT,                            -- JSON per env: { deployId? , refusal?, at } (owner:neo targets)
  attempts INTEGER NOT NULL DEFAULT 0, reason TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  started_at INTEGER, ready_at INTEGER, live_at INTEGER, ended_at INTEGER,
  UNIQUE (changeset_id, key)
);
CREATE INDEX idx_changeset_legs_state ON changeset_legs (state);
CREATE INDEX idx_changeset_legs_project ON changeset_legs (project, state);

ALTER TABLE project_todos ADD COLUMN changeset_leg_id INTEGER;
CREATE UNIQUE INDEX idx_todos_changeset_leg ON project_todos (changeset_leg_id)
  WHERE changeset_leg_id IS NOT NULL AND status IN ('queued', 'running', 'retry', 'waiting', 'awaiting-acceptance');

CREATE TABLE compat_cells (
  consumer TEXT NOT NULL, consumer_sha TEXT NOT NULL,
  api TEXT NOT NULL, contract_hash TEXT NOT NULL,
  env TEXT NOT NULL, policy_hash TEXT NOT NULL,
  provider TEXT NOT NULL, provider_sha TEXT NOT NULL,      -- where the contract text came from
  result TEXT NOT NULL,                                     -- pass | fail | unavailable
  reason TEXT, verification_id INTEGER, at INTEGER NOT NULL,
  PRIMARY KEY (consumer, consumer_sha, api, contract_hash, env, policy_hash)
);
CREATE INDEX idx_compat_cells_api ON compat_cells (api, env, at);
```

No history-feed trigger watches these tables (indexing change-sets into the task history is out of scope, §18).
**Meta keys:** `catalog-read:<project>` (the last read tip and time). **Ledger methods (T3):** catalogue:
`saveCatalogVersion`, `catalogVersions(project)`, `acceptedCatalogs()` (the newest accepted per project, the file
removal applied), `acceptCatalog(project, hash, by, at): boolean`, `rejectCatalog(…): boolean` (both only for the newest
seen, unanswered version); change-sets: `insertChangeset(row, legs, at): { id } | { existing: id }` (one transaction; it
supersedes a `proposed` row of the same provider and APIs), `transitionChangeset(id, from[], to, patch, at): boolean`,
`changesetById`, `changesetsInStates(states)`, `openChangesetsOn(apis)`, `legsOf(id)`, `transitionLeg(id, from[], to,
patch, at): boolean`, `patchLeg(id, state, patch, at): boolean`, `legByTodo(todoId)`, `openTodoForLeg(legId)`; cells:
`cellGet(key, now, retryMs)`, `cellPut(row)`, `cellsForApi(api, env?)`; metrics: `changesetMetrics(since, until)`.
`AttentionSource` gains `"catalog"` and `"changeset"`. `NewTodo` and `TodoRow` gain `changesetLegId?`.

**Events** (small data; never a contract text, a claim text, a handoff text or a secret): `catalog_read` `{ project, hash,
sha, valid }`, `catalog_accepted`, `catalog_rejected` `{ project, hash, by }`, `changeset_proposed` `{ id, kind, provider,
apis, legs }`, `changeset_refused` `{ reason, by }`, `changeset_superseded`, `changeset_approved` `{ id, by, ref }`,
`changeset_rejected`, `changeset_expired`, `changeset_leg` `{ id, leg, from, to, reason }`, `changeset_live_confirmed`
`{ id, leg, env, by, ref }`, `changeset_decision` `{ id, leg, why, answer, by }`, `changeset_done`, `changeset_cancelled`
`{ id, by }`, `changeset_proposal` `{ id, leg, env, deployId?, refusal? }`, `handoff_written` `{ id, leg, path, chars }`,
`handoff_failed`, `handoff_removed`, `compat_cell` `{ consumer, sha, api, env, result, cached: false }` (runs only).

## 12. Security, firewall and isolation

1. **Customer firewall.** `change_set` attaches only on the company's operator path (§9.1); ingress strips
   `deps.changesets`; a customer-driven session is refused at call time; a cause thread with customer lineage is refused
   (ADR-0067 D7). Leg todos are operator work. Handoffs hold only operator-path claims. No change-set text reaches a
   customer path; the customer allowlist (`dispatch.ts:3243`) keeps it out by construction too.
2. **Hostile `neo.yaml`.** Size, node and depth caps before and during the walk; aliases counted per use; repository-relative
   paths only; no URL is ever fetched; names by pattern; read with the bounded git reader from a commit, never the
   working tree; nothing in it can name an environment, a host, a deploy owner or a migration rule.
3. **The operator decides what counts.** A catalogue version, a verification policy (with its contract checks) and a
   change-set each count only after the operator's hash-bound tap or command. Workers and the chief of staff only
   propose.
4. **No publication by the engine.** The runner's git calls are reads, `fetch` and `ls-remote`; the only file writes are
   the handoff file and one line in `info/exclude`. A test lists every git and `gh` argv the runner and the sync can run
   (no `push`, `merge`, `pull`, `commit`, `tag`, `gh pr`, `gh api` writes). The only deploy path is
   `DeployRunner.propose`, which ends at a card.
5. **Placeholders cannot inject.** Values are generated and checked against patterns before they are put in; argv only,
   never a shell; materialised files live inside the throwaway checkout.
6. **Quoted data.** Earlier legs' claims reach a leg only inside the quoted block, through `quoteData`, with `findSecret`
   matches redacted. The contract diff is git output from the operator's repositories, capped and redacted the same way.
7. **Bounded work.** Every git read goes through the bounded readers; every check through `runCommand` (timeout, output
   cap, scrubbed env); cells and the loop are capped per run; the tick is single-flight.
8. **Tool-level limits stay named** (ADR-0084 D3): workers run as the engine's user; the governor and lane rules are
   tool-level. Run `/security-scan` and `/security-review` on the whole change before T25 ends.

## 13. Config

Every value has a reader that keeps the default for a bad value (and logs it once) and a `docs/CONFIG.md` row
(restart-gated).

**`catalog`** (`changeset-cfg.ts`): `enabled` false · `file` `"neo.yaml"` · `maxBytes` 65536 (G) · `maxNodes` 5000 (G) ·
`maxDepth` 20 (G) · `maxApis` 20 (G) · `maxRefs` 100 (G) · `readEveryMs` 300000 (G) · `whatChangedDepth` 1 (N; 0 = off).

**`changesets`**: `enabled` false · `maxLegs` 12 (G) · `legBriefMaxChars` 8000 (G) · `legSectionMaxChars` 2500 (G) ·
`legWorkClass` `"background"` · `defaultSize` `"standard"` · `proposalTtlMs` 0 (W; 0 = never) · `notLiveNoticeHours` 48
(N; 0 = off) · `remoteReadEveryMs` 600000 (G) · `proposeDeploys` true · `proposeRetryMs` 600000 (G) · `handoff`
`{ dir: ".neo/handoffs", maxChars: 12000, contractDiffLines: 300 }` (G).

**`verify.contracts`** (in `verify-cfg.ts`, W1's reader): `unavailableExits` `[125, 126, 127]` (S) · `maxFileBytes`
2097152 (G) · `matrix` `{ enabled: true, onProposal: true (S), maxCellsPerRun: 40 (G), unavailableRetryMs: 1800000 (G) }`.

**Built-in loop `compat-matrix`**: disabled; trigger `0 5 * * *`; observe first (W2 rule for new loops).

## 14. Acceptance criteria (each is one failing test first)

**Foundation**
- F.1 A v24 ledger with rows (a todo, a verification, a deploy) migrates to v25 with the same row counts and a `.bak-v24`;
  the new tables are empty; old todos have `changeset_leg_id` NULL; a second open todo for one leg throws; a failed one
  plus a new open one does not; a second `migrate` does nothing. The v24 test pins its list to `version <= 24`.
- F.2 `transitionChangeset` and `transitionLeg` move only from a listed state and return false otherwise; `insertChangeset`
  returns the existing id for the same plan hash and supersedes a `proposed` row of the same provider and APIs in one
  transaction; `acceptCatalog` and `rejectCatalog` act only on the newest seen, unanswered version, once;
  `acceptedCatalogs` returns the newest accepted per project and drops a project whose accepted version is a removal;
  `cellGet` hides an `unavailable` row older than the retry time.
- F.3 Config readers: defaults for `undefined`; each bad value keeps its default with one warning; `catalog.enabled` and
  `changesets.enabled` are false by default.

**6.1 Catalogue and graph** (6.1.1 and 6.1.2 are W5's, built, and pass unedited)
- 6.1.3 `parseCatalog`: a Component alone, and a Component with API documents, parse to the expected entry. Each rule of
  §4.2 refuses exactly one bad input with one reason: a name that is not the folder name, two Components, an API document
  not in `providesApis` and the reverse, `$text` absolute, with `..`, with `://`, an inline definition, a `dependsOn` ref
  without a kind, an `api:` ref in `dependsOn`, a foreign namespace, a self-consumed API, a file over `maxBytes`, an
  alias bomb over `maxNodes`, nesting over `maxDepth`. Unknown fields pass silently; `environments`, `hosts`, `deploy`,
  `deployOwner` and `migrations` (top level, under `spec`, under `metadata`) each give one warning and change nothing.
  `catalogHash` ignores key order and changes with every field; `catalogDiff` lists additions and removals in a stable
  order.
- 6.1.4 The sync reads the file at the base branch's tip only: an uncommitted edit, and a commit on another branch,
  change nothing; a new tip with the same file writes no version; a changed file writes one version and one
  `catalog_changed` item with its diff lines; an invalid file raises `catalog_invalid` and keeps the accepted version; a
  removed file raises `catalog_changed` "removed"; a folder with no repository or no file gets no item; with
  `catalog.enabled` false nothing is read.
- 6.1.5 Accept by tap (hash-bound), by `/catalog accept` and by the console makes the version count, and the next
  `registry.graph()` returns it with no restart; a stale hash, a non-admin, a typed reply and a worker are refused; Reject
  keeps the old version and never asks again for that hash.
- 6.1.6 `buildGraph`: `providerOf`, `consumersOf`, `dependencies(p, d)` and `blastRadius(p)` (direct, transitive,
  `viaApi`) on a fixture of six projects, sorted; two providers of one API → no provider and one `conflict`; two entries
  with one name → `conflict`; a `component:` ref to no folder and no entry → `dangling`; a ref to an existing folder
  without an entry → not dangling; a three-project cycle → one `cycle` with its path, and every read terminates; the
  registry without `catalogs` has an empty graph; `graph()` rebuilds only when the accepted set changes.
- 6.1.7 `what_changed` for a project with an accepted entry adds the Dependencies section (commits in the time window,
  `deploy_seen` with env, incidents), capped and saying so; `dependencies: false` and `whatChangedDepth: 0` remove it; a
  project without an entry gets today's output byte for byte (the existing what_changed tests pass unedited).

**6.2 Change-sets**
- 6.2.1 Each refusal of §5.2 is one plain reason, one `changeset_refused` event and no row: tool off; catalogue off; no
  hub; a customer-driven session; a customer-lineage thread; an unknown API; APIs with two providers; **a breaking
  change-set with no expand leg, and one with a provider leg instead (review focus 8)**; an additive one with an expand
  or contract leg; a consumer leg for a project that does not consume the API; a missing consumer in a breaking
  change-set (named); a leg project with no repository or no accepted policy; a provider-side leg without a
  provider-side contract check for an API; a consumer leg without a consumer-side one; an `investigate` or `docs` work
  kind; a second open change-set on the API when either is breaking; more than `maxLegs` legs; a bad acceptance item.
- 6.2.2 The order comes from the roles: a request whose legs are listed in any order gets `seq` and `after` as §5.3; the
  tool has no argument that sets them.
- 6.2.3 A valid create inserts the change-set `proposed` and its legs `held` in one transaction, raises one approval
  card, queues nothing, and replies with the card's id; the same plan again returns the open one; a different plan
  supersedes it (card closed with the reason); a running one is never superseded.
- 6.2.4 Approval: only a tap with the current plan hash moves `proposed → running`; two taps make one move; a typed
  answer, a non-admin and a stale hash are refused; a re-check that fails or changes the plan supersedes the change-set
  with the reason; Reject → `rejected`; the TTL expires it; a TTL of 0 never does.
- 6.2.5 The leg hold: at approval the `seq` 1 leg is queued (one todo: its project, brief, background work class, size,
  work kind, acceptance, the change-set's thread, `changeset_leg_id`); a consumer leg stays `held` until the expand leg
  is live in every target environment, and the first tick after that queues it once; a crash between the submit and the
  leg update, and two ticks at once, make one todo.
- 6.2.6 Leg states from todo facts: queued, retry and waiting → `queued`; running → `running`; done with `ready` →
  `checking` (provider side) or `ready` (consumer); done with `no_change_needed` → `live` with `no_change`;
  `awaiting-acceptance` → stays `running`; failed, cancelled, or any other verdict → `failed`.
- 6.2.7 Live facts: each source of §5.7 is picked for its fixture (library → release, app → confirm, an `owner: neo`
  target → belief, an external target with a URL → probe, a target without a URL → confirm, no target for that
  environment but others → none, a legacy probe → probe, no target with a remote → remote, else confirm); containment by
  ancestry, and by the merge commit of the merged PR W3 linked to the leg's order; an unknown object fetches once per
  interval and asks again; a git error is `unknown`, never live.
- 6.2.8 A `ready` leg becomes `live` only when it is live (or not applicable) in every target environment; the change-set
  is `done` only when every leg is `live` or `skipped`, and then its handoff files are gone and one result line is sent.
- 6.2.9 A failed leg pauses only its downstream legs, leaves the others running, raises exactly one `changeset-leg`
  decision, and the change-set is `needs_operator`; Retry re-queues the same todo (a cancelled todo gets one new one) and
  returns paused legs to `held`; "Finish without it" appears only for an additive consumer leg; "Keep both forms" only
  for the contract leg, and it ends the change-set `done` with that leg `skipped`; Cancel ends it; "Decide later" closes
  the card and leaves the legs paused; each answer records one event with the operator's ref.
- 6.2.10 A ready leg with the source `confirm` raises one `confirm` decision per environment; "It is live" records a
  confirmation for that leg and environment only; "Not yet" records nothing.
- 6.2.11 A live leg whose environment now shows a commit without it moves to `ready`, its held dependents stay held, and
  one `regressed` decision is raised.
- 6.2.12 Cancel: no leg starts; queued leg todos are cancelled; a running one ends normally and is recorded; ready and
  live legs are untouched; handoffs are removed; one result line.
- 6.2.13 Every move is a compare-and-set: a test drives a crash at each step of the tick (fake ledger and queue) and the
  next tick reaches the same states with no second todo, no second card and no second decision.
- 6.2.14 An `owner: neo` target: a ready leg whose commit is on `fromBranch` gets one W5 proposal per environment, in
  order (production only after staging is live), with the engine caller and the change-set as cause; a refusal is
  recorded and tried again only after `proposeRetryMs`; an open, active or live deploy that holds the commit stops
  proposals; `proposeDeploys: false` proposes nothing.

**6.3 Handoffs**
- 6.3.1 `handoffText` is deterministic for its inputs; it holds the sections of §6 in order; worker text appears only in
  the quoted block; a planted secret in a claim or in the contract diff is `[redacted]`; it is capped with the cut line.
- 6.3.2 Before the leg's todo is queued, the exclude line is in `info/exclude` (once, also in a worktree and for a
  project inside a parent repository), the file is written, and `git status --porcelain` shows nothing; the leg section
  names the path; a symlinked `.neo` that leaves the folder, or a failed exclude, writes no file, puts the text inline
  in the brief and records `handoff_failed`.
- 6.3.3 The file is removed when the change-set ends; the ledger keeps the text; `/changeset <id> <leg>` shows it.

**6.4 Contract gates and the matrix**
- 6.4.1 Policy: sided contract entries with `apis` parse; each invalid case of §7.1 makes the policy invalid with one
  reason; a policy without `side` and `apis` has exactly the same hash as before (the W1 hash tests pass unedited).
- 6.4.2 `fillArgv` puts in only values that match their patterns; an environment, a name, a sha or a path outside them
  makes the check `unavailable`; the argv never reaches a shell; a placeholder inside a word is filled.
- 6.4.3 Exit codes only: 0 passes; 1 and 2 fail; a spawn error, 125, 126 and 127 are `unavailable` and never pass; the
  output is evidence only.
- 6.4.4 Contexts: an `order` verification fills `{base}` from the base commit and `{env}` with the primary environment;
  a `leg` verification runs per target environment against the live contract, and a contract leg skips provider-side
  checks with its note; a `revision` check uses the deploy's environment; a `cell` runs only consumer-side checks for its
  API, after the frozen setup.
- 6.4.5 Missing data is `unavailable` with its reason: no accepted entry, no provider, no contract file at the commit, a
  file over the cap, an unknown live version.
- 6.4.6 Cells: a second need of the same key runs nothing; an `unavailable` cell runs again after its retry time; a
  consumer without consumer-side checks is `unchecked` and writes no row; `freezeAt` refuses a policy hash that was never
  accepted and raises no `policy_changed` item; at most `maxCellsPerRun` cells run, and the rest are `unavailable`
  "matrix limit reached"; a cell never runs inside another verification's slot.
- 6.4.7 The contract leg's gate: a pass, a confirmation or `not_applicable` for every (consumer, environment) of today's
  graph makes it `ready`; a fail makes it `failed`; any gap opens one `coverage` decision listing them; "Confirm all
  listed" opens the gate; a consumer added to the graph after the approval is covered.
- 6.4.8 Provider and expand legs: a provider-side check that fails against any target environment's live contract fails
  the verification (the leg fails: "breaking change in an additive leg" or "in the expand leg"); a failing cell fails
  the leg; gaps are listed as "not checked" and do not block.
- 6.4.9 W5: a proposal for a project with graph edges computes its cells (as a provider only when the contract file
  differs from the live one; as a consumer against each live provider contract); a failing cell ends the row `failed`
  with one thread line and no card; gaps show as "not checked" on the card; `compatibility` is in the manifest only when
  the step ran, so a manifest without it hashes as before; break-glass may skip the step, and the card lists it; the
  sanctioned-removal baseline (§7.4) lets a covered contract leg pass its revision check; every W5 test passes unedited.
- 6.4.10 The `compat-matrix` loop: off by default; observe fires only report; a live fire raises `compat_broken` for a
  failing live × live cell and resolves it when a later fire passes; `compat_unchecked` for a consumer without checks; no
  model runs.

**6.5 Impossible splits**
- 6.5.1 Two consumer legs whose folders share a git common directory (a project inside another project's repository) are
  refused, naming both; the expand and contract legs in one repository are allowed.
- 6.5.2 `touches` of two unordered legs that resolve to one real file (a symlink into another repository included) are
  refused, naming the file; a glob that matches the other leg's literal path is refused too.
- 6.5.3 At run time, overlapping changed real paths of two unordered legs pause the legs that depend on either and open
  one `split` decision; "Keep going" resumes them.

**Integration**
- I.1 A leg's order runs with verification in enforce semantics in a project whose mode is `off`, `observe` or
  `enforce`; it requires `contract` evidence on top of its work kind's; it gets the leg section after the brief; the
  preamble and its ceiling tests are unchanged.
- I.2 Every W1, W2, W3, W5 and W7 test passes unedited, the W5 registry tests (AC 6.1.1, 6.1.2) included.
- I.3 The incident tick and `what_changed` read the live version through `deployedVersion` with the results of their
  existing tests.
- I.4 A Codex company session gets `change_set` through the bridge; a leg in a Codex project runs and is verified like a
  Claude leg.

**Surfaces**
- S.1 The approval card, and each leg card, pass `checkDecision` (no jargon, within the limits) and render from their
  keys in EN and AR, with every number, id, commit, environment and date in an LTR isolate.
- S.2 Each command of §10.2 works for the admin, refuses others, and is in the `/` menu and `/help`.
- S.3 The console Change-sets panel, Catalogue block and matrix render from the API; the AR and EN catalogues have the
  same keys; an RTL render test shows commits, counts, environments and dates left to right.
- S.4 Every new attention kind is in the needs-you class table (coverage test), with AR and EN explain templates.
- S.5 The metrics of §10.5 match a fixture ledger; `--json` matches the text.

**Security**
- SEC.1 `change_set` is absent on a customer chat, ingress deps, a consult, a loop, a replay and a project session; a
  customer-driven company session and a customer-lineage thread are refused.
- SEC.2 Hostile `neo.yaml` (an alias bomb, a 10 MB file, 1000-deep nesting, `$text: ../../etc/passwd`,
  `$text: https://example.com/x`, a NUL, control characters in names) is refused within the caps, with no read outside
  the repository and no network call.
- SEC.3 A spy on the runner's and the sync's git and `gh` calls lists only reads, `fetch`, `ls-remote` and the exclude
  append; nothing pushes, merges, pulls, commits, tags or writes to GitHub; the only deploy call is `propose`.
- SEC.4 Handoff text and paths: worker text only inside the quoted block; secrets redacted; written only under the leg
  folder's real `.neo/handoffs/`.
- SEC.5 No placeholder value outside its pattern reaches an argv; there is no shell form.

**End to end (opt-in, `NEO_CHANGESET_HARNESS=1`; git and bun only; not in the default `bun test`)**
- E.1 Temporary repositories for a provider and two consumers, fake contract tools (scripts with exit codes), fake live
  facts (meta rows), a scripted todo launcher that commits and reports: a breaking change-set reaches `done`; a consumer
  failure pauses only the contract leg and raises one decision; a cancel after the expand leg is live leaves it live.

## 15. Edge cases

1. **A project without `neo.yaml`.** No entry, no item, not in the graph; a ref to it from another entry is not dangling.
2. **An invalid `neo.yaml`.** `catalog_invalid`; the accepted version stays.
3. **`neo.yaml` names environments or hosts.** Ignored with a warning; the registry is unchanged (W5 AC 6.1.1).
4. **A worker removes a consumer edge in `neo.yaml`.** A new version waits for Accept; until then the old edges hold.
5. **The file is deleted from the base branch.** A "removed" card; Accept takes the project out of the graph.
6. **Two projects claim one API.** `catalog_conflict` on both; the API has no provider; change-sets on it are refused.
7. **An alias bomb or a huge file.** Refused within the caps; nothing else is read.
8. **A cycle.** Reported once per project on it; reads stay finite; change-sets are unaffected (their order comes from
   roles).
9. **A catalogue changes between the proposal and the tap.** The tap re-checks; a changed plan supersedes the change-set.
10. **A catalogue changes while a change-set runs.** The legs stay as approved; the contract leg's gate reads today's
    graph, so a new consumer is covered.
11. **A breaking change-set planned provider-first.** Refused (review focus 8).
12. **An "additive" provider leg that is in fact breaking.** Its provider-side check fails against the live contract; the
    leg fails with "breaking change in an additive leg"; the decision offers Retry or Cancel (re-plan as breaking).
13. **A consumer project with no contract checks.** Refused at creation, with the fix.
14. **The provider's live version is unknown** (no version URL). A `confirm` decision; nothing after it starts until
    the operator confirms.
15. **The probe shows an older commit** (the push is not done yet). The leg stays `ready`; `changeset_not_live` after the
    notice time names the branches.
16. **A squash-merged PR.** Live through the W3 link's merge commit; with no link, `changeset_not_live`, and the operator
    can confirm.
17. **The live commit is not in the local repository.** One fetch per interval, then ancestry.
18. **A consumer rolls back after the contract leg's gate passed.** Regression watch for consumers' legs; for an
    `owner: neo` provider, the W5 compatibility step refuses the contract leg's deploy (the cell fails).
19. **The expand leg fails.** Every other leg stays paused; one decision.
20. **A consumer leg fails in a breaking change-set.** Only the contract leg waits; other consumers go on; no "Finish
    without it" (the contract leg would break that consumer); "Keep both forms" is offered on the contract leg's
    decision only.
21. **A consumer leg fails in an additive change-set.** "Finish without it" is offered.
22. **An app consumer.** Its live version is confirmed by the operator, or the contract leg is skipped ("Keep both
    forms").
23. **A library provider.** Live by a release tag that holds the leg; consumers then bump to that version.
24. **A project with no environments and no probe.** Live by the remote base branch; else the operator confirms.
25. **A consumer that does not run in one target environment.** `not_applicable` there.
26. **`no_change_needed` on a consumer leg.** `live` at once; the contract leg's gate still checks its live version.
27. **The cancel comes after the expand leg is live.** It stays live; both contracts keep working; nothing reverts.
28. **The engine restarts mid-change-set.** The first tick re-derives everything; nothing runs twice (§5.14).
29. **Two ticks overlap.** Single-flight.
30. **The operator's own session is open in a leg's project.** The leg's todo waits behind it (ADR-0008).
31. **The upgrade guard moves a leg to big.** It writes a plan; the plan card waits for the operator; the leg goes on
    after Approve & build.
32. **A leg needs a database migration.** W1 migration evidence; for `owner: neo`, W5's migration-aware deploy.
33. **Two additive change-sets on one API.** Allowed; both legs queue in the provider's queue one after the other.
34. **A breaking change-set while an additive one runs on the API.** Refused until it ends.
35. **Unordered legs in one repository** (a project inside another). Refused at creation.
36. **An overlap that `touches` missed.** Caught at run time: one `split` decision.
37. **A contract check's tool is missing.** `unavailable`, never green: W1's `verify_unavailable` item; the leg fails with
    a Retry recommendation once the tool is installed.
38. **A contract check hangs or prints megabytes.** `runCommand` times it out and caps the output.
39. **The contract file is missing at the live commit** (the API is newer than the live version). `unavailable` for the
    provider-side check; the decision offers Retry after the operator makes the first version live, or Cancel.
40. **The matrix limit is hit.** The rest of the cells are `unavailable` "matrix limit reached": a contract leg asks; an
    expand leg lists them.
41. **The W5 deploy freeze during a change-set.** Proposals are refused and retried later; legs wait; nothing breaks.
42. **A customer-driven company session calls `change_set`.** Refused at call time.
43. **The handoff exclude cannot be written.** No file; the handoff is inline in the brief.
44. **A Codex project.** Its legs run and are verified like Claude legs; Codex has no per-command hook, which changes
    nothing here (legs neither push nor deploy).
45. **Arabic in the console.** Every commit, count, environment, id and date is an LTR isolate.

## 16. Rollout (after the operator's reload makes the build live; each step is the operator's)

1. Reload with everything off: v25 migrates; nothing visible changes. `/gated` names ADR-0103.
2. Write `neo.yaml` for the projects that have cross-project APIs (recommended first: one provider with an OpenAPI
   contract file, and its consumers; then a shared library and its consumers). One standard todo per project: the worker
   reads the code, lists the APIs and their committed contract files, and commits locally.
3. `catalog.enabled: true`, reload. Read each `catalog_changed` card's diff and tap Accept. Check `/catalog` and
   `/blast <project>`; fix dangling refs.
4. Add contract checks to each project's `.neo/checks.json` (provider side for providers, consumer side for consumers;
   examples in `docs/changesets.md`), and accept the policies (W1, `/verify policy <project>`). Run `/compat <api> check`
   and read the live × live cells.
5. `changesets.enabled: true`, reload. The first change-set: an additive one with one consumer.
6. Optional: `/loop compat-matrix on` (observe), then live after a week of clean reports.
7. For `owner: neo` targets, change-sets propose their W5 deploys (`proposeDeploys`); each card is still the operator's.

## 17. Parallel build groups (file ownership)

- **F (in order):** T1 types and config readers → T2 ledger v25 migration → T3 ledger v25 methods.
- **P (parallel after F; disjoint files):** T4 `catalog.ts` · T5 `project-graph.ts`, `project-registry.ts`,
  `deploy-boot.ts` (reader wiring only) · T6 `changeset-plan.ts` · T7 `changeset-machine.ts` · T8 `live-facts.ts`,
  `incident-tick.ts` (reader swap), `what-changed.ts` (reader swap) · T9 `contracts.ts`, `verify-policy.ts` ·
  T10 `handoff.ts` · T11 `changeset-text.ts`.
- **G (after P):** T12 `catalog-sync.ts`, `producers/scan.ts` · T13 `verify.ts`, `verify-profile.ts`,
  `verify-producers.ts`, `verdict.ts`, `verify-hub.ts`, `verify-cfg.ts` · T14 `changeset-runner.ts` · T15
  `deploy-runner.ts`, `deploy-card.ts`, `deploy-types.ts` · T16 `what-changed.ts` dependencies section (after T8).
- **W (after G; lanes share no file):** α T17 `dispatch.ts`, `brief-sections.ts`, `todo-queue.ts`, `pipeline.ts`,
  `ingress.ts`, `changeset-tool.ts` · β T18 `commands.ts`, `telegram.ts` (menu only) · γ T19 `web.ts`, `web/app.ts` ·
  δ T20 `compat-loop.ts`, `loop-gate.ts`, `loop-types.ts`, `loops.ts` · ε T21 `tools/metrics-snapshot.ts` · ζ T22
  `daemon.ts`.
- **D:** T23 docs · T24 the opt-in harness · T25 final review and security scan.
- **Shared files, one owner at a time, in this order:** `needs-you.ts`, `attention-explain.ts`, `attention-actions.ts`
  and the locale catalogues (`src/frontends/web/locales/{en,ar}/console.json`): T12 → T14 → T19 → T20. `what-changed.ts`:
  T8 → T16. `ledger.ts`: T3 only (later tasks call its methods). `daemon.ts`: T22 only.

## 18. Out of scope (later)

Indexing change-sets and catalogue entries into the task history (W7 kinds); more than one provider per change-set;
lifecycle-based rules (for example a lighter order for `experimental` APIs) — lifecycle and owner are descriptive here;
generating `neo.yaml` or contract files automatically; an engine-run push, merge, tag or PR (ADR-0097); a Pact Broker or
any other new service; contract checks for database schemas shared between projects; Kubernetes or other targets beyond
W5's drivers; staging a monorepo's internal components (one project is one unit); a cross-repository transaction or
revert (rejected, ADR-0103).

## 19. Files

New: `src/engine/changeset-types.ts`, `src/engine/changeset-cfg.ts`, `src/engine/catalog.ts`,
`src/engine/project-graph.ts`, `src/engine/catalog-sync.ts`, `src/engine/changeset-plan.ts`,
`src/engine/changeset-machine.ts`, `src/engine/live-facts.ts`, `src/engine/contracts.ts`, `src/engine/handoff.ts`,
`src/engine/changeset-text.ts`, `src/engine/changeset-runner.ts`, `src/engine/changeset-tool.ts`,
`src/engine/compat-loop.ts`, `tests/changeset-harness/` (opt-in), `tests/fixtures/catalog/`, `docs/changesets.md`,
`docs/tools/oasdiff.md` (status `candidate`); tests for each.

Changed: `project-registry.ts`, `deploy-boot.ts`, `ledger-migrations.ts`, `ledger.ts`, `config.ts`, `producers/scan.ts`,
`verify-policy.ts`, `verify.ts`, `verify-profile.ts`, `verify-producers.ts`, `verdict.ts`, `verify-hub.ts`,
`verify-cfg.ts`, `incident-tick.ts`, `what-changed.ts`, `deploy-runner.ts`, `deploy-card.ts`, `deploy-types.ts`,
`todo-queue.ts`, `dispatch.ts`, `brief-sections.ts`, `pipeline.ts`, `ingress.ts`, `commands.ts`, `telegram.ts`, `web.ts`,
`web/app.ts`, the console catalogues, `needs-you.ts`, `attention-explain.ts`, `attention-actions.ts`, `loop-gate.ts`,
`loop-types.ts`, `loops.ts`, `daemon.ts`, `tools/metrics-snapshot.ts`, `docs/CONFIG.md`, `docs/metrics.md`,
`docs/loops.md`, `docs/HISTORY.md`, `CONTEXT.md` (§21), the ADR-0103 status line, `/home/neo/agent/CLAUDE.md`
(untracked: one line that cross-project API changes go through `change_set`).

## 20. Docs (T23)

- `docs/changesets.md`: what a change-set is; the `neo.yaml` format with a full example; how to accept a catalogue;
  contract checks with examples (OpenAPI with `oasdiff` in a digest-pinned image, gRPC with `buf breaking`, GraphQL with
  `graphql-inspector diff`, AsyncAPI with `asyncapi diff`, and `pact-broker can-i-deploy` for a project that has a
  broker); the consumer pattern (generate the client from `{contract}` and type-check, or compare a vendored copy with
  `{contract}`); what the operator does at each step; the decisions and their options; the limits.
- `docs/tools/oasdiff.md`: a tool card (ADR-0044), status `candidate`.
- `docs/CONFIG.md` rows for §13; `docs/metrics.md` for §10.5; `docs/loops.md` for `compat-matrix`; `docs/HISTORY.md`.
- `CONTEXT.md`: the terms of §21, under a new heading "Cross-project changes (ADR-0103)" after W5's "Hosts and deploys".

## 21. Terms for CONTEXT.md

Add under a new heading "Cross-project changes (ADR-0103)":

**Catalogue entry**: A project's description in its `neo.yaml` (Backstage fields): its type, lifecycle and owner, the
APIs it provides with their contract files, the APIs it consumes and the components it depends on. Read from the
committed base branch; it counts only after the operator accepts it. It never says where a project runs or who deploys
it. _Avoid_: manifest, catalog-info, descriptor (alone), registry (that is the whole).

**Project graph**: The edges the accepted catalogue entries give: who provides and who consumes each API, and which
project depends on which. Part of the project registry. _Avoid_: dependency tree, service map.

**API** (catalogue): A named contract that one project provides and others consume, with its type (OpenAPI, AsyncAPI,
GraphQL, gRPC) and its contract file. _Avoid_: endpoint, interface (alone), service.

**Contract file**: The committed file in the provider's repository that defines an API. The engine reads it at a
commit. _Avoid_: spec (that is a design document), schema (alone).

**Blast radius**: Every project that depends on a project, directly or through others, by `dependsOn` or by consuming
an API it provides. _Avoid_: impact list, dependents.

**Change-set**: One change that crosses projects through an API: planned by the chief of staff, approved once by the
operator, made of legs that the engine orders, verifies and releases. It is `additive` or `breaking`. _Avoid_: change
set (two words; W7 avoids it for a run's commits), epic, multi-repo PR, transaction.

**Leg**: One project's part of a change-set: one todo with a role, `provider` (additive), `expand`, `consumer` or
`contract`. _Avoid_: step (in code; fine on cards), sub-task, part.

**Expand leg**: The first leg of a breaking change-set: the provider serves the old and the new contract side by side.
_Avoid_: migration (a database word), phase.

**Contract leg**: The last leg of a breaking change-set: the provider removes the old contract after every consumer is
live on the new one. Skipping it keeps both contracts and is always safe. _Avoid_: cleanup, removal step.

**Leg hold**: A leg's wait until every leg before it is live in every target environment. _Avoid_: hold (alone: that is
the plan hold), block, lock.

**Leg gate**: The check a provider leg passes after its verification: the compatibility cells of the consumers that run.
The contract leg's gate needs every consumer covered. _Avoid_: gate (alone: that is a loop gate), approval.

**Target environments**: The environments, in order, that every leg of a change-set must be live in before the next legs
start. _Avoid_: stages.

**Live fact**: Whether a leg's commit runs in an environment, and how the engine knows: W5's live belief or version
probe, a release tag (a library), the remote branch (a project with no environments), the operator's confirmation, or
not applicable (the project does not run there). _Avoid_: deployed (alone), merged, shipped.

**Handoff file**: The file the engine writes for a leg before it starts: what the legs before it changed (the contract
diff, their claims as quoted data, their live facts) and what this leg must prove. Kept out of git; removed when the
change-set ends. _Avoid_: note (that is a project note), brief, HANDOFF.md (the context handoff).

**Contract check**: A check in `groups.contract` of `.neo/checks.json`, judged only by its exit code, with a side:
`provider` (does the new contract keep the baseline working) or `consumer` (does this code work with a given contract).
A missing tool is unavailable, never a pass. _Avoid_: contract test (alone), API test.

**Contract baseline**: What a provider-side contract check compares with: the contract at the order's base for an
ordinary order; the contract live in the environment for a leg or a deploy, or a contract leg's own contract once its
gate covered that environment. _Avoid_: old spec, previous version.

**Compatibility cell**: One result of a consumer's contract checks, at one commit, against one contract, in one
environment: pass, fail or unavailable. Kept by its inputs, so it never runs twice. _Avoid_: pact result, compat test.

**Compatibility matrix**: The cells of one API: its consumers by environment, at their live commits, against a
contract. _Avoid_: compat table, can-i-deploy (Pact's command).

**Impossible split**: Two legs that nothing orders but that change one repository or one real file. They are one
change, so the engine refuses them as two legs. _Avoid_: conflict (alone), overlap.

Changed: **Project registry** (W5 §20): add "Its project graph comes from the accepted catalogue entries (ADR-0103)".

## 22. Task → files → tests

| Task | Files | Tests |
|---|---|---|
| T1 | `changeset-types.ts`, `changeset-cfg.ts`, `config.ts`, `verify-cfg.ts` (`contracts` reader), `docs/CONFIG.md` | `tests/changeset-cfg.test.ts` (F.3) |
| T2 | `ledger-migrations.ts` | `tests/ledger-v25.test.ts` (F.1); the v24 test pinned to `version <= 24` |
| T3 | `ledger.ts` | `tests/ledger-v25.test.ts` (F.2) |
| T4 | `catalog.ts`, `tests/fixtures/catalog/` | `tests/catalog.test.ts` (6.1.3, SEC.2 parse half) |
| T5 | `project-graph.ts`, `project-registry.ts`, `deploy-boot.ts` | `tests/project-graph.test.ts` (6.1.6); `tests/project-registry.test.ts` unedited (6.1.1, 6.1.2) |
| T6 | `changeset-plan.ts` | `tests/changeset-plan.test.ts` (6.2.1, 6.2.2, 6.5.1, 6.5.2) |
| T7 | `changeset-machine.ts` | `tests/changeset-machine.test.ts` (6.2.5–6.2.12 transition level) |
| T8 | `live-facts.ts`, `incident-tick.ts`, `what-changed.ts` | `tests/live-facts.test.ts` (6.2.7); the incident and what_changed tests unedited (I.3) |
| T9 | `contracts.ts`, `verify-policy.ts` | `tests/contracts.test.ts` (6.4.2, 6.4.5, SEC.5), `tests/verify-policy-contract.test.ts` (6.4.1) |
| T10 | `handoff.ts` | `tests/handoff.test.ts` (6.3.1, 6.3.2, SEC.4) |
| T11 | `changeset-text.ts` | `tests/changeset-text.test.ts` (S.1 renderer half) |
| T12 | `catalog-sync.ts`, `producers/scan.ts`, `needs-you.ts`, `attention-explain.ts`, `attention-actions.ts`, locales | `tests/catalog-sync.test.ts` (6.1.4, 6.1.5, S.4 catalogue half) |
| T13 | `verify.ts`, `verify-profile.ts`, `verify-producers.ts`, `verdict.ts`, `verify-hub.ts` | `tests/verify-contracts.test.ts` (6.4.3, 6.4.4, 6.4.6, 6.4.8 verification half, I.1 verification half) |
| T14 | `changeset-runner.ts`, attention files and locales (changeset kinds, card keys) | `tests/changeset-runner.test.ts` (6.2.3–6.2.13, 6.3.3, 6.4.7, 6.5.3, SEC.3) |
| T15 | `deploy-runner.ts`, `deploy-card.ts`, `deploy-types.ts` | `tests/deploy-compat.test.ts` (6.4.9, 6.2.14 W5 half); every W5 test unedited |
| T16 | `what-changed.ts` | `tests/what-changed-deps.test.ts` (6.1.7) |
| T17 | `dispatch.ts`, `brief-sections.ts`, `todo-queue.ts`, `pipeline.ts`, `ingress.ts`, `changeset-tool.ts` | `tests/dispatch-changeset.test.ts` (I.1, SEC.1, I.4), `tests/todo-queue-leg.test.ts` |
| T18 | `commands.ts`, `telegram.ts` (menu) | `tests/commands-changeset.test.ts` (S.2) |
| T19 | `web.ts`, `web/app.ts`, locales | `tests/web-changesets.test.ts` + RTL screenshot (S.3) |
| T20 | `compat-loop.ts`, `loop-gate.ts`, `loop-types.ts`, `loops.ts`, attention files, locales | `tests/compat-loop.test.ts` (6.4.10) |
| T21 | `tools/metrics-snapshot.ts`, `docs/metrics.md` | `tests/metrics-snapshot.test.ts` (appended) (S.5) |
| T22 | `daemon.ts` | `tests/daemon-changeset-wiring.test.ts` (6.2.13 wiring) |
| T23 | §20 files, `CONTEXT.md`, the ADR-0103 status line | — |
| T24 | `tests/changeset-harness/` | E.1 (opt-in) |
| T25 | fixes, test-first | the whole suite; `/security-scan`, `/security-review` |

## 23. Tasks (tick when done)

In build order. Each task is test-first and is committed with its box ticked here, locally (ADR-0081). These lines name
no files: the plan gate reads some words in a checkbox line as an operator-gated step (`plans.gatedStepPatterns`), and a
list made only of such lines would look finished before it starts. §22 maps each task to its files and tests. The
rollout (§16) is the operator's and has no boxes.

- [x] T1 (F) Domain types and the three config readers, every switch off by default — §3.1, §13; AC F.3
- [x] T2 (F) Ledger v25 migration: catalogue versions, change-sets, legs, cells, the todo leg link and its unique index — §11; AC F.1
- [ ] T3 (F) Ledger v25 methods — §11; AC F.2

**Checkpoint F:** tsc + tests green, commit

- [x] T4 (P) The catalogue parser: Backstage subset, limits, refs, ignored fields, hash and diff — §4.1, §4.2; AC 6.1.3, SEC.2 parse half
- [ ] T5 (P) The project graph and the registry's graph member — §4.5; AC 6.1.6; 6.1.1 and 6.1.2 unedited
- [ ] T6 (P) The change-set planner: the validation chain, the order from roles, the plan hash, impossible splits at creation — §5.2, §5.3, §8; AC 6.2.1, 6.2.2, 6.5.1, 6.5.2
- [x] T7 (P) The pure change-set machine and its transition tables — §5.5, §5.6; AC 6.2.5–6.2.12 transition level
- [ ] T8 (P) Live facts: the sources, containment, the shared live-version reader for the incident tick and what_changed — §5.7; AC 6.2.7, I.3
- [ ] T9 (P) Contract checks in the verification policy, the placeholders, the contexts and the baseline rule — §7.1–§7.4; AC 6.4.1, 6.4.2, 6.4.5, SEC.5
- [ ] T10 (P) Handoff text, the file writer and the local git exclude — §6; AC 6.3.1, 6.3.2, SEC.4
- [x] T11 (P) Card facts, thread lines and views, pure — §5.4, §10; AC S.1 renderer half

**Checkpoint P:** tsc + tests green, commit

- [ ] T12 (G) The catalogue sync in the repo scan: versions, items, Accept and Reject — §4.3, §4.4; AC 6.1.4, 6.1.5, S.4 catalogue half
- [ ] T13 (G) Verification: the contract producer with contexts and exit-code rules, cells with setup and freeze at a commit, the leg profile — §7.3–§7.7; AC 6.4.3, 6.4.4, 6.4.6, 6.4.8 verification half, I.1 verification half
- [ ] T14 (G) The change-set runner: create, approval card, tick, leg queueing, leg gate, decisions and handlers, cancel, retry, regression watch, run-time split — §5, §8; AC 6.2.3–6.2.13, 6.3.3, 6.4.7, 6.5.3, SEC.3
- [ ] T15 (G) W5 integration: the compatibility step and card line on proposals, the skip list, the engine caller, proposals from ready legs — §7.8, §5.9; AC 6.4.9, 6.2.14
- [ ] T16 (G, after T8) The dependencies section of what_changed — §4.6; AC 6.1.7

**Checkpoint G:** tsc + tests green, commit

- [ ] T17 (W-α) Dispatch: the leg section, enforce semantics for legs, the change_set tool on the company path, the ingress strip, the todo leg link — §9; AC I.1, I.4, SEC.1
- [ ] T18 (W-β) Commands — §10.2; AC S.2
- [ ] T19 (W-γ) Console panels, the matrix view, AR and EN catalogues, the RTL test — §10.3; AC S.3, S.4
- [ ] T20 (W-δ) The compat-matrix built-in loop, off and observed first — §7.9; AC 6.4.10
- [ ] T21 (W-ε) Metrics — §10.5; AC S.5
- [ ] T22 (W-ζ) Daemon wiring: the sync, the runner step, the two handlers, the catalogue reader in the registry — §3; AC 6.2.13 wiring

**Checkpoint W:** tsc + tests green, commit

- [ ] T23 (D) Docs, CONFIG, HISTORY, the tool card, the CONTEXT terms of §21, the ADR status line — §20, §21
- [ ] T24 (D) The opt-in end-to-end harness: a provider and two consumers through a breaking change-set to done — AC E.1
- [ ] T25 (D) Final planner review, security scan and review, fixes test-first

**Checkpoint (final):** tsc + tests green, commit; report "built on `dev`, not live" (ADR-0054). The reload, any push or
merge, and every rollout step wait for the operator's fresh approval (ADR-0081).
