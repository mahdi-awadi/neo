// The golden gate for skill drafts (plan v2 L.2, ADR-0119, D10). A draft (L.1) goes live only when the golden entries
// of its project pass at least as often AND use fewer tokens per verified order with it than without it. "With it" is a
// candidate harness, `skill:<project>:<slug>`: the live config, with the draft placed in each sealed clone's own
// `.claude/skills/<slug>/` (kept out of the clone's git) and the draft's hash in the harness key. "Without it" is the live
// harness. The comparison is the existing golden report (`goldenReport` + `compareHarnesses`) over that project's entries.
//
//   won  + scope project -> the skill goes live in `<project>/<liveDir>/<slug>/SKILL.md` (kept out of git by the local
//                           exclude), the draft goes, one housekeeping line (`skill_promoted`): D10 (a)
//   won  + scope shared  -> one card (`skill_shared`); the engine never writes `~/.claude`: the operator installs it: D10 (b)
//   lost                 -> the draft is deleted; the numbers are recorded (`skill_gate`)
//   no result            -> nothing changes (no entries, partial coverage, no verified run, a hold, a refused batch)
//
// One batch at a time, through the golden runner, under the golden pace and token caps. Deterministic: no model decides.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { raise, type RaiseLedger } from "./attention";
import { ltrIsolate } from "./bidi";
import { ensureLocalExclude } from "./git-local-exclude";
import { goldenFromRow, harnessKey, type GoldenEntry, type HarnessKey } from "./golden";
import { goldenAllows, type GoldenGateDeps } from "./golden-loop";
import { compareHarnesses, goldenReport } from "./golden-report";
import type { LearnSkillsCfg } from "./learn-cfg";
import type { Ledger, ReplayRun } from "./ledger";
import { SKILL_FILE, SKILL_PROPOSED_EVENT } from "./skill-proposals";

export const SKILL_TRIAL_PREFIX = "skill:";
export const SKILL_GATE_EVENT = "skill_gate";
export const SKILL_GATE_OBSERVED_EVENT = "skill_gate_observed";
/** One trial batch started for a draft (its retry gap and cap are counted from these). */
export const SKILL_GATE_BATCH_EVENT = "skill_gate_batch";
const HOUR_MS = 3_600_000;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const skillTrialName = (project: string, slug: string): string => `${SKILL_TRIAL_PREFIX}${project}:${slug}`;

/** `skill:<project>:<slug>` with a plain project name and a slug; anything else is not a trial. */
export function parseSkillTrial(name: string): { project: string; slug: string } | undefined {
  if (!name.startsWith(SKILL_TRIAL_PREFIX)) return undefined;
  const rest = name.slice(SKILL_TRIAL_PREFIX.length);
  const at = rest.lastIndexOf(":");
  const project = rest.slice(0, at);
  const slug = rest.slice(at + 1);
  return at > 0 && PROJECT.test(project) && SLUG.test(slug) ? { project, slug } : undefined;
}

/** The trial's harness config hash: the live one, the slug and the draft's bytes (a changed draft is a new harness). */
export function trialCfgHash(liveCfgHash: string, slug: string, text: string): string {
  return createHash("sha256").update(`${liveCfgHash}|skill|${slug}|${createHash("sha256").update(text).digest("hex")}`).digest("hex");
}

/** The draft's text, or undefined. */
export function readDraft(folder: string, dir: string, slug: string): string | undefined {
  if (!SLUG.test(slug)) return undefined;
  try {
    return readFileSync(join(resolve(folder, dir), slug, SKILL_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/** Place the draft as the clone's own project skill and keep it out of the clone's git. An error text, or undefined. */
export function placeTrialSkill(clonePath: string, slug: string, text: string): string | undefined {
  if (!SLUG.test(slug)) return `bad skill name ${slug}`;
  try {
    const dir = join(clonePath, ".claude", "skills", slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SKILL_FILE), text);
    mkdirSync(join(clonePath, ".git", "info"), { recursive: true });
    // The clone is the runner's own throwaway repository: a plain append to its exclude is enough.
    appendFileSync(join(clonePath, ".git", "info", "exclude"), `\n/.claude/skills/${slug}/\n`);
    return undefined;
  } catch (e) {
    return `the draft could not be placed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export interface SkillVerdict {
  result: "won" | "lost" | "none";
  why: string;
  liveRate?: number;
  trialRate?: number;
  liveTokens?: number;
  trialTokens?: number;
}

/** The deterministic verdict from the existing golden report over the given entries. */
export function skillVerdict(entries: GoldenEntry[], runs: ReplayRun[], live: HarnessKey, trial: HarnessKey): SkillVerdict {
  if (entries.length === 0) return { result: "none", why: "no golden entries" };
  const cmp = compareHarnesses(goldenReport(entries, runs), live, trial);
  if ("problem" in cmp) return { result: "none", why: cmp.problem };
  const a = cmp.total.a;
  const b = cmp.total.b;
  if (a.oneRunRate === null || b.oneRunRate === null || a.tokensPerVerified === null || b.tokensPerVerified === null) {
    // No verified run on a side: the token rule cannot be read. A lower pass rate still loses.
    if (a.oneRunRate !== null && b.oneRunRate !== null && b.oneRunRate < a.oneRunRate) return { result: "lost", why: "passes less often", liveRate: a.oneRunRate, trialRate: b.oneRunRate };
    return { result: "none", why: "no verified run to compare tokens" };
  }
  const nums = { liveRate: a.oneRunRate, trialRate: b.oneRunRate, liveTokens: a.tokensPerVerified, trialTokens: b.tokensPerVerified };
  if (b.oneRunRate < a.oneRunRate) return { result: "lost", why: "passes less often", ...nums };
  if (b.tokensPerVerified >= a.tokensPerVerified) return { result: "lost", why: "does not use fewer tokens per verified order", ...nums };
  return { result: "won", why: "passes as often and uses fewer tokens per verified order", ...nums };
}

export interface Draft { project: string; folder: string; slug: string; scope: "project" | "shared"; todo?: number }

/** The drafts still waiting for the gate: proposed, with no final gate event, and still on disk. Oldest first. */
export function pendingDrafts(ledger: Pick<Ledger, "listEvents">, cfg: Pick<LearnSkillsCfg, "dir">): Draft[] {
  const key = (p: unknown, s: unknown): string => `${String(p)}\u0000${String(s)}`;
  const settled = new Set(ledger.listEvents({ kind: SKILL_GATE_EVENT, limit: 5000 }).map((e) => key(e.data?.project, e.data?.slug)));
  const out: Draft[] = [];
  const seen = new Set<string>();
  for (const e of [...ledger.listEvents({ kind: SKILL_PROPOSED_EVENT, limit: 5000 })].sort((x, y) => x.at - y.at || (x.id ?? 0) - (y.id ?? 0))) {
    const { project, slug, scope, todo } = e.data ?? {};
    if (typeof project !== "string" || typeof slug !== "string" || !SLUG.test(slug) || !e.folder) continue;
    const k = key(project, slug);
    if (settled.has(k) || seen.has(k) || readDraft(e.folder, cfg.dir, slug) === undefined) continue;
    seen.add(k);
    out.push({ project, folder: e.folder, slug, scope: scope === "shared" ? "shared" : "project", ...(typeof todo === "number" ? { todo } : {}) });
  }
  return out;
}

/** The folder of the newest draft event of a project's slug (the trial candidate's lookup). */
export function draftFolder(ledger: Pick<Ledger, "listEvents">, project: string, slug: string): string | undefined {
  const rows = ledger.listEvents({ kind: SKILL_PROPOSED_EVENT, limit: 5000 }).filter((e) => e.data?.project === project && e.data?.slug === slug && e.folder);
  return rows.sort((a, b) => b.at - a.at)[0]?.folder;
}

export interface SkillGateDeps {
  cfg: () => LearnSkillsCfg;
  /** The golden loop's own seam (replay config, runner, harness by candidate, pace and guard). */
  golden: GoldenGateDeps;
  ledger: Pick<Ledger, "listEvents" | "recordEvent"> & RaiseLedger;
  now: () => number;
  /** Test seam: the folder a draft lives in (default: the folder its event recorded). */
  folderOf?: (d: Draft) => string;
  /** Test seam (default `ensureLocalExclude`). */
  exclude?: (folder: string, line: string) => { error: string } | undefined;
}

const pct = (v: number | undefined): string => (v === undefined ? "n/a" : ltrIsolate(`${Math.round(v * 1000) / 10}%`));
const tok = (v: number | undefined): string => (v === undefined ? "n/a" : ltrIsolate(Math.round(v)));

/** One pass: at most one batch started or one draft settled. Returns a line saying what happened (for the log). */
export function skillGateTick(d: SkillGateDeps): string {
  const cfg = d.cfg();
  if (cfg.gate === "off") return "skill gate off";
  const replay = d.golden.replay();
  if (!replay.enabled || !replay.golden.enabled) return "replay or golden runs are off";
  const cohort = replay.golden.cohort;
  const entriesAll = d.golden.ledger.goldenEntries(cohort).map(goldenFromRow).filter((e): e is GoldenEntry => e !== undefined);
  const observed = new Set(d.ledger.listEvents({ kind: SKILL_GATE_OBSERVED_EVENT, limit: 5000 }).map((e) => `${String(e.data?.project)}\u0000${String(e.data?.slug)}\u0000${String(e.data?.would)}`));
  for (const draft of pendingDrafts(d.ledger, cfg)) {
    const folder = d.folderOf?.(draft) ?? draft.folder;
    const entries = entriesAll.filter((e) => e.project === draft.project);
    if (entries.length === 0) continue;
    const live = d.golden.harness();
    const trialName = skillTrialName(draft.project, draft.slug);
    const trial = d.golden.harness(trialName);
    if ("error" in live || "error" in trial) continue;
    const liveKey = harnessKey(live.sha, live.cfgHash);
    const trialKey = harnessKey(trial.sha, trial.cfgHash);
    const runs = d.golden.ledger.replayRunsByHarness(cohort);
    const v = skillVerdict(entries, runs, liveKey, trialKey);
    if (v.result === "none") {
      const missing = (key: HarnessKey): number[] => entries.filter((e) => !runs.some((r) => r.todoId === e.todoId && r.grade !== undefined && harnessKey(r.harnessSha, r.harnessCfg) === key)).map((e) => e.todoId);
      const liveMissing = missing(liveKey);
      const only = liveMissing.length > 0 ? liveMissing : missing(trialKey);
      if (only.length === 0) continue; // covered but not decidable (no verified run): wait for more runs
      if (cfg.gate !== "on") return `observe: would run ${only.length} golden entries for ${draft.slug}`;
      const now = d.now();
      const started = d.ledger.listEvents({ kind: SKILL_GATE_BATCH_EVENT, limit: 5000 }).filter((e) => e.data?.project === draft.project && e.data?.slug === draft.slug);
      if (started.some((e) => now - e.at < cfg.batchRetryHours * HOUR_MS)) continue;
      if (started.length >= cfg.maxBatches) {
        d.ledger.recordEvent(SKILL_GATE_EVENT, { folder, at: now, data: { project: draft.project, slug: draft.slug, scope: draft.scope, result: "unproven", why: `${started.length} batches gave no result: ${v.why}` } });
        return `skill ${draft.slug} unproven after ${started.length} batches`;
      }

      const allow = goldenAllows(d.golden);
      if (!allow.ok) return `held: ${allow.reason}`;
      const runner = d.golden.runner();
      if (!runner) return "no replay runner";
      const r = runner.run(cohort, undefined, { only, repeat: replay.golden.runsPerEntry, allowNext: () => goldenAllows(d.golden), ...(liveMissing.length > 0 ? {} : { candidate: trialName }) });
      if ("refused" in r) return `batch refused: ${r.refused}`;
      d.ledger.recordEvent(SKILL_GATE_BATCH_EVENT, { folder, at: now, data: { project: draft.project, slug: draft.slug, side: liveMissing.length > 0 ? "live" : "trial", batch: r.batch } });
      return `batch ${r.batch} for ${draft.slug}`;
    }
    const nums = { liveRate: v.liveRate, trialRate: v.trialRate, liveTokens: v.liveTokens, trialTokens: v.trialTokens };
    const base = { project: draft.project, slug: draft.slug, scope: draft.scope, why: v.why, live: liveKey, trial: trialKey, ...nums };
    const would = v.result === "lost" ? "lost" : draft.scope === "shared" ? "card" : "promoted";
    if (cfg.gate !== "on") {
      const k = `${draft.project}\u0000${draft.slug}\u0000${would}`;
      if (!observed.has(k)) d.ledger.recordEvent(SKILL_GATE_OBSERVED_EVENT, { folder, data: { ...base, would } });
      continue;
    }
    return settle(d, cfg, draft, folder, would, base);
  }
  return "nothing to do";
}

function settle(d: SkillGateDeps, cfg: LearnSkillsCfg, draft: Draft, folder: string, would: "lost" | "card" | "promoted", base: Record<string, unknown>): string {
  const now = d.now();
  const draftDir = join(resolve(folder, cfg.dir), draft.slug);
  const numbers = `pass ${pct(base.liveRate as number | undefined)} → ${pct(base.trialRate as number | undefined)}, tokens per verified order ${tok(base.liveTokens as number | undefined)} → ${tok(base.trialTokens as number | undefined)}`;
  if (would === "lost") {
    rmSync(draftDir, { recursive: true, force: true });
    d.ledger.recordEvent(SKILL_GATE_EVENT, { folder, at: now, data: { ...base, result: "lost" } });
    return `skill ${draft.slug} lost (${numbers}); draft deleted`;
  }
  if (would === "card") {
    raise(d.ledger, {
      project: draft.project, folder, source: "learn", kind: "skill_shared", key: `skill:${draft.slug}`, severity: "high",
      title: `Skill "${draft.slug}" proved itself on the golden set: install it for every project?`,
      detail: `${numbers}. The draft is ${join(cfg.dir, draft.slug, SKILL_FILE)} in ${draft.project}. Neo never writes ~/.claude: copy it to ~/.claude/skills/${draft.slug}/ to install it, or dismiss this item.`,
      facts: { slug: draft.slug, numbers },
    }, now);
    d.ledger.recordEvent(SKILL_GATE_EVENT, { folder, at: now, data: { ...base, result: "card" } });
    return `skill ${draft.slug} won; a card asks the operator`;
  }
  const text = readDraft(folder, cfg.dir, draft.slug);
  const liveRoot = resolve(folder, cfg.liveDir);
  const liveDir = join(liveRoot, draft.slug);
  if (text === undefined || !liveDir.startsWith(liveRoot + sep)) return `skill ${draft.slug}: the draft is gone`;
  if (existsSync(liveDir)) {
    d.ledger.recordEvent(SKILL_GATE_EVENT, { folder, at: now, data: { ...base, result: "exists" } });
    return `skill ${draft.slug} won, but a live skill with that name exists; nothing changed`;
  }
  mkdirSync(liveDir, { recursive: true });
  writeFileSync(join(liveDir, SKILL_FILE), text, { flag: "wx" });
  const ex = (d.exclude ?? ensureLocalExclude)(folder, `/${cfg.liveDir.replace(/\/+$/, "")}/${draft.slug}/`);
  if (ex?.error) {
    // An untracked skill would dirty the project tree (and stall its queue): not live without the exclude.
    rmSync(liveDir, { recursive: true, force: true });
    return `skill ${draft.slug} won, but its folder could not be kept out of git: ${ex.error}`;
  }
  rmSync(draftDir, { recursive: true, force: true });
  raise(d.ledger, {
    project: draft.project, folder, source: "learn", kind: "skill_promoted", key: `skill:${draft.slug}`, severity: "low",
    title: `New skill "${draft.slug}" is live in ${draft.project}`,
    detail: `${numbers}. It is in ${join(cfg.liveDir, draft.slug, SKILL_FILE)} (not committed).`,
    facts: { slug: draft.slug, numbers },
  }, now);
  d.ledger.recordEvent(SKILL_GATE_EVENT, { folder, at: now, data: { ...base, result: "promoted" } });
  return `skill ${draft.slug} promoted in ${draft.project}`;
}
