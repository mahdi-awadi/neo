/** The project dashboard's read model (spec §9, P6): one view of a project — what runs now, its
 *  queue, git and GitHub state, open decisions, plans, attention items, recent threads, restart-gated
 *  work (Neo only) and health. The web Projects tab, `/project <name>` and the company's `sessions`
 *  tool all read it. Git facts are read LIVE through git-read (bounded, never throws); everything else
 *  comes from the ledger and the registry. Each part is its own unit (ADR-0010): a part that fails is
 *  reported and left empty — projectView never throws. Plain code, no AI. */
import { holderDeps, waitLine } from "./queue-holder";
import { readTodoWait } from "./todo-wait";
import type { StructuredAsk } from "./structured-question";
import { existsSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { PAGE_MAX, type Ledger, type PlanStatus, type ThreadState, type AttentionSeverity, type AttentionSource, type ProjectListFacts } from "./ledger";
import type { Registry } from "./registry";
import type { SessionInfo } from "../types";
import type { SessionState } from "./liveness";
import { aheadOf, parseWorktrees, unbornBranch, uncommittedFrom, type GitRead, type GitResult } from "./git-read";
import type { ProjectCfg } from "./producers/git";
import type { ScanMeta } from "./producers/scan";
import type { DeployMeta, ProbeMeta } from "./producers/probe";
import { activeTodos, depGroupsOf, incidentCounts, incidentLine, prLinksOf, projectScorecard, type DashDepGroup, type DashPrLink, type DashTodo, type IncidentCounts } from "./dashboard";
import { sizeTag } from "./order-size";
import { sessionStatusView } from "./session-status";
import { listOpen } from "./attention";
import { attentionActions, type AttentionAction } from "./attention-actions";
import { msgRef } from "./trace";
import { attentionStamp } from "./card-actions";
import { faults } from "./fault";
import { noteKindOf, noteState } from "./project-notes";
import { createGitRead } from "./git-read";
import { DEFAULT_GITHUB_CFG, type GithubCfg } from "./producers/github";
import { humanAge } from "./liveness";
import { todoTitle } from "./todo-title";
import { explainAttention, type AttentionLink } from "./attention-explain";
import type { AttentionFacts, AttentionRow } from "./ledger";
import { attentionClass, needsYou, type AttentionClass, type NeedsYouItem } from "./needs-you";
import { DEFAULT_KEEP_PATTERNS } from "./decision-settle";
import { listMemoryNotes, memoryHealth, nodeNoteFs } from "./memory-dir";
import { type AutoMemoryCfg } from "./learn-cfg";
import type { RepoTarget } from "./history/repo-feed";
import type { MemoryViewDeps } from "./memory-dir";
import { createHash } from "node:crypto";
import type { DeployTarget, Environment } from "./deploy-types";
import { scorecardLine, type Scorecard } from "./verify-scorecard";
import type { VerifyCfg } from "./verify-cfg";

/** Recent threads a project view lists (spec §9). */
const THREADS_SHOWN = 10;
/** Plans a project view lists (open ones, newest first). */
const PLANS_SHOWN = 10;
/** Open decisions a project view lists. */
const DECISIONS_SHOWN = 20;

const SEP = "\u001f";

export type ProjectHealth = "ok" | "attention" | "down" | "unknown";

/** `probe:<project>` (health) and `deploy:<project>` (deployed version) — written by the scan's
 *  probes (producers/probe.ts, P6 6.3). */
export type { ProbeMeta, DeployMeta } from "./producers/probe";

export interface ThreadSummary {
  id: number;
  ref: string;
  title: string;
  state: ThreadState;
  updatedAt: number;
}

/** One attention item as the console shows it (the project page and an opened pin, ADR-0071). */
export function attentionView(r: AttentionRow, now: number, pinned: boolean, stamp?: string): AttentionItemView {
  const e = explainAttention(r);
  return {
    id: r.id,
    source: r.source,
    kind: r.kind,
    severity: r.severity,
    title: r.title,
    ...(r.detail !== undefined ? { detail: r.detail } : {}),
    ...(r.url !== undefined ? { url: r.url } : {}),
    ...(r.fromProject !== undefined ? { fromProject: r.fromProject } : {}),
    ...(r.source === "note" ? { noteKind: noteKindOf(r), noteState: noteState(r) } : {}),
    ageMs: now - r.firstSeen,
    ...(r.todoId !== undefined ? { todoId: r.todoId } : {}),
    actions: attentionActions(r),
    badge: e.badge,
    project: e.project,
    plain: e.plain,
    facts: e.facts,
    links: e.links,
    reasonOk: e.reasonOk,
    ...(e.brief ? { brief: e.brief } : {}),
    cls: attentionClass(r.kind),
    pinned,
    ...(stamp !== undefined ? { stamp } : {}),
  };
}

export interface AttentionItemView {
  id: number;
  /** The card stamp the buttons carry (ADR-0102): checked on press, so a stale button is refused. */
  stamp?: string;
  source: AttentionSource;
  kind: string;
  severity: AttentionSeverity;
  title: string;
  detail?: string;
  url?: string;
  /** A project note (ADR-0043): the project that sent it. */
  fromProject?: string;
  /** A project note's kind (`finding`, `fyi`, `request`, `question`) and state (ADR-0050). */
  noteKind?: string;
  noteState?: string;
  /** Since the item was first seen. */
  ageMs: number;
  todoId?: number;
  actions: AttentionAction[];
  /** ADR-0059: what the item is — the kind badge (`att.kind.<badge>`), the project, a plain title, the facts
   *  the description (`att.why.<badge>`) is built from, its links, and exactly what → todo sends. */
  badge: string;
  project: string;
  plain: string;
  facts: AttentionFacts;
  links: AttentionLink[];
  brief?: string;
  /** ADR-0065: needs the operator, or housekeeping (collapsed, never raises the badge); pinned by hand. */
  cls: AttentionClass;
  pinned: boolean;
  /** False: a fact the reason names is missing (an older row) — the console shows the item's title instead. */
  reasonOk: boolean;
}

export interface RestartGatedItem {
  key: string;
  title: string;
  detail?: string;
}

/** Live git facts; a field whose read failed is absent and `error` names it. */
export interface ProjectGit {
  branch?: string;
  /** Short sha and subject of HEAD. */
  lastCommit?: string;
  lastCommitAt?: number;
  /** Commits on the checked-out branch ahead of its upstream (0 when detached; absent with no upstream). */
  unpushed?: number;
  /** The checked-out branch has no upstream, or its upstream is gone: nothing says what is pushed. */
  noUpstream?: true;
  /** Uncommitted files (the one rule: HANDOFF.md is not work). */
  dirty?: number;
  /** The first configured drift pair (`projects.<name>.driftPairs`). */
  drift?: { from: string; to: string; ahead: number };
  /** Other linked worktrees: not the main checkout, not this folder, not prunable (folder gone). */
  worktrees?: number;
  /** Commits on the deploy branch after the deployed sha. Only when `deployedVersionUrl` is
   *  configured and its last probe read and counted it (`deploy:<project>`). */
  undeployed?: number;
  /** With `undeployed`: the branch counted on and the deployed sha (short). */
  deployBranch?: string;
  deployedSha?: string;
  /** The last deployed-version probe failed (configured only): why. */
  deployError?: string;
  /** Per environment (W5, spec 8.11): the same facts from `deploy:<project>:<env>`. Only with registry environments. */
  deployEnvs?: Partial<Record<Environment, DeployEnvFacts>>;
  error?: string;
}
export type DeployEnvFacts = Pick<ProjectGit, "undeployed" | "deployBranch" | "deployedSha" | "deployError">;

export interface ProjectGithub {
  prs: number;
  ciFailed: number;
  issues: number;
  alerts: number;
  /** The last scan in which every read worked. */
  scannedAt?: number;
  error?: string;
}

export interface ProjectPlan {
  id: number;
  title: string;
  /** Unchanged when the file is gone (spec §11.7). */
  status: PlanStatus;
  steps: string;
  ref?: string;
  fileMissing?: true;
  /** One line for every surface: title, status, steps, "file missing". */
  line: string;
}

export interface ProjectView {
  name: string;
  folder: string;
  now: { state: SessionState; line: string; thread?: ThreadSummary } | null;
  queue: DashTodo[];
  git: ProjectGit;
  github: ProjectGithub;
  /** `spec`: a decision card's context, explained options and recommendation (ADR-0049). */
  decisions: Array<{ id: string; question: string; ageMs: number; ref?: string; spec?: StructuredAsk }>;
  plans: ProjectPlan[];
  attention: AttentionItemView[];
  /** ADR-0065: what in this project needs the operator — the badge's count and the project's part of the strip. */
  needsYou: NeedsYouItem[];
  threads: ThreadSummary[];
  restartGated?: RestartGatedItem[];
  /** Non-resolved incidents of the project (WCCA W2 §8.3); absent when it has none. */
  incidents?: IncidentCounts;
  /** The verification scorecard (ADR-0115 spec §6 1.6); absent when `verify.scorecard.enabled` is off or the project
   *  has no verified order in the window. */
  scorecard?: Scorecard;
  /** The project's open and paused PR links (ADR-0097, spec 10.3); absent when it has none. */
  prs?: DashPrLink[];
  /** The project's dependency PRs, grouped per base branch (the group's sheet); absent when none are open. */
  depGroups?: DashDepGroup[];
  health: ProjectHealth;
  /** The console's Memory panel (W7 §11.3); absent when the engine has no auto-memory views wired or the
   *  project is not a tracked repository. */
  memory?: MemoryPanelView;
}

/** The newest notes the Memory panel lists (spec §11.3: "the 10 newest notes"). */
export const MEMORY_PANEL_NEWEST = 10;
/** Dangling and unlinked file names the panel names, then only the count (the count is always exact). */
export const MEMORY_PANEL_NAMED = 10;

export interface MemoryPanelNote {
  file: string;
  type: string;
  description?: string;
  /** Epoch ms. */
  modified?: number;
  bytes: number;
  /** The content hash the Remove request must echo back: a note that changed since is never removed. */
  sha256: string;
}

/** The Memory panel's read model: the SAME `memoryHealth` the `/memory` command prints (one computation of the
 *  load limit), shaped for the console. `off`: auto-memory is off for this repository; `empty`: no notes. */
export interface MemoryPanelView {
  state: "off" | "empty" | "ok" | "near" | "over";
  dir?: string;
  notes: number;
  byType: Array<{ type: string; n: number }>;
  index: { lines: number; bytes: number; maxLines: number; maxBytes: number; notLoadedLines: number };
  dangling: { n: number; files: string[] };
  unlinked: { n: number; files: string[] };
  newest: MemoryPanelNote[];
  /** How many notes the history has indexed for the project, when it can tell. */
  indexed?: number;
}

/** The memory seam `/memory`, the Telegram bot and the console panel share: the repo feed's newest targets and the company name. */
export const memoryViewDepsOf = (
  targets: () => readonly RepoTarget[], company: string, indexed?: (project: string) => number | undefined,
): MemoryViewDeps => ({
  repos: () => targets().map((t) => ({ project: t.project, dir: t.memoryDir })), company,
  ...(indexed ? { indexed } : {}),
});

/** One project's Memory panel, or undefined when the project is not among the tracked repositories. Never throws
 *  (ADR-0010): an unreadable folder reads as empty. Every path comes from `mem.repos()`, never from a request. */
export function memoryPanelView(project: string, mem: MemoryViewDeps, cfg: AutoMemoryCfg): MemoryPanelView | undefined {
  const repo = mem.repos().find((r) => r.project === project);
  if (!repo) return undefined;
  const blank = (state: "off" | "empty", dir?: string): MemoryPanelView => ({
    state, ...(dir ? { dir } : {}), notes: 0, byType: [],
    index: { lines: 0, bytes: 0, maxLines: cfg.indexMaxLines, maxBytes: cfg.indexMaxBytes, notLoadedLines: 0 },
    dangling: { n: 0, files: [] }, unlinked: { n: 0, files: [] }, newest: [],
  });
  if (!repo.dir) return blank("off");
  const fs = mem.fs ?? nodeNoteFs;
  const h = memoryHealth(repo.dir, fs, { maxLines: cfg.indexMaxLines, maxBytes: cfg.indexMaxBytes, nearRatio: cfg.nearRatio });
  if (h.notes === 0 && h.index.lines === 0) return blank("empty", repo.dir);
  const newest: MemoryPanelNote[] = [];
  const sorted = listMemoryNotes(h.dir, fs).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || a.file.localeCompare(b.file));
  for (const n of sorted) {
    if (newest.length >= MEMORY_PANEL_NEWEST) break;
    const text = fs.read(join(h.dir, n.file));
    if (text === undefined) continue;
    newest.push({ file: n.file, type: n.type, ...(n.description ? { description: n.description } : {}), ...(n.modified ? { modified: n.modified } : {}), bytes: n.bytes, sha256: createHash("sha256").update(text).digest("hex") });
  }
  const indexed = mem.indexed?.(project);
  return {
    state: h.index.state,
    dir: h.dir,
    notes: h.notes,
    byType: Object.entries(h.byType).sort(([a], [b]) => a.localeCompare(b)).map(([type, n]) => ({ type, n })),
    index: { lines: h.index.lines, bytes: h.index.bytes, maxLines: h.index.maxLines, maxBytes: h.index.maxBytes, notLoadedLines: h.index.notLoadedLines },
    dangling: { n: h.dangling.length, files: h.dangling.slice(0, MEMORY_PANEL_NAMED) },
    unlinked: { n: h.unlinked.length, files: h.unlinked.slice(0, MEMORY_PANEL_NAMED) },
    newest,
    ...(indexed !== undefined ? { indexed } : {}),
  };
}

/** The list form (no git facts): what the project list and the `sessions` tool line show. */
export interface ProjectSummary {
  name: string;
  folder: string;
  state?: SessionState;
  line?: string;
  queue: number;
  /** Why the first queued todo has not started, in plain words (bug 2026-11-12); absent when none waits. */
  waits?: string;
  attention: Record<AttentionSeverity, number>;
  /** ADR-0065: what needs the operator (the badge's count) and the housekeeping items. */
  needs: number;
  /** First unhidden item in the same order as the strip. Opening it never executes its action. */
  next?: NeedsYouItem;
  housekeeping: number;
  health: ProjectHealth;
}

export interface ProjectViewDeps {
  ledger: Ledger;
  registry: Registry;
  /** The bounded git reader (createGitRead with github.callTimeoutMs). */
  read: GitRead;
  /** config `projects`. */
  projects: Record<string, ProjectCfg>;
  /** Neo's own repo: its view carries the restart-gated work. */
  neoFolder: string;
  /** A probe/deploy row older than this is ignored (default: PROBE_STALE_SCANS × the default
   *  `github.scanEveryMs`; projectDeps derives it from the configured one). */
  probeStaleMs?: number;
  /** cfg.decisionSettle.keepPatterns — who owns a waiting decision (default DEFAULT_KEEP_PATTERNS). */
  keepPatterns?: readonly string[];
  /** The project's deploy targets (the W5 registry). Absent or empty = no environments: the view is as before. */
  deployTargets?: (project: string) => readonly DeployTarget[];
  /** cfg.verify.scorecard (ADR-0115). Absent or disabled = no scorecard: the view is as before. */
  scorecard?: { enabled: boolean; days: number };
}

/** A probe row is current for this many scan intervals; older, it says nothing (the scan stopped). */
export const PROBE_STALE_SCANS = 2;
const defaultStaleMs = (): number => PROBE_STALE_SCANS * DEFAULT_GITHUB_CFG.scanEveryMs;
/** A probe row written within `staleMs` of now. */
const fresh = (at: unknown, now: number, staleMs: number): boolean => typeof at === "number" && now - at <= staleMs;

/** The health rule (spec §9, ADR-0065): `down` when a configured healthUrl's last probe failed;
 *  `attention` when something needs the operator; `unknown` with no data at all; else `ok`. */
export function projectHealth(i: { healthUrl?: string; probe?: ProbeMeta; needs: number; hasData: boolean }): ProjectHealth {
  if (i.healthUrl && i.probe?.ok === false) return "down";
  if (i.needs > 0) return "attention";
  if (!i.hasData) return "unknown";
  return "ok";
}

/** The folder a project name means (name = the folder's basename): Neo itself, a session's folder, a
 *  folder the ledger has orders for, else a queued todo's (a new project not run yet). Undefined: the
 *  engine knows no such project. */
export function projectFolder(d: Pick<ProjectViewDeps, "ledger" | "registry" | "neoFolder">, name: string): string | undefined {
  if (basename(d.neoFolder) === name) return d.neoFolder;
  const s = d.registry.list().find((x) => basename(x.order.folder) === name);
  if (s) return s.order.folder;
  return d.ledger.folderNamed(name);
}

/** One part of a view, contained: a throw is reported and the part falls back. */
function part<T>(component: string, project: string, fn: () => T, fallback: T): T {
  const r = faults.guard(`projectView.${component}`, fn, { project });
  return r === undefined ? fallback : r;
}

function threadSummary(t: { id: number; title: string; state: ThreadState; updatedAt: number }): ThreadSummary {
  return { id: t.id, ref: msgRef(t.id), title: t.title, state: t.state, updatedAt: t.updatedAt };
}

/** A project's newest threads (spec §9) — the view's THREADS part and `/project <name> threads`. */
export function recentThreads(ledger: Ledger, name: string): ThreadSummary[] {
  return ledger.listThreads({ project: name }, { limit: THREADS_SHOWN }).rows.map(threadSummary);
}

/** Every needs-you item (ADR-0065). */
function allNeedsYou(d: Omit<ProjectViewDeps, "read">, now: number, open?: AttentionRow[]): NeedsYouItem[] {
  return needsYou({ ledger: d.ledger, keepPatterns: d.keepPatterns ?? DEFAULT_KEEP_PATTERNS }, now, open);
}

/** A project's share of the needs-you list; an item with no project belongs to Neo itself. */
function projectNeeds(d: Omit<ProjectViewDeps, "read">, name: string, all: NeedsYouItem[]): NeedsYouItem[] {
  const neo = basename(d.neoFolder);
  return all.filter((i) => (i.project ?? neo) === name);
}

/** The facts both forms share. `all`: the needs-you list when the caller read it once for many projects. */
function common<Q extends Pick<DashTodo, "id" | "status">>(d: Omit<ProjectViewDeps, "read">, name: string, folder: string, now: number,
  readQueue: () => Q[], all?: NeedsYouItem[], batch?: ProjectIndex) {
  const session = part("session", name, () => d.registry.findByFolder(folder), undefined);
  const queue = part("queue", name, readQueue, []);
  // A dependency PR the group card stands for (`grouped: 1`, ADR-0097) is not counted or listed on its own.
  const open = part("attention", name, () => (batch ? batch.open.get(name) ?? [] : listOpen(d.ledger, { project: name, now })).filter((r) => r.facts?.grouped !== 1), []);
  const threads = batch ? [] : part("threads", name, () => recentThreads(d.ledger, name), []);
  // Fail closed: a read that throws leaves the needs-you list unknown, and the badge says attention.
  const needs = part("needsYou", name, () => projectNeeds(d, name, all ?? allNeedsYou(d, now)), undefined);
  const scan = part("scanMeta", name, () => d.ledger.getMeta(`gh:${name}`)?.value as ScanMeta | undefined, undefined);
  const health = part(
    "health",
    name,
    () => {
      const raw = d.ledger.getMeta(`probe:${name}`)?.value as ProbeMeta | undefined;
      const probe = raw && typeof raw.ok === "boolean" && fresh(raw.at, now, d.probeStaleMs ?? defaultStaleMs()) ? raw : undefined;
      const anyTodo = batch ? batch.hasTodos.has(folder) : queue.length > 0 || d.ledger.listTodos({ folder, limit: 1 }).length > 0;
      const hasData = !!session || !!batch?.primary?.has(folder) || anyTodo || open.length > 0 || !!scan || !!probe || (batch ? batch.hasThreads.has(name) : threads.length > 0);
      const healthUrl = d.projects[name]?.healthUrl ?? d.deployTargets?.(name).find((t) => t.primary)?.healthUrl;
      return projectHealth({ healthUrl, probe, needs: needs ? needs.length : 1, hasData });
    },
    "unknown" as ProjectHealth,
  );
  return { session, queue, open, threads, scan, health, needs: needs ?? [] };
}

/** The list form: no git reads, sync. Undefined for a project the engine does not know. */
export function projectSummary(d: Omit<ProjectViewDeps, "read">, name: string, now: number, all?: NeedsYouItem[], batch?: ProjectIndex): ProjectSummary | undefined {
  const folder = part("folder", name, () => batch?.folders.get(name) ?? projectFolder(d, name), undefined);
  if (!folder) return undefined;
  const c = common<Pick<DashTodo, "id" | "status">>(d, name, folder, now,
    () => batch ? batch.queue.get(folder) ?? [] : activeTodos(d.ledger, folder), all, batch);
  const attention: Record<AttentionSeverity, number> = { high: 0, normal: 0, low: 0 };
  for (const r of c.open) attention[r.severity]++;
  const waits = part("waits", name, () => c.queue.filter((q) => q.status === "queued").map((q) => readTodoWait(d.ledger, q.id)).map((w) => w && waitLine(w, holderDeps(d), now, "worker")).find((x) => x !== undefined), undefined);
  return {
    name,
    folder,
    ...(c.session ? sessionNow(d.registry, c.session, now, name) : {}),
    queue: c.queue.filter((q) => q.status === "running" || q.status === "queued").length,
    ...(waits ? { waits } : {}),
    attention,
    needs: c.needs.length,
    ...(c.needs[0] ? { next: c.needs[0] } : {}),
    housekeeping: c.open.filter((r) => attentionClass(r.kind) === "housekeeping").length,
    health: c.health,
  };
}

function sessionNow(registry: Registry, s: SessionInfo, now: number, name: string): { state: SessionState; line: string } {
  return part("now", name, () => {
    const { state, line } = sessionStatusView(registry, s, now);
    return { state, line };
  }, { state: "idle" as SessionState, line: "" });
}

/** The full view of one project. Undefined for a project the engine does not know. Never throws. */
export async function projectView(d: ProjectViewDeps, name: string, now: number): Promise<ProjectView | undefined> {
  const folder = part("folder", name, () => projectFolder(d, name), undefined);
  if (!folder) return undefined;
  const c = common(d, name, folder, now, () => activeTodos(d.ledger, folder));
  const cfg = d.projects[name] ?? {};

  let nowPart: ProjectView["now"] = null;
  if (c.session) {
    const s = c.session;
    const thread = part(
      "nowThread",
      name,
      () => {
        const cause = d.registry.causeOf(s.id) ?? d.registry.lastCauseOf(s.id);
        const t = cause ? d.ledger.threadById(cause.threadId) : undefined;
        return t ? threadSummary(t) : undefined;
      },
      undefined,
    );
    nowPart = { ...sessionNow(d.registry, s, now, name), ...(thread ? { thread } : {}) };
  }

  const github = part(
    "githubView",
    name,
    (): ProjectGithub => {
      const n = (k: string) => c.scan?.counts?.[k] ?? 0;
      return {
        prs: n("pr_open") + n("pr_review_requested"),
        ciFailed: n("ci_failed"),
        issues: n("issue_open"),
        alerts: n("dependabot") + n("code_scanning") + n("secret_scanning"),
        ...(c.scan?.lastGoodAt !== undefined ? { scannedAt: c.scan.lastGoodAt } : {}),
        ...(c.scan?.error ? { error: c.scan.error } : {}),
      };
    },
    { prs: 0, ciFailed: 0, issues: 0, alerts: 0 },
  );

  const decisions = part(
    "decisions",
    name,
    () =>
      d.ledger
        .openDecisionsFor(name, folder, DECISIONS_SHOWN)
        .map((x) => ({ id: x.id, question: x.question, ageMs: now - x.createdAt, ...(x.cause ? { ref: msgRef(x.cause.threadId) } : {}), ...(x.spec ? { spec: x.spec } : {}) })),
    [],
  );

  const plans = part(
    "plans",
    name,
    () =>
      d.ledger
        .openPlans(name, PLANS_SHOWN)
        .map((p): ProjectPlan => {
          const missing = !existsSync(join(p.folder, p.path));
          const steps = `${p.stepsDone}/${p.stepsTotal}`;
          return {
            id: p.id,
            title: p.title,
            status: p.status,
            steps,
            ...(p.threadId !== undefined ? { ref: msgRef(p.threadId) } : {}),
            ...(missing ? { fileMissing: true as const } : {}),
            line: `${p.title} — ${p.status} ${steps}${missing ? " · file missing" : ""}`,
          };
        }),
    [],
  );

  const attention = part("attentionView", name, () => c.open.map((r) => attentionView(r, now, c.needs.some((i) => i.ref === `att:${r.id}` && i.pinned), attentionStamp(r, d.ledger.lastAppliedCardAction(`att:${r.id}`)?.id ?? 0, now))), []);

  const isNeo = resolve(folder) === resolve(d.neoFolder);
  const restartGated = isNeo
    ? part(
        "restartGated",
        name,
        () => c.open.filter((r) => r.source === "restart").map((r): RestartGatedItem => ({ key: r.key, title: r.title, ...(r.detail !== undefined ? { detail: r.detail } : {}) })),
        [],
      )
    : undefined;

  return {
    name,
    folder,
    now: nowPart,
    queue: c.queue,
    git: {
      ...(await gitFacts(d.read, folder, cfg)),
      ...part("deploy", name, () => deployFacts(d.ledger, name, cfg, now, d.probeStaleMs ?? defaultStaleMs()), {}),
      ...part("deployEnvs", name, () => {
        const envs = (d.deployTargets?.(name) ?? []).map((t) => t.env);
        const facts = deployEnvFacts(d.ledger, name, envs, now, d.probeStaleMs ?? defaultStaleMs());
        return Object.keys(facts).length ? { deployEnvs: facts } : {};
      }, {}),
    },
    github,
    decisions,
    plans,
    attention,
    needsYou: c.needs,
    threads: c.threads,
    ...(restartGated ? { restartGated } : {}),
    ...part("incidents", name, () => {
      const inc = incidentCounts(d.ledger, name);
      return inc ? { incidents: inc } : {};
    }, {}),
    ...part("scorecard", name, () => {
      const sc = projectScorecard(d.ledger, folder, d.scorecard, now);
      return sc ? { scorecard: sc } : {};
    }, {}),
    ...part("prs", name, () => {
      const prs = prLinksOf(d.ledger, name);
      return prs.length ? { prs } : {};
    }, {}),
    ...part("depGroups", name, () => {
      const depGroups = depGroupsOf(d.ledger, name, now);
      return depGroups.length ? { depGroups } : {};
    }, {}),
    health: c.health,
  };
}

/** The deploy part of the git facts, from the last `deploy:<project>` probe row — only when the
 *  project configures `deployedVersionUrl` (spec §9: without config, nothing about deployment) and
 *  the row is not older than `staleMs`. */
export function deployFacts(ledger: Ledger, name: string, cfg: ProjectCfg, now: number, staleMs: number): Pick<ProjectGit, "undeployed" | "deployBranch" | "deployedSha" | "deployError"> {
  if (!cfg.deployedVersionUrl) return {};
  const m = ledger.getMeta(`deploy:${name}`)?.value as DeployMeta | undefined;
  if (!m || typeof m !== "object" || !fresh(m.at, now, staleMs)) return {};
  if (typeof m.undeployed === "number" && typeof m.sha === "string" && typeof m.branch === "string")
    return { undeployed: m.undeployed, deployBranch: m.branch, deployedSha: m.sha.slice(0, 7) };
  return typeof m.error === "string" ? { deployError: m.error } : {};
}

/** The deploy facts of each environment, from `deploy:<project>:<env>` rows no older than `staleMs`. An environment with
 *  no fresh row, or a row that says neither a count nor an error, is left out. */
export function deployEnvFacts(ledger: Ledger, name: string, envs: readonly Environment[], now: number, staleMs: number): Partial<Record<Environment, DeployEnvFacts>> {
  const out: Partial<Record<Environment, DeployEnvFacts>> = {};
  for (const env of envs) {
    const m = ledger.getMeta(`deploy:${name}:${env}`)?.value as DeployMeta | undefined;
    if (!m || typeof m !== "object" || !fresh(m.at, now, staleMs)) continue;
    if (typeof m.undeployed === "number" && typeof m.sha === "string" && typeof m.branch === "string") out[env] = { undeployed: m.undeployed, deployBranch: m.branch, deployedSha: m.sha.slice(0, 7) };
    else if (typeof m.error === "string") out[env] = { deployError: m.error };
  }
  return out;
}

/** One read that never throws (a throwing reader is a failed read). */
async function safe(p: () => Promise<GitResult>): Promise<GitResult> {
  try {
    return await p();
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}

/** The live git facts of a folder: each failed read leaves its field out and is named in `error`. */
export async function gitFacts(read: GitRead, folder: string, cfg: ProjectCfg): Promise<ProjectGit> {
  const g = (args: string[]) => safe(() => read.git(folder, args));
  const pair = cfg.driftPairs?.[0];
  const [head, last, status, prefix, wl, drift] = await Promise.all([
    g(["rev-parse", "--abbrev-ref", "HEAD"]),
    g(["log", "-1", `--format=%h${SEP}%s${SEP}%ct`]),
    g(["status", "--porcelain", "--untracked-files=all"]),
    g(["rev-parse", "--show-prefix"]),
    g(["worktree", "list", "--porcelain"]),
    pair ? g(["rev-list", "--count", `${pair[1]}..${pair[0]}`]) : Promise.resolve(undefined),
  ]);
  const out: ProjectGit = {};
  const failed: string[] = [];
  let firstErr: string | undefined;
  const fail = (field: string, r: GitResult | undefined) => {
    failed.push(field);
    firstErr ??= r?.err || undefined;
  };

  const initial = !head.ok && !last.ok ? await unbornBranch(g) : undefined;
  const branch = head.ok ? head.out.trim() : initial;
  if (branch) out.branch = branch;
  else fail("branch", head);

  if (last.ok && last.out.trim()) {
    const [sha, subject, ct] = last.out.trim().split(SEP);
    out.lastCommit = `${sha} ${subject ?? ""}`.trim();
    if (ct && Number.isFinite(Number(ct))) out.lastCommitAt = Number(ct) * 1000;
  } else if (!last.ok && !initial) fail("lastCommit", last);

  if (branch === "HEAD") out.unpushed = 0; // detached: nothing to push from
  else if (branch && !initial) {
    const t = await g(["for-each-ref", `--format=%(upstream:short)${SEP}%(upstream:track,nobracket)`, `refs/heads/${branch}`]);
    const line = t.ok ? t.out.split("\n").find(Boolean) : undefined;
    if (line === undefined) fail("unpushed", t); // no such ref (e.g. an ambiguous name): not read, never 0
    else {
      const [upstream, track] = line.split(SEP);
      if (!upstream || (track ?? "").includes("gone")) out.noUpstream = true;
      else out.unpushed = aheadOf(track ?? "");
    }
  } else if (!initial) fail("unpushed", head);

  if (status.ok && prefix.ok) out.dirty = uncommittedFrom(status.out, prefix.out.trim()).length;
  else fail("dirty", status.ok ? prefix : status);

  if (pair && drift) {
    const n = Number(drift.out.trim());
    if (drift.ok && Number.isFinite(n)) out.drift = { from: pair[0], to: pair[1], ahead: n };
    else fail("drift", drift);
  }

  if (wl.ok) {
    const real = (p: string) => {
      try {
        return realpathSync(p); // git prints real paths; a symlinked folder must still match itself
      } catch {
        return resolve(p);
      }
    };
    const self = real(folder);
    out.worktrees = parseWorktrees(wl.out)
      .slice(1) // the main checkout (git lists it first, from any worktree)
      .filter((w) => !w.prunable && !w.bare && existsSync(w.path) && real(w.path) !== self).length;
  } else fail("worktrees", wl);

  if (failed.length) out.error = `could not read: ${failed.join(", ")}${firstErr ? ` (${firstErr})` : ""}`;
  return out;
}

/** The deps every surface builds the same way: the bounded git reader from `github.callTimeoutMs`,
 *  the probe staleness from `github.scanEveryMs`, config `projects`, and Neo's own folder (the daemon's working folder, unless named). */
export function projectDeps(o: {
  ledger: Ledger;
  registry: Registry;
  cfg: { github?: GithubCfg; projects?: Record<string, ProjectCfg>; decisionSettle?: { keepPatterns: readonly string[] }; verify?: Pick<VerifyCfg, "scorecard"> };
  neoFolder?: string;
  /** A git reader to use instead of the bounded default (tests). */
  read?: GitRead;
  /** cfg.decisionSettle.keepPatterns. */
  keepPatterns?: readonly string[];
  /** The registry's targets per project (W5); absent = no environments. */
  deployTargets?: (project: string) => readonly DeployTarget[];
}): ProjectViewDeps {
  return {
    ledger: o.ledger,
    registry: o.registry,
    read: o.read ?? createGitRead({ timeoutMs: (o.cfg.github ?? DEFAULT_GITHUB_CFG).callTimeoutMs }),
    projects: o.cfg.projects ?? {},
    neoFolder: o.neoFolder ?? process.cwd(),
    probeStaleMs: PROBE_STALE_SCANS * (o.cfg.github ?? DEFAULT_GITHUB_CFG).scanEveryMs,
    ...(o.deployTargets ? { deployTargets: o.deployTargets } : {}),
    ...(o.cfg.verify?.scorecard ? { scorecard: o.cfg.verify.scorecard } : {}),
    ...(o.keepPatterns ?? o.cfg.decisionSettle?.keepPatterns ? { keepPatterns: o.keepPatterns ?? o.cfg.decisionSettle!.keepPatterns } : {}),
  };
}

type ProjectDirectory = Pick<ProjectViewDeps, "ledger" | "registry" | "neoFolder">;

function projectNames(d: ProjectDirectory, orders: string[], active: { folder: string }[]): string[] {
  const out = new Set<string>([basename(d.neoFolder)]);
  for (const s of d.registry.list()) out.add(basename(s.order.folder));
  for (const f of orders) if (existsSync(f)) out.add(basename(f));
  for (const t of active) out.add(basename(t.folder));
  return [...out].filter(Boolean).sort();
}

/** Every project the engine knows, by name, sorted: Neo itself, the open sessions, the folders the
 *  ledger has orders for (still on disk) and the folders of running or queued todos. */
export function knownProjects(d: ProjectDirectory): string[] {
  return faults.guard("projectView.known", () => projectNames(d, d.ledger.folders(),
    d.ledger.listTodos({ statuses: ["running", "queued", "waiting"] }))) ?? [];
}

type SessionFolder = { folder: string; primary: boolean };
interface ProjectIndex {
  names: string[];
  folders: Map<string, string>;
  primary?: Set<string>;
  hasTodos: Set<string>;
  hasThreads: Set<string>;
  queue: Map<string, ProjectListFacts["queue"]>;
  attention: AttentionRow[];
  open: Map<string, AttentionRow[]>;
}

/** A request-local index for the list. Only the detail page needs full task
 * and thread rows. Fall back to the original lookup for ambiguous names. */
function projectIndex(d: ProjectDirectory, now: number, captured?: SessionFolder[]): ProjectIndex {
  const orders = d.ledger.folders();
  const { todos, queue, threads } = d.ledger.projectListFacts();
  const listed = todos.filter(t => t.listed);
  const names = projectNames(d, orders, captured ? [...listed, ...captured] : listed);
  const folders = new Map<string, string>();
  const choices = new Set(orders);
  for (const t of todos) if (t.listed || t.retry) choices.add(t.folder);
  // folderNamed uses a bounded, case-insensitive LIKE before its exact check.
  // Never pick a winner for a collision here. Preserve live session priority.
  for (const group of Map.groupBy(choices, f => basename(f).toLowerCase()).values()) {
    const f = group[0]!;
    if (group.length === 1 && f.endsWith("/" + basename(f))) folders.set(basename(f), f);
  }
  const current = captured ? captured.map(s => s.folder) : d.registry.list().map(s => s.order.folder);
  for (const folder of current.reverse()) folders.set(basename(folder), folder);
  folders.set(basename(d.neoFolder), d.neoFolder);
  const attention = d.ledger.allOpenAttention(now);
  const open = Map.groupBy(attention, r => r.project);
  // Match listOpen's per-project page before excluding grouped rows.
  for (const rows of open.values()) if (rows.length > PAGE_MAX) rows.length = PAGE_MAX;
  const primary = captured && new Set(captured.filter(s => s.primary).map(s => s.folder));
  return { names, folders, primary, attention, open, hasTodos: new Set(todos.map(t => t.folder)),
    hasThreads: new Set(threads), queue: Map.groupBy(queue, t => t.folder) };
}

/** What needs the operator comes first. */
const HEALTH_RANK: Record<ProjectHealth, number> = { down: 0, attention: 1, ok: 2, unknown: 3 };
export const HEALTH_ICON: Record<ProjectHealth, string> = { ok: "🟢", attention: "🟠", down: "🔴", unknown: "⚪" };

/** The project list: one summary per known project, health first then name, at most `limit` rows;
 *  `total` counts them all. */
export function projectSummaries(d: Omit<ProjectViewDeps, "read">, now: number, limit: number, captured?: SessionFolder[]): { rows: ProjectSummary[]; total: number } {
  const batch = faults.guard("projectView.list", () => projectIndex(d, now, captured));
  const needs = faults.guard("projectView.needsYou", () => allNeedsYou(d, now, batch?.attention), {});
  const all = (batch?.names ?? knownProjects(d))
    .map((n) => projectSummary(d, n, now, needs, batch))
    .filter((s): s is ProjectSummary => s !== undefined)
    .sort((a, b) => HEALTH_RANK[a.health] - HEALTH_RANK[b.health] || a.name.localeCompare(b.name));
  return { rows: all.slice(0, Math.max(0, limit)), total: all.length };
}

const SEVERITIES = ["high", "normal", "low"] as const;

/** One line per project — `/project` with no name and the company's `sessions` tool. */
export function summaryLine(s: ProjectSummary): string {
  const att = [s.needs ? `${s.needs} needs you` : "nothing needs you", ...(s.housekeeping ? [`${s.housekeeping} housekeeping`] : [])];
  return [`${s.name} · ${HEALTH_ICON[s.health]} ${s.health}`, s.state ?? "no session", `queue ${s.queue}`, ...(s.waits ? [`waits: ${s.waits}`] : []), ...att].join(" · ");
}

/** The console link that opens one project's dashboard (the Projects tab reads `#project=`). */
export function projectUrl(consoleUrl: string, name: string): string {
  return `${consoleUrl.replace(/\/+$/, "")}/#project=${encodeURIComponent(name)}`;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The Telegram dashboard (`/project <name>`, the P6 sketch): English engine lines, each variable part
 *  cut to a title's length, at most `maxLines` lines — one message, well under Telegram's limit. */
export function renderProject(v: ProjectView, now: number, o: { maxLines: number }): string {
  const L: string[] = [`${v.name} · ${HEALTH_ICON[v.health]} ${v.health}`];
  const th = v.now?.thread;
  L.push(v.now ? `now: ${v.now.line}${th ? ` — ${todoTitle(th.title)} · ${th.ref}` : ""}` : "now: no session open");

  const running = v.queue.filter((q) => q.status === "running");
  const count = (st: string) => v.queue.filter((q) => q.status === st).length;
  const [queued, retry, waiting, failed] = [count("queued"), count("retry"), count("waiting"), count("failed")];
  const parts = [...running.map((r) => `#${r.id} ${sizeTag(r)} running`), ...(queued ? [`${queued} queued`] : []), ...(retry ? [`${retry} to retry`] : []), ...(waiting ? [`${waiting} waiting on a decision`] : []), ...(failed ? [`${failed} failed (/todo retry <id>)`] : [])];
  L.push(parts.length ? `queue: ${parts.join(", ")}` : "queue: empty");

  const g = v.git;
  const head = [g.branch, g.lastCommit ? todoTitle(g.lastCommit) : undefined].filter(Boolean).join(" ");
  const gitParts = [
    `${head}${g.lastCommitAt !== undefined ? ` (${humanAge(now - g.lastCommitAt)})` : ""}`,
    g.noUpstream ? "no upstream" : g.unpushed ? `${g.unpushed} unpushed` : undefined,
    g.dirty ? `${g.dirty} uncommitted` : undefined,
    g.drift ? `${g.drift.from}→${g.drift.to} +${g.drift.ahead}` : undefined,
    g.worktrees ? plural(g.worktrees, "worktree") : undefined,
  ].filter((x): x is string => !!x && !!x.trim());
  if (gitParts.length) L.push(`git: ${gitParts.join(" · ")}`);
  if (g.error) L.push(`git error: ${todoTitle(g.error)}`);
  if (g.undeployed !== undefined) L.push(`deploy: ${plural(g.undeployed, "commit")} not deployed (${g.deployBranch} @ ${g.deployedSha} live)`);
  else if (g.deployError) L.push(`deploy: could not read the deployed version (${todoTitle(g.deployError)})`);
  for (const [env, f] of Object.entries(g.deployEnvs ?? {})) {
    if (f.undeployed !== undefined) L.push(`deploy (${env}): ${plural(f.undeployed, "commit")} not deployed (${f.deployBranch} @ ${f.deployedSha} live)`);
    else if (f.deployError) L.push(`deploy (${env}): could not read the deployed version (${todoTitle(f.deployError)})`);
  }

  const gh = v.github;
  const ghParts =
    gh.scannedAt === undefined
      ? ["never scanned"]
      : [plural(gh.prs, "PR"), `CI ${gh.ciFailed ? `❌ ${gh.ciFailed}` : "✓"}`, plural(gh.issues, "issue"), plural(gh.alerts, "alert"), `scanned ${humanAge(now - gh.scannedAt)} ago`];
  L.push(`github: ${ghParts.join(" · ")}${gh.error ? ` · error: ${todoTitle(gh.error)}` : ""}`);

  for (const d of v.decisions) L.push(`decide: ${todoTitle(d.question)} (${humanAge(d.ageMs)})${d.ref ? ` · ${d.ref}` : ""}`);
  for (const p of v.plans) {
    const line = `${todoTitle(p.title)} — ${p.status} ${p.steps}${p.fileMissing ? " · file missing" : ""}`;
    L.push(`plans: ${line}${p.ref ? ` · ${p.ref}` : ""}`);
  }

  const needs = v.needsYou.length;
  const house = v.attention.filter((a) => a.cls === "housekeeping").length;
  const counts = [...(needs ? [`${needs} need${needs === 1 ? "s" : ""} you`] : []), ...(house ? [`${house} housekeeping`] : [])];
  L.push(v.attention.length || needs ? `attention: ${v.attention.length} open — ${counts.join(" · ")}` : "attention: nothing open");
  if (v.incidents) L.push(`incidents: ${incidentLine(v.incidents)}`);
  if (v.scorecard) L.push(`scorecard: ${scorecardLine(v.scorecard)}`);
  if (v.prs) {
    const paused = v.prs.filter((p) => p.state === "paused").length;
    const rounds = v.prs.reduce((n, p) => n + p.rounds, 0);
    L.push(`PRs: ${v.prs.length} linked${paused ? `, ${paused} paused` : ""}${rounds ? `, ${plural(rounds, "round")}` : ""} — /pr ${v.name}`);
  }
  if (v.depGroups) {
    const all = v.depGroups.reduce((n, g) => ({ count: n.count + g.count, major: n.major + g.major, failing: n.failing + g.failing }), { count: 0, major: 0, failing: 0 });
    L.push(`dependency updates: ${all.count} (${all.major} major, ${all.failing} failing checks) — /attention ${v.name} deps`);
  }
  for (const r of v.restartGated ?? []) L.push(`restart-gated: ${todoTitle(r.title)}`);

  if (L.length <= o.maxLines) return L.join("\n");
  const keep = Math.max(1, o.maxLines - 1);
  return [...L.slice(0, keep), `… +${L.length - keep} more lines — open the console`].join("\n");
}
