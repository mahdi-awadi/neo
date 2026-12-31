import { monitorVerification } from "./incident-monitor-intake";
import { PortfolioConflict } from "./workspace-portfolio";
import { createEngineWorkspaceFiles } from "./main-workspace-file-access";
import { WIZARD_FILE_BYTES } from "./workspace-wizard-evidence";
import { wizardPlanAdmission, wizardScopeMatches } from "./workspace-wizard-admission";
import { isWizardPlanPath, readWizard, storedWizardPlan, type WizardPlanReceipt } from "./workspace-wizard-store";
/** Plan registry (ADR-0019, spec §10): find plan/spec files a run changed, register each one in the
 *  ledger, send each new version to the operator once, and move its status on operator taps and on
 *  deterministic facts. Plain code over git and the filesystem — no AI. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import type { AnswerBy, Cause, DecisionRow, Ledger, PlanGate, PlanRow, PlanStatus } from "./ledger";
import { PAGE_MAX } from "./ledger";
import { git as defaultGit } from "./dispatch-report";
import { faults } from "./fault";
import { requestStop } from "./run-stop";
import type { Actor } from "./tool-control";
import type { Trace } from "./trace";
import type { TodoQueue } from "./todo-queue";
import type { Registry } from "./registry";
import { finishedUnit, isSpec, judgeExecute, planProgress, planSteps, specRefs, verdictText, type Progress, readPlanText, type PlanFileFacts } from "./plan-execute";
import { classifyPlan } from "./plan-gate";
import { reviewQuestion } from "./plan-review";
import { translator } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { impliedKinds } from "./verify-profile";
import { type ResolvedPolicy } from "./verify-policy";

/** Spec default for config `plans.paths`. */
export const DEFAULT_PLAN_PATHS: string[] = ["docs/**/plans/**/*.md", "docs/**/specs/**/*.md", "specs/**/*.md", "plans/**/*.md"];

export type { GitRunner } from "./git-read";
import type { GitRunner } from "./git-read";

/** Plan files under `globs` (relative to `folder`) changed since `sinceSha` (committed), or modified
 *  or untracked in the working tree; deleted files are never listed. `folder` may be a subfolder of
 *  its repo: paths are relative to it and only files under it count. No `sinceSha` → working-tree
 *  changes only. `[]` when `folder` is not a repo; a git failure inside a repo is logged. Never throws. */
export function changedPlanFiles(folder: string, sinceSha: string | undefined, globs: string[], git: GitRunner = defaultGit): string[] {
  try {
    // The folder's place in its repo; undefined = not a repo (or git missing) — nothing to detect, quietly.
    const prefixOut = git(folder, ["rev-parse", "--show-prefix"]);
    if (prefixOut === undefined) return [];
    const prefix = prefixOut.trim();
    const failed = (what: string) => console.warn(`[plans] git ${what} failed in ${folder} — plan detection is partial`);
    // Git reads only the plan globs (relative to `folder`), so a big repo's walk stays small; the
    // Bun.Glob filter below stays the rule.
    const pathspecs = globs.map((g) => `:(glob)${g}`);
    const found = new Set<string>();
    if (sinceSha) {
      // -z: NUL-separated and never quoted (non-ASCII names); --relative: paths from `folder`, only
      // under it; --diff-filter=d: no deletions.
      const diff = git(folder, ["diff", "--name-only", "-z", "--relative", "--diff-filter=d", `${sinceSha}..HEAD`, "--", ...pathspecs]);
      if (diff === undefined) failed("diff");
      for (const p of (diff ?? "").split("\0")) if (p) found.add(p);
    }
    // Porcelain paths are relative to the repo root (the pathspecs keep them under `folder`); rename
    // entries carry the old path as a second field.
    const status = git(folder, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ...pathspecs]);
    if (status === undefined) failed("status");
    const parts = (status ?? "").split("\0");
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i]!;
      if (e.length < 4) continue;
      if (e[0] === "R" || e[0] === "C") i++; // skip the rename source
      const path = e.slice(3);
      if (!path.startsWith(prefix)) continue;
      const rel = path.slice(prefix.length);
      if (e[0] === "D" || e[1] === "D") found.delete(rel);
      else found.add(rel);
    }
    const matchers = globs.map((g) => new Bun.Glob(g));
    return [...found].filter((p) => matchers.some((m) => m.match(p))).sort();
  } catch {
    return [];
  }
}

/** Checkbox steps (`- [ ]`, `- [x]`, also `*`/`+` bullets, indented) outside ``` fences. */
export function countSteps(md: string): { total: number; done: number } {
  const steps = planSteps(md);
  return { total: steps.length, done: steps.filter((s) => s.done).length };
}

/** First `# ` heading outside fences, else the file name. */
function planTitle(md: string, path: string): string {
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const m = /^# +(.+?)\s*#*\s*$/.exec(line);
      if (m) return m[1]!;
    }
  }
  return basename(path);
}

/** Upsert the plan by (folder, path). Its `sha256` is the `reviewHash`, so `isNewVersion` = a new row
 *  or changed text; ticking checkboxes only updates the step count. A new version resets status to
 *  draft only from draft/sent; an approved/executing/done plan that is edited keeps its status while
 *  sha, title and steps update. */
export function registerPlan(
  ledger: Ledger,
  p: { project: string; folder: string; path: string; content: string; cause?: Cause; orderId?: string; gate?: PlanGate },
): { plan: PlanRow; isNewVersion: boolean } {
  const sha256 = reviewHash(p.content);
  const prev = ledger.planByPath(p.folder, p.path);
  const isNewVersion = !prev || prev.sha256 !== sha256;
  const steps = countSteps(p.content);
  const base = { project: p.project, folder: p.folder, path: p.path, title: planTitle(p.content, p.path), sha256, stepsTotal: steps.total, stepsDone: steps.done };
  if (prev && !isNewVersion) {
    // Same text: only progress (ticked steps) can have moved, and a gate a pre-ADR-0036 row lacked.
    const gate = prev.gate ?? p.gate;
    if (prev.stepsDone === steps.done && prev.stepsTotal === steps.total && gate === prev.gate) return { plan: prev, isNewVersion: false };
    return { plan: ledger.upsertPlan({ ...prev, stepsTotal: steps.total, stepsDone: steps.done, ...(gate ? { gate } : {}) }), isNewVersion: false };
  }
  const status = !prev || prev.status === "draft" || prev.status === "sent" ? "draft" : prev.status;
  const plan = ledger.upsertPlan({
    ...base,
    status,
    threadId: p.cause?.threadId ?? prev?.threadId,
    orderId: p.orderId ?? prev?.orderId,
    todoId: prev?.todoId,
    decisionId: prev?.decisionId,
    createdAt: prev?.createdAt,
    sentAt: prev?.sentAt,
    sentSha256: prev?.sentSha256,
    gate: p.gate ?? prev?.gate,
    heldAt: prev?.heldAt,
    doneSha: prev?.doneSha,
    cardChatId: prev?.cardChatId,
    cardMessageId: prev?.cardMessageId,
  });
  return { plan, isNewVersion };
}

// ── Send, buttons, lifecycle (Task 2.2) ──────────────────────────────────────────────────────

/** Config `plans` (docs/CONFIG.md). */
export interface PlansCfg {
  /** Globs, relative to a project folder, that a plan or spec lives under. */
  paths: string[];
  /** Send each new plan version to the operator. Off → plans are still registered (`/plans`). */
  send: boolean;
  /** A plan file bigger than this is skipped: never read, registered or sent. */
  maxBytes: number;
  /** The brief an Execute tap queues; `{path}` is the plan's path in its project. */
  executeBrief: string;
  /** At most this many cards per run end (a merge or pull can bring many plans); the rest wait in `/plans`. */
  maxPerRun: number;
  /** Regex sources (case-insensitive) for steps a worker must not do alone. A plan whose only
   *  unticked steps match is done for Execute (ADR-0034). */
  gatedStepPatterns: string[];
  /** A live session that ticked a plan within this many minutes is executing it (ADR-0034). */
  activeWindowMinutes: number;
  /** While a worker runs, a revision of a plan that waits for approval goes out at most once per this many minutes. */
  reviseMinIntervalMinutes: number;
  /** When a plan is big and waits for the operator's approval (ADR-0036). */
  approval: PlanApprovalCfg;
}

/** Config `plans.approval` (ADR-0036): a plan with more tasks or steps than these, or a line matching
 *  one of `patterns` (case-insensitive regex sources), waits for Approve & build. */
export interface PlanApprovalCfg {
  maxTasks: number;
  maxSteps: number;
  patterns: string[];
}

export const DEFAULT_PLANS_CFG: PlansCfg = {
  paths: DEFAULT_PLAN_PATHS,
  send: true,
  maxBytes: 1_000_000,
  executeBrief: "Execute the plan at {path} task by task. Tick each step's checkbox in the file when it is done.",
  maxPerRun: 3,
  gatedStepPatterns: [
    "\\bpush(es|ed|ing)?\\b",
    "\\bdeploy",
    "\\brestart",
    "\\breload",
    "\\bpublish",
    "\\bask (the )?operator\\b",
    "\\boperator('s)? (approval|permission|decision|sign-off)\\b",
    "\\(operator\\)",
  ],
  activeWindowMinutes: 30,
  reviseMinIntervalMinutes: 5,
  approval: {
    maxTasks: 4,
    maxSteps: 20,
    patterns: [
      "\\bmigrat(e|es|ed|ion|ions)\\b",
      "\\b(auth|authentication|authorization|login|passwords?|permissions?)\\b",
      "\\b(payments?|finance|financial|money|wallets?|invoices?|refunds?|billing|balances?)\\b",
      "\\b(deploy|deployment|production)\\b",
      "\\b(delete|deletes|deletion|purge|truncate|drop (table|column|database))\\b",
    ],
  },
};

/** Config `plans` from config.json: each well-typed field is kept, anything else is the default. */
export function readPlansCfg(raw: unknown): PlansCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const positive = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : d);
  const d = DEFAULT_PLANS_CFG;
  return {
    // Globs are also git pathspecs (`:(glob)`), which have no `{a,b}` alternation.
    paths: Array.isArray(r.paths) && r.paths.length > 0 && r.paths.every((p) => typeof p === "string" && p.length > 0 && !/[{}]/.test(p)) ? (r.paths as string[]) : d.paths,
    send: typeof r.send === "boolean" ? r.send : d.send,
    maxBytes: positive(r.maxBytes, d.maxBytes),
    executeBrief: typeof r.executeBrief === "string" && r.executeBrief.trim() ? r.executeBrief : d.executeBrief,
    maxPerRun: positive(r.maxPerRun, d.maxPerRun),
    gatedStepPatterns: regexList(r.gatedStepPatterns) ?? d.gatedStepPatterns,
    activeWindowMinutes: positive(r.activeWindowMinutes, d.activeWindowMinutes),
    reviseMinIntervalMinutes: positive(r.reviseMinIntervalMinutes, d.reviseMinIntervalMinutes),
    approval: readApproval(r.approval, d.approval, positive),
  };
}

/** Config `plans.approval`: each well-typed field is kept, anything else is the default. */
function readApproval(raw: unknown, d: PlanApprovalCfg, positive: (v: unknown, d: number) => number): PlanApprovalCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { maxTasks: positive(r.maxTasks, d.maxTasks), maxSteps: positive(r.maxSteps, d.maxSteps), patterns: regexList(r.patterns) ?? d.patterns };
}

/** A list of valid regex sources, else undefined (one bad entry keeps the whole default). */
function regexList(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || !v.every((p) => typeof p === "string" && p.length > 0)) return undefined;
  try {
    for (const p of v as string[]) new RegExp(p, "i");
    return v as string[];
  } catch {
    return undefined;
  }
}

/** What the operator can do with a plan — the ONE definition of each button (ADR-0036); Telegram, the
 *  console and the API all take these:
 *  - `approve` — **Approve & build**: a worker held on the plan resumes and builds it; with none held
 *    it is an Execute (ADR-0034: judged, queued once).
 *  - `changes` — the operator's next message goes back to the worker that wrote it.
 *  - `stop` — a small plan the worker is building: drop it and stop the project's live session.
 *  - `done` — mark a building plan finished.  `drop` — abandon it.
 *  - `execute` — Approve & build's engine verb, kept for old cards and the API; no card shows it.
 *  - `anyway` — Run anyway: an Execute that skips only the done check, offered on a "done" reply.
 *  - `after` — Run after it: an Execute that skips only the busy check; the todo queue runs it behind
 *    the work that holds the design. Offered on a "busy" reply. */
export type PlanAction = "approve" | "changes" | "execute" | "anyway" | "after" | "stop" | "done" | "drop" | "dismiss" | "adopt" | "review";

/** The button label of each action. The console's English catalogue (`threads.planAction`) has the
 *  same labels (a test keeps them equal). */
export const PLAN_LABELS: Record<PlanAction, string> = {
  approve: "Approve & build",
  changes: "Changes",
  execute: "Execute",
  anyway: "Run anyway",
  after: "Run after it",
  stop: "Stop",
  done: "Done",
  drop: "Cancel plan",
  dismiss: "Dismiss candidate",
  adopt: "Adopt version",
  review: "Request new review",
};

/** Where a plan is, as the operator sees it (ADR-0036): `awaiting` = sent and waiting for Approve &
 *  build; `info` = a small plan sent for information while the worker builds it. */
export type PlanState = "draft" | "awaiting" | "info" | "approved" | "building" | "done" | "dropped" | "candidate" | "dismissed" |
  "verification-blocked" | "reconciliation" | "reconciliation-blocked";

function settledExecution(plan: Pick<PlanRow, "status">): boolean {
  return plan.status === "implemented" || plan.status === "verification-blocked" ||
    plan.status === "reconciliation" || plan.status === "reconciliation-blocked";
}

/** A row without a gate (sent before ADR-0036) waits for the operator, as it did. */
export function planState(p: Pick<PlanRow, "status" | "gate" | "source">): PlanState {
  if (p.source === "external") return p.status === "abandoned" ? "dismissed" : "candidate";
  switch (p.status) {
    case "draft":
      return "draft";
    case "sent":
      return p.gate === "info" ? "info" : "awaiting";
    case "approved":
      return "approved";
    case "executing":
      return "building";
    case "done":
    case "implemented":
      return "done";
    case "verification-blocked":
    case "reconciliation":
    case "reconciliation-blocked":
      return p.status;
    case "abandoned":
      return "dropped";
  }
}

/** The buttons a plan offers, in card order. A finished plan offers none. */
export function planActions(p: Pick<PlanRow, "status" | "gate" | "source">): PlanAction[] {
  switch (planState(p)) {
    case "candidate": return ["adopt", "dismiss"];
    case "draft":
    case "approved":
      return ["approve", "drop"];
    case "awaiting":
      return ["approve", "changes", "drop"];
    case "info":
      return ["stop"];
    case "building":
      return ["done", "drop"];
    default:
      return [];
  }
}

export function isPlanAction(s: string): s is PlanAction {
  return Object.hasOwn(PLAN_LABELS, s);
}

/** One card as a frontend draws it: the caption and the buttons (`plan:<id>:<version>:<action>`). */
export interface PlanCard {
  planId: number;
  version: number;
  caption: string;
  actions: PlanAction[];
  /** The plan's state when the card was drawn: the buttons carry it, so a press on a card drawn for an older
   *  state is judged against the plan's state now (ADR-0102). */
  state: PlanState;
}

/** The frontend half of a send: post the file (`path` is absolute) as one card for content version
 *  `rec.version` (its taps carry it, so an older card cannot act on newer content). Returns where it
 *  landed; undefined = not posted. */
export type PostPlan = (
  rec: { planId: number; project: string; folder: string; status: PlanStatus; version: number; actions: PlanAction[]; state: PlanState },
  path: string,
  caption: string,
  reviewedContent: string,
) => Promise<{ chatId: number; messageId: number } | undefined>;

/** The frontend half of a state change (ADR-0036): redraw a posted card in place — its caption and
 *  buttons. True when the message was edited. */
export type EditPlanCard = (at: { chatId: number; messageId: number }, card: PlanCard) => Promise<boolean>;

/** Semantic discovery for an engine-confined repository; supplied facts never fall back to host Git. */
export interface PlanChangeFacts {
  head(folder: string): string | undefined;
  list(folder: string, globs: readonly string[]): readonly string[];
  changed(folder: string, sinceSha: string | undefined, globs: readonly string[]): Promise<readonly string[]>;
}

export interface PlanDeps {
  changeFacts?: PlanChangeFacts;
  verifyCfg?: VerifyCfg;
  workRoot?: string;
  ledger: Ledger;
  cfg: PlansCfg;
  /** Engine-confined text reader; absence preserves canonical filesystem behavior. */
  readPlan?: (folder: string, path: string, maxBytes: number) => string | undefined;
  /** Trusted metadata for Execute selection/recent ticks; never host-fallback on failure. */
  planFileFacts?: PlanFileFacts;
  /** Absent (the customer path, a test) → plans are registered, never sent. */
  postPlan?: PostPlan;
  /** Absent → cards are not redrawn (the console still reads the ledger). */
  editPlan?: EditPlanCard;
  trace?: Trace;
  git?: GitRunner;
  /** For Execute (ADR-0008): the todo it queues runs through the project's queue. */
  todo?: TodoQueue;
  /** For Execute (ADR-0034): live sessions that may already be executing the plan; Stop interrupts one. */
  registry?: Registry;
}

/** The plan deps of a run's deps (pipeline or dispatch): one place, so both build them alike. */
export function planDepsFrom(d: { ledger: Ledger; workRoot?: string; cfg?: PlansCfg | { workRoot: string; verify?: VerifyCfg }; postPlan?: PostPlan; editPlan?: EditPlanCard; trace?: Trace; todo?: TodoQueue; registry?: Registry; git?: GitRunner; readPlan?: PlanDeps["readPlan"]; planFileFacts?: PlanFileFacts; changeFacts?: PlanChangeFacts; verifyCfg?: VerifyCfg }, cfg: PlansCfg | undefined): PlanDeps {
  return { ledger: d.ledger, workRoot: d.workRoot ?? (d.cfg && "workRoot" in d.cfg ? d.cfg.workRoot : undefined), cfg: cfg ?? DEFAULT_PLANS_CFG, postPlan: d.postPlan, editPlan: d.editPlan, trace: d.trace, todo: d.todo, registry: d.registry, git: d.git, readPlan: d.readPlan, planFileFacts: d.planFileFacts, changeFacts: d.changeFacts,
    verifyCfg: d.verifyCfg ?? (d.cfg && "verify" in d.cfg ? d.cfg.verify : undefined) };
}

/** One run: where it ran, the HEAD it started from, the operator message it answers. */
export interface PlanRun {
  project: string;
  folder: string;
  startSha?: string;
  cause?: Cause;
  orderId?: string;
  /** The chat the run reports to — the decision's raising chat (a reply resumes there). */
  chatId: number;
  /** The size guard moved this run to big (ADR-0072): each new plan version waits for the operator,
   *  whatever its text says. */
  forceApproval?: boolean;
}

/** The folder's HEAD sha (a run records it at start), or undefined (not a repo, no commit yet). */
export function headSha(folder: string, git: GitRunner = defaultGit): string | undefined {
  return git(folder, ["rev-parse", "HEAD"])?.trim() || undefined;
}

/** `📄 plan · gold · Fare list port · v2 · thread m4g2` — the version only from the second; `more`
 *  names the plans this run end held back (`· +2 more: /plans`). */
export function planCaption(p: Pick<PlanRow, "project" | "title">, version: number, ref?: string, more = 0): string {
  return `📄 plan · ${p.project} · ${p.title}${version > 1 ? ` · v${version}` : ""}${ref ? ` · thread ${ref}` : ""}${more > 0 ? ` · +${more} more: /plans` : ""}`;
}

/** Exact bytes recorded for provenance and version admission. */
export function exactPlanHash(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Historical review identity, which ignores checkbox progress. */
export function reviewHash(md: string): string {
  return createHash("sha256").update(md.replace(/^(\s*[-*+]\s+\[)[ xX](\])/gm, "$1 $2")).digest("hex");
}

/** The plan's text, or undefined when it is gone, not a file, or over `maxBytes` (logged). */
export function readPlan(folder: string, path: string, maxBytes: number): string | undefined {
  const abs = join(folder, path);
  try {
    const root = realpathSync(folder);
    const target = realpathSync(abs);
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || target !== resolve(root, path)) return undefined;
    const st = statSync(target);
    if (!st.isFile()) return undefined;
    if (st.size > maxBytes) {
      console.warn(`[plans] ${abs} is ${st.size} bytes, over plans.maxBytes (${maxBytes}) — not registered or sent`);
      return undefined;
    }
    const bytes = readFileSync(target);
    if (bytes.length > maxBytes) return undefined;
    const text = bytes.toString("utf8");
    return Buffer.from(text).equals(bytes) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the engine recorded this plan done from its file alone (ADR-0035): done, yet it never
 *  reached the operator and no Execute ran it. Only this kind of done reopens when its file changes. */
function seenDone(plan: PlanRow): boolean {
  return plan.status === "done" && plan.version === 0 && plan.todoId === undefined;
}

/** A version's gate (ADR-0036): big → `approval`, else `info`. A plan that names a spec the operator
 *  already approved is `info` — one approval covers the design unit (ADR-0034 rule 4). */
function gateOf(deps: PlanDeps, folder: string, path: string, content: string): PlanGate {
  if (!classifyPlan(content, deps.cfg).big) return "info";
  const approved = (p: string) => {
    const row = deps.ledger.planByPath(folder, p);
    return !!row && (row.status === "approved" || row.status === "executing" || row.status === "done") &&
      exactPlanApproval(deps, row, row.version) !== undefined;
  };
  return !isSpec(path) && specRefs(content).some(approved) ? "info" : "approval";
}

/** What `register` did: the row, the unit's progress when it is finished, and whether the plan's
 *  state changed so its card must be redrawn. */
interface Registered {
  plan: PlanRow;
  finished?: Progress;
  changed?: boolean;
}

/** Reserved paths can exist before a prepare transaction commits. Observe only a committed receipt. */
function mayObservePlan(deps: PlanDeps, folder: string, path: string, content: string) {
  if (!isWizardPlanPath(path)) return true;
  const previous = deps.ledger.planByPath(folder, path);
  const receipt = previous && storedWizardPlan(deps.ledger, previous.id);
  return !!receipt && receipt.scope.folder === folder && receipt.path === path && receipt.sha256 === reviewHash(content);
}

/** Discovery can establish the bytes present, never the identity of their writer. */
function discoverPlan(deps: PlanDeps, run: PlanRun, path: string, content: string, renew = false): Registered {
  const previous = deps.ledger.planByPath(run.folder, path);
  const exactSha256 = exactPlanHash(content);
  if (!renew && previous?.exactSha256 === exactSha256) {
    return previous.source === "neo" && !settledExecution(previous) ? register(deps, run, path, content) : { plan: previous };
  }
  if (previous?.heldAt !== undefined) return { plan: previous };
  const observed = previous && deps.ledger.getMeta(reconciledBytesKey(previous))?.value;
  if (previous && !previous.exactSha256 && previous.sha256 === reviewHash(content) &&
      (previous.status === "approved" || previous.status === "executing" || previous.status === "done" ||
        previous.status === "abandoned" || (settledExecution(previous) && (typeof observed !== "string" || observed === exactSha256)) ||
        storedWizardPlan(deps.ledger, previous.id))) {
    return { plan: previous };
  }
  return deps.ledger.transaction(() => {
    if (previous) deps.ledger.setMeta(`plan-history:${previous.id}:${previous.version}:${previous.exactSha256 ?? previous.sha256}`, previous, Date.now());
    const steps = countSteps(content);
    const plan = deps.ledger.upsertPlan({
      project: run.project, folder: run.folder, path, title: planTitle(content, path),
      sha256: reviewHash(content), exactSha256, source: "external", status: "draft",
      stepsTotal: steps.total, stepsDone: steps.done, threadId: run.cause?.threadId ?? previous?.threadId,
      orderId: run.orderId ?? previous?.orderId,
      version: previous ? previous.version + 1 : 0,
      cardChatId: previous?.cardChatId, cardMessageId: previous?.cardMessageId,
    });
    deps.ledger.recordEvent("plan_candidate_discovered", { folder: run.folder, data: {
      planId: plan.id, path, exactSha256, previous: previous && {
        sha256: previous.sha256, version: previous.version, decisionId: previous.decisionId, status: previous.status,
      },
    } });
    if (previous?.decisionId && deps.ledger.decisionById(previous.decisionId)?.status === "open") {
      deps.ledger.supersedeDecision(previous.decisionId, "plan file changed outside a verified write", Date.now());
    }
    return { plan, changed: true };
  });
}

/** Register the file. A new version gets its gate (ADR-0036). A plan the operator never received is
 *  judged by its file (ADR-0035): finished → recorded done and never sent; a recorded-done one that
 *  has work again → draft, sent as usual. A plan the operator has (sent, approved, building) whose
 *  file is finished becomes done at the commit it was seen at (ADR-0036). */
function register(deps: PlanDeps, run: PlanRun, path: string, content: string, verifiedWrite = false): Registered {
  const { ledger } = deps;
  const prev = ledger.planByPath(run.folder, path);
  if (verifiedWrite && prev && settledExecution(prev) && prev.exactSha256 !== exactPlanHash(content)) {
    ledger.setMeta(`plan-history:${prev.id}:${prev.version}:${prev.exactSha256 ?? prev.sha256}`, prev, Date.now());
    const steps = countSteps(content);
    return { plan: ledger.upsertPlan({
      ...prev, title: planTitle(content, path), sha256: reviewHash(content), status: "draft", gate: "approval",
      stepsTotal: steps.total, stepsDone: steps.done, orderId: run.orderId,
      threadId: run.cause?.threadId ?? prev.threadId, todoId: undefined, decisionId: undefined,
      heldAt: undefined, doneSha: undefined, sentSha256: undefined,
    }), changed: true };
  }
  const fresh = !prev || prev.sha256 !== reviewHash(content) || !prev.gate;
  const gate = fresh ? (run.forceApproval ? "approval" : gateOf(deps, run.folder, path, content)) : prev.gate;
  const renewed = verifiedWrite && prev && gate === "approval" && prev.sha256 !== reviewHash(content) &&
    (prev.status === "executing" || prev.status === "approved");
  let { plan } = registerPlan(ledger, { project: run.project, folder: run.folder, path, content, cause: run.cause, orderId: run.orderId, gate });
  if (renewed) {
    ledger.setMeta(`plan-history:${prev.id}:${prev.version}:${prev.exactSha256 ?? prev.sha256}`, prev, Date.now());
    return { plan: ledger.upsertPlan({ ...plan, status: "draft", gate, todoId: undefined }), changed: true };
  }
  // Revised into a small plan: nobody waits on it any more.
  if (plan.heldAt !== undefined && plan.gate === "info") plan = ledger.upsertPlan({ ...plan, heldAt: undefined });
  const unsentDraft = plan.status === "draft" && plan.version === 0;
  const finished = plan.status === "abandoned" || (plan.status === "done" && !seenDone(plan)) ? undefined : finishedUnit(deps.cfg, run.folder, path, content, deps.git, deps.readPlan, deps.changeFacts ? (folder, globs) => deps.changeFacts!.list(folder, globs) : undefined);
  if (unsentDraft || seenDone(plan)) {
    if (!finished) return { plan: plan.status === "done" ? ledger.upsertPlan({ ...plan, status: "draft" }) : plan };
    if (!unsentDraft) return { plan, finished };
    const data = { project: plan.project, planId: plan.id, path, done: finished.done, total: finished.total, gated: finished.gated };
    ledger.recordEvent("plan_seen_done", { folder: run.folder, orderId: run.orderId, cause: run.cause, data });
    console.log(`[plans] ${join(run.folder, path)} first seen finished (${finished.done}/${finished.total}) — recorded done, not sent`);
    return { plan: ledger.upsertPlan({ ...plan, status: "done" }), finished };
  }
  if (!finished || plan.status === "done") return { plan };
  const doneSha = (deps.changeFacts ? deps.changeFacts.head(run.folder) : headSha(run.folder, deps.git))?.slice(0, 7);
  const done = ledger.upsertPlan({ ...plan, status: "done", ...(doneSha ? { doneSha } : {}) });
  ledger.recordEvent("plan_done", { folder: run.folder, orderId: run.orderId, cause: run.cause, data: { project: plan.project, planId: plan.id, path, commit: doneSha } });
  answerCard(deps, done, "done");
  return { plan: done, finished, changed: true };
}

/** Whether a send of this version would post a card (it is not finished, not being built, and not already sent). */
function unsent(deps: PlanDeps, plan: PlanRow): boolean {
  return !!deps.postPlan && deps.cfg.send && !settledExecution(plan) && plan.status !== "done" && plan.status !== "abandoned" &&
    plan.status !== "executing" && (plan.sentSha256 !== plan.sha256 || plan.exactSha256 !== planReviewedDigest(deps.ledger, plan));
}

/** Content versions being posted right now, `<folder>\0<path>\0<sha256>`. Run ends overlap (a turn
 *  end, the runner's final turn end and the run end fire together) and a worker's `send_file` can
 *  land meanwhile: the first claims the version, the others see it as sent. One daemon, one set. */
const posting = new Set<string>();

/** Posts in flight per plan id (ADR-0088): a write while the card is still uploading is deferred,
 *  never a second file. */
const inflightPosts = new Map<number, Promise<unknown>>();

/** Track `p` as the plan's in-flight post (the first claim stands); cleared when it settles. */
function trackPost<T>(planId: number, p: Promise<T>): Promise<T> {
  if (!inflightPosts.has(planId)) inflightPosts.set(planId, p);
  const mine = inflightPosts.get(planId) === p;
  const clear = () => {
    if (mine && inflightPosts.get(planId) === p) inflightPosts.delete(planId);
  };
  p.then(clear, clear);
  return p;
}

/** What became of one send: `sent`; `already` (this version reached the operator, or is being
 *  posted now); `failed` (the post did not land — the next run end retries); `off` (nothing to post
 *  to, sending is off, or the plan is finished). */
type SendOutcome = "sent" | "already" | "failed" | "off";

/** Send this content version unless it already went out. The card is posted first; only a posted
 *  card opens its tracked decision (so a failed post leaves nothing open, and the next run end
 *  tries again), closes the previous version's decision and becomes a `plan` line of its thread.
 *  A done or dropped plan is never sent again. */
async function sendPlan(deps: PlanDeps, plan: PlanRow, run: PlanRun, more = 0): Promise<SendOutcome> {
  if (!deps.postPlan || !deps.cfg.send || plan.status === "done" || plan.status === "abandoned") return "off";
  // A design spec edited after the run's plan is already building gets no card of its own (the plan covers it).
  if (plan.orderId && /(^|\/)specs\//.test(plan.path) && deps.ledger.listPlans(plan.project, PAGE_MAX).some((o) => o.id !== plan.id && o.orderId === plan.orderId && /(^|\/)plans\//.test(o.path) && (o.status === "executing" || o.status === "approved" || o.status === "done"))) return "off";
  const key = `${plan.folder}\0${plan.path}\0${plan.exactSha256 ?? plan.sha256}`;
  if (!unsent(deps, plan) || posting.has(key)) return "already";
  posting.add(key);
  try {
    return await trackPost(plan.id, postVersion(deps, plan, run, deps.postPlan, more));
  } finally {
    posting.delete(key);
  }
}

const tEn = translator(EN);

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** An observation of landed bytes is separate from the version the operator received. */
const reconciledBytesKey = (plan: Pick<PlanRow, "id" | "version">): string => `plan-execution-bytes:${plan.id}:${plan.version}`;

/** Reconcile only cards owned by this settled order. A file's progress and its review hash
 * cannot prove execution, and the ledger's author link alone does not distinguish design
 * work from implementation. Before an observe verdict, return the affected IDs to block
 * stale actions without changing the card. This path never records approval or creates work. */
export async function reconcilePlanExecutions(deps: PlanDeps, folder: string, orderId: string): Promise<Set<number> | undefined> {
  const { ledger } = deps;
  const facts = ledger.orderFacts(orderId);
  const { baseSha, headSha: head, verdict } = facts;
  if (!baseSha || !head || baseSha === head || !FULL_COMMIT.test(baseSha) || !FULL_COMMIT.test(head)) return;
  const awaitingVerdict = facts.verifyMode === "observe" && verdict === undefined;
  if (!awaitingVerdict && verdict !== "ready" && verdict !== "blocked" && verdict !== "failed") return;
  const todo = facts.todoId === undefined ? undefined : ledger.todoById(facts.todoId);
  if (!todo || todo.createdBy === "customer" || todo.orderId !== orderId || todo.folder !== folder || todo.status !== "done" ||
      todo.endedAt === undefined || ledger.todoHasContinuation(todo.id)) return;
  const rows = ledger.plansForAuthor(folder, orderId).filter(row => row.project === todo.project);
  const pending = rows.filter(row => (row.status === "draft" || row.status === "sent") &&
    row.heldAt === undefined && row.todoId === undefined && row.source !== "external" && !isWizardPlanPath(row.path));
  if (!pending.length || ledger.mainWorkspaceForTodo(todo.id) || ledger.mainWorkspaceAtPath(folder) || deps.changeFacts || deps.readPlan) return;

  const verification = facts.verificationId === undefined ? undefined : ledger.verificationById(facts.verificationId);
  const boundCheck = verification?.orderId === orderId && verification.todoId === todo.id &&
    verification.folder === folder && verification.project === todo.project && verification.headSha === head;
  const passed = verdict === "ready" && boundCheck && verification.result === "pass";
  const blocked = verdict !== "ready" && ((boundCheck && verification.result !== "pass") ||
    (facts.claim?.status === "blocked" && facts.claim.ref?.commit === head));
  if (!awaitingVerdict && !passed && !blocked) return;

  const attributed = new Set(ledger.runCommitsForOrder(orderId)
    .filter(commit => commit.folder === folder && commit.todoId === todo.id).map(commit => commit.sha));
  if (!attributed.has(head)) return;
  const git = deps.git ?? defaultGit;
  if (git(folder, ["merge-base", "--is-ancestor", baseSha, head]) === undefined) return;
  const range = `${baseSha}..${head}`;
  const commits = git(folder, ["rev-list", range])?.trim().split("\n");
  if (!commits?.length || commits.some(sha => !attributed.has(sha))) return;
  const changedPaths = (from: string) => git(folder, ["diff", "--name-only", "-z", "--relative", from, head, "--"])?.split("\0");
  const paths = changedPaths(baseSha);
  if (!paths) return;
  const configured = deps.verifyCfg ?? DEFAULT_VERIFY_CFG;
  const policy = facts.policyHash ? ledger.policyByHash(folder, facts.policyHash)?.body as ResolvedPolicy | undefined : undefined;
  if (facts.policyHash && !policy) return;
  const planPaths = deps.cfg.paths.map(path => new Bun.Glob(path));
  const hasImplementation = (changed: string[]) => impliedKinds(
    changed.filter(path => path && !planPaths.some(glob => glob.match(path))), policy?.paths, configured.pathKinds.docs,
  ).includes("feature");
  if (!hasImplementation(paths)) return;

  // An author may work on several independent plans in one run. Only one unambiguous
  // design unit of attributed, committed artifacts can be associated with that implementation.
  const authored = rows.filter(row => row.source !== "external" && paths.includes(row.path));
  const primary = authored.filter(row => !isSpec(row.path));
  const headContent = (path: string) => {
    if (!path || path.startsWith("/") || path.includes("\0") || posix.normalize(path) !== path || path.startsWith("../")) return;
    const text = git(folder, ["show", `${head}:./${path}`]);
    return text !== undefined && !text.includes("\uFFFD") && Buffer.byteLength(text) <= deps.cfg.maxBytes ? text : undefined;
  };
  const plan = primary.length === 1 ? primary[0] : undefined;
  const primaryContent = plan ? headContent(plan.path) : undefined;
  const specs = plan && primaryContent !== undefined ? specRefs(primaryContent).map(ref => ref.startsWith("../") ?
    posix.normalize(posix.join(dirname(plan.path), ref)) : ref) : [];
  const linked = primaryContent !== undefined && authored.every(row => row.id === plan?.id || specs.includes(row.path));

  const revisions = new Map<string, boolean>();
  const outcomes = pending.flatMap(row => {
    if (!authored.some(artifact => artifact.id === row.id)) return [];
    const current = readPlan(folder, row.path, deps.cfg.maxBytes);
    const landed = row.id === plan?.id ? primaryContent : headContent(row.path);
    if (current === undefined || current !== landed || reviewHash(current) !== row.sha256) return [];
    // Code completed before these bytes were authored cannot be attributed to their plan.
    const written = git(folder, ["log", "-1", "--format=%H", range, "--", `:(literal)${row.path}`])?.trim();
    if (!written || !attributed.has(written)) return [];
    if (!revisions.has(written)) revisions.set(written, hasImplementation(changedPaths(`${written}^`) ?? []));
    if (!revisions.get(written)) return [];
    const digest = exactPlanHash(current);
    const exact = linked && row.source === "neo" && row.exactSha256 === digest &&
      (row.version === 0 || planReviewedDigest(ledger, row) === row.exactSha256);
    return [{ row, exact, digest }];
  });
  if (!outcomes.length) return;
  if (awaitingVerdict) return new Set(outcomes.map(({ row }) => row.id));
  const refreshed = ledger.transaction(() => {
    const updates: PlanRow[] = [];
    for (const { row, exact, digest } of outcomes) {
      const decision = row.decisionId ? ledger.decisionById(row.decisionId) : undefined;
      if (decision?.status === "open" && (decision.orderId !== orderId || decision.folder !== folder ||
          ledger.todosWaitingOn(decision.id).length > 0)) continue;
      const status: PlanStatus = exact ? passed ? "implemented" : "verification-blocked" :
        passed ? "reconciliation" : "reconciliation-blocked";
      if (!row.exactSha256) ledger.setMeta(reconciledBytesKey(row), digest, Date.now());
      const updated = ledger.upsertPlan({ ...row, status, doneSha: head });
      updates.push(updated);
      if (decision?.status === "open") ledger.supersedeDecision(decision.id, stateLine(deps, updated));
      ledger.recordEvent("plan_execution_reconciled", { folder, orderId, data: {
        project: row.project, planId: row.id, version: row.version, todoId: todo.id, head, verdict, status,
      } });
    }
    return updates;
  });
  await Promise.all(refreshed.map(row => refreshCard(deps, row)));
}

/** Retry settled review reconciliation on a fresh process, without running any todo. */
export async function recoverPlanExecutions(deps: PlanDeps): Promise<void> {
  const seen = new Set<string>();
  let afterId = 0;
  for (;;) {
    const page = deps.ledger.pendingPlanExecutions(afterId);
    if (!page.length) return;
    afterId = page.at(-1)!.id;
    for (const plan of page) {
      if (!plan.orderId || seen.has(plan.orderId)) continue;
      seen.add(plan.orderId);
      await new Promise<void>(resolve => setImmediate(resolve));
      try { await reconcilePlanExecutions(deps, plan.folder, plan.orderId); }
      catch (error) { faults.report("plans.reconcileRecovery", error, { planId: plan.id, orderId: plan.orderId }); }
    }
  }
}

/** "on the console" / "on Telegram": where the last action was taken. Empty when no surface acted (a state the engine reached). */
function onSurface(by?: AnswerBy): string {
  return by && (by.via === "web" || by.via === "telegram") ? tEn("card.tg.on", { surface: tEn(`card.surface.${by.via}`) }) : "";
}

/** The state line under a card's caption (Telegram is English; the console reads `planState`). `by`: the surface that
 *  took the action that led here, named in the line (ADR-0102). */
function stateLine(deps: PlanDeps, plan: PlanRow, by?: AnswerBy): string {
  const on = onSurface(by);
  switch (planState(plan)) {
    case "awaiting": {
      const content = readPlanText(plan.folder, plan.path, deps.cfg.maxBytes, deps.readPlan ?? readPlan);
      const why = content ? classifyPlan(content, deps.cfg).reasons.join("; ") : "";
      return `⏸ waiting for your approval${why ? ` — ${why}` : ""}`;
    }
    case "info":
      return "ℹ️ small change — the worker is building it";
    case "approved":
      return on ? tEn("card.tg.planApproved", { on }) : "✅ approved — Approve & build starts it";
    case "building": {
      const todo = plan.todoId !== undefined ? ` as todo #${plan.todoId}` : "";
      return on ? tEn("card.tg.planBuilding", { todo, on }) : `🔨 building${todo}`;
    }
    case "done": {
      const sha = plan.doneSha ? ` · ${plan.doneSha}` : "";
      return on ? tEn("card.tg.planDone", { sha, done: plan.stepsDone, total: plan.stepsTotal, on }) : `✅ done${sha} · ${plan.stepsDone}/${plan.stepsTotal} steps`;
    }
    case "dropped":
      return on ? tEn("card.tg.planDropped", { on }) : "✖ dropped";
    case "verification-blocked":
      return tEn("card.tg.planVerificationBlocked");
    case "reconciliation":
      return tEn("card.tg.planReconciliation");
    case "reconciliation-blocked":
      return tEn("card.tg.planReconciliationBlocked");
    case "candidate": return "Candidate for review";
    case "dismissed": return "Candidate dismissed · original retained";
    case "draft":
      return "";
  }
}

/** A card's caption: the plan line (`planCaption`) and its state line. */
export function cardCaption(deps: PlanDeps, plan: PlanRow, version = plan.version, more = 0, by?: AnswerBy): string {
  const ref = deps.trace && plan.threadId !== undefined ? deps.trace.ref(plan.threadId) : undefined;
  const line = stateLine(deps, plan, by);
  const source = plan.source === "neo" ? "Neo write" : plan.source === "adopted" ? "Operator-adopted external version" : "External or unverified source";
  if (settledExecution(plan)) return `${planCaption(plan, version, ref, more)}\n${line}\n${source}`;
  const scope = plan.source === "external" ? "Document review only · no execution approved" : "Plan review · execution scope follows the reviewed plan";
  return `${planCaption(plan, version, ref, more)}${line ? `\n${line}` : ""}\n${source} · ${scope}`;
}

/** Redraw the plan's newest card in place (ADR-0036): its caption and buttons follow the plan. The
 *  console reads the ledger, so its thread is refreshed. Best-effort: a failed edit is reported. */
export async function refreshCard(deps: PlanDeps, plan: PlanRow, by?: AnswerBy): Promise<void> {
  const trace = deps.trace;
  if (trace && plan.threadId !== undefined) faults.guard("plans.refreshThread", () => trace.refreshThread(plan.threadId!));
  if (!deps.editPlan || plan.cardChatId === undefined || plan.cardMessageId === undefined) return;
  const state = planState(plan);
  const actions = planActions(plan);
  const differentAttachment = plan.exactSha256 && planReviewedDigest(deps.ledger, plan) !== plan.exactSha256;
  // An informational redraw can stop the current worker without treating the
  // previous attachment as a review of the revised document.
  if (differentAttachment && state !== "info" &&
      (plan.source === "external" || deps.ledger.getMeta(`plan-unpublished:${plan.id}`)?.value === plan.version ||
        actions.includes("approve"))) return;
  const caption = differentAttachment && state === "info"
    ? stateLine(deps, plan, by)
    : cardCaption(deps, plan, plan.version, 0, by);
  try {
    await deps.editPlan({ chatId: plan.cardChatId, messageId: plan.cardMessageId }, { planId: plan.id, version: plan.version, caption, actions, state });
  } catch (e) {
    faults.report("plans.refreshCard", e, { project: plan.project, planId: plan.id });
  }
}

/** Open the plan's tracked review decision on its posted card: an `approval` card waits for the
 *  operator (reminded; a reply is the change request). An `info` card has none. */
function openReview(deps: PlanDeps, plan: PlanRow, at: { chatId: number; messageId: number }, run: Pick<PlanRun, "orderId" | "chatId" | "cause">): string {
  const id = deps.ledger.openDecision({
    kind: "decision",
    project: plan.project,
    folder: plan.folder,
    orderId: run.orderId,
    chatId: run.chatId,
    question: reviewQuestion(plan.path, plan.title),
    options: planActions({ status: "sent", gate: "approval" }).map((a) => PLAN_LABELS[a]),
    cause: run.cause,
  });
  deps.ledger.setDecisionMessage(id, at.chatId, at.messageId);
  return id;
}

async function postVersion(deps: PlanDeps, snapshot: PlanRow, run: PlanRun, postPlan: PostPlan, more: number): Promise<SendOutcome> {
  const { ledger, trace } = deps;
  const cause = run.cause;
  const current = ledger.planById(snapshot.id);
  if (!current || current.version !== snapshot.version || current.source !== snapshot.source ||
      current.exactSha256 !== snapshot.exactSha256 || current.sha256 !== snapshot.sha256 || !unsent(deps, current)) return "off";
  const reviewedContent = matchingCardContent(deps, current);
  if (reviewedContent === undefined) return "off";
  // Ordinary uploads reserve their version before posting. The wizard's
  // immutable prepared review advances only when delivery succeeds.
  const key = `plan-unpublished:${current.id}`;
  const wizard = storedWizardPlan(ledger, current.id) !== undefined;
  const plan = wizard || ledger.getMeta(key)?.value === current.version ? current : ledger.transaction(() => {
    const issued = ledger.upsertPlan({ ...current, version: current.version + 1 });
    ledger.setMeta(key, issued.version, Date.now());
    return issued;
  });
  const version = wizard ? plan.version + 1 : plan.version;
  const status = plan.status === "draft" ? "sent" : plan.status;
  const shown = { ...plan, status, threadId: plan.threadId ?? cause?.threadId };
  const caption = cardCaption(deps, shown, version, more);
  const actions = planActions(shown);
  const posted = await postPlan({ planId: plan.id, project: plan.project, folder: plan.folder, status, version, actions, state: planState(shown) },
    join(plan.folder, plan.path), caption, reviewedContent);
  if (!posted) return "failed";
  // The older card no longer acts: it says what replaced it (ADR-0036).
  if (deps.editPlan && plan.cardChatId !== undefined && plan.cardMessageId !== undefined) {
    const old = { chatId: plan.cardChatId, messageId: plan.cardMessageId };
    const superseded = `Plan review superseded by v${version}.`;
    await deps.editPlan(old, { planId: plan.id, version: plan.version, caption: superseded, actions: [], state: planState(plan) }).catch((e) => faults.report("plans.supersede", e, { planId: plan.id }));
  }
  // Re-read after every await: only the send's own fields change. A tap or a run end may have moved
  // the plan meanwhile (dropped it, or turned an `info` plan into one that waits), so the review
  // decision and the card follow the row as it is now, not as it was posted.
  const now = ledger.planById(plan.id) ?? plan;
  if (now.source !== plan.source || now.version !== plan.version || now.exactSha256 !== plan.exactSha256 ||
      now.sha256 !== plan.sha256 || !cardMatches(deps, now)) {
    await deps.editPlan?.(posted, { planId: plan.id, version, caption: "Plan version changed. Review the current document.", actions: [], state: planState(now) });
    return "failed";
  }
  const previous = now.decisionId ? ledger.decisionById(now.decisionId) : undefined;
  const final = { ...now, status: now.status === "draft" ? ("sent" as const) : now.status };
  const waits = planState(final) === "awaiting" || planState(final) === "approved";
  const sent = ledger.transaction(() => {
    const decisionId = waits ? openReview(deps, now, posted, run) : undefined;
    const row = ledger.upsertPlan({
      ...final,
      decisionId,
      cardChatId: posted.chatId,
      cardMessageId: posted.messageId,
      sentAt: Date.now(),
      sentSha256: plan.sha256,
      version,
    });
    recordPlanReview(ledger, row, reviewedContent);
    if (!wizard) ledger.deleteMeta(key);
    return row;
  });
  const decisionId = sent.decisionId;
  // The older card's question moved to this one (ADR-0053): closed with the reason, and a todo parked
  // on it now waits on the new card. Closing it re-derives its own thread, which may be another one.
  if (previous?.status === "open") ledger.supersedeDecision(previous.id, `replaced by plan card v${version}`, Date.now(), decisionId ? { moveParkedTo: decisionId } : {});
  if (planState(sent) !== planState(shown) || sent.status !== shown.status) await refreshCard(deps, sent);
  ledger.recordEvent("plan_sent", { folder: plan.folder, orderId: run.orderId, cause, data: { project: plan.project, planId: plan.id, path: plan.path, version, gate: plan.gate } });
  if (trace && cause) {
    faults.guard("plans.line", () => {
      const lineId = trace.outbound({ chatId: posted.chatId, text: caption, cause, kind: "plan", project: plan.project, folder: plan.folder, orderId: run.orderId });
      trace.bindChannel(lineId, posted.chatId, posted.messageId);
      trace.refreshThread(cause.threadId);
    });
  }
  return "sent";
}

/** At a run's end (company, project, dispatch, loop): register every plan file the run changed and
 *  send each content version the operator has not had — at most `maxPerRun` cards; the last one
 *  names how many more wait in `/plans`. A plan that became done gets its card redrawn. Every plan
 *  the run left unfinished waits for Approve & build — an `info` card included (ADR-0036): nobody is
 *  building it now. Each file is its own unit (ADR-0010): one that throws is reported and the rest
 *  still go. */
export async function onRunEndPlans(deps: PlanDeps, run: PlanRun, opts: { paths?: string[] } = {}): Promise<void> {
  if (run.orderId) await reconcilePlanExecutions(deps, run.folder, run.orderId);
  const toSend: PlanRow[] = [];
  // The run's own plan watch knows plans git cannot see (not a repo, gitignored): they come first.
  const own = [...new Set(opts.paths ?? [])];
  const ownSet = new Set(own);
  let found: readonly string[];
  try {
    const changed = deps.changeFacts ? await deps.changeFacts.changed(run.folder, run.startSha, deps.cfg.paths) : changedPlanFiles(run.folder, run.startSha, deps.cfg.paths, deps.git);
    found = changed.filter((p) => !ownSet.has(p));
  } catch (error) {
    faults.report("plans.discoveryUnavailable", error, { project: run.project, folder: run.folder });
    return;
  }
  const ownRows = new Set<number>();
  for (const path of [...own, ...found]) {
    try {
      const content = readPlanText(run.folder, path, deps.cfg.maxBytes, deps.readPlan ?? readPlan);
      if (content === undefined || !mayObservePlan(deps, run.folder, path, content)) continue;
      let { plan, changed } = discoverPlan(deps, run, path, content);
      // The run is over, so nobody builds an unfinished plan now: it waits for Approve & build.
      if (plan.source === "neo" && plan.gate === "info" && (plan.status === "draft" || plan.status === "sent")) {
        const posted = plan.status === "sent" && plan.cardChatId !== undefined && plan.cardMessageId !== undefined;
        const old = plan.decisionId;
        const decisionId = posted ? openReview(deps, plan, { chatId: plan.cardChatId!, messageId: plan.cardMessageId! }, run) : plan.decisionId;
        // The review this one replaces does not stay open beside it.
        if (posted && old && old !== decisionId && deps.ledger.decisionById(old)?.status === "open") {
          deps.ledger.supersedeDecision(old, "replaced by plan review", Date.now(), { moveParkedTo: decisionId });
        }
        plan = deps.ledger.upsertPlan({ ...plan, gate: "approval", decisionId });
        changed = posted;
      }
      if (changed && plan.source !== "external") await refreshCard(deps, plan);
      if (unsent(deps, plan)) {
        toSend.push(plan);
        if (ownSet.has(path)) ownRows.add(plan.id);
      }
    } catch (e) {
      faults.report("plans.runEnd", e, { project: run.project, folder: run.folder, path });
    }
  }
  // The run's own plans go first and do not count toward the cap (a deferred revision must never be
  // stranded); the cap applies to the rest. The last capped card names how many more wait in `/plans`.
  const cap = deps.cfg.maxPerRun;
  const mine = toSend.filter((p) => ownRows.has(p.id));
  const rest = toSend.filter((p) => !ownRows.has(p.id));
  for (const plan of mine) {
    try {
      await sendPlan(deps, plan, run);
    } catch (e) {
      faults.report("plans.runEnd", e, { project: run.project, folder: run.folder, path: plan.path });
    }
  }
  let landed = 0;
  let missed = 0;
  for (let i = 0; i < rest.length && landed < cap; i++) {
    const plan = rest[i]!;
    try {
      const out = await sendPlan(deps, plan, run, landed === cap - 1 ? rest.length - i - 1 + missed : 0);
      if (out === "sent") landed++;
      else if (out === "failed") missed++;
    } catch (e) {
      missed++;
      faults.report("plans.runEnd", e, { project: run.project, folder: run.folder, path: plan.path });
    }
  }
}

/** A plan file a running worker just wrote (ADR-0036; `path` relative to the folder): registered now,
 *  its card sent now (not at the run end), and the row returned so the watch can hold a big one.
 *  Undefined when it is not a readable plan. The send is detached; `sent` settles when it is done. */
export function notePlanWritten(
  deps: PlanDeps,
  run: PlanRun,
  path: string,
  opts: { stream?: boolean; mayHold?: boolean; now?: number; writtenContent?: string; previousContent?: string | null } = {},
): { plan: PlanRow; sent: Promise<boolean>; deferredForPost: boolean } | undefined {
  const content = readPlanText(run.folder, path, deps.cfg.maxBytes, deps.readPlan ?? readPlan);
  if (content === undefined || !mayObservePlan(deps, run.folder, path, content)) return undefined;
  const before = deps.ledger.planByPath(run.folder, path);
  if (before && settledExecution(before) && before.exactSha256 === exactPlanHash(content)) {
    return { plan: before, sent: Promise.resolve(false), deferredForPost: false };
  }
  const owned = (opts.previousContent === null && !before) ||
    before?.source === "neo" && typeof opts.previousContent === "string" && before.exactSha256 === exactPlanHash(opts.previousContent);
  if (!owned || opts.writtenContent !== content) {
    discoverPlan(deps, run, path, content);
    return undefined;
  }
  const registered = deps.ledger.transaction(() => {
    const result = register(deps, run, path, content, true);
    const exactSha256 = exactPlanHash(content);
    const revision = before?.exactSha256 && before.exactSha256 !== exactSha256 && before.version > 0 &&
      (result.plan.status === "draft" || result.plan.status === "sent");
    result.plan = deps.ledger.upsertPlan({
      ...result.plan, source: "neo", exactSha256,
      ...(revision ? { version: before.version + 1 } : {}),
    });
    if (revision) deps.ledger.setMeta(`plan-unpublished:${result.plan.id}`, result.plan.version, Date.now());
    return result;
  });
  let plan = registered.plan;
  const flight = inflightPosts.get(plan.id);
  const decision = flight
    ? "defer"
    : midRunSend(plan, deps.cfg, { stream: opts.stream ?? true, mayHold: opts.mayHold ?? true, now: opts.now ?? Date.now(), prevGate: before?.gate });
  // A deferred version keeps the card the operator has: the row stays `sent` (a new version resets it
  // to `draft` for an immediate send); the newer text waits for the run end, and builds are refused
  // until it lands (`applyPlanAction`).
  if (decision === "defer" && plan.status === "draft" && plan.cardMessageId !== undefined) plan = deps.ledger.upsertPlan({ ...plan, status: "sent" });
  // A send redraws the old card itself (it supersedes it). A deferred write redraws it when its state
  // moved (e.g. a held plan revised small).
  let changed = registered.changed;
  if (decision === "defer") {
    changed = changed || (before !== undefined && (before.gate !== plan.gate || planState(before) !== planState(plan)));
    // The plan turned into a small one: its open review is closed, nobody waits for it.
    if (plan.gate === "info" && plan.decisionId && deps.ledger.decisionById(plan.decisionId)?.status === "open") {
      deps.ledger.supersedeDecision(plan.decisionId, "plan revised into a small change", Date.now());
      plan = deps.ledger.upsertPlan({ ...plan, decisionId: undefined });
    }
  } else if (unsent(deps, plan)) {
    changed = false;
  }
  // Settles true when a card for this plan is with the operator (posted now, or already).
  const sent = (async () => {
    if (changed) await refreshCard(deps, plan);
    const row = () => deps.ledger.planById(plan.id);
    if (decision === "defer") {
      // A post still uploading lands first: the card exists once it has.
      await flight?.catch(() => undefined);
      return row()?.cardMessageId !== undefined;
    }
    if (unsent(deps, plan)) return (await sendPlan(deps, plan, run)) === "sent" || row()?.sentSha256 === plan.sha256;
    return row()?.sentSha256 === plan.sha256;
  })().catch((e) => {
    faults.report("plans.written", e, { project: run.project, folder: run.folder, path });
    return false;
  });
  if (decision === "send") trackPost(plan.id, sent);
  // A synchronous send may have reserved this same write's card version.
  return { plan: deps.ledger.planById(plan.id) ?? plan, sent, deferredForPost: flight !== undefined };
}

/** Whether a plan write mid-run posts a new file now (ADR-0088). A plan that waits for approval and
 *  holds (or streams) goes out when first written, then at most once per `reviseMinIntervalMinutes`.
 *  Anything else goes out once, only on a streaming (big) run; later edits redraw the card only.
 *  The run end sends the newest unsent version. */
export function midRunSend(plan: PlanRow, cfg: PlansCfg, o: { stream: boolean; mayHold: boolean; now: number; prevGate?: PlanRow["gate"] }): "send" | "defer" {
  const awaiting = plan.gate === "approval" && (planState(plan) === "awaiting" || plan.status === "draft");
  if (awaiting && (o.mayHold || o.stream)) {
    if (plan.sentSha256 === undefined) return "send";
    // A small plan that grew into a big one holds the worker now: the operator sees it at once.
    if (o.prevGate !== undefined && o.prevGate !== "approval") return "send";
    return o.now - (plan.sentAt ?? 0) >= cfg.reviseMinIntervalMinutes * 60_000 ? "send" : "defer";
  }
  return plan.sentSha256 === undefined && o.stream ? "send" : "defer";
}

/** A worker's own `send_file` (`path` relative to the folder). A plan path is sent through the
 *  registry, so the operator gets each version once — a card that cannot be posted now is left to
 *  the run end, never sent twice as a plain file. Anything else (not a plan path, nowhere to post,
 *  a finished plan) is not handled here and the caller sends it as a plain file. */
export async function offerPlanFile(deps: PlanDeps, p: PlanRun & { path: string }): Promise<{ handled: false } | { handled: true; text: string }> {
  if (!deps.postPlan || !deps.cfg.send) return { handled: false };
  if (!deps.cfg.paths.some((g) => new Bun.Glob(g).match(p.path))) return { handled: false };
  const content = readPlanText(p.folder, p.path, deps.cfg.maxBytes, deps.readPlan ?? readPlan);
  if (content === undefined) return { handled: false };
  if (!mayObservePlan(deps, p.folder, p.path, content))
    return { handled: true, text: "Review this wizard plan in Workspace before sharing it." };
  const { plan, finished, changed } = discoverPlan(deps, p, p.path, content);
  // Recorded done from its file (ADR-0035): no card and no plain file either.
  if (finished && seenDone(plan)) return { handled: true, text: `already done: ${p.path} — ${finished.done}/${finished.total} steps ticked; recorded as done, not sent to the operator` };
  if (changed && plan.source !== "external") await refreshCard(deps, plan);
  switch (await sendPlan(deps, plan, p)) {
    case "sent":
      return { handled: true, text: `sent plan ${p.path}` };
    case "already":
      return { handled: true, text: `already sent: ${p.path} — this version reached the operator` };
    case "failed":
      return { handled: true, text: `could not post the plan card for ${p.path} now — the engine sends it at the end of this run` };
    case "off":
      return { handled: false };
  }
}

/** Where a dropped plan's file goes. Outside every `plans/` and `specs/` folder, so the plan scan never reads it again. */
export const PLAN_ARCHIVE_DIR = "docs/superpowers/archive";

/** Archive a copy of the exact reviewed Neo version. Keeping the original path avoids
 *  moving a concurrent write between validation and archive creation. */
export function archivePlanFile(folder: string, path: string, sha256: string, maxBytes: number): string | undefined {
  if (path.startsWith(`${PLAN_ARCHIVE_DIR}/`)) return undefined;
  const files = createEngineWorkspaceFiles(folder, maxBytes);
  const snapshot = files.mutationSnapshot(path);
  if (!snapshot || snapshot.sha256 !== sha256) return undefined;
  const stem = basename(path, extname(path));
  for (let n = 1; ; n++) {
    const rel = join(PLAN_ARCHIVE_DIR, `${stem}${n === 1 ? "" : `-${n}`}${extname(path)}`);
    if (existsSync(join(folder, rel))) continue;
    const saved = files.edit(rel, null, snapshot.text);
    return saved.sha256 === sha256 && !saved.warning ? rel : undefined;
  }
}

/** Close the plan's open decision with the action taken, and re-derive its thread. A todo parked on the
 *  card (ADR-0029) is released first: the plan is now built as its own todo, done or dropped, so that
 *  wait is over — it is cancelled with the reason, never left waiting on a closed card (ADR-0053). */
function answerCard(deps: Pick<PlanDeps, "ledger" | "trace">, plan: PlanRow, action: PlanAction, by?: AnswerBy): void {
  const dec = plan.decisionId ? deps.ledger.decisionById(plan.decisionId) : undefined;
  if (dec?.status === "open") {
    const row = deps.ledger.planById(plan.id) ?? plan;
    const reason = row.status === "executing" && row.todoId !== undefined ? `plan executing as #${row.todoId}` : `plan ${planState(row)}`;
    for (const t of deps.ledger.todosWaitingOn(dec.id))
      deps.ledger.updateTodo(t.id, { status: "cancelled", endedAt: Date.now(), result: reason, waitingOn: null });
    deps.ledger.resolveDecision(dec.id, PLAN_LABELS[action], undefined, by);
  }
  const trace = deps.trace;
  if (trace && plan.threadId !== undefined) faults.guard("plans.refreshThread", () => trace.refreshThread(plan.threadId!));
}

export function answerPlanBuildReview(deps: Pick<PlanDeps, "ledger" | "trace">, plan: PlanRow, by?: AnswerBy): void {
  answerCard(deps, plan, "execute", by);
}

/** What a plan action answers. `offer: "anyway"`: the reply offers Run anyway (a done plan).
 *  `resume`: Approve & build on a plan a worker is held on — the frontend answers this decision with
 *  `answer` through its decision-answer path, which resumes that same worker (ADR-0036). */
export interface PlanActionResult {
  ok: boolean;
  text: string;
  offer?: "anyway" | "after";
  resume?: { decisionId: string; answer: string };
}

/** The brief a held worker resumes with on Approve & build. */
export function approvalAnswer(cfg: PlansCfg, path: string): string {
  return `Approved by the operator. ${cfg.executeBrief.replaceAll("{path}", path)}`;
}

/** Whether a live session is still held on exactly this plan (its run is going and the watch names
 *  this path). Only that one session can be resumed by Approve & build; a writer that is gone, ending
 *  or busy with another order resumes nothing, so the approval queues a build of its own instead. */
export function heldPlanControl(deps: PlanDeps, plan: PlanRow) {
  const reg = deps.registry;
  const owner = plan.orderId ? reg?.get(plan.orderId) : undefined;
  const live = owner?.mainWorkspace?.path === plan.folder ? owner : reg?.findByFolder(plan.folder);
  if (!live || live.status !== "running" || live.order.folder !== plan.folder ||
      (live.currentRun?.orderId ?? live.order.id) !== plan.orderId) return;
  const control = reg?.getControl(live.id);
  return control?.held?.() === plan.path && control.closed?.() !== true ? control : undefined;
}

// A versioned card authorizes its recorded text. The ledger may still describe
// the previous contents until the writer finishes its run.
function matchingCardContent(deps: Pick<PlanDeps, "ledger" | "cfg" | "readPlan">, plan: PlanRow): string | undefined {
  const reader = deps.readPlan ?? (deps.ledger.mainWorkspaceAtPath(plan.folder) ? undefined : readPlan);
  if (!reader) return;
  const text = readPlanText(plan.folder, plan.path, deps.cfg.maxBytes, reader);
  if (text !== undefined && (plan.exactSha256 ? exactPlanHash(text) === plan.exactSha256 : reviewHash(text) === plan.sha256)) return text;
}

function cardMatches(deps: PlanDeps, plan: PlanRow): boolean {
  return matchingCardContent(deps, plan) !== undefined;
}

/** The current ordinary plan version the operator explicitly approved. */
export interface PlanApproval {
  planId: number;
  project: string;
  folder: string;
  path: string;
  sha256: string;
  version: number;
}

const planReviewKey = (plan: Pick<PlanRow, "id" | "version">): string => `plan-review:${plan.id}:${plan.version}`;

/** Snapshot recorded when this version was presented (or explicitly adopted). */
export function planReviewedDigest(ledger: Pick<Ledger, "getMeta">, plan: Pick<PlanRow, "id" | "version">): string | undefined {
  const value = ledger.getMeta(planReviewKey(plan))?.value;
  return typeof value === "string" ? value : undefined;
}

export function recordPlanReview(ledger: Pick<Ledger, "getMeta" | "setMeta">, plan: PlanRow, reviewedContent: string): void {
  const hash = exactPlanHash(reviewedContent);
  if (hash === plan.exactSha256 && !planReviewedDigest(ledger, plan)) ledger.setMeta(planReviewKey(plan), hash, Date.now());
}

export function planCanRequestReview(ledger: Pick<Ledger, "getMeta">, plan: PlanRow): boolean {
  return (plan.status === "draft" || plan.status === "sent" && plan.gate !== "info") &&
    plan.source !== "external" && !isWizardPlanPath(plan.path) && storedWizardPlan(ledger, plan.id) === undefined &&
    (!plan.exactSha256 || planReviewedDigest(ledger, plan) !== plan.exactSha256);
}

/** Shared by the card, queue admission and recovered launch. */
export function exactPlanApproval(deps: Pick<PlanDeps, "ledger" | "cfg" | "readPlan">, plan: PlanRow, version: number | undefined): PlanApproval | undefined {
  if (settledExecution(plan) || version === undefined || version !== plan.version ||
      (plan.source !== "neo" && plan.source !== "adopted") || !plan.exactSha256 ||
      planReviewedDigest(deps.ledger, plan) !== plan.exactSha256 ||
      matchingCardContent(deps, plan) === undefined) return;
  return { planId: plan.id, project: plan.project, folder: plan.folder, path: plan.path, sha256: plan.exactSha256, version };
}

export function matchesPlanApproval(expected: PlanApproval | undefined, stamp: unknown): boolean {
  if (!expected || !stamp || typeof stamp !== "object") return false;
  const actual = stamp as Partial<PlanApproval>;
  return actual.planId === expected.planId && actual.project === expected.project && actual.folder === expected.folder &&
    actual.path === expected.path && actual.sha256 === expected.sha256 && actual.version === expected.version;
}

/** Claim and upgrade the freshly reviewed hold before the card action routes the answer. */
export function claimHeldPlanApproval(deps: PlanDeps, planId: number, version: number, resume: NonNullable<PlanActionResult["resume"]>, by?: AnswerBy) {
  const claimed = deps.ledger.transaction(() => {
    const plan = deps.ledger.planById(planId);
    if (!plan || plan.heldAt === undefined || plan.decisionId !== resume.decisionId || planState(plan) !== "awaiting") return;
    const control = heldPlanControl(deps, plan);
    if (!control || deps.ledger.mainWorkspaceAtPath(plan.folder) && !control.heldPlanFiles) return;
    const approval = exactPlanApproval({ ...deps, readPlan: control.heldPlanFiles?.read ?? deps.readPlan }, plan, version);
    const decision = deps.ledger.decisionById(resume.decisionId);
    if (!approval || decision?.status !== "open" || decision.orderId !== plan.orderId || decision.folder !== plan.folder ||
        resume.answer !== approvalAnswer(deps.cfg, plan.path)) return;
    if (!deps.ledger.claimDecision(decision.id, resume.answer, by ?? { via: "engine" }, { from: ["open"] }).won) return;
    const building = deps.ledger.upsertPlan({ ...plan, status: "executing", heldAt: undefined });
    deps.ledger.recordEvent("plan_approved", { folder: plan.folder, data: { ...approval, decisionId: decision.id, resumed: true } });
    return { building, decision, ...(control.heldPlanFiles ? { privateWriter: control } : {}) };
  });
  return claimed;
}

function changedCard(): PlanActionResult {
  return { ok: false, text: "The plan changed or is unavailable. Review the current plan before building." };
}

/** A refused or cancelled queued build needs a distinct review, including when
 * the file is unchanged. Only the exact row owned by that todo is replaced. */
export function renewCancelledPlanReview(deps: Pick<PlanDeps, "ledger" | "cfg">, plan: PlanRow, todoId: number) {
  const todo = deps.ledger.todoById(todoId);
  if (!plan.exactSha256 || plan.todoId !== todoId || plan.status !== "executing" || deps.ledger.mainWorkspaceAtPath(plan.folder) ||
      todo?.status !== "cancelled" || todo.planId !== plan.id || todo.folder !== plan.folder || todo.project !== plan.project) return;
  const content = readPlan(plan.folder, plan.path, deps.cfg.maxBytes);
  if (content !== undefined) {
    discoverPlan(deps, { project: plan.project, folder: plan.folder, orderId: plan.orderId, chatId: plan.cardChatId ?? 0 },
      plan.path, content, true);
  } else {
    deps.ledger.setMeta(`plan-history:${plan.id}:${plan.version}:${plan.exactSha256}`, plan, Date.now());
    deps.ledger.upsertPlan({ ...plan, version: plan.version + 1, todoId: undefined, status: "draft", sentSha256: undefined });
  }
}

async function requestPlanReview(deps: PlanDeps, plan: PlanRow, version: number | undefined): Promise<PlanActionResult> {
  if (version === undefined || version !== plan.version || !planCanRequestReview(deps.ledger, plan)) return changedCard();
  const control = heldPlanControl(deps, plan);
  const files = control?.heldPlanFiles;
  const unavailable = { ok: false, text: "The private writer is unavailable. Cancel this plan and request a fresh review in the project." };
  if (deps.ledger.mainWorkspaceAtPath(plan.folder) && !files) return unavailable;
  try { await files?.refresh(); } catch { return changedCard(); }
  const current = deps.ledger.planById(plan.id);
  if (!current || current.version !== version || current.status !== plan.status || current.exactSha256 !== plan.exactSha256 ||
      current.orderId !== plan.orderId || current.decisionId !== plan.decisionId || current.heldAt !== plan.heldAt ||
      (control && heldPlanControl(deps, current) !== control)) return changedCard();
  const scoped = { ...deps, readPlan: files?.read ?? deps.readPlan };
  const content = readPlanText(current.folder, current.path, deps.cfg.maxBytes, scoped.readPlan ?? readPlan);
  if (content === undefined || exactPlanApproval(scoped, current, version)) return changedCard();
  const decision = current.decisionId ? deps.ledger.decisionById(current.decisionId) : undefined;
  const run = { project: current.project, folder: current.folder, orderId: current.orderId,
    chatId: decision?.chatId ?? deps.todo?.launcher()?.replyChat ?? current.cardChatId ?? 0, cause: decision?.cause };
  if (current.heldAt !== undefined && (!matchingCardContent(scoped, current) || !current.exactSha256 || !unsent(scoped, current))) {
    return { ok: false, text: "Cancel this held plan and request a fresh review in the project." };
  }
  const candidate = discoverPlan(scoped, run, current.path, content, !scoped.postPlan || !scoped.cfg.send).plan;
  if (unsent(scoped, candidate)) {
    const sent = await sendPlan(scoped, candidate, run);
    if (sent === "failed" || sent === "off") return changedCard();
  }
  return { ok: true, text: "Review the current plan version and approve it separately before building." };
}

/** An operator tap (Telegram, web, a command). The plan moves only here and on the checkbox count.
 *  `version`: the card's version — a tap on an older card than the newest sent is refused.
 *  `canResume`: the caller can answer a decision and resume its worker (Telegram, the console). */
/** Who pressed the card's Stop, as the run's stop records it (ADR-0167). */
function planStopActor(by?: AnswerBy): Actor {
  if (by?.via === "web" || by?.via === "telegram") return { kind: "operator", surface: by.via };
  return by?.via === "company" ? { kind: "company" } : { kind: "engine", reason: "plan stopped" };
}

export async function applyPlanAction(deps: PlanDeps, planId: number, action: PlanAction, version?: number, opts: { canResume?: boolean; by?: AnswerBy } = {}): Promise<PlanActionResult> {
  const { ledger } = deps;
  let plan = ledger.planById(planId);
  if (!plan) return { ok: false, text: `no plan #${planId}` };
  if (version !== undefined && version !== plan.version) return { ok: false, text: `this card is v${version} — the newest is v${plan.version}; use that card` };
  const builds = action === "approve" || action === "execute" || action === "anyway" || action === "after";
  if (plan.orderId && !settledExecution(plan) && !isWizardPlanPath(plan.path)) {
    const awaitingVerdict = await reconcilePlanExecutions(deps, plan.folder, plan.orderId);
    if ((builds || action === "review") && awaitingVerdict?.has(plan.id)) return changedCard();
    plan = ledger.planById(planId);
    if (!plan || (version !== undefined && version !== plan.version)) return changedCard();
  }
  if (settledExecution(plan)) return { ok: false, text: stateLine(deps, plan) };
  if (action === "review") {
    if (opts.by?.via !== "web" && opts.by?.via !== "telegram") return changedCard();
    return requestPlanReview(deps, plan, version);
  }
  if (action === "adopt" || action === "dismiss") {
    if (version === undefined || (opts.by?.via !== "web" && opts.by?.via !== "telegram")
        || planState(plan) !== "candidate" || !plan.exactSha256) return changedCard();
    const content = matchingCardContent(deps, plan);
    if (content === undefined) return changedCard();
    if (action === "dismiss") return settle(deps, plan, "abandoned", action, "Candidate dismissed. The file remains in place.", opts.by);
    const delivered = plan.sentSha256 === plan.sha256 && planReviewedDigest(ledger, plan) === plan.exactSha256;
    const at = delivered && plan.cardChatId !== undefined && plan.cardMessageId !== undefined ?
      { chatId: plan.cardChatId, messageId: plan.cardMessageId } : undefined;
    const adopted = ledger.transaction(() => {
      const decisionId = at ? openReview(deps, plan, at, { chatId: at.chatId }) : undefined;
      const row = ledger.upsertPlan({ ...plan, source: "adopted", gate: "approval", status: "sent", version: plan.version + 1,
        decisionId, sentSha256: plan.sha256, cardChatId: at?.chatId, cardMessageId: at?.messageId });
      recordPlanReview(ledger, row, content);
      ledger.recordEvent("plan_adopted", { folder: plan.folder, data: { planId, version: row.version, sha256: plan.exactSha256, by: opts.by } });
      return row;
    });
    await refreshCard(deps, adopted, opts.by);
    return { ok: true, text: "Version adopted. Approve this version separately to build it." };
  }
  const wizard = storedWizardPlan(ledger, planId);
  if (isWizardPlanPath(plan.path) && !wizard) return changedCard();
  if (wizard !== undefined && (builds || action === "drop")) {
    if (version === undefined || (opts.by?.via !== "web" && opts.by?.via !== "telegram"))
      return { ok: false, text: "Use the operator's versioned Workspace or Telegram plan card." };
    if (builds && (!cardMatches(deps, plan) || !wizardPlanAdmission(ledger, plan, deps.workRoot ?? deps.todo?.launcher()?.deps.workRoot, deps.registry))) return changedCard();
  }
  // Turning off delivery does not transfer a sent card's approval to unsent edits.
  if (builds && plan.sentSha256 !== undefined && plan.sentSha256 !== plan.sha256) {
    if (deps.postPlan && deps.cfg.send) {
      return { ok: false, text: `the plan changed after its newest card (v${plan.version}) — wait for the new card, or see /plans` };
    }
    return changedCard();
  }
  if (plan.status === "done" || plan.status === "abandoned") return { ok: false, text: `this plan is already ${plan.status === "done" ? "done" : "dropped"}` };
  // The card's buttons are the rule on every surface: an action its state does not offer is refused.
  if (!planActions(plan).includes(builds ? "approve" : action)) {
    if (builds && plan.source === "external") return { ok: false, text: "Adopt this exact candidate version before approving a build." };
    if (builds) return { ok: false, text: plan.status === "executing" ? `already building${plan.todoId !== undefined ? ` as #${plan.todoId}` : ""}` : "the worker is building it — Stop cancels it" };
    return { ok: false, text: `a plan that is ${planState(plan)} cannot be ${action === "done" ? "marked done" : action === "stop" ? "stopped" : "changed here"}` };
  }
  switch (action) {
    case "changes":
      return { ok: true, text: "Reply to the plan with your changes — they go to the worker that wrote it." };
    case "done": {
      if (wizard !== undefined && (!wizard || !wizardScopeMatches(ledger, wizard, deps.workRoot ?? deps.todo?.launcher()?.deps.workRoot, deps.registry) ||
          !cardMatches(deps, plan))) return changedCard();
      // Never done while a step is left that a worker may do (a build that ended early leaves them open).
      let unavailable = false;
      const reader = deps.readPlan ? (folder: string, path: string, maxBytes: number) => {
        try {
          const text = deps.readPlan!(folder, path, maxBytes);
          if ((text === undefined && path !== plan.path) || (text !== undefined && Buffer.byteLength(text, "utf8") > maxBytes)) unavailable = true;
          return text;
        } catch { unavailable = true; return undefined; }
      } : undefined;
      const content = readPlanText(plan.folder, plan.path, deps.cfg.maxBytes, reader ?? readPlan);
      const p = content === undefined ? undefined : planProgress(plan.folder, content, deps.cfg, reader);
      if (unavailable) return { ok: false, text: "Plan files are unavailable — it cannot be marked done until its progress can be read." };
      const open = p ? p.total - p.done - p.gated : 0;
      if (reader && content !== undefined && specRefs(content).some(isSpec) && !p?.finished && open === 0) {
        return { ok: false, text: "Referenced plan progress is incomplete — it cannot be marked done until every referenced unit is finished." };
      }
      if (open > 0) return { ok: false, text: `${plan.path} still has ${open} open step${open === 1 ? "" : "s"} — it is not done. Tick them, or cancel the plan.` };
      return settle(deps, plan, "done", action, "Marked done", opts.by);
    }
    case "drop": {
      if (version === undefined) return changedCard();
      if (wizard !== undefined && ledger.todoForPlan(plan.id)?.status === "running")
        return { ok: false, text: "Wait for the running plan before dropping it." };
      let archived: string | undefined;
      let dropping = plan;
      const sha256 = plan.exactSha256;
      const reviewed = planReviewedDigest(ledger, plan);
      if (wizard === undefined && reviewed !== undefined && reviewed !== sha256) return changedCard();
      if (plan.orderId && deps.registry && heldPlanControl(deps, plan)?.heldPlanFiles) {
        const by = planStopActor(opts.by);
        try {
          await requestStop({ ledger, registry: deps.registry, now: () => Date.now() }, plan.orderId,
            { by, code: by.kind === "operator" ? "operator_stop" : "superseded" });
        } catch { return { ok: false, text: "The private writer is still running. Its plan remains held." }; }
        const current = ledger.planById(plan.id);
        if (!current || current.status !== plan.status || current.version !== version ||
            current.exactSha256 !== plan.exactSha256 || current.decisionId !== plan.decisionId) return changedCard();
        dropping = current;
      }
      if (wizard) archived = archiveWizardPlan(deps, plan, wizard);
      else if (wizard === undefined && plan.source === "neo" && version !== undefined && sha256 && reviewed === sha256 &&
          !ledger.mainWorkspaceAtPath(plan.folder)) {
        archived = faults.guard("plans.archiveFile", () => archivePlanFile(plan.folder, plan.path, sha256, deps.cfg.maxBytes), { planId: plan.id });
      }
      const message = archived ? `Plan cancelled and archived at ${archived}` : "Plan cancelled. The file remains in place.";
      return settle(deps, dropping, "abandoned", action, message, opts.by);
    }
    case "stop": {
      const live = deps.registry?.findByFolder(plan.folder);
      if (live?.status === "running") {
        const by = planStopActor(opts.by);
        faults.contain("plans.stop", requestStop({ ledger, registry: deps.registry!, now: () => Date.now() }, live.id, { by, code: by.kind === "operator" ? "operator_stop" : "superseded" }), { planId: plan.id });
      }
      return settle(deps, plan, "abandoned", action, live?.status === "running" ? `Stopped — ${live.name} interrupted` : "Stopped", opts.by);
    }
    case "approve": {
      // A worker held on this plan resumes and builds it: the frontend answers its decision.
      const dec = plan.decisionId ? ledger.decisionById(plan.decisionId) : undefined;
      const control = wizard === undefined && opts.canResume && plan.heldAt !== undefined && dec?.status === "open" ? heldPlanControl(deps, plan) : undefined;
      if (control && dec) {
        if (ledger.mainWorkspaceAtPath(plan.folder) && !control.heldPlanFiles) return changedCard();
        try { await control.heldPlanFiles?.refresh(); } catch { return changedCard(); }
        const fresh = ledger.planById(plan.id);
        if (!fresh || fresh.status !== plan.status || fresh.heldAt !== plan.heldAt || fresh.decisionId !== dec.id ||
            dec.orderId !== fresh.orderId || dec.folder !== fresh.folder || heldPlanControl(deps, fresh) !== control ||
            fresh.version !== version) return changedCard();
        if (!exactPlanApproval({ ...deps, readPlan: control.heldPlanFiles?.read ?? deps.readPlan }, fresh, version)) {
          if (planReviewedDigest(ledger, fresh) === undefined) {
            const review = await requestPlanReview(deps, fresh, version);
            return { ...review, ok: false };
          }
          return changedCard();
        }
        return { ok: true, text: "Approved — the worker that wrote it builds it now", resume: { decisionId: dec.id, answer: approvalAnswer(deps.cfg, plan.path) } };
      }
      return executePlan(deps, plan, false, false, opts.by, version);
    }
    case "execute":
    case "anyway":
    case "after":
      return executePlan(deps, plan, action === "anyway", action === "after", opts.by, version);
  }
}

/** Dropping a stale wizard is a ledger action. Archive only the exact reviewed file, by exclusive creation. */
function archiveWizardPlan(deps: PlanDeps, plan: PlanRow, receipt: WizardPlanReceipt) {
  try {
    if (!wizardScopeMatches(deps.ledger, receipt, deps.workRoot ?? deps.todo?.launcher()?.deps.workRoot, deps.registry)) return;
    if (plan.folder !== receipt.scope.folder || plan.path !== receipt.path) return;
    const review = readWizard(deps.ledger, receipt.id)?.preview;
    const original = review?.artifacts.find(artifact => artifact.kind === "plan");
    const files = createEngineWorkspaceFiles(plan.folder, WIZARD_FILE_BYTES);
    const snapshot = files.mutationSnapshot(plan.path);
    if (!snapshot || snapshot.sha256 !== original?.sha256) return;
    const archive = PLAN_ARCHIVE_DIR + "/" + basename(plan.path);
    const saved = files.edit(archive, null, snapshot.text);
    if (saved.warning || saved.sha256 !== snapshot.sha256 ||
        !wizardScopeMatches(deps.ledger, receipt, deps.workRoot ?? deps.todo?.launcher()?.deps.workRoot, deps.registry)) return;
    files.delete(plan.path, snapshot.sha256);
    return archive;
  } catch { return; }
}

/** A tap that ends the plan's review: the new status, the decision closed, the card redrawn. */
async function settle(deps: PlanDeps, plan: PlanRow, status: PlanStatus, action: PlanAction, text: string, by?: AnswerBy): Promise<PlanActionResult> {
  const row = deps.ledger.upsertPlan({ ...plan, status });
  answerCard(deps, plan, action, by);
  await refreshCard(deps, row, by);
  return { ok: true, text };
}

/** Execute (ADR-0034): require the exact reviewed version and a run verdict for its own checkout. */
async function executePlan(deps: PlanDeps, plan: PlanRow, anyway: boolean, after = false, by?: AnswerBy, version?: number): Promise<PlanActionResult> {
  const { ledger } = deps;
  const launcher = deps.todo?.launcher();
  if (!deps.todo || !launcher) return { ok: false, text: "the todo queue is unavailable — Execute needs it" };
  const wizard = wizardPlanAdmission(ledger, plan, deps.workRoot ?? launcher.deps.workRoot, deps.registry ?? launcher.deps.registry);
  if (wizard === null || wizard?.incident && !monitorVerification(launcher.deps.verify, plan.project)) return changedCard();
  const approval = wizard ? undefined : exactPlanApproval(deps, plan, version);
  if (!wizard && !approval) {
    if (ledger.mainWorkspaceAtPath(plan.folder)) {
      return { ok: false, text: "The private writer is unavailable. Cancel this plan and request a fresh review in the project." };
    }
    if (version !== undefined && planReviewedDigest(ledger, plan) === undefined && plan.heldAt === undefined) {
      const review = await requestPlanReview(deps, plan, version);
      return { ...review, ok: false };
    }
    return changedCard();
  }
  const verdict = judgeExecute(deps, plan, { anyway, after });
  if (verdict.kind !== "run") {
    ledger.recordEvent("plan_execute_refused", { folder: plan.folder, data: { planId: plan.id, path: plan.path, verdict: verdict.kind } });
    return { ok: false, text: verdictText(verdict), ...(verdict.kind === "done" ? { offer: "anyway" as const } : verdict.kind === "busy" ? { offer: "after" as const } : {}) };
  }
  if (verdict.folder !== plan.folder || verdict.path !== plan.path) {
    return { ok: false, text: `Review and approve the plan at ${join(verdict.folder, verdict.path)} before building there.` };
  }
  const cause = plan.decisionId ? ledger.decisionById(plan.decisionId)?.cause : undefined;
  const brief = deps.cfg.executeBrief.replaceAll("{path}", plan.path);
  let text: string;
  let accepted: number | undefined;
  try {
    text = await deps.todo.submit({ project: verdict.folder, brief, workClass: "interactive", cause, planId: plan.id, engineSize: "big",
      execution: "exclusive", onMainAccepted: id => { accepted = id; },
      ...(approval ? { planApproval: approval, planApprovalBy: by } : {}),
      ...(wizard ? { workKind: wizard.task.workKind, acceptance: wizard.acceptance,
        wizardApproval: { version: plan.version, sha256: plan.sha256 },
        ...(wizard.incident && { incidentId: wizard.incident.id }),
      } : {}),
    }, launcher.deps, launcher.replyChat);
  } catch (e) {
    if (wizard && e instanceof PortfolioConflict) return changedCard();
    throw e;
  }
  const todo = accepted === undefined ? undefined : ledger.todoById(accepted);
  if (!todo || todo.status === "cancelled") return { ok: false, text };
  // A change-set leg whose worker wrote this plan: the build carries the leg now.
  const planner = plan.orderId ? ledger.todoByOrder(plan.orderId) : undefined;
  if (planner && planner.id !== todo.id && planner.changesetLegId !== undefined) ledger.moveLegLink(planner.id, todo.id);
  const row = ledger.planById(plan.id);
  if (row && row.decisionId === plan.decisionId && row.version === plan.version && row.todoId === todo.id) {
    answerCard(deps, plan, "execute", by);
    await refreshCard(deps, row, by);
  }
  const live = ledger.planById(plan.id);
  if (live?.version === plan.version && live.todoId === todo.id && plan.orderId && /(^|\/)plans\//.test(plan.path)) {
    for (const o of ledger.listPlans(plan.project, PAGE_MAX)) {
      if (o.id === plan.id || o.orderId !== plan.orderId || o.source !== "neo" || o.status !== "sent" || !/(^|\/)specs\//.test(o.path)) continue;
      await settle(deps, o, "abandoned", "drop", `Covered by ${plan.path}`, by);
    }
  }
  const where = verdict.notes.length ? ` — ${verdict.notes.join("; ")}` : "";
  return { ok: true, text: `Executing ${plan.path} as todo #${todo.id}${where}` };
}

/** `/plans [project]`: newest first, bounded — state (as on the card), checked steps, project, title,
 *  thread ref, path. */
export function renderPlans(ledger: Ledger, trace: Trace | undefined, project?: string): string {
  const rows = ledger.listPlans(project, 20);
  if (!rows.length) return project ? `No plans for ${project} yet.` : "No plans yet.";
  const lines = rows.map((p) => {
    const ref = trace && p.threadId !== undefined ? ` · ${trace.ref(p.threadId)}` : "";
    return `#${p.id} · ${planState(p)} · ${p.stepsDone}/${p.stepsTotal} · ${p.project} · ${p.title}${ref}\n  ${p.path}`;
  });
  return `📄 Plans${project ? ` — ${project}` : ""} (newest first):\n${lines.join("\n")}`;
}
