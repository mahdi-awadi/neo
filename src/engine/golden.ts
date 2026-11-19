/**
 * The golden set core (ADR-0114 decisions 1-4 and 10; spec 2026-11-12-p1-golden-set-design.md §4-§6).
 *
 * A golden entry is a past todo whose real change added or changed tests: the base commit, the order text, the real
 * head and an overlay (those test files at the head). The builder finds the commit range (`findSource`), splits the
 * change (`splitChange`), and proves the overlay (`proveEntry`): it must fail on the base for a valid reason and pass
 * at the head, `proofRuns` times each, in clean detached worktrees that always go in `finally`. The run classifier,
 * the `{files}` expansion and the glob matcher are the reproduction gate's (`reproduce.ts`, `verify-profile.ts`);
 * there is no second classifier here. Overlay bytes live under the held-out root (`storeOverlay`, `readOverlay`).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { parseDiff } from "./diff-lint";
import { git, hasCommit, isAncestor, type GitRunner } from "./git-read";
import { createDetachedWorktree, gitWrite, removeWorktree } from "./lane-worktree";
import type { GoldenEntryRow, Ledger, ReplayEntry as ReplayRow } from "./ledger";
import { ORDER_SIZES, type OrderSize } from "./order-size";
import { classifierFor, classifyRun, expandRun, ODD_NAME, readJunit, type Classifier, type JunitCounts, type RunClass } from "./reproduce";
import { runCommand, runCommandBaseEnv } from "./run-command";
import type { GoldenCfg } from "./efficiency-cfg";
import { WORK_KINDS, type WorkKind } from "./verdict";
import type { VerifyCfg, VerifyMode } from "./verify-cfg";
import { realVerifyFiles } from "./verify-files";
import type { ResolvedPolicy } from "./verify-policy";
import { matchesAny } from "./verify-profile";

// ---------------------------------------------------------------------------------------------------------
// Types

export type BaseClass = "assertion_failure" | "missing_symbol";
export interface GoldenOverlay {
  key: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  /** Test files the change deleted: not graded. */
  deleted: string[];
  /** The reproduce argv with `{files}`/`{dirs}`, from the accepted policy at build time. */
  run: string[];
  timeoutMs?: number;
  baseClass: BaseClass;
  symbols: string[];
  proof: { baseRuns: string[]; headRuns: string[]; at: number };
}
export interface GoldenSource {
  project: string; folder: string; todoId: number; orderIds: string[]; brief: string;
  size: OrderSize; workKind: WorkKind; baseSha: string; headSha: string; commits: string[];
  how: "run_commits" | "outcome" | "named";
}
export interface GoldenEntry {
  cohort: string; todoId: number; label: string; project: string; folder: string; workKind: WorkKind; size: OrderSize;
  brief: string; baseSha: string; headSha: string; policyHash: string; verifyMode: VerifyMode;
  orderIds: string[]; how: GoldenSource["how"]; overlay: GoldenOverlay;
}
/** `${harnessSha.slice(0,12)}.${harnessCfg.slice(0,12)}` */
export type HarnessKey = string;

/** The ledger reads the builder needs; the real `Ledger` satisfies it. */
export type GoldenLedger = Pick<Ledger, "todoById" | "todoOrderSpans" | "runCommitsForOrder">;

const REV_RE = /^[0-9a-f]{7,64}$/;
const KEY_RE = /^\d+-[0-9a-f]{12}$/;
const SHORT = 12;

// ---------------------------------------------------------------------------------------------------------
// 1. Source

const rej = (reject: string): { reject: string } => ({ reject });

/** The commit range of a todo's real change (spec §6 step 1), or the first reason it cannot be a golden entry. */
export function findSource(l: GoldenLedger, todoId: number, named?: { base: string; head: string }, run: GitRunner = git): GoldenSource | { reject: string } {
  const todo = l.todoById(todoId);
  if (!todo || todo.brief.trim() === "") return rej("no order text");
  const spans = l.todoOrderSpans(todoId);
  // Customer firewall (CLAUDE.md): a customer's text is never run again as operator work. Fail closed.
  if (todo.createdBy === "customer" || spans.some((s) => s.source === "customer")) return rej("a customer todo is never a golden entry");
  const orderIds = spans.map((s) => s.orderId);
  const folder = todo.folder;

  let base: string; let head: string; let how: GoldenSource["how"];
  let allowed: ((range: Array<{ sha: string; at: number }>) => boolean) | undefined;
  if (named) {
    if (!REV_RE.test(named.base) || !REV_RE.test(named.head)) return rej("the named range is not two commit shas");
    base = named.base; head = named.head; how = "named";
  } else {
    const runCommits = spans.flatMap((s) => l.runCommitsForOrder(s.orderId));
    const firstBase = spans.find((s) => s.baseSha !== undefined)?.baseSha;
    if (runCommits.length > 0 && firstBase) {
      const newest = [...runCommits].sort((a, b) => a.committedAt - b.committedAt).at(-1)!;
      base = firstBase; head = newest.sha; how = "run_commits";
      const own = new Set(runCommits.map((c) => c.sha));
      allowed = (range) => range.every((c) => own.has(c.sha));
    } else {
      const o = [...spans].reverse().find((s) => s.baseSha && s.headSha && s.baseSha !== s.headSha && s.endedAt !== undefined);
      if (!o) return rej("no commit range: no run commits, and no order with a base and a different head");
      base = o.baseSha!; head = o.headSha!; how = "outcome";
      // Author times are whole seconds; the order's start is floored to the second.
      const from = Math.floor(o.createdAt / 1000) * 1000;
      const to = o.endedAt!;
      allowed = (range) => range.every((c) => c.at >= from && c.at <= to);
    }
  }
  if (!REV_RE.test(base) || !REV_RE.test(head)) return rej("the recorded range is not two commit shas");
  if (!hasCommit(folder, base, run)) return rej(`base commit ${base.slice(0, SHORT)} is not in the repository`);
  if (!hasCommit(folder, head, run)) return rej(`head commit ${head.slice(0, SHORT)} is not in the repository`);
  const fullBase = run(folder, ["rev-parse", "--verify", `${base}^{commit}`])?.trim();
  const fullHead = run(folder, ["rev-parse", "--verify", `${head}^{commit}`])?.trim();
  if (!fullBase || !fullHead) return rej("cannot read the range");
  if (fullBase === fullHead) return rej("base equals head");
  if (!isAncestor(folder, fullBase, fullHead, run)) return rej("the base is not an ancestor of the head");
  const merges = run(folder, ["rev-list", "--merges", `${fullBase}..${fullHead}`]);
  if (merges === undefined) return rej("cannot read the range");
  if (merges.trim() !== "") return rej("the range holds a merge commit");
  const log = run(folder, ["log", "--reverse", "--format=%H %at", `${fullBase}..${fullHead}`]);
  if (log === undefined) return rej("cannot read the range");
  const range = log.split("\n").filter(Boolean).map((line) => {
    const [sha, at] = line.split(" ");
    return { sha: sha!, at: Number(at) * 1000 };
  });
  if (range.length === 0) return rej("the range holds no commit");
  if (allowed && !allowed(range)) return rej("the range holds other work");
  return {
    project: todo.project, folder, todoId, orderIds, brief: todo.brief, size: todo.size, workKind: todo.workKind,
    baseSha: fullBase, headSha: fullHead, commits: range.map((c) => c.sha), how,
  };
}

// ---------------------------------------------------------------------------------------------------------
// 2. Split and base classification (pure)

export function splitChange(paths: string[], testGlobs: string[]): { tests: string[]; code: string[] } {
  const tests: string[] = [];
  const code: string[] = [];
  for (const p of paths) (matchesAny(p, testGlobs) ? tests : code).push(p);
  return { tests, code };
}

const DECL = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const BRACES = /\bexport\s*(?:type\s*)?\{([^}]*)\}/;
const EXT = /\.(?:[cm]?[jt]sx?|json)$/;

/** Names declared on added lines and paths of new files, from a code-only diff. */
function codeAdds(codeDiff: string): { names: Set<string>; files: string[] } {
  const names = new Set<string>();
  const files: string[] = [];
  const blocks = codeDiff.split(/^(?=diff --git )/m).filter((b) => b.startsWith("diff --git "));
  for (const block of blocks) {
    const f = parseDiff(block)[0];
    if (!f) continue;
    const header = block.split(/^@@/m)[0] ?? "";
    if (/^new file mode/m.test(header) && !f.deleted) files.push(f.newPath);
    for (const { text } of f.added) {
      const d = DECL.exec(text);
      if (d) names.add(d[1]!);
      const b = BRACES.exec(text);
      if (b) {
        for (const part of b[1]!.split(",")) {
          const words = part.trim().split(/\s+as\s+/);
          const name = words.at(-1)?.trim();
          if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        }
      }
    }
  }
  return { names, files };
}

/** `../src/slug.ts` → `src/slug`: the comparable tail of a module path. */
const modTail = (p: string): string => p.replace(/\\/g, "/").replace(/^(?:\.{1,2}\/)+/, "").replace(EXT, "");

function moduleAdded(mod: string, added: string[]): boolean {
  const m = modTail(mod);
  if (m === "") return false;
  return added.some((f) => {
    const a = f.replace(EXT, "");
    return a === m || a.endsWith(`/${m}`) || m.endsWith(`/${a}`);
  });
}

/**
 * One base run's class (spec §6 step 4). A setup error becomes `missing_symbol` only when every name the symbol
 * patterns catch (group 1) is declared on an added line of the code-only diff, or names a module the diff adds.
 */
export function baseFailure(
  r: { exit: number | null; timedOut: boolean; output: string }, c: Classifier, codeDiff: string, patterns: RegExp[], junit?: JunitCounts | "missing",
): { cls: "assertion_failure" | "missing_symbol" | "pass" | "setup_error"; symbols: string[] } {
  const cls = classifyRun(r, c, junit);
  if (cls !== "setup_error") return { cls, symbols: [] };
  if (r.timedOut) return { cls, symbols: [] };
  const caught: string[] = [];
  for (const p of patterns) {
    const g = new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);
    for (const m of r.output.matchAll(g)) if (m[1]) caught.push(m[1]);
  }
  if (caught.length === 0) return { cls, symbols: [] };
  const adds = codeAdds(codeDiff);
  const symbols: string[] = [];
  for (const name of new Set(caught)) {
    if (adds.names.has(name)) symbols.push(name);
    else if (moduleAdded(name, adds.files)) symbols.push(modTail(name).split("/").at(-1)!);
    else return { cls: "setup_error", symbols: [] };
  }
  return { cls: "missing_symbol", symbols: [...new Set(symbols)] };
}

// ---------------------------------------------------------------------------------------------------------
// 3. Proof

export interface ProofExecResult { exit: number | null; timedOut: boolean; output: string; spawnError?: string }
export interface ProofDeps {
  /** Bounded git reads in the project folder. */
  git: GitRunner;
  /** A file's bytes at a commit; undefined when absent or unreadable. */
  blob(sha: string, path: string): Buffer | undefined;
  /** The project's current accepted policy (its `reproduce`, `paths.tests`, frozen files and setup). */
  policy: ResolvedPolicy | undefined;
  bug: VerifyCfg["bug"];
  golden: Pick<GoldenCfg, "proofRuns" | "maxOverlayFiles" | "symbolPatterns" | "allowUnnamedSymbols">;
  /** A detached worktree at `sha` with the frozen files written over it and the frozen setup run there. */
  prepare(sha: string, key: string): Promise<{ ok: true; path: string } | { ok: false; reason: string }>;
  release(path: string): Promise<void> | void;
  /** One engine command (verify's env, cap and timeout). */
  exec(argv: string[], cwd: string, timeoutMs: number | undefined): Promise<ProofExecResult>;
  now(): number;
}

function firstLine(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /error|fail|cannot|not found/i.test(l)) ?? lines[0] ?? "no output").slice(0, 200);
}

/** A repo-relative path that stays inside its root: no absolute path, no `..`, no odd byte. */
function safeRel(p: string): boolean {
  if (p === "" || isAbsolute(p) || ODD_NAME.test(p)) return false;
  const n = normalize(p);
  return n === p && !n.split("/").some((s) => s === ".." || s === "." || s === "");
}

function writeInto(tree: string, bytes: Map<string, Buffer>): void {
  for (const [p, b] of bytes) {
    const full = join(tree, p);
    mkdirSync(dirname(full), { recursive: true });
    rmSync(full, { force: true });
    writeFileSync(full, b);
  }
}

let seq = 0;

/** Prove one entry (spec §6 steps 2-6). Never throws; both worktrees are released in `finally`. */
export async function proveEntry(src: GoldenSource, d: ProofDeps): Promise<{ overlay: GoldenOverlay; bytes: Map<string, Buffer> } | { reject: string }> {
  const spec = d.policy?.reproduce;
  if (!spec || !spec.run.some((w) => w === "{files}" || w === "{dirs}")) return rej("declare reproduce in .neo/checks.json");
  const testGlobs = d.policy!.paths.tests.length > 0 ? d.policy!.paths.tests : d.bug.testGlobs;

  // 2. Split.
  const ns = d.git(src.folder, ["diff", "--name-status", "--no-renames", "-z", src.baseSha, src.headSha]);
  if (ns === undefined) return rej("cannot read the change");
  const parts = ns.split("\0");
  const changed: Array<{ status: string; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) changed.push({ status: parts[i]![0]!, path: parts[i + 1]! });
  const odd = changed.find((c) => ODD_NAME.test(c.path));
  if (odd) return rej(`a file name has a control or quoting character: ${JSON.stringify(odd.path)}`);
  const { tests, code } = splitChange(changed.map((c) => c.path), testGlobs);
  const testSet = new Set(tests);
  const deleted = changed.filter((c) => testSet.has(c.path) && c.status === "D").map((c) => c.path);
  const files = changed.filter((c) => testSet.has(c.path) && c.status !== "D").map((c) => c.path);
  if (files.length === 0) return rej("no test change");
  if (files.length > d.golden.maxOverlayFiles) return rej(`${files.length} test files changed; at most ${d.golden.maxOverlayFiles}`);
  const bytes = new Map<string, Buffer>();
  for (const f of files) {
    const b = d.blob(src.headSha, f);
    if (!b) return rej(`cannot read ${f} at the head`);
    bytes.set(f, b);
  }
  const codeDiff = code.length === 0 ? "" : d.git(src.folder, ["diff", "--no-color", "-U0", src.baseSha, src.headSha, "--", ...code.map((p) => `:(literal)${p}`)]);
  if (codeDiff === undefined) return rej("cannot read the code change");

  const classifier = classifierFor(spec, d.bug);
  const runs = Math.max(1, d.golden.proofRuns);
  const argv = expandRun(spec.run, files);
  const key = `${src.todoId}-${src.headSha.slice(0, SHORT)}`;
  const made: string[] = [];

  const once = async (cwd: string): Promise<{ r: ProofExecResult; junit?: JunitCounts | "missing" } | { reject: string }> => {
    const junitFile = spec.junit !== undefined && safeRel(spec.junit) ? join(cwd, spec.junit) : undefined;
    if (spec.junit !== undefined && !junitFile) return rej("the junit path leaves the worktree");
    if (junitFile) rmSync(junitFile, { force: true });
    const r = await d.exec(argv, cwd, spec.timeoutMs);
    if (r.spawnError) return rej(`cannot run the tests: ${r.spawnError}`);
    return { r, ...(junitFile ? { junit: readJunit(junitFile, d.bug.junitMaxBytes) } : {}) };
  };
  const tree = async (sha: string, tag: string): Promise<string | { reject: string }> => {
    const p = await d.prepare(sha, `golden-${key}-${tag}-${process.pid}-${++seq}`);
    if (!p.ok) return rej(`cannot prepare the ${tag} worktree: ${p.reason}`);
    made.push(p.path);
    writeInto(p.path, bytes);
    return p.path;
  };

  try {
    // 4. Base proof.
    const baseTree = await tree(src.baseSha, "base");
    if (typeof baseTree !== "string") return baseTree;
    const base: Array<{ cls: string; symbols: string[]; output: string }> = [];
    for (let i = 0; i < runs; i++) {
      const o = await once(baseTree);
      if ("reject" in o) return o;
      base.push({ ...baseFailure(o.r, classifier, codeDiff, d.golden.symbolPatterns, o.junit), output: o.r.output });
    }
    const classes = base.map((b) => b.cls);
    if (classes.every((c) => c === "pass")) return rej("passes on base");
    if (new Set(classes).size > 1) return rej("flaky on base");
    if (classes[0] === "setup_error") return rej(`a setup error on base: ${firstLine(base[0]!.output)}`);
    const baseClass = classes[0] as BaseClass;
    const symbols = [...new Set(base.flatMap((b) => b.symbols))];
    await d.release(baseTree);
    made.splice(made.indexOf(baseTree), 1);

    // 5. Head proof.
    const headTree = await tree(src.headSha, "head");
    if (typeof headTree !== "string") return headTree;
    const head: RunClass[] = [];
    for (let i = 0; i < runs; i++) {
      const o = await once(headTree);
      if ("reject" in o) return o;
      head.push(classifyRun(o.r, classifier, o.junit));
    }
    if (!head.every((c) => c === "pass")) return rej(head.some((c) => c === "pass") ? "flaky at head" : "fails at the real head");

    // 6. Names.
    if (baseClass === "missing_symbol" && !d.golden.allowUnnamedSymbols) {
      const missing = symbols.filter((s) => !src.brief.includes(s));
      if (missing.length > 0) return rej(`the hidden tests need names the order does not give: ${missing.join(", ")}`);
    }
    const overlay: GoldenOverlay = {
      key, files: files.map((path) => { const b = bytes.get(path)!; return { path, sha256: sha256(b), bytes: b.length }; }), deleted,
      run: [...spec.run], ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
      baseClass, symbols, proof: { baseRuns: classes, headRuns: head, at: d.now() },
    };
    return { overlay, bytes };
  } catch (e) {
    return rej(`proof failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    for (const p of made) {
      try { await d.release(p); } catch { /* the boot sweep of the verify roots catches the rest */ }
    }
  }
}

/** The frozen files of `policy` written over `dir`, then its setup commands there (as `verify.ts` prepares a tree).
 *  The one implementation: the proof's `prepare` and the grader both use it. */
export async function frozenSetup(dir: string, policy: ResolvedPolicy, policyFiles: readonly string[], exec: ProofDeps["exec"]): Promise<{ ok: true } | { ok: false; reason: string }> {
  const restored = await realVerifyFiles.restoreFrozenFiles(dir, policy, policyFiles);
  if (typeof restored === "string") return { ok: false, reason: restored };
  for (const c of policy.setup) {
    const r = await exec(c.argv, dir, c.timeoutMs);
    if (r.spawnError || r.timedOut || r.exit !== 0) return { ok: false, reason: `setup ${c.name} failed: ${r.spawnError ?? firstLine(r.output)}` };
  }
  return { ok: true };
}

/** The real seams: detached worktrees under `verify.worktreeRoot`, frozen files and setup like `verify.ts` `prepare`,
 *  commands through `runCommand` with verify's env, timeout and output cap. */
export function realProofDeps(folder: string, policy: ResolvedPolicy | undefined, cfg: VerifyCfg, golden: GoldenCfg): ProofDeps {
  const envIn = (dir: string): Record<string, string> => ({ ...cfg.env, PATH: `${join(dir, "node_modules", ".bin")}:${runCommandBaseEnv().PATH ?? ""}` });
  const exec: ProofDeps["exec"] = async (argv, cwd, timeoutMs) => {
    const r = await runCommand(argv, { cwd, timeoutMs: timeoutMs ?? cfg.checkTimeoutMs, maxOutputChars: cfg.maxOutputChars, env: envIn(cwd) });
    const output = r.stdout + (r.stderr ? (r.stdout ? "\n" : "") + r.stderr : "");
    return { exit: r.exit, timedOut: r.timedOut, output, ...(r.spawnError ? { spawnError: r.spawnError } : {}) };
  };
  const release = (path: string): void => { removeWorktree(folder, path, { force: true }, gitWrite); };
  return {
    git: (f, args) => git(f, args, cfg.gitTimeoutMs, cfg.gitMaxBytes),
    blob(sha, path) {
      if (!REV_RE.test(sha) || !safeRel(path)) return undefined;
      try {
        const r = spawnSync("git", ["-C", folder, "show", `${sha}:${path}`], { timeout: cfg.gitTimeoutMs, maxBuffer: cfg.gitMaxBytes, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
        return r.status === 0 ? Buffer.from(r.stdout) : undefined;
      } catch {
        return undefined;
      }
    },
    policy, bug: cfg.bug, golden,
    async prepare(sha, key) {
      const made = createDetachedWorktree(folder, sha, cfg.worktreeRoot, key, gitWrite);
      if ("error" in made) return { ok: false, reason: made.error };
      if (policy) {
        const ready = await frozenSetup(made.path, policy, cfg.policyFiles, exec);
        if (!ready.ok) { release(made.path); return ready; }
      }
      return { ok: true, path: made.path };
    },
    release,
    exec,
    now: () => Date.now(),
  };
}

// ---------------------------------------------------------------------------------------------------------
// 7. The overlay store (spec §4.2)

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

function storeDir(root: string, key: string): string | undefined {
  return KEY_RE.test(key) ? join(resolve(root), ".golden", key) : undefined;
}

function mkdirPrivate(base: string, rel: string): void {
  let cur = base;
  for (const seg of rel.split("/").filter(Boolean)) {
    cur = join(cur, seg);
    if (!existsSync(cur)) mkdirSync(cur, { mode: 0o700 });
    chmodSync(cur, 0o700);
  }
}

/** Write the overlay bytes and `manifest.json` under `<root>/.golden/<key>/` (files 0600, folders 0700). A byte that
 *  does not match the manifest, an unsafe key or an escaping path throws; an old store of the same key is replaced. */
export function storeOverlay(root: string, o: GoldenOverlay, bytes: Map<string, Buffer>): void {
  const dir = storeDir(root, o.key);
  if (!dir) throw new Error(`unsafe overlay key ${JSON.stringify(o.key)}`);
  for (const f of o.files) {
    if (!safeRel(f.path)) throw new Error(`unsafe overlay path ${JSON.stringify(f.path)}`);
    const b = bytes.get(f.path);
    if (!b || b.length !== f.bytes || sha256(b) !== f.sha256) throw new Error(`overlay bytes of ${f.path} do not match the manifest`);
  }
  const top = resolve(root);
  mkdirSync(top, { recursive: true });
  mkdirPrivate(top, ".golden");
  rmSync(dir, { recursive: true, force: true });
  mkdirPrivate(top, `.golden/${o.key}/overlay`);
  for (const f of o.files) {
    mkdirPrivate(join(dir, "overlay"), dirname(f.path) === "." ? "" : dirname(f.path));
    const full = join(dir, "overlay", f.path);
    writeFileSync(full, bytes.get(f.path)!, { mode: 0o600 });
    chmodSync(full, 0o600);
  }
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify(o), { mode: 0o600 });
  chmodSync(manifest, 0o600);
}

/** The overlay bytes, each checked against the manifest's size and sha256; a link, a missing file, a changed byte or a
 *  path that leaves the store is a problem (the grader then grades `unavailable`). */
export function readOverlay(root: string, o: GoldenOverlay): Map<string, Buffer> | { problem: string } {
  const dir = storeDir(root, o.key);
  if (!dir) return { problem: `unsafe overlay key ${JSON.stringify(o.key)}` };
  const top = join(dir, "overlay");
  const out = new Map<string, Buffer>();
  for (const f of o.files) {
    if (!safeRel(f.path)) return { problem: `unsafe overlay path ${JSON.stringify(f.path)}` };
    const full = join(top, f.path);
    const back = relative(top, full);
    if (back.startsWith("..") || isAbsolute(back)) return { problem: `unsafe overlay path ${JSON.stringify(f.path)}` };
    try {
      if (!lstatSync(full).isFile()) return { problem: `overlay file ${f.path} is not a plain file` };
      const b = readFileSync(full);
      if (b.length !== f.bytes || sha256(b) !== f.sha256) return { problem: `overlay file ${f.path} changed` };
      out.set(f.path, b);
    } catch {
      return { problem: `overlay file ${f.path} is missing` };
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Rows and ids

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const VERIFY_MODES: readonly string[] = ["off", "observe", "enforce"];
const HOWS: readonly string[] = ["run_commits", "outcome", "named"];

function parseOverlay(text: string): GoldenOverlay | undefined {
  let o: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    o = v as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const proof = o.proof as Record<string, unknown> | undefined;
  if (!isStr(o.key) || !KEY_RE.test(o.key) || !isStrs(o.deleted) || !isStrs(o.run) || !isStrs(o.symbols)) return undefined;
  if (o.baseClass !== "assertion_failure" && o.baseClass !== "missing_symbol") return undefined;
  if (o.timeoutMs !== undefined && typeof o.timeoutMs !== "number") return undefined;
  if (!proof || !isStrs(proof.baseRuns) || !isStrs(proof.headRuns) || typeof proof.at !== "number") return undefined;
  if (!Array.isArray(o.files) || o.files.length === 0) return undefined;
  const files: GoldenOverlay["files"] = [];
  for (const f of o.files as Array<Record<string, unknown>>) {
    if (!f || !isStr(f.path) || !safeRel(f.path) || !isStr(f.sha256) || !/^[0-9a-f]{64}$/.test(f.sha256) || typeof f.bytes !== "number") return undefined;
    files.push({ path: f.path, sha256: f.sha256, bytes: f.bytes });
  }
  return {
    key: o.key, files, deleted: o.deleted, run: o.run, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs as number } : {}),
    baseClass: o.baseClass, symbols: o.symbols, proof: { baseRuns: proof.baseRuns, headRuns: proof.headRuns, at: proof.at },
  };
}

/** A golden ledger row (v31) as the row the ledger stores. `recorded` holds what is known: order ids and the source. */
export function entryToGoldenRow(e: GoldenEntry, addedAt: number): GoldenEntryRow {
  return {
    cohort: e.cohort, todoId: e.todoId, label: e.label, project: e.project, folder: e.folder, workKind: e.workKind, size: e.size,
    brief: e.brief, baseSha: e.baseSha, policyHash: e.policyHash, verifyMode: e.verifyMode,
    recorded: { orderIds: e.orderIds, how: e.how }, addedAt, kind: "golden", headSha: e.headSha, overlay: JSON.stringify(e.overlay),
  };
}

/** A stored golden row as an entry, or undefined when it is not golden or any field is not what a run needs. */
export function goldenFromRow(r: ReplayRow): GoldenEntry | undefined {
  if (r.kind !== "golden" || !isStr(r.headSha) || !isStr(r.overlay)) return undefined;
  if (!(WORK_KINDS as readonly string[]).includes(r.workKind) || !(ORDER_SIZES as readonly string[]).includes(r.size)) return undefined;
  if (!VERIFY_MODES.includes(r.verifyMode)) return undefined;
  const rec = r.recorded as { orderIds?: unknown; how?: unknown } | null;
  if (!rec || typeof rec !== "object" || !isStrs(rec.orderIds) || !isStr(rec.how) || !HOWS.includes(rec.how)) return undefined;
  const overlay = parseOverlay(r.overlay);
  if (!overlay) return undefined;
  return {
    cohort: r.cohort, todoId: r.todoId, label: r.label, project: r.project, folder: r.folder, workKind: r.workKind as WorkKind,
    size: r.size as OrderSize, brief: r.brief, baseSha: r.baseSha, headSha: r.headSha, policyHash: r.policyHash,
    verifyMode: r.verifyMode as VerifyMode, orderIds: rec.orderIds, how: rec.how as GoldenSource["how"], overlay,
  };
}

export function harnessKey(harnessSha: string, harnessCfg: string): HarnessKey {
  return `${harnessSha.slice(0, SHORT)}.${harnessCfg.slice(0, SHORT)}`;
}

const KEY_PART = "[A-Za-z0-9_-]{1,12}\\.[A-Za-z0-9_-]{1,12}";
const CMP_RE = new RegExp(`^([A-Za-z0-9][A-Za-z0-9._-]*)@(${KEY_PART})\\.\\.(${KEY_PART})$`);

/** `<cohort>@<harnessA>..<harnessB>` (ADR-0114 decision 10). */
export function comparisonId(cohort: string, a: HarnessKey, b: HarnessKey): string {
  return `${cohort}@${a}..${b}`;
}

export function parseComparisonId(s: string): { cohort: string; a: HarnessKey; b: HarnessKey } | undefined {
  const m = CMP_RE.exec(s);
  return m ? { cohort: m[1]!, a: m[2]!, b: m[3]! } : undefined;
}
