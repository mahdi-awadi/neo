// Optional operator policy. A goal can only narrow one existing, signed GitHub CI trigger.
// No timer, provider selection, tool permissions, shell command or event text comes from this layer.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Ledger } from "./ledger";
import { findSecret } from "./secret-patterns";
import type { TriggerDeps } from "./triggers";

const name = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,99}$/).refine(v => !findSecret(v));
const text = z.string().trim().min(1).max(160).refine(v => !findSecret(v) && !/[\u0000-\u001f\u202a-\u202e]/u.test(v));
const goal = z.strictObject({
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
const receipt = z.strictObject({ id: z.string(), at: z.number().int() });
const stateSchema = z.strictObject({
  day: z.number().int(), tasks: z.number().int().nonnegative(), pending: z.array(receipt), accepted: z.array(receipt), failures: z.number().int().nonnegative(),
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
export function goalView(ledger: Ledger, g: Goal, now: number) {
  const row = state(ledger, g, now);
  return { name: g.name, owner: g.owner, outcome: g.outcome, tasks: row.tasks, limit: g.maxTasksPerDay,
    held: g.suspended || g.expiresAt <= now || row.tasks + row.pending.length >= g.maxTasksPerDay, expiresAt: g.expiresAt };
}

export function goalTriggers(base: TriggerDeps, ledger: Ledger, goals: Goal[]) {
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
      async fileTodo(project, brief, title) {
        const now = clock();
        const id = createHash("sha256").update(brief).digest("hex");
        // Count reservations before awaiting submission. An unconfirmed reservation after a crash
        // holds the slot until even the longest permitted replay window has closed.
        const reserved = ledger.transaction(() => {
          const row = state(ledger, g, now);
          if (row.accepted.some(x => x.id === id)) return "duplicate";
          if (project !== g.project || g.suspended || g.expiresAt <= now || row.pending.some(x => x.id === id) ||
              row.tasks + row.pending.length >= g.maxTasksPerDay) return false;
          ledger.setMeta(key(g), { ...row, pending: [...row.pending, { id, at: now }] }, now);
          return true;
        });
        if (reserved === "duplicate") return { ok: true, text: "already queued" };
        if (!reserved) return { ok: false, text: "goal held" };
        const delivery = await base.fileTodo(project, brief + "\nOutcome check: " + g.outcome, title);
        ledger.transaction(() => {
          const row = state(ledger, g, now);
          if (!row.pending.some(x => x.id === id)) return;
          row.pending = row.pending.filter(x => x.id !== id);
          row.failures = delivery.ok ? 0 : row.failures + 1;
          if (delivery.ok) {
            row.accepted.push({ id, at: now });
            if (row.day === Math.floor(now / DAY)) row.tasks++;
          }
          ledger.setMeta(key(g), row, now);
          ledger.recordEvent("workspace_goal", { at: now, data: { project, trigger: g.trigger, accepted: delivery.ok } });
          if (row.failures === 2) ledger.insertAttention({
            source: "engine", kind: "workspace_goal", key: key(g), project, folder: ledger.folderNamed(project) ?? "",
            title: "CI tasks could not be queued for " + project + ". Check queue availability before redelivery.", severity: "high",
          }, now);
        });
        return delivery;
      },
    });
  }
  return (trigger: string) => scoped.get(trigger) ?? base;
}
