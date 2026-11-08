/** The repo scan (ADR-0018, spec §7): every tracked repo, one at a time — the git producer and the
 *  GitHub producer, each reconciled for that project (a kind whose read failed keeps its rows), and a
 *  `meta` row per project (`gh:<project>`: last scan, last good scan, counts, error) for the
 *  dashboard; then the optional per-project probes (probe.ts: `probe:<project>` health,
 *  `deploy:<project>` deployed version). A heartbeat step starts it every `github.scanEveryMs`.
 *  Plain code, no AI. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { AttentionDraft, Ledger } from "../ledger";
import type { Registry } from "../registry";
import type { GitRead } from "../git-read";
import type { ReposCfg } from "../history/defaults";
import type { RepoTarget } from "../history/repo-feed";
import { autoMemoryDir } from "../memory-dir";
import { raise, reconcileScan } from "../attention";
import { ENVIRONMENTS, type DeployTarget } from "../deploy-types";
import type { AttentionCfg } from "./engine";
import { gitDrafts, type ProjectCfg } from "./git";
import { DEFAULT_GITHUB_CFG, githubDrafts } from "./github";
import { probeDeploy, probeHealth, type DeployMeta, type Fetcher, type ProbeMeta } from "./probe";
import type { PrCfg } from "../pr-cfg";
import { syncLinks, type LinkSyncDeps } from "../pr-links";
import type { PrFacts, PrLink } from "../pr-types";
import { createCatalogSync, type CatalogSync } from "../catalog-sync";
import type { CatalogCfg } from "../changeset-cfg";

const HOUR = 3_600_000;

export interface ScanDeps {
  ledger: Ledger;
  registry: Registry;
  read: GitRead;
  /** Repos under this root are tracked (plus Neo itself). */
  workRoot: string;
  neoFolder: string;
  attention: AttentionCfg;
  projects: Record<string, ProjectCfg>;
  now: () => number;
  /** Bound on each probe HTTP call (the daemon passes `github.callTimeoutMs`, the git reads' bound). */
  probeTimeoutMs?: number;
  /** The probes' HTTP seam (default: global fetch). */
  fetch?: Fetcher;
  /** The project's deploy targets from the registry (W5 T22, ADR-0095). A project with none is probed from its
   *  top-level fields exactly as before; with some, each environment is probed and the primary is mirrored to the
   *  old `probe:<project>` / `deploy:<project>` keys. Absent = none. */
  deployTargets?: (project: string) => readonly DeployTarget[];
  /** `deploy.undeployedNoticeHours`, read live; 0 or absent = no `undeployed` item. */
  undeployedNoticeHours?: () => number;
  /** The `pr` config, read live (ADR-0097). Absent = the defaults, which are off: no link step. */
  pr?: () => PrCfg;
  /** The customer-lineage check of the link rule (default: the history firewall over the ledger). */
  allowed?: LinkSyncDeps["allowed"];
  /** Sends the merge notice (`pr-notice.ts` `sendNotice`, wired by the daemon). Absent = it is not sent and the
   *  claim is released, so a later scan with a notice sends it. */
  notice?: LinkSyncDeps["notice"];
  /** The catalogue sync (W6 §4.3): the `catalog` config read live and the folder rule. Absent or `enabled: false` = no
   *  read and no item. */
  catalog?: { cfg: () => CatalogCfg; projectExists: (name: string) => boolean };
}

/** What `gh:<project>` holds. */
export interface ScanMeta {
  lastScanAt: number;
  /** The last scan in which every read worked. */
  lastGoodAt?: number;
  github: boolean;
  counts: Record<string, number>;
  error?: string;
  /** The last github_scan_error event (one per project per hour). */
  errorEventAt?: number;
}

/** The repos to scan: each folder the ledger has worked in that is a repo's top folder under
 *  `workRoot` (not a sub-folder, not a linked worktree — those show as `worktree` items of their
 *  repo), plus Neo itself. Sorted, so a scan's order is stable. */
export async function trackedRepos(d: Pick<ScanDeps, "ledger" | "read" | "workRoot" | "neoFolder">): Promise<string[]> {
  const root = resolve(d.workRoot);
  const candidates = new Set([...d.ledger.folders(), d.neoFolder].map((f) => resolve(f)));
  const out: string[] = [];
  for (const f of [...candidates].sort()) {
    if ((f !== resolve(d.neoFolder) && !f.startsWith(`${root}/`)) || !existsSync(f)) continue;
    const r = await d.read.git(f, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"]);
    if (!r.ok) continue;
    const [top, gitDir, common] = r.out.trim().split("\n");
    if (resolve(top ?? "") === f && resolve(f, gitDir ?? "") === resolve(f, common ?? "")) out.push(f);
  }
  return out;
}

/** The repo feed's targets (W7 §5.1): the tracked repos filtered by `history.repos.include` (empty = all) and `exclude`
 *  (project = the folder's base name, as the git producer names it), each with its auto-memory folder. A tracked repo is
 *  a main checkout, so its git common root is the folder itself. */
export async function repoTargets(
  d: Pick<ScanDeps, "ledger" | "read" | "workRoot" | "neoFolder"> & { repos: Pick<ReposCfg, "include" | "exclude">; env: Record<string, string | undefined>; home?: string },
): Promise<RepoTarget[]> {
  const include = new Set(d.repos.include);
  const exclude = new Set(d.repos.exclude);
  const out: RepoTarget[] = [];
  const tracked = await trackedRepos(d);
  for (const folder of tracked) {
    const project = basename(folder);
    if ((include.size && !include.has(project)) || exclude.has(project)) continue;
    const memoryDir = autoMemoryDir(folder, { env: d.env, home: d.home ?? homedir(), gitCommonRoot: () => folder, trackedFolders: () => tracked });
    out.push({ project, folder, ...(memoryDir ? { memoryDir } : {}) });
  }
  return out;
}

/** One pass over every tracked repo. Each project is its own unit: a failure is in its meta row and
 *  never stops the others. */
export async function runScan(d: ScanDeps): Promise<void> {
  const scanned = new Set<string>();
  const tracked = await trackedRepos(d);
  const catalog = d.catalog ? createCatalogSync({ ledger: d.ledger, read: d.read, now: d.now, ...d.catalog }) : undefined;
  for (const folder of tracked) {
    const project = basename(folder);
    scanned.add(project);
    try {
      await scanProject(d, folder, project, catalog);
    } catch (e) {
      writeMeta(d, project, { github: true, counts: {}, error: e instanceof Error ? e.message : String(e) });
    }
  }
  catalog?.graphStep();
  // A configured project the scan no longer tracks: its probe rows say nothing current.
  for (const project of Object.keys(d.projects)) {
    if (scanned.has(project)) continue;
    d.ledger.deleteMeta(`probe:${project}`);
    d.ledger.deleteMeta(`deploy:${project}`);
    for (const env of ENVIRONMENTS) {
      d.ledger.deleteMeta(`probe:${project}:${env}`);
      d.ledger.deleteMeta(`deploy:${project}:${env}`);
    }
  }
  // A repo that is gone (deleted or moved): nothing there needs the operator any more.
  for (const source of ["git", "github"] as const) {
    for (const project of d.ledger.attentionProjects(source)) {
      if (scanned.has(project)) continue;
      const rows = d.ledger.attentionRows(project, source);
      if (rows.length && rows.every((r) => !existsSync(r.folder))) reconcileScan(d.ledger, source, project, [], new Set(), d.now());
    }
  }
}

async function scanProject(d: ScanDeps, folder: string, project: string, catalog?: CatalogSync): Promise<void> {
  const now = d.now();
  const cfg = d.projects[project] ?? {};
  const openDirty = d.ledger.attentionRows(project, "git").find((r) => r.kind === "dirty" && r.key === folder && r.resolvedAt === undefined);
  const git = await gitDrafts(d.read, {
    folder,
    project,
    cfg,
    staleBranchDays: d.attention.staleBranchDays,
    worktreeIdleHours: d.attention.worktreeIdleHours,
    now,
    sessionIn: (f) => d.registry.findByFolder(f)?.status === "running",
    lastWorkAt: (f) => d.ledger.lastOrderAt(f),
    dirtyHigh: openDirty?.severity === "high",
    ...(openDirty?.severity === "high" ? { dirtyKeep: { title: openDirty.title, ...(openDirty.detail ? { detail: openDirty.detail } : {}) } } : {}),
  });
  reconcileScan(d.ledger, "git", project, git.drafts, new Set([...git.failed, ...git.kept]), now);
  const pr = d.pr?.();
  const gh = await githubDrafts(d.read, { folder, project, cfg, tracked: git.tracked, ...(pr ? { pr } : {}) });
  reconcileScan(d.ledger, "github", project, gh.drafts, new Set([...gh.failed, ...gh.partial, ...gh.unavailable]), now);
  const linkError = pr?.links.enabled && gh.github && !gh.failed.has("pr_open") ? await linkStep(d, pr, folder, project, gh.prs) : undefined;
  const counts: Record<string, number> = {};
  for (const x of [...git.drafts, ...gh.drafts]) counts[x.kind] = (counts[x.kind] ?? 0) + 1;
  const failed = [...git.failed, ...gh.failed];
  const error = failed.length ? gh.error ?? `could not read: ${failed.join(", ")}` : linkError;
  writeMeta(d, project, { github: gh.github, counts, ...(error ? { error } : {}) }, failed.length === 0);
  // Its own unit: a fault is the catalogue meta row's error, never the scan's (spec §4.3).
  await catalog?.step({ folder, project, ...(git.tracked[0] ? { base: git.tracked[0] } : {}) });
  await runProbes(d, folder, project, cfg, git.tracked);
}

/** The link step (ADR-0097, spec §4): one guarded unit after the GitHub reconcile, once per repository the project's
 *  PRs and links name. A fault or an unreadable PR is one error line for the scan's meta row, never a scan failure.
 *  Only called after a good PR list read: nothing is linked or ended from a failed one. */
async function linkStep(d: ScanDeps, pr: PrCfg, folder: string, project: string, open: PrFacts[]): Promise<string | undefined> {
  const repos = new Set<string>(open.map((p) => p.repo).filter(Boolean));
  for (const l of d.ledger.prLinks({ project })) repos.add(l.repo);
  const errors: string[] = [];
  try {
    for (const repo of [...repos].sort()) {
      const r = await syncLinks(
        {
          ledger: d.ledger, read: d.read, cfg: () => pr, now: d.now,
          notice: d.notice ?? (async (_l: PrLink) => false), ...(d.allowed ? { allowed: d.allowed } : {}),
        },
        { folder, project, repo, open: open.filter((p) => p.repo === repo) },
      );
      errors.push(...r.errors);
    }
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
  }
  return errors.length ? `PR links: ${errors.slice(0, 3).join("; ")}` : undefined;
}

/** The optional probes of one project (probe.ts). An unconfigured probe makes no call and leaves no
 *  row (a row left from an earlier config is removed). The deploy branch is `deployBranch`, else the
 *  git producer's base branch (the first tracked branch). Never throws. */
async function runProbes(d: ScanDeps, folder: string, project: string, cfg: ScanDeps["projects"][string], tracked: string[]): Promise<void> {
  const timeoutMs = d.probeTimeoutMs ?? DEFAULT_GITHUB_CFG.callTimeoutMs;
  const now = d.now();
  const targets = d.deployTargets?.(project) ?? [];
  if (targets.length) return runEnvProbes(d, folder, project, cfg, tracked, targets, timeoutMs);
  const [health, deploy] = await Promise.all([
    cfg.healthUrl ? probeHealth({ url: cfg.healthUrl, timeoutMs, now, ...(d.fetch ? { fetch: d.fetch } : {}) }) : undefined,
    cfg.deployedVersionUrl ? probeDeploy({ read: d.read, folder, cfg, branch: cfg.deployBranch ?? tracked[0], timeoutMs, now, ...(d.fetch ? { fetch: d.fetch } : {}) }) : undefined,
  ]);
  if (health) d.ledger.setMeta(`probe:${project}`, health, now);
  else d.ledger.deleteMeta(`probe:${project}`);
  if (deploy) {
    // A new deployed sha (a probe without an error) is one `deploy_seen` event; the same sha again is none.
    // The last RECORDED deploy, not the last probe's meta: a failed probe writes meta with no sha.
    const last = d.ledger.deployHistory(project, 1)[0]?.to;
    if (!deploy.error && deploy.sha && deploy.sha !== last) d.ledger.recordDeploySeen(project, folder, last, deploy.sha, now, deploy.branch);
    d.ledger.setMeta(`deploy:${project}`, deploy, now);
  }
  else d.ledger.deleteMeta(`deploy:${project}`);
}

/** The probes of a project with environments (spec 8.11): per environment `probe:<p>:<env>` and `deploy:<p>:<env>`,
 *  one `deploy_seen` (with `env`, `by: "probe"`) per new sha, the primary mirrored to the old keys so every existing
 *  reader works unchanged, then the `undeployed` housekeeping items. An environment no longer configured loses its rows.
 *  The engine alone calls the endpoints; a probe row holds a status or an error, never an answer body. */
async function runEnvProbes(
  d: ScanDeps, folder: string, project: string, cfg: ScanDeps["projects"][string], tracked: string[],
  targets: readonly DeployTarget[], timeoutMs: number,
): Promise<void> {
  const now = d.now();
  const fetchOpt = d.fetch ? { fetch: d.fetch } : {};
  const health = new Map<string, ProbeMeta>();
  const deploys = new Map<string, DeployMeta>();
  await Promise.all(targets.map(async (t) => {
    const [h, v] = await Promise.all([
      t.healthUrl ? probeHealth({ url: t.healthUrl, timeoutMs, now, ...fetchOpt }) : undefined,
      t.deployedVersionUrl
        ? probeDeploy({
          read: d.read, folder, branch: t.fromBranch ?? cfg.deployBranch ?? tracked[0], timeoutMs, now, ...fetchOpt,
          cfg: { deployedVersionUrl: t.deployedVersionUrl, ...(t.deployedVersionPath ? { deployedVersionPath: t.deployedVersionPath } : {}) },
        })
        : undefined,
    ]);
    if (h) health.set(t.env, h);
    if (v) deploys.set(t.env, v);
  }));
  for (const env of ENVIRONMENTS) {
    const h = health.get(env);
    const v = deploys.get(env);
    if (h) d.ledger.setMeta(`probe:${project}:${env}`, h, now); else d.ledger.deleteMeta(`probe:${project}:${env}`);
    if (v) {
      const last = d.ledger.deployHistory(project, 1, env)[0]?.to;
      if (!v.error && v.sha && v.sha !== last) d.ledger.recordDeploySeen(project, folder, last, v.sha, now, v.branch, { env, by: "probe" });
      d.ledger.setMeta(`deploy:${project}:${env}`, v, now);
    } else d.ledger.deleteMeta(`deploy:${project}:${env}`);
  }
  const primary = targets.find((t) => t.primary)?.env;
  const ph = primary ? health.get(primary) : undefined;
  const pv = primary ? deploys.get(primary) : undefined;
  if (ph) d.ledger.setMeta(`probe:${project}`, ph, now); else d.ledger.deleteMeta(`probe:${project}`);
  if (pv) d.ledger.setMeta(`deploy:${project}`, pv, now); else d.ledger.deleteMeta(`deploy:${project}`);
  await undeployedItems(d, folder, project, deploys, now);
}

/** `undeployed` housekeeping, one per environment whose oldest undeployed commit is older than
 *  `deploy.undeployedNoticeHours` (0 or unset = off). It resolves when the count reaches 0 or the notice is off. An
 *  environment whose probe or git read failed is not judged: its item stays as it is (a failed read resolves nothing). */
async function undeployedItems(d: ScanDeps, folder: string, project: string, deploys: Map<string, DeployMeta>, now: number): Promise<void> {
  const hours = d.undeployedNoticeHours?.() ?? 0;
  const want = new Map<string, AttentionDraft>();
  const unjudged = new Set<string>();
  if (hours > 0) {
    for (const [env, v] of deploys) {
      if (v.error || !v.sha || typeof v.undeployed !== "number" || !v.branch) { unjudged.add(env); continue; }
      if (v.undeployed === 0) continue;
      const log = await d.read.git(folder, ["log", "--format=%ct", `${v.sha}..${v.branch}`]);
      const times = log.ok ? log.out.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0) : [];
      if (!times.length) { unjudged.add(env); continue; }
      const ageH = (now - Math.min(...times) * 1000) / HOUR;
      if (ageH < hours) continue;
      want.set(env, {
        project, folder, source: "deploy", kind: "undeployed", key: env, severity: "low",
        title: `${project}: ${v.undeployed} ${v.undeployed === 1 ? "commit" : "commits"} not deployed to ${env}`,
        detail: `${v.branch} is ahead of the ${env} version ${v.sha.slice(0, 7)}; the oldest is ${Math.floor(ageH)} hours old`,
        facts: { env, count: v.undeployed, hours: Math.floor(ageH) },
      });
    }
  }
  for (const x of want.values()) raise(d.ledger, x, now);
  for (const r of d.ledger.attentionRows(project, "deploy")) {
    if (r.kind !== "undeployed" || r.resolvedAt !== undefined || want.has(r.key) || unjudged.has(r.key)) continue;
    d.ledger.updateAttention(r.id, { resolvedAt: now });
  }
}

function writeMeta(d: ScanDeps, project: string, m: Omit<ScanMeta, "lastScanAt" | "lastGoodAt" | "errorEventAt">, good = false): void {
  const now = d.now();
  const key = `gh:${project}`;
  const prev = d.ledger.getMeta(key)?.value as ScanMeta | undefined;
  let errorEventAt = prev?.errorEventAt;
  if (m.error && (errorEventAt === undefined || now - errorEventAt >= HOUR)) {
    d.ledger.recordEvent("github_scan_error", { at: now, data: { project, error: m.error } });
    errorEventAt = now;
  }
  const meta: ScanMeta = {
    ...m,
    lastScanAt: now,
    ...(good ? { lastGoodAt: now } : prev?.lastGoodAt !== undefined ? { lastGoodAt: prev.lastGoodAt } : {}),
    ...(errorEventAt !== undefined ? { errorEventAt } : {}),
  };
  d.ledger.setMeta(key, meta, now);
}
