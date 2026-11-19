// The verification policy (W1 spec §3.3, ADR-0085): what "checked" means for a project, read from a
// COMMIT (never the working tree), hashed, and frozen per order. Pure except `realPolicyGit`, the one
// bounded git reader. This module reports facts; it raises no attention item (the caller reconciles).
import { createHash } from "node:crypto";
import { ltrIsolate } from "./bidi";
import { CATALOG_NAME_RE } from "./catalog";
import { type ContractSide, placeholderProblem } from "./contracts";
import { git } from "./git-read";
import type { VerifyCfg } from "./verify-cfg";

export interface CheckSpec {
  name: string; run: string[] | string; timeoutMs?: number;
  /** W6: a contract check's side and APIs; only in `groups.contract`, written only when declared. */
  side?: ContractSide; apis?: string[];
}
export interface ReproduceSpec {
  /** 2-40 words; exactly one is "{files}" or "{dirs}" (never the first). */
  run: string[];
  timeoutMs?: number;
  failExit?: number[];
  setupPatterns?: string[];
  assertionPatterns?: string[];
  /** A repo-relative path the run writes a JUnit XML report to. */
  junit?: string;
}
/** ADR-0115 decision 9: how the engine starts the project's app for the tester. Part of the frozen policy. */
export interface AppSpec {
  /** argv, no shell; `{port}` is replaced with a free loopback port. */
  start: string[];
  /** Loopback only: `http://127.0.0.1` or `http://localhost`, with `{port}` or a fixed port, and an optional path. */
  url: string;
  /** Polled until a 2xx; `timeoutMs` absent = `verify.tester.appStartTimeoutMs`. */
  ready: { path: string; timeoutMs?: number };
  /** A path (or query) under the url with `{locale}`, e.g. `/{locale}/`. */
  localeUrl?: string;
}
export interface ChecksFileV1 {
  version: 1;
  setup?: CheckSpec[];
  checks: CheckSpec[];
  groups?: { migration?: CheckSpec[]; contract?: CheckSpec[] };
  paths?: { tests?: string[]; docs?: string[]; ui?: string[]; migration?: string[]; contract?: string[] };
  ui?: { locales?: string[] };
  heldOut?: boolean;
  dependsOn?: string[];
  envProbe?: string[][];
  reproduce?: ReproduceSpec;
  app?: AppSpec;
}
export interface ResolvedCommand { name: string; argv: string[]; alias?: string; timeoutMs?: number; side?: ContractSide; apis?: string[] }
export interface ResolvedPolicy {
  version: 1;
  setup: ResolvedCommand[];
  checks: ResolvedCommand[];
  groups: { migration: ResolvedCommand[]; contract: ResolvedCommand[] };
  paths: { tests: string[]; docs: string[]; ui: string[]; migration: string[]; contract: string[] };
  locales: string[];
  heldOut: boolean;
  files: Array<{ path: string; sha256: string; content: string }>;
  envProbe: string[][];
  /** Present only when declared, so the hash of every older policy is unchanged. */
  reproduce?: ReproduceSpec;
  /** Present only when declared (same reason). */
  app?: AppSpec;
  /** First word of every command (acceptance checks may use only these). */
  programs: string[];
}
export interface PolicyGit {
  /** `git show <sha>:<path>`, bounded; undefined when the path is absent at that revision. */
  show(folder: string, sha: string, path: string): string | undefined;
  /** Repo-relative paths at `sha` that match a glob (for the default policy files). */
  ls(folder: string, sha: string, globs: string[]): string[];
}
export type PolicyRead =
  | { kind: "ok"; policy: ResolvedPolicy; hash: string }
  | { kind: "none" }
  | { kind: "invalid"; error: string };

export const CHECKS_PATH = ".neo/checks.json";
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SETUP = 5;
const MAX_CHECKS = 20;
const MAX_GROUP = 10;
const MAX_DEPENDS = 20;
const MAX_ENV_PROBE = 5;
const MAX_RUN_WORDS = 40;
const MAX_FAIL_EXIT = 10;
const MAX_PATTERNS = 20;
const MAX_APIS = 20;
const MAX_PATTERN_CHARS = 200;
const MAX_JUNIT_CHARS = 300;
const PLACEHOLDERS = ["{files}", "{dirs}"];
const PATH_KEYS = ["tests", "docs", "ui", "migration", "contract"] as const;

type Err = { error: string };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function globError(g: unknown, where: string): string | undefined {
  if (typeof g !== "string" || g.length === 0) return `${where}: a glob must be a non-empty string`;
  // Bun.Glob accepts anything without throwing, so balance brackets and braces ourselves.
  let sq = false;
  let br = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "\\") { if (i === g.length - 1) return `${where}: invalid glob "${g}" (trailing backslash)`; i++; continue; }
    if (c === "[") sq = true;
    else if (c === "]") sq = false;
    else if (!sq && c === "{") br++;
    else if (!sq && c === "}" && --br < 0) return `${where}: invalid glob "${g}" (unbalanced braces)`;
  }
  if (sq || br !== 0) return `${where}: invalid glob "${g}" (unbalanced brackets)`;
  return undefined;
}
function globList(v: unknown, where: string, max = Infinity): string[] | Err {
  if (!Array.isArray(v)) return { error: `${where} must be an array` };
  if (v.length > max) return { error: `${where} has more than ${max} entries` };
  for (const g of v) { const e = globError(g, where); if (e) return { error: e }; }
  return v as string[];
}

function specList(v: unknown, where: string, min: number, max: number, seen: Set<string>, sidedOk = false): CheckSpec[] | Err {
  if (!Array.isArray(v)) return { error: `${where} must be an array` };
  if (v.length < min || v.length > max) return { error: `${where} needs ${min}-${max} entries (has ${v.length})` };
  const out: CheckSpec[] = [];
  for (const s of v) {
    if (!isObj(s)) return { error: `${where}: each entry must be an object` };
    const { name, run, timeoutMs, side, apis } = s;
    if (typeof name !== "string" || !NAME_RE.test(name)) return { error: `${where}: bad name ${JSON.stringify(name)} (use ${NAME_RE.source})` };
    if (seen.has(name)) return { error: `${where}: duplicate name "${name}"` };
    seen.add(name);
    if (typeof run === "string") {
      if (run.trim() === "") return { error: `${where} "${name}": run must not be empty` };
    } else if (Array.isArray(run)) {
      if (run.length < 1 || run.length > MAX_RUN_WORDS || run.some((w) => typeof w !== "string" || w === "")) {
        return { error: `${where} "${name}": run needs 1-${MAX_RUN_WORDS} non-empty strings` };
      }
    } else return { error: `${where} "${name}": run must be a string array or a script name` };
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 0)) {
      return { error: `${where} "${name}": timeoutMs must be a whole number of ms, 0 or more (0 = no limit)` };
    }
    if (!sidedOk && (side !== undefined || apis !== undefined)) return { error: `${where} "${name}": side and apis are allowed only in groups.contract` };
    if (side !== undefined && side !== "provider" && side !== "consumer") return { error: `${where} "${name}": side must be "provider" or "consumer"` };
    if (apis !== undefined) {
      if (side === undefined) return { error: `${where} "${name}": apis needs a side` };
      if (!Array.isArray(apis) || apis.length < 1 || apis.length > MAX_APIS || apis.some((a) => typeof a !== "string" || !CATALOG_NAME_RE.test(a)) || new Set(apis).size !== apis.length) {
        return { error: `${where} "${name}": apis needs 1-${MAX_APIS} different catalogue API names` };
      }
    }
    const problem = placeholderProblem({ run: run as string[] | string, ...(side !== undefined ? { side: side as ContractSide } : {}) });
    if (problem) return { error: `${where} "${name}": ${problem}` };
    out.push({
      name, run: run as string[] | string,
      ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}),
      ...(side !== undefined ? { side: side as ContractSide } : {}),
      ...(apis !== undefined ? { apis: apis as string[] } : {}),
    });
  }
  return out;
}

function patternList(v: unknown, where: string): string[] | Err {
  if (!Array.isArray(v) || v.length > MAX_PATTERNS) return { error: `${where} must be at most ${MAX_PATTERNS} regexes` };
  for (const x of v) {
    if (typeof x !== "string" || x === "" || x.length > MAX_PATTERN_CHARS) return { error: `${where}: each regex must be 1-${MAX_PATTERN_CHARS} characters` };
    try { new RegExp(x); } catch { return { error: `${where}: "${x}" is not a valid regex` }; }
  }
  return v as string[];
}

function reproduceSpec(v: unknown): ReproduceSpec | Err {
  if (!isObj(v)) return { error: "reproduce must be an object" };
  const { run, timeoutMs, failExit, setupPatterns, assertionPatterns, junit } = v;
  if (!Array.isArray(run) || run.length < 2 || run.length > MAX_RUN_WORDS || run.some((w) => typeof w !== "string" || w === "")) {
    return { error: `reproduce.run needs 2-${MAX_RUN_WORDS} non-empty strings` };
  }
  const marks = run.map((w, i) => (PLACEHOLDERS.includes(w as string) ? i : -1)).filter((i) => i >= 0);
  if (marks.length !== 1 || marks[0] === 0) return { error: "reproduce.run needs exactly one {files} or {dirs} word, and not as the first word" };
  const out: ReproduceSpec = { run: run as string[] };
  if (timeoutMs !== undefined) {
    if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 0) {
      return { error: "reproduce.timeoutMs must be a whole number of ms, 0 or more (0 = no limit)" };
    }
    out.timeoutMs = timeoutMs as number;
  }
  if (failExit !== undefined) {
    if (!Array.isArray(failExit) || failExit.length > MAX_FAIL_EXIT || failExit.some((n) => !Number.isInteger(n) || n < 1 || n > 255)) {
      return { error: `reproduce.failExit must be at most ${MAX_FAIL_EXIT} whole numbers from 1 to 255` };
    }
    out.failExit = failExit as number[];
  }
  if (setupPatterns !== undefined) { const r = patternList(setupPatterns, "reproduce.setupPatterns"); if ("error" in r) return r; out.setupPatterns = r; }
  if (assertionPatterns !== undefined) { const r = patternList(assertionPatterns, "reproduce.assertionPatterns"); if ("error" in r) return r; out.assertionPatterns = r; }
  if (junit !== undefined) {
    if (typeof junit !== "string" || junit.length > MAX_JUNIT_CHARS || !safeRel(junit)) return { error: `reproduce.junit must be a safe repo-relative path of at most ${MAX_JUNIT_CHARS} characters` };
    out.junit = junit;
  }
  return out;
}

const APP_KEYS = new Set(["start", "url", "ready", "localeUrl"]);
const APP_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost):(\{port\}|[1-9][0-9]{0,4})(\/[^\s?#]*)?$/;
const MAX_APP_URL_CHARS = 300;

function appSpec(v: unknown): AppSpec | Err {
  if (!isObj(v)) return { error: "app must be an object" };
  for (const k of Object.keys(v)) if (!APP_KEYS.has(k)) return { error: `app: unknown key "${k}"` };
  const { start, url, ready, localeUrl } = v;
  if (!Array.isArray(start) || start.length < 1 || start.length > MAX_RUN_WORDS || start.some((w) => typeof w !== "string" || w === "")) {
    return { error: `app.start needs 1-${MAX_RUN_WORDS} non-empty strings` };
  }
  if (typeof url !== "string" || url.length > MAX_APP_URL_CHARS || !APP_URL_RE.test(url)) {
    return { error: "app.url must be http://127.0.0.1:<port> or http://localhost:<port> ({port} allowed), loopback only" };
  }
  if (!isObj(ready) || typeof ready.path !== "string" || !ready.path.startsWith("/") || ready.path.length > MAX_APP_URL_CHARS || /\s/.test(ready.path)) {
    return { error: "app.ready needs a path that starts with /" };
  }
  const out: AppSpec = { start: start as string[], url, ready: { path: ready.path } };
  if (ready.timeoutMs !== undefined) {
    if (!Number.isInteger(ready.timeoutMs) || (ready.timeoutMs as number) <= 0) return { error: "app.ready.timeoutMs must be a whole number of ms above 0" };
    out.ready.timeoutMs = ready.timeoutMs as number;
  }
  if (localeUrl !== undefined) {
    if (typeof localeUrl !== "string" || localeUrl.length > MAX_APP_URL_CHARS || !/^[/?]/.test(localeUrl) || !localeUrl.includes("{locale}") || /\s/.test(localeUrl)) {
      return { error: "app.localeUrl must be a path or query under the url that contains {locale}" };
    }
    out.localeUrl = localeUrl;
  }
  return out;
}

/** Parse and validate `.neo/checks.json`; the first problem is returned as `{ error }`. */
export function parseChecksFile(text: string): ChecksFileV1 | Err {
  let o: unknown;
  try { o = JSON.parse(text); } catch (e) { return { error: `${CHECKS_PATH} is not valid JSON: ${(e as Error).message}` }; }
  if (!isObj(o)) return { error: `${CHECKS_PATH} must be a JSON object` };
  if (o.version !== 1) return { error: `${CHECKS_PATH}: version must be 1` };
  const seen = new Set<string>();
  const out: ChecksFileV1 = { version: 1, checks: [] };
  if (o.setup !== undefined) { const r = specList(o.setup, "setup", 0, MAX_SETUP, seen); if ("error" in r) return r; out.setup = r; }
  const checks = specList(o.checks, "checks", 1, MAX_CHECKS, seen);
  if ("error" in checks) return checks;
  out.checks = checks;
  if (o.groups !== undefined) {
    if (!isObj(o.groups)) return { error: "groups must be an object" };
    out.groups = {};
    for (const k of ["migration", "contract"] as const) {
      if (o.groups[k] === undefined) continue;
      const r = specList(o.groups[k], `groups.${k}`, 0, MAX_GROUP, seen, k === "contract");
      if ("error" in r) return r;
      out.groups[k] = r;
    }
  }
  if (o.paths !== undefined) {
    if (!isObj(o.paths)) return { error: "paths must be an object" };
    out.paths = {};
    for (const k of PATH_KEYS) {
      if (o.paths[k] === undefined) continue;
      const r = globList(o.paths[k], `paths.${k}`);
      if ("error" in r) return r;
      out.paths[k] = r;
    }
  }
  if (o.ui !== undefined) {
    if (!isObj(o.ui)) return { error: "ui must be an object" };
    const l = o.ui.locales;
    if (l !== undefined && (!Array.isArray(l) || l.some((x) => typeof x !== "string" || x === ""))) return { error: "ui.locales must be non-empty strings" };
    out.ui = l === undefined ? {} : { locales: l as string[] };
  }
  if (o.heldOut !== undefined) {
    if (typeof o.heldOut !== "boolean") return { error: "heldOut must be a boolean" };
    out.heldOut = o.heldOut;
  }
  if (o.dependsOn !== undefined) {
    if (!Array.isArray(o.dependsOn) || o.dependsOn.length > MAX_DEPENDS || o.dependsOn.some((p) => typeof p !== "string" || p === "")) {
      return { error: `dependsOn must be at most ${MAX_DEPENDS} non-empty paths` };
    }
    out.dependsOn = o.dependsOn as string[];
  }
  if (o.envProbe !== undefined) {
    const e = o.envProbe;
    if (!Array.isArray(e) || e.length > MAX_ENV_PROBE || e.some((c) => !Array.isArray(c) || c.length < 1 || c.length > MAX_RUN_WORDS || c.some((w) => typeof w !== "string" || w === ""))) {
      return { error: `envProbe must be at most ${MAX_ENV_PROBE} commands of non-empty strings` };
    }
    out.envProbe = e as string[][];
  }
  if (o.reproduce !== undefined) { const r = reproduceSpec(o.reproduce); if ("error" in r) return r; out.reproduce = r; }
  if (o.app !== undefined) { const r = appSpec(o.app); if ("error" in r) return r; out.app = r; }
  return out;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** A repo-relative path with no `..`, no leading `/`, no NUL: the only kind we read from git. */
function safeRel(p: string): boolean {
  return p !== "" && !p.startsWith("/") && !p.includes("\0") && !p.split("/").some((seg) => seg === ".." || seg === "");
}

/** Read the policy at a commit. Never touches the working tree. */
export function resolvePolicy(folder: string, sha: string, gitr: PolicyGit, cfg: VerifyCfg): PolicyRead {
  const text = gitr.show(folder, sha, CHECKS_PATH);
  if (text === undefined) return { kind: "none" };
  if (bytes(text) > cfg.policyFileMaxBytes) return { kind: "invalid", error: `${CHECKS_PATH} is over ${cfg.policyFileMaxBytes} bytes` };
  const parsed = parseChecksFile(text);
  if ("error" in parsed) return { kind: "invalid", error: parsed.error };

  let scripts: Record<string, unknown> | undefined;
  let scriptsError: string | undefined;
  const loadScripts = (alias: string): string | Err => {
    if (scripts === undefined && scriptsError === undefined) {
      const raw = gitr.show(folder, sha, "package.json");
      if (raw === undefined) scriptsError = "package.json is missing";
      else {
        try {
          const j: unknown = JSON.parse(raw);
          scripts = isObj(j) && isObj(j.scripts) ? j.scripts : {};
        } catch { scriptsError = "package.json is not valid JSON"; }
      }
    }
    if (scriptsError) return { error: `run "${alias}" needs a script in package.json, but ${scriptsError}` };
    const s = scripts![alias];
    if (typeof s !== "string" || s.trim() === "") return { error: `run "${alias}": package.json has no scripts.${alias}` };
    return s;
  };

  const programs = new Set<string>();
  const resolve = (list: CheckSpec[] | undefined): ResolvedCommand[] | Err => {
    const out: ResolvedCommand[] = [];
    for (const c of list ?? []) {
      let argv: string[];
      let alias: string | undefined;
      if (typeof c.run === "string") {
        const s = loadScripts(c.run);
        if (typeof s !== "string") return s;
        argv = ["sh", "-c", s];
        alias = c.run;
        programs.add(s.trim().split(/\s+/)[0]!);
      } else {
        argv = [...c.run];
        programs.add(argv[0]!);
      }
      out.push({
        name: c.name, argv, ...(alias ? { alias } : {}), ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
        ...(c.side !== undefined ? { side: c.side } : {}), ...(c.apis !== undefined ? { apis: c.apis } : {}),
      });
    }
    return out;
  };
  if (parsed.reproduce) programs.add(parsed.reproduce.run[0]!);
  if (parsed.app) programs.add(parsed.app.start[0]!);
  const setup = resolve(parsed.setup); if ("error" in setup) return { kind: "invalid", error: setup.error };
  const checks = resolve(parsed.checks); if ("error" in checks) return { kind: "invalid", error: checks.error };
  const migration = resolve(parsed.groups?.migration); if ("error" in migration) return { kind: "invalid", error: migration.error };
  const contract = resolve(parsed.groups?.contract); if ("error" in contract) return { kind: "invalid", error: contract.error };

  // Policy files: the checks file, every dependsOn path, every default policy file present at sha.
  const wanted = new Set<string>([CHECKS_PATH]);
  for (const p of parsed.dependsOn ?? []) {
    if (!safeRel(p)) return { kind: "invalid", error: `dependsOn path "${p}" is not a repo-relative path` };
    wanted.add(p);
  }
  for (const p of gitr.ls(folder, sha, cfg.policyFiles)) if (safeRel(p)) wanted.add(p);
  const files: ResolvedPolicy["files"] = [];
  for (const path of [...wanted].sort()) {
    const content = path === CHECKS_PATH ? text : gitr.show(folder, sha, path);
    if (content === undefined) return { kind: "invalid", error: `policy file ${path} cannot be read at ${sha.slice(0, 12)}` };
    if (bytes(content) > cfg.policyFileMaxBytes) return { kind: "invalid", error: `policy file ${path} is over ${cfg.policyFileMaxBytes} bytes` };
    files.push({ path, sha256: sha256(content), content });
  }

  const p = parsed.paths ?? {};
  const policy: ResolvedPolicy = {
    version: 1,
    setup, checks,
    groups: { migration, contract },
    paths: { tests: p.tests ?? [], docs: p.docs ?? [], ui: p.ui ?? [], migration: p.migration ?? [], contract: p.contract ?? [] },
    locales: parsed.ui?.locales ?? [],
    heldOut: parsed.heldOut ?? false,
    files,
    envProbe: parsed.envProbe ?? [],
    ...(parsed.reproduce ? { reproduce: parsed.reproduce } : {}),
    ...(parsed.app ? { app: parsed.app } : {}),
    programs: [...programs].sort(),
  };
  return { kind: "ok", policy, hash: policyHash(policy) };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** sha256 (64 hex) of the canonical JSON of the policy: sorted keys, so key order never matters. */
export function policyHash(p: ResolvedPolicy): string {
  return sha256(canonical(p));
}

/** Short human lines describing how `to` differs from `from`. Empty when they are the same. */
export function policyDiff(from: ResolvedPolicy, to: ResolvedPolicy): string[] {
  const out: string[] = [];
  const sections: Array<[string, ResolvedCommand[], ResolvedCommand[]]> = [
    ["setup", from.setup, to.setup], ["check", from.checks, to.checks],
    ["migration", from.groups.migration, to.groups.migration], ["contract", from.groups.contract, to.groups.contract],
  ];
  const line = (c: ResolvedCommand) => `${c.argv.join(" ")}${c.timeoutMs !== undefined ? ` (timeout ${c.timeoutMs} ms)` : ""}${c.side !== undefined ? ` (${c.side}${c.apis ? ` ${c.apis.join(",")}` : ""})` : ""}`;
  for (const [label, a, b] of sections) {
    const am = new Map(a.map((c) => [c.name, c]));
    const bm = new Map(b.map((c) => [c.name, c]));
    for (const [n, c] of am) {
      const d = bm.get(n);
      if (!d) out.push(`${label} ${n} removed: ${line(c)}`);
      else if (line(c) !== line(d)) out.push(`${label} ${n}: ${line(c)} → ${line(d)}`);
    }
    for (const [n, d] of bm) if (!am.has(n)) out.push(`${label} ${n} added: ${line(d)}`);
  }
  const af = new Map(from.files.map((f) => [f.path, f.sha256]));
  const bf = new Map(to.files.map((f) => [f.path, f.sha256]));
  for (const [p, h] of af) {
    if (!bf.has(p)) out.push(`file ${p} removed`);
    else if (bf.get(p) !== h) out.push(`file ${p} changed`);
  }
  for (const p of bf.keys()) if (!af.has(p)) out.push(`file ${p} added`);
  for (const [label, a, b] of [
    ["paths", from.paths, to.paths], ["locales", from.locales, to.locales], ["heldOut", from.heldOut, to.heldOut], ["envProbe", from.envProbe, to.envProbe],
  ] as Array<[string, unknown, unknown]>) {
    if (canonical(a) !== canonical(b)) out.push(`${label} changed`);
  }
  const ra = from.reproduce;
  const rb = to.reproduce;
  const rl = (r: ReproduceSpec) => canonical(r);
  if (!ra && rb) out.push(`reproduce added: ${rl(rb)}`);
  else if (ra && !rb) out.push(`reproduce removed: ${rl(ra)}`);
  else if (ra && rb && rl(ra) !== rl(rb)) out.push(`reproduce changed: ${rl(ra)} → ${rl(rb)}`);
  const aa = from.app;
  const ab = to.app;
  if (!aa && ab) out.push(`app added: ${canonical(ab)}`);
  else if (aa && !ab) out.push(`app removed: ${canonical(aa)}`);
  else if (aa && ab && canonical(aa) !== canonical(ab)) out.push(`app changed: ${canonical(aa)} → ${canonical(ab)}`);
  return out;
}

const DESCRIBE_MAX_CHARS = 1_800;
const DESCRIBE_LINE_MAX = 240;

/** Every command the policy will run, in full, for the operator's accept (review finding 1): the argv of setup,
 *  checks and groups, the package.json script behind an alias, the env probes and the policy files (dependsOn).
 *  After acceptance these run outside the governor, so the operator sees them first. Each command is an LTR
 *  isolate; a long one is cut, and the whole text stays under `maxChars`. */
export function describePolicy(p: ResolvedPolicy, maxChars: number = DESCRIBE_MAX_CHARS): string {
  const cut = (t: string): string => (t.length > DESCRIBE_LINE_MAX ? `${t.slice(0, DESCRIBE_LINE_MAX)}…` : t);
  const cmd = (label: string, c: ResolvedCommand): string => {
    const shown = c.alias !== undefined ? `${c.argv.slice(2).join(" ")} (script ${c.alias})` : c.argv.join(" ");
    return `${label} ${c.name}: ${ltrIsolate(cut(shown))}${c.timeoutMs !== undefined ? ` (timeout ${c.timeoutMs} ms)` : ""}${c.side !== undefined ? ` (${c.side}${c.apis ? ` ${c.apis.join(",")}` : ""})` : ""}`;
  };
  const lines: string[] = [];
  for (const c of p.setup) lines.push(cmd("setup", c));
  for (const c of p.checks) lines.push(cmd("check", c));
  for (const c of p.groups.migration) lines.push(cmd("migration", c));
  for (const c of p.groups.contract) lines.push(cmd("contract", c));
  for (const e of p.envProbe) lines.push(`env probe: ${ltrIsolate(cut(e.join(" ")))}`);
  if (p.reproduce) lines.push(`reproduce: ${ltrIsolate(cut(p.reproduce.run.join(" ")))}${p.reproduce.junit !== undefined ? ` (junit ${ltrIsolate(p.reproduce.junit)})` : ""}`);
  if (p.app) lines.push(`app: ${ltrIsolate(cut(p.app.start.join(" ")))} at ${ltrIsolate(cut(p.app.url))} (ready ${ltrIsolate(cut(p.app.ready.path))})`);
  if (p.files.length) lines.push(`policy files: ${ltrIsolate(cut(p.files.map((f) => f.path).join(", ")))}`);
  const text = lines.join("\n");
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export interface PolicyStore {
  save(folder: string, hash: string, policy: ResolvedPolicy, at: number): void; // idempotent
  accepted(folder: string): { hash: string; policy: ResolvedPolicy } | undefined;
  byHash(folder: string, hash: string): ResolvedPolicy | undefined;
  accept(folder: string, hash: string, by: "operator", at: number): boolean; // false: unknown hash
}
export type Frozen =
  | {
      kind: "frozen"; hash: string; policy: ResolvedPolicy;
      drift?: { hash: string; lines: string[] };
      /** Set when the policy at the revision is invalid and the accepted one was frozen instead. */
      invalid?: string;
    }
  | { kind: "none"; why: "no_checks" | "unaccepted" | "invalid"; detail: string; resolvedHash?: string };

/** Resolve at `sha`, save the row, and freeze the ACCEPTED policy for the order (§3.3 table). */
export function freezePolicy(folder: string, sha: string, deps: { git: PolicyGit; store: PolicyStore; cfg: VerifyCfg; now: number }): Frozen {
  return freezeResolvedPolicy(folder, sha, resolvePolicy(folder, sha, deps.git, deps.cfg), deps);
}

/** Freeze an already resolved (possibly confined) read against the canonical accepted-policy store. */
export function freezeResolvedPolicy(folder: string, sha: string, r: PolicyRead, deps: { store: PolicyStore; now: number }): Frozen {
  const acc = deps.store.accepted(folder);
  if (r.kind === "none") return { kind: "none", why: "no_checks", detail: `no ${CHECKS_PATH} at ${sha.slice(0, 12)}` };
  if (r.kind === "invalid") {
    return acc
      ? { kind: "frozen", hash: acc.hash, policy: acc.policy, invalid: r.error }
      : { kind: "none", why: "invalid", detail: r.error };
  }
  deps.store.save(folder, r.hash, r.policy, deps.now);
  if (!acc) return { kind: "none", why: "unaccepted", detail: `the policy is not accepted yet; it would run:\n${describePolicy(r.policy)}`, resolvedHash: r.hash };
  if (acc.hash === r.hash) return { kind: "frozen", hash: acc.hash, policy: acc.policy };
  return { kind: "frozen", hash: acc.hash, policy: acc.policy, drift: { hash: r.hash, lines: policyDiff(acc.policy, r.policy) } };
}

const REV_RE = /^[0-9a-f]{7,64}$/;

/** The real reader: bounded `git show` / `git ls-tree` through the shared `git()` runner. A revision
 *  that is not a plain hex sha reads nothing, so it can never be taken as a git option. */
export const realPolicyGit: PolicyGit = {
  show(folder, sha, path) {
    if (!REV_RE.test(sha) || !safeRel(path)) return undefined;
    return git(folder, ["show", `${sha}:${path}`]);
  },
  ls(folder, sha, globs) {
    if (!REV_RE.test(sha)) return [];
    const out = git(folder, ["ls-tree", "-r", "--name-only", "-z", sha]);
    if (out === undefined) return [];
    const matchers: Bun.Glob[] = [];
    for (const g of globs) { try { matchers.push(new Bun.Glob(g)); } catch { /* an invalid glob matches nothing */ } }
    return out.split("\0").filter((p) => p !== "" && matchers.some((m) => m.match(p)));
  },
};
