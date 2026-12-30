/** Execute judge (ADR-0034): before an Execute tap queues a todo, decide it from facts the engine can
 *  read. The facts are the plan file on disk, git (which folders are one repository), the ledger
 *  (active todos, plan rows) and the registry (live sessions). The result is a verdict:
 *  - done: nothing left to do.
 *  - busy: the design is already queued or running in this repository.
 *  - choose: a spec has several open plans.
 *  - run: run this plan in this folder.
 *  Pure reads, no AI, no side effects: `applyPlanAction` acts on the verdict. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Ledger, PlanRow, TodoRow, TodoStatus } from "./ledger";
import type { Registry } from "./registry";
import { git as defaultGit, type GitRunner } from "./git-read";
import type { PlansCfg } from "./plans";

/** One checkbox step of a plan: ticked or not, and its text. Outside ``` fences only. */
export interface PlanStep {
  done: boolean;
  text: string;
}

export function planSteps(md: string): PlanStep[] {
  const out: PlanStep[] = [];
  let fenced = false;
  for (const line of md.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const m = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(line);
    if (m) out.push({ done: m[1] !== " ", text: m[2]! });
  }
  return out;
}

/** A step a worker must not do alone (push, deploy, restart, ask the operator…): config patterns. */
export function gatedStep(text: string, cfg: Pick<PlansCfg, "gatedStepPatterns">): boolean {
  return cfg.gatedStepPatterns.some((p) => new RegExp(p, "i").test(text));
}

/** A repository: `key` is its git common dir (shared by every worktree), `main` its main worktree.
 *  A folder git cannot read is its own repository. */
export interface RepoId {
  key: string;
  main: string;
}

export function commonDirOf(folder: string, git: GitRunner = defaultGit): string | undefined {
  const common = git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.replace(/\n$/, "");
  return common ? resolve(common) : undefined;
}

export function mainWorktreeOf(folder: string, git: GitRunner = defaultGit): string {
  // The main worktree is always the first entry of the list.
  const first = /^worktree (.+)$/m.exec(git(folder, ["worktree", "list", "--porcelain"]) ?? "")?.[1];
  return first ?? folder;
}

export function repoOf(folder: string, git: GitRunner = defaultGit): RepoId {
  const key = commonDirOf(folder, git);
  return key ? { key, main: mainWorktreeOf(folder, git) } : { key: folder, main: folder };
}

/** A file under a `specs/` folder is a spec; anything else under the plan paths is a plan. */
export function isSpec(path: string): boolean {
  return path.split("/").includes("specs");
}

/** Spec paths a text names (`docs/superpowers/specs/x.md`). */
export function specRefs(md: string): string[] {
  return [...new Set([...md.matchAll(/[\w./-]*specs\/[\w./-]+\.md/g)].map((m) => m[0].replace(/^\.\//, "")))];
}

function readText(path: string, maxBytes: number): string | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const text = readFileSync(path, "utf8");
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Trusted bounded reader. A supplied reader is authoritative, including failure/absence. */
export type PlanReader = (folder: string, path: string, maxBytes: number) => string | undefined;
/** Known absence is { exists: false }; undefined or a throw means metadata is unavailable. */
export type PlanFileFacts = (folder: string, path: string, maxBytes: number) => { exists: boolean; mtimeMs?: number } | undefined;

export function readPlanText(folder: string, path: string, maxBytes: number, reader?: PlanReader): string | undefined {
  try {
    const text = reader ? reader(folder, path, maxBytes) : readText(join(folder, path), maxBytes);
    return typeof text === "string" && Buffer.byteLength(text, "utf8") <= maxBytes ? text : undefined;
  } catch {
    return undefined;
  }
}

/** How far a plan file is: ticked, total, and how many unticked steps are operator-gated. `finished`:
 *  it has steps and none is left that a worker may do. */
export interface Progress {
  done: number;
  total: number;
  gated: number;
  finished: boolean;
}
function progressOf(md: string, cfg: PlansCfg): Progress {
  const steps = planSteps(md);
  const open = steps.filter((s) => !s.done);
  const gated = open.filter((s) => gatedStep(s.text, cfg)).length;
  return { done: steps.length - open.length, total: steps.length, gated, finished: steps.length > 0 && gated === open.length };
}

/** A plan file's progress. A file with boxes counts its own. One with no boxes (the W1/W2 plans: "progress
 *  is ticked in the spec's §N") takes the progress of the specs it names that have boxes; with none, it
 *  has no progress and is never finished. `folder` is where the spec paths resolve. */
export function planProgress(folder: string, md: string, cfg: PlansCfg, readPlan?: PlanReader): Progress {
  const own = progressOf(md, cfg);
  if (own.total > 0) return own;
  const specs = specRefs(md)
    .filter(isSpec)
    .map((ref) => progressOf(readPlanText(folder, ref, cfg.maxBytes, readPlan) ?? "", cfg))
    .filter((p) => readPlan !== undefined || p.total > 0);
  return specs.length ? sumProgress(specs) : own;
}

/** The plans of a spec, added up: finished when every one is. */
function sumProgress(plans: Progress[]): Progress {
  return plans.reduce((a, p) => ({ done: a.done + p.done, total: a.total + p.total, gated: a.gated + p.gated, finished: a.finished && p.finished }), { done: 0, total: 0, gated: 0, finished: true });
}

/** The design unit's progress when it is finished on disk, else undefined (ADR-0034 rules 1 and 4;
 *  the plan registry's first sight, ADR-0035). A plan is judged by its own steps (`content`); a spec
 *  by the plans that name it, when it has at least one and every one is finished. */
export function finishedUnit(cfg: PlansCfg, folder: string, path: string, content: string, git: GitRunner = defaultGit, readPlan?: PlanReader, listPlans?: (folder: string, globs: readonly string[]) => readonly string[]): Progress | undefined {
  if (!isSpec(path)) {
    const p = planProgress(folder, content, cfg, readPlan);
    return p.finished ? p : undefined;
  }
  const plans = plansOfSpec(folder, path, cfg, git, readPlan, listPlans).map((p) => planProgress(folder, readPlanText(folder, p, cfg.maxBytes, readPlan) ?? "", cfg, readPlan));
  const sum = sumProgress(plans);
  return plans.length > 0 && sum.finished ? sum : undefined;
}

/** The plan files in `folder` (tracked or untracked, not ignored) whose text names `spec`. */
function plansOfSpec(folder: string, spec: string, cfg: PlansCfg, git: GitRunner, readPlan?: PlanReader, listPlans?: (folder: string, globs: readonly string[]) => readonly string[]): string[] {
  const candidates = listPlans ? listPlans(folder, cfg.paths) : (git(folder, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...cfg.paths.map((g) => `:(glob)${g}`)]) ?? "").split("\0");
  const matchers = cfg.paths.map((g) => new Bun.Glob(g));
  return [...new Set(candidates)]
    .filter((p) => p && !isSpec(p) && matchers.some((m) => m.match(p)))
    .filter((p) => {
      const text = readPlanText(folder, p, cfg.maxBytes, readPlan);
      // An unreadable private candidate cannot prove that a spec is finished.
      return text?.includes(spec) || (readPlan !== undefined && text === undefined);
    })
    .sort();
}

export interface JudgeDeps {
  ledger: Ledger;
  cfg: PlansCfg;
  registry?: Registry;
  git?: GitRunner;
  readPlan?: PlanReader;
  planFileFacts?: PlanFileFacts;
}

export type ExecuteVerdict =
  | { kind: "unavailable"; reason: string }
  | { kind: "run"; path: string; folder: string; notes: string[] }
  | { kind: "done"; path: string; progress: Progress }
  | { kind: "busy"; path: string; where: string }
  | { kind: "choose"; spec: string; plans: Array<{ path: string; progress: Progress }> };

const ACTIVE: TodoStatus[] = ["queued", "running", "retry", "waiting"];
const TODO_STATE: Record<string, string> = { queued: "queued", running: "running", retry: "waiting to retry", waiting: "waiting on a decision" };

/** Decide one Execute (ADR-0034). `anyway`: the operator's Run anyway, which skips only the done check.
 *  `after`: the operator's Run after it, which skips only the busy check (the queue runs it behind). */
export function judgeExecute(deps: JudgeDeps, plan: PlanRow, opts: { anyway?: boolean; after?: boolean; now?: number } = {}): ExecuteVerdict {
  let unavailable = false;
  const readPlan: PlanReader | undefined = deps.readPlan ? (folder, path, maxBytes) => {
    try {
      const text = deps.readPlan!(folder, path, maxBytes);
      if (text !== undefined && Buffer.byteLength(text, "utf8") > maxBytes) { unavailable = true; return undefined; }
      return text;
    } catch { unavailable = true; return undefined; }
  } : undefined;
  const planFileFacts: PlanFileFacts | undefined = deps.planFileFacts ? (folder, path, maxBytes) => {
    try {
      const facts = deps.planFileFacts!(folder, path, maxBytes);
      if (!facts) unavailable = true;
      return facts;
    } catch { unavailable = true; return undefined; }
  } : undefined;
  const verdict = judgeAvailable({ ...deps, readPlan, planFileFacts }, plan, opts);
  return unavailable ? { kind: "unavailable", reason: "Plan files or metadata are unavailable — nothing started. Try Execute again when the workspace is readable." } : verdict;
}

function judgeAvailable(deps: JudgeDeps, plan: PlanRow, opts: { anyway?: boolean; after?: boolean; now?: number }): ExecuteVerdict {
  const git = deps.git ?? defaultGit;
  const { cfg, ledger, readPlan } = deps;
  const facts = (folder: string, path: string) => {
    if (deps.planFileFacts) {
      try { return deps.planFileFacts(folder, path, cfg.maxBytes); } catch { return undefined; }
    }
    if (readPlan) return { exists: readPlanText(folder, path, cfg.maxBytes, readPlan) !== undefined };
    return undefined;
  };
  const now = opts.now ?? Date.now();
  const repos = new Map<string, RepoId>();
  const repo = (folder: string) => {
    let r = repos.get(folder);
    if (!r) repos.set(folder, (r = repoOf(folder, git)));
    return r;
  };
  const home = repo(plan.folder);
  const notes: string[] = [];

  // Where it runs: the main checkout when the file is there, else the worktree that has it (rule 3).
  const folder = home.main !== plan.folder && (readPlan || deps.planFileFacts ? facts(home.main, plan.path)?.exists : existsSync(join(home.main, plan.path))) ? home.main : plan.folder;
  if (folder !== plan.folder) notes.push(`in ${folder}, the main checkout of this repository`);
  else if (home.main !== plan.folder) notes.push(`in ${folder}: the plan exists only on this worktree's branch`);

  // The design unit (rule 4): a spec resolves to its plan; a plan carries the spec it names.
  let target = plan.path;
  let unit: string[];
  if (isSpec(plan.path)) {
    const plans = plansOfSpec(folder, plan.path, cfg, git, readPlan).map((path) => ({ path, progress: planProgress(folder, readPlanText(folder, path, cfg.maxBytes, readPlan) ?? "", cfg, readPlan) }));
    unit = [plan.path, ...plans.map((p) => p.path)];
    const candidates = opts.anyway ? plans : plans.filter((p) => !p.progress.finished);
    if (candidates.length > 1) return { kind: "choose", spec: plan.path, plans: candidates };
    if (candidates.length === 1) {
      target = candidates[0]!.path;
      notes.push(`the plan of spec ${plan.path}`);
    } else if (plans.length > 0) {
      return { kind: "done", path: plan.path, progress: sumProgress(plans.map((p) => p.progress)) };
    }
  } else {
    unit = [plan.path, ...specRefs(readPlanText(folder, plan.path, cfg.maxBytes, readPlan) ?? "")];
  }

  // The file is the truth (rule 1): read it now, not the row's last count.
  if (!opts.anyway) {
    const progress = planProgress(folder, readPlanText(folder, target, cfg.maxBytes, readPlan) ?? "", cfg, readPlan);
    if (progress.finished) return { kind: "done", path: target, progress };
  }

  if (opts.after) return { kind: "run", path: target, folder, notes: [...notes, "after the work that holds it"] };

  // Already in hand anywhere in this repository (rule 2).
  const inUnit = (path: string | undefined) => path !== undefined && unit.includes(path);
  const named = (text: string | undefined) => !!text && unit.some((p) => text.includes(p));
  const sameRepo = (f: string) => repo(f).key === home.key;
  for (const t of ledger.listTodos({ statuses: ACTIVE, limit: 500 })) {
    if (!sameRepo(t.folder)) continue;
    const row = t.planId !== undefined ? ledger.planById(t.planId) : undefined;
    if (inUnit(row?.path) || named(t.brief)) return { kind: "busy", path: target, where: todoWhere(t) };
  }
  // A session in this repository: the plan named in its order or current turn, or its file ticked
  // there within the active window. Spec paths are left out of the name match when the unit has a
  // plan: the session that wrote the plan named the spec in its order.
  const planPaths = unit.filter((p) => !isSpec(p));
  const names = (planPaths.length ? planPaths : unit).map((p) => basename(p));
  const windowMs = cfg.activeWindowMinutes * 60_000;
  for (const s of deps.registry?.list() ?? []) {
    if (s.status !== "running" || !sameRepo(s.order.folder)) continue;
    const reg = deps.registry!;
    const texts = [s.order.task, ...[reg.causeOf(s.id), ...reg.pendingCauses(s.id)].map((c) => (c ? ledger.messageById(c.msgId)?.content : undefined))];
    if (texts.some((x) => !!x && names.some((n) => x.includes(n)))) return { kind: "busy", path: target, where: `session ${s.name} (${s.order.folder}) is executing it` };
    // The file's own mtime, not the ledger row's updatedAt: the engine writes rows too (a card
    // send, a refused tap), but only work on the plan changes the file.
    const ticked = planPaths.map((path) => {
      if (!readPlan && !deps.planFileFacts) return tickedAt(join(s.order.folder, path), cfg.maxBytes);
      const text = readPlanText(s.order.folder, path, cfg.maxBytes, readPlan);
      return text && planSteps(text).some((step) => step.done) ? facts(s.order.folder, path)?.mtimeMs : undefined;
    }).find((at) => at !== undefined && now - at <= windowMs);
    if (ticked !== undefined) return { kind: "busy", path: target, where: `session ${s.name} (${s.order.folder}) ticked it ${Math.max(1, Math.round((now - ticked) / 60_000))}m ago` };
  }
  return { kind: "run", path: target, folder, notes };
}

/** When a plan file with at least one ticked step was last written, else undefined. */
function tickedAt(path: string, maxBytes: number): number | undefined {
  const md = readText(path, maxBytes);
  if (!md || !planSteps(md).some((s) => s.done)) return undefined;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

function todoWhere(t: TodoRow): string {
  return `${TODO_STATE[t.status] ?? t.status} as todo #${t.id} in ${t.folder}`;
}

/** The operator's reply for a verdict that starts nothing. */
export function verdictText(v: Exclude<ExecuteVerdict, { kind: "run" }>): string {
  switch (v.kind) {
    case "unavailable":
      return v.reason;
    case "done": {
      const p = v.progress;
      const gated = p.gated ? `; ${p.gated} operator-gated step${p.gated === 1 ? "" : "s"} left for you` : "";
      return `✅ ${v.path} is already done — ${p.done}/${p.total} steps ticked${gated}. Nothing new started. Tap Run anyway to run it again.`;
    }
    case "busy":
      return v.where.startsWith("session ")
        ? `⏳ ${v.path}: ${v.where}. Nothing new started. Tap Run after it to queue the build behind it.`
        : `⏳ ${v.path} is already ${v.where}. Nothing new started. Tap Run after it to queue the build behind it.`;
    case "choose":
      return `📄 ${v.spec} has ${v.plans.length} open plans. Nothing started — Execute the plan you want:\n${v.plans.map((p) => `• ${p.path} (${p.progress.done}/${p.progress.total})`).join("\n")}`;
  }
}
