// The upgrade guard (ADR-0072): one run's stateful adapter around the pure judge of order-size.ts. It builds a
// `Touch` from each tool call, measures the run's own change with git at commit points and at the run's end,
// and is a steer in the governor hook (the seam of the plan hold and the context checkpoint): it only ever
// DENIES a call or has no opinion, and it only moves the order up. Reads files and git (the bounded sync
// `gitRun()` of git-read.ts); no ledger, no network. Created by dispatch like createPlanWatch.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { gitCall, hasNestedShell, realish, walkBash, writeTargets } from "./bash-walk";
import { gitRun, type GitRunWithStatus } from "./git-read";
import type { RunBaseline } from "./commit-finish";
import type { LaneKind } from "./lanes";
import { faults } from "./fault";
import { READ_TOOLS, WRITE_TOOLS } from "./plan-watch";
import { readOnlySsh } from "./ssh-read";
import {
  GUARD_ERROR_TEXT,
  JUST_FIX_TEXT,
  ORDER_SIZES,
  compileSizeRules,
  judgeTouch,
  measureFailedText,
  planFirstSteer,
  plannerDenyText,
  riskRulesHit,
  serviceOf,
  sideStopSteer,
  upSteer,
  type ChangeSoFar,
  type OrderSize,
  type SizeRules,
  type SizesCfg,
  type SizeUp,
  type Touch,
} from "./order-size";

/** The most of one file the guard reads (a new file's lines, a Write's old text). */
export const READ_MAX_BYTES = 2 * 1024 * 1024;

/** git's empty tree: the start of a repository that had no commit when the run began. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The file reads the guard makes — the seam tests replace. Paths are absolute. */
export interface GuardFiles {
  exists(path: string): boolean;
  /** A file's text, at most `maxBytes`; undefined when it is not a readable file. */
  read(path: string, maxBytes: number): string | undefined;
}

export const realGuardFiles: GuardFiles = {
  exists: (p) => existsSync(p),
  read: (p, max) => {
    try {
      const s = statSync(p);
      if (!s.isFile()) return undefined;
      const buf = Buffer.alloc(Math.min(s.size, max));
      const fd = openSync(p, "r");
      try {
        readSync(fd, buf, 0, buf.length, 0);
      } finally {
        closeSync(fd);
      }
      return buf.toString("utf8");
    } catch {
      return undefined;
    }
  },
};

/** A text's line count (a last line without a newline counts). */
export function lineCount(text: string): number {
  if (!text) return 0;
  let n = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return text.endsWith("\n") ? n : n + 1;
}

/** The run's change, measured with git (spec §5.3): folder-relative paths. */
export interface ChangeMeasure {
  /** Each counted file's changed lines (added + deleted; a binary file 0). */
  files: Map<string, number>;
  /** The counted files that did not exist at the start. */
  created: Set<string>;
  services: Set<string>;
  lines: number;
  /** The run's own paths that `sizes.guard.ignore` exempts: never read and never counted, but the secrets and
   *  deploy rules (`always`) still see them. */
  ignored: Set<string>;
}

/** Git emits raw changes before the numstat records. With -z both use the same
 * literal, folder-relative names. Older snapshots can still carry a summary. */
export function parseDiff(out: string, prefix: string): { lines: Map<string, number>; created: Set<string> } {
  const lines = new Map<string, number>();
  const created = new Set<string>();
  const tokens = out.split("\0");
  const summary = tokens.pop() ?? "";
  const num = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : 0); // "-" = binary
  let i = 0;
  while (tokens[i]?.startsWith(":")) {
    const header = tokens[i++]!;
    const status = header.slice(header.lastIndexOf(" ") + 1);
    const path = tokens[i++];
    if (status === "A" && path) created.add(path);
    if (status.startsWith("R") || status.startsWith("C")) i++; // both old and new names
  }
  for (; i < tokens.length; i++) {
    // `added\tdeleted\tpath` — the path may itself hold a tab, so split at the first two only.
    const t = tokens[i]!;
    const a = t.indexOf("\t"), d = a < 0 ? -1 : t.indexOf("\t", a + 1);
    if (d < 0) continue;
    const n = num(t.slice(0, a)) + num(t.slice(a + 1, d));
    const path = t.slice(d + 1);
    if (path) {
      lines.set(path, (lines.get(path) ?? 0) + n);
      continue;
    }
    // A rename or copy: both paths count; the lines go to the new one.
    const from = tokens[++i], to = tokens[++i];
    if (from) lines.set(from, lines.get(from) ?? 0);
    if (to) lines.set(to, (lines.get(to) ?? 0) + n);
  }
  for (const l of summary.split("\n")) {
    const m = /^ create mode \d+ (.+)$/.exec(l);
    const path = m?.[1]?.replace(/^"(.*)"$/, "$1");
    if (path?.startsWith(prefix)) created.add(path.slice(prefix.length));
  }
  return { lines, created };
}

/** Measure the run's own change (spec §5.3): the working tree against the run's start (committed and
 *  uncommitted together) plus the untracked files (their lines read, at most 2 MB, binary = 0), minus the
 *  paths the baseline says are not the run's (dirty at the start and untouched) and the ignored paths.
 *  An untracked path is checked against the baseline and the ignore list BEFORE its file is read, and once the
 *  counted files pass the standard file limit (the order is big by files) no more files are read: those count
 *  0 lines. Undefined when git cannot read the folder — never a partial measure. */
export function measureRunChange(o: {
  folder: string;
  startSha?: string;
  baseline?: RunBaseline;
  rules: SizeRules;
  git?: GitRunWithStatus;
  files?: GuardFiles;
}): ChangeMeasure | undefined {
  const run = o.git ?? gitRun;
  const read = (args: string[]) => {
    const result = run(o.folder, args);
    return result.status === 0 ? result.stdout : undefined;
  };
  // Only a path that was already dirty can be excluded by ownership. A
  // custom baseline can implement any rule and must get the full path.
  const prefix = o.baseline?.cleanAtStart ? "" : read(["rev-parse", "--show-prefix"])?.replace(/\n$/, "");
  if (prefix === undefined || prefix.includes("\n")) return undefined;
  // Only exit 1 confirms the folder is visible. A timeout, signal or Git error leaves that unknown.
  if (run(o.folder, ["check-ignore", "-q", "."]).status !== 1) return undefined;
  const diff = read(["diff", "--numstat", "--raw", "-z", "--relative", o.startSha ?? EMPTY_TREE]);
  if (diff === undefined) return undefined;
  const others = read(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (others === undefined) return undefined;
  return measureChangeSnapshot({
    folder: o.folder, baseline: o.baseline, rules: o.rules, files: o.files ?? realGuardFiles,
    prefix, diff, untracked: others.split("\0").filter(Boolean),
  });
}

/** A confined workspace supplies its own complete inventory and file reader under its lease.
 *  No Git or filesystem fallback is allowed at this boundary. */
export function measureChangeSnapshot(o: {
  folder: string;
  baseline?: RunBaseline;
  rules: SizeRules;
  files: GuardFiles;
  prefix: string;
  diff: string;
  untracked: readonly string[];
}): ChangeMeasure {
  const { files, diff, prefix } = o;
  const { lines, created } = parseDiff(diff, prefix);
  const out: ChangeMeasure = { files: new Map(), created: new Set(), services: new Set(), lines: 0, ignored: new Set() };
  const hasFile = (rel: string) => files.exists(join(o.folder, rel));
  /** Keep path `p` when it is the run's own: an ignored one is listed only; a counted one adds `n()` lines. */
  const keep = (p: string, isNew: boolean, n: () => number): void => {
    if (o.baseline && !o.baseline.own(prefix + p)) return;
    if (o.rules.ignore.some((g) => g.match(p))) {
      out.ignored.add(p);
      return;
    }
    const count = n();
    out.files.set(p, count);
    out.lines += count;
    if (isNew) out.created.add(p);
    const service = serviceOf(p, o.rules, hasFile);
    if (service) out.services.add(service);
  };
  for (const [p, n] of lines) keep(p, created.has(p), () => n);
  const readMax = o.rules.limits.standard.maxFiles;
  for (const p of o.untracked) {
    if (lines.has(p)) continue;
    keep(p, true, () => {
      if (out.files.size > readMax) return 0; // big by files already: the lines change nothing
      const text = files.read(join(o.folder, p), READ_MAX_BYTES);
      return text === undefined || text.includes("\0") ? 0 : lineCount(text);
    });
  }
  return out;
}

// ── One call's touch (spec §5.1) ────────────────────────────────────────────────────────────────────────────

/** The git subcommands that are a commit point (spec §5.3): the guard measures with git before them. */
const COMMIT_POINT = /^(commit|merge|cherry-pick|revert|am|rebase)$/;

/** A text's lines, for the multiset difference (a last newline ends the last line, it adds none). */
const linesOf = (t: string): string[] => (t ? t.replace(/\n$/, "").split("\n") : []);

/** The multiset line difference of two texts: the lines added plus the lines removed (as numstat counts). */
export function lineDiff(before: string, after: string): number {
  const left = new Map<string, number>();
  for (const l of linesOf(before)) left.set(l, (left.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of linesOf(after)) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of left.values()) removed += n;
  return added + removed;
}

/** How often `needle` occurs in `hay` (not overlapping). */
function occurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The options of `docker [compose] exec|run` (and podman's) that take a value: the word after one is not the
 *  service. An `--opt=value` word is one word. */
const CONTAINER_VALUE_OPTS = new Set([
  "-e", "--env", "--env-file", "-w", "--workdir", "-u", "--user", "--name", "--entrypoint", "-v", "--volume", "-p",
  "--publish", "-l", "--label", "--index", "--network", "--mount", "--platform", "-f", "--file", "--project-name",
  "--profile", "--project-directory",
]);
/** The options of a package manager in front of `exec`/`dlx` that take a value (`pnpm --filter api exec …`). */
const PKG_VALUE_OPTS = new Set(["--filter", "-F", "-C", "--dir", "--cwd", "-w", "--workspace", "-p", "--package"]);

/** Skip options from `i`: the index of the first word that is not an option (or an option's value). */
function pastOptions(words: string[], i: number, valued: Set<string>): number {
  while (i < words.length && words[i]!.startsWith("-")) i += valued.has(words[i]!) ? 2 : 1;
  return i;
}

/** The command a wrapper runs: past `docker compose exec|run [opts] <svc>`, `docker exec|run [opts] <ctr>`,
 *  `npx|bunx|pnpx [opts]` and `pnpm|yarn|npm|bun [opts] exec|dlx|x [opts]`. Undefined when it wraps nothing. */
function innerCommand(words: string[]): string[] | undefined {
  const w0 = words[0] ?? "";
  let i: number;
  if (w0 === "docker-compose" || w0 === "podman-compose") i = pastOptions(words, 1, CONTAINER_VALUE_OPTS);
  else if ((w0 === "docker" || w0 === "podman") && words[1] === "compose") i = pastOptions(words, 2, CONTAINER_VALUE_OPTS);
  else if (w0 === "docker" || w0 === "podman") i = 1;
  else if (w0 === "npx" || w0 === "bunx" || w0 === "pnpx") {
    const at = pastOptions(words, 1, PKG_VALUE_OPTS);
    return at > 1 && at < words.length ? words.slice(at) : undefined; // a bare `npx tool` is its own head
  } else if (w0 === "pnpm" || w0 === "yarn" || w0 === "npm" || w0 === "bun") {
    const at = pastOptions(words, 1, PKG_VALUE_OPTS);
    if (!["exec", "dlx", "x"].includes(words[at] ?? "")) return undefined;
    const tool = pastOptions(words, at + 1, PKG_VALUE_OPTS);
    return tool < words.length ? words.slice(tool) : undefined;
  } else return undefined;
  if (words[i] !== "exec" && words[i] !== "run") return undefined;
  const svc = pastOptions(words, i + 1, CONTAINER_VALUE_OPTS);
  return svc + 1 < words.length ? words.slice(svc + 1) : undefined;
}

/** The SQL of a `psql -c|--command` call, as one head (`psql -c <sql>`) for the command rules. */
function psqlHead(words: string[]): string | undefined {
  if (words[0] !== "psql") return undefined;
  const sql: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if ((w === "-c" || w === "--command") && words[i + 1] !== undefined) sql.push(words[++i]!);
    else if (w.startsWith("--command=")) sql.push(w.slice("--command=".length));
  }
  return sql.length ? `psql -c ${sql.join("; ")}` : undefined;
}

/** The heads (first 4 words) a command rule sees: the command's own, the command a container or package
 *  runner wraps (a 4-word head hides it), and a psql call's SQL. */
export function commandHeads(words: string[]): string[] {
  const heads = [words.slice(0, 4).join(" ")];
  const inner = innerCommand(words);
  if (inner) heads.push(inner.slice(0, 4).join(" "));
  const sql = psqlHead(inner ?? words);
  if (sql) heads.push(sql);
  return heads;
}

/** Text the walker drops or reads differently from bash, so a second command could hide in it: a substitution,
 *  `env`'s own options (`-S` runs its value), `$HOME` (expanded here), a joined line, and any character outside
 *  plain ASCII, tab and newline (the walker splits words where bash does not). */
const HIDDEN_TEXT = /\$\(|`|[<>]\(|\benv["']?\s+-|\$\{?HOME|\\\n|[^\x20-\x7e\t\n]/;

/** What one tool call changes or runs, from its input (spec §5.1). Paths are folder-relative; a path
 *  outside the folder is not the project's change and is dropped. Bash writes count 0 lines (the commit
 *  measure counts them). `service` is the guard's to set. With `rules`, an ssh call that only reads on the server
 *  (ssh-read.ts) gives no command head, so the command rules (`prod`) do not see it. */
export function touchOf(tool: string, input: unknown, o: { folder: string; shellFolder?: string; files?: GuardFiles; rules?: SizeRules }): Touch {
  const files = o.files ?? realGuardFiles;
  // Where the call's relative paths start: the shell's folder (ADR-0092). The change is still the project's (`root`).
  const start = o.shellFolder ?? o.folder;
  const inp = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const root = realish(resolve(o.folder));
  const paths = new Map<string, { path: string; lines: number; created: boolean }>();
  const touch: Touch = { paths: [], commands: [], commit: false, planner: false };
  /** Count the absolute path `abs` with `lines(abs)` changed lines; outside the folder adds nothing. */
  const add = (abs: string, lines: (abs: string) => number): void => {
    const rel = relative(root, realish(abs));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
    const had = paths.get(rel);
    if (had) had.lines += lines(abs);
    else paths.set(rel, { path: rel, lines: lines(abs), created: !files.exists(abs) });
  };
  const at = (p: unknown): string | undefined => (typeof p === "string" && p ? resolve(start, p) : undefined);
  const old = (abs: string) => files.read(abs, READ_MAX_BYTES) ?? "";
  /** One Edit's lines: the multiset difference × the matches when it replaces all. */
  const editLines = (text: string, e: Record<string, unknown>): number => {
    const d = lineDiff(str(e.old_string), str(e.new_string));
    return e.replace_all === true ? d * Math.max(1, occurrences(text, str(e.old_string))) : d;
  };

  const target = WRITE_TOOLS[tool] ? at(inp[WRITE_TOOLS[tool]]) : undefined;
  if (tool === "Write" && target) add(target, (abs) => lineDiff(old(abs), str(inp.content)));
  else if (tool === "Edit" && target) add(target, (abs) => editLines(old(abs), inp));
  else if (tool === "MultiEdit" && target) {
    const edits = Array.isArray(inp.edits) ? inp.edits : [];
    add(target, (abs) => {
      const text = old(abs);
      return edits.reduce((n: number, e: unknown) => n + editLines(text, (e && typeof e === "object" ? e : {}) as Record<string, unknown>), 0);
    });
  } else if (tool === "NotebookEdit" && target) add(target, () => linesOf(str(inp.new_source)).length);
  else if (tool === "Bash" && typeof inp.command === "string") {
    // Any text that could hide a write on the line: no read-only exemption.
    const rules = hasNestedShell(inp.command) || HIDDEN_TEXT.test(inp.command) ? undefined : o.rules;
    const isSecret = (w: string) => rules !== undefined && riskRulesHit([w], rules, ["secrets"]).length > 0;
    walkBash(inp.command, start, (seg) => {
      if (!rules || !readOnlySsh(seg, isSecret)) touch.commands.push(...commandHeads(seg.words));
      // `sed -i SCRIPT FILE…`: writeTargets names every word; the script (no -e/-f given) is not a file.
      const script = seg.words[0] === "sed" && !seg.words.some((w) => /^(?:-e|-f|--expression|--file)/.test(w)) ? seg.words.slice(1).find((w) => !w.startsWith("-")) : undefined;
      for (const t of [...seg.redirects, ...writeTargets(seg).filter((w) => w !== script)]) add(resolve(seg.cwd, t), () => 0);
      const g = gitCall(seg);
      if (g && COMMIT_POINT.test(g.sub)) touch.commit = true;
      if (g && (g.sub === "rm" || g.sub === "mv")) for (const a of g.args) if (!a.startsWith("-")) add(resolve(g.repo, a), () => 0);
      return undefined;
    });
  } else if ((tool === "Agent" || tool === "Task") && inp.subagent_type === "planner") touch.planner = true;
  touch.paths = [...paths.values()];
  return touch;
}

// ── The guard (spec §5.3, §5.4) ─────────────────────────────────────────────────────────────────────────────

export interface SizeGuardOpts {
  size: OrderSize;
  folder: string;
  project: string;
  /** A side lane: a move to big stops it (there is no plan gate there). */
  side?: LaneKind;
  cfg: SizesCfg;
  planPaths: string[];
  /** The run's baseline (runBaseline). None → the folder is not in git: no commit points, the estimates only. */
  baseline?: RunBaseline;
  /** HEAD at the run's start (none in a repository with no commit yet: the empty tree). */
  startSha?: string;
  /** A plan this run held is approved → plan first ends. */
  planApproved: () => boolean;
  /** One move up (dispatch: the event, the operator's line, the dispatcher's note, the todo row). */
  onUp: (up: SizeUp) => void;
  now?: () => number;
  git?: GitRunWithStatus;
  files?: GuardFiles;
  /** Engine-supplied confined measurement. Unavailable never falls back to host Git. */
  measure?: () => ChangeMeasure | undefined;
}

/** What the run's end says (spec §5.3 "At the run's end"). */
export interface SizeEnd {
  size: OrderSize;
  /** The run ended in plan first with no plan of its own awaiting approval: the todo runs again, as big. */
  requeue: boolean;
  /** The final measure; absent outside git or when git could not be read. */
  measured?: ChangeMeasure;
  /** A move the final measure found, after nothing could be stopped. */
  late?: SizeUp;
  /** Moved up to big in this run, and it ended with its own plan waiting for Approve & build (spec AC 13). */
  planWaits?: true;
}

export interface SizeGuard {
  size(): OrderSize;
  /** Engine-only facts; access must be classified by the trusted caller. */
  steerTouch(touch: Touch, access: "read" | "plan" | "control" | "work"): string | undefined;
  /** Record only a successful mutation. */
  recordTouch(touch: Touch): void;
  /** The steer: a deny reason or undefined (no opinion). It never throws and never allows. */
  steer(tool: string, input: unknown, call?: { id?: string; shellFolder?: string }): string | undefined;
  onToolUse(id: string | undefined, tool: string, input: unknown, shellFolder?: string): void;
  onToolResult(id: string | undefined, isError: boolean): void;
  /** Another part of the engine found the order bigger (the plan gate held a plan). No deny. */
  raise(to: OrderSize, facts: Pick<SizeUp, "rule"> & Partial<SizeUp>): void;
  /** Moved to big in the main lane, and its plan is not approved yet. */
  planFirst(): boolean;
  /** The run ended: measure, record a late move, say whether the todo runs again as big. */
  end(o: { planAwaiting: boolean }): SizeEnd;
}

const rank = (s: OrderSize) => ORDER_SIZES.indexOf(s);
const EMPTY: ChangeSoFar = { files: new Map(), services: new Set() };
/** Steer-built touches kept for the stream's onToolUse (the hook and the stream may come in either order). */
const SEEN_MAX = 64;
const MARKDOWN = new Bun.Glob("**/*.md");
/** Plan first lets these run besides the reads: they change nothing in the project (load a skill or a tool's
 *  schema, read a background command's output). */
const PLAN_FIRST_TOOLS = new Set(["Skill", "ToolSearch", "BashOutput", "TaskOutput"]);

export function createSizeGuard(o: SizeGuardOpts): SizeGuard {
  const now = o.now ?? Date.now;
  const files = o.files ?? realGuardFiles;
  const rules = compileSizeRules(o.cfg, o.project, o.planPaths);
  const from = o.size;
  let size = o.size;
  let last: SizeUp | undefined;
  let planFirst = false;
  let sideStop = false;
  let sofar = { files: new Map<string, number>(), services: new Set<string>() };
  const pending = new Map<string, Touch>();
  const seen = new Map<string, Touch>();
  // The same, by tool-use id: two identical calls from two shell folders are two touches (ADR-0092).
  const seenById = new Map<string, Touch>();
  const ctx = { project: o.project, folder: o.folder };

  const hasFile = (rel: string) => files.exists(join(o.folder, rel));
  const ignored = (p: string) => rules.ignore.some((g) => g.match(p));
  const key = (tool: string, input: unknown, shellFolder?: string) => `${tool}\0${shellFolder ?? ""}\0${JSON.stringify(input) ?? ""}`;
  const build = (tool: string, input: unknown, shellFolder?: string): Touch => {
    const t = touchOf(tool, input, { folder: o.folder, ...(shellFolder ? { shellFolder } : {}), files, rules });
    for (const p of t.paths) {
      const service = serviceOf(p.path, rules, hasFile);
      if (service) p.service = service;
    }
    return t;
  };
  const measure = (): ChangeMeasure | undefined =>
    o.measure ? o.measure() : o.baseline ? measureRunChange({ folder: o.folder, startSha: o.startSha, baseline: o.baseline, rules, git: o.git, files }) : undefined;
  /** The measured change as one touch for the judge. The no-new-files paths are left out: those are the
   *  steer's to deny at the call, never a size. */
  const measuredPaths = (m: ChangeMeasure): Touch["paths"] => [
    ...[...m.files]
      .filter(([p]) => !rules.noNewFiles.some((g) => g.match(p)))
      .map(([p, lines]) => {
        const service = serviceOf(p, rules, hasFile);
        return { path: p, lines, created: m.created.has(p), ...(service ? { service } : {}) };
      }),
    // The ignored paths: no limit counts them; the secrets and deploy rules still see them.
    ...[...m.ignored].map((p) => ({ path: p, lines: 0, created: false })),
  ];
  /** Move up to `to` (never down); `from` stays the size the run started at. Calls onUp once a move. */
  const move = (to: OrderSize, facts: Omit<SizeUp, "from" | "to" | "at">): SizeUp | undefined => {
    if (rank(to) <= rank(size)) return undefined;
    size = to;
    const up: SizeUp = { ...facts, from, to, at: now() };
    last = up;
    faults.guard("sizeGuard.onUp", () => o.onUp(up), ctx);
    return up;
  };
  /** In plan first, these run: reads, Neo's and codebase-memory's tools, helper agents, the plan-writing skill
   *  and tool search, a background check's output, Markdown files. */
  const planFirstLets = (tool: string, input: unknown): boolean => {
    if (READ_TOOLS.has(tool) || PLAN_FIRST_TOOLS.has(tool) || tool.startsWith("mcp__neo__") || tool.startsWith("mcp__codebase-memory__")) return true;
    if (tool === "Agent" || tool === "Task") return true;
    if (tool !== "Write" && tool !== "Edit" && tool !== "MultiEdit") return false;
    const file = (input && typeof input === "object" ? (input as Record<string, unknown>).file_path : undefined);
    return typeof file === "string" && MARKDOWN.match(relative(o.folder, resolve(o.folder, file)));
  };

  const judge = (tool: string, input: unknown, call?: { id?: string; shellFolder?: string }): string | undefined => {
    if (sideStop) return READ_TOOLS.has(tool) ? undefined : sideStopSteer(last!);
    if (planFirst) {
      if (!o.planApproved()) return planFirstLets(tool, input) ? undefined : planFirstSteer(last!);
      planFirst = false;
    }
    if (size === "big") return undefined;
    const touch = build(tool, input, call?.shellFolder);
    seen.delete(key(tool, input, call?.shellFolder));
    seen.set(key(tool, input, call?.shellFolder), touch);
    if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value!);
    if (call?.id) {
      seenById.delete(call.id);
      seenById.set(call.id, touch);
      if (seenById.size > SEEN_MAX) seenById.delete(seenById.keys().next().value!);
      // The stream may have reported this call first, with the project folder: the hook's folder replaces it.
      if (pending.has(call.id)) pending.set(call.id, touch);
    }

    return judgeTouchEffect(touch);
  };

  const judgeTouchEffect = (touch: Touch): string | undefined => {
    let judged;
    if (touch.commit && (o.baseline || o.measure)) {
      // A commit point: the exact measure replaces the estimate. Never let through without one.
      const m = measure();
      if (!m) return measureFailedText("git could not be read", size);
      sofar = { files: m.files, services: m.services };
      const measured = measuredPaths(m);
      const own = touch.paths.filter((p) => !m.files.has(p.path));
      judged = judgeTouch(size, EMPTY, { ...touch, paths: [...measured, ...own] }, rules);
    } else {
      judged = judgeTouch(size, sofar, touch, rules);
    }
    if (judged.kind === "ok") return undefined;
    if (judged.kind === "deny") return judged.why === "planner" ? plannerDenyText(size) : JUST_FIX_TEXT;
    const up = move(judged.to, judged.up)!;
    if (up.to === "big" && o.side) {
      sideStop = true;
      return sideStopSteer(up);
    }
    if (up.to === "big") planFirst = true;
    return upSteer(up, o.cfg);
  };

  /** Supplied paths are facts; service classification still comes from the engine's file inventory. */
  const classifyTouch = (touch: Touch): Touch => ({
    ...touch,
    paths: touch.paths.map((p) => ({ ...p, service: serviceOf(p.path, rules, hasFile) })),
  });
  const record = (touch: Touch): void => {
    for (const p of touch.paths) {
      if (ignored(p.path)) continue;
      sofar.files.set(p.path, (sofar.files.get(p.path) ?? 0) + p.lines);
      if (p.service) sofar.services.add(p.service);
    }
  };

  return {
    size: () => size,
    steerTouch(touch, access) {
      try {
        if (sideStop) return access === "read" ? undefined : sideStopSteer(last!);
        if (planFirst) {
          if (!o.planApproved()) return access !== "work" ? undefined : planFirstSteer(last!);
          planFirst = false;
        }
        return size === "big" ? undefined : judgeTouchEffect(classifyTouch(touch));
      } catch (err) {
        faults.report("sizeGuard", err, ctx);
        return GUARD_ERROR_TEXT;
      }
    },
    recordTouch(touch) {
      faults.guard("sizeGuard.recordTouch", () => {
        if (size !== "big") record(classifyTouch(touch));
      }, ctx);
    },
    steer(tool, input, call) {
      // Closed on error, unlike the hook's open path for a throwing steer (spec §5.4).
      try {
        return judge(tool, input, call);
      } catch (err) {
        faults.report("sizeGuard", err, ctx);
        return GUARD_ERROR_TEXT;
      }
    },
    onToolUse(id, tool, input, shellFolder) {
      if (!id || size === "big") return;
      faults.guard("sizeGuard.onToolUse", () => {
        const touch = seenById.get(id) ?? seen.get(key(tool, input, shellFolder)) ?? build(tool, input, shellFolder);
        // Always recorded, even with no paths: the hook's reading (which may find some) replaces it either order.
        pending.set(id, touch);
      }, ctx);
    },
    onToolResult(id, isError) {
      const touch = id ? pending.get(id) : undefined;
      if (!touch) return;
      pending.delete(id!);
      if (isError) return; // a failed call changed nothing
      record(touch);
    },
    raise(to, facts) {
      faults.guard("sizeGuard.raise", () => {
        const up = move(to, facts);
        if (up?.to === "big" && o.side) sideStop = true;
      }, ctx);
    },
    planFirst: () => planFirst,
    end({ planAwaiting }) {
      // An approved plan ends plan first even when no call came after it (Approve & build runs the build).
      const requeue = () => planFirst && !planAwaiting && !(faults.guard("sizeGuard.planApproved", o.planApproved, ctx) ?? false);
      const waits = () => (from !== "big" && size === "big" && planAwaiting ? { planWaits: true as const } : {});
      try {
        const measured = measure();
        let late: SizeUp | undefined;
        if (measured && size !== "big") {
          const j = judgeTouch(size, EMPTY, { paths: measuredPaths(measured), commands: [], commit: false, planner: false }, rules);
          if (j.kind === "up") late = move(j.to, { ...j.up, late: true });
        }
        return { size, requeue: requeue(), ...(measured ? { measured } : {}), ...(late ? { late } : {}), ...waits() };
      } catch (err) {
        faults.report("sizeGuard", err, ctx);
        return { size, requeue: requeue(), ...waits() };
      }
    },
  };
}
