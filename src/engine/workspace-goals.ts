// Optional operator policy. A goal can only narrow one existing, signed GitHub CI trigger.
// No timer, provider selection, tool permissions, shell command or event text comes from this layer.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import type { Ledger } from "./ledger";
import { findSecret } from "./secret-patterns";
import { headOf } from "./git-read";
import { installCiChecks } from "./ci-admission";
import { policyHash, type ResolvedPolicy } from "./verify-policy";
import type { CiWorkKind, TriggerDeps } from "./triggers";

const name = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,99}$/).refine(v => !findSecret(v));
const text = z.string().trim().min(1).max(160).refine(v => !findSecret(v) && !/[\u0000-\u001f\u202a-\u202e]/u.test(v));
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const checkName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const specialist = z.strictObject({
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
  workflowId: z.number().int().positive(), workKind: z.enum(["bug", "contract", "ui"]),
  checks: z.array(checkName).min(1).max(20).refine(xs => new Set(xs).size === xs.length), policyHash: hash,
});
const goal = z.strictObject({
  specialist: specialist.optional(),
  trigger: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), name: text, owner: name, project: name, outcome: text,
  maxTasksPerDay: z.number().int().min(1).max(20), expiresAt: z.number().int().positive(), suspended: z.boolean(),
});
const scope = z.strictObject({ identity: name, data: name });
const product = z.strictObject({
  name, repositories: z.array(z.strictObject({
    project: name, dependencies: z.record(name, text), test: z.array(text).min(1).max(32), resources: z.array(name).max(100),
    targets: z.strictObject({ dev: scope, staging: scope, prod: scope }),
  })).min(1).max(100),
});
const unique = (xs: string[]) => new Set(xs).size === xs.length;
export const workspaceSettings = z.strictObject({
  goals: z.array(goal).max(100).default([]),
  products: z.array(z.strictObject({ product, reviewed: z.string().regex(/^[a-f0-9]{64}$/).optional() })).max(100).default([]),
}).refine(s => unique(s.goals.map(g => g.trigger)) && unique(s.products.map(p => p.product.name)) &&
  unique(s.products.flatMap(p => p.product.repositories.map(r => r.project))));
export type Goal = z.infer<typeof goal>;

/** Read once at boot. A broken explicit policy must not silently turn a constrained hook into an ordinary one. */
export function loadWorkspaceSettings(path?: string) {
  if (!path) return workspaceSettings.parse({});
  if (!isAbsolute(path)) throw Error("NEO_WORKSPACE_CONFIG must be an absolute path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 128 * 1024 || stat.uid !== process.geteuid?.() || (stat.mode & 0o022)) throw Error();
    return workspaceSettings.parse(JSON.parse(readFileSync(fd, "utf8")));
  } catch { throw Error("Invalid workspace policy. Check owner, permissions, size and schema."); }
  finally { closeSync(fd); }
}

const DAY = 86_400_000;
const key = (g: Goal) => "workspace:ci:" + g.trigger;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const receipt = z.strictObject({ id: z.string(), at: z.number().int(), scope: hash.optional() });
const job = z.strictObject({
  todoId: z.number().int().positive(), run: z.number().int().positive(), base: sha, binding: hash, folder: hash,
});
const stateSchema = z.strictObject({
  day: z.number().int(), tasks: z.number().int().nonnegative(), pending: z.array(receipt), accepted: z.array(receipt),
  failures: z.number().int().nonnegative(), recent: z.array(job).max(2).default([]), notified: z.number().int().optional(),
});
function state(ledger: Ledger, g: Goal, now: number) {
  const day = Math.floor(now / DAY);
  const saved = ledger.getMeta(key(g));
  const row = saved && stateSchema.parse(saved.value);
  if (!row) return stateSchema.parse({ day, tasks: 0, pending: [], accepted: [], failures: 0 });
  // Retry safety lasts for the full allowed payload age, including across UTC midnight.
  row.pending = row.pending.filter(x => x.at > now - DAY);
  row.accepted = row.accepted.filter(x => x.at > now - DAY);
  if (day > row.day) { row.day = day; row.tasks = 0; }
  return row;
}

const binding = (goal: Goal) => digest(JSON.stringify([goal.project, goal.owner, goal.outcome, goal.specialist]));
type Specialist = z.infer<typeof specialist>;
type Job = z.infer<typeof job>;
type Outcome = {
  todoId: number; run: number; workKind: CiWorkKind; grade: "pending" | "failed" | "unverified" | "passed";
  verificationId?: number; revision?: string;
};

/** A specialist may name existing checks only. Never turn operator text into an executable. */
function accepted(ledger: Ledger, folder: string, role: Specialist) {
  const policy = ledger.acceptedPolicy(folder);
  if (!policy || policy.hash !== role.policyHash) return false;
  const body = policy.body as ResolvedPolicy;
  return Array.isArray(body?.checks) && role.checks.every(name => body.checks.filter(c => c.name === name).length === 1)
    && policyHash(body) === role.policyHash;
}

/** Recompute from engine-owned facts. A worker summary, 'done' alone or an unrelated green
 *  revision never counts. The project may have moved on, so display the checked revision. */
function grade(ledger: Ledger, project: string, role: Specialist, item: Job): Outcome {
  const unknown: Outcome = { todoId: item.todoId, run: item.run, workKind: role.workKind, grade: "unverified" };
  const t = ledger.todoById(item.todoId);
  if (!t || t.workClass !== "background" || t.createdBy !== "company" || t.project !== project ||
      t.workKind !== role.workKind || digest(t.folder) !== item.folder || !accepted(ledger, t.folder, role)) return unknown;
  if (["queued", "running", "retry", "waiting", "awaiting-acceptance"].includes(t.status)) return { ...unknown, grade: "pending" };
  if (!t.orderId) return unknown;
  const order = ledger.orderById(t.orderId);
  const facts = ledger.orderFacts(t.orderId);
  if (order?.source !== "neo" || order.folder !== t.folder || facts.todoId !== t.id || facts.verifyMode !== "enforce" ||
      facts.workKind !== role.workKind || facts.baseSha !== item.base || facts.policyHash !== role.policyHash ||
      !facts.verificationId || !sha.safeParse(facts.headSha).success) return unknown;
  const v = ledger.verificationById(facts.verificationId);
  if (!v || v.orderId !== t.orderId || v.todoId !== t.id || v.folder !== t.folder || v.project !== project ||
      v.workKind !== role.workKind || v.baseSha !== item.base || v.headSha !== facts.headSha ||
      v.policyHash !== role.policyHash || !v.required.includes("checks") || !["settle", "stop", "reverify"].includes(v.trigger)) return unknown;
  const proof = { ...unknown, verificationId: v.id, revision: v.headSha };
  if (v.result === "fail") return { ...proof, grade: "failed" };
  if (v.result !== "pass" || t.status !== "done" || !["ready", "no_change_needed"].includes(facts.verdict ?? "")) return proof;
  for (const name of role.checks) {
    const rows = v.evidence.filter(e => e.kind === "check" && e.name === name);
    const e = rows[0];
    if (rows.length !== 1 || !e || e.private || e.source !== "engine" || !e.ok || e.exit !== 0 || e.timedOut) return proof;
  }
  return { ...proof, grade: "passed" };
}

function outcomes(ledger: Ledger, g: Goal, row: z.infer<typeof stateSchema>) {
  const role = g.specialist;
  const recent = role ? row.recent.filter(j => j.binding === binding(g)).map(j => grade(ledger, g.project, role, j)) : [];
  const needsReview = recent.length === 2 && recent.every(j => j.grade === "failed" || j.grade === "unverified");
  const awaiting = !!role && (row.pending.length > 0 || recent.some(j => j.grade === "pending"));
  return { recent, needsReview, awaiting };
}

export function goalView(ledger: Ledger, g: Goal, now: number) {
  const row = state(ledger, g, now);
  const { recent, needsReview, awaiting } = outcomes(ledger, g, row);
  return { name: g.name, owner: g.owner, outcome: g.outcome, tasks: row.tasks, limit: g.maxTasksPerDay, recent, needsReview,
    held: g.suspended || g.expiresAt <= now || row.tasks + row.pending.length >= g.maxTasksPerDay || needsReview || awaiting,
    expiresAt: g.expiresAt };
}

export function goalTriggers(base: TriggerDeps, ledger: Ledger, goals: Goal[], enforcedFolder?: (project: string) => string | undefined) {
  const scoped = new Map<string, TriggerDeps>();
  for (const g of goals) {
    const clock = base.now ?? Date.now;
    scoped.set(g.trigger, {
      ...base,
      cfg() {
        const config = base.cfg();
        const def = config?.list.find(t => t.name === g.trigger);
        if (!config || !def || def.kind !== "github" || !def.maxAgeMs || def.maxAgeMs > DAY ||
            !def.events?.includes("ci_failed") || !("todo" in def.action) || def.action.todo.project !== g.project) return;
        return { ...config, list: [{ ...def, events: ["ci_failed"] }] };
      },
      async fileCi(project, brief, title, ci) {
        const now = clock();
        const role = g.specialist;
        const id = digest(brief);
        const held = { ok: false, text: "goal held" };
        if (project !== g.project || g.suspended || g.expiresAt <= now) return held;
        const folder = role && enforcedFolder?.(project);
        if (role && (ci.repo !== role.repo || ci.workflowId !== role.workflowId || !ci.head || !ci.expiresAt || ci.expiresAt <= now || !folder ||
            basename(folder) !== project || !accepted(ledger, folder, role) || headOf(folder) !== ci.head)) return held;
        const scope = role && digest(JSON.stringify([ci.repo, ci.workflowId, ci.head]));
        const attempt = { id, at: now, ...(scope ? { scope } : {}) };
        // Reserve before queueing. A crash during submission cannot make a retry spend another slot.
        const reserved = ledger.transaction(() => {
          const row = state(ledger, g, now);
          const matches = (x: z.infer<typeof receipt>) => x.id === id || (!!scope && x.scope === scope);
          if (row.accepted.some(matches)) return "duplicate";
          const { recent, needsReview, awaiting } = outcomes(ledger, g, row);
          if (needsReview && recent[0] && row.notified !== recent[0].todoId) {
            row.notified = recent[0].todoId;
            ledger.insertAttention({
              source: "engine", kind: "workspace_goal_outcome", key: key(g), project, folder: folder!, severity: "high",
              title: "Two CI tasks lack verified outcomes for " + project + ". Review their checks before another attempt.",
              facts: { latestTodo: recent[0].todoId },
            }, now);
            ledger.setMeta(key(g), row, now);
          }
          if (needsReview || awaiting || row.pending.some(matches) || row.tasks + row.pending.length >= g.maxTasksPerDay) return false;
          ledger.setMeta(key(g), { ...row, pending: [...row.pending, attempt] }, now);
          return true;
        });
        if (reserved === "duplicate") return { ok: true, text: "already queued" };
        if (!reserved) return held;
        const instructions = role ? "\nCI focus: " + role.workKind + ". Required policy checks: " + role.checks.join(", ") +
          ". The reported revision is " + ci.head + ". Do not rerun CI or publish." : "";
        const delivery = await base.fileTodo(project, brief + "\nOutcome check: " + g.outcome + instructions, title, role ? {
          trigger: g.trigger, workKind: role.workKind, binding: binding(g), head: ci.head!, expiresAt: Math.min(g.expiresAt, ci.expiresAt!),
        } : undefined);
        ledger.transaction(() => {
          const row = state(ledger, g, now);
          if (!row.pending.some(x => x.id === id)) return;
          row.pending = row.pending.filter(x => x.id !== id);
          row.failures = delivery.ok ? 0 : row.failures + 1;
          if (delivery.ok) {
            row.accepted.push(attempt);
            if (row.day === Math.floor(now / DAY)) row.tasks++;
            if (role && folder && ci.head && delivery.todoId) {
              row.recent = [{ todoId: delivery.todoId, folder: digest(folder), binding: binding(g), base: ci.head, run: ci.run },
                ...row.recent].slice(0, 2);
            }
          }
          ledger.setMeta(key(g), row, now);
          ledger.recordEvent("workspace_goal", { at: now, data: { project, trigger: g.trigger, accepted: delivery.ok,
            run: ci.run, ...(role ? { workKind: role.workKind, policyHash: role.policyHash, head: ci.head, todoId: delivery.todoId } : {}) } });
          if (row.failures === 2) ledger.insertAttention({
            source: "engine", kind: "workspace_goal", key: key(g), project, folder: ledger.folderNamed(project) ?? "",
            title: "CI tasks could not be queued for " + project + ". Check queue availability before redelivery.", severity: "high",
          }, now);
        });
        return delivery;
      },
    });
  }
  installCiChecks(ledger, (task, t, now) => {
    const g = goals.find(r => r.trigger === task.trigger);
    if (!g?.specialist || g.project !== t.project || g.suspended || g.expiresAt <= now || task.binding !== binding(g)) return false;
    const live = scoped.get(g.trigger)?.cfg();
    return !!live?.enabled && !!live.list[0]?.repos?.includes(g.specialist.repo) &&
      enforcedFolder?.(g.project) === t.folder && accepted(ledger, t.folder, g.specialist) && headOf(t.folder) === task.head;
  });
  return (trigger: string) => scoped.get(trigger) ?? base;
}
