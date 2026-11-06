# W5 "Act across hosts" — design spec (ADR-0095, ADR-0096, both proposed)

**Source:** the approved plan `docs/superpowers/plans/2026-11-02-world-class-coding-agent.md` (W5, tasks 5.1–5.7; review
focus 6, 7 and 11; decisions 6 and 7), joined with W6.1 (one registry for projects and their environments, roadmap
`docs/superpowers/plans/2026-11-06-neo-status-and-roadmap.md` §3.1), and absorbing the Codex production-launch grants
plan (ADR-0076, "cut and folded into W5", `docs/HISTORY.md`, 6 Nov 2026). **ADRs:**
`docs/adr/0095-production-is-reached-only-through-engine-owned-deploy-tools-over-a-forced-command-user.md` and
`docs/adr/0096-a-deploy-is-a-migration-aware-state-machine-only-an-operator-tap-advances.md` (both proposed; accepted
when the operator approves the plan). **Plan:** `docs/superpowers/plans/2026-11-06-wcca-w5.md` (approval required).
**Terms:** §20 lists the new terms for `CONTEXT.md` (this design does not edit it). Builds on W0 (`runCommand`,
ADR-0084), W1 (claims, verification, accepted policies; ADR-0085, ledger v19) and W2 (`deploy_seen`, incidents,
`what_changed`, the production data-policy gate; ADR-0086/0087, ledger v20), taken as given.

**Order of work.** W5 builds **after W4** (roadmap decision D5 (a): W4, then W5, then W3 narrowed). It also builds
**after todo #1194** (configurable limits) lands: #1194 has uncommitted edits in `config.ts`, `dispatch.ts`,
`session-runner.ts`, `worker-env.ts` and `worker-profile.ts`, and W5 changes the same files. Ledger: the coordinator
reserved **v22** for W5 (W4 takes v21, W3 v23).

**Operator decisions that bind this spec:**
- **Decision 6** — taken as the world-class plan recommends (W5 brief, 6 Nov 2026): a forced-command `neo-deploy` user on
  every remote host, its key held by the engine; this replaces the ADR-0070 identity exception for deploys; no host
  runs a worker.
- **Decision 7** — the governor's prod rule set: this spec designs it and recommends concrete rules (§7). It is the first
  content of `policy_rules`. It takes effect when the operator approves the plan, and starts in observe mode (§16).
- **Decision 2** (ADR-0084 D3): workers keep running as the engine's own user. Every fence in this spec is tool-level.
  §5.9 states what that leaves open and what bounds it.
- **Publication** (ADR-0081, `docs/release-policy.md`): W5 never publishes without fresh operator approval for the
  specific action. Every deploy has its own card; only the operator's tap on that card starts it, and the card states
  the action and its automatic effects. Installing or updating the shim on a server is a release with its own OK, and
  the operator does it himself (§16).
- **Limits** (operator, 6 Nov 2026): every limit is a config value; a limit that stops work defaults to "no limit"
  unless it protects safety. §13 marks each value as safety, guard (keeps the daemon from blocking) or notice.

**Open operator decisions:** none new. Decision 5 (ADR-0087, the production telemetry data policy) decides whether
`deploy_logs` may return production log lines; until then it may not. The rollout choices in §16 (the first target,
moving a project to `owner: neo`, retiring the general prod key) are the operator's, each with a recommendation.

## 0. Goal, and what stays the same

Neo knows every host and every environment of every project in one registry. A worker reaches staging and production
only through tools the engine owns. A change reaches a server only as a **deploy**: the operator approved its card, it
runs images built from a verified revision, it knows its database migrations, it proves its health over two windows,
and it rolls back by itself only when that is safe. Everything is recorded, and a crash never makes a step run twice.

**Defaults keep today's behaviour.** Every switch is off (`deploy.enabled`, `policy.prodRules: "off"`,
`neoEnv.enabled`). With no `hosts` in config, nothing contacts any server. A project's existing `deployedVersionUrl`,
`healthUrl` and `deployBranch` work exactly as today. No preamble line changes. The one rule that is on as soon as a
remote host with a key is configured is the floor rule `deploy-identity` (§7.1): it only removes power, and only
around the new key.

**What does not change:** the customer firewall (no deploy tool, card or log line reaches a customer path); the
governor stays default-escalate and every new rule only makes a decision stricter; trust never lifts a fence; `git push`
and every other publication action stay operator-only (ADR-0069/0081); done means live (ADR-0054); polling, never
webhooks (ADR-0018).

### 0.1 Where the code disagrees with the plan's wording (recorded in ADR-0095 and ADR-0096)

| Plan says | The code has | This spec does |
|---|---|---|
| 5.1 `config.ts hosts: { <name>: { ssh, dockerContext?, env, projects: string[] } }` | Per-project settings live in `projects.<name>`; `registry.ts` is the session registry | `hosts` holds host facts only. Each project's environments name their host (`projects.<name>.environments.<env>.host`): one direction, no second project list. The module is `project-registry.ts`, the file W6.1 planned |
| 5.1 migration 22: `hosts(name, env, last_heartbeat, versions JSON)` | — | The `hosts` table keeps observed facts only; declared facts stay in config |
| 5.1 "`producers/probe.ts` heartbeats through the `health` tool" | Probes run in the repo scan | The version and health URL probes stay in the scan, per environment; the host heartbeat is its own engine step (§5.8) |
| 5.1 "`deploy:<project>:<env>` replaces `deploy:<project>`" | W2 reads `deploy:<project>` and `deploy_seen` | Per-environment meta keys. The primary environment is mirrored to the old key. `deploy_seen` gains `env`, and W2's readers filter by it (§8.11) |
| 5.2 tools `deploy_propose`, `prod_logs`, `prod_health` | ADR-0087 owns production telemetry; the data-policy gate exists | Tools `deploy_status`, `deploy_health`, `deploy_logs` (data policy applies), `deploy_propose`. No `prod_` prefix: staging and remote dev targets use the same tools |
| 5.2 "a key readable by the engine uid only (W0.5)" | W0.5 declined (ADR-0084 D3): workers run as the engine's user | A floor rule, `from=`, the forced command, host-owned config, digest pinning and unknown-op detection bound the key; the gap stays named (§5.9) |
| 5.2 "the shim accepts only `pull\|up\|rollback\|logs\|health <project>`" | — | Nine verbs (§5.5). A rollback is `up` with the previous digests. The request is one base64url JSON token, never shell words |
| 5.3 "`SessionStart` hook writes it to `CLAUDE_ENV_FILE`" | The SDK `env` option is the environment of every Bash call | `NEO_ENV` comes through the worker env. No hook is added; a write to `$CLAUDE_ENV_FILE` is denied (floor `neo-env`) |
| 5.3 "`NEO_ENV` from the registry for the folder" | No worker runs on a remote host (decision 6) | `NEO_ENV` is the local host's environment (dev, or staging). A folder cannot be more prod than its host |
| 5.4 "`deploy/prod/**` → deny on autonomous paths, ask otherwise" | A repo write reaches a server only through an approved deploy or an approved push | Not a governor rule. The card lists the changed production config files instead (§8.3) |
| 5.4 `policy_rules` "old P4.1 shape" (allow, ask, block) | Global constraint: a new rule only makes the governor stricter | No allow effect: `deny`, `ask` (a fence escalation), `ask_trusted` (today's plain escalation), `off`. Built-in rows are seeded at boot; floor rules live in code |
| 5.4 "a prod host … `ssh <prod>` … deny on autonomous, ask otherwise" | Autonomous paths already deny every escalation (`onEscalation: "deny"` on loop, consult and ingress paths) | `ask` is a fence escalation: the operator decides on operator paths; autonomous paths deny it by the existing rule |
| 5.5 "`deploying` requires a `ready` verdict at that sha" | A release commit is often a merge commit that no order verified | Deploy evidence = a passing verification at exactly that commit under the accepted policy, from an order's verification or a **revision check** the engine runs (§8.2) |
| 5.5 "`migration_compat: backward\|forward_only` from the migration kind's evidence" | W1 claims carry `migration.compat` per order; one deploy spans many orders | Compatibility per deploy range, from the claims of the orders that touched each migration file; adds `none` and `unknown`; `unknown` counts as forward-only (§8.6) |
| 5.5 `approved_by_msg` | An approval is released only by its card (ADR-0071) | Approved by a tap on the card (Telegram or console) bound to the manifest hash; no typed approval |
| 5.6 "`force: true` + a cause id" | — | `breakGlass: { reason }` plus a cause; a two-step admin tap; a fixed list of what it may skip and what it never skips (§8.9) |
| 5.7 "SOPS/age or `.env` 0600 on the prod host" | Hosts hold `.env` files and Coolify's secret store | W5 states the rule and checks the dev side (`/audit`, §12.5). It does not introduce SOPS |
| ADR-0076 one-use Codex production grants | Design only; nothing built | Superseded: Codex reaches servers only through the same engine tools (§9.3) |

## 1. Vocabulary

New terms, defined in §20 for `CONTEXT.md`: **Project registry**, **Host**, **Environment**, **Deploy target**,
**Deploy owner**, **Target service**, **Deploy shim**, **Host config**, **Deploy key**, **Host job**, **Deploy**,
**Deploy manifest**, **Deploy card**, **Deploy evidence**, **Revision check**, **Migration compatibility**, **Health
window**, **Severe breach**, **Soft breach**, **Automatic rollback**, **Live belief**, **Host drift**, **Unknown host
op**, **Break-glass**, **Deploy freeze**, **Policy rule**, **Floor rule**, **Prod endpoint**, **NEO_ENV**. Existing
terms used as `CONTEXT.md` defines them: Escalation, Fence escalation, Trust, Verification, Verification policy, Claim,
Evidence, Incident, What-changed window, Attention item, Needs you, Decision card, Publication action, Fresh
publication approval, Host environment, Bounded command, Running build.

Words kept apart: **release** is the todo queue's word, so a change on a server is a **deploy**. **Service** alone is the
upgrade guard's folder, so a container on a host is a **target service**. **Drift** alone is the git producer's branch
kind, so a server that runs something other than what Neo recorded shows **host drift**. **Plan** is a plan file, so what
the operator approves is a **deploy manifest**. **Staging** the environment is never the integration branch.

## 2. Switches

| Switch | Default | When on |
|---|---|---|
| `hosts` (registry) | `{}` | Hosts exist. A remote host is contacted only after the operator's first `/hosts check <name>` (§5.8) |
| `projects.<name>.environments` | absent | Per-environment probes and deploy targets. Absent: the project behaves as today |
| `deploy.enabled` | `false` | Deploy tools attach on operator paths; proposals, cards and the stepper run |
| `policy.prodRules` | `"off"` | `"observe"`: built-in rules record matches and change nothing; `"enforce"`: they decide |
| `neoEnv.enabled` | `false` | `NEO_ENV` in every worker env; floor rule `neo-env` |

Floor rules have no switch of their own: `deploy-identity` is on whenever a remote host with a key is configured;
`neo-env` is on whenever `neoEnv.enabled` is true. Operator-added policy rules always enforce.

## 3. The seams

Five seams, each a small interface. **Registry:** `createProjectRegistry(cfg)` is the only reader of hosts and
environments. **Host access:** `HostTransport.call(host, verb, request)` is the only way the engine talks to a host;
the deploy shim on the host is its only peer, and both sides share one protocol module. **Policy:** `policyHit()` inside
the governor's one `decide()`. **Deploys:** `DeployRunner` (`propose`, `answer`, `tick`, `status`, `freeze`) over a pure
state machine (`nextAction`). **Worker surface:** `deployTools()` attached in `neoMcpServers`. `daemon.ts`,
`dispatch.ts`, `governor.ts`, `scan.ts`, the frontends and the commands gain calls, not logic.

### 3.1 `src/engine/deploy-types.ts` — domain types (pure leaf; type-only imports)

```ts
export const ENVIRONMENTS = ["dev", "staging", "prod"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export type DeployOwner = "external" | "neo";
export type DeployKind = "deploy" | "rollback";
export type MigrationCompat = "none" | "backward" | "forward_only" | "unknown";

export const DEPLOY_STATES = ["checking", "proposed", "approved", "deploying", "verifying", "rolling_back", "live",
  "rolled_back", "failed", "rollback_failed", "needs_operator", "rejected", "expired", "superseded", "cancelled"] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];
export const OPEN_STATES: readonly DeployState[] = ["checking", "proposed"];
export const ACTIVE_STATES: readonly DeployState[] =
  ["approved", "deploying", "verifying", "rolling_back", "needs_operator", "rollback_failed"];
export type DeployStep = "preflight" | "pull" | "backup" | "migrate" | "up" | "window1" | "window2" | "rb_up" | "rb_window";

export interface HostSsh { address: string; port: number; user: string; key: string; hostKey: string }
export interface HostEntry {
  name: string; env: Environment; local: boolean; ssh?: HostSsh;  // ssh: remote hosts only
  addresses: string[]; aliases: string[]; dockerContexts: string[]; kubeContexts: string[]; platform: string;
}
export interface DeployTarget {
  project: string; folder: string; env: Environment; host: string; owner: DeployOwner; primary: boolean;
  fromBranch?: string; domains: string[]; deployedVersionUrl?: string; deployedVersionPath?: string; healthUrl?: string;
  imageTag: string;              // template: "{sha}" | "{sha7}" | "<prefix>{sha7}" …
  identity: "label" | "tag";      // "tag" = the operator accepted images without a revision label
  prodConfigGlobs: string[];
}
export interface ServiceHealth {
  service: string; state: string; health?: "healthy" | "unhealthy" | "starting" | "none";
  restarts: number; image?: string; revision?: string;
  http?: Array<{ url: string; status?: number; ok: boolean; ms: number }>;
}
export interface HealthSample {
  at: number; reached: boolean; services: ServiceHealth[];
  counters?: { requests: number; errors: number };
  publicHealth?: { ok: boolean; status?: number };
}
export type WindowVerdict = { kind: "ok" } | { kind: "soft"; reasons: string[] } | { kind: "severe"; reasons: string[] };
export interface DeployManifest {
  v: 1; kind: DeployKind; project: string; env: Environment; host: string;
  services: string[]; images: Record<string, string>;      // service → "repo@sha256:<64 hex>"
  sha: string; prevSha?: string; fromBranch?: string;
  migrations: string[]; compat: MigrationCompat; backup: boolean; autoRollback: boolean;
  evidence: { verificationId: number; policyHash: string } | { pending: "revision_check" };
  verify: { windows: number; windowMs: number; sampleMs: number };
  prodConfigChanged: string[]; firstNeoDeploy: boolean;
  breakGlass?: { reason: string; skips: string[] };
  reason: string; cause?: { incidentId?: number; todoId?: number; thread?: string };
}
```

### 3.2 `src/engine/deploy-protocol.ts` — the shim protocol (pure, zod; the shim imports it too)

```ts
export const PROTOCOL = "neo-deploy/1";
export const VERBS = ["version", "status", "health", "logs", "pull", "backup", "migrate", "up", "job"] as const;
export type Verb = (typeof VERBS)[number];
export const JOB_VERBS: readonly Verb[] = ["pull", "backup", "migrate", "up"];
export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;        // project and service names
export const OP_ID_RE = /^[A-Za-z0-9._-]{8,80}$/;
export const IMAGE_RE = /^[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;
export type ErrorCode = "bad_request" | "config" | "forbidden" | "unknown_project" | "unknown_service"
  | "repo_mismatch" | "busy" | "not_found" | "failed" | "internal";
export interface ShimResponse<T = unknown> {
  v: 1; ok: boolean; verb: Verb; opId: string; data?: T;
  error?: { code: ErrorCode; message: string }; shim: { version: string; build: string }; truncated?: true;
}
export const REQUESTS: { [V in Verb]: z.ZodType<RequestOf<V>> };   // §5.5
export function encodeCommand<V extends Verb>(verb: V, req: RequestOf<V>): string;  // "neo-deploy/1 <verb> <b64url>"
export function decodeCommand(original: string, maxBytes: number):
  { verb: Verb; req: unknown } | { error: { code: "bad_request"; message: string } };
export function parseResponse(stdout: string, verb: Verb, opId: string, maxChars: number):
  { ok: true; res: ShimResponse } | { ok: false; error: string };
```

Every request carries `opId`. A request's text is one base64url token of JSON, at most `maxRequestBytes` (16 KiB, a
protocol constant). `decodeCommand` accepts exactly three space-separated tokens: the protocol, a known verb, the
payload. Images are always `repo@sha256:<64 hex>`.

### 3.3 `src/engine/project-registry.ts` — the one registry of hosts and environments (§4)

```ts
export interface EndpointSet {
  /** Lower-case host names and IPs of staging and prod hosts and environment domains, with what they belong to. */
  names: Map<string, { env: Environment; host?: string; project?: string }>;
  /** "*.example.com" entries of staging and prod environments, as suffixes ".example.com". */
  suffixes: Array<{ suffix: string; env: Environment; project?: string }>;
  dockerContexts: Map<string, Environment>; kubeContexts: Map<string, Environment>;
}
export interface ProjectRegistry {
  localEnv(): "dev" | "staging";
  hosts(): readonly HostEntry[];
  host(name: string): HostEntry | undefined;
  targets(project: string): readonly DeployTarget[];
  target(project: string, env: Environment): DeployTarget | undefined;
  primaryEnv(project: string): Environment | undefined;
  endpoints(): EndpointSet;
  /** Config entries that were dropped, in plain words (each also logged once at boot). */
  problems(): readonly string[];
}
export function createProjectRegistry(cfg: RegistryCfg, d: { workRoot: string; isSecretPath: (p: string) => boolean }):
  ProjectRegistry;
```

### 3.4 `src/engine/host-transport.ts` — the only way to a host (§5.3)

```ts
export type TransportError =
  | { kind: "key"; detail: string } | { kind: "host_key"; detail: string } | { kind: "spawn"; detail: string }
  | { kind: "timeout"; detail: string } | { kind: "ssh"; detail: string; exit: number | null }
  | { kind: "protocol"; detail: string };
export type CallResult = { ok: true; res: ShimResponse } | { ok: false; error: TransportError };
export interface HostTransport { call<V extends Verb>(host: HostEntry, verb: V, req: RequestOf<V>): Promise<CallResult> }
export function sshArgv(host: HostEntry, knownHostsFile: string, command: string, cfg: DeploySshCfg): string[]; // pure
export function knownHostsLine(host: HostEntry): string;                                                         // pure
export function writeKnownHosts(dir: string, hosts: readonly HostEntry[]): void;
export function checkKeyFile(path: string, engineUid: number): { ok: true } | { ok: false; why: string };
export function sshTransport(d: { run: typeof runCommand; cfg: DeploySshCfg; knownHostsDir: string; engineUid: number;
  record: (e: HostCallEvent) => void }): HostTransport;
```

### 3.5 `src/engine/oci-client.ts` — image identity before the card (§8.2)

```ts
export function parseRepo(repo: string): { registry: string; name: string } | undefined;
export interface ResolvedImage { repo: string; digest: string; revision?: string; created?: string }
export async function resolveImage(repo: string, tag: string, platform: string, d: {
  fetch: typeof fetch; credentials: (registry: string) => { username: string; token: string } | undefined; cfg: OciCfg;
}): Promise<ResolvedImage | { error: string }>;   // never throws
```

It speaks the OCI distribution API over HTTPS: the anonymous or basic token flow, manifest by tag (index, OCI and
Docker media types), the platform entry of an index, then the image config blob for the
`org.opencontainers.image.revision` label. Every request has a timeout and a size cap. Credentials are sent only to the
registry host itself, never on a redirect to another host; a blob redirect is followed only to HTTPS, without
credentials.

### 3.6 `src/engine/policy.ts` — the prod rule set (§7)

```ts
export type PolicyEffect = "deny" | "ask" | "ask_trusted" | "off";
export const FLOOR_RULES = ["deploy-identity", "neo-env"] as const;
export const BUILTIN_RULES = ["prod-endpoint", "prod-docker", "prod-docker-default", "prod-kube", "prod-kube-default",
  "remote-change", "remote-db", "prod-browser"] as const;
export type BuiltinRule = (typeof BUILTIN_RULES)[number];
export const BUILTIN_DEFAULT_EFFECT: Record<BuiltinRule, PolicyEffect>;            // §7.1
export type PolicyMatcher = { kind: "builtin"; name: BuiltinRule } | { kind: "endpoint"; value: string }
  | { kind: "program"; value: string } | { kind: "path"; glob: string } | { kind: "tool"; name: string };
export interface PolicyRow { key: string; origin: "builtin" | "operator"; matcher: PolicyMatcher; effect: PolicyEffect; project?: string }
export interface CompiledPolicy { readonly mode: "off" | "observe" | "enforce" }   // opaque beyond the mode
export function compilePolicy(i: { registry: ProjectRegistry; rows: PolicyRow[]; cfg: PolicyCfg; neoEnv: boolean;
  engineOnlyPaths: string[]; deployUser: string; workRoot: string }): CompiledPolicy;
export interface PolicyHit { rule: string; effect: "deny" | "ask" | "ask_trusted"; reason: string; observeOnly: boolean; fingerprint: string }
/** The strictest hit for one tool call, or undefined. Pure apart from `realish`. Never throws (a reader error is a deny hit of the floor that was being read). */
export function policyHit(p: CompiledPolicy, tool: string, input: Record<string, unknown>, folder: string): PolicyHit | undefined;
export function validateOperatorRule(m: PolicyMatcher): string | undefined;      // a refusal, or undefined
```

### 3.7 `src/engine/deploy-manifest.ts` and `src/engine/deploy-compat.ts` (pure)

```ts
export function canonicalJson(x: unknown): string;          // sorted keys, no spaces
export function manifestHash(m: DeployManifest): string;    // sha256 hex of canonicalJson(m)
export function proposalKey(m: Pick<DeployManifest, "kind" | "sha" | "services" | "breakGlass">): string;
export function migrationFiles(changed: string[], globs: string[]): string[];
export interface CompatClaim { files: string[]; compat: "backward" | "forward_only" }
export function compatFor(i: { migrations: string[]; claims: CompatClaim[]; liveKnown: boolean }): MigrationCompat;
export function autoRollbackAllowed(c: MigrationCompat): boolean;   // none | backward
```

### 3.8 `src/engine/deploy-health.ts` (pure)

```ts
export interface Baseline { requests?: number; errors?: number; spanMs?: number }   // counter deltas
export function baselineOf(first: HealthSample | undefined, last: HealthSample | undefined): Baseline;
export function judgeWindow(samples: HealthSample[], baseline: Baseline, m: DeployManifest, cfg: HealthJudgeCfg): WindowVerdict;
export type AfterWindows = "continue" | "live" | "live_warn" | "breach";
export function afterWindow(index: number, verdicts: WindowVerdict[], windows: number): AfterWindows;
```

### 3.9 `src/engine/deploy-machine.ts` — the pure state machine (§8.1)

```ts
export const TRANSITIONS: Readonly<Record<DeployState, readonly DeployState[]>>;
export function canTransition(from: DeployState, to: DeployState): boolean;
export interface MachineFacts {
  now: number; frozen: boolean; hostFrozen: boolean; hostReached?: boolean;
  job?: { opId: string; state: "running" | "done" | "failed" | "unknown"; result?: unknown; exit?: number };
  samples: HealthSample[];
}
export type MachineAction =
  | { do: "wait"; why: string; at?: number }
  | { do: "start_job"; step: DeployStep; verb: "pull" | "backup" | "migrate" | "up"; opId: string; req: unknown }
  | { do: "poll_job"; opId: string }
  | { do: "preflight" } | { do: "sample" }
  | { do: "move"; to: DeployState; step?: DeployStep; reason: string; patch?: Partial<DeployRow> }
  | { do: "notice"; kind: "slow_step" | "stuck"; text: string };
export function nextAction(row: DeployRow, f: MachineFacts, cfg: DeployCfg): MachineAction;
export function opIdFor(id: number, step: DeployStep, attempt: number): string;   // "d42.pull.1"
```

### 3.10 `src/engine/deploy-evidence.ts` and the W1 revision check (§8.2)

```ts
export function findEvidence(ledger: Pick<Ledger, "passingVerificationAt">, folder: string, sha: string, policyHash: string):
  { verificationId: number } | undefined;
// verify-hub.ts gains:
verifyRevision(i: { deployId: number; project: string; folder: string; sha: string; baseSha: string }): Promise<VerifyOutcome>;
```

W1 changes, kept small: `VerificationTrigger` gains `"revision"`; `VerifyInput.revision?: true`; with it,
`requiredEvidence` keeps only `checks`, `migration` and `contract` (always `checks`), the migration producer runs the
engine's `migration` group without asking for a claim, and there is no reviewer, no captures, no acceptance, no held-out
run and no reproduction. The row's order id is `deploy:<id>`; the trigger is `revision`. Every W1 and W2 test passes
unedited.

### 3.11 `src/engine/deploy-runner.ts` and `src/engine/deploy-stepper.ts`

```ts
export interface ProposeInput {
  project: string; env: Environment; ref?: string;   // a sha (full or ≥ 7 hex), or "ready"; default "ready"
  services?: string[]; kind?: DeployKind; reason: string;
  cause?: { incidentId?: number; todoId?: number; thread?: string }; breakGlass?: { reason: string };
}
export type Caller =
  | { kind: "operator"; by: string } | { kind: "company"; sessionId?: string; orderId?: string }
  | { kind: "worker"; project: string; sessionId?: string; orderId?: string; customerDriven: boolean };
export type ProposeResult = { ok: true; id: number; state: "checking" | "proposed"; text: string } | { ok: false; text: string };
export type CardAction = "approve" | "confirm" | "reject" | "cancel" | "rollback_app" | "rollback_confirm"
  | "keep_live" | "handled" | "retry_rollback";
export interface CardAnswer { action: CardAction; hash?: string; by: string; surface: "telegram" | "web"; ref: string }
export interface DeployRunner {
  propose(p: ProposeInput, c: Caller): Promise<ProposeResult>;   // never throws
  answer(id: number, a: CardAnswer): Promise<{ ok: boolean; text: string }>;
  tick(): Promise<void>;                                         // advance every non-terminal deploy; never blocks
  status(project?: string, env?: Environment): DeployStatusView;
  freeze(on: boolean, by: string): string;
  adopt(project: string, env: Environment, by: string): string;  // host drift: the running digests become the live belief
}
export function createDeployRunner(d: DeployRunnerDeps): DeployRunner;
```

`deploy-runner.ts` owns proposals and answers; `deploy-stepper.ts` owns the steps, the windows, the rollback and the boot
reconcile. Both call the ledger's compare-and-set transition, so a state can move only from the state it was read in.

### 3.12 `src/engine/host-heartbeat.ts` (§5.8)

```ts
export interface HostHeartbeat { tick(): Promise<void>; check(name: string): Promise<string>; acknowledge(name: string, by: string): string }
export function createHostHeartbeat(d: HostHeartbeatDeps): HostHeartbeat;
```

### 3.13 `src/engine/deploy-tools.ts` (§9)

```ts
export function deployTools(d: DeployToolDeps, o: { project: string; folder: string; isCompany: boolean;
  proposeAllowed: boolean; sessionId?: string; orderId?: string; cause?: () => Cause | undefined;
  customerDriven: () => boolean }): SdkMcpToolDefinition<any>[];
```

### 3.14 `src/engine/deploy-card.ts` (pure; §10.1)

```ts
export function cardText(row: DeployRow, now: number): string;                   // Telegram text, LTR isolates
export function cardButtons(row: DeployRow): Array<Array<{ text: string; data: string }>>;
export function parseCardCallback(data: string): { action: CardAction; id: number; hash: string } | undefined;
export function cardView(row: DeployRow, now: number): DeployCardView;          // the console's view model (keys, not text)
```

### 3.15 `src/engine/audit.ts` (§12.5)

```ts
export type AuditStatus = "ok" | "warn" | "fail" | "accepted" | "info";
export interface AuditCheck { id: string; status: AuditStatus; detail: string; fix?: string }
export function runAudit(d: AuditDeps): AuditCheck[];   // reads file modes, owners and JSON config; never prints a value
export function renderAudit(checks: AuditCheck[]): string;
```

### 3.16 The deploy shim (`tools/deploy/shim/**`, §5)

One program, two modes. **Request mode** (sshd forced command): read `SSH_ORIGINAL_COMMAND`, decode with
`deploy-protocol.ts`, validate against the host config, run the verb, print one JSON line. **Job mode**
(`neo-deploy-shim --job <opId>`, started only by the shim itself, detached): run one stored job request and write its
record. sshd cannot reach job mode: a forced command ignores the client's command line, which arrives only as the
`SSH_ORIGINAL_COMMAND` text.

```ts
// tools/deploy/shim/drivers/driver.ts
export interface Driver {
  running(p: HostProjectCfg): Promise<RunningService[]>;            // per configured service: image digest, label, state
  apply(p: HostProjectCfg, images: Record<string, string>, services: string[], job: JobCtx): Promise<JobOutcome>;
  busy(p: HostProjectCfg): Promise<boolean>;                         // another rollout is running on the platform
}
```

Drivers: `compose` (docker compose with a pin file) and `coolify` (Coolify's local API). `pull`, `backup`, `migrate`,
`health` and `logs` are driver-independent.

### 3.17 Changes to existing seams

| File | Change |
|---|---|
| `bash-walk.ts` | `BashSegment` gains `assigns: Array<{ name: string; value: string }>` (leading `VAR=value` and `env VAR=value`), `stdin: "pipe" \| "redirect" \| undefined`; new pure helpers `sshCall(seg)` (user, host, port, jump hosts, remote words), `copyCall(seg)` (scp/rsync sources and destination), `exportCall(seg)` (export/unset/declare/typeset/readonly/local names). Existing callers and tests unchanged |
| `governor.ts` | `setPolicy(p?, onMatch?)` (like `setHeldOutRoots`); `decide()` checks `policyHit` after the held-out, lane and cause rules and before `SAFE_TOOLS`; the result is the strictest of the policy verdict and today's verdict |
| `github-actions-policy.ts` | nothing (the remote-change rule calls `publicationAction` on the remote words) |
| `ledger-migrations.ts`, `ledger.ts` | v22 and its methods (§11); `AttentionSource` gains `"deploy"`; `recordDeploySeen` gains an optional `extra`; `deployHistory(project, limit, env?)` |
| `config.ts`, `producers/git.ts` | readers for `hosts`, `deploy`, `policy`, `neoEnv`; `readProjectsCfg` parses `environments` |
| `producers/scan.ts`, `producers/probe.ts` | per-environment probes (§8.11) |
| `incident-tick.ts`, `what-changed.ts`, `project-view.ts` | environment-aware deploy facts (§8.11) |
| `verify.ts`, `verify-profile.ts`, `verify-producers.ts`, `verdict.ts`, `verify-hub.ts` | the revision check (§3.10) |
| `worker-profile.ts`, `worker-env.ts` | `NEO_ENV`; image-registry token names join the always-stripped set (§6, §12.4) |
| `dispatch.ts`, `pipeline.ts`, `ingress.ts` | deploy tools on operator paths; ingress strips `deploy` |
| `telegram.ts`, `web.ts`, `web-channel.ts`, `web/app.ts`, locales | cards, taps, panels (§10) |
| `commands.ts` | `/deploy`, `/hosts`, `/rules`, `/audit` |
| `needs-you.ts`, `attention-explain.ts`, `attention-actions.ts` | the new attention kinds (§10.4) |
| `daemon.ts` | builds the registry, transport, heartbeat and runner; heartbeat steps; `setPolicy` at boot and after a rule change |

## 4. The project registry (W5.1 joined with W6.1)

### 4.1 Config shape (`config.json`, machine-local, never tracked)

Example values only (documentation addresses and domains):

```json
{
  "hosts": {
    "prod-1": {
      "env": "prod",
      "ssh": { "address": "203.0.113.10", "port": 22, "user": "neo-deploy",
               "key": "/root/.ssh/neo-deploy-prod-1", "hostKey": "ssh-ed25519 AAAAC3Nza…" },
      "addresses": ["2001:db8::10"], "aliases": ["prod-1.example.net"],
      "dockerContexts": ["prod-1"], "kubeContexts": [], "platform": "linux/amd64"
    },
    "this-host": { "env": "dev", "local": true }
  },
  "projects": {
    "shop": {
      "environments": {
        "prod": { "host": "prod-1", "owner": "external", "fromBranch": "main",
                  "domains": ["shop.example.com", "api.shop.example.com"],
                  "deployedVersionUrl": "https://api.shop.example.com/version", "deployedVersionPath": "sha",
                  "healthUrl": "https://api.shop.example.com/health", "imageTag": "{sha7}" },
        "dev":  { "host": "this-host", "domains": ["api-dev.shop.example.com"],
                  "deployedVersionUrl": "https://api-dev.shop.example.com/version" }
      }
    }
  }
}
```

### 4.2 Validation (each problem drops one entry, is logged once and becomes one `registry_problem` item)

1. A host needs `env` in `dev|staging|prod`. A remote host (not `local`) needs `ssh.address`, `ssh.key` and `ssh.hostKey`.
   `ssh.port` defaults to 22, `ssh.user` to `neo-deploy`, `platform` to `linux/amd64`.
2. `ssh.key` must be absolute and a path the secret guard treats as a secret (`isSecretName` from
   `tools/security/guard.ts`: a file directly in a `.ssh` folder, or a `.key`/`.pem` name). A key in a `.ssh` subfolder
   is refused, because the guard would not protect it.
3. `ssh.hostKey` must parse as `<type> <base64>` with `type` in `ssh-ed25519`, `ecdsa-sha2-nistp256/384/521`,
   `ssh-rsa`.
4. At most one host is `local`. A local host's env must be `dev` or `staging` (no worker runs where customers are). No
   local host = an implicit local `dev` host.
5. An environment's `host` must name a known host, and the environment may not be stricter than its host: a `prod`
   environment needs a `prod` host; a `staging` environment a `staging` or `prod` host; a `dev` environment any host. (A
   host that also serves production is a `prod` host, and its names are production names.) A `dev` environment may name
   the local host; `staging` and `prod` may not.
6. `owner: "neo"` is refused on the local host (the shim runs only on remote hosts).
7. A domain is a host name or `*.` plus a host name. A `staging`/`prod` wildcard that also covers a `dev` domain of any
   project is refused (it would make dev work look like prod work).
8. `imageTag` must contain `{sha}` or `{sha7}`. `identity` is `label` (default) or `tag`.
9. A project with `environments` ignores its top-level `deployedVersionUrl`, `deployedVersionPath`, `healthUrl` and
   `deployBranch`, with one warning. Without `environments` the project behaves exactly as today.
10. `primary`: the environment marked `primary: true`, else `prod` when declared, else the only environment, else none.

### 4.3 What the registry is not (the W6.1 contract)

The registry is built **only from the engine's own config**. Where prod is, which host is which environment, who owns
a target and which names count as production are security facts, so nothing in a project folder can set or change them.
W6.1 adds a project's descriptive catalogue (`neo.yaml`: type, owner, `dependsOn`, `providesApis`, `consumesApis`) to
the same module, under `catalog?` on a project entry. W5 never fills it and never reads any file in a project folder. A
`neo.yaml` that names environments or hosts is ignored for those fields, with a warning (W6's test).

## 5. Hosts and the deploy shim (decision 6, ADR-0095)

### 5.1 Topology

```text
 dev host (Neo runs here; workers run here, as the engine's user)
 ┌──────────────────────────────────────────────────────────────┐
 │ worker ── deploy_status / deploy_health / deploy_logs /      │
 │           deploy_propose (in-process tools)                  │
 │              │                                               │
 │ engine ── DeployRunner ── HostTransport (ssh, deploy key) ───┼──▶ prod-1: sshd
 │              │                       ▲ never in a worker env │      user neo-deploy, ForceCommand
 │ operator ── deploy card (Approve) ───┘                       │      └─ neo-deploy-shim
 └──────────────────────────────────────────────────────────────┘          ├─ host config (root-owned)
                                                                           ├─ docker / docker compose
                                                                           └─ Coolify API (localhost)
```

No worker, runner, agent or MCP server runs on a remote host. The shim starts once per SSH call and ends with it,
except a detached host job (§5.6).

### 5.2 The `neo-deploy` user and the forced command

On each remote host, `tools/deploy/install-host.sh` (run by the operator, as root, on that host) makes:

- a system user `neo-deploy` with a real shell (sshd runs the forced command through it), no password, member of the
  `docker` group, with lingering on (`loginctl enable-linger`), so a host job survives the SSH session;
- `/usr/local/libexec/neo-deploy/shim` (root:root 0755), copied only when its sha256 equals the value the operator
  passes from the build;
- `/etc/neo-deploy/config.json` (root:neo-deploy 0640) and `/etc/neo-deploy/secrets/` (root:neo-deploy 0750, files 0640);
- `/var/lib/neo-deploy/` (neo-deploy 0700: jobs, pins, locks, the ops log);
- `~neo-deploy/.ssh/authorized_keys`, **owned by root** (0644), with exactly one line:
  `restrict,from="<dev host IPv4>,<dev host IPv6>",command="/usr/local/libexec/neo-deploy/shim" ssh-ed25519 AAAA… neo-engine@<dev host>-<host>`;
- an sshd drop-in, `/etc/ssh/sshd_config.d/40-neo-deploy.conf`:
  `Match User neo-deploy` → `ForceCommand /usr/local/libexec/neo-deploy/shim`, `AllowTcpForwarding no`,
  `AllowAgentForwarding no`, `AllowStreamLocalForwarding no`, `X11Forwarding no`, `PermitTTY no`, `PermitTunnel no`,
  `PermitUserRC no`; then `sshd -t` before any reload of sshd.

The script is idempotent, has `--print` (write nothing; print every file it would write) and refuses: a key that is not
ed25519, an empty `from`, a shim checksum mismatch, a config that does not validate (`shim --check-config`), or SELinux
enforcing without `restorecon` available. It prints the host's ed25519 host key line for the operator to copy into
Neo's config.

### 5.3 Keys, host keys and the transport

- **Deploy key:** one ed25519 key per remote host, made on the dev host by `tools/deploy/keygen.ts <host>`, which writes
  `~/.ssh/neo-deploy-<host>` (0600, the engine's user) and prints only the public key. It refuses to overwrite.
  Config holds the path, never the key.
- **Host key:** pinned in config (`ssh.hostKey`). At boot the engine writes `data/deploy/known_hosts/<host>` with the one
  line `[address]:port <hostKey>` (plain `address` when the port is 22), plus one line per extra address.
- **The call** (`sshArgv`, arg arrays through `runCommand`, never a shell):

```text
ssh -F /dev/null -i <key> -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<data/deploy/known_hosts/host> -o GlobalKnownHostsFile=/dev/null
    -o ConnectTimeout=<s> -o ServerAliveInterval=<s> -o ServerAliveCountMax=2 -o ForwardAgent=no -o ForwardX11=no
    -o ClearAllForwardings=yes -o PermitLocalCommand=no -o ControlMaster=no -o ControlPath=none -o RequestTTY=no
    -o UpdateHostKeys=no -p <port> <user>@<address> neo-deploy/1 <verb> <base64url>
```

  The env is `runCommand`'s scrubbed env with `SSH_AUTH_SOCK` and `SSH_AGENT_PID` removed. Every call passes an explicit
  `timeoutMs` (`deploy.ssh.callTimeoutMs`): after #1194, `runCommand`'s own default is "no limit", and a hung connection
  must not hold a stepper. Long work never needs a long call: it runs as a host job.
- **Before every call** `checkKeyFile`: the key exists, is a regular file, has no group or other bits, and is owned by
  the engine's uid. Otherwise no process starts, the call fails `{ kind: "key" }`, and `deploy_key_problem` is raised.
- **Every call** is one `host_call` event: host, verb, op id, ok, ms, exit, error kind. Never the payload.

### 5.4 Host config (`/etc/neo-deploy/config.json`)

The engine says **what** (project, services, digests); the host config says **how**. The engine cannot change it: the
shim runs as `neo-deploy` and the file is root's.

```json
{
  "version": 1, "host": "prod-1", "env": "prod",
  "limits": { "maxResponseBytes": 1048576, "logsMaxLines": 500, "jobTailChars": 8000, "opsLogMaxBytes": 10485760, "opsLogKeep": 5 },
  "projects": {
    "shop": {
      "driver": "compose",
      "compose": { "dir": "/opt/apps/shop", "files": ["compose.yaml"], "project": "shop", "envFile": ".env" },
      "services": {
        "api":    { "repo": "ghcr.io/acme/shop-api", "healthUrls": ["http://127.0.0.1:8080/health"] },
        "worker": { "repo": "ghcr.io/acme/shop-worker" }
      },
      "metrics": { "url": "http://127.0.0.1:8080/metrics",
                   "requests": { "name": "http_requests_total" },
                   "errors": { "name": "http_requests_total", "labels": { "code": "^5..$" } } },
      "migrate": { "service": "api", "network": "shop_default", "envFile": "/etc/neo-deploy/secrets/shop-migrate.env",
                   "command": ["./migrate", "up"] },
      "backup": { "command": ["/usr/local/bin/shop-backup"], "restorePointLine": "^NEO_RESTORE_POINT=(.+)$" },
      "logs": { "allowed": true }
    }
  }
}
```

`shim --check-config` validates it (the same rules the shim applies at every call): names match `NAME_RE`; repos are
plain repositories without tag or digest; `compose.dir` and files exist and are not writable by `neo-deploy`; commands
are arrays of strings (never a shell string); an `envFile` is not world-readable; `metrics` label values are regular
expressions that compile. A coolify project has `coolify: { "apiUrl": "http://127.0.0.1:8000", "tokenFile":
"/etc/neo-deploy/secrets/coolify-token", "appUuid": "…", "imageVar": "NEO_IMAGE_{SERVICE}" }` instead of `compose`.

### 5.5 Verbs

| Verb | Job? | Request (besides `opId`) | `data` in the answer |
|---|---|---|---|
| `version` | no | — | `{ shim, build, protocol, host, env, platform }` |
| `status` | no | `{ project? }` | `{ host, env, platform, docker, diskFreeMb, projects: { <p>: { driver, services: [{ name, repo, image?, revision?, state, health?, restarts }], migrate, backup, metrics, logs } }, ops: [{ opId, verb, project, at, ok }] (newest 50), locks: string[], jobs: [{ opId, state }] }` |
| `health` | no | `{ project, services? }` | `{ at, services: ServiceHealth[], counters?: { requests, errors } }` |
| `logs` | no | `{ project, service, sinceSec, lines }` | `{ lines: string[], truncated }` |
| `pull` | yes | `{ project, images }` | result `{ pulled: { <svc>: { image, revision? } } }` |
| `backup` | yes | `{ project }` | result `{ restorePoint }` |
| `migrate` | yes | `{ project, images }` | result `{ exit, tail }` |
| `up` | yes | `{ project, images, services }` | result `{ running: { <svc>: image } }` |
| `job` | no | `{ job }` | `{ state: "running" \| "done" \| "failed" \| "unknown", exit?, startedAt?, endedAt?, result?, tail }` |

Every request is validated against the host config before anything runs: the project exists; every named service is
configured; every image's repository equals that service's `repo`; every digest matches `IMAGE_RE`. `migrate` uses the
new image of `migrate.service`. A verb the project cannot do (no `backup`, `logs.allowed: false`) answers `forbidden`.

### 5.6 Host jobs, idempotency, the lock and the ops log

- A job verb stores its request as `jobs/<opId>.req.json`, starts `shim --job <opId>` in a new session (`setsid`,
  output to `jobs/<opId>.log`), writes `jobs/<opId>.json` (`running`, pid, start) and answers at once. The job process
  writes the final record (`done` or `failed`, exit, result, tail).
- **The same op id again returns the existing record and runs nothing.** The engine's op ids are
  `d<deployId>.<step>.<attempt>` for jobs, `l<random>` for `logs` and `r<random>` for other reads.
- Job verbs take a non-blocking `flock` on `locks/<project>.lock` for the whole job. A second job verb for the same
  project answers `busy`. Different projects run side by side. The coolify driver also answers `busy` while Coolify
  runs a rollout of the app.
- No host job has a timeout unless the host config gives one for that command. The engine never kills a host job:
  a migration is never interrupted.
- Every call appends one JSON line to `/var/lib/neo-deploy/ops.jsonl` (time, op id, verb, project, ok, error code). It
  rotates at `opsLogMaxBytes`, keeping `opsLogKeep` files. `status` returns the newest 50 entries of job verbs and
  `logs`.
- The shim refuses to run as uid 0, or when its config file is not owned by root, or is writable by its own user or by
  others.

### 5.7 Drivers

**compose.** `running`: `docker compose -p <project> ps --format json` and `docker inspect` (state, health, restart
count, the image's repo digest, the `org.opencontainers.image.revision` label). `apply`: write
`/var/lib/neo-deploy/pins/<project>/<opId>.yml` with `services: { <svc>: { image: "<repo>@sha256:…" } }`, point
`current.yml` at it, and run `docker compose --project-directory <dir> -p <project> -f <files…> -f <pin> --env-file
<envFile> up -d --no-deps --no-build --pull never <services…>`. A later operator run must add `-f
/var/lib/neo-deploy/pins/<project>/current.yml` to keep the digests (`docs/deploy.md`); host drift catches a run without
it.

**coolify.** For an app that Coolify manages, `apply` sets one environment variable per service (`imageVar`, e.g.
`NEO_IMAGE_API=ghcr.io/acme/shop-api@sha256:…`) through Coolify's local API, starts a rollout of the app, and polls it
to its end. The app's compose must name its images through those variables: a one-time change in the project's deploy
repository (its own push needs the operator's fresh OK). `running` reads the containers of the app's compose project
like the compose driver. The endpoint names and fields come from the OpenAPI document of the Coolify version the host
runs, pinned as a test fixture (T16); a version without per-variable updates or rollout status is refused at
`--check-config`. The token is read from `tokenFile` and never appears in an answer, an error or the ops log.

**Driver-independent steps.** `pull`: `docker pull <repo>@sha256:…` per service, then `docker image inspect` must list
exactly that digest in `RepoDigests`; the result carries the revision label. `backup`: the configured command; the
restore point is the first match of `restorePointLine` in its output; no match is a failed job. `migrate`: `docker run
--rm --network <network> --env-file <envFile> <new image of migrate.service> <command…>`. `health`: per service the
container facts plus each `healthUrls` GET from the host (2 s timeout each, status only), and the metrics counters
(Prometheus text format: the sum of the `requests` series, the sum of the `errors` series whose labels match).
`logs`: `docker logs --since <s> --tail <n> <container>`, capped by `logsMaxLines`.

### 5.8 The heartbeat, host drift and unknown host ops

`host-heartbeat.ts` runs as a heartbeat step every `deploy.heartbeat.everyMs` for every remote host whose row exists.
A row exists only after the operator's first `/hosts check <name>`: registering a host is consent to read-only calls,
and only from that check on. One tick per host:

1. `version` and `status` (read-only). Store the observed facts in `hosts` (shim version, platform, Docker version, free
   disk, per project the running services) and resolve `host_unreachable`. A failure adds one to `fails`; at
   `unreachableAfter` consecutive failures it raises `host_unreachable` with the reason (`host key mismatch` gets its
   own words: never accept a new host key automatically).
2. The host's own `host` and `env` must equal the registry's. Otherwise `host_mismatch` (needs-you); proposals for the
   host are refused.
3. `shim_outdated` when the shim's version is below `deploy.minShimVersion`; `host_disk_low` when free disk is below
   `deploy.minFreeDiskMb`.
4. **Host drift**, for `owner: neo` targets only: the running digest of a target service differs from the target's
   **live belief** (meta `deploy-live:<project>:<env>`). Raises `host_drift` with the services and both digests. Its
   action "Adopt current" makes the running digests the live belief (`deploy_adopted`). Not raised while a deploy of that
   target is active.
5. **Unknown host op**: an entry in `status.ops` whose op id is a job op id that maps to no step the engine issued
   (`deploys.ops`), or a `logs` op id that is not in the engine's `host_call` events, raises `host_unknown_op` (needs-you,
   high) and **freezes the host for deploys** (`hosts.frozen`) until the operator taps "Acknowledge" (which records who and
   when).

### 5.9 What a stolen deploy key can do (the honest limit, ADR-0095 Decision 6)

Workers run as the engine's user (ADR-0084 D3). The guard and floor rule `deploy-identity` stop a worker's **tools** from
naming the key, but a script the worker writes and runs could read it. What bounds the key then:

| A thief tries | What stops it |
|---|---|
| Use the key from another machine | `from=` in `authorized_keys`: only the dev host's addresses |
| Get a shell, a port forward, an agent | `restrict`, `ForceCommand`, the sshd `Match` block |
| Run a command | Only the shim's nine verbs, with typed JSON |
| Point a project at other images, commands or folders | Host config is root's; repos are pinned per service |
| Deploy an arbitrary image of a configured repo | Possible. Visible: the ops log, `host_unknown_op` (host frozen), host drift. The mitigation is image signing on the host (out of scope, §18) |
| Read production logs | Possible where `logs.allowed`; the ops log and `host_unknown_op` show it |
| Hide its calls | The ops log is written by the shim before it answers; a thief cannot write it through the shim |

Re-opening decision 2 (a separate worker user) would make the key OS-protected. It is recorded as the upgrade path,
not as a gate.

## 6. NEO_ENV

- With `neoEnv.enabled`, every worker launch (dispatch, project session, company, loop, consult, side lane; Claude and
  Codex) gets `NEO_ENV=<registry.localEnv()>` in its env: `dev`, or `staging` on a staging engine host. It is set in
  `profileDeps` after `workerEnv` is merged, so a `workerEnv.NEO_ENV` value is ignored (one warning at boot).
- It is the environment the session **runs in**, never the one it may reach. Project code that reads it must treat an
  unset value as `dev` and an unknown value as a startup error (engineering baseline 2).
- Floor rule `neo-env` (§7.1) denies changing it. The SDK `env` option is the environment of every Bash call, so a
  `NEO_ENV=` set inside one command lasts only for that command. T24 records this with a live SDK probe in
  `docs/sdk-notes.md`; the design does not depend on the answer, because the floor rule denies the attempt either way.
- No `SessionStart` hook writes `CLAUDE_ENV_FILE`: that would add a second writer the worker could also append to.

## 7. The prod rule set (decision 7, ADR-0095 Decision 9): the first `policy_rules` content

### 7.1 The rules

Floor rules are code: they are on with their feature and no command changes them. Built-in rules are rows seeded at
boot (once; an operator's later effect survives every boot). **Recommended effects:**

| Key | Kind | Matches (through `bash-walk`, file tools, browser tools) | Effect | In `prodShellFolders` |
|---|---|---|---|---|
| `deploy-identity` | floor | A file tool whose path, or a Bash word or redirect that names, a deploy key or anything under the engine's own `<neo folder>/data/deploy/` (absolute, resolved with `realish`; a project's own `data/deploy` is not matched); an `ssh`/`scp`/`sftp`/`rsync -e ssh` call as user `neo-deploy` (`neo-deploy@…`, `-l neo-deploy`, `-o User=neo-deploy`, `ssh://neo-deploy@…`); any word `neo-deploy/1` | deny | deny |
| `neo-env` | floor | `export NEO_ENV…`, a leading `NEO_ENV=…`, `env NEO_ENV=…`, `env -u NEO_ENV`, `unset NEO_ENV`, `declare/typeset/readonly/local … NEO_ENV`, a redirect or write target `$CLAUDE_ENV_FILE`/`${CLAUDE_ENV_FILE}` | deny | deny |
| `prod-endpoint` | built-in | A Bash segment, not a text program (§7.2), with a word, assignment value or flag value that refers to a prod endpoint (§7.2) | ask | ask_trusted |
| `prod-docker` | built-in | `docker`/`podman`/`docker-compose`/`podman-compose` with `--context <staging/prod context>`, `-H`/`--host` `ssh://…` or `tcp://…` (any remote daemon), or the assignment `DOCKER_HOST=ssh://…\|tcp://…` or `DOCKER_CONTEXT=<staging/prod context>`; `docker context create … host=ssh://…\|tcp://…` | ask | ask_trusted |
| `prod-docker-default` | built-in | `docker context use <staging/prod context>`; `export DOCKER_HOST=<remote>` or `export DOCKER_CONTEXT=<staging/prod context>` | deny | deny |
| `prod-kube` | built-in | `kubectl`/`helm`/`k9s` with `--context`/`--kube-context` naming a staging/prod context; a `KUBECONFIG=` assignment | ask | ask_trusted |
| `prod-kube-default` | built-in | `kubectl config use-context <staging/prod context>`, `kubectx <staging/prod context>` | deny | deny |
| `remote-change` | built-in | An `ssh` call to **any** host whose remote words change something: `publicationAction` (git push/merge/pull, image push, `kubectl apply`, …), docker/compose mutations (`up`, `down`, `pull`, `restart`, `stop`, `start`, `rm`, `kill`, `run`, `create`, `exec` (not of a database client), `service`, `stack`, `system prune`, `volume rm`, `image rm`), `systemctl` start/stop/restart/reload/enable/disable/mask/kill/daemon-reload, `service … start\|stop\|restart`, `reboot`, `shutdown`, `kill`/`pkill`/`killall`, `dnf`/`yum`/`apt`/`apt-get` install/remove/upgrade/update, a write target or redirect (`bash-walk.writeTargets`), `sed -i`; an `ssh` call with no remote words but a piped or redirected stdin, or `bash -s`/`sh -s`; `scp`/`rsync` with a remote **destination** | ask | ask |
| `remote-db` | built-in | An `ssh` call whose remote words run a database client (`psql`, `mysql`, `mariadb`, `mongosh`, `mongo`, `redis-cli`, `clickhouse-client`, `sqlite3`), directly or as `docker exec <c> <client>` | ask | ask_trusted |
| `prod-browser` | built-in | A browser navigation tool (`policy.browserTools`) whose `url` host is a prod endpoint | ask | ask |

What each effect does: `deny` → `{ deny }` with the rule's reason. `ask` → a **fence escalation** (`{ escalate, fenced:
true }`): only the operator approves; trust never does; loops, consult runs and ingress deny it by their existing
`onEscalation: "deny"`. `ask_trusted` → a plain escalation: today's behaviour for risky Bash (trust may approve it on an
operator path; autonomous paths deny it). `off` → the rule does nothing.

`policy.prodShellFolders` (default `[]`) lists folders (prefix match after `realish`) where the rules marked so in the
last column become `ask_trusted`. **Recommended at rollout:** `["/home/prod-ops"]`, so prod-ops's read work over SSH
keeps today's behaviour, while a change over SSH (`remote-change`) and every deploy need the operator or the deploy
tools. This is how decision 6 replaces the ADR-0070 identity exception **for deploys**.

Every reason names the rule key and the way forward, e.g. *"This command reaches a production host (prod-1). Workers
reach staging and production only through Neo's deploy tools: deploy_status, deploy_health, deploy_propose. If you
really need this, the operator decides. [rule prod-endpoint]"*.

Not rules, on purpose: `deploy/prod/**` paths (a repo change reaches a server only through an approved deploy or push;
the card lists changed production config files instead), WebFetch (GET-only; it already escalates), and any **allow**
effect (autonomy widens only by the operator, outside W5).

### 7.2 Matching

- **Prod endpoints** = for every `staging` and `prod` host: `ssh.address`, `addresses`, `aliases`, the host name; for
  every `staging`/`prod` environment: its `domains` (a `*.x` entry matches any name ending in `.x`, never `x` itself) and
  the host names of its version and health URLs. Lower-case; IPv6 without brackets; a trailing dot dropped.
- **A word refers to an endpoint** when, after `bash-walk` removed quotes and expanded `~`/`$HOME`: it equals one; or it
  is `user@<e>`, `<e>:<path>`, `user@<e>:<path>`, `<e>:<port>`, `[<v6>]:<port>`; or it parses as a URL whose host is one
  (`https://`, `ssh://`, `tcp://`, `postgres://u:p@<e>/…`, …); or it is the word after `-h`, `-H`, `-J`, `--host`,
  `--hostname`, `--url`, `--server`, `--addr` or `-o ProxyJump`. The part after the first `=` of any word
  (`--base-url=https://…`, `--host=…`) and every assignment value (`X=…`) are read the same way.
- **Text programs** never match `prod-endpoint` (they do not open connections): `echo printf cat head tail less more wc
  sort uniq cut tr tee grep egrep fgrep rg ag ack sed awk gawk jq yq diff cmp comm find ls stat file basename dirname
  realpath readlink test [ true false column fold nl rev tac strings`; and `git` with `log show diff grep blame status
  shortlog describe rev-parse ls-files cat-file`. This list is a named constant (a fact about programs), not a knob.
- Segments come from `walkBash`: chained commands, pipes, `sh -c`/`bash -lc`/`eval` bodies, `sudo`/`timeout`/`nohup`/
  `xargs`/`env` wrappers. `ssh`'s remote words are judged as a nested command (`walkBash` on their joined text).
- **Precedence.** Floors first (a floor hit is final). Then every row whose effect is not `off`, for the call's project
  (`project` empty = all). The strictest hit wins (`deny` > `ask` > `ask_trusted`). In `decide()` a `deny` or `ask` hit
  returns at once; an `ask_trusted` hit is combined with today's verdict and the stricter of the two is returned, so a
  policy hit never loosens the fence, the publication rule, a lane rule or the cause gate.
- A reader error inside a floor rule is a deny hit of that floor (fail closed); inside a built-in rule it is an `ask` hit.

### 7.3 Modes and observe

`policy.prodRules`: `off` (built-ins do nothing), `observe` (built-in hits are recorded as `policy_match` events and the
verdict is unchanged; one event per rule, folder and command fingerprint per `observeEventEveryMs`), `enforce`.
Operator rules always enforce. Floors follow their features (§2). **Recommended rollout:** one week of `observe` with the
real registry, read the events, then `enforce` (§16).

### 7.4 Operator rules (`/rules`)

`/rules` lists floors (marked "floor, fixed"), built-ins (effect, origin) and operator rules. `/rules set <key>
<deny|ask|ask_trusted|off>` changes a built-in or operator rule (never a floor). `/rules add <deny|ask> <endpoint
<name>|program <name>|path <glob>|tool <name>> [project]` adds an operator rule with key `op-<n>`; `/rules rm <op-key>`
removes one. Matchers are structured, never a regular expression over the command line: an endpoint joins the endpoint
test of that rule; a program is a segment's program basename after unwrapping; a path is a file tool's path or a Bash
write target or redirect (absolute or folder-relative glob); a tool is an exact tool name. Each change is a
`policy_rule_changed` event (key, from, to, by) and takes effect at once (`setPolicy`). Admin only.

### 7.5 What the rules do not catch (stated, not hidden)

A program that builds the host name at run time (`ssh $(cat h)`, a variable other than `$HOME`), a script file that
connects, a project `.env` that points a normal command at production, an interpreter one-liner (`python -c`), and every
Codex shell call (Codex has no hook; its sandbox has no network by default, ADR-0074). The deploy tools are the
supported path; `/audit` warns about project `.env` files that name production endpoints (§12.5).

## 8. The deploy state machine (ADR-0096)

### 8.1 States and transitions

| From | To | When |
|---|---|---|
| (none) | `checking` | a valid proposal without deploy evidence: a revision check starts |
| (none) | `proposed` | a valid proposal with deploy evidence: the card is posted |
| `checking` | `proposed` · `failed` · `superseded` · `cancelled` | the revision check passed (card) · it did not (no card; a thread line) · a newer proposal · the operator |
| `proposed` | `approved` · `rejected` · `superseded` · `expired` · `cancelled` | the card's Approve (break-glass: Approve then Confirm) · Reject · a newer proposal · `proposalTtlMs` (0 = never) · the operator |
| `approved` | `deploying` · `failed` · `expired` · `cancelled` | preflight passed (step `pull` next) · preflight refused (nothing changed) · no preflight passed within `startWithinMs` · the operator |
| `deploying` | `deploying` (next step) · `verifying` · `failed` · `needs_operator` · `rolling_back` | §8.4 |
| `verifying` | `verifying` (window 2) · `live` · `rolling_back` · `needs_operator` | §8.5 |
| `rolling_back` | `rolled_back` · `rollback_failed` | §8.6 |
| `needs_operator` | `rolling_back` · `live` · `failed` | the operator: "Roll back app" then "Confirm" · "Keep" · "Handled by me" |
| `rollback_failed` | `rolling_back` · `failed` | the operator: "Retry rollback" · "Handled by me" |

`live`, `rolled_back`, `failed`, `rejected`, `expired`, `superseded`, `cancelled` are final. Every move is one ledger
compare-and-set (`UPDATE … WHERE id = ? AND state IN (…)`) plus one event; a move whose state changed meanwhile does
nothing. `ACTIVE_STATES` hold the target: no other deploy of that project and environment may be approved or start
until the row leaves them. Only `owner: neo` targets have deploys.

### 8.2 The proposal (`DeployRunner.propose`)

Checks in order; the first failure refuses with one plain sentence, records `deploy_refused` (no row), and the tool or
command returns that sentence:

1. `deploy.enabled`; the deploy freeze is off; the caller is an operator surface; a worker caller is not customer-driven.
2. The target exists and has `owner: neo`. Its host has a row (the operator's first check was done), is not frozen or
   mismatched, and its shim is not outdated. Its last good `status` is fresher than `statusFreshMs`, else the runner
   calls `status` once (a read-only call) and refuses when it fails.
3. A worker names only its own project; the company and the operator may name any.
4. The commit: `ref` resolves in the project's repository to a full sha (`git rev-parse --verify`; no fetch). `"ready"`
   = the newest commit on `fromBranch` that has deploy evidence. It must be an ancestor of `fromBranch` (unless
   break-glass). `kind: "rollback"` takes the previous live belief's sha and digests instead (refused when there is none).
5. The services: the given list, else every target service the host config names (from `status`). Each must exist.
6. **Identity** (`oci-client`): for each service, `resolveImage(repo, imageTag(sha), host.platform)`. A missing tag,
   a registry error or an index without the host's platform refuses. With `identity: "label"`, the revision label must
   equal the sha (full, or a prefix of at least 7 that matches it); a missing label refuses; **a mismatched label always
   refuses**, break-glass included. The manifest holds `repo@sha256:<digest>`.
7. **Migrations** (`deploy-compat`): the files changed between the live belief's sha (else the version probe's sha) and
   `sha` that match the accepted policy's `paths.migration` (none declared → `whatChanged.migrationGlobs`). Compatibility
   from the W1 claims of `ready` orders whose verified diff touched each file: all `backward` → `backward`; any
   `forward_only` → `forward_only`; a file with no claim, or no known live sha → `unknown`; no files → `none`.
   Migrations present (or `unknown`) and the host config has no `backup` → refused ("configure a backup command first").
8. **Evidence:** a verification with result `pass`, `head_sha = sha` and the project's current accepted policy hash
   (`findEvidence`). Found → `proposed`. Not found → `checking`: `verifyRevision` runs in the background (W1's per-repo
   slot); on `pass` → `proposed` and the card; otherwise → `failed` with the verification's reason as one thread line,
   no card. Break-glass may skip evidence.
9. **The open proposal:** the same `proposalKey` (kind, sha, services, break-glass) as the target's open row returns that
   row. Otherwise the open row becomes `superseded` (its card edited) and the new row is inserted, in one transaction.
10. An active deploy of the target refuses a new proposal only at approval, not here (the operator sees the next one
    queued behind it).

The manifest (§3.1) is written at `proposed`; its hash is what the card's buttons carry.

### 8.3 The deploy card and the approval

The card goes to the Decisions channel as a tracked decision (no order id, so a typed reply is refused like every
approval, `textAnswerRefusal`), and to the console's needs-you list. It states the action and every automatic effect
(ADR-0081: an approval covers an explicitly described compound action):

```text
🚀 Deploy shop → prod (prod-1) · #42
From ‎1a2b3c4‎ (live since 2 Nov) to ‎9f8e7d6‎ · ‎12‎ commits on main
Checks passed at ‎9f8e7d6‎ (6 checks, the accepted policy)
Services: api, worker (‎2‎ of ‎3‎)
Images: api ‎sha256:5b1e…c0d2‎ · worker ‎sha256:77aa…0f19‎ — built from ‎9f8e7d6‎ ✓
Database: ‎2‎ migrations, forward-only. A backup runs first. Neo will NOT roll back by itself.
Production config changed: none
After the switch: ‎2‎ health windows of ‎5‎ min
Proposed by the shop worker (thread m812): "fix the price rounding" (incident #17)
It starts within ‎30‎ min of your tap, or it expires.
[ ✅ Approve ]  [ ✖ Reject ]
```

(`‎…‎` marks the LTR isolates `ltrIsolate()` adds around every sha, digest, number and date.) A first Neo deploy of a
target says "First deploy by Neo: the running images become the previous version." A break-glass card is marked
"⚠️ BREAK-GLASS" with its reason and the list of skipped checks.

**Approval** (`answer(id, { action: "approve", hash })`): the tapper is the admin (Telegram `admin.isAdmin`, console
admin session); the hash prefix (12 hex) equals the row's manifest hash; the row is `proposed`; the target has no active
deploy (else: "#40 is still running on shop/prod; tap again when it ends" and the card stays). Then `proposed →
approved` with `approved_by` (`telegram:<user id>` or `web:<admin>`), `approved_ref` (the callback or request id) and
`approved_at`. A break-glass card's Approve only arms Confirm, which must follow within `breakGlassConfirmMs`. Two taps
→ one approval. A tool, a typed reply or a command never approves.

The card is edited at every state or step change (never per health sample): `approved`, each step, each window, the
end. A final card keeps no buttons. A superseded or expired card says so and loses its buttons.

### 8.4 The steps (`deploy-stepper.ts`)

Each step is written to the row (step, attempt, op id) **before** its call (write-ahead). Op ids:
`opIdFor(id, step, attempt)`.

1. **preflight** (no job; it runs while the row is still `approved`): `status`. Refuse → `failed` (nothing changed)
   when: the host's `host`/`env` differ from the registry; the shim is outdated; free disk < `minFreeDiskMb`; the
   accepted policy hash changed since the proposal ("the checks changed; propose again"); **host drift** (running
   digests ≠ live belief), unless this is the target's first Neo deploy (then the running digests are recorded as
   `prev_digests` and adopted) or break-glass. An unreachable host or a held host lock (`busy`) waits in `approved`, and
   the start-by rule still applies. On a pass: record `prev_digests` and the health baseline's first sample, then move
   to `deploying` (step `pull`).
2. **pull** (job): its result must list exactly the manifest's digests (and labels) → else `failed`, nothing changed.
3. **backup** (job, only with migrations or `unknown`): its result must name a restore point → else `failed`.
4. **migrate** (job, only with migrations): failure → `needs_operator`, with the restore point on the card. The engine
   never restores a database.
5. **up** (job): take the baseline's second sample just before it. Failure → `rolling_back` when `autoRollbackAllowed`,
   else `needs_operator`.

A job that is still running is polled every `jobPollMs`. One `slow_step` notice after `slowStepNoticeMs`; never a kill.

### 8.5 Health windows

- After `up`: `windows` (2) windows of `windowMs`, a sample every `sampleMs`. A sample = the shim's `health` (target
  services) plus the environment's public `healthUrl` probed from the engine (when set).
- **Severe** (acts at once): a target service not running; a failing health check (container `unhealthy`, a
  `healthUrls` status ≥ 400 or no answer, or the public health URL failing) in `severeConsecutive` (2) samples in a row; a
  restart count up by ≥ `restartDelta` (1) since `up`; a running image ≠ the manifest's; no sample in a whole window.
- **Soft** (acts only when both windows are soft): with counters, the window's error rate > `errorRateFactor` (2) × the
  baseline rate and ≥ `minRequests` (50) requests in the window; or > `absErrorRate` (0.02) when the baseline is zero or
  unknown. Without counters, soft never fires, and the card says "error rate: not measured".
- `afterWindow`: window 1 severe → breach; window 1 soft → window 2; window 2 severe or both soft → breach; one soft
  window only → `live` with a warning line; both ok → `live`.
- A breach with no samples (host unreachable) → `needs_operator` (nothing can act safely without the host).
- `live` checks the version URL when set: still the old sha at the end of window 2 → `live`, plus a housekeeping item
  `version_unconfirmed` (no rollback: the health already passed).

### 8.6 Rollback

- **Automatic rollback** only when compatibility is `none` or `backward` and the deploy freeze is off: `rolling_back`
  runs `up` (`rb_up`) with `prev_digests` for the same services, then one window (`rb_window`, `rollbackWindowMs`, severe
  rules only) → `rolled_back` (the live belief returns to `prev_digests`), else `rollback_failed` (alert, high).
- With `forward_only` or `unknown` the engine never rolls back: `needs_operator` with the actions "Roll back app"
  (two-step: the app's previous images over the migrated database, recorded as break-glass), "Keep" (→ `live`) and
  "Handled by me" (→ `failed`; the next heartbeat adopts what runs).
- A manual rollback is a new proposal with `kind: "rollback"` (the previous live belief); across a `forward_only`
  migration it needs break-glass.

### 8.7 Release concurrency

One active deploy per project and environment (the partial unique index, §11); one open proposal per target (a newer
one supersedes it); one host job per project per host (the host lock); a start-by deadline (`startWithinMs`) after the
tap. Different projects, and one project in two environments, run side by side.

### 8.8 Crash safety and boot reconcile

The stepper never trusts memory. At boot, and on every tick, each non-final row is read and `nextAction` decides from
the row plus fresh facts: for a job step it first calls `job { job: <recorded op id> }`. `unknown` (the start never
reached the host) → start it once; `running` → poll; `done`/`failed` → use the record. Nothing runs twice (review focus
11). A `verifying` row resumes its window from the stored samples; a gap longer than `sampleGapRestart` × `sampleMs`
restarts the current window. While the host is unreachable no step starts, the row keeps its state, one `deploy_stuck`
item is raised after `unreachableNoticeMs`, and no rollback happens without fresh samples. The runner keeps its own
short timer only while a deploy is active (`sampleMs`, `jobPollMs`); the heartbeat step is the backstop that re-arms it.

### 8.9 Break-glass

A proposal with `breakGlass: { reason }` (at least `breakGlassMinReason` characters) and a cause (an incident, a todo or
a thread ref; for the operator's own `/deploy propose … --break-glass`, the command message is the cause). From a worker only when `deploy.workerBreakGlass` (default `true`: it is only a card). **It may skip:**
missing deploy evidence, the `fromBranch` rule, the host-drift refusal, the forward-only rule for a manual rollback.
**It never skips:** image identity (a mismatched label, digest pinning), the backup before a migration, release
concurrency, the start-by deadline, or the two-step approval. It is recorded as an `alert` decision and a `break_glass`
event, and the card lists exactly what it skips.

### 8.10 Deploy freeze

`/deploy stop` (admin) sets meta `deploy-freeze` (persists across reboots): proposals are refused, no step starts (a
rollback included: a breach while frozen → `needs_operator`), running host jobs finish, health sampling goes on.
`/deploy resume` lifts it. The fastest stop on a host is the operator removing the `authorized_keys` line
(`docs/deploy.md`).

### 8.11 Facts that reach W1, W2 and the dashboard

- `live` and `rolled_back` set the live belief (`deploy-live:<project>:<env>` = sha, digests, deploy id, at) and record
  one `deploy_seen` event `{ project, from, to, branch, env, by: "neo", deployId, digests }`.
- The scan's per-environment probes write `deploy:<project>:<env>` (the version probe) and `probe:<project>:<env>` (the
  health URL); the primary environment is mirrored to `deploy:<project>`/`probe:<project>`, so existing readers work
  unchanged. A new sha per environment is one `deploy_seen` with `env` and `by: "probe"`.
- `deployHistory(project, limit, env?)` filters by environment; an env-less legacy row counts for every environment.
- W2's incident tick passes the incident's `env`, so a dev deploy never marks a prod incident `deployed`; `deployed_by`
  is `neo:#<id>` for a Neo deploy.
- `what_changed` accepts `since: "last-deploy:<env>"`; `last-deploy` keeps today's meaning.
- An `undeployed` housekeeping item per environment when its oldest undeployed commit is older than
  `undeployedNoticeHours` (0 = off).

## 9. Engine-owned deploy tools (the worker surface)

### 9.1 Tools

| Tool | Arguments | Who | Answer |
|---|---|---|---|
| `deploy_status` | `{ project?, env? }` | every operator path | Per environment: owner, host (reachable/frozen), live sha and age, live digests (short), undeployed commits, the last deploys (id, state, when), the open proposal |
| `deploy_health` | `{ project?, env }` | every operator path | Per target service: state, health, restarts, image (short), HTTP check statuses, error counters. At most one host call per target per `healthMinIntervalMs`; otherwise the last answer with its age. No log text |
| `deploy_logs` | `{ project?, env, service, sinceMinutes?, lines? }` | every operator path | `dev`: up to `logs.maxLines`/`maxChars`. `staging`/`prod`: refused unless `observability.prodTelemetry` is `"redacted"` (decision 5); then lines matching `findSecret` or `observability.piiPatterns` are withheld and counted |
| `deploy_propose` | `{ project?, env, ref?, services?, kind?, reason, cause?, breakGlass? }` | dispatch runs, project sessions, the company (not side lanes) | "Proposed #42 … The operator approves or rejects it on its card; nothing changes on the server before that." / "Checking #42: …" / a refusal |

`project` defaults to the session's project; a project worker may name only its own (§8.2). No tool approves, starts,
cancels or rolls back a deploy.

### 9.2 Where they attach

`neoMcpServers` attaches them when `deps.deploy` is wired (operator surfaces only), the registry has a target for the
project (the company: any target), and the profile is not consult. Never on loops, consult runs, ingress, tainted
briefs or `CUSTOMER_CHAT`. `ingressToolDeps` sets `deploy: undefined`. A session marked customer-driven gets a refusal at
call time (checked per call, like `history_search`). Side lanes get the three read tools only.

### 9.3 Codex (absorbs ADR-0076)

Codex workers get the same tools through the per-run MCP bridge (`registerCodexMcpTools`), so a Codex worker reaches a
server exactly as a Claude worker does: through the engine. No grant, broker, egress allowlist, Docker socket or
credential reaches a Codex sandbox for production work. A Codex read-only side lane keeps today's rule (no `neo` tools).
ADR-0076's design had no code; its spec and plan are marked superseded (T32).

## 10. Operator surfaces

### 10.1 The card and its taps

Telegram: `cardText`/`cardButtons`; callback data `dep:<action letter>:<id>:<hash12>` (≤ 64 bytes); the handler checks
the admin first, like every callback. Console: `GET /api/deploys?project=&env=`, `GET /api/deploys/:id`, `POST
/api/deploy/answer { id, action, hash }`, `GET /api/hosts`, `POST /api/hosts/acknowledge { name }` (admin session; the
same `DeployRunner.answer` and `HostHeartbeat.acknowledge`).

### 10.2 Commands (admin only; in the `/` menu)

- `/deploy` — active and open deploys, then every target's live version.
- `/deploy <project> [env]` — the targets, live versions, host state, the last 10 deploys.
- `/deploy propose <project> <env> [sha|ready] [svc,svc] [--break-glass "<reason>"]` — the operator's own proposal (it
  still gets a card, and still needs the tap).
- `/deploy rollback <project> <env>` — a rollback proposal.
- `/deploy cancel <id>` — a `checking`, `proposed` or `approved` row.
- `/deploy stop` · `/deploy resume` — the deploy freeze.
- `/hosts` — every host: env, reachable, shim version, disk, frozen. `/hosts check <name>` — the first contact and a
  manual read. `/hosts ack <name>` — acknowledge an unknown host op (unfreezes).
- `/rules …` (§7.4) · `/audit` (§12.5).

### 10.3 Console

The project view gains an **Environments** panel: one row per environment (env, host, owner, live sha and age,
undeployed commits, health, the last deploy with its state) and the open card with Approve/Reject. A **Hosts** panel
beside the running-build panel. Every string is a key in `src/frontends/web/locales/{en,ar}/console.json` (the same
keys in both); shas, digests, IPs, ports, versions, counts and dates are LTR isolates (`ltr()`), with an RTL render test.

### 10.4 Attention items (source `deploy`; AR+EN explain templates, ADR-0059)

| Kind | Class | Raised when | Resolved when | Action |
|---|---|---|---|---|
| `registry_problem` | needs-you | a config entry was dropped (§4.2) | the next boot without it | — |
| `host_unreachable` | needs-you | `unreachableAfter` failed heartbeats (reason: host key mismatch, refused, timeout…) | a good heartbeat | — |
| `host_mismatch` | needs-you | the host's own host/env ≠ registry | they agree | — |
| `host_unknown_op` | needs-you | §5.8 step 5 | the operator acknowledges | Acknowledge |
| `host_drift` | needs-you | §5.8 step 4 | digests agree, or Adopt | Adopt current |
| `deploy_key_problem` | needs-you | a key check failed (§5.3) | the next good check | — |
| `shim_outdated` | needs-you | shim < `minShimVersion` | a newer shim answers | — |
| `host_disk_low` | needs-you | free disk < `minFreeDiskMb` | above it | — |
| `deploy_stuck` | needs-you | an active deploy's host unreachable past `unreachableNoticeMs` | the host answers | — |
| `undeployed` | housekeeping | §8.11 | a newer deploy | — |
| `version_unconfirmed` | housekeeping | §8.5 | the probe shows the sha | — |

The card itself, `needs_operator` and `rollback_failed` are decisions (needs-you through waiting work), not attention
items.

### 10.5 Metrics (`tools/metrics-snapshot.ts`, `docs/metrics.md`)

Deploys per week by final state; change failure rate = (`rolled_back` + `rollback_failed` + `needs_operator` + `failed`
after `up` started) ÷ deploys that reached `up`; median minutes approved → `live`; mean minutes `needs_operator` →
resolved; automatic rollbacks; refused proposals by reason. `--json` matches.

## 11. Ledger v22 (frozen once shipped)

```sql
CREATE TABLE hosts (
  name TEXT PRIMARY KEY, env TEXT NOT NULL,
  reachable INTEGER, fails INTEGER NOT NULL DEFAULT 0,
  last_ok_at INTEGER, last_error TEXT, last_error_at INTEGER,
  shim_version TEXT, shim_build TEXT, protocol INTEGER, docker_version TEXT, platform TEXT, disk_free_mb INTEGER,
  status TEXT,                               -- JSON: per project, the running services (bounded)
  frozen INTEGER NOT NULL DEFAULT 0, frozen_reason TEXT, frozen_at INTEGER, acked_by TEXT, acked_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE deploys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL, folder TEXT NOT NULL, env TEXT NOT NULL, host TEXT NOT NULL,
  kind TEXT NOT NULL,                        -- deploy | rollback
  state TEXT NOT NULL, step TEXT, attempt INTEGER NOT NULL DEFAULT 0,
  manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, proposal_key TEXT NOT NULL,
  sha TEXT NOT NULL, prev_sha TEXT, digests TEXT NOT NULL, prev_digests TEXT,
  evidence_id INTEGER, policy_hash TEXT, migration_compat TEXT NOT NULL,
  break_glass INTEGER NOT NULL DEFAULT 0, reason TEXT, cause TEXT,
  proposed_by TEXT NOT NULL,                 -- operator | company | worker | engine
  order_id TEXT, session_id TEXT, thread_id INTEGER, cause_msg_id INTEGER,
  decision_id TEXT, card_chat_id INTEGER, card_message_id INTEGER,
  approved_by TEXT, approved_ref TEXT, approved_at INTEGER,
  ops TEXT,                                  -- JSON: every job op id issued for this row
  host_job TEXT, restore_point TEXT, baseline TEXT, samples TEXT,   -- samples: JSON, newest samplesKeep
  outcome TEXT,                              -- plain words: the last refusal, failure or warning
  rollback_of INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
);
CREATE UNIQUE INDEX idx_deploys_active ON deploys (project, env)
  WHERE state IN ('approved','deploying','verifying','rolling_back','needs_operator','rollback_failed');
CREATE UNIQUE INDEX idx_deploys_open ON deploys (project, env) WHERE state IN ('checking','proposed');
CREATE INDEX idx_deploys_target ON deploys (project, env, id);
CREATE INDEX idx_deploys_state ON deploys (state);

CREATE TABLE policy_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_key TEXT NOT NULL UNIQUE, origin TEXT NOT NULL,      -- builtin | operator
  matcher TEXT NOT NULL, effect TEXT NOT NULL,             -- JSON PolicyMatcher; deny | ask | ask_trusted | off
  project TEXT, note TEXT,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT, updated_at INTEGER
);
```

No history-feed trigger watches these tables. **Meta keys:** `deploy-live:<project>:<env>`, `deploy:<project>:<env>`,
`probe:<project>:<env>`, `deploy-freeze`. **Ledger methods (T3):** deploys: `insertProposal(row): { row; supersededIds }
| { existing: row }` (one transaction), `transitionDeploy(id, from[], to, patch, at): boolean`, `patchDeploy(id, state,
patch, at): boolean`, `deployById`, `activeDeploy(project, env)`, `openDeploy(project, env)`, `deploysFor(project, env,
limit)`, `deploysInStates(states)`, `deployMetrics(since)`; hosts: `upsertHostStatus`, `recordHostFailure`, `hostRow`,
`hostRows`, `freezeHost`, `ackHost`, `ensureHostRow` (the first check); rules: `policyRows`, `ensureBuiltinRules`,
`setRuleEffect`, `addOperatorRule`, `removeOperatorRule`; W1: `passingVerificationAt(folder, sha, policyHash)`;
W2 extensions: `recordDeploySeen(project, folder, from, to, at, branch?, extra?: { env?; by?; deployId?; digests? })`,
`deployHistory(project, limit, env?)`. `AttentionSource` gains `"deploy"`.

**Events** (small data; never a payload, a key path, a token or a log line): `deploy_proposed`, `deploy_refused`
`{ project, env, reason }`, `deploy_superseded`, `deploy_approved`, `deploy_rejected`, `deploy_expired`,
`deploy_cancelled`, `deploy_step` `{ id, step, attempt, ok, detail }`, `deploy_live`, `deploy_failed`,
`deploy_rolled_back`, `deploy_rollback_failed`, `deploy_needs_operator`, `deploy_resolved` `{ id, how, by }`,
`deploy_adopted`, `deploy_frozen`, `deploy_unfrozen`, `break_glass`, `host_call` `{ host, verb, opId, ok, ms, exit,
error }`, `host_first_check`, `host_unknown_op`, `host_acked`, `policy_match` `{ rule, effect, mode, folder, tool, fp }`,
`policy_rule_changed`, `audit_run`.

## 12. Security, firewall and isolation

1. **Customer firewall.** Deploy tools attach only on operator surfaces (`deps.deploy`), never on ingress, consult,
   loops, tainted briefs or `CUSTOMER_CHAT`; a customer-driven session gets a refusal per call. Production log lines
   reach a worker only under decision 5's data policy. `/deploy` never shows log lines, so no production text lands in
   a thread the task history indexes.
2. **Engine-held access.** The deploy key, host keys and the image-registry token stay with the engine: paths in
   config, values in files or `.env`, never in a worker env, an argv a worker can read, a tool answer, an event, a card or
   a log line (AC 5.2.15).
3. **What runs where.** The engine runs `ssh` and `git` through `runCommand` (arg arrays, scrubbed env, explicit
   timeouts). The shim runs only commands from its root-owned host config, with arguments only from validated request
   fields. No worker-written code runs engine-side or host-side.
4. **Secrets per environment (5.7).** Production secrets live only on the production host (its `.env` files, the shim's
   `secrets/`, Coolify's store). The dev host holds the deploy keys and, until the operator retires it, the ADR-0070
   prod-ops key. The image-registry token names (`deploy.imageAuth.*.tokenEnv`, `usernameEnv`) join the always-stripped
   set (like relay keys), so no worker sees them in either scrub mode.
5. **`/audit`** (`audit.ts`; admin; on demand; `audit_run` event). Stable checks:

| Id | Status when it fails | Checks |
|---|---|---|
| `deploy.key.mode` | fail | each configured key: regular file, no group/other bits |
| `deploy.key.owner` | fail | owned by the engine's uid |
| `deploy.key.path` | fail | the guard treats the path as a secret (`isSecretName`) |
| `deploy.key.allowlisted` | fail | a deploy key appears in `~/.claude/security/ssh-identities.json` (ADR-0070) |
| `deploy.hostkey.pinned` | fail | every remote host has `ssh.hostKey` |
| `prod.general-key` | warn | `ssh-identities.json` has entries: the ADR-0070 identity is still allowed (key path and folder shown, never content) |
| `env.scrub` | warn | `tools.workerEnv.engineSecrets` is `report`: engine keys are visible to workers |
| `host.env` | fail / warn | the guard's `host.json` env differs from the registry's local env / is missing (the guard then assumes prod) |
| `neo.dotenv.mode` | fail | Neo's `.env` is not 0600 |
| `projects.dotenv.prod` | warn | a project `.env*` file on this host whose value names a staging/prod endpoint: file and key names only, never a value (`audit.scanProjectEnvFiles`, files ≤ `audit.maxEnvFileBytes`) |
| `policy.mode` | warn | an `owner: neo` prod target exists while `policy.prodRules` is not `enforce` |
| `workers.same-uid` | accepted | deploy keys are readable by a worker's own processes (ADR-0084 D3); the bounds of §5.9 apply |
| `deploy.frozen` | info | the deploy freeze is on |

6. **Governor.** The rules only make decisions stricter; `ask` is a fence escalation; floors deny on every path; nothing
   here adds an allow. Tool-level, as ADR-0084 D3 states; §7.5 lists what is not caught.
7. **The shim.** Typed input only, no shell, root-owned config, refuses uid 0 and a writable config, its own ops log,
   `restrict` + `ForceCommand` + `from=`. Run `/security-scan` and `/security-review` on the whole change before T33 ends.

## 13. Config

Every value has a reader that keeps the default for a bad value (and logs it) and a `docs/CONFIG.md` row
(restart-gated). **S** = safety (kept, configurable), **G** = guard (keeps the daemon from blocking), **N** = notice only
(never stops work), **W** = a work limit (default none).

**`hosts.<name>`**: §4.1–4.2.

**`projects.<name>.environments.<env>`**: `host` · `owner` `"external"` · `fromBranch` (default `deployBranch`, else the
git producer's base branch) · `domains` `[]` · `deployedVersionUrl` · `deployedVersionPath` `"version"` · `healthUrl` ·
`imageTag` `"{sha}"` · `identity` `"label"` · `primary` · `prodConfigGlobs` `["**/docker-compose*.y*ml",
"**/compose*.y*ml", "**/.env.prod*", "**/.env.production*", "**/Dockerfile*", "deploy/**", "infra/**", "k8s/**"]`.

**`deploy`**: `enabled` false · `startWithinMs` 1800000 (S) · `proposalTtlMs` 0 (W) · `statusFreshMs` 600000 (G) ·
`jobPollMs` 10000 (G) · `slowStepNoticeMs` 1800000 (N; 0 = no notice) · `unreachableNoticeMs` 900000 (N) ·
`minFreeDiskMb` 2048 (S) · `minShimVersion` `"1.0.0"` (S) · `workerBreakGlass` true · `breakGlassMinReason` 20 (S) ·
`breakGlassConfirmMs` 300000 (S) · `healthMinIntervalMs` 30000 (G) · `undeployedNoticeHours` 72 (N; 0 = off) ·
`samplesKeep` 200 (G) · `ssh` `{ connectTimeoutSec: 10, serverAliveSec: 15, callTimeoutMs: 120000, maxResponseChars:
1000000 }` (G) · `heartbeat` `{ everyMs: 300000, unreachableAfter: 3 }` (G/N) · `verify` `{ windows: 2, windowMs: 300000,
sampleMs: 30000, severeConsecutive: 2, restartDelta: 1, errorRateFactor: 2, minRequests: 50, absErrorRate: 0.02,
rollbackWindowMs: 300000, sampleGapRestart: 3 }` (S) · `logs` `{ maxLines: 200, maxChars: 20000 }` (S: data exposure) ·
`oci` `{ timeoutMs: 20000, maxManifestBytes: 4194304, maxConfigBytes: 4194304 }` (G) · `imageAuth` `{ "<registry host>":
{ "usernameEnv": "…", "tokenEnv": "…" } }` (names only) · `audit` `{ scanProjectEnvFiles: true, maxEnvFileBytes: 65536 }`.

Host jobs have no engine timeout (W, none): a migration is never interrupted. The host config may give one per command.

**`policy`**: `prodRules` `"off"` · `prodShellFolders` `[]` · `observeEventEveryMs` 3600000 · `browserTools`
`["mcp__playwright__browser_navigate", "mcp__playwright__browser_tabs", "mcp__chrome__navigate_page",
"mcp__chrome__new_page"]`.

**`neoEnv`**: `enabled` false.

## 14. Acceptance criteria (each is one failing test first)

**Foundation**
- F.1 Protocol: every verb's request round-trips through `encodeCommand`/`decodeCommand`; a payload over 16 KiB, a wrong
  protocol token, an unknown verb, a fourth token, non-base64url text, an op id outside `OP_ID_RE`, a name outside
  `NAME_RE`, an image without `@sha256:<64 hex>` are each refused with `bad_request`; `parseResponse` refuses non-JSON, a
  wrong `v`, a verb or op id that differs from the request, and output over the cap (never a success).
- F.2 A v21 ledger with rows (a todo, an order, a verification) migrates to v22 with the same row counts and a
  `.bak-v21`; the new tables are empty; a second active row for one project and environment throws; a second open row
  throws; a second `migrate` does nothing. The v21 test pins its list to `version <= 21`.
- F.3 `transitionDeploy` moves only from a listed state and returns false otherwise; `insertProposal` returns the open row
  for the same proposal key, and otherwise supersedes the open row and inserts, in one transaction; `recordDeploySeen`
  with `extra` stores `env`/`by`; `deployHistory(project, n, "prod")` returns prod rows and env-less rows, newest first.
- F.4 Config readers: defaults for `undefined`; each rule of §4.2 drops exactly the bad entry with one message
  (a key in `~/.ssh/sub/k` refused; a local prod host refused; `owner: "neo"` on the local host refused; a prod
  `*.example.com` that covers a dev `api-dev.example.com` refused; an environment with an unknown host dropped); a
  project with `environments` ignores its top-level probe fields with one warning.
- F.5 The registry: `localEnv()` is `dev` with no local host; `target`, `targets`, `primaryEnv` (explicit, else `prod`,
  else the only one); `endpoints()` holds staging and prod names only (a dev domain is absent), lower-case, IPv6 without
  brackets, wildcard suffixes.

**5.1 Registry, heartbeat and probes**
- 5.1.1 Per-environment probes write `deploy:<project>:<env>` and `probe:<project>:<env>`; the primary is mirrored to the
  old keys; a project without `environments` gives exactly today's rows (the existing probe tests pass unedited).
- 5.1.2 A new sha in one environment records one `deploy_seen` with that `env` and `by: "probe"`; the same sha again
  records none.
- 5.1.3 The heartbeat skips a host with no row; `/hosts check` creates it (`host_first_check`); a good tick updates the
  row and resolves `host_unreachable`; `unreachableAfter` failures raise it once; a host-key failure says "host key
  mismatch".
- 5.1.4 A host whose own `host`/`env` differ from the registry raises `host_mismatch`, and proposals for it are refused.
- 5.1.5 Host drift on an `owner: neo` target raises `host_drift` with services and both digests; an `external` target
  never does; none while a deploy of the target is active; Adopt records `deploy_adopted` and resolves it.
- 5.1.6 A job op id in `status.ops` that the engine never issued, or an unknown `logs` op id, raises `host_unknown_op`
  (high) and freezes the host; proposals are refused until `/hosts ack` (recorded).
- 5.1.7 `shim_outdated` and `host_disk_low` are raised and resolved at their thresholds.
- 5.1.8 `undeployed` appears only after `undeployedNoticeHours`; 0 never raises it.

**5.2 Engine-owned access**
- 5.2.1 `sshArgv` is exactly §5.3's list, ends with the host and the three protocol tokens, and never contains a shell; the
  spawned env has no `SSH_AUTH_SOCK`/`SSH_AGENT_PID` and no engine key; every call passes `callTimeoutMs`.
- 5.2.2 A missing key, a key that is not a regular file, has group/other bits or another owner → no process starts,
  `{ kind: "key" }`, `deploy_key_problem`.
- 5.2.3 `knownHostsLine` gives `[address]:port <key>` (port ≠ 22) or `address <key>`, plus one line per extra address.
- 5.2.4 Every transport failure is typed; `host_call` events never carry the payload.
- 5.2.5 The shim (request mode) answers exit 64 with a JSON `bad_request` for anything `decodeCommand` refuses, and runs
  nothing (a fake exec counts zero calls).
- 5.2.6 The shim refuses to run as uid 0, with a config not owned by root, or writable by its user or others.
- 5.2.7 Host-side validation: an unknown project, an unconfigured service, an image of another repo, a malformed digest →
  refused, nothing runs.
- 5.2.8 Host jobs: a job verb starts `--job <opId>` detached and answers `running`; the same op id again returns the record
  and starts nothing; `job` reports running/done/failed with exit and a bounded tail; a job outlives the request process
  (a fake long command); a job op id never reaches job mode from `SSH_ORIGINAL_COMMAND`.
- 5.2.9 The lock: two job verbs for one project → the second answers `busy`; another project proceeds.
- 5.2.10 The ops log: one line per call; rotation at the cap keeps `opsLogKeep` files.
- 5.2.11 Compose driver (fake docker CLI): `up` writes the pin file and runs §5.7's arg array; `pull` fails when the pulled
  RepoDigest differs; `status`/`health` read state, health, restarts, digest and label; `logs` caps lines; `migrate` runs
  the new image of `migrate.service` with its network and env file.
- 5.2.12 Coolify driver (fake API from the pinned OpenAPI fixture): `apply` sets the image variables, starts the rollout,
  polls it to its end; a running rollout → `busy`; the token never appears in an answer, an error or the ops log.
- 5.2.13 `install-host.sh --print`: the `authorized_keys` line is `restrict,from="…",command="…" ssh-ed25519 …`, the file
  is root-owned 0644; the drop-in has `ForceCommand` and every `no` line of §5.2; it refuses a non-ed25519 key, an empty
  `from`, a checksum mismatch, a config that fails `--check-config`.
- 5.2.14 `keygen.ts` refuses an existing key, writes 0600, prints only the public key.
- 5.2.15 A full fake deploy (fake transport, fake registry): no tool answer, event, card text or console view contains a
  key path, a host key, a token or a log line.

**5.3 NEO_ENV**
- 5.3.1 With `neoEnv.enabled`, every launch path (dispatch, project, company, loop, consult, side lane; Claude and Codex)
  has `NEO_ENV` equal to `localEnv()`; a `workerEnv.NEO_ENV` is ignored with one warning; disabled → absent.
- 5.3.2 Floor `neo-env` denies on every path, trusted folders included: `export NEO_ENV=prod`, `NEO_ENV=prod bun x`,
  `env NEO_ENV=x cmd`, `env -u NEO_ENV cmd`, `unset NEO_ENV`, `declare -x NEO_ENV=y`, `bash -c 'export NEO_ENV=x'`,
  `echo x >> "$CLAUDE_ENV_FILE"`; `echo $NEO_ENV` is allowed.

**5.4 The prod rule set (decision 7)**
- 5.4.1 Built-in rows are inserted once at boot with §7.1's effects; a changed effect survives the next boot; `/rules set`
  refuses a floor.
- 5.4.2 `prod-endpoint` (review focus 6), each **matched**: `cd x && ssh prod-1 uptime`; `FOO=1 curl
  https://api.shop.example.com/x`; `sh -c "curl https://shop.example.com"`; `bash -lc 'ssh deploy@203.0.113.10 ls'`;
  `eval "scp a prod-1.example.net:/tmp"`; `sudo -u x ssh PROD-1.EXAMPLE.NET`; `xargs -n1 ssh 203.0.113.10`; `ssh -J
  bastion [2001:db8::10]`; `rsync -e "ssh -i k" ./d prod-1:/srv`; `psql "postgres://u:p@203.0.113.10:5432/db"`;
  `DATABASE_URL=postgres://u@prod-1.example.net/db bun run migrate`; `npx playwright test
  --base-url=https://shop.example.com`. Each **not matched**: `grep -rn shop.example.com src`; `echo
  https://shop.example.com`; `git log --grep shop.example.com`; `curl https://api-dev.shop.example.com`; `ssh devbox
  uptime`.
- 5.4.3 Effects: `ask` gives `{ escalate, fenced: true }` (a trusted folder still asks; a loop, a consult and ingress
  deny); `ask_trusted` gives a plain escalation; `deny` gives the rule's reason, which names `deploy_propose`; `off` gives
  no hit.
- 5.4.4 In a `prodShellFolders` folder, `prod-endpoint`/`prod-docker`/`prod-kube`/`remote-db` become `ask_trusted`;
  `remote-change`, `*-default`, `prod-browser` and the floors do not change.
- 5.4.5 `prod-docker`: `docker --context prod-1 ps`, `docker -H ssh://u@x ps`, `docker --host=tcp://10.0.0.5:2376 ps`,
  `DOCKER_HOST=ssh://x docker compose up`, `DOCKER_CONTEXT=prod-1 docker ps` → ask; `prod-docker-default`: `docker context
  use prod-1`, `export DOCKER_HOST=ssh://x` → deny; `docker ps`, `docker compose up -d` (local) → no hit.
- 5.4.6 `prod-kube`/`prod-kube-default` likewise, only for contexts the registry names; `KUBECONFIG=… kubectl get pods`
  → ask.
- 5.4.7 `remote-change` (any host): `ssh h 'docker compose up -d'`, `ssh h sudo systemctl restart api`, `ssh h 'cat >
  /etc/x'`, `ssh h bash -s < s.sh`, `ssh h <<'EOF'` with a body, `cat s.sh | ssh h bash`, `scp f h:/x`, `ssh h 'git
  pull'` → ask; `ssh h 'docker ps'`, `ssh h uptime`, `scp h:/x .` → no `remote-change` hit.
- 5.4.8 `remote-db`: `ssh h 'psql -c "select 1"'`, `ssh h docker exec db psql` → ask (`ask_trusted` in a listed folder);
  `ssh h docker exec api sh` → `remote-change`.
- 5.4.9 `prod-browser`: each `browserTools` tool with a prod URL → ask; with a dev URL → no hit; WebFetch unchanged.
- 5.4.10 Floor `deploy-identity`: Read/Grep/Glob of a deploy key or `data/deploy/**`, `cat ~/.ssh/neo-deploy-prod-1`, `cp`
  of it, `ssh neo-deploy@prod-1`, `ssh -l neo-deploy x`, `ssh -o User=neo-deploy x`, a word `neo-deploy/1` → deny on
  every path.
- 5.4.11 Precedence: floors first; the strictest hit; an `ask_trusted` hit never loosens a fence escalation from the
  project fence, a publication action, a lane rule or the cause gate (each pair tested).
- 5.4.12 Observe: built-in verdicts unchanged; one `policy_match` per rule, folder and fingerprint per
  `observeEventEveryMs`; enforce applies them; operator rules enforce in every mode.
- 5.4.13 Operator rules: `endpoint`, `program`, `path` and `tool` matchers match as §7.4 says; a regular-expression-like
  value, an empty value or an unknown kind is refused; `rm` removes; each change is an event and applies at once.
- 5.4.14 The hook and `canUseTool` reach the same verdict for every case above (a spy on both paths).

**5.5 The state machine**
- 5.5.1 Each refusal of §8.2 steps 1–7 is one plain reason, a `deploy_refused` event and no row.
- 5.5.2 With evidence → `proposed` and one card; without → `checking`, then `proposed` on a pass, or `failed` with the
  reason and no card.
- 5.5.3 Changing any manifest field changes `manifestHash`; `canonicalJson` ignores key order.
- 5.5.4 Only `answer(approve)` with the admin, a current hash and state `proposed` approves; a typed reply is refused as an
  approval; a stale hash, a final state, a non-admin are refused; two approvals → one transition.
- 5.5.5 Approve with an active deploy on the target is refused and the card stays; a newer proposal supersedes the open
  one (card edited), never an approved or active one; the same proposal key returns the open row.
- 5.5.6 `startWithinMs` expires an approved row that never passed preflight; 0 never expires it.
- 5.5.7 Preflight refusals of §8.4 step 1 → `failed`, with no job started; the first Neo deploy adopts the running
  digests.
- 5.5.8 Steps run in order with `opIdFor` ids written before each call; a pull digest mismatch → `failed`; a backup with
  no restore point → `failed`; a migrate failure → `needs_operator` with the restore point; an up failure → `rolling_back`
  (`none`/`backward`) or `needs_operator` (`forward_only`/`unknown`).
- 5.5.9 Health windows: each severe condition of §8.5 acts at once; soft acts only when both windows are soft; one soft
  window → `live` with a warning; no samples in a window → `needs_operator`; no counters → soft never fires.
- 5.5.10 A breach with `none`/`backward` → `rolling_back` → `rolled_back` (live belief = prev) or `rollback_failed`
  (alert); with `forward_only`/`unknown` → `needs_operator`, never a rollback (review focus 7).
- 5.5.11 `live` writes the live belief and one `deploy_seen` (env, `by: "neo"`, digests); `version_unconfirmed` when the
  version URL still shows the old sha.
- 5.5.12 Crash in every step (fake transport counts starts): reconcile reads `job` first; `unknown` starts once,
  `running` polls, `done` uses the record; no step starts twice (review focus 11); a `verifying` row resumes, and
  restarts its window after a gap.
- 5.5.13 An unreachable host mid-deploy starts nothing, raises `deploy_stuck` once after `unreachableNoticeMs`, never
  rolls back without samples.
- 5.5.14 `migrate` is polled with no engine timeout; one `slow_step` notice after `slowStepNoticeMs`.
- 5.5.15 The deploy freeze refuses proposals, starts no step (rollback included), lets running jobs finish, keeps
  sampling; resume continues.
- 5.5.16 `needs_operator` actions: "Roll back app" needs Confirm and is recorded as break-glass; "Keep" → `live`; "Handled
  by me" → `failed`, and the next heartbeat adopts; each is a `deploy_resolved` event with the admin's ref.
- 5.5.17 A `kind: "rollback"` proposal with no previous live belief is refused; across a forward-only migration it needs
  break-glass.

**5.6 Break-glass**
- 5.6.1 Without a long enough reason or a cause → refused.
- 5.6.2 It skips exactly the four checks of §8.9 and none other (a label mismatch, a missing backup command, an active
  deploy and an expired start-by still refuse).
- 5.6.3 Its card is marked and lists the skipped checks; Approve arms Confirm; Confirm after `breakGlassConfirmMs` is
  refused; it is an `alert` decision and a `break_glass` event.
- 5.6.4 `workerBreakGlass: false` refuses a worker's break-glass proposal; the operator's command still works.

**5.7 Secrets and audit**
- 5.7.1 `/audit` gives every check of §12.5 with its status on fixtures (a 0644 key, a key in `ssh-identities.json`, a
  missing `host.json`, a project `.env` naming a prod domain, `engineSecrets: report`).
- 5.7.2 A planted secret value in a project `.env` never appears in the audit text or its event.
- 5.7.3 The `imageAuth` env names are absent from every worker env in both scrub modes.

**6.1 The registry contract (W6.1)**
- 6.1.1 A `neo.yaml` in a project folder that names environments or hosts changes nothing in the registry.
- 6.1.2 The registry has no setter; `catalog` is never set by W5.

**C. Codex**
- C.1 A Codex dispatch on an operator path registers the deploy tools on its bridge; a Codex read-only side lane gets no
  `neo` tools (today's rule); no key path, host key or token appears in a Codex env or argv.

**I. Integration with W1 and W2**
- I.1 `verify()` with `revision: true` requires only `checks`, `migration` and `contract` as touched; it runs no reviewer
  and asks for no claim; the row has trigger `revision` and order id `deploy:<id>`; every W1 and W2 test passes unedited.
- I.2 `what_changed` with `since: "last-deploy:prod"` starts at the newest prod `deploy_seen`; `last-deploy` is unchanged.
- I.3 The incident tick marks an incident `deployed` only from a `deploy_seen` of its own env (or an env-less one).

**S. Surfaces**
- S.1 `cardText` for a normal, a first-deploy and a break-glass card has every line of §8.3, with each sha, digest,
  number and date inside an LTR isolate; `parseCardCallback(cardButtons(...)[i].data)` round-trips and stays ≤ 64 bytes.
- S.2 The card is edited at each state and step change and never per sample; a final, superseded or expired card has no
  buttons.
- S.3 The console Environments and Hosts panels render from the API; the AR and EN catalogues have the same keys; an RTL
  render test shows shas, digests, IPs and numbers left-to-right.
- S.4 Every new attention kind is in the needs-you class table (coverage test) and has AR and EN explain templates.
- S.5 Each command of §10.2 works for the admin, refuses others, is in the `/` menu and in `/help`.
- S.6 The metrics of §10.5 match a fixture ledger; `--json` matches the text.

**H. The local harness (opt-in, `NEO_DEPLOY_HARNESS=1`, needs Docker; never in the default `bun test`)**
- H.1 A container (pinned base digest, sshd published on 127.0.0.1 only) with the compiled shim and a fake docker: a
  proposal reaches `live`; a severe breach → `rolled_back`; a forward-only breach → `needs_operator`; the engine killed
  during `migrate` reconciles without a second migrate; `ssh -t … bash` gets only the shim's refusal; a port forward is
  refused.

## 15. Edge cases

1. **The host is unreachable when the operator taps Approve.** Preflight waits; the start-by deadline expires the row; the
   card says so.
2. **The host drops during `up`.** The host job goes on; the engine polls when it can; `deploy_stuck` after the notice
   time; no rollback without samples.
3. **The engine restarts mid-step.** §8.8: the job record decides; nothing runs twice.
4. **Two taps race** (Telegram and the console). One compare-and-set wins; the other surface's card is edited.
5. **A tap on an old card.** The hash no longer matches: "This card is out of date."
6. **Approve while another deploy of the target runs.** Refused; the card stays for a later tap.
7. **A newer proposal while one waits for a tap.** The older is superseded; an approved or active one never is.
8. **A merge commit with no verdict.** The revision check runs it.
9. **The accepted policy changes after the proposal.** Preflight fails: "the checks changed; propose again".
10. **An image is missing for one service.** Refused, naming the service; the operator can pick fewer services.
11. **No revision label.** Refused unless the target sets `identity: "tag"` (the operator's choice). A wrong label always
    refuses.
12. **The registry returns a different digest at pull time.** `failed` before anything changed.
13. **Someone changed production by hand.** Host drift: the item, and preflight refuses until the operator adopts or
    proposes break-glass.
14. **The first Neo deploy of a target.** The running images become `prev_digests`; the card says so.
15. **Migrations but no backup command on the host.** Refused at the proposal.
16. **The backup prints no restore point.** `failed` before `migrate`.
17. **`migrate` fails half-way.** `needs_operator` with the restore point. Restoring is the operator's work.
18. **A migration runs for an hour.** Never killed; one notice.
19. **`up` fails on a forward-only release.** `needs_operator`; the database is already migrated.
20. **A severe breach on a forward-only release.** `needs_operator`. "Roll back app" is break-glass with Confirm.
21. **The rollback itself fails.** `rollback_failed`, an alert; the target stays held.
22. **A service has no health check and no URL.** Container state and restarts only; the card says "health: container
    state only".
23. **No metrics endpoint.** Soft breaches never fire; the card says "error rate: not measured".
24. **The version URL is cached and shows the old sha.** `live` plus `version_unconfirmed`.
25. **The deploy key file was changed to 0644.** No call; `deploy_key_problem`; `/audit` fails it.
26. **The host was rebuilt (new host key).** "host key mismatch"; the operator checks and updates `ssh.hostKey`.
27. **The dev host's IP changed.** `from=` refuses; `host_unreachable` ("refused"); the runbook updates the key line.
28. **A stolen key from this host is used.** Unknown op → host frozen; drift; the ops log (§5.9).
29. **A worker proposes for another project.** Refused (only the company and the operator may).
30. **A customer-driven session calls a deploy tool.** Refused at call time.
31. **A loop wants to propose a deploy.** It has no deploy tools.
32. **Codex.** The same tools through the bridge; no network to the host from its sandbox.
33. **`owner: external`.** Status, probes and drift-free observation only; proposals refused.
34. **A prod domain wildcard that covers a dev domain.** Refused at boot; the dev work is never fenced as prod.
35. **A local host declared prod.** Refused; `localEnv()` stays `dev`.
36. **IPv6, upper case, a trailing dot.** Normalised before matching.
37. **`ssh $(cat host)`.** Not caught (§7.5); the deploy tools are the supported path.
38. **An operator rule as wide as `program curl`.** Allowed: the operator's own choice; listed by `/rules`.
39. **The deploy freeze during `verifying`.** Sampling goes on; a breach becomes `needs_operator` (no rollback).
40. **Two projects deploy on one host at once.** Allowed; separate locks.
41. **Coolify is already rolling out the app** (a click in its UI). `busy`; `up` waits; after `migrate`, it keeps waiting
    and never rolls the database back.
42. **A host job's output holds a secret** (a DSN in a migration error). `findSecret` withholds the line before the tail is
    stored or shown.
43. **A multi-arch image without the host's platform.** Refused at the proposal.
44. **A rollback proposal with no previous live belief.** Refused.
45. **A proposal TTL of 0 and a card nobody taps for a week.** It stays; preflight still checks drift and the policy hash
    if it is ever approved.
46. **`/hosts check` on a host whose shim answers a newer protocol.** Refused as `protocol`; the item names both versions.

## 16. Rollout (after the operator's reload makes the build live; every step that touches a server has its own OK)

1. Reload with everything off: v22 migrates; nothing visible changes. `/gated` names ADR-0095/0096.
2. Config, then a reload: the registry (`hosts`, `environments`, every target `owner: "external"`), `neoEnv.enabled:
   true`, `policy.prodRules: "observe"`, `policy.prodShellFolders: ["/home/prod-ops"]`. Run `/audit`. One week: read the
   `policy_match` events, fix the registry's names, count false matches.
3. **Installing the shim on a host is a release (the operator's own OK):** build it on the dev host (`bun
   tools/deploy/build-shim.ts`), make the key (`bun tools/deploy/keygen.ts prod-1`), copy both to the host, run
   `install-host.sh` there with the dev host's addresses and the shim's checksum, write the host config, copy the printed
   host key into Neo's config, reload, then `/hosts check prod-1` (the first contact).
4. `policy.prodRules: "enforce"` after the observe week.
5. **The first `owner: "neo"` target (the operator picks it):** recommended, one stateless service without migrations,
   whose CI labels its images with `org.opencontainers.image.revision` (`docker/metadata-action` does by default).
   `deploy.enabled: true`, reload, `deploy_propose`, read the card, tap.
6. Each further target is its own change of `owner`, the operator's call. A project that ships through its own pipeline
   today (for example a GitHub Actions + Coolify release) keeps `owner: "external"` until the operator moves it; moving
   it means switching that pipeline off (its own change, its own OK) and, for Coolify apps, naming images through
   `NEO_IMAGE_*` variables.
7. When prod-ops no longer needs SSH for deploys, the operator decides when to remove its `ssh-identities.json` entry and
   the general prod key from this host (`/audit` shows both).

## 17. Parallel build groups (file ownership; details in the plan)

- **F (in order):** T1 types + protocol → T2 migration → T3 ledger methods; T4 config (beside T2–T3) → T5 registry.
- **P (parallel after F; disjoint files; T7 after T6):** T6 `bash-walk.ts` → T7 `policy.ts` · T8 `deploy-manifest.ts` +
  `deploy-compat.ts` · T9 `deploy-health.ts` · T10 `deploy-machine.ts` · T11 `oci-client.ts` · T12 `deploy-card.ts` ·
  T13 `host-transport.ts`.
- **H (parallel with P; owns `tools/deploy/**`; T15–T17 after T14):** T14 shim core · T15 compose driver and the
  driver-independent verbs · T16 Coolify driver · T17 build, install, keygen.
- **G (after P and H):** T18 revision check (`verify*.ts`, `verdict.ts`, `deploy-evidence.ts`) · T19
  `host-heartbeat.ts` · T20 `deploy-runner.ts` → T21 `deploy-stepper.ts` · T22 `producers/scan.ts`, `probe.ts`,
  `incident-tick.ts`, `what-changed.ts`, `project-view.ts` · T23 `governor.ts` · T24 `worker-profile.ts`,
  `worker-env.ts`.
- **W (after G; lanes share no file):** α T25 `deploy-tools.ts`, `dispatch.ts`, `pipeline.ts`, `ingress.ts` · β T26
  `telegram.ts`, `web.ts`, `web-channel.ts` → T27 console, catalogues, attention files · γ T28 `commands.ts`, `audit.ts` ·
  δ T29 `daemon.ts` · ε T30 metrics.
- **D:** T31 harness · T32 docs · T33 final review and security scan.

## 18. Out of scope (later)

Image signing and its verification on the host (cosign, keyless CI identity); Neo building or pushing images (a
publication with its own ADR); a runner, agent or MCP server on any host; short-lived SSH certificates (the upgrade path
when hosts multiply); SOPS for project secrets; the W6 catalogue (`neo.yaml`, blast radius, change-sets, contract
gates); allow rules, scoped grants and offers (old P4.4/4.5); Kubernetes drivers (rules only); auto-deploy of any kind;
dev deploys on the local host (workers already run local stacks under the governor).

## 19. Files

New: `src/engine/deploy-types.ts`, `deploy-protocol.ts`, `project-registry.ts`, `host-transport.ts`, `oci-client.ts`,
`policy.ts`, `deploy-manifest.ts`, `deploy-compat.ts`, `deploy-health.ts`, `deploy-machine.ts`, `deploy-evidence.ts`,
`deploy-runner.ts`, `deploy-stepper.ts`, `host-heartbeat.ts`, `deploy-tools.ts`, `deploy-card.ts`, `deploy-cfg.ts`,
`audit.ts`; `tools/deploy/shim/` (`main.ts`, `request.ts`, `host-config.ts`, `exec.ts`, `jobs.ts`, `ops-log.ts`,
`lock.ts`, `verbs.ts`, `docker.ts`, `health.ts`, `metrics.ts`, `drivers/driver.ts`, `drivers/compose.ts`,
`drivers/coolify.ts`), `tools/deploy/build-shim.ts`, `tools/deploy/keygen.ts`, `tools/deploy/install-host.sh`,
`tools/deploy/host-config.example.json`, `tests/deploy-harness/` (opt-in), `tests/fixtures/coolify/`, `docs/deploy.md`,
`docs/tools/deploy.md` (status `candidate`); tests for each. Changed: `bash-walk.ts`, `governor.ts`,
`ledger-migrations.ts`, `ledger.ts`, `config.ts`, `producers/git.ts`, `producers/scan.ts`, `producers/probe.ts`,
`incident-tick.ts`, `what-changed.ts`, `project-view.ts`, `verify.ts`, `verify-profile.ts`, `verify-producers.ts`,
`verdict.ts`, `verify-hub.ts`, `worker-profile.ts`, `worker-env.ts`, `dispatch.ts`, `pipeline.ts`, `ingress.ts`,
`telegram.ts`, `web.ts`, `web-channel.ts`, `web/app.ts`, the console catalogues, `commands.ts`, `needs-you.ts`,
`attention-explain.ts`, `attention-actions.ts`, `daemon.ts`, `tools/metrics-snapshot.ts`, `docs/CONFIG.md`,
`docs/metrics.md`, `docs/HISTORY.md`, `docs/sdk-notes.md`, the status lines of ADR-0070 and ADR-0076, the Codex grants
spec and plan (a superseded note), `CONTEXT.md` (§20, by the coordinator), `/home/neo/agent/CLAUDE.md` (untracked).

## 20. Terms for CONTEXT.md

Add under a new heading "Hosts and deploys (ADR-0095, ADR-0096)":

**Project registry**: The engine's one list of projects, their environments and the hosts those run on, read from the
engine's own config. Where production is and who deploys it are never read from a project's files. _Avoid_: inventory,
catalog (that is W6's descriptive part), registry (alone: that is the session registry).

**Host**: A server Neo knows by name. The local host is where Neo and every worker run (dev, or staging); a remote host
is reached only through its deploy shim. _Avoid_: node, box, machine, server (alone).

**Environment**: One of `dev`, `staging`, `prod`: where a deployment runs and how strict its rules are. `prod` is where
customers are. _Avoid_: stage, tier, host environment (that is what the local server is, ADR-0039), staging (for the
integration branch).

**Deploy target**: One project in one environment: its host, its owner, the branch it deploys from, its domains and its
version and health URLs. _Avoid_: deployment (alone), app.

**Deploy owner**: Who changes what runs on a deploy target: `external` (the project's own pipeline; Neo only watches) or
`neo` (only through Neo's deploys). _Avoid_: release path, mode.

**Target service**: One service of a deploy target as the host config names it, with its image repository. _Avoid_:
service (alone: that is the upgrade guard's folder), container.

**Deploy shim**: The one program a deploy key can run on a remote host: a forced command that accepts only its verbs, as
typed JSON, for the projects its host config names. _Avoid_: agent, runner, deploy script.

**Host config**: The shim's own root-owned settings on a host: how each project runs there (driver, folders, commands,
health, metrics). The engine says what to run; the host config says how. _Avoid_: remote config, inventory.

**Deploy key**: The engine's SSH key for one remote host's `neo-deploy` user. It works only from the dev host and only
for the shim, and it never reaches a worker. _Avoid_: prod key, deploy credential.

**Host job**: A long shim step (pull, backup, migrate, up) that runs detached on the host under its op id, so a dropped
connection or an engine restart never runs it twice and never interrupts it. _Avoid_: remote task, background command.

**Deploy**: One attempt to change what runs on a deploy target, as a state machine from `proposed` to a final state. Only
the operator's tap on its card starts it. _Avoid_: release (the todo queue's word), rollout, push, publish.

**Deploy manifest**: The exact content the operator approves: target, services, image digests, the source commit,
migrations and their compatibility, backup, health windows and rollback rule. Its hash binds the approval. _Avoid_: plan
(that is a plan file), release notes.

**Deploy card**: The approval card for one deploy manifest. Only its buttons approve; a typed reply never does. _Avoid_:
deploy request, approval message.

**Deploy evidence**: A passing verification at exactly the deployed commit under the accepted verification policy, from an
order's verification or a revision check. _Avoid_: green build, CI pass.

**Revision check**: A verification the engine runs at one commit for a deploy, with no order and no claim: the checks,
plus the migration and contract groups when the range touches their paths. _Avoid_: release build, CI run.

**Migration compatibility**: What a deploy's database changes allow: `none`, `backward` (every migration declared
backward-compatible by a verified claim), `forward_only`, or `unknown` (counted as forward-only). It decides whether a
rollback may be automatic. _Avoid_: migration safety, reversible.

**Health window**: One period after a deploy's switch in which the engine samples the target's health. Two windows decide
`live`. _Avoid_: canary, bake time.

**Severe breach**: A health fact that acts at once: a service down, failing checks in a row, a restart, a wrong image, or
no samples. _Avoid_: hard failure.

**Soft breach**: An error rate above its threshold. It acts only when both windows show it. _Avoid_: warning, degraded.

**Automatic rollback**: The engine putting the previous images back after a breach, only when migration compatibility is
`none` or `backward`. The engine never restores a database. _Avoid_: revert, undo.

**Live belief**: The images and commit Neo last recorded as running on a deploy target. _Avoid_: current version,
deployed version (that is the probe's reading).

**Host drift**: A deploy target running images other than its live belief: something changed it outside Neo. _Avoid_:
drift (alone: that is the git producer's branch kind), config drift.

**Unknown host op**: A shim call in a host's ops log that the engine never made. It freezes deploys to that host until the
operator acknowledges it. _Avoid_: intrusion, rogue call.

**Break-glass**: An operator-approved deploy that skips one of a fixed few checks, with a stated reason and cause, two
taps, and an alert record. A worker may propose it; only the operator approves it. _Avoid_: force deploy, override.

**Deploy freeze**: The operator's stop for all deploys: no proposal, no new step; running host jobs finish. _Avoid_:
kill switch, pause.

**Policy rule**: A governor rule from `policy_rules`: built-in or the operator's. It can deny a call or turn it into an
escalation, never allow one. _Avoid_: permission rule (that is the SDK's settings), allow rule.

**Floor rule**: A built-in rule in code that no command can turn off: the deploy identity and `NEO_ENV`. _Avoid_: hard
rule, system rule.

**Prod endpoint**: A host name, address, domain or context name that the project registry gives for a staging or prod
environment. The prod rules match commands and URLs against these. _Avoid_: prod host (alone), prod URL.

**NEO_ENV**: The environment a worker session runs in, set by the engine from the project registry: `dev`, or `staging`
on a staging engine host. A worker cannot change it. _Avoid_: APP_ENV, NODE_ENV (the project's own settings).

Mark as superseded by ADR-0095 (Codex reaches servers only through the engine's deploy tools): **Codex production-launch
grant**, **Declared workflow capability**, **Environment reference**, **Prod-ops broker**.

## 21. Build tasks (tick when done)

In build order. The brief of each task is in `docs/superpowers/plans/2026-11-06-wcca-w5.md`. Each task is test-first and
is committed with its box ticked here. These lines name no files: the plan gate reads some words in a checkbox line as an
operator-gated step (`plans.gatedStepPatterns`), and a list made only of such lines would look finished before it
starts. The rollout (§16) is the operator's and has no boxes.

- [ ] T1 (F) Domain types and the shim protocol — plan T1; AC F.1
- [ ] T2 (F) Ledger v22 migration, three tables (§11) — plan T2; AC F.2
- [ ] T3 (F) Ledger v22 methods and the W2 fact extensions (§11) — plan T3; AC F.3
- [ ] T4 (F) Config readers for hosts, environments and the new switches (§13) — plan T4; AC F.4
- [ ] T5 (F) The project registry and its W6.1 contract (§4) — plan T5; AC F.5, 6.1.1, 6.1.2

**Checkpoint F:** tsc + tests green, commit

- [ ] T6 (P) Shell reader additions: assignments, stdin, ssh, scp and export calls (§3.17) — plan T6; AC 5.4.2 reader half
- [ ] T7 (P, after T6) The policy matcher: floors, built-in rules, operator rules, modes (§7) — plan T7; AC 5.4.1–5.4.13 matcher level
- [ ] T8 (P) Manifest, hash and migration compatibility (§8.2, §8.6) — plan T8; AC 5.5.3, compatibility rows of 5.5.1
- [ ] T9 (P) The health judge (§8.5) — plan T9; AC 5.5.9 judge level
- [ ] T10 (P) The pure state machine (§8.1) — plan T10; AC 5.5.4–5.5.17 transition level
- [ ] T11 (P) The image registry client (§3.5) — plan T11; AC 5.5.1 identity rows
- [ ] T12 (P) The approval card renderer (§8.3, §10.1) — plan T12; AC S.1, S.2 renderer half
- [ ] T13 (P) The SSH transport and the known-hosts file (§5.3) — plan T13; AC 5.2.1–5.2.4
- [ ] T14 (H) Shim core: request parsing, host config, host jobs, ops log, lock (§5.4–5.6) — plan T14; AC 5.2.5–5.2.10
- [ ] T15 (H, after T14) Shim compose driver and the driver-independent verbs (§5.5, §5.7) — plan T15; AC 5.2.11
- [ ] T16 (H, after T14) Shim Coolify driver against the pinned API fixture (§5.7) — plan T16; AC 5.2.12
- [ ] T17 (H, after T14) Shim build, the host install script and the key tool (§5.2, §5.3) — plan T17; AC 5.2.13, 5.2.14

**Checkpoint P/H:** tsc + tests green, commit

- [ ] T18 (G) The revision check in the verification hub and the evidence lookup (§3.10) — plan T18; AC I.1, 5.5.2 evidence half
- [ ] T19 (G) Host heartbeat: status, host drift, unknown host ops, shim version, disk (§5.8) — plan T19; AC 5.1.3–5.1.7
- [ ] T20 (G) Proposals: the validation chain, identity, evidence, the card, supersede (§8.2, §8.3) — plan T20; AC 5.5.1–5.5.5, 5.6.1, 5.6.4
- [ ] T21 (G, after T20) The stepper: steps, health windows, rollback, crash reconcile, freeze (§8.4–8.10) — plan T21; AC 5.5.6–5.5.17, 5.6.2, 5.6.3
- [ ] T22 (G) Per-environment probes and environment-aware W2 facts (§8.11) — plan T22; AC 5.1.1, 5.1.2, 5.1.8, I.2, I.3
- [ ] T23 (G) Governor wiring and the strictest-verdict rule (§7.2) — plan T23; AC 5.4.3, 5.4.4, 5.4.10–5.4.14 governor level
- [ ] T24 (G) NEO_ENV in every worker launch, and the always-stripped token names (§6, §12.4) — plan T24; AC 5.3.1, 5.3.2, 5.7.3

**Checkpoint G:** tsc + tests green, commit

- [ ] T25 (W-α) The worker tools on operator paths, for both SDKs (§9) — plan T25; AC C.1, 5.2.15 tool half
- [ ] T26 (W-β) Card taps on Telegram and the console API (§10.1) — plan T26; AC 5.5.4 surface half, S.2
- [ ] T27 (W-β, after T26) Console panels, attention kinds, AR+EN catalogues (§10.3, §10.4) — plan T27; AC S.3, S.4
- [ ] T28 (W-γ) Commands (§10.2), the rules commands (§7.4) and the audit (§12.5) — plan T28; AC S.5, 5.7.1, 5.7.2, 5.4.13 command half
- [ ] T29 (W-δ) Daemon wiring: engine steps, the policy at boot, boot reconcile (§3.17) — plan T29; AC 5.5.12 wiring, 5.4.1 boot half
- [ ] T30 (W-ε) Metrics (§10.5) — plan T30; AC S.6

**Checkpoint W:** tsc + tests green, commit

- [ ] T31 (D) The local end-to-end harness, opt-in (§14 H) — plan T31; AC H.1
- [ ] T32 (D) Docs: runbook, CONFIG, HISTORY, ADR status lines, superseded notes, CONTEXT terms (§19, §20) — plan T32
- [ ] T33 (D) Final planner review, security scan and review, fixes test-first — plan T33

**Checkpoint (final):** tsc + tests green, commit; report "built on `dev`, not live" (ADR-0054). The reload, any push or
merge, and every rollout step that touches a server wait for the operator's fresh approval (ADR-0081).

## Appendix A — the two ADR texts (to move into `docs/adr/`)

On 6 Nov 2026 the engine's plan hold (ADR-0036) refused writes outside the plan paths while this design was written, so
the ADRs are kept here. Move each text, unchanged, to its file before T1 (or in T32 at the latest), then delete this
appendix in the same commit.

### A.1 `docs/adr/0095-production-is-reached-only-through-engine-owned-deploy-tools-over-a-forced-command-user.md`

```markdown
# Production is reached only through engine-owned deploy tools over a forced-command user

**Status:** proposed (2026-11-06; world-class plan W5, todo #1181). Decision 6 is taken as the world-class plan
recommends (W5 brief, 6 Nov 2026); decision 7's rule set (Decision 9) is this ADR's recommendation. Both are accepted
when the operator approves the W5 plan. **Supersedes** ADR-0076 (one-use Codex production-launch grants, never built)
and, **for deploys**, ADR-0070 (the prod-ops SSH identity exception).
Spec: `docs/superpowers/specs/2026-11-06-wcca-w5-hosts.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w5.md`.
Related: ADR-0006, ADR-0011, ADR-0024/0030/0039, ADR-0062, ADR-0069/0080/0081, ADR-0084 (workers run as the engine's
user), ADR-0087 (production telemetry, proposed), ADR-0096 (the deploy state machine).

## Context

Production is reached today by prod-ops sessions that `ssh` with a general key (a `deploy` user with sudo) under the
ADR-0070 exception, and by each project's own pipeline. Trusted folders approve risky shell calls by themselves: the
dropped reach plan counted at least 549 auto-approved `ssh` calls from prod-ops (2026-10-27). Workers run as the
engine's own user (ADR-0084 D3), so every fence on a key or a path is tool-level. Codex has no per-tool hook. The
world-class plan's constraint: production is reached only through engine-owned tools backed by credentials the engine
holds. Decision 6 chose the shape: a forced-command user per host, the key with the engine, no worker on any host.

## Decision

1. **One registry.** The engine's own config lists hosts (environment, address, key path, pinned host key, aliases,
   Docker and Kubernetes contexts) and, per project, its environments (host, owner, branch, domains, version and health
   URLs, image tag rule). Where production is and who deploys it come only from the engine's config, never from a
   project's files. W6.1 adds the descriptive catalogue (`neo.yaml`) to the same module, never these fields.
2. **No worker on any host.** Workers run only on the engine's host. A remote host runs only the deploy shim, one call at
   a time. Neo puts no runner, agent or MCP server on it.
3. **A forced-command user per remote host.** `neo-deploy`, with one root-owned `authorized_keys` line
   `restrict,from="<dev host addresses>",command="<shim>"`, and an sshd `Match User` block with `ForceCommand` and no
   forwarding, TTY or tunnel. The operator installs it with a script, as root, on the host.
4. **The shim.** One program compiled from Neo's repository (Bun), installed by checksum. A request is one base64url
   JSON token checked by the schema module the engine uses, never shell words. Nine verbs: `version`, `status`, `health`,
   `logs`, `pull`, `backup`, `migrate`, `up`, `job`. The root-owned host config says how (driver, folders, commands,
   health, metrics); the engine says what (project, services, image digests). Long steps are host jobs keyed by an op
   id: never run twice, never stopped by a dropped connection, never killed by the engine (a migration is never
   interrupted). Every call goes into the host's ops log. Drivers: Docker Compose with a pin file; Coolify's local API.
5. **Keys.** One ed25519 key per remote host in the engine user's `.ssh` folder (a path the secret guard protects), 0600.
   Config holds the path, never the key. Host keys are pinned. `ssh` runs with no user config, no agent, no forwarding,
   `BatchMode`, through `runCommand` with an explicit timeout. No key path, host key or token reaches a worker env, a tool
   answer, an event or a card.
6. **The honest limit, and what bounds it.** A worker's own processes can read the deploy key (decision 2). So the key is
   bounded on the host: `from=` makes it useless off the dev host; the forced command allows only the nine verbs; the
   host config pins repositories, folders and commands; the ops log records every call, and an op the engine never made
   freezes deploys to that host until the operator acknowledges it; host drift shows any change Neo did not record. Floor
   rule `deploy-identity` keeps every worker tool away from the key and the identity. A separate worker user would make
   the key OS-protected: the upgrade path, not a gate.
7. **Engine-owned tools.** Workers (both SDKs; Codex through its MCP bridge) get `deploy_status`, `deploy_health`,
   `deploy_logs` and `deploy_propose` on operator paths only, never on loops, consult runs, ingress or customer chats. No
   tool executes a deploy (ADR-0096). Production log lines reach a worker only under decision 5's data policy.
8. **NEO_ENV.** Every worker env carries `NEO_ENV`, the local host's environment (`dev`, or `staging`). Floor rule
   `neo-env` denies changing it. It names where a session runs, never what it may reach.
9. **The prod rule set (decision 7), the first `policy_rules` content.** Built-in rows seeded at boot, the operator's
   rows, and two floor rules in code. No rule allows. Recommended: floors `deploy-identity` and `neo-env` → deny;
   `prod-endpoint` (a command naming a staging/production host, address, domain or URL, unless the program only prints
   text) → ask, a fence escalation; `prod-docker`, `prod-kube` (a remote daemon or a production context) → ask;
   `prod-docker-default`, `prod-kube-default` (switching the default context, exporting a remote `DOCKER_HOST`) → deny;
   `remote-change` (an `ssh` call to any host that changes something, a remote-destination copy, a hidden remote script)
   → ask; `remote-db` (a database client over `ssh`) → ask; `prod-browser` (browser navigation to a production URL) →
   ask. Folders in `policy.prodShellFolders` (recommended: prod-ops) get today's behaviour (`ask_trusted`) for
   `prod-endpoint`, `prod-docker`, `prod-kube`, `remote-db` only. Matching uses the shared shell reader; the strictest
   verdict wins, so a rule never loosens the fence, the publication rule or a lane rule. One observe week first.
10. **ADR-0070, for deploys.** Deploys go through the tools; `remote-change` fences every change over `ssh`, prod-ops
    included. The prod-ops identity stays only for non-deploy work until the operator removes its entry (`/audit` shows
    it).
11. **ADR-0076.** Codex reaches a server only through the same tools; no grant, broker, egress allowlist or credential
    reaches its sandbox for production work.
12. **Installing is a release.** The user, the key line and the shim are the operator's own action, with its own OK.
    Registering a host plus the operator's first `/hosts check` is consent to read-only status calls only.

## Rejected

- **A runner or agent on each host** (the pull model; the dropped reach plan's node agent): more to secure than a forced
  command, and decision 6 says no worker runs there.
- **Docker's TCP port or `DOCKER_HOST=ssh://` from the engine:** full control of the host's Docker daemon.
- **Worker-held keys, or the ADR-0070 identity for deploys:** a worker would hold a general shell on production.
- **ADR-0076's one-use Codex grants:** an egress boundary Codex cannot enforce, a broker, credential injection.
- **GitHub Environments reviewers as the gate:** a paid plan for private repositories; ADR-0079.
- **Short-lived SSH certificates now:** the upgrade path when hosts multiply; one key per host needs no new service.
- **A Bash shim** (fragile parsing), **a Go shim** (a second copy of the protocol), **a containerised shim** (a Docker
  socket mount is root-equivalent anyway; every update an image publication; a container start per verb).
- **Regular expressions over the command line:** they miss chained, quoted and nested forms.
- **`NEO_ENV` per folder:** no worker runs on a production host.
- **Rule files in a project's repository:** a worker could edit the rules that judge it.
- **Allow rules, scoped grants or offers in W5:** they widen autonomy; they stay in the old P4 backlog.

## Consequences

- A project's deploy path changes only when the operator moves its target to `owner: neo`; until then Neo observes.
- prod-ops keeps its read work over `ssh` at today's behaviour in a listed folder; every change over `ssh` needs the
  operator or the deploy tools.
- The operator installs the shim per host and keeps `from=` current; the runbook covers rotation, revocation and the
  emergency stop.
- Stated limits: a determined worker process can read the deploy key (bounded as in Decision 6); a host name built at
  run time (`ssh $(…)`) is not caught by the rules.
```

### A.2 `docs/adr/0096-a-deploy-is-a-migration-aware-state-machine-only-an-operator-tap-advances.md`

```markdown
# A deploy is a migration-aware state machine that only an operator tap advances

**Status:** proposed (2026-11-06; world-class plan W5, todo #1181). Accepted when the operator approves the W5 plan.
Spec: `docs/superpowers/specs/2026-11-06-wcca-w5-hosts.md` · Plan: `docs/superpowers/plans/2026-11-06-wcca-w5.md`.
Related: ADR-0018 (polling), ADR-0034/0036/0071 (cards; an approval is released only by its card), ADR-0054 (done means
live), ADR-0079 (GitHub protection optional), ADR-0081 (fresh approval per publication action), ADR-0084 (bounded
commands), ADR-0085 (verification), ADR-0086 (incidents), ADR-0095 (how hosts are reached).

## Context

A server changes today through each project's own pipeline or by hand over SSH. Nothing ties a running image to a
verified revision, migrations run inside project scripts, rollback is improvised, and an approval is a chat line.
ADR-0081 requires fresh operator approval for each publication action and its downstream effects. ADR-0054 needs a
deploy fact the engine can trust before a fix counts as live.

## Decision

1. **One row per attempt, one state machine:** `checking → proposed → approved → deploying → verifying → live`, or
   `rolled_back`, `failed`, `rollback_failed`, `needs_operator`; or `rejected`, `expired`, `superseded`, `cancelled`.
   Each move is one compare-and-set in the ledger and one event. Only `owner: neo` targets have deploys.
2. **Only the operator's tap approves:** the admin, on the current manifest hash, while the row is `proposed`. No tool,
   typed reply or command approves. The card states the action and its automatic effects (services restarted,
   migrations run, the backup, the health windows, the rollback rule), so one tap is the fresh approval ADR-0081 asks
   for. A deploy must start within 30 minutes of the tap (configurable) or it expires.
3. **Evidence at the exact commit:** a passing verification under the accepted policy, from an order or from a revision
   check the engine runs (W1's verification with no claim and no reviewer), because release commits are often merge
   commits no order verified.
4. **Identity before the card:** each service's tag is resolved to a digest from the registry (read-only) and its
   revision label is checked against the commit; the manifest pins `repo@digest`; the host pulls by digest and confirms
   it. A mismatched label never deploys, break-glass included.
5. **Migration-aware:** the migration files between the live commit and the new one; compatibility `none`, `backward`,
   `forward_only` or `unknown`, from the verified claims of the orders that touched them; `unknown` counts as
   forward-only. Any migration needs a backup that names its restore point first. The engine never restores a database
   and never interrupts a migration.
6. **Steps as host jobs** (preflight, pull, backup, migrate, up), each op id written before its call.
7. **Two health windows** (5 minutes, a sample every 30 seconds): a severe breach (down, failing checks in a row, a
   restart, a wrong image, no samples) acts at once; a soft breach (an error rate above twice the baseline with enough
   requests) acts only when both windows show it.
8. **Rollback:** the previous digests, automatically only for `none`/`backward`. `forward_only`/`unknown` →
   `needs_operator`, which holds the target until the operator acts (roll back the app as break-glass, keep, or handled).
   `rollback_failed` is an alert.
9. **Release concurrency:** one active deploy per project and environment (a partial unique index), one open proposal
   per target (a newer one supersedes it), one host job per project per host (a lock), the start-by deadline.
10. **Crash safety:** write-ahead op ids; the host keeps job records by op id; boot reconcile reads the host before it
    acts; nothing runs twice.
11. **Break-glass** may skip missing evidence, the branch rule, the host-drift refusal and the forward-only rule for a
    manual rollback; never identity, the backup before a migration, concurrency, the start-by deadline or the two-step
    tap. It is recorded as an alert.
12. **Deploy freeze:** the operator's stop; running host jobs finish.
13. **Facts:** `live` writes the live belief and one `deploy_seen` with its environment; W2's incidents and
    `what_changed` read the environment; this is ADR-0054's "live" for a deploy.
14. **Scope:** building and pushing images stays with each project's CI (its push needs the operator's fresh OK);
    `owner: external` targets are only observed.

## Rejected

- **Auto-deploy on a green build:** ADR-0081 forbids it; the plan rejects agent-enabled auto-deploy.
- **GitHub Environments approvals:** a paid plan for private repositories; ADR-0079.
- **Watchtower-style auto-pull:** no gate and no identity.
- **Deploy by tag:** a tag can move between the card and the pull.
- **Roll back by rebuilding:** slow and not identical.
- **Restore the database on a breach:** it loses every write since the backup.
- **One health window, or acting on one soft window:** noisy.
- **Several approved deploys queued per target:** the order becomes ambiguous.
- **Only an order's `ready` verdict as evidence:** merge commits have none.
- **One worker's migration word for a whole range:** each file needs a verified claim or counts as unknown.
- **Webhooks for health or rollout status:** Neo polls (ADR-0018).
- **A separate queue table:** the `deploys` table and its partial index are the queue.

## Consequences

- Every deploy is a card the operator reads and taps. The first `owner: neo` target needs a host config, a backup
  command when it has migrations, and images labelled with their commit.
- Projects keep their own pipelines until the operator moves a target to `owner: neo`.
- The `deploys` table gives the change failure rate, the time to live and the time to restore.
```
