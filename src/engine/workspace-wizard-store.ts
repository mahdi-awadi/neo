import { monitorIncidentRef } from "./incident-monitor-identity";
import { posix } from "node:path";
import { canonicalJson } from "./deploy-manifest";
import { z } from "zod";
import type { Ledger } from "./ledger";
import { findSecret } from "./secret-patterns";
import { workspaceSha256 } from "./main-workspace-file-access";
import {
  WIZARD_FLOWS, WIZARD_LIMITS, WIZARD_NAME, WIZARD_RUNNERS, WIZARD_STEPS,
  type WizardAnswers, type WizardField, type WizardFlow, type WizardProblem,
} from "./workspace-wizard-types";

const revision = z.number().int().nonnegative();
export const wizardId = z.uuid();
export const wizardHash = z.string().regex(/^[a-f0-9]{64}$/);
export const wizardProject = z.string().regex(/^[\w.-]{1,100}$/).refine(s => s !== "." && s !== ".." && !findSecret(s));
const flow = z.enum(WIZARD_FLOWS);
const scope = z.strictObject({ project: wizardProject, folder: z.string().max(4096), stamp: wizardHash });
const summary = z.strictObject({
  id: wizardId, project: wizardProject, flow, title: z.string().min(1).max(WIZARD_LIMITS.title),
  revision, updatedAt: revision, planId: z.number().int().positive().optional(),
});
const fact = z.strictObject({
  source: z.enum(["catalog", "repository", "registry", "ledger", "suggestion"]),
  topic: z.enum(["revision", "architecture", "environments", "health", "dependencies", "ci", "documents", "checks", "catalog"]),
  status: z.enum(["observed", "missing", "unknown"]),
  values: z.array(z.string().max(100)).max(32),
});
const fields = [...new Set(WIZARD_FLOWS.flatMap(kind => fieldsFor(kind)))] as [WizardField, ...WizardField[]];
const field = z.enum(fields);
const rawAnswers = z.partialRecord(field, z.string().max(WIZARD_LIMITS.criteria * (WIZARD_LIMITS.criterion + 1)));
const defaults = z.partialRecord(field, z.strictObject({ value: z.string().min(1).max(WIZARD_LIMITS.text), source: fact.shape.source }));
const evidence = z.strictObject({ facts: z.array(fact).max(16), defaults, fingerprint: wizardHash });
const artifact = z.strictObject({
  kind: z.enum(["prd", "adr", "diagram", "plan", "backlog", "catalog", "checks", "manifest", "runbook"]),
  path: z.string().max(250), action: z.enum(["create", "keep", "proposal"]),
  content: z.string().max(65_536).optional(), sha256: wizardHash.optional(),
}).refine(a => a.action === "keep" ? a.content === undefined && !!a.sha256 : a.content !== undefined &&
  a.sha256 === workspaceSha256(a.content));
const preview = z.strictObject({ hash: wizardHash, createsProject: z.boolean(), artifacts: z.array(artifact).min(1).max(12) });
const intent = z.strictObject({ hash: wizardHash, ownedDirectory: z.string().regex(/^\d+:\d+$/).optional(), initialized: scope.optional() });
const stored = z.strictObject({
  summary, root: z.string().max(4096), rootIdentity: z.string().regex(/^\d+:\d+$/), scope: scope.optional(),
  step: revision, answers: rawAnswers, evidence, preview: preview.optional(),
  portfolioRevision: revision.optional(), intent: intent.optional(), incident: monitorIncidentRef.optional(),
});
export type WizardState = z.infer<typeof stored>;
export type WizardEvidence = z.infer<typeof evidence>;

const common = { environment: z.literal("dev") };
const ref = { ...common, id: wizardId, revision };
export const wizardCommand = z.union([
  z.strictObject({ ...common, kind: z.literal("list") }),
  z.strictObject({ ...common, kind: z.literal("open"), id: wizardId }),
  z.strictObject({ ...common, kind: z.literal("start"), project: z.string().regex(WIZARD_NAME), flow: z.literal("new") }),
  z.strictObject({ ...common, kind: z.literal("start"), project: wizardProject, stamp: wizardHash,
    flow: z.enum(["import", "feature", "bug", "api", "security", "migration", "release"]) }),
  z.strictObject({ ...common, kind: z.literal("start"), project: wizardProject, stamp: wizardHash,
    flow: z.literal("bug"), incident: monitorIncidentRef }),
  z.strictObject({ ...ref, kind: z.literal("save"), step: revision, answers: rawAnswers }),
  z.strictObject({ ...ref, kind: z.enum(["rescan", "preview", "revise"]) }),
  z.strictObject({ ...ref, kind: z.literal("prepare"), hash: wizardHash }),
]);
export type WizardInput = z.infer<typeof wizardCommand>;

export function fieldsFor(flow: WizardFlow): WizardField[] {
  return WIZARD_STEPS[flow].flatMap(group => [...group]);
}

export class WizardConflict extends Error {
  constructor(readonly code: WizardProblem, readonly fields?: WizardField[]) { super(code); }
}

export function wizardCriteria(value?: string) {
  return value?.split("\n").map(line => line.trim()).filter(Boolean) ?? [];
}

export function normalizeWizardAnswers(flow: WizardFlow, answers: WizardAnswers, step: number) {
  if (step >= WIZARD_STEPS[flow].length) throw new WizardConflict("invalid");
  const applicable = new Set(fieldsFor(flow));
  const result: WizardAnswers = {};
  const invalid: WizardField[] = [];
  for (const [field, raw] of Object.entries(answers) as [WizardField, string][]) {
    const value = raw.trim();
    const single = field === "title" || field === "owner";
    const text = raw.replaceAll("\n", "");
    const criteria = wizardCriteria(value);
    const max = single ? WIZARD_LIMITS[field] : WIZARD_LIMITS.text;
    if (!applicable.has(field) || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) || findSecret(value) ||
        /[<>]|(?:[a-z][a-z0-9+.-]*:\/\/)|\bwww\.|\{\{|\}\}/i.test(value) || (single && raw.includes("\n")) ||
        (field === "acceptance" ? criteria.length > WIZARD_LIMITS.criteria || new Set(criteria).size !== criteria.length ||
          criteria.some(line => line.length > WIZARD_LIMITS.criterion) : value.length > max) ||
        (field === "runner" && value && !WIZARD_RUNNERS.some(runner => runner === value))) invalid.push(field);
    else if (value) result[field] = field === "acceptance" ? criteria.join("\n") : value;
  }
  if (invalid.length) throw new WizardConflict("invalid", invalid);
  return result;
}

const indexKey = "workspace:wizard:index:v1";
const draftKey = (id: string) => "workspace:wizard:draft:" + id;
export const WIZARD_CAPACITY = 128;
const binding = z.strictObject({ scope, root: stored.shape.root, rootIdentity: stored.shape.rootIdentity });
const indexRow = summary.extend({ binding: binding.optional() });
const archivedKey = "workspace:wizard:index-trimmed:v1";
const scopePrefix = (root: string) => "workspace:wizard:scope:" + wizardDigest(root) + ":";

export const wizardHistoryIsPartial = (ledger: Ledger) => !!ledger.getMeta(archivedKey);

export function readPreparedWizardBindings(ledger: Ledger, root: string, limit: number) {
  return ledger.listMetaWithPrefix(scopePrefix(root), limit).flatMap(value => {
    const row = binding.safeParse(value).data;
    return row && row.root === root ? [row] : [];
  });
}
const index = z.array(indexRow).max(WIZARD_CAPACITY).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
export const wizardDigest = (value: unknown) => workspaceSha256(canonicalJson(value ?? null));

export function readWizardIndex(ledger: Ledger): Array<z.infer<typeof indexRow>> {
  const saved = ledger.getMeta(indexKey, { strict: true });
  return saved ? index.parse(saved.value) : [];
}

export function readWizard(ledger: Pick<Ledger, "getMeta">, id: string): WizardState | undefined {
  const saved = ledger.getMeta(draftKey(id), { strict: true });
  if (!saved) return;
  const row = stored.parse(saved.value);
  if (row.summary.id !== id || row.incident && row.summary.flow !== "bug" || row.scope && row.scope.project !== row.summary.project ||
      row.intent?.initialized && row.intent.initialized.project !== row.summary.project) throw new WizardConflict("unsafe");
  return row;
}

/** Must run in the calling transaction, including intermediate prepare checkpoints. */
export function writeWizard(ledger: Ledger, row: WizardState, previous: number | undefined, event: string) {
  const current = readWizard(ledger, row.summary.id);
  if (current?.summary.revision !== previous) throw new WizardConflict("stale");
  const rows = readWizardIndex(ledger).filter(summary => summary.id !== row.summary.id);
  if (rows.length === WIZARD_CAPACITY) {
    const archived = rows.findLastIndex(summary => summary.planId !== undefined &&
      ["abandoned", "done"].includes(ledger.planById(summary.planId)?.status ?? ""));
    if (archived < 0) throw new WizardConflict("capacity");
    rows.splice(archived, 1);
    ledger.setMeta(archivedKey, true, row.summary.updatedAt);
  }
  const checked = stored.parse(row);
  const { summary } = checked;
  const bound = row.scope ?? row.intent?.initialized;
  const checkout = bound && { scope: bound, root: row.root, rootIdentity: row.rootIdentity };
  rows.push({ ...summary, ...(checkout ? { binding: checkout } : {}) });
  if (summary.planId && checkout) ledger.setMeta(scopePrefix(row.root) + row.summary.project, checkout, summary.updatedAt);
  rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  ledger.setMeta(draftKey(summary.id), checked, summary.updatedAt);
  ledger.setMeta(indexKey, rows, summary.updatedAt);
  ledger.recordEvent(event, { data: { id: summary.id, revision: summary.revision,
    ...(summary.planId ? { planId: summary.planId } : {}), ...(row.preview ? { hash: row.preview.hash } : {}) } });
}

const wizardPlanPath = /^plans\/neo-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.md$/;
export const isWizardPlanPath = (path: string) => wizardPlanPath.test(posix.normalize(path).replace(/^\/+/, ""));

const receiptSchema = z.strictObject({
  id: wizardId, planId: z.number().int().positive(), root: stored.shape.root, rootIdentity: stored.shape.rootIdentity,
  scope, path: z.string().regex(wizardPlanPath), sha256: wizardHash,
  review: wizardHash, head: wizardHash, version: revision, incident: monitorIncidentRef.optional(),
});
export type WizardPlanReceipt = z.infer<typeof receiptSchema>;
const receiptKey = (planId: number) => "workspace:wizard:plan:" + planId;

export function storedWizardPlan(ledger: Pick<Ledger, "getMeta">, planId: number) {
  try {
    const raw = ledger.getMeta(receiptKey(planId), { strict: true });
    if (!raw) return;
    const receipt = receiptSchema.parse(raw.value);
    return receipt.planId === planId ? receipt : null;
  } catch { return null; }
}

/** Delivery may advance the version of identical text through the existing plan sender. */
export function wizardDeliveryMatches(receipt: WizardPlanReceipt, plan: import("./ledger").PlanRow) {
  return plan.id === receipt.planId && plan.project === receipt.scope.project && plan.folder === receipt.scope.folder &&
    plan.path === receipt.path && plan.sha256 === receipt.sha256 && (plan.version === receipt.version ||
    plan.version > receipt.version && plan.sentSha256 === receipt.sha256 && plan.sentAt !== undefined &&
      plan.cardChatId !== undefined && plan.cardMessageId !== undefined);
}

export function storeWizardPlan(ledger: Ledger, value: WizardPlanReceipt, at: number) {
  if (storedWizardPlan(ledger, value.planId) !== undefined) throw new WizardConflict("exists");
  ledger.setMeta(receiptKey(value.planId), receiptSchema.parse(value), at);
}
