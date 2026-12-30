/** Portfolio metadata and immutable links to the ordinary plan registry and queue. */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { portfolioDeliveryMatches, portfolioDeliveryBrief } from "./delivery-profile";
import { DELIVERY_SPECIALISTS, deliverySpecialistsFor } from "./delivery-specialists";
import { continuationBrief } from "./context-policy";
import { ORDER_SIZES } from "./order-size";
import { resolveProject } from "./project-folder";
import type { Ledger, NewTodo, TodoRow } from "./ledger";
import { findSecret } from "./secret-patterns";
import { storedWizardPlan, wizardDeliveryMatches } from "./workspace-wizard-store";
import { WORK_KINDS } from "./verdict";
import { PORTFOLIO_LIMITS as limit, type PortfolioRoadmap, type PortfolioTask } from "./workspace-portfolio-types";

export const PORTFOLIO_DAY = 86_400_000;
const maxBytes = 32_768;
const configVersion = 1;
const digest = (s: unknown) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
const id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/).refine(s => !findSecret(s));
const projectName = z.string().regex(/^[\w.-]{1,100}$/).refine(s => s !== "." && s !== ".." && !findSecret(s));
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const positive = z.number().int().positive();
function text(max: number) {
  return z.string().refine(s => !/[\p{Cc}\p{Cf}]/u.test(s)).pipe(z.string().trim().min(1).max(max))
    .refine(s => !findSecret(s));
}
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => {
  const ms = Date.parse(s);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
});
const milestone = z.strictObject({ id, title: text(limit.title), release: text(limit.release).optional(), due: date.optional() });
const epic = z.strictObject({ id, milestoneId: id, title: text(limit.title) });
const task = z.strictObject({
  id, epicId: id, title: text(limit.title), owner: text(limit.owner), priority: z.enum(["high", "normal", "low"]),
  workKind: z.enum(WORK_KINDS), specialist: z.enum(DELIVERY_SPECIALISTS).optional(),
  requestedSize: z.enum(ORDER_SIZES).optional(), due: date.optional(), blocker: text(limit.blocker).optional(),
  dependsOn: z.array(id).max(limit.dependencies), criteria: z.array(text(limit.criterion)).min(1).max(limit.criteria),
}).refine(value => !value.specialist || deliverySpecialistsFor(value.workKind).includes(value.specialist));

function unique(xs: readonly unknown[]) {
  return new Set(xs).size === xs.length;
}

function validReferences(value: PortfolioRoadmap) {
  const milestones = new Set(value.milestones.map(m => m.id));
  const epics = new Set(value.epics.map(e => e.id));
  const tasks = new Map(value.tasks.map(t => [t.id, t]));
  if (milestones.size !== value.milestones.length || epics.size !== value.epics.length || tasks.size !== value.tasks.length ||
      value.epics.some(e => !milestones.has(e.milestoneId)) ||
      value.tasks.some(t => !epics.has(t.epicId) || !unique(t.dependsOn) || !unique(t.criteria))) return false;
  const seen = new Set<string>();
  const checking = new Set<string>();
  function visit(taskId: string): boolean {
    if (seen.has(taskId)) return true;
    const t = tasks.get(taskId);
    if (!t || checking.has(taskId)) return false;
    checking.add(taskId);
    if (!t.dependsOn.every(visit)) return false;
    checking.delete(taskId);
    seen.add(taskId);
    return true;
  }
  return value.tasks.every(t => visit(t.id));
}

export const portfolioRoadmap = z.strictObject({
  stage: z.enum(["unplanned", "idea", "planning", "build", "qa", "release", "operations", "paused", "retired"]),
  milestones: z.array(milestone).max(limit.milestones), epics: z.array(epic).max(limit.epics), tasks: z.array(task).max(limit.tasks),
}).refine(value => validReferences(value) && Buffer.byteLength(JSON.stringify(value)) <= maxBytes);

const commandScope = { project: projectName, environment: z.literal("dev"), stamp: hash, revision: z.number().int().nonnegative() };
export const portfolioCommand = z.discriminatedUnion("kind", [
  z.strictObject({ ...commandScope, kind: z.literal("save"), roadmap: portfolioRoadmap }),
  z.strictObject({ ...commandScope, kind: z.literal("delegate"), taskId: id }),
]);

const planBinding = z.strictObject({ id: positive, version: z.number().int().nonnegative(), sha256: hash });
const link = z.strictObject({ taskId: id, todoId: positive }).or(z.strictObject({ taskId: id, plan: planBinding }));
const document = z.strictObject({
  version: z.literal(configVersion), stamp: hash, revision: z.number().int().nonnegative(),
  roadmap: portfolioRoadmap, links: z.array(link).max(limit.tasks),
}).refine(d => {
  const tasks = new Set(d.roadmap.tasks.map(t => t.id));
  return d.links.every(l => tasks.has(l.taskId)) && unique(d.links.map(l => l.taskId)) &&
    unique(d.links.map(l => "todoId" in l ? `todo:${l.todoId}` : `plan:${l.plan.id}`));
});
export type PortfolioDocument = z.infer<typeof document>;
type BoundPlan = z.infer<typeof planBinding>;
export interface PortfolioScope { project: string; folder: string; stamp: string }
export interface PortfolioAssignment extends PortfolioScope { revision: number; taskId: string; delivery?: true }
export class PortfolioConflict extends Error {
  constructor() { super("Portfolio checkout, revision or eligibility changed"); }
}

/** Stat the folder and Git marker only. Neither repository contents nor a branch head are read. */
export function portfolioScope(project: string, folder: string): PortfolioScope | undefined {
  if (!projectName.safeParse(project).success) return;
  try {
    const canonical = realpathSync(folder);
    if (basename(canonical) !== project || canonical !== folder) return;
    const location = statSync(canonical, { bigint: true });
    const dotGit = join(canonical, ".git");
    if (realpathSync(dotGit) !== dotGit) return;
    const git = statSync(dotGit, { bigint: true });
    if (!location.isDirectory() || !(git.isDirectory() || git.isFile())) return;
    const stamp = digest([project, canonical, String(location.dev), String(location.ino), String(git.dev), String(git.ino)]);
    return { project, folder: canonical, stamp };
  } catch {
    return undefined;
  }
}

/** Use the same named resolution as the queue, additionally requiring containment in workRoot. */
export function canDelegatePortfolio(scope: PortfolioScope, workRoot: string | undefined) {
  if (!workRoot) return false;
  try {
    const root = realpathSync(workRoot);
    return resolveProject(scope.project, root) === scope.folder && join(root, scope.project) === scope.folder;
  } catch { return false; }
}

export const emptyRoadmap = (): PortfolioRoadmap => ({ stage: "unplanned", milestones: [], epics: [], tasks: [] });
export const PORTFOLIO_ROADMAP_PREFIX = "workspace:portfolio:roadmap:";
const key = (scope: PortfolioScope) => PORTFOLIO_ROADMAP_PREFIX + digest([scope.project, scope.folder]);

export function readPortfolio(ledger: Ledger, scope: PortfolioScope): PortfolioDocument {
  const raw = ledger.getMeta(key(scope), { strict: true });
  const saved = raw && document.parse(raw.value);
  return saved?.stamp === scope.stamp ? saved : {
    version: configVersion, stamp: scope.stamp, revision: 0, roadmap: emptyRoadmap(), links: [],
  };
}

function requireCurrent(ledger: Ledger, scope: PortfolioScope, expect: { stamp: string; revision: number }) {
  if (expect.stamp !== scope.stamp || portfolioScope(scope.project, scope.folder)?.stamp !== scope.stamp) throw new PortfolioConflict();
  const saved = readPortfolio(ledger, scope);
  if (saved.revision !== expect.revision) throw new PortfolioConflict();
  return saved;
}

function write(ledger: Ledger, scope: PortfolioScope, next: PortfolioDocument, at: number, event: string, taskId?: string) {
  const revision = next.revision + 1;
  ledger.setMeta(key(scope), document.parse({ ...next, revision }), at);
  ledger.recordEvent(event, { data: { project: scope.project, revision, ...(taskId ? { taskId } : {}) } });
  return { revision };
}

export function savePortfolio(ledger: Ledger, scope: PortfolioScope, input: { stamp: string; revision: number; roadmap: PortfolioRoadmap }, at: number) {
  return ledger.transaction(() => {
    const saved = requireCurrent(ledger, scope, input);
    const roadmap = portfolioRoadmap.parse(input.roadmap);
    const edited = new Map(roadmap.tasks.map(t => [t.id, t]));
    const original = new Map(saved.roadmap.tasks.map(t => [t.id, t]));
    if (saved.links.some(l => digest(edited.get(l.taskId) ?? null) !== digest(original.get(l.taskId)!))) throw new PortfolioConflict();
    return write(ledger, scope, { ...saved, roadmap }, at, "portfolio_saved");
  });
}

export function portfolioPlan(ledger: Ledger, scope: PortfolioScope, bound: BoundPlan) {
  const p = ledger.planById(bound.id);
  if (!p || p.project !== scope.project || p.folder !== scope.folder || p.sha256 !== bound.sha256) return;
  if (p.version === bound.version) return p;
  const receipt = storedWizardPlan(ledger, p.id);
  if (receipt && receipt.version === bound.version && receipt.scope.stamp === scope.stamp && wizardDeliveryMatches(receipt, p)) return p;
}

/** Wizard handoff. Seed just this task and any missing parents, preserving operator edits to the rest. */
export function bindPortfolioPlan(ledger: Ledger, scope: PortfolioScope, input: {
  stamp: string; revision: number; plan: BoundPlan; task: PortfolioTask;
  epic?: PortfolioRoadmap["epics"][number]; milestone?: PortfolioRoadmap["milestones"][number];
}, at: number) {
  return ledger.transaction(() => {
    if (portfolioScope(scope.project, scope.folder)?.stamp !== scope.stamp || input.stamp !== scope.stamp) throw new PortfolioConflict();
    const planned = portfolioPlan(ledger, scope, input.plan);
    if (!planned) throw new PortfolioConflict();
    const saved = readPortfolio(ledger, scope);
    const roadmap = saved.roadmap;
    const canonicalTask = task.parse(input.task);
    const existing = roadmap.tasks.find(t => t.id === canonicalTask.id);
    if (existing && digest(existing) !== digest(canonicalTask)) throw new PortfolioConflict();
    const found = saved.links.find(l => l.taskId === canonicalTask.id);
    if (found && "plan" in found && digest(found.plan) === digest(input.plan)) return { revision: saved.revision };
    if (saved.revision !== input.revision) throw new PortfolioConflict();
    if (found) {
      // Only a newer, posted version approved through the existing operator card can refresh this link.
      const card = ledger.lastAppliedCardAction("plan:" + planned.id);
      const todo = ledger.todoForPlan(planned.id);
      if (!("plan" in found) || found.plan.id !== planned.id || found.plan.version >= planned.version ||
          !planned.sentAt || planned.sentSha256 !== planned.sha256 ||
          !card || (card.via !== "web" && card.via !== "telegram") || card.at < planned.sentAt ||
          !["approve", "execute", "after", "anyway"].includes(card.action) || (todo && todo.createdAt < planned.sentAt)) throw new PortfolioConflict();
      found.plan = input.plan;
      return write(ledger, scope, saved, at, "portfolio_plan_refreshed", canonicalTask.id);
    }
    if (saved.links.some(l => "plan" in l && l.plan.id === input.plan.id)) throw new PortfolioConflict();
    if (input.milestone && !roadmap.milestones.some(m => m.id === input.milestone!.id)) roadmap.milestones.push(input.milestone);
    if (input.epic && !roadmap.epics.some(e => e.id === input.epic!.id)) roadmap.epics.push(input.epic);
    if (!existing) roadmap.tasks.push(canonicalTask);
    saved.links.push({ taskId: input.task.id, plan: input.plan });
    return write(ledger, scope, saved, at, "portfolio_plan_bound", input.task.id);
  });
}

export function bindPortfolioTodo(ledger: Ledger, assignment: PortfolioAssignment, t: TodoRow, at: number) {
  const saved = requireCurrent(ledger, assignment, assignment);
  const target = saved.roadmap.tasks.find(x => x.id === assignment.taskId);
  if (!target || saved.links.some(l => l.taskId === target.id || ("todoId" in l && l.todoId === t.id)) ||
      t.folder !== assignment.folder || t.project !== assignment.project || t.workClass !== "background" ||
      t.createdBy !== "company" || t.lane !== "main" || t.workKind !== target.workKind || t.planId !== undefined) throw new PortfolioConflict();
  if (assignment.delivery && (t.brief !== portfolioDeliveryBrief(target) || !portfolioDeliveryMatches(target, t))) throw new PortfolioConflict();
  saved.links.push({ taskId: target.id, todoId: t.id });
  ledger.setMeta(portfolioAssignmentKey(t.id), assignment, at);
  return write(ledger, assignment, saved, at, "portfolio_delegated", target.id);
}

const portfolioAssignmentKey = (todoId: number) => "workspace:portfolio:assignment:" + todoId;
const assignmentSchema = z.strictObject({
  project: projectName, folder: z.string().max(4096), stamp: hash,
  revision: z.number().int().nonnegative(), taskId: id, delivery: z.literal(true).optional(),
});
export function storedPortfolioAssignment(ledger: Ledger, todoId: number) {
  try {
    const raw = ledger.getMeta(portfolioAssignmentKey(todoId), { strict: true });
    return raw ? assignmentSchema.safeParse(raw.value).data ?? null : undefined;
  } catch { return null; }
}


/** Called only inside the ledger continuation transaction. The old receipt remains a launch guard. */
export function continuePortfolioAssignment(ledger: Ledger, old: TodoRow, next: TodoRow, at: number) {
  const assignment = storedPortfolioAssignment(ledger, old.id);
  if (assignment === undefined) return;
  if (!assignment || old.folder !== next.folder || old.project !== next.project ||
      next.createdBy !== "company" || next.workClass !== "background" || next.lane !== "main" ||
      old.workKind !== next.workKind || digest(old.acceptance) !== digest(next.acceptance)) throw new PortfolioConflict();
  const saved = readPortfolio(ledger, assignment);
  const position = saved.links.findIndex(l => l.taskId === assignment.taskId && "todoId" in l && l.todoId === old.id);
  if (position < 0 || saved.links.some(l => "todoId" in l && l.todoId === next.id)) throw new PortfolioConflict();
  saved.links[position] = { taskId: assignment.taskId, todoId: next.id };
  ledger.setMeta(portfolioAssignmentKey(next.id), assignment, at);
  write(ledger, assignment, saved, at, "portfolio_assignment_continued", assignment.taskId);
}

/** Preserve the admitted profile when the queue supplies a handoff containing only the next step. */
export function portfolioContinuation(ledger: Ledger, old: TodoRow, next: NewTodo): NewTodo {
  const assignment = storedPortfolioAssignment(ledger, old.id);
  if (!assignment?.delivery) return next;
  const task = readPortfolio(ledger, assignment).roadmap.tasks.find(t => t.id === assignment.taskId);
  if (!task || !portfolioDeliveryMatches(task, old)) throw new PortfolioConflict();
  const sized = { ...next, size: next.size ?? old.size, sizeBy: next.sizeBy ?? old.sizeBy };
  const brief = portfolioDeliveryMatches(task, sized) ? next.brief : continuationBrief(portfolioDeliveryBrief(task)) + "\n\n" + next.brief;
  if (!portfolioDeliveryMatches(task, { ...sized, brief })) throw new PortfolioConflict();
  return { ...sized, brief };
}
