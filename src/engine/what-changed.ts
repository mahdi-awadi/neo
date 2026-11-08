/** `what_changed` (WCCA W2 §3.11 / §6.1, ADR-0086): what changed in a project between two points —
 *  commits, dependency, lockfile, config and migration changes, and Neo's own events in the same window.
 *  Read-only. Every git call goes through the bounded async `GitRead`; a failure or timeout becomes a
 *  note and the rest is still reported. `{ error }` is returned only for a bad input. Lists are capped
 *  and the rendering says so. `.env.example` shows key names only, never a value. */
import { z, type ZodRawShape } from "zod";
import type { Ledger, WindowOrder } from "./ledger";
import { DEPLOY_SEEN } from "./ledger";
import type { Environment } from "./deploy-types";
import type { CommitLine, GitRead, GitResult } from "./git-read";
import type { WhatChangedCfg } from "./diagnose-cfg";
import { matchesAny } from "./verify-profile";
import { orderVerdict } from "./history/firewall";
import { SOURCES_DEFAULTS } from "./history/defaults";

export interface WhatChangedInput { project: string; folder: string; since: string; until?: string }
export interface WhatChangedDeps {
  read: GitRead;
  ledger: Pick<Ledger, "getMeta" | "deployHistory" | "eventsInWindow" | "loopRunsInWindow" | "toolActionsInWindow"
    | "ordersInWindow" | "incidentsOpenedInWindow" | "historyLineage" | "acceptedPolicy" | "autoApprovalsInWindow">;
  cfg: WhatChangedCfg;
  now: () => number;
}
/** `label`: "HEAD", "deployed abc1234", "2026-11-01", "abc1234". */
export interface WindowEnd { sha?: string; at: number; label: string }
/** `from`/`to` absent = added/removed. */
export interface DepChange { file: string; name: string; from?: string; to?: string }
export interface FileChange { path: string; status: "A" | "M" | "D" | "R"; added?: number; deleted?: number }
export interface EventLine { at: number; kind: string; text: string }
export interface WhatChanged {
  window: { from: WindowEnd; to: WindowEnd };
  repo: boolean;
  commits: CommitLine[];
  moreCommits: number;
  dependencies: DepChange[];
  lockfiles: FileChange[];
  config: FileChange[];
  envKeys: { added: string[]; removed: string[] };
  migrations: FileChange[];
  events: EventLine[];
  /** How many entries each capped list left out. */
  more: { dependencies: number; lockfiles: number; config: number; migrations: number; events: number };
  notes: string[];
}

export const WHAT_CHANGED_TOOL = "what_changed";
export const WHAT_CHANGED_DESCRIPTION =
  "List what changed in a project since a point: commits, dependency, lockfile, config and migration changes " +
  "(.env.example shows key names only), plus Neo's own events (deploys, updater runs, loop fires, approvals, " +
  "dispatch ends, incidents). `since` is a commit sha, an ISO date, `last-deploy`, `last-deploy:<env>` or `previous-deploy`; `until` " +
  "is a sha, a date or `deployed`. Read-only. Use it first when something broke.";
export const WHAT_CHANGED_ARGS: ZodRawShape = {
  project: z.string().optional().describe("Project name (default: this session's project)."),
  since: z.string().describe("A commit sha (7-40 hex), an ISO date, `last-deploy`, `last-deploy:<env>` (dev, staging or prod) or `previous-deploy`."),
  until: z.string().optional().describe("A commit sha, an ISO date or `deployed` (default: HEAD)."),
};

/** Git's well-known empty tree: the "before" of a window that starts ahead of the first commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SEP = "\u001f";
const SHA_RE = /^[0-9a-f]{7,40}$/;
const LAST_DEPLOY_ENV_RE = /^last-deploy:(dev|staging|prod)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/** Fixed facts, not tunables: how much diff text is parsed, how many manifests are read, event-text widths. */
const UPDATE_RUN = "update_run"; // recorded by the updater (host-wide, not per project)
const ENV_EXAMPLE = ".env.example";

// ---- pure parsers ----

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);

function diffMaps(file: string, before: Map<string, string>, after: Map<string, string>): DepChange[] {
  const out: DepChange[] = [];
  for (const [name, to] of after) {
    const from = before.get(name);
    if (from === undefined) out.push({ file, name, to });
    else if (from !== to) out.push({ file, name, from, to });
  }
  for (const [name, from] of before) if (!after.has(name)) out.push({ file, name, from });
  return out;
}

const PKG_MAPS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
function pkgMap(text?: string): Map<string, string> {
  const m = new Map<string, string>();
  if (text === undefined) return m;
  let j: unknown;
  try { j = JSON.parse(text); } catch { return m; }
  if (!isRec(j)) return m;
  for (const k of PKG_MAPS) {
    const deps = j[k];
    if (!isRec(deps)) continue;
    for (const [n, v] of Object.entries(deps)) if (typeof v === "string") m.set(n, v);
  }
  return m;
}
/** Added, removed and changed entries of the four dependency maps of a package.json. */
export function packageJsonDeps(before?: string, after?: string): DepChange[] {
  return diffMaps("package.json", pkgMap(before), pkgMap(after));
}

function goMap(text?: string): Map<string, string> {
  const m = new Map<string, string>();
  if (text === undefined) return m;
  let block = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (block) {
      if (line === ")") { block = false; continue; }
      const p = line.split(/\s+/);
      if (p.length >= 2) m.set(p[0]!, p[1]!);
      continue;
    }
    if (/^require\s*\($/.test(line)) { block = true; continue; }
    const one = /^require\s+(\S+)\s+(\S+)/.exec(line);
    if (one) m.set(one[1]!, one[2]!);
  }
  return m;
}
/** Added, removed and changed `require` lines of a go.mod. */
export function goModDeps(before?: string, after?: string): DepChange[] {
  return diffMaps("go.mod", goMap(before), goMap(after));
}

function reqMap(text?: string): Map<string, string> {
  const m = new Map<string, string>();
  if (text === undefined) return m;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s#.*$/, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("-")) continue;
    const r = /^([A-Za-z0-9._\[\]-]+)\s*(==|>=|<=|~=|!=|>|<)\s*(.+)$/.exec(line);
    if (r) m.set(r[1]!, `${r[2]}${r[3]!.trim()}`);
  }
  return m;
}
/** Added, removed and changed pins of a requirements file (`name==1.0`, `name>=1.0`). */
export function requirementsDeps(before?: string, after?: string): DepChange[] {
  return diffMaps("requirements.txt", reqMap(before), reqMap(after));
}

function envKeys(text?: string): Set<string> {
  const s = new Set<string>();
  if (text === undefined) return s;
  for (const raw of text.split("\n")) {
    const r = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw);
    if (r) s.add(r[1]!);
  }
  return s;
}
/** Key names added and removed between two `.env.example` texts. Values are never returned. */
export function envExampleKeys(before?: string, after?: string): { added: string[]; removed: string[] } {
  const b = envKeys(before);
  const a = envKeys(after);
  return { added: [...a].filter((k) => !b.has(k)), removed: [...b].filter((k) => !a.has(k)) };
}

// ---- git helpers ----

async function safe(read: GitRead, folder: string, args: string[]): Promise<GitResult> {
  try {
    return await read.git(folder, args);
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}
const failNote = (what: string, r: GitResult): string =>
  r.err === "timeout" ? `${what}: git timed out` : `${what}: git read failed`;

interface CommitInfo { sha: string; at: number }
type InfoResult = { ok: true; info: CommitInfo } | { ok: false; missing: boolean };

/** The commit a ref names (`<ref> --` so a ref is never a path). Missing and failed reads differ. */
async function commitInfo(read: GitRead, folder: string, args: string[]): Promise<InfoResult> {
  const r = await safe(read, folder, ["log", "-1", `--format=%H${SEP}%ct`, ...args, "--"]);
  if (!r.ok) return { ok: false, missing: r.err !== "timeout" };
  const [sha, ct] = r.out.trim().split(SEP);
  const at = Number(ct) * 1000;
  if (!sha || !Number.isFinite(at)) return { ok: false, missing: true };
  return { ok: true, info: { sha, at } };
}

const short = (sha: string): string => sha.slice(0, 7);
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

type DateParse = { ms: number } | { error: string };
function parseDate(field: "since" | "until", s: string, now: number): DateParse {
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { error: `${field} is not a valid date: ${s}` };
  if (ms > now) return { error: `${field} is in the future: ${s}` };
  return { ms };
}

// ---- window ----

interface Resolved { from: WindowEnd; to: WindowEnd; fromSha?: string }
const err = (error: string): { error: string } => ({ error });

/** The migration globs of a folder: the accepted policy's `paths.migration`, else the fallback (`whatChanged.migrationGlobs`). The one lookup. */
export function migrationGlobsOf(ledger: Pick<Ledger, "acceptedPolicy">, folder: string, fallback: readonly string[]): string[] {
  const policy = ledger.acceptedPolicy(folder);
  const paths = isRec(policy?.body) && isRec(policy.body.paths) ? policy.body.paths : {};
  const polMig = Array.isArray(paths.migration) && paths.migration.length > 0 && paths.migration.every((x) => typeof x === "string") ? (paths.migration as string[]) : undefined;
  return polMig ?? [...fallback];
}

export async function whatChanged(i: WhatChangedInput, d: WhatChangedDeps): Promise<WhatChanged | { error: string }> {
  const notes: string[] = [];
  const now = d.now();
  const since = i.since.trim();
  const until = i.until?.trim();

  // Input forms first: a bad input never reaches git.
  const envMatch = LAST_DEPLOY_ENV_RE.exec(since);
  const sinceEnv = envMatch ? (envMatch[1] as Environment) : undefined;
  const sinceKind = SHA_RE.test(since) ? "sha" : since === "last-deploy" || since === "previous-deploy" ? since : sinceEnv ? "last-deploy" : DATE_RE.test(since) ? "date" : undefined;
  if (!sinceKind) return err("since must be a commit sha (7-40 hex), an ISO date, last-deploy, last-deploy:<env> or previous-deploy");
  let sinceMs = 0;
  if (sinceKind === "date") {
    const p = parseDate("since", since, now);
    if ("error" in p) return err(p.error);
    sinceMs = p.ms;
  }
  const untilKind = until === undefined ? undefined : SHA_RE.test(until) ? "sha" : until === "deployed" ? "deployed" : DATE_RE.test(until) ? "date" : "bad";
  if (untilKind === "bad") return err("until must be a commit sha (7-40 hex), an ISO date or deployed");
  let untilMs = 0;
  if (untilKind === "date") {
    const p = parseDate("until", until!, now);
    if ("error" in p) return err(p.error);
    untilMs = p.ms;
  }

  // Is this a repository?
  const probe = await safe(d.read, i.folder, ["rev-parse", "--is-inside-work-tree"]);
  const repo = probe.ok && probe.out.trim() === "true";
  if (!repo) notes.push(/not a git repository/i.test(probe.err ?? "") ? "not a git repository" : failNote("repository check", probe));

  const deployed = (env?: Environment): { sha: string; at: number } | undefined => {
    const hist = d.ledger.deployHistory(i.project, 1, env)[0];
    const meta = d.ledger.getMeta(env ? `deploy:${i.project}:${env}` : `deploy:${i.project}`)?.value;
    const m = isRec(meta) ? meta : {};
    const sha = typeof m.sha === "string" && m.sha ? m.sha : hist?.to;
    if (!sha) return undefined;
    const seen = d.ledger.deployHistory(i.project, 50, env).find((h) => h.to === sha);
    const at = seen?.at ?? (typeof m.at === "number" ? m.at : undefined);
    return at === undefined ? undefined : { sha, at };
  };
  const noDeploy = `no deploy recorded for ${i.project}${sinceEnv ? ` in ${sinceEnv}` : ""}`;

  // A sha known to the ledger or the caller, resolved to a full commit when we can read the repo.
  const resolveSha = async (sha: string, what: string): Promise<{ end: Omit<WindowEnd, "label"> } | { error: string }> => {
    if (!repo) return { end: { sha, at: 0 } };
    const r = await commitInfo(d.read, i.folder, [sha]);
    if (!r.ok) return err(r.missing ? `unknown commit ${what}` : `could not read commit ${what} (git timed out)`);
    return { end: { sha: r.info.sha, at: r.info.at } };
  };
  /** The last commit on HEAD at or before `ms`; none means the empty tree. */
  const beforeDate = async (ms: number): Promise<{ sha: string } | { error: string }> => {
    if (!repo) return { sha: EMPTY_TREE };
    const r = await commitInfo(d.read, i.folder, [`--before=${Math.floor(ms / 1000)}`, "HEAD"]);
    if (r.ok) return { sha: r.info.sha };
    return r.missing ? { sha: EMPTY_TREE } : err("could not read the commit before the date (git timed out)");
  };

  let from: WindowEnd;
  let fromSha: string | undefined;
  let defaultTo: WindowEnd | undefined;
  if (sinceKind === "sha") {
    const r = await resolveSha(since, since);
    if ("error" in r) return r;
    from = { ...r.end, label: short(since) };
    fromSha = r.end.sha;
  } else if (sinceKind === "date") {
    const r = await beforeDate(sinceMs);
    if ("error" in r) return r;
    from = { sha: r.sha, at: sinceMs, label: dayOf(sinceMs) };
    fromSha = r.sha;
  } else if (sinceKind === "last-deploy") {
    const dep = deployed(sinceEnv);
    if (!dep) return err(noDeploy);
    const r = await resolveSha(dep.sha, `deployed ${short(dep.sha)}`);
    if ("error" in r) return err(r.error.replace(/^unknown commit/, "deployed commit is not in this repository:"));
    from = { sha: r.end.sha, at: dep.at, label: `deployed ${short(dep.sha)}` };
    fromSha = r.end.sha;
  } else {
    const hist = d.ledger.deployHistory(i.project, 2);
    if (hist.length === 0) return err(noDeploy);
    if (hist.length < 2) return err(`no previous deploy recorded for ${i.project}`);
    const [cur, prev] = [hist[0]!, hist[1]!];
    const a = await resolveSha(prev.to, `deployed ${short(prev.to)}`);
    if ("error" in a) return a;
    const b = await resolveSha(cur.to, `deployed ${short(cur.to)}`);
    if ("error" in b) return b;
    from = { sha: a.end.sha, at: prev.at, label: `deployed ${short(prev.to)}` };
    fromSha = a.end.sha;
    defaultTo = { sha: b.end.sha, at: cur.at, label: `deployed ${short(cur.to)}` };
  }

  let to: WindowEnd;
  if (untilKind === "sha") {
    const r = await resolveSha(until!, until!);
    if ("error" in r) return r;
    to = { ...r.end, label: short(until!) };
  } else if (untilKind === "deployed") {
    const dep = deployed();
    if (!dep) return err(noDeploy);
    const r = await resolveSha(dep.sha, `deployed ${short(dep.sha)}`);
    if ("error" in r) return r;
    to = { sha: r.end.sha, at: dep.at, label: `deployed ${short(dep.sha)}` };
  } else if (untilKind === "date") {
    const r = await beforeDate(untilMs);
    if ("error" in r) return r;
    to = { ...(r.sha === EMPTY_TREE ? {} : { sha: r.sha }), at: untilMs, label: dayOf(untilMs) };
  } else if (defaultTo) {
    to = defaultTo;
  } else if (repo) {
    const r = await commitInfo(d.read, i.folder, ["HEAD"]);
    if (r.ok) to = { sha: r.info.sha, at: now, label: "HEAD" };
    else {
      notes.push(failNote("HEAD", { ok: false, out: "", err: r.missing ? "" : "timeout" }));
      to = { at: now, label: "HEAD" };
    }
  } else {
    to = { at: now, label: "HEAD" };
  }
  if (from.at > to.at && to.at > 0) return err("since is after until");

  const w: WhatChanged = {
    window: { from, to }, repo, commits: [], moreCommits: 0, dependencies: [], lockfiles: [], config: [],
    envKeys: { added: [], removed: [] }, migrations: [], events: [],
    more: { dependencies: 0, lockfiles: 0, config: 0, migrations: 0, events: 0 }, notes,
  };

  if (repo && to.sha && fromSha) await gitSections(i, d, w, fromSha, to.sha);
  try {
    ledgerSection(i, d, w);
  } catch (e) {
    notes.push(`ledger events: read failed (${e instanceof Error ? e.message : String(e)})`);
  }
  return w;
}

// ---- git sections ----

async function gitSections(i: WhatChangedInput, d: WhatChangedDeps, w: WhatChanged, fromSha: string, toSha: string): Promise<void> {
  const { read, cfg } = d;
  const range = fromSha === EMPTY_TREE ? [toSha] : [`${fromSha}..${toSha}`];

  // commits
  const [log, ns, nu] = await Promise.all([
    safe(read, i.folder, ["log", `--max-count=${cfg.maxCommits + 1}`, `--format=%h${SEP}%s${SEP}%ct`, ...range, "--"]),
    safe(read, i.folder, ["diff", "--name-status", "-M", "--no-color", fromSha, toSha, "--"]),
    safe(read, i.folder, ["diff", "--numstat", "--no-renames", "--no-color", fromSha, toSha, "--"]),
  ]);
  if (!log.ok) w.notes.push(failNote("commits", log));
  else {
    const rows = log.out.split("\n").filter(Boolean).map((l): CommitLine => {
      const [sha, subject, ct] = l.split(SEP);
      const at = Number(ct) * 1000;
      return { sha: sha!, subject: subject ?? "", ...(Number.isFinite(at) && at > 0 ? { at } : {}) };
    });
    w.commits = rows.slice(0, cfg.maxCommits);
    if (rows.length > cfg.maxCommits) {
      const total = await safe(read, i.folder, ["rev-list", "--count", ...range, "--"]);
      const n = total.ok ? Number(total.out.trim()) : NaN;
      w.moreCommits = Number.isFinite(n) && n > cfg.maxCommits ? n - cfg.maxCommits : 1;
    }
  }

  // changed files
  if (!ns.ok) { w.notes.push(failNote("changed files", ns)); return; }
  if (!nu.ok) w.notes.push(failNote("line counts", nu));
  const counts = new Map<string, { added?: number; deleted?: number }>();
  for (const l of nu.out.split("\n").slice(0, cfg.maxDiffLines)) {
    const [a, del, ...p] = l.split("\t");
    const path = p.join("\t");
    if (!path) continue;
    counts.set(path, /^\d+$/.test(a ?? "") && /^\d+$/.test(del ?? "") ? { added: Number(a), deleted: Number(del) } : {});
  }
  const files: FileChange[] = [];
  const oldPath = new Map<string, string>();
  for (const l of ns.out.split("\n").slice(0, cfg.maxDiffLines)) {
    const p = l.split("\t");
    const code = p[0]?.[0];
    if (!code || p.length < 2) continue;
    const status = code === "A" || code === "D" || code === "R" ? code : "M";
    const path = status === "R" ? p[2] : p[1];
    if (!path) continue;
    if (status === "R" && p[1]) oldPath.set(path, p[1]);
    files.push({ path, status, ...(counts.get(path) ?? {}) });
  }

  const migGlobs = migrationGlobsOf(d.ledger, i.folder, cfg.migrationGlobs);

  const deps: DepChange[] = [];
  const locks: FileChange[] = [];
  const configs: FileChange[] = [];
  const migs: FileChange[] = [];
  const env = { added: new Set<string>(), removed: new Set<string>() };
  let reads = 0;

  const text = async (sha: string, path: string): Promise<string | undefined | "skip"> => {
    if (sha === EMPTY_TREE) return undefined;
    const size = await safe(read, i.folder, ["cat-file", "-s", `${sha}:${path}`]);
    if (!size.ok) return "skip";
    const n = Number(size.out.trim());
    if (!Number.isFinite(n)) return "skip";
    if (n > cfg.maxFileBytes) { w.notes.push(`${path}: over ${cfg.maxFileBytes} bytes, not parsed`); return "skip"; }
    const r = await safe(read, i.folder, ["show", `${sha}:${path}`]);
    if (!r.ok) { w.notes.push(failNote(path, r)); return "skip"; }
    return r.out;
  };

  for (const f of files) {
    const base = f.path.split("/").pop() ?? f.path;
    const isDep = matchesAny(base, cfg.dependencyFiles);
    if (matchesAny(f.path, migGlobs)) migs.push(f);
    if (isDep) {
      const parser = base === "package.json" ? packageJsonDeps : base === "go.mod" ? goModDeps : matchesAny(base, ["requirements*.txt"]) ? requirementsDeps : undefined;
      let parsed = false;
      if (parser && reads < cfg.maxManifestReads) {
        reads++;
        const [before, after] = await Promise.all([
          f.status === "A" ? undefined : text(fromSha, oldPath.get(f.path) ?? f.path),
          f.status === "D" ? undefined : text(toSha, f.path),
        ]);
        if (before !== "skip" && after !== "skip") {
          for (const c of parser(before, after)) deps.push({ ...c, file: f.path });
          parsed = true;
        }
      } else if (parser) w.notes.push(`${f.path}: manifest read limit reached, not parsed`);
      if (!parsed) locks.push(f);
      continue;
    }
    if (matchesAny(f.path, cfg.configGlobs)) {
      configs.push(f);
      if (base === ENV_EXAMPLE && reads < cfg.maxManifestReads) {
        reads++;
        const [before, after] = await Promise.all([
          f.status === "A" ? undefined : text(fromSha, oldPath.get(f.path) ?? f.path),
          f.status === "D" ? undefined : text(toSha, f.path),
        ]);
        if (before !== "skip" && after !== "skip") {
          const k = envExampleKeys(before, after);
          k.added.forEach((x) => env.added.add(x));
          k.removed.forEach((x) => env.removed.add(x));
        }
      }
    }
  }

  const cap = cfg.maxEvents;
  const take = <T>(rows: T[], key: keyof WhatChanged["more"]): T[] => {
    w.more[key] = Math.max(0, rows.length - cap);
    return rows.slice(0, cap);
  };
  w.dependencies = take(deps, "dependencies");
  w.lockfiles = take(locks, "lockfiles");
  w.config = take(configs, "config");
  w.migrations = take(migs, "migrations");
  w.envKeys = { added: [...env.added].sort(), removed: [...env.removed].sort() };
}

// ---- ledger section ----

function ledgerSection(i: WhatChangedInput, d: WhatChangedDeps, w: WhatChanged): void {
  const { ledger, cfg } = d;
  const since = w.window.from.at;
  const until = w.window.to.at + 1;
  const lim = cfg.maxEvents + 1;
  const out: EventLine[] = [];

  for (const e of ledger.eventsInWindow({ kinds: [DEPLOY_SEEN], project: i.project, since, until, limit: lim })) {
    const dd = e.data ?? {};
    const f = typeof dd.from === "string" ? short(dd.from) : "none";
    const t = typeof dd.to === "string" ? short(dd.to) : "?";
    out.push({ at: e.at, kind: DEPLOY_SEEN, text: `deploy ${f} → ${t}` });
  }
  for (const e of ledger.eventsInWindow({ kinds: [UPDATE_RUN], since, until, limit: lim })) {
    const dd = e.data ?? {};
    const bits = [typeof dd.trigger === "string" ? dd.trigger : undefined, typeof dd.items === "number" ? `${dd.items} items` : undefined].filter(Boolean);
    out.push({ at: e.at, kind: UPDATE_RUN, text: `host updater run${bits.length ? ` (${bits.join(", ")})` : ""}` });
  }
  for (const r of ledger.loopRunsInWindow(i.folder, since, until, lim))
    out.push({ at: r.startedAt, kind: "loop_run", text: `loop ${r.loop}: ${r.outcome ?? "running"}, ${r.totalTokens} tokens` });

  // The history firewall (spec §2.5): an action or an auto-approval of an order in a customer-driven lineage never
  // reaches an operator worker, like a dispatch end below.
  const actions = ledger.toolActionsInWindow(i.folder, since, until, ["auto", "escalate"], lim * 20);
  const autos = ledger.autoApprovalsInWindow(i.folder, since, until, lim * 20);
  const ids = [...new Set([...actions.map((a) => a.orderId), ...autos.map((a) => a.orderId)])];
  const lin = ids.length > 0 ? ledger.historyLineage(ids, { maxDepth: SOURCES_DEFAULTS.lineageDepth }) : new Map();
  const clean = (orderId: string): boolean => orderVerdict(lin.get(orderId)).verdict === "ok";

  const byTool = new Map<string, { at: number; n: number; labels: string[] }>();
  for (const a of actions.filter((x) => clean(x.orderId))) {
    const g = byTool.get(a.tool) ?? { at: a.at, n: 0, labels: [] };
    g.n++;
    if (g.labels.length < cfg.maxLabels) g.labels.push(`${a.verdict}: ${a.label.slice(0, cfg.maxLabelChars)}`);
    byTool.set(a.tool, g);
  }
  for (const [tool, g] of byTool) out.push({ at: g.at, kind: "approvals", text: `approvals ${tool} ×${g.n} (${g.labels.join("; ")})` });
  const auto = autos.filter((x) => clean(x.orderId));
  if (auto.length > 0) out.push({ at: auto[0]!.at, kind: "auto_approval", text: `auto-approved ×${auto.length} (${auto[0]!.reason.slice(0, cfg.maxLabelChars)})` });

  const orders: WindowOrder[] = ledger.ordersInWindow(i.folder, since, until, lim * 4).filter((o) => o.verdict !== undefined);
  if (orders.length > 0) {
    const lineage = ledger.historyLineage(orders.map((o) => o.id), { maxDepth: SOURCES_DEFAULTS.lineageDepth });
    for (const o of orders) {
      if (orderVerdict(lineage.get(o.id)).verdict !== "ok") continue;
      out.push({ at: o.createdAt, kind: "dispatch_end", text: `order ${o.id} ${o.verdict}${o.headSha ? ` @ ${short(o.headSha)}` : ""}` });
    }
  }
  const inc = ledger.incidentsOpenedInWindow(i.project, since, until);
  if (inc > 0) out.push({ at: until - 1, kind: "incident", text: `${inc} incident${inc === 1 ? "" : "s"} opened` });

  out.sort((a, b) => a.at - b.at);
  w.more.events = Math.max(0, out.length - cfg.maxEvents);
  w.events = out.slice(0, cfg.maxEvents);
}

// ---- rendering ----

const more = (n: number): string[] => (n > 0 ? [`  [… ${n} more]`] : []);
const fileLine = (f: FileChange): string =>
  `  ${f.status} ${f.path}${f.added !== undefined ? ` (+${f.added} -${f.deleted ?? 0})` : ""}`;
const depLine = (c: DepChange): string =>
  c.from === undefined ? `  + ${c.file}: ${c.name} ${c.to}` : c.to === undefined ? `  - ${c.file}: ${c.name} ${c.from}` : `  ~ ${c.file}: ${c.name} ${c.from} → ${c.to}`;

/** Plain text, one section per heading; capped at `maxChars` and says so. */
export function renderWhatChanged(w: WhatChanged, maxChars: number): string {
  const sec = (title: string, lines: string[]): string[] => [`${title}`, ...(lines.length > 0 ? lines : ["  (none)"]), ""];
  const f = w.window.from;
  const t = w.window.to;
  const lines: string[] = [
    `Window: ${f.label}${f.sha ? ` (${short(f.sha)})` : ""} → ${t.label}${t.sha ? ` (${short(t.sha)})` : ""}`,
    "",
    ...sec(`Commits (${w.commits.length}${w.moreCommits ? `+${w.moreCommits}` : ""})`, [
      ...w.commits.map((c) => `  ${c.sha}${c.at ? ` ${dayOf(c.at)}` : ""} ${c.subject}`),
      ...more(w.moreCommits),
    ]),
    ...sec("Dependencies", [...w.dependencies.map(depLine), ...more(w.more.dependencies)]),
    ...sec("Lockfiles and other dependency files", [...w.lockfiles.map(fileLine), ...more(w.more.lockfiles)]),
    ...sec("Config files", [
      ...w.config.map(fileLine),
      ...more(w.more.config),
      ...(w.envKeys.added.length ? [`  .env.example keys added: ${w.envKeys.added.join(", ")}`] : []),
      ...(w.envKeys.removed.length ? [`  .env.example keys removed: ${w.envKeys.removed.join(", ")}`] : []),
    ]),
    ...sec("Migrations", [...w.migrations.map(fileLine), ...more(w.more.migrations)]),
    ...sec("Engine events", [...w.events.map((e) => `  ${new Date(e.at).toISOString().slice(0, 16)}Z ${e.text}`), ...more(w.more.events)]),
    ...(w.notes.length ? sec("Notes", w.notes.map((n) => `  ${n}`)) : []),
  ];
  const text = lines.join("\n").trimEnd();
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n(capped at ${maxChars} characters)` : text;
}
