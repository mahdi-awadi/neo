// Copy to src/engine/workspace-wizard-types.ts. Shared with apps/web, no runtime server imports.
import type { PlanState } from "./plans";

export const WIZARD_FLOWS = ["new", "import", "feature", "bug", "api", "security", "migration", "release"] as const;
export type WizardFlow = typeof WIZARD_FLOWS[number];
export const WIZARD_PROFILES = {
  new: "feature", import: "chore", feature: "feature", bug: "bug", api: "contract",
  security: "bug", migration: "migration", release: "chore",
} as const;

// Ordered question groups. Save permits incomplete answers. Preview requires the applicable
// fields below, except ones supplied by evidence or editable defaults. Use explicit "none"
// for a consciously excluded integration, for instance. Never infer a successful test.
const delivery = ["implementation", "qa", "acceptance"] as const;
const discovery = [
  ["title", "idea", "owner"], ["requirements", "market", "scope"],
  ["architecture", "data", "security", "ux"], ["phases", "infrastructure", "integrations", "runner"],
  delivery, ["release", "operations", "rollback"],
] as const;
export const WIZARD_STEPS = {
  new: discovery,
  import: [["title", "idea", "owner"], ["architecture", "infrastructure", "integrations", "runner"],
    ["scope", "security", "phases"], delivery, ["operations", "rollback"]],
  feature: [["title", "owner", "requirements", "scope", "ux"], delivery],
  bug: [["title", "owner", "observed", "expected"], ["reproduction", "evidence"], delivery],
  api: [["title", "owner", "contract", "security"], ["failures", "rollback"], delivery],
  security: [["title", "owner", "finding", "evidence"], ["impact", "reproduction", "rollback"], delivery],
  migration: [["title", "owner", "source", "target"], ["preflight", "validation", "rollback"], delivery],
  release: [["title", "owner", "release", "evidence"], ["preflight", "operations", "rollback"], delivery],
} as const;
export type WizardField = typeof WIZARD_STEPS[WizardFlow][number][number];
export type WizardAnswers = Partial<Record<WizardField, string>>;
export const WIZARD_RUNNERS = ["bun", "npm", "pnpm", "pytest", "go", "cargo"] as const;
export const WIZARD_LIMITS = { title: 160, owner: 80, text: 800, criteria: 10, criterion: 300, bytes: 32768 } as const;
export const WIZARD_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export type WizardSource = "catalog" | "repository" | "registry" | "ledger" | "suggestion";
export type WizardTopic = "revision" | "architecture" | "environments" | "health" | "dependencies" | "ci" | "documents" | "checks" | "catalog";
export interface WizardFact {
  topic: WizardTopic;
  source: WizardSource;
  status: "observed" | "missing" | "unknown";
  values: string[]; // bounded safe identifiers, counts, hashes or document names only
}
export type WizardArtifactKind = "prd" | "adr" | "diagram" | "plan" | "backlog" | "catalog" | "checks" | "manifest" | "runbook";
export interface WizardArtifact {
  kind: WizardArtifactKind;
  path: string; // project-relative display only
  action: "create" | "keep" | "proposal"; // keep has NO content. proposal writes a sidecar only
  content?: string;
  sha256?: string;
}
export interface WizardSummary {
  id: string;
  project: string;
  flow: WizardFlow;
  title: string; // project as fallback
  revision: number;
  updatedAt: number; // Unix ms
  planId?: number; // present after preparation
}
export interface WizardIncidentRef { id: number; episode: string }
export interface WizardDraft extends WizardSummary {
  incident?: WizardIncidentRef;
  step: number; // zero based
  answers: WizardAnswers; // operator overrides ONLY, omit blank keys, acceptance = one criterion per line
  defaults: Partial<Record<WizardField, {value: string; source: WizardSource}>>;
  facts: WizardFact[];
  missing: WizardField[];
  preview?: { hash: string; createsProject: boolean; artifacts: WizardArtifact[] };
  plan?: {
    id: number; version: number; state: PlanState | "stale"; stamp?: PlanState; taskId: string; todoId?: number;
    canApprove: boolean; canDrop: boolean;
  };
}
export interface WizardIndex {
  targets: Array<{project: string; stamp: string}>;
  drafts: WizardSummary[]; // most recent first, includes prepared
  partial: boolean;
  incidents?: Array<WizardIncidentRef & { project: string; stamp: string; severity: "critical" | "high" | "normal" | "low"; failureAt: number }>;
}
type Existing = {project: string; stamp: string; flow: Exclude<WizardFlow, "new">};
type DraftRef = {id: string; revision: number};
export type WizardCommand = {environment: "dev"} & (
  | {kind: "list"}
  | {kind: "open"; id: string}
  | ({kind: "start"} & (Existing | {project: string; flow: "new"}))
  | {kind: "start"; project: string; stamp: string; flow: "bug"; incident: WizardIncidentRef}
  | ({kind: "save"; step: number; answers: WizardAnswers} & DraftRef)
  | ({kind: "rescan" | "preview" | "revise"} & DraftRef)
  | ({kind: "prepare"; hash: string} & DraftRef)
);
// POST /api/workspace/wizard. 200 list -> WizardIndex, every other kind -> WizardDraft.
// Approval/Drop are separate explicit taps at POST /api/card-action, never WizardCommands.
export type WizardProblem = "invalid" | "scope" | "exists" | "stale" | "incomplete" | "unsafe" | "capacity" | "unavailable";
export interface WizardError { error: WizardProblem; fields?: WizardField[] }
