import type { Registry } from "./registry";
import { portfolioDeliveryMatches } from "./delivery-profile";
import { wizardTodoAdmission } from "./workspace-wizard-admission";
/** Read-only projection. Only stable references and explicitly selected facts leave the engine. */
import { z } from "zod";
import { matchesAdmittedAcceptance, operatorCriteria } from "./acceptance";
import { boundTodoVerification, hasDeliveryEvidence } from "./delivery-proof";
import { escalationShape } from "./decision-settle";
import type { Ledger, TodoRow, WorkspaceTaskFact } from "./ledger";
import { planState } from "./plans";
import { policyHash, type ResolvedPolicy } from "./verify-policy";
import { workspaceTaskHold, type WorkspaceSource } from "./workspace-activity";
import { PORTFOLIO_DAY, canDelegatePortfolio, PortfolioConflict, portfolioPlan, portfolioScope, readPortfolio, storedPortfolioAssignment, type PortfolioAssignment, type PortfolioDocument, type PortfolioScope } from "./workspace-portfolio";
import type { PortfolioItem, PortfolioNext, PortfolioReport, PortfolioRisk, PortfolioRow, PortfolioState, PortfolioTask, PortfolioView } from "./workspace-portfolio-types";

type ItemFact = { item: PortfolioItem; terminalAt?: number; attempt?: string };
type ProjectFact = { row: PortfolioRow; scope: PortfolioScope; items: ItemFact[]; down: boolean };
type Options = { canDelegate?: (scope: PortfolioScope) => boolean; partial?: boolean };
const monthDay = (now: number) => Math.floor(now / PORTFOLIO_DAY) * PORTFOLIO_DAY;

export function deadlineRisk(due: string | undefined, now: number): PortfolioRisk {
  if (!due) return "none";
  const delta = Date.parse(due) - monthDay(now);
  return delta < 0 ? "overdue" : delta <= 7 * PORTFOLIO_DAY ? "soon" : "none";
}

export function exactPortfolioProof(ledger: Ledger, scope: PortfolioScope, t: TodoRow, task: PortfolioTask, policy: ReturnType<Ledger["acceptedPolicy"]>) {
  if (!policy || t.project !== scope.project || t.folder !== scope.folder || t.workKind !== task.workKind) return;
  const proof = boundTodoVerification(ledger, t);
  if (!proof || proof.row.policyHash !== policy.hash || !proof.row.required.includes("checks")) return;
  const { row: v, verdict } = proof;
  const required = t.acceptance.filter(a => a.kind !== "info");
  const body = policy.body as ResolvedPolicy;
  const verified = v.result === "pass" && t.status === "done" && (verdict === "ready" || verdict === "no_change_needed") &&
    matchesAdmittedAcceptance(t.acceptance, operatorCriteria(task.criteria)) && hasDeliveryEvidence(v) &&
    Array.isArray(body?.checks) && body.checks.length > 0 && policyHash(body) === policy.hash &&
    body.checks.every(c => {
      const checks = v.evidence.filter(e => e.kind === "check" && e.name === c.name);
      const e = checks[0];
      return checks.length === 1 && e?.source === "engine" && e.ok && !e.private && e.exit === 0 && !e.timedOut &&
        e.cmd?.length === c.argv.length && c.argv.every((arg, index) => arg === e.cmd?.[index]);
    }) &&
    required.every(a => {
      const pass = t.passes[a.id];
      if (!pass || pass.verificationId !== v.id) return false;
      if (a.kind === "required-human") return pass.by === "operator" && pass.at >= v.endedAt;
      if (pass.by !== "engine") return false;
      const kind = a.kind === "required-auto" ? "acceptance" : "tester";
      return v.evidence.some(e => e.kind === kind && e.name === a.id && e.source === "engine" && e.ok);
    });
  return { verificationId: v.id, checkedRevision: v.headSha, failed: v.result === "fail", verified, at: v.endedAt };
}

function item(taskId: string, state: PortfolioState, action: PortfolioNext["action"], owner: PortfolioNext["owner"],
  reason?: PortfolioNext["reason"]): PortfolioItem {
  return { taskId, state, action, owner, ...(reason ? { reason } : {}), risk: "none", canDelegate: false };
}

function todoFacts(ledger: Ledger, scope: PortfolioScope, task: PortfolioTask, t: TodoRow, active?: WorkspaceTaskFact,
  policy?: ReturnType<Ledger["acceptedPolicy"]>): ItemFact {
  const fact = (state: PortfolioState, action: PortfolioNext["action"], owner: PortfolioNext["owner"],
    reason?: PortfolioNext["reason"], terminalAt?: number): ItemFact => ({
    item: { ...item(task.id, state, action, owner, reason), todoId: t.id }, terminalAt,
    attempt: `${t.id}:${t.attempts}:${t.orderId ?? ""}`,
  });
  switch (t.status) {
    case "queued": {
      const hold = active && workspaceTaskHold(active);
      if (hold === "paused") return fact("queued", "unblock", "operator", "paused");
      if (hold === "approval" || hold === "plan") return fact("waiting", "review", "operator", hold);
      return fact("queued", "monitor", "engine");
    }
    case "retry": return fact("queued", "monitor", "engine", "retry");
    case "running": return fact("running", "monitor", "specialist");
    case "awaiting-acceptance": return fact("waiting", "review", "operator", "acceptance", t.endedAt);
    case "waiting": {
      const parent = t.continuationOf === undefined ? undefined : ledger.todoById(t.continuationOf);
      const expectedOrder = t.orderId ?? (parent?.folder === t.folder ? parent?.orderId : undefined);
      const d = t.waitingOn && ledger.decisionById(t.waitingOn);
      const open = d && d.status === "open" && !d.tainted && expectedOrder && d.orderId === expectedOrder && d.folder === t.folder;
      return open ? fact("waiting", "review", "operator", escalationShape(d) ? "approval" : "decision") :
        fact("waiting", "monitor", "engine", "decision");
    }
    case "cancelled": return fact("failed", "review", "operator", "cancelled", t.endedAt);
  }
  const proof = exactPortfolioProof(ledger, scope, t, task, policy);
  const done = proof?.verified ? fact("verified", "none", "none") :
    t.status === "failed" || proof?.failed ? fact("failed", "review", "operator", "failed") :
    fact("unverified", "review", "operator", "unverified");
  done.terminalAt = Math.max(t.endedAt ?? 0, proof?.at ?? 0) || undefined;
  if (proof) {
    done.item.verificationId = proof.verificationId;
    done.item.checkedRevision = proof.checkedRevision;
  }
  return done;
}

export function matchingPortfolioTodo(scope: PortfolioScope, task: PortfolioTask, t: TodoRow | undefined, planId?: number): t is TodoRow {
  return !!t && t.project === scope.project && t.folder === scope.folder && t.createdBy !== "customer" &&
    t.workKind === task.workKind && t.lane === "main" && (planId === undefined || t.planId === planId);
}

const priority = { high: 0, normal: 1, low: 2 } as const;
const riskOrder = { overdue: 0, soon: 1, none: 2 } as const;
function urgency(next: PortfolioNext) {
  if (next.reason === "down") return 0;
  if (next.risk === "overdue" || next.action === "review") return 1;
  if (next.risk === "soon") return 2;
  if (next.action === "delegate" || next.action === "unblock") return 3;
  return next.action === "none" ? 5 : 4;
}

function compareNext(a: PortfolioNext, b: PortfolioNext, rankA: number, rankB: number) {
  return urgency(a) - urgency(b) || riskOrder[a.risk] - riskOrder[b.risk] ||
    rankA - rankB || (a.due ?? "~").localeCompare(b.due ?? "~") || (a.taskId ?? "").localeCompare(b.taskId ?? "");
}

function projectPortfolio(ledger: Ledger, p: WorkspaceSource, scope: PortfolioScope, saved: PortfolioDocument,
  work: ReadonlyMap<number, WorkspaceTaskFact>, now: number, options: Options): ProjectFact {
  const links = new Map(saved.links.map(l => [l.taskId, l]));
  const milestoneDates = new Map(saved.roadmap.milestones.map(m => [m.id, m.due]));
  const epicDates = new Map(saved.roadmap.epics.map(e => [e.id, milestoneDates.get(e.milestoneId)]));
  const tasks = new Map(saved.roadmap.tasks.map(t => [t.id, t]));
  const frozen = saved.roadmap.stage === "paused" || saved.roadmap.stage === "retired" ||
    (tasks.size > 0 && !!ledger.todoPaused(scope.folder));
  const seen = new Map<string, ItemFact>();
  const dependencyOK = new Map<string, boolean>();
  const policy = links.size ? ledger.acceptedPolicy(scope.folder) : undefined;
  let available: boolean | undefined;
  const followup = saved.roadmap.tasks.length ? readPortfolioFollowups(ledger, scope) : new Map();

  function projectTask(t: PortfolioTask): ItemFact {
    const cached = seen.get(t.id);
    if (cached) return cached;
    const dependencies = t.dependsOn.every(id => {
      const depends = projectTask(tasks.get(id)!);
      return depends.item.state === "verified" && dependencyOK.get(id) === true;
    });
    dependencyOK.set(t.id, dependencies);
    const bound = links.get(t.id);
    let fact: ItemFact;
    if (bound && "plan" in bound) {
      const p = portfolioPlan(ledger, scope, bound.plan);
      const state = p ? planState(p) : "stale";
      const todo = p && ledger.todoForPlan(p.id);
      if (p && matchingPortfolioTodo(scope, t, todo, p.id) && (!p.todoId || p.todoId === todo.id)) {
        fact = todoFacts(ledger, scope, t, todo, work.get(todo.id), policy);
      } else {
        fact = { item: state === "done" ? item(t.id, "unverified", "review", "operator", "unverified") :
          item(t.id, state === "dropped" ? "failed" : "waiting", "review", "operator", "plan"), terminalAt: p?.updatedAt };
      }
      fact.item.planId = bound.plan.id;
      fact.item.planState = state;
    } else if (bound) {
      const todo = ledger.todoById(bound.todoId);
      fact = matchingPortfolioTodo(scope, t, todo) ? todoFacts(ledger, scope, t, todo, work.get(todo.id), policy) :
        { item: { ...item(t.id, "unverified", "review", "operator", "unavailable"), todoId: bound.todoId } };
    } else if (frozen) {
      fact = { item: item(t.id, "blocked", "unblock", "operator", "paused") };
    } else if (t.blocker) {
      fact = { item: item(t.id, "blocked", "unblock", "assignee", "blocker") };
    } else if (!dependencies) {
      fact = { item: item(t.id, "blocked", "unblock", "assignee", "dependency") };
    } else {
      available ??= options.canDelegate?.(scope) ?? false;
      fact = { item: available ? { ...item(t.id, "ready", "delegate", "operator"), canDelegate: true }
        : item(t.id, "ready", "review", "operator", "unavailable") };
    }

    const parentDue = epicDates.get(t.epicId);
    const due = !t.due || (parentDue && parentDue < t.due) ? parentDue : t.due;
    if (due) fact.item.due = due;
    fact.item.risk = fact.item.state === "verified" ? "none" : deadlineRisk(due, now);
    const followUpAt = followup.get(t.id)?.at;
    if (followUpAt !== undefined) fact.item.followUpAt = followUpAt;
    seen.set(t.id, fact);
    return fact;
  }
  const items = saved.roadmap.tasks.map(projectTask).sort((a, b) => compareNext(a.item, b.item,
    priority[tasks.get(a.item.taskId)!.priority], priority[tasks.get(b.item.taskId)!.priority]));
  const down = p.health === "down";
  const first = items[0]?.item;
  const next: PortfolioNext = down ? { action: "review", owner: "operator", reason: "down", risk: "none" } :
    first && (first.action === "review" || first.risk === "overdue" || !p.needs && p.state !== "awaiting-operator") ?
      { taskId: first.taskId, action: first.action, owner: first.owner, risk: first.risk,
        ...(first.due ? { due: first.due } : {}), ...(first.reason ? { reason: first.reason } : {}) } :
    p.needs || p.state === "awaiting-operator" ? { action: "review", owner: "operator", reason: "decision", risk: "none" } :
    frozen ? { action: "none", owner: "none", reason: "paused", risk: "none" } :
    { action: "plan", owner: "operator", risk: "none" };
  return { scope, items, down, row: { project: p.name, stamp: saved.stamp, revision: saved.revision, roadmap: saved.roadmap, items: items.map(x => x.item), next } };
}

export function portfolioFacts(ledger: Ledger, projects: WorkspaceSource[], work: WorkspaceTaskFact[], now: number, options: Options) {
  const active = new Map(work.map(t => [t.id, t]));
  let partial = options.partial === true;
  const facts: ProjectFact[] = [];
  for (const p of projects) {
    const scope = portfolioScope(p.name, p.folder);
    if (!scope) { partial = true; continue; }
    try {
      facts.push(projectPortfolio(ledger, p, scope, readPortfolio(ledger, scope), active, now, options));
    } catch { partial = true; }
  }
  const taskPriority = (p: ProjectFact) => priority[p.row.roadmap.tasks.find(t => t.id === p.row.next.taskId)?.priority ?? "normal"];
  facts.sort((a, b) => compareNext(a.row.next, b.row.next, taskPriority(a), taskPriority(b)) || a.row.project.localeCompare(b.row.project));
  return { facts, partial };
}

export function portfolioReport(facts: ProjectFact[], since: number, at: number): PortfolioReport {
  return { since, at, rows: facts.map(({ row, items }) => {
    const totals = { project: row.project, verified: 0, failed: 0, unverified: 0, blocked: 0, atRisk: 0 };
    for (const { item, terminalAt } of items) {
      const t = item.state;
      if (terminalAt !== undefined && terminalAt >= since && terminalAt < at) {
        if (t === "verified" || t === "failed" || t === "unverified") totals[t]++;
        else if (item.reason === "acceptance") totals.unverified++;
      }
      if (t === "blocked") totals.blocked++;
      if (item.risk !== "none") totals.atRisk++;
    }
    return totals;
  }) };
}

export function portfolioView(ledger: Ledger, projects: WorkspaceSource[], work: WorkspaceTaskFact[], now: number,
  options: Options = {}): PortfolioView {
  const { facts, partial } = portfolioFacts(ledger, projects, work, now, options);
  return { rows: facts.map(p => p.row), daily: portfolioReport(facts, now - PORTFOLIO_DAY, now),
    weekly: portfolioReport(facts, now - 7 * PORTFOLIO_DAY, now), partial };
}

const followupSchema = z.array(z.strictObject({
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/), at: z.number().optional(), signal: z.string().optional(),
  waitingOnDependency: z.boolean(), attempt: z.string().optional(),
})).max(64);
const followupKey = (scope: PortfolioScope) => "workspace:portfolio:followup:" + scope.stamp;
function readPortfolioFollowups(ledger: Ledger, scope: PortfolioScope) {
  const saved = ledger.getMeta(followupKey(scope));
  const rows = saved ? followupSchema.parse(saved.value) : [];
  return new Map(rows.map(row => [row.taskId, row]));
}

/** A local action journal. Ordinary progress never creates an attention item or a dispatch. */
export function recordPortfolioFollowups(ledger: Ledger, facts: ProjectFact[], now: number) {
  for (const { scope, items } of facts) {
    if (!items.length) continue;
    const previous = readPortfolioFollowups(ledger, scope);
    const rows = items.map(({ item, attempt }) => {
      const was = previous.get(item.taskId);
      const waitingOnDependency = item.state === "blocked" && item.reason === "dependency";
      const signal = item.state === "failed" ? item.reason ?? "failed" :
        item.state === "unverified" ? "unverified" :
        item.state === "waiting" && item.action === "review" ? item.reason :
        item.risk === "overdue" ? "overdue" :
        item.state === "ready" && (was?.waitingOnDependency || was?.signal === "unblocked") ? "unblocked" : undefined;
      const changed = Boolean(signal) && (signal !== was?.signal || attempt !== was?.attempt);
      if (changed || (!signal && was?.signal)) {
        ledger.recordEvent(changed ? "portfolio_followup" : "portfolio_followup_resolved", {
          data: { project: scope.project, taskId: item.taskId, ...(item.todoId ? { todoId: item.todoId } : {}),
            reason: signal ?? was?.signal },
        });
      }
      return { taskId: item.taskId, waitingOnDependency, at: changed ? now : was?.at, signal, attempt };
    });
    if (JSON.stringify(rows) !== JSON.stringify([...previous.values()])) ledger.setMeta(followupKey(scope), rows, now);
  }
}

function assignmentProject(scope: PortfolioScope): WorkspaceSource {
  return { name: scope.project, folder: scope.folder, health: "unknown", needs: 0 };
}

export function readyPortfolioTask(ledger: Ledger, assignment: PortfolioAssignment, root: string | undefined, at: number) {
  if (!canDelegatePortfolio(assignment, root) || portfolioScope(assignment.project, assignment.folder)?.stamp !== assignment.stamp)
    throw new PortfolioConflict();
  const saved = readPortfolio(ledger, assignment);
  if (saved.revision !== assignment.revision) throw new PortfolioConflict();
  const fact = projectPortfolio(ledger, assignmentProject(assignment), assignment, saved, new Map(), at, { canDelegate: () => true });
  const task = saved.roadmap.tasks.find(t => t.id === assignment.taskId);
  if (!task || !fact.row.items.find(i => i.taskId === task.id)?.canDelegate) throw new PortfolioConflict();
  return task;
}

export function portfolioAdmission(ledger: Ledger, todo: TodoRow, root: string | undefined, at: number, sessions?: Registry): "ordinary" | "current" | "stale" {
  const assignment = storedPortfolioAssignment(ledger, todo.id);
  if (assignment === undefined) return wizardTodoAdmission(ledger, todo, root, sessions);
  if (!assignment || !canDelegatePortfolio(assignment, root) ||
      portfolioScope(assignment.project, assignment.folder)?.stamp !== assignment.stamp) return "stale";
  try {
    const saved = readPortfolio(ledger, assignment);
    const link = saved.links.find(l => l.taskId === assignment.taskId);
    const task = saved.roadmap.tasks.find(t => t.id === assignment.taskId);
    if (!link || !("todoId" in link) || link.todoId !== todo.id || !task || !matchingPortfolioTodo(assignment, task, todo) ||
        !matchesAdmittedAcceptance(todo.acceptance, operatorCriteria(task.criteria)) ||
        (assignment.delivery === true && !portfolioDeliveryMatches(task, todo)) ||
        todo.createdBy !== "company" || todo.workClass !== "background" || task.blocker ||
        saved.roadmap.stage === "paused" || saved.roadmap.stage === "retired") return "stale";
    const fact = projectPortfolio(ledger, assignmentProject(assignment), assignment, saved, new Map(), at, {});
    const verified = new Set(fact.row.items.filter(i => i.state === "verified").map(i => i.taskId));
    const tasks = new Map(saved.roadmap.tasks.map(t => [t.id, t]));
    const checked = new Set<string>();
    function verifiedDependency(id: string): boolean {
      if (checked.has(id)) return true;
      if (!verified.has(id) || !tasks.get(id)!.dependsOn.every(verifiedDependency)) return false;
      checked.add(id);
      return true;
    }
    return task.dependsOn.every(verifiedDependency) ? "current" : "stale";
  } catch { return "stale"; }
}
