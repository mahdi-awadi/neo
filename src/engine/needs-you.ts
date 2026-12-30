/** "Needs you" (ADR-0065): what only the operator can move, in one list — the console's ATTENTION badge,
 *  its count and the "Pinned — needs you" strip all read it. An attention item is classed by its KIND in
 *  one table here, never by the severity its producer chose; a kind not in the table needs the operator
 *  (fail closed). The list joins the decisions waiting on the operator (ADR-0054 waiting work: plan cards,
 *  decision cards, alerts), failed todos, needs-you attention items and the operator's pins, minus what
 *  the operator unpinned. Plain reads over the ledger, no AI, no git. */
import type { AttentionRow, Ledger, PinState, TodoRow } from "./ledger";
import { waitingWork, type WaitingOwner } from "./waiting-work";
import { explainAttention } from "./attention-explain";
import { todoLabel } from "./todo-title";
import { STOPPED_BY_OPERATOR } from "./run-stop";
import { attentionStamp, planStamp } from "./card-actions";

export type AttentionClass = "needs_you" | "housekeeping";

/** The kinds the verification step raises (source `verify`, WCCA W1 spec 7.2). Every one waits on the operator. */
export const VERIFY_KINDS = ["policy_changed", "acceptance", "verify_unavailable", "verdict_stale"] as const;

/** The loop kind (source `loop`, WCCA W2 spec 8.2): a loop that fired in observe mode waits on a go-live. */
export const LOOP_KINDS = ["loop_observing"] as const;
/** The incident kinds (source `incident`, spec 8.2). Every one waits on the operator. */
export const INCIDENT_KINDS = [
  "incident_reopened", "incident_no_todo", "incident_stuck", "incident_no_test", "incident_undeployed", "incident_source_refused",
] as const;

/** The kinds the PR reactions raise (source `loop`, W3 spec 10.2); `pr_diverged` is raised by the PR lane (T18). */
export const PR_KINDS = ["pr_paused", "pr_round_blocked", "pr_comment_withheld", "pr_diverged"] as const;

/** False for a row a group item stands for (`grouped: 1`, ADR-0097): the lists, the digest and the counts skip it;
 *  the group's own sheet lists it. */
export const visibleRow = (r: { facts?: { grouped?: unknown } }): boolean => r.facts?.grouped !== 1;

/** The docs-audit finding kinds (W4 §11.4, source `docs`): the docs-audit loop gate raises them. All housekeeping. */
export const DOCS_ATTENTION_KINDS = ["docs_claude_md_long", "docs_rule_unscoped", "docs_adr_supersede_unmarked", "docs_adr_number_duplicate", "docs_link_missing"] as const;

/** The kinds the deploy and host producers raise (source `deploy`, W5 spec 10.4). The needs-you ones wait on the
 *  operator; the housekeeping ones clear by themselves when the fact changes. A test keeps the class table whole. */
export const DEPLOY_NEEDS_YOU_KINDS = [
  "registry_problem", "host_unreachable", "host_mismatch", "host_unknown_op", "host_drift", "deploy_key_problem", "shim_outdated",
  "host_disk_low", "deploy_stuck", "deploy_rollback_failed", "policy_unavailable",
] as const;
export const DEPLOY_HOUSEKEEPING_KINDS = ["undeployed", "version_unconfirmed", "deploy_slow_step"] as const;
export const DEPLOY_KINDS = [...DEPLOY_NEEDS_YOU_KINDS, ...DEPLOY_HOUSEKEEPING_KINDS] as const;

/** The kinds the catalogue sync raises (source `catalog`, W6 spec 10.4). A new version and a conflict wait on the operator. */
export const CATALOG_NEEDS_YOU_KINDS = ["catalog_changed", "catalog_conflict"] as const;
export const CATALOG_HOUSEKEEPING_KINDS = ["catalog_invalid", "catalog_ignored", "catalog_dangling", "catalog_cycle"] as const;
export const CATALOG_KINDS = [...CATALOG_NEEDS_YOU_KINDS, ...CATALOG_HOUSEKEEPING_KINDS] as const;

/** The kinds the change-set runner and the compat-matrix loop raise (source `changeset`, W6 spec 10.4). A live consumer that
 *  fails against a live contract is a production fact the operator must see; the rest clear by themselves. */
export const CHANGESET_NEEDS_YOU_KINDS = ["compat_broken", "changeset_removal_kept"] as const;
export const CHANGESET_HOUSEKEEPING_KINDS = ["changeset_not_live", "compat_unchecked"] as const;
export const CHANGESET_KINDS = [...CHANGESET_NEEDS_YOU_KINDS, ...CHANGESET_HOUSEKEEPING_KINDS] as const;

/** Every kind a producer raises, by class. A test keeps every producer's kind list in this table. */
const CLASS: Record<string, AttentionClass> = {
  // Only the operator can move these.
  thread_failed: "needs_you",
  approval_stuck: "needs_you",
  queue_paused: "needs_you",
  decision_stale: "needs_you",
  secret_scanning: "needs_you",
  code_scanning: "needs_you",
  note_question: "needs_you",
  history_off: "needs_you", // meaning search cannot start until the operator acts (ADR-0067)
  backup_failed: "needs_you",
  memory_tidy: "needs_you", // a memory tidy proposal waits for Apply or Reject (W7 §9.7, ADR-0100)
  proposal: "needs_you", // a rule proposal from the corrections review waits for Apply or Reject (W7 §10, ADR-0100)
  memory_over_limit: "needs_you", // some memory index lines are not loaded: tidy it (W7 §9.6, ADR-0100)
  instruction_changed: "needs_you", // an unattended run changed CLAUDE.md, memory or .claude/ (ADR-0094)
  policy_changed: "needs_you", // verification policy: only the operator accepts it (ADR-0085)
  acceptance: "needs_you", // a todo ready but waiting for your check
  verify_unavailable: "needs_you",
  todo_wait: "needs_you", // a queued todo waited too long without starting; the item says why (bug 2026-11-12)
  verdict_stale: "needs_you",
  loop_observing: "needs_you", // an observed loop waits for your go-live (ADR-0086)
  pr_paused: "needs_you", // a PR hit the round limit: only the operator resumes it (ADR-0097)
  pr_round_blocked: "needs_you", // a round cannot start (worktree, Codex, remote)
  pr_diverged: "needs_you", // the local PR branch is behind or diverged: the operator syncs it
  incident_reopened: "needs_you",
  incident_no_todo: "needs_you",
  incident_stuck: "needs_you",
  incident_no_test: "needs_you",
  incident_undeployed: "needs_you",
  incident_source_refused: "needs_you",
  ...Object.fromEntries(DEPLOY_NEEDS_YOU_KINDS.map((k) => [k, "needs_you" as const])), // deploy and host items (W5 §10.4)
  ...Object.fromEntries(CATALOG_NEEDS_YOU_KINDS.map((k) => [k, "needs_you" as const])), // catalogue items (W6 §10.4)
  ...Object.fromEntries(CHANGESET_NEEDS_YOU_KINDS.map((k) => [k, "needs_you" as const])), // a live consumer fails a live contract (W6 §10.4)
  // An agent or the engine handles these; they never raise the badge.
  pr_comment_withheld: "housekeeping", // text from a non-allowed author was not passed to the worker
  pr_open: "housekeeping",
  dep_updates: "housekeeping", // W3 §9: grouped dependency PRs; the dependency card is the action
  pr_review_requested: "housekeeping",
  issue_open: "housekeeping",
  dependabot: "housekeeping",
  ci_failed: "housekeeping", // an agent fixes it through → todo (operator, 2026-10-29)
  stale_branch: "housekeeping",
  unpushed: "housekeeping",
  no_upstream: "housekeeping",
  drift: "housekeeping",
  worktree: "housekeeping",
  dirty: "housekeeping",
  restart_gated: "housekeeping",
  dispatch_spinning: "housekeeping",
  ctx_window_suspect: "housekeeping",
  skillify_repeat: "housekeeping",
  thread_waiting: "housekeeping", // its decision is already a needs-you item
  note_fyi: "housekeeping",
  note_finding: "housekeeping",
  note_request: "housekeeping",
  memory_near_limit: "housekeeping", // the memory index is near the load limit
  usage_pace_projected: "needs_you", // the week is on course to run out before it resets (ADR-0113)
  usage_model_week: "needs_you", // a model's weekly window is high
  usage_fork_context: "housekeeping", // a fork started big: a finding to learn from
  usage_session_burn: "housekeeping", // one session burnt a lot in an hour
  usage_cache_write: "housekeeping", // a run wrote much of its input to the cache (plan P2 2.12)
  history_degraded: "housekeeping", // a service down or slow: it may come back by itself
  trace_pattern: "housekeeping", // a proposed order from the weekly trace review (plan v2 L.6): → todo when you want it
  skill_promoted: "housekeeping", // a one-project skill the golden set proved went live (plan v2 L.2, D10 a): the brief line
  rule_golden_worse: "needs_you", // a rule from corrections made the golden set worse: the operator reverts it (plan v2 L.3)
  skill_shared: "needs_you", // a skill for every project the golden set proved: the operator installs it or not (D10 b)
  ...Object.fromEntries(DOCS_ATTENTION_KINDS.map((k) => [k, "housekeeping" as const])), // docs-audit findings (W4 §11.4)
  ...Object.fromEntries(CATALOG_HOUSEKEEPING_KINDS.map((k) => [k, "housekeeping" as const])), // the file or the graph fixes them (W6 §10.4)
  ...Object.fromEntries(CHANGESET_HOUSEKEEPING_KINDS.map((k) => [k, "housekeeping" as const])), // a live fact or a check clears them (W6 §10.4)
  ...Object.fromEntries(DEPLOY_HOUSEKEEPING_KINDS.map((k) => [k, "housekeeping" as const])), // a newer deploy or the probe clears them (W5 §10.4)
};

/** The kinds the table classes (the coverage test reads it). */
export const CLASSED_KINDS: ReadonlySet<string> = new Set(Object.keys(CLASS));

/** An attention item's class by its kind; an unknown kind needs the operator. */
export function attentionClass(kind: string): AttentionClass {
  return CLASS[kind] ?? "needs_you";
}

export type NeedsYouKind = "plan" | "decision" | "alert" | "escalation" | "todo" | "attention";
/** The strip's button: review a plan (read it, then approve or drop — never a blind one-tap approve,
 *  ADR-0071), answer a decision, acknowledge an alert, retry a failed todo, or open the item. Every one but
 *  retry opens the item itself, where its full text and its actions are. A governor escalation (a waiting tool call)
 *  is its own kind and opens its card too (ADR-0102). */
export type NeedsYouAction = "review" | "answer" | "acknowledge" | "retry" | "open";

export interface NeedsYouItem {
  /** The pin ref: `dec:<id>`, `todo:<id>` or `att:<id>`. */
  ref: string;
  kind: NeedsYouKind;
  action: NeedsYouAction;
  /** Reuse the owner of waiting work. A manual pin need not belong to the operator. */
  owner: WaitingOwner;
  /** Catalogue key suffix for an attention item's specific kind. */
  badge?: string;
  project?: string;
  /** One plain line: what it is and why it needs the operator. */
  why: string;
  since: number;
  /** True when the operator pinned it by hand. */
  pinned: boolean;
  threadId?: number;
  /** A plan card: the plan the Approve button acts on. */
  plan?: { id: number; version: number };
  todoId?: number;
  attentionId?: number;
  /** The card stamp of a plan or attention item (ADR-0102): the console's buttons carry it, so a stale press is refused. */
  stamp?: string;
  /** The open decision Open answers: the item's own (a decision or plan card), or the one a
   *  `decision_stale` reminder is about (ADR-0071). */
  decisionId?: string;
}

export interface NeedsYouDeps {
  ledger: Pick<Ledger, "listOpenDecisions" | "planCardIds" | "planByCard" | "listTodos" | "todoById" | "getMeta" | "allOpenAttention" | "attentionById" | "listPins" | "decisionById" | "lastAppliedCardAction">;
  /** cfg.decisionSettle.keepPatterns. */
  keepPatterns: readonly string[];
}

const ACTIVE_TODO: ReadonlySet<TodoRow["status"]> = new Set(["queued", "running", "retry", "waiting", "failed", "awaiting-acceptance"]);

/** The open decision a `decision_stale` reminder is about (its key is the decision id), else undefined. */
export function staleDecisionOf(r: Pick<AttentionRow, "kind" | "key" | "project" | "folder">, ledger: Pick<Ledger, "decisionById">): string | undefined {
  if (r.kind !== "decision_stale") return undefined;
  const decision = ledger.decisionById(r.key);
  if (!decision || decision.status !== "open") return undefined;
  if (decision.project && decision.project !== r.project) return undefined;
  if (decision.folder && decision.folder !== r.folder) return undefined;
  return decision.id;
}

function attentionItem(r: AttentionRow, pinned: boolean, ledger: Pick<Ledger, "decisionById" | "lastAppliedCardAction">, now: number): NeedsYouItem {
  const decisionId = staleDecisionOf(r, ledger);
  const explanation = explainAttention(r);
  return {
    ref: `att:${r.id}`,
    kind: "attention",
    action: decisionId ? "answer" : "open",
    ...(decisionId ? { decisionId } : {}),
    project: r.project,
    why: explanation.plain,
    owner: attentionClass(r.kind) === "needs_you" ? "operator" : "engine",
    badge: explanation.badge,
    since: r.firstSeen,
    pinned,
    attentionId: r.id,
    stamp: attentionStamp(r, ledger.lastAppliedCardAction(`att:${r.id}`)?.id ?? 0, now),
  };
}

function todoItem(t: TodoRow, pinned: boolean): NeedsYouItem {
  return {
    ref: `todo:${t.id}`,
    kind: "todo",
    action: t.status === "failed" ? "retry" : "open",
    project: t.project,
    why: todoLabel(t),
    owner: t.status === "failed" || t.status === "awaiting-acceptance" ? "operator" : "engine",
    since: t.endedAt ?? t.createdAt,
    pinned,
    todoId: t.id,
    ...(t.cause ? { threadId: t.cause.threadId } : {}),
  };
}

/** Everything that needs the operator now, in a stable order: decisions (oldest first), failed todos,
 *  needs-you attention items, then manual pins. Snoozed items are out until their snooze ends. */
export function needsYou(d: NeedsYouDeps, now: number, open?: readonly AttentionRow[]): NeedsYouItem[] {
  const pinRows = new Map(d.ledger.listPins().map((p) => [p.ref, p]));
  const pins = new Map([...pinRows].map(([ref, p]) => [ref, p.state]));
  const out: NeedsYouItem[] = [];
  const seen = new Set<string>();
  const owners = new Map<string, WaitingOwner>();
  const add = (i: NeedsYouItem): void => {
    // A hide covers the occurrence it was made on: a todo that failed again since is back.
    const p = pinRows.get(i.ref);
    if (seen.has(i.ref) || (p?.state === "unpinned" && p.at >= i.since)) return;
    // Two sources may report the same stale decision. A reminder stands in at most once.
    if (i.decisionId) {
      const decisionRef = `dec:${i.decisionId}`;
      if (seen.has(decisionRef)) return;
      seen.add(decisionRef);
      i.owner = owners.get(i.decisionId) ?? i.owner;
    }
    seen.add(i.ref);
    out.push(i);
  };
  // Every open decision is the operator's question, including one the sweep has not judged yet (it may
  // still close it on evidence); a parked todo moves by itself and is not theirs.
  for (const w of waitingWork(d.ledger, { keepPatterns: d.keepPatterns })) {
    if (w.kind === "parked_todo") continue;
    owners.set(w.id, w.owner);
    const kind: NeedsYouKind = w.kind === "plan" ? "plan" : w.next === "acknowledge" ? "alert" : w.next === "allow" ? "escalation" : "decision";
    const plan = kind === "plan" ? d.ledger.planByCard(w.id) : undefined;
    add({
      ref: `dec:${w.id}`,
      kind,
      action: kind === "plan" ? "review" : kind === "alert" ? "acknowledge" : kind === "escalation" ? "open" : "answer",
      decisionId: w.id,
      owner: w.owner,
      ...(w.project ? { project: w.project } : {}),
      why: w.ask ?? "",
      since: w.since,
      pinned: pins.get(`dec:${w.id}`) === "pinned",
      ...(w.threadId !== undefined ? { threadId: w.threadId } : {}),
      ...(plan ? { plan: { id: plan.id, version: plan.version }, stamp: planStamp(plan) } : {}),
    });
  }
  // A todo the operator stopped is not a fault to look at (ADR-0167); his own pin still lists it below.
  for (const t of d.ledger.listTodos({ statuses: ["failed"] })) {
    if (t.failure !== STOPPED_BY_OPERATOR) add(todoItem(t, pins.get(`todo:${t.id}`) === "pinned"));
  }
  // A "decision open 24h" reminder stands in for its decision only while that decision is open and not
  // already listed (the operator hid it); beside its decision, or once it is answered, it is moot (ADR-0071).
  const moot = (r: AttentionRow): boolean => r.kind === "decision_stale" && (seen.has(`dec:${r.key}`) || !staleDecisionOf(r, d.ledger));
  for (const r of open ?? d.ledger.allOpenAttention(now)) {
    if (attentionClass(r.kind) === "needs_you" && visibleRow(r) && !moot(r)) add(attentionItem(r, pins.get(`att:${r.id}`) === "pinned", d.ledger, now));
  }
  for (const [ref, state] of pins) {
    if (state !== "pinned" || seen.has(ref)) continue;
    const target = parseRef(ref);
    if (target?.type === "att") {
      const r = d.ledger.attentionById(target.id);
      if (r && r.resolvedAt === undefined && (r.snoozedUntil === undefined || r.snoozedUntil <= now) && !moot(r)) add(attentionItem(r, true, d.ledger, now));
    } else if (target?.type === "todo") {
      const t = d.ledger.todoById(target.id);
      if (t && ACTIVE_TODO.has(t.status)) add(todoItem(t, true));
    }
    // A pinned decision that is open is already listed; a closed one is gone.
  }
  return out;
}

const REF = /^(att|todo|dec):([A-Za-z0-9_-]{1,64})$/;

export function parseRef(ref: string): { type: "att" | "todo"; id: number } | { type: "dec"; id: string } | undefined {
  const m = REF.exec(ref);
  if (!m) return undefined;
  if (m[1] === "dec") return { type: "dec", id: m[2]! };
  const id = Number(m[2]);
  return Number.isSafeInteger(id) && id > 0 ? { type: m[1] as "att" | "todo", id } : undefined;
}

/** Pin, unpin or clear (`null`) one item. Refused, with the reason, for a malformed ref or a target that
 *  is gone or closed — so the strip never holds a pin that cannot show. Clearing always works. */
export function pin(
  ledger: Pick<Ledger, "setPin" | "attentionById" | "todoById" | "decisionById">,
  ref: string,
  state: PinState | null,
  now: number,
): { ok: true; text: string } | { ok: false; error: string } {
  const target = parseRef(ref);
  if (!target) return { ok: false, error: "unknown item" };
  if (state !== null) {
    const open =
      target.type === "att"
        ? (() => {
            const r = ledger.attentionById(target.id);
            return !!r && r.resolvedAt === undefined;
          })()
        : target.type === "todo"
          ? (() => {
              const t = ledger.todoById(target.id);
              return !!t && ACTIVE_TODO.has(t.status);
            })()
          : ledger.decisionById(String(target.id))?.status === "open";
    if (!open) return { ok: false, error: "that item is closed or gone" };
  }
  ledger.setPin(ref, state, now);
  return { ok: true, text: state === "pinned" ? "pinned" : state === "unpinned" ? "unpinned" : "pin cleared" };
}
