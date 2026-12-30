import { isMonitorIncident } from "./incident-monitor-identity";
/** What the operator does with an attention item (ADR-0018, spec §7): `→ todo`, `snooze`, `dismiss` —
 *  one set of rules for the Telegram buttons, the console and `/attention`. `→ todo` builds the brief
 *  from the item's template, roots an `attention` thread, and queues it through the project's todo
 *  queue as the operator's own work; a second tap shows the existing todo, never a second one. */
import { preparePortfolioReports, recordPortfolioDelivery } from "./workspace-portfolio-reports";
import type { portfolioFacts } from "./workspace-portfolio-view";

import { engineTimeouts } from "./limits";
import type { AttentionRow, Ledger } from "./ledger";
import type { StopMark, TodoQueue } from "./todo-queue";
import { ENGINE_CHAT_ID, type Trace } from "./trace";
import { isDue } from "./trigger";
import { dismiss, listOpen, snooze } from "./attention";
import { attentionBrief, ATTENTION_BRIEFS } from "./attention-briefs";
import { DEFAULT_ATTENTION_CFG, requestMemoryTidy, type MemoryTidyFire } from "./producers/engine";
import type { NeoConfig } from "../config";
import { applyProposal, isProposalKind, rejectProposal, type ProposalDeps, type RuleDeps } from "./proposals";
import { DEFAULT_SIZES_CFG, type OrderSize, type SizesCfg } from "./order-size";
import { badgeLabel, explainAttention, whyEn } from "./attention-explain";
import { todoTitle } from "./todo-title";
import { faults } from "./fault";
import { answerCatalog } from "./catalog-sync";
import { exec } from "./update-sys";
import type { ExecResult } from "./updater";
import type { Registry } from "./registry";
import { attentionClass, visibleRow } from "./needs-you";
import { applyDepChoice, currentGroups, type DepsHandlerDeps } from "./deps-loop";
import type { EngineDecisionDeps } from "./engine-decisions";
import type { DepChoice } from "./pr-types";
import { adoptPr, type LinkSyncDeps } from "./pr-links";
import { ADOPT_REFUSED } from "./pr-command";
import { factsOf } from "./attention-facts";
import { headOf } from "./git-read";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { effectiveLoops } from "./loops";
import { setLoopObserve } from "./loop-fire";
import { incidentBrief, operatorStep, type IncidentRow } from "./incidents";
import { DEFAULT_INCIDENTS_CFG } from "./diagnose-cfg";
import { realPolicyGit, resolvePolicy } from "./verify-policy";
import { heldLines, releaseHeld, renderHeld } from "./quiet-hours";
import { briefSections, gatherBrief, type BriefCfg, type BriefDeps } from "./daily-brief";

/** What the daemon passes the frontends so the PR taps and `/pr` work (W3, wired in T21): the dependency card's
 *  handler deps and the link-sync deps. Absent: those taps answer "unavailable". */
export interface PrWiring {
  deps?: DepsHandlerDeps;
  links?: () => LinkSyncDeps;
  /** The engine-decision seam: an answer to an `engine:<kind>:<ref>` card goes to its typed handler (both frontends). */
  engine?: EngineDecisionDeps;
  /** W7 (ADR-0100): the proposal store behind `apply`/`reject` on a proposal item, and the `tidy` tap's loop-fire hook. */
  proposals?: ProposalDeps;
  memoryTidy?: MemoryTidyFire;
}

/** A remove that deletes ignored files needs a second tap within this window. */
const REMOVE_CONFIRM_MS = 5 * 60_000;
/** Ignored files named by name in the warning (git collapses an ignored folder to one line). */
const REMOVE_NAMED_MAX = 20;

export type AttentionAction =
  | "remove" | "todo" | "snooze" | "dismiss" | "accept" | "reject" | "reverify" | "golive" | "resolve" | "deployed"
  | "deps_test" | "deps_test_all" | "deps_security" | "deps_handled" | "watch" | "resume"
  // W7 (ADR-0100): apply a proposed rule or memory tidy; run a memory tidy now.
  | "apply" | "tidy"
  // W5 (ADR-0096): take a drifted host's running images as the live version; acknowledge an unknown host op.
  | "adopt" | "ack"
  // Plan v2 R.4: a stuck queued todo's card retries or cancels the todo itself.
  | "todo_retry" | "todo_stop_holder" | "todo_cancel";
const ACTIONS: AttentionAction[] = [
  "remove", "todo", "snooze", "dismiss", "accept", "reject", "reverify", "golive", "resolve", "deployed",
  "deps_test", "deps_test_all", "deps_security", "deps_handled", "watch", "resume", "apply", "tidy", "adopt", "ack",
  "todo_retry", "todo_stop_holder", "todo_cancel",
];

export { visibleRow };
export const isAttentionAction = (s: string): s is AttentionAction => (ACTIONS as string[]).includes(s);

/** The holder the alert's row names (written by the queue's own alert pass). */
const stopMarkOf = (row: Pick<AttentionRow, "facts">): StopMark | undefined => {
  const raw = row.facts?.stop;
  if (typeof raw !== "string") return undefined;
  try {
    const mark = JSON.parse(raw) as StopMark;
    return typeof mark?.key === "string" ? mark : undefined;
  } catch {
    return undefined;
  }
};

/** The Telegram button labels (engine text, like the plan buttons); snooze names its configured hours. */
export function attentionLabel(action: AttentionAction, snoozeHours: number): string {
  switch (action) {
    case "todo": return "→ todo";
    case "snooze": return `snooze ${snoozeHours}h`;
    case "remove": return "remove";
    case "accept": return "accept";
    case "reject": return "reject";
    case "reverify": return "re-verify";
    case "golive": return "go live";
    case "resolve": return "resolve";
    case "deployed": return "deployed";
    case "deps_test": return "test minor+patch";
    case "deps_test_all": return "test all";
    case "deps_security": return "security only";
    case "deps_handled": return "I'll handle it";
    case "watch": return "watch";
    case "resume": return "resume";
    case "tidy": return "tidy";
    case "apply": return "apply";
    case "adopt": return "adopt current";
    case "ack": return "acknowledge";
    case "todo_retry": return "retry now";
    case "todo_stop_holder": return "stop what holds it";
    case "todo_cancel": return "cancel todo";
    default: return "dismiss";
  }
}

/** The verification kinds' taps (WCCA W1 spec 7.2): each kind offers its own set and no → todo (it has no
 *  brief template — the fix is the tap itself). */
const VERIFY_ACTIONS: Record<string, AttentionAction[]> = {
  policy_changed: ["accept", "snooze", "dismiss"],
  acceptance: ["accept", "reject", "snooze"],
  verify_unavailable: ["reverify", "snooze", "dismiss"],
  verdict_stale: ["reverify", "snooze", "dismiss"],
};
const VERIFY_TAPS: ReadonlySet<AttentionAction> = new Set(["accept", "reject", "reverify"]);

/** The loop and incident kinds' taps (WCCA W2 spec 8.2). `→ todo` on an incident item has no brief template:
 *  its brief is the incident's own (`incidentBrief`). */
const W2_ACTIONS: Record<string, AttentionAction[]> = {
  loop_observing: ["golive", "snooze", "dismiss"],
  incident_reopened: ["todo", "resolve", "snooze"],
  incident_no_todo: ["todo", "resolve", "snooze", "dismiss"],
  incident_stuck: ["todo", "resolve", "snooze"],
  incident_no_test: ["snooze", "dismiss"],
  incident_undeployed: ["deployed", "resolve", "snooze"],
  incident_source_refused: ["snooze", "dismiss"],
};
/** The memory health kinds' taps (W7 §9.6): tidy asks the `memory-tidy` loop to run for the project. No → todo. */
const MEMORY_ACTIONS: Record<string, AttentionAction[]> = {
  memory_over_limit: ["tidy", "snooze", "dismiss"],
  memory_near_limit: ["tidy", "snooze", "dismiss"],
};
/** The usage alert kinds' taps (ADR-0113): snooze or dismiss. No → todo: the fix is the operator's habit, not a brief. */
const USAGE_ACTIONS: Record<string, AttentionAction[]> = {
  usage_pace_projected: ["snooze", "dismiss"],
  usage_model_week: ["snooze", "dismiss"],
  usage_fork_context: ["snooze", "dismiss"],
  usage_session_burn: ["snooze", "dismiss"],
  usage_cache_write: ["snooze", "dismiss"],
};
/** The proposal kinds' taps (W7 §9.7, §10): apply, reject or snooze. No → todo: Apply is the action itself. */
const PROPOSAL_ACTIONS: Record<string, AttentionAction[]> = {
  memory_tidy: ["apply", "reject", "snooze"],
  proposal: ["apply", "reject", "snooze"],
};
/** The host items' taps (W5 §10.4): Adopt current on drift, Acknowledge on an unknown host op. No → todo: the tap is the fix. */
const DEPLOY_ACTIONS: Record<string, AttentionAction[]> = {
  host_drift: ["adopt", "snooze", "dismiss"],
  host_unknown_op: ["ack", "snooze", "dismiss"],
};
/** The catalogue item's taps (W6 §4.4): Accept or Reject the version the card names (hash-bound). No → todo. */
const CATALOG_ACTIONS: Record<string, AttentionAction[]> = {
  catalog_changed: ["accept", "reject", "snooze"],
  // Plan v2 R.4: the stuck-todo card acts on the todo. No → todo: the todo already exists.
  todo_wait: ["todo_retry", "todo_stop_holder", "todo_cancel", "snooze"],
};
/** Which kind a deploy tap works on. */
const DEPLOY_TAP_KINDS: Partial<Record<AttentionAction, string>> = { adopt: "host_drift", ack: "host_unknown_op" };
const W2_TAPS: ReadonlySet<AttentionAction> = new Set(["golive", "resolve", "deployed"]);

/** The group item's taps and the PR taps (W3 spec 10.2). The group item has no `→ todo`: its buttons are the choices. */
const DEPS_CHOICE: Partial<Record<AttentionAction, DepChoice>> = { deps_test: "test_minor", deps_test_all: "test_all", deps_security: "security" };
const PR_ONLY_ACTIONS: Record<string, AttentionAction[]> = {
  pr_comment_withheld: ["dismiss"],
  pr_round_blocked: ["dismiss"],
  pr_diverged: ["dismiss"],
  pr_paused: ["resume", "dismiss"],
};
/** Which kinds a W3 tap works on. */
const W3_TAP_KINDS: Partial<Record<AttentionAction, string>> = {
  deps_test: "dep_updates", deps_test_all: "dep_updates", deps_security: "dep_updates", deps_handled: "dep_updates", resume: "pr_paused", watch: "pr_open",
};

/** What a leftover worktree item knows (the git scan's facts, spec §8.6). */
interface WorktreeFacts {
  path: string;
  dirty: boolean | null;
  merged: boolean | null;
  pushed: boolean | null;
}
const worktreeFacts = (row: Pick<AttentionRow, "kind" | "detail">): WorktreeFacts | undefined => {
  if (row.kind !== "worktree" || !row.detail) return undefined;
  try {
    const f = JSON.parse(row.detail) as WorktreeFacts;
    return typeof f.path === "string" ? f : undefined;
  } catch {
    return undefined;
  }
};

/** The buttons an item offers, in order: a clean leftover worktree whose branch is pushed or merged
 *  can be removed; every item can become a todo, be snoozed or dismissed. */
export function attentionActions(row: Pick<AttentionRow, "kind"> & { detail?: string; facts?: AttentionRow["facts"] }): AttentionAction[] {
  if (row.kind === "dep_updates") {
    const alerts = typeof row.facts?.alerts === "number" && row.facts.alerts > 0;
    return ["deps_test", "deps_test_all", ...(alerts ? (["deps_security"] as AttentionAction[]) : []), "deps_handled", "snooze"];
  }
  const prOnly = PR_ONLY_ACTIONS[row.kind];
  if (prOnly) return [...prOnly];
  // A PR that is not a dependency update can be watched (adopted); a linked one answers with its link.
  const watch: AttentionAction[] = row.kind === "pr_open" && row.facts?.bot !== 1 && row.facts?.grouped !== 1 ? ["watch"] : [];
  const verify = VERIFY_ACTIONS[row.kind];
  if (verify) return [...verify];
  const w2 = W2_ACTIONS[row.kind];
  if (w2) return [...w2];
  const memory = MEMORY_ACTIONS[row.kind];
  if (memory) return [...memory];
  const usageActions = USAGE_ACTIONS[row.kind];
  if (usageActions) return [...usageActions];
  const proposal = PROPOSAL_ACTIONS[row.kind];
  if (proposal) return [...proposal];
  const deployActions = DEPLOY_ACTIONS[row.kind];
  if (deployActions) return [...deployActions];
  const catalogActions = CATALOG_ACTIONS[row.kind];
  if (catalogActions) return [...catalogActions];
  const f = worktreeFacts(row);
  const removable = !!f && f.dirty === false && (f.merged === true || f.pushed === true);
  // No brief template, no → todo (ADR-0059): the tap could only be refused, on every surface.
  const todo: AttentionAction[] = ATTENTION_BRIEFS[row.kind] ? ["todo"] : [];
  return [...watch, ...(removable ? (["remove"] as AttentionAction[]) : []), ...todo, "snooze", "dismiss"];
}

export interface AttentionActionDeps {
  ledger: Ledger;
  /** Who works where: a worktree a session runs in is never removed. */
  registry?: Registry;
  /** The bounded process runner (the worktree remove). Default: update-sys exec. */
  exec?: (cmd: string[], opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>;
  todo?: TodoQueue;
  trace?: Trace;
  /** How long `snooze` hides an item (config attention.snoozeHours). */
  snoozeMs: number;
  /** Bound on the worktree status read and remove (config `engineTimeouts.worktreeRemoveMs`, default 30 s; 0 = none). */
  worktreeRemoveMs?: number;
  /** The hash the folder's policy resolves to at its CURRENT HEAD (spec 7.2). Default: read it through
   *  verify-policy's resolver. `undefined` (HEAD or file unreadable) falls back to the newest saved row. */
  currentPolicyHash?: (folder: string) => string | undefined;
  /** The verification limits the default resolver reads the policy with. */
  verifyCfg?: VerifyCfg;
  /** The observe window an operator's `deployed` tap opens (config incidents.observeDays). Default: DEFAULT_INCIDENTS_CFG. */
  incidentsCfg?: () => { observeDays: number };
  /** The dependency card's handler deps: the group item's buttons apply a choice to ONE project (W3 §6.4). */
  deps?: DepsHandlerDeps;
  /** The PR link deps: the Watch tap adopts a PR (W3 §4.3). */
  links?: LinkSyncDeps;
  /** The `tidy` tap's loop-fire hook (W7 §9.7): runs the `memory-tidy` loop now. Absent = the request waits for the
   *  loop's next fire. */
  memoryTidy?: MemoryTidyFire;
  /** The proposal store (W7 §10): `apply` and `reject` on a proposal item. Absent = those taps answer "unavailable". */
  proposals?: ProposalDeps;
  /** The deploy runner's `adopt` and the host heartbeat's `acknowledge` (W5): the Adopt and Acknowledge taps. Absent = unavailable. */
  deploy?: DeployTapDeps;
}

/** The ONE builder of an item's action deps (ADR-0102): the card-action path calls it for both surfaces, so a tap
 *  answers the same from Telegram and the console (the worktree timeout included). */
export function attentionDepsFrom(e: {
  ledger: Ledger;
  registry?: Registry;
  todo?: TodoQueue;
  trace?: Trace;
  cfg: Pick<NeoConfig, "attention" | "verify" | "engineTimeouts">;
  pr?: PrWiring;
  deploy?: DeployTapDeps;
}): AttentionActionDeps {
  const { cfg, pr } = e;
  return {
    ledger: e.ledger,
    ...(e.registry ? { registry: e.registry } : {}),
    ...(e.todo ? { todo: e.todo } : {}),
    ...(e.trace ? { trace: e.trace } : {}),
    snoozeMs: (cfg.attention ?? DEFAULT_ATTENTION_CFG).snoozeHours * 3_600_000,
    ...(cfg.verify ? { verifyCfg: cfg.verify } : {}),
    ...(cfg.engineTimeouts ? { worktreeRemoveMs: cfg.engineTimeouts.worktreeRemoveMs } : {}),
    ...(e.deploy ? { deploy: e.deploy } : {}),
    ...(pr?.deps ? { deps: pr.deps } : {}),
    ...(pr?.links ? { links: pr.links() } : {}),
    ...(pr?.proposals ? { proposals: pr.proposals } : {}),
    ...(pr?.memoryTidy ? { memoryTidy: pr.memoryTidy } : {}),
  };
}

/** What the host-item taps call: the same runner and heartbeat the `/deploy` and `/hosts` commands use. */
export interface DeployTapDeps {
  /** `ok` is true only when the live record changed; `text` is the engine's plain answer either way. */
  adopt(project: string, env: string, by: string): { ok: boolean; text: string };
  acknowledge(host: string, by: string): string;
}
/** Who the runner and the heartbeat record for an attention tap when the surface names no actor (the surfaces check the admin before the tap). */
const TAP_BY = "operator (attention tap)";

/** The policy hash at the folder's HEAD, or undefined when HEAD or the file cannot be read or is invalid. */
function headPolicyHash(folder: string, cfg: VerifyCfg): string | undefined {
  const head = headOf(folder);
  if (!head) return undefined;
  const r = resolvePolicy(folder, head, realPolicyGit, cfg);
  return r.kind === "ok" ? r.hash : undefined;
}

/** `tidy`: write the request (ledger meta, read by the `memory-tidy` gate and cleared when the fire ends), then fire
 *  the loop. The item stays open: it resolves when the memory is back under the limit. */
async function tidyTap(deps: AttentionActionDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const fired = await requestMemoryTidy(deps.ledger, row.key, now, deps.memoryTidy);
  if (fired === "running") return { ok: true, text: `memory tidy is already running — ${row.project} is picked up by it or the next fire`, drop: false };
  if (fired === "queued") return { ok: true, text: `memory tidy of ${row.project} requested — it runs at the next memory-tidy fire`, drop: false };
  return { ok: true, text: `memory tidy of ${row.project} started`, drop: false };
}

/** The rule proposals' todo seam (spec §10.5): ONE quick todo in the project, caused by the operator's tap (its own
 *  thread, origin attention), through the same queue and cause as `→ todo`. An explicit seam in the store wins. */
function withTodoQueue(deps: AttentionActionDeps, row: AttentionRow): ProposalDeps {
  const store = deps.proposals!;
  if (!store.rules || store.rules.queueTodo || !deps.todo) return store;
  const todo = deps.todo;
  const queueTodo: NonNullable<RuleDeps["queueTodo"]> = async (req) => {
    const launcher = todo.launcher();
    if (!launcher || !deps.trace) return { ok: false, text: "the todo queue is unavailable — apply needs it" };
    if (queueing.has(row.id)) return { ok: false, text: `#${row.id} is being queued` };
    queueing.add(row.id);
    try {
      const cause = deps.trace.root({ origin: "attention", title: req.title, project: req.project, folder: req.folder });
      const before = deps.ledger.newestTodoInThread(cause.threadId, req.folder)?.id ?? 0;
      const text = await todo.submit({ project: req.folder, brief: req.brief, workClass: "interactive", cause, engineSize: "quick" }, launcher.deps, launcher.replyChat);
      const made = deps.ledger.newestTodoInThread(cause.threadId, req.folder);
      if (!made || made.id <= before || made.status === "cancelled") return { ok: false, text };
      return { ok: true, todoId: made.id };
    } finally {
      queueing.delete(row.id);
    }
  };
  return { ...store, rules: { ...store.rules, queueTodo } };
}

/** `apply` / `reject` on a proposal item: the kind's own apply (it re-checks the folder against the proposal's
 *  snapshot) or the shared reject. Contained (ADR-0010): a fault is the tap's answer, never a throw. */
async function proposalTap(deps: AttentionActionDeps, row: AttentionRow, action: "apply" | "reject", now: number): Promise<AttentionActionResult> {
  if (!deps.proposals) return { ok: false, text: `${action} is unavailable: the proposal store is not wired` };
  try {
    return action === "apply" ? await applyProposal(withTodoQueue(deps, row), row, now) : rejectProposal(deps.proposals, row, now);
  } catch (e) {
    faults.report("attention.proposalTap", e, { id: row.id, action });
    return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** `adopt` / `ack` on a host item (W5 §10.4): the runner's adopt, or the heartbeat's acknowledge. The item resolves
 *  only when the call did what the tap says; a refusal keeps it, with the engine's words as the answer. */
function deployTap(deps: AttentionActionDeps, row: AttentionRow, action: "adopt" | "ack", now: number, by: string): AttentionActionResult {
  if (!deps.deploy) return { ok: false, text: `${action} is unavailable: deploys are not wired` };
  const facts = factsOf(row);
  if (action === "adopt") {
    const env = typeof facts.env === "string" ? facts.env : "";
    if (!env) return { ok: false, text: `#${row.id} names no environment` };
    const r = deps.deploy.adopt(row.project, env, by);
    if (!r.ok) return { ok: false, text: r.text };
    deps.ledger.updateAttention(row.id, { resolvedAt: now });
    return { ok: true, text: r.text };
  }
  const host = typeof facts.host === "string" && facts.host ? facts.host : row.key;
  const text = deps.deploy.acknowledge(host, by);
  if (text.startsWith("unknown host")) return { ok: false, text };
  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  return { ok: true, text };
}

/** Items whose `→ todo` is being queued right now: a second tap meanwhile is refused, not doubled. */
const queueing = new Set<number>();

/** A tap's answer. `drop`: the item's row has nothing left to do (snoozed, dismissed, removed, or
 *  already resolved elsewhere) — the frontend takes its buttons away. A refusal keeps them. */
export interface AttentionActionResult {
  ok: boolean;
  text: string;
  drop?: boolean;
}

export async function applyAttentionAction(deps: AttentionActionDeps, id: number, action: AttentionAction, now: number, by?: string): Promise<AttentionActionResult> {
  const r = await apply(deps, id, action, now, by);
  return r.ok && action !== "todo" && r.drop === undefined ? { ...r, drop: true } : r;
}

async function apply(deps: AttentionActionDeps, id: number, action: AttentionAction, now: number, by?: string): Promise<AttentionActionResult> {
  const { ledger } = deps;
  const row = ledger.attentionById(id);
  if (!row) return { ok: false, text: `no attention item #${id}`, drop: true };
  if (row.resolvedAt !== undefined) return { ok: false, text: `#${id} is already resolved`, drop: true };
  // A verification tap only works on the kinds that offer it (one rule set for every surface).
  if ((VERIFY_TAPS.has(action) || W2_TAPS.has(action)) && !attentionActions(row).includes(action)) return { ok: false, text: `${action} does not apply to ${row.kind}` };
  // A W3 tap only works on its own kind (one rule set for every surface).
  const w3Kind = W3_TAP_KINDS[action];
  if (w3Kind !== undefined && row.kind !== w3Kind) return { ok: false, text: `${action} does not apply to ${row.kind}` };
  if (action === "tidy" && !attentionActions(row).includes("tidy")) return { ok: false, text: `tidy does not apply to ${row.kind}` };
  const deployKind = DEPLOY_TAP_KINDS[action];
  if (deployKind !== undefined && row.kind !== deployKind) return { ok: false, text: `${action} does not apply to ${row.kind}` };
  // A proposal item's apply and reject are the proposal store's (one path for every proposal kind).
  if ((action === "apply" || action === "reject") && isProposalKind(row.kind)) return proposalTap(deps, row, action, now);
  switch (action) {
    case "deps_test":
    case "deps_test_all":
    case "deps_security":
    case "deps_handled":
    case "resume":
    case "watch":
      // Contained (ADR-0010): a fault in the queue, the ledger or `gh` is the tap's answer, never a throw.
      try {
        return await w3Tap(deps, row, action, now);
      } catch (e) {
        faults.report("attention.w3Tap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "adopt":
    case "ack":
      // Contained (ADR-0010): a fault in the runner or the heartbeat is the tap's answer, never a throw.
      try {
        return deployTap(deps, row, action, now, by ?? TAP_BY);
      } catch (e) {
        faults.report("attention.deployTap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "tidy":
      // Contained (ADR-0010): a fault in the ledger or the loop fire is the tap's answer, never a throw.
      try {
        return await tidyTap(deps, row, now);
      } catch (e) {
        faults.report("attention.tidyTap", e, { id, action });
        return { ok: false, text: `tidy failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "apply":
      // Only a proposal item offers it (handled above): any other kind is refused.
      return { ok: false, text: `${action} does not apply to ${row.kind}` };
    case "accept":
    case "reject":
    case "reverify":
      // Contained (ADR-0010): a fault in the queue or the ledger is the tap's answer, never a throw.
      try {
        return await verifyTap(deps, row, action, now, by ?? TAP_BY);
      } catch (e) {
        faults.report("attention.verifyTap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "golive":
    case "resolve":
    case "deployed":
      try {
        return w2Tap(deps, row, action, now);
      } catch (e) {
        faults.report("attention.w2Tap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "todo_retry":
    case "todo_stop_holder":
    case "todo_cancel": {
      if (row.kind !== "todo_wait") return { ok: false, text: `${action} does not apply to ${row.kind}` };
      const todoId = itemTodoId(row);
      if (todoId === undefined) return { ok: false, text: `#${row.id} names no todo` };
      if (!deps.todo) return { ok: false, text: "the todo queue is unavailable — this tap needs it" };
      try {
        const done = action === "todo_stop_holder"
          ? await deps.todo.stopHolder(todoId, stopMarkOf(row), { kind: "operator", surface: (by ?? TAP_BY).includes("console") ? "web" : "telegram" })
          : { ok: true, text: action === "todo_retry" ? deps.todo.retry(todoId, { by: "operator" }) : deps.todo.cancel(todoId, { by: by ?? TAP_BY, reason: "cancelled from the stuck-todo card" }) };
        // The card closes when the todo starts or is cancelled (settleWait); a retry that waits again keeps it.
        return { ...done, drop: ledger.attentionById(row.id)?.resolvedAt !== undefined };
      } catch (e) {
        faults.report("attention.todoTap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    case "snooze":
      snooze(ledger, id, now + deps.snoozeMs);
      return { ok: true, text: `#${id} snoozed for ${Math.round(deps.snoozeMs / 3_600_000)}h` };
    case "dismiss":
      dismiss(ledger, id, now);
      return { ok: true, text: `#${id} dismissed — it comes back only if it goes away and returns` };
    case "remove":
      try {
        return await removeWorktree(deps, row, now);
      } catch (e) {
        faults.report("attention.removeWorktree", e, { id });
        return { ok: false, text: `remove failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "todo":
      // Contained (ADR-0010): a fault in the trace or the queue is the tap's answer, never a throw.
      try {
        return await toTodo(deps, row);
      } catch (e) {
        faults.report("attention.toTodo", e, { id });
        return { ok: false, text: `→ todo failed: ${e instanceof Error ? e.message : String(e)}` };
      }
  }
}

/** Remove a leftover worktree (AC5.4): only a clean one (checked live, not from the scan) whose
 *  branch is pushed or merged, and never one a session runs in. `git worktree remove` without
 *  --force, so git itself refuses anything it would lose. The item resolves. */
async function removeWorktree(deps: AttentionActionDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const f = worktreeFacts(row);
  if (!f) return { ok: false, text: `#${row.id} is not a leftover worktree` };
  if (!attentionActions(row).includes("remove")) return { ok: false, text: `${f.path}: not pushed or merged, or not clean — → todo instead` };
  // Any session for it, idle too: a resume would land in a folder that no longer exists.
  const session = deps.registry?.findByFolder(f.path);
  if (session) return { ok: false, text: `in use by ${session.name}` };
  const run = deps.exec ?? exec;
  const removeMs = deps.worktreeRemoveMs ?? engineTimeouts().worktreeRemoveMs; // config engineTimeouts.worktreeRemoveMs
  const status = await run(["git", "-C", f.path, "status", "--porcelain", "--ignored", "--untracked-files=normal"], { timeoutMs: removeMs, env: { GIT_OPTIONAL_LOCKS: "0" } });
  if (status.code !== 0) return { ok: false, text: `could not read ${f.path}: ${status.err.trim()}` };
  const lines = status.out.split("\n").filter(Boolean);
  if (lines.some((l) => !l.startsWith("!! "))) return { ok: false, text: `${f.path} has uncommitted changes now — → todo instead` };
  // git deletes ignored files (a .env, local data) without asking: name them, and remove only on a
  // second tap within REMOVE_CONFIRM_MS — consent to exactly what is lost.
  const ignored = lines.map((l) => l.slice(3)).sort();
  const key = `rmconfirm:${row.id}`;
  if (ignored.length) {
    const asked = deps.ledger.getMeta(key)?.value as { at: number; files?: string[] } | undefined;
    // The consent covers exactly the files named: one that appeared since asks again.
    const same = asked?.files !== undefined && asked.files.join("\0") === ignored.join("\0");
    if (!asked || !same || now - asked.at > REMOVE_CONFIRM_MS) {
      deps.ledger.setMeta(key, { at: now, files: ignored }, now);
      const shown = ignored.slice(0, REMOVE_NAMED_MAX).join(", ") + (ignored.length > REMOVE_NAMED_MAX ? ` (+${ignored.length - REMOVE_NAMED_MAX} more)` : "");
      return { ok: false, text: `tap remove again within ${REMOVE_CONFIRM_MS / 60_000} min to also delete the ignored files in ${f.path}: ${shown}` };
    }
  }
  const r = await run(["git", "-C", row.folder, "worktree", "remove", f.path], { timeoutMs: removeMs });
  if (r.code !== 0) return { ok: false, text: `git refused: ${r.err.trim()}` };
  deps.ledger.deleteMeta(key);
  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  return { ok: true, text: `removed worktree ${f.path}` };
}

/** The todo a verification item is about: its `todo` fact, else the id in its `todo:<id>` key. */
function itemTodoId(row: AttentionRow): number | undefined {
  const f = factsOf(row).todo;
  const fromKey = /^todo:(\d+)$/.exec(row.key)?.[1];
  const n = typeof f === "number" ? f : fromKey !== undefined ? Number(fromKey) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** accept / reject / reverify (spec 7.2). `accept` on `policy_changed` accepts the hash in the item's facts
 *  while it is the policy the folder's HEAD resolves to; a hash that is stale or unknown asks for `/verify policy` (which
 *  refreshes the item) and accepts nothing. The todo taps go to the todo queue, which settles the item. */
async function verifyTap(deps: AttentionActionDeps, row: AttentionRow, action: "accept" | "reject" | "reverify", now: number, by: string): Promise<AttentionActionResult> {
  const { ledger } = deps;
  if (row.kind === "catalog_changed") {
    if (action === "reverify") return { ok: false, text: `reverify does not apply to ${row.kind}` };
    // Bound to the hash on the card: a stale card accepts nothing (spec 4.4).
    const hash = factsOf(row).hash;
    return answerCatalog(ledger, { project: row.project, hash: typeof hash === "string" ? hash : "", how: action, by, now });
  }
  if (row.kind === "policy_changed") {
    const hash = factsOf(row).hash;
    // Only the policy the folder's HEAD resolves to NOW can be accepted (spec 7.2): an older card accepts
    // nothing, but a policy seen before that HEAD is back at accepts with a tap. If HEAD cannot be read,
    // the newest saved row stands in.
    const current = (deps.currentPolicyHash ?? ((f: string) => headPolicyHash(f, deps.verifyCfg ?? DEFAULT_VERIFY_CFG)))(row.folder) ?? ledger.newestPolicy(row.folder)?.hash;
    if (typeof hash !== "string" || hash === "" || !ledger.policyByHash(row.folder, hash) || current !== hash) {
      return { ok: false, text: `the policy for ${row.project} changed again — run /verify policy ${row.project} to refresh this item` };
    }
    ledger.transaction(() => {
      ledger.acceptPolicy(row.folder, hash, "operator", now);
      ledger.recordEvent("policy_accepted", { folder: row.folder, data: { folder: row.folder, hash, by: "operator" } });
      ledger.updateAttention(row.id, { resolvedAt: now });
    });
    return { ok: true, text: `accepted the verification policy of ${row.project} (${hash.slice(0, 12)})` };
  }
  const id = itemTodoId(row);
  if (id === undefined) return { ok: false, text: `#${row.id} names no todo` };
  if (!deps.todo) return { ok: false, text: "the todo queue is unavailable — this tap needs it" };
  if (action === "accept") return { ok: true, text: await deps.todo.acceptTodo(id, now) };
  if (action === "reject") return { ok: true, text: await deps.todo.rejectTodo(id, now) };
  const text = await deps.todo.reverify(id, "operator");
  // The verdict settles the item itself; keep the buttons only while it is still open.
  return { ok: true, text, drop: ledger.attentionById(row.id)?.resolvedAt !== undefined };
}

/** The dependency choices, resume and watch (W3 spec 10.2). The group item's choice reaches only its own project and
 *  base branch; `handled` only dismisses the item (the PRs stay on GitHub; a new version raises it again). */
async function w3Tap(deps: AttentionActionDeps, row: AttentionRow, action: AttentionAction, now: number): Promise<AttentionActionResult> {
  const { ledger } = deps;
  if (action === "deps_handled") {
    dismiss(ledger, row.id, now);
    return { ok: true, text: `#${row.id} dismissed — ${row.project} dependency updates are yours on GitHub; new versions raise it again` };
  }
  const choice = DEPS_CHOICE[action];
  if (choice) {
    if (!deps.deps) return { ok: false, text: "dependency updates are unavailable — this tap needs them" };
    const groups = currentGroups(ledger, now).filter((g) => g.project === row.project && g.base === row.key);
    return { ok: true, text: await applyDepChoice(deps.deps, groups, choice) };
  }
  if (action === "resume") {
    const id = Number(/^link:(\d+)$/.exec(row.key)?.[1]);
    const link = Number.isSafeInteger(id) ? ledger.prLinkById(id) : undefined;
    if (!link) return { ok: false, text: `#${row.id} names no PR link` };
    if (link.state !== "paused") return { ok: false, text: `${link.project}#${link.number} is ${link.state}, not paused`, drop: true };
    ledger.transaction(() => {
      ledger.resumePrLink(link.id, now);
      ledger.updateAttention(row.id, { resolvedAt: now });
    });
    return { ok: true, text: `${link.project}#${link.number} resumed — Neo reacts to it again` };
  }
  // watch
  const n = typeof factsOf(row).pr === "number" ? (factsOf(row).pr as number) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, text: `#${row.id} names no PR` };
  if (!deps.links) return { ok: false, text: "PR links are unavailable — watch needs them" };
  const r = await adoptPr(deps.links, { project: row.project, folder: row.folder, number: n });
  if (!r.ok) return { ok: false, text: `cannot watch ${row.project}#${n}: ${ADOPT_REFUSED[r.reason]}` };
  return { ok: true, text: `watching ${row.project}#${n} — Neo reacts to its checks and reviews` };
}
/** golive / resolve / deployed (spec 8.2). `golive` turns the loop's observe override off (which resolves its item);
 *  `resolve` and `deployed` run the incident's operator step: a refusal returns `ok: false` and keeps the buttons. */
function w2Tap(deps: AttentionActionDeps, row: AttentionRow, action: "golive" | "resolve" | "deployed", now: number): AttentionActionResult {
  const { ledger } = deps;
  if (action === "golive") {
    const name = typeof factsOf(row).loop === "string" ? String(factsOf(row).loop) : row.key;
    const loop = effectiveLoops(ledger).find((l) => l.name === name);
    if (!loop) return { ok: false, text: `no loop named ${name}` };
    setLoopObserve({ store: ledger, ledger, now }, loop, false, "operator");
    ledger.updateAttention(row.id, { resolvedAt: now });
    return { ok: true, text: `${name} is live — its next fire acts for real` };
  }
  const inc = incidentOf(ledger, row);
  if (!inc) return { ok: false, text: `#${row.id} names no incident` };
  const cfg = (deps.incidentsCfg ?? (() => DEFAULT_INCIDENTS_CFG))();
  const step = operatorStep(inc, action, { observeDays: cfg.observeDays }, now);
  if ("refusal" in step) return { ok: false, text: step.refusal };
  ledger.transaction(() => {
    ledger.updateIncident(inc.id, step.patch, now);
    ledger.recordEvent(step.event.kind, { folder: inc.folder, at: now, data: step.event.data });
    ledger.updateAttention(row.id, { resolvedAt: now });
  });
  return { ok: true, text: action === "resolve" ? `incident #${inc.id} resolved` : `incident #${inc.id} marked deployed — observed for ${cfg.observeDays} days` };
}

/** The incident an item is about: its `incident` fact, else the id in its `incident:<id>` key. */
function incidentOf(ledger: Ledger, row: AttentionRow): IncidentRow | undefined {
  const f = factsOf(row).incident;
  const fromKey = /^incident:(\d+)$/.exec(row.key)?.[1];
  const n = typeof f === "number" ? f : fromKey !== undefined ? Number(fromKey) : NaN;
  const incident = Number.isSafeInteger(n) && n > 0 ? ledger.incidentById(n) : undefined;
  return incident && !isMonitorIncident(incident) ? incident : undefined;
}

/** The cause of a project note: its operator message and that message's thread, when both are known. */
function noteCause(ledger: Ledger, row: AttentionRow): { msgId: number; threadId: number } | undefined {
  if (row.source !== "note" || row.causeMsgId === undefined) return undefined;
  const threadId = ledger.messageById(row.causeMsgId)?.threadId;
  return threadId !== undefined ? { msgId: row.causeMsgId, threadId } : undefined;
}

/** An item's title as its lines show it: a project note also names its sender (ADR-0043). */
/** One bounded Telegram line for an item (ADR-0059): its kind badge (the console's EN catalogue name) and its
 *  plain title, then who sent it when it is a project note. */
export const attentionTitle = (r: AttentionRow, now: number = Date.now()): string => {
  const e = explainAttention(r);
  // A note's sender says why it is there; for the rest, the English reason carries its facts (ages, PR numbers).
  const why = r.fromProject ? "" : whyEn(e, now);
  return `[${badgeLabel(e.badge)}] ${todoTitle(e.plain)}${why ? ` — ${why}` : ""}${r.fromProject ? ` — from ${r.fromProject}` : ""}`;
};

/** An attention todo's size (ADR-0072, spec §9): `sizes.attention[kind]`, else the brief's size; an unknown
 *  kind is big (today's full flow). */
export function attentionSize(kind: string, cfg: SizesCfg): OrderSize {
  return cfg.attention[kind] ?? ATTENTION_BRIEFS[kind]?.size ?? "big";
}

async function toTodo(deps: AttentionActionDeps, row: AttentionRow): Promise<AttentionActionResult> {
  const { ledger } = deps;
  const inc = row.source === "incident" ? incidentOf(ledger, row) : undefined;
  if (row.source === "incident" && !inc) return { ok: false, text: `#${row.id} names no incident` };
  // The linked todo is THE todo unless it failed or was cancelled — even "done": a brief delivered into
  // an open session is done at once while the item is still open. A returning item has no link (reopen).
  const existing = row.todoId !== undefined ? ledger.todoById(row.todoId) : undefined;
  const linkedIncident = existing?.incidentId === undefined ? undefined : ledger.incidentById(existing.incidentId);
  if (linkedIncident && isMonitorIncident(linkedIncident)) return { ok: false, text: `#${row.id} names no incident` };
  if (existing && existing.status !== "failed" && existing.status !== "cancelled") return { ok: true, text: `already todo #${existing.id} (${existing.status})` };
  // A failed linked todo is re-run as the SAME row, never copied (ADR-0027).
  if (existing?.status === "failed" && deps.todo) return { ok: true, text: deps.todo.retry(existing.id, { by: "operator" }) };
  const launcher = deps.todo?.launcher();
  if (!deps.todo || !launcher || !deps.trace) return { ok: false, text: "the todo queue is unavailable — → todo needs it" };
  const brief = inc ? incidentBrief(inc) : attentionBrief(row);
  if (!brief) return { ok: false, text: `no brief template for ${row.kind}` };
  if (queueing.has(row.id)) return { ok: false, text: `#${row.id} is being queued` };
  queueing.add(row.id);
  try {
    // A project note joins the thread of the operator message it traces to (ADR-0043), so /trace shows
    // the chain from the finding to the fix; anything else gets its own thread (origin attention).
    const cause = noteCause(ledger, row) ?? deps.trace.root({ origin: "attention", title: row.title, project: row.project, folder: row.folder });
    // The todo THIS tap made: a project note joins a thread that may already hold todos (ADR-0043), so
    // never "the thread's first todo" — the one in this folder that was not there before the submit.
    const before = ledger.newestTodoInThread(cause.threadId, row.folder)?.id ?? 0;
    const engineSize = attentionSize(row.kind, launcher.deps.sizes ?? DEFAULT_SIZES_CFG);
    const text = await deps.todo.submit({ project: row.folder, brief, workClass: "interactive", cause, engineSize, ...(inc ? { workKind: "bug" as const, incidentId: inc.id } : {}) }, launcher.deps, launcher.replyChat);
    const made = ledger.newestTodoInThread(cause.threadId, row.folder);
    const todo = made && made.id > before ? made : undefined;
    if (!todo || todo.status === "cancelled") return { ok: false, text }; // refused or held: nothing runs
    ledger.updateAttention(row.id, { todoId: todo.id });
    return { ok: true, text: `queued as todo #${todo.id}` };
  } finally {
    queueing.delete(row.id);
  }
}

const SEVERITY_ICON: Record<AttentionRow["severity"], string> = { high: "🔴", normal: "🟡", low: "⚪" };

/** `/attention [project]`: open items grouped by project (the project with the most severe item
 *  first), severity first inside, at most `maxLines` lines, then the console link. `buttons`: the
 *  items that get one-tap buttons (the first `maxButtons` shown). */
export function renderAttention(
  ledger: Ledger,
  o: { project?: string; now: number; maxLines: number; maxButtons: number; consoleUrl?: string; deps?: boolean },
): { text: string; buttons: AttentionRow[] } {
  if (o.deps) return renderGrouped(ledger, o);
  const rows = listOpen(ledger, { project: o.project, now: o.now }).filter(visibleRow);
  if (!rows.length) return { text: o.project ? `✓ nothing needs attention in ${o.project}` : "✓ nothing needs attention", buttons: [] };
  const byProject = new Map<string, AttentionRow[]>();
  // Needs-you items first (ADR-0065), each class in listOpen's order (severity, then newest).
  const ranked = [...rows].sort((a, b) => Number(attentionClass(a.kind) !== "needs_you") - Number(attentionClass(b.kind) !== "needs_you"));
  for (const r of ranked) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  const lines = [`⚠ attention: ${rows.length} open${o.project ? ` in ${o.project}` : ""}`];
  const buttons: AttentionRow[] = [];
  let shown = 0;
  for (const [project, items] of byProject) {
    if (lines.length >= o.maxLines) break;
    lines.push(`${project}:`);
    for (const r of items) {
      if (lines.length >= o.maxLines) break;
      // One bounded line per item: a title may hold a long, multi-line question (the brief keeps it all).
      lines.push(`  ${SEVERITY_ICON[r.severity]} #${r.id} ${attentionTitle(r)}${r.todoId !== undefined ? ` → todo #${r.todoId}` : ""}`);
      shown++;
      if (buttons.length < o.maxButtons) buttons.push(r);
    }
  }
  if (shown < rows.length) lines.push(`… +${rows.length - shown} more`);
  if (o.consoleUrl) lines.push(o.consoleUrl);
  return { text: lines.join("\n"), buttons };
}

/** `/attention <project> deps`: the grouped dependency PRs the plain list leaves out (D.2), one bounded line each. */
function renderGrouped(ledger: Ledger, o: { project?: string; now: number; maxLines: number }): { text: string; buttons: AttentionRow[] } {
  const rows = listOpen(ledger, { project: o.project, now: o.now }).filter((r) => !visibleRow(r));
  if (!rows.length) return { text: `✓ no grouped dependency updates${o.project ? ` in ${o.project}` : ""}`, buttons: [] };
  const lines = [`dependency updates: ${rows.length} open${o.project ? ` in ${o.project}` : ""}`];
  for (const r of rows.slice(0, Math.max(1, o.maxLines - 1))) {
    const f = factsOf(r);
    const what = typeof f.dep === "string" && typeof f.from === "string" && typeof f.to === "string" ? `${f.dep} ${f.from} → ${f.to}` : todoTitle(r.title);
    const extra = [f.jump, f.ci !== undefined ? `checks ${f.ci}` : undefined].filter((x) => x !== undefined && x !== "").join(", ");
    lines.push(`  ${o.project ? "" : `${r.project} `}${f.pr !== undefined ? `#${f.pr} ` : ""}${what}${extra ? ` (${extra})` : ""}`);
  }
  if (rows.length > o.maxLines - 1) lines.push(`… +${rows.length - (o.maxLines - 1)} more`);
  return { text: lines.join("\n"), buttons: [] };
}

/** The daily digest (spec §7, AC5.5): per project the count by severity and its top `TOP_HIGH` high
 *  items (each with → todo), at most `maxLines` lines, then the console link; `result` priority (the
 *  Decisions group) only when something is high. Nothing new and nothing high → one line. Counts
 *  cover every open item. `prevIds`: the items open at the last digest. */
export function renderDigest(
  ledger: Ledger,
  o: { now: number; prevIds: number[]; consoleUrl?: string; maxLines: number; /** One line of the week's pace (ADR-0113); only with a known share. */ paceLine?: string },
): { text: string; priority: "result" | "progress"; buttons: Array<AttentionRow & { actions: AttentionAction[] }>; ids: number[] } {
  const rows = ledger.allOpenAttention(o.now).filter(visibleRow);
  const ids = rows.map((r) => r.id);
  const prev = new Set(o.prevIds);
  const fresh = rows.filter((r) => !prev.has(r.id)).length;
  // ADR-0065: what needs the operator is classed by kind, never by the producer's severity.
  const needs = (r: AttentionRow): boolean => attentionClass(r.kind) === "needs_you";
  const high = rows.filter(needs).length;
  const priority = high > 0 ? "result" : "progress";
  const pace = o.paceLine ? [o.paceLine] : [];
  if (!fresh && !high) return { text: [`☀ attention today: ${rows.length} open, nothing new, nothing needs you — /attention`, ...pace].join("\n"), priority, buttons: [], ids };
  const lines = [`☀ attention today: ${rows.length} open, ${high} need you, ${fresh} new since the last digest`, ...pace];
  const buttons: Array<AttentionRow & { actions: AttentionAction[] }> = [];
  const byProject = new Map<string, AttentionRow[]>();
  for (const r of rows) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]); // severity first
  let shownProjects = 0;
  for (const [project, items] of byProject) {
    const top = items.filter(needs).slice(0, TOP_HIGH);
    if (lines.length + 1 + top.length > o.maxLines) break; // one bounded message (Telegram: 4096)
    const n = top.length ? items.filter(needs).length : 0;
    const house = items.length - items.filter(needs).length;
    lines.push(`${project}: ${[...(n ? [`${n} need you`] : []), ...(house ? [`${house} housekeeping`] : [])].join(" · ")}`);
    for (const r of top) {
      lines.push(`  ${SEVERITY_ICON[r.severity]} #${r.id} ${attentionTitle(r)}`);
      buttons.push({ ...r, actions: attentionActions(r).filter((a) => a === "todo") });
    }
    shownProjects++;
  }
  if (shownProjects < byProject.size) lines.push(`… +${byProject.size - shownProjects} more projects — /attention`);
  if (o.consoleUrl) lines.push(o.consoleUrl);
  return { text: lines.join("\n"), priority, buttons, ids };
}

/** Telegram's message limit is 4096 characters (a fact of the API, not a knob); the digest keeps a margin. */
const DIGEST_MAX_CHARS = 4000;
/** Cut whole lines from the end until the text fits one message, and say how many went. */
export function fitMessage(text: string, max: number = DIGEST_MAX_CHARS): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  let cut = 0;
  while (lines.length > 1 && [...lines, `… +${cut} more line(s) — /attention`].join("\n").length > max) {
    lines.pop();
    cut++;
  }
  return [...lines, `… +${cut} more line(s) — /attention`].join("\n").slice(0, max);
}

/** Needs-you items shown per project in the digest. */
const TOP_HIGH = 3;

export interface DigestDeps {
  ledger: Ledger;
  trace?: Trace;
  /** Cron (server time), config attention.digestAt. */
  digestAt: string;
  consoleUrl?: string;
  /** The digest's line cap (config attention.listLines). */
  maxLines: number;
  /** The week's pace as one line (ADR-0113), or undefined without a known share. */
  paceLine?: () => string | undefined;
  /** Most held quiet-hours lines shown (config quietHours.digestLines). */
  heldLines?: number;
  /** Workspace uses the same scheduled cut and keeps a local report even without delivery. */
  portfolio?: { weeklyDay: number; send: boolean; snapshot(now: number): ReturnType<typeof portfolioFacts> };
  /** The daily brief (plan v2 T.3): with `cfg.enabled` the digest carries its sections — still one message. */
  brief?: { cfg: BriefCfg } & Omit<BriefDeps, "ledger">;
  /** Post the digest: `result` → the Decisions group, `progress` → the operator's DM. Returns the
   *  posted message, so a reply to it joins the digest's thread. */
  send(text: string, priority: "result" | "progress", buttons: Array<{ id: number; actions: AttentionAction[] }>): Promise<{ chatId: number; messageId: number } | void>;
}

/** The heartbeat's digest step: when `digestAt` is due (once per matching minute — the last send is
 *  kept in meta, so a restart in that minute does not send twice), roots an `attention` thread and
 *  sends the digest. Returns whether it sent. */
export async function runDigest(deps: DigestDeps, now: number): Promise<boolean> {
  const last = deps.ledger.getMeta("digest:last")?.value as { at: number; ids: number[] } | undefined;
  if (!isDue({ kind: "cron", expr: deps.digestAt }, last?.at, now)) return false;
  const d = renderDigest(deps.ledger, { now, prevIds: last?.ids ?? [], consoleUrl: deps.consoleUrl, maxLines: deps.maxLines, ...(deps.paceLine?.() ? { paceLine: deps.paceLine()! } : {}) });
  if (deps.brief?.cfg.enabled) {
    const sections = briefSections(await gatherBrief({ ...deps.brief, ledger: deps.ledger }, deps.brief.cfg, now, last?.at ?? now - 86_400_000), deps.brief.cfg);
    if (sections.length) d.text = [d.text, ...sections].join("\n");
  }
  // Lines held in quiet hours (plan v2 T.2) ride on the digest; they are released only after the send succeeded.
  const held = heldLines(deps.ledger);
  const heldText = renderHeld(held, deps.heldLines);
  if (heldText.length) d.text = [d.text, ...heldText].join("\n");
  d.text = fitMessage(d.text);
  // Recheck after gathering the optional async brief, then claim the cut before sending.
  const included = deps.ledger.transaction(() => {
    const current = deps.ledger.getMeta("digest:last")?.value as { at: number } | undefined;
    if (!isDue({ kind: "cron", expr: deps.digestAt }, current?.at, now)) return;
    const portfolio = deps.portfolio;
    const snapshot = portfolio && faults.guard("digest.portfolio", () => portfolio.snapshot(now));
    const reports = portfolio && snapshot ? preparePortfolioReports(deps.ledger, snapshot, now, portfolio.weeklyDay) : [];
    const appended = [];
    if (portfolio?.send) {
      for (const report of reports) {
        const text = [d.text, ...report.lines].join("\n");
        if (text.length <= DIGEST_MAX_CHARS) {
          d.text = text;
          appended.push(report);
        }
      }
      recordPortfolioDelivery(deps.ledger, appended, "attempted", now);
    }
    deps.ledger.setMeta("digest:last", { at: now, ids: d.ids }, now);
    return appended;
  });
  if (!included) return false;
  const cause = deps.trace?.root({ origin: "attention", title: "daily attention digest" });
  let posted: { chatId: number; messageId: number } | void;
  try {
    posted = await deps.send(d.text, d.priority, d.buttons.map((b) => ({ id: b.id, actions: b.actions })));
    if (included.length) recordPortfolioDelivery(deps.ledger, included, posted ? "delivered" : "no_sink", now);
  } catch (error) {
    if (included.length) recordPortfolioDelivery(deps.ledger, included, "failed", now);
    throw error;
  }
  const upto = held.lines[held.lines.length - 1]?.id;
  if (upto !== undefined || held.dropped) releaseHeld(deps.ledger, upto ?? 0, now);
  // The line is filed under the chat it was posted in and bound to its message (like a plan card),
  // so a reply to the digest joins the digest's thread.
  if (deps.trace && cause) {
    const msgId = deps.trace.outbound({ chatId: posted ? posted.chatId : ENGINE_CHAT_ID, text: d.text, cause, kind: "digest" });
    if (posted) deps.trace.bindChannel(msgId, posted.chatId, posted.messageId);
  }
  return true;
}
