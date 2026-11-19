/**
 * The prod rule set (W5, ADR-0095 Decision 9; spec §7, §3.6). A pure matcher: it judges one tool call
 * (tool name, input, shell folder) against the floor rules, the built-in rules and the operator rules, and
 * returns the strictest hit. It reads commands only through `bash-walk` (the same reader every other governor
 * rule uses), so a quoted word, a wrapper (`sudo`, `env`, `xargs`, `sh -c`) or a chained command is seen as the
 * shell sees it. The governor (T23) turns a hit into a verdict; this module never allows anything.
 *
 * Fail closed: a reader that throws gives a deny hit inside a floor and an `ask` hit inside a built-in rule or an
 * operator rule. Unreadable `ssh` and `scp` calls count as a change on a host.
 */
import { createHash } from "node:crypto";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { type BashSegment, copyCall, exportCall, gitCall, realish, sshCall, walkBash, writeTargets } from "./bash-walk";
import type { PolicyCfg } from "./deploy-cfg";
import type { Environment, HostEntry } from "./deploy-types";
import { publicationAction } from "./github-actions-policy";
import { normalizeHostName } from "./project-registry";

export type PolicyEffect = "deny" | "ask" | "ask_trusted" | "off";
export const FLOOR_RULES = ["deploy-identity", "neo-env"] as const;
export type FloorRule = (typeof FLOOR_RULES)[number];
export const BUILTIN_RULES = [
  "prod-endpoint", "prod-docker", "prod-docker-default", "prod-kube", "prod-kube-default", "remote-change", "remote-db", "prod-browser",
] as const;
export type BuiltinRule = (typeof BUILTIN_RULES)[number];

/** §7.1 "Effect" column. */
export const BUILTIN_DEFAULT_EFFECT: Record<BuiltinRule, PolicyEffect> = {
  "prod-endpoint": "ask", "prod-docker": "ask", "prod-docker-default": "deny", "prod-kube": "ask", "prod-kube-default": "deny",
  "remote-change": "ask", "remote-db": "ask", "prod-browser": "ask",
};
/** §7.1 last column: these built-ins become `ask_trusted` inside `policy.prodShellFolders`. */
const TRUSTED_DOWNGRADE: ReadonlySet<BuiltinRule> = new Set(["prod-endpoint", "prod-docker", "prod-kube", "remote-db"]);

/** Programs that never open a connection, so they never match `prod-endpoint` (spec §7.2; a fact about programs). */
export const TEXT_PROGRAMS: ReadonlySet<string> = new Set((
  "echo printf cat head tail less more wc sort uniq cut tr tee grep egrep fgrep rg ag ack sed awk gawk jq yq diff cmp comm find ls stat " +
  "file basename dirname realpath readlink test [ true false column fold nl rev tac strings"
).split(" "));
/** `git` subcommands that only read the repository (spec §7.2). */
export const GIT_TEXT_SUBCOMMANDS: ReadonlySet<string> = new Set(
  ["log", "show", "diff", "grep", "blame", "status", "shortlog", "describe", "rev-parse", "ls-files", "cat-file"],
);

export type PolicyMatcher =
  | { kind: "builtin"; name: BuiltinRule }
  | { kind: "endpoint"; value: string }
  | { kind: "program"; value: string }
  | { kind: "path"; glob: string }
  | { kind: "tool"; name: string };
export interface PolicyRow { key: string; origin: "builtin" | "operator"; matcher: PolicyMatcher; effect: PolicyEffect; project?: string }

/** What the matcher needs of the registry (T5 `ProjectRegistry` satisfies it): the staging/prod names and the hosts. */
export interface PolicyEndpoints {
  names: Map<string, { env: Environment; host?: string; project?: string }>;
  suffixes: Array<{ suffix: string; env: Environment; project?: string }>;
  dockerContexts: Map<string, Environment>;
  kubeContexts: Map<string, Environment>;
}
export interface PolicyRegistry { endpoints(): PolicyEndpoints; hosts(): readonly HostEntry[] }

export interface CompiledPolicy { readonly mode: "off" | "observe" | "enforce" }
export interface PolicyHit { rule: string; effect: "deny" | "ask" | "ask_trusted"; reason: string; observeOnly: boolean; fingerprint: string }

interface Compiled extends CompiledPolicy {
  names: Map<string, string>; // lower-case name -> display name
  suffixes: string[];
  dockerContexts: Set<string>;
  kubeContexts: Set<string>;
  builtinRows: PolicyRow[];
  operatorRows: PolicyRow[];
  shellFolders: string[];
  browserTools: Set<string>;
  neoEnv: boolean;
  engineOnly: string[]; // absolute, lexical and realish forms
  deployUser: string;
  workRoot: string;
  /** `policy.prodReach` (plan v2 S.2): normalized host -> as written; key paths (absolute and realish); exempt folders. */
  reachNames: Map<string, string>;
  reachKeys: string[];
  reachExempt: string[];
}

const FILE_TOOLS: ReadonlySet<string> = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Grep", "Glob"]);
const MODE_RANK: Record<"deny" | "ask" | "ask_trusted", number> = { deny: 3, ask: 2, ask_trusted: 1 };

export function compilePolicy(i: {
  registry: PolicyRegistry; rows: PolicyRow[]; cfg: PolicyCfg; neoEnv: boolean; engineOnlyPaths: string[]; deployUser: string; workRoot: string;
  /** The ADR-0070 identities (`ssh-identities.json`); used only when `cfg.prodReach.sshIdentities` is on. */
  identities?: ReadonlyArray<{ key: string; cwd: string }>;
}): CompiledPolicy {
  const reach = i.cfg.prodReach ?? { hosts: [], keys: [], exemptFolders: [], sshIdentities: false };
  const ids = reach.sshIdentities ? (i.identities ?? []).filter((x) => isAbsolute(x.key) && isAbsolute(x.cwd) && resolve(x.cwd) !== "/") : [];
  const reachNames = new Map<string, string>();
  for (const h of reach.hosts) if (h.trim()) reachNames.set(normalizeHostName(h.trim()), h.trim());
  const reachKeys = new Set<string>();
  for (const k of [...reach.keys, ...ids.map((x) => x.key)]) {
    reachKeys.add(resolve(k));
    reachKeys.add(realish(resolve(k)));
  }
  const reachExempt = [...new Set([...reach.exemptFolders, ...ids.map((x) => x.cwd)].map((f) => trimSlash(realish(resolve(f)))))];
  const ep = i.registry.endpoints();
  const names = new Map<string, string>();
  for (const k of ep.names.keys()) names.set(normalizeHostName(k), k);
  const lowerKeys = (m: Map<string, unknown>) => new Set([...m.keys()].map((k) => k.toLowerCase()));
  const keys: string[] = [];
  for (const h of i.registry.hosts()) if (h.ssh?.key) keys.push(h.ssh.key);
  const engine = new Set<string>();
  for (const p of [...i.engineOnlyPaths, ...keys]) {
    if (!p) continue;
    const abs = resolve(p);
    engine.add(abs);
    engine.add(realish(abs));
  }
  const operatorRows = i.rows.filter((r) => r.origin === "operator" && r.effect !== "off" && validateOperatorRule(r.matcher) === undefined);
  const out: Compiled = {
    mode: i.cfg.prodRules,
    names,
    suffixes: ep.suffixes.map((s) => normalizeHostName(s.suffix.startsWith(".") ? s.suffix : `.${s.suffix}`)),
    dockerContexts: lowerKeys(ep.dockerContexts),
    kubeContexts: lowerKeys(ep.kubeContexts),
    builtinRows: i.rows.filter((r) => r.origin === "builtin" && r.matcher.kind === "builtin"),
    operatorRows,
    shellFolders: i.cfg.prodShellFolders.map((f) => trimSlash(realish(resolve(f)))),
    browserTools: new Set(i.cfg.browserTools),
    neoEnv: i.neoEnv,
    engineOnly: [...engine],
    deployUser: i.deployUser,
    workRoot: resolve(i.workRoot),
    reachNames,
    reachKeys: [...reachKeys],
    reachExempt,
  };
  return out;
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const impl = (p: CompiledPolicy): Compiled => p as Compiled;

/** A refusal for an operator rule that cannot be stored, or undefined (spec §7.4: structured, never a regex). */
export function validateOperatorRule(m: PolicyMatcher): string | undefined {
  const kind = (m as { kind?: unknown }).kind;
  if (kind === "endpoint" || kind === "program") {
    const v = (m as { value?: unknown }).value;
    if (typeof v !== "string" || !v.trim()) return `A ${kind} rule needs a value.`;
    if (/[*(|)[\]\\^$+?{}\s]/.test(v)) return `A ${kind} rule takes one exact name, not a pattern: "${v}".`;
    return undefined;
  }
  if (kind === "path") {
    const g = (m as { glob?: unknown }).glob;
    if (typeof g !== "string" || !g.trim()) return "A path rule needs a glob.";
    return undefined;
  }
  if (kind === "tool") {
    const n = (m as { name?: unknown }).name;
    if (typeof n !== "string" || !n.trim()) return "A tool rule needs a tool name.";
    if (/[*(|)\s]/.test(n)) return `A tool rule takes one exact tool name, not a pattern: "${n}".`;
    return undefined;
  }
  if (kind === "builtin") return "Built-in rules cannot be added; change their effect with /rules set.";
  return `Unknown rule kind "${String(kind)}". Use endpoint, program, path or tool.`;
}

const WAY = "Workers reach staging and production only through Neo's deploy tools: deploy_status, deploy_health, deploy_propose.";
const WHO = "If you really need this, the operator decides.";
const LEAD: Record<string, (d: string) => string> = {
  "deploy-identity": (d) => `This touches Neo's deploy identity (${d}). The deploy key, its folder and the deploy user belong to the engine alone. ${WAY}`,
  "neo-env": (d) => `This changes how Neo marks its own environment (${d}). NEO_ENV and the worker env file are fixed by the engine. ${WAY}`,
  "prod-endpoint": (d) => `This command reaches a production host (${d}). ${WAY} ${WHO}`,
  "prod-docker": (d) => `This command drives a remote or staging/production docker daemon (${d}). ${WAY} ${WHO}`,
  "prod-docker-default": (d) => `This makes a remote or staging/production docker daemon the default (${d}). ${WAY} ${WHO}`,
  "prod-kube": (d) => `This command reaches a staging/production cluster (${d}). ${WAY} ${WHO}`,
  "prod-kube-default": (d) => `This makes a staging/production cluster the default (${d}). ${WAY} ${WHO}`,
  "remote-change": (d) => `This command changes something on a remote host (${d}). ${WAY} ${WHO}`,
  "remote-db": (d) => `This command runs a database client on a remote host (${d}). ${WAY} ${WHO}`,
  "prod-browser": (d) => `This opens a production address in a browser (${d}). ${WAY} ${WHO}`,
  "prod-reach": (d) => `This command names a production host or the production key (${d}). Outside the prod-ops folder it always asks the operator, also in a trusted project. Do production work from prod-ops; otherwise the operator decides.`,
};
/** The plain reason of a hit: names the rule key and the way forward. */
export function ruleReason(key: string, detail: string): string {
  const lead = LEAD[key]?.(detail) ?? `This matches an operator rule (${detail}). ${WAY} ${WHO}`;
  return `${lead} [rule ${key}]`;
}

// ---------------------------------------------------------------- reading a command

interface Item { seg: BashSegment; outer?: BashSegment }

const REDIRECT_WORD = /^(?:\d*|&)(?:>>?|<<?<?|>&|<&)(.*)$/;
/** An ssh call's remote words without its redirections (`< s.sh`, `2>/dev/null`). */
function remoteWords(remote: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < remote.length; i++) {
    const m = REDIRECT_WORD.exec(remote[i]!);
    if (m) {
      if (!m[1]) i++;
      continue;
    }
    out.push(remote[i]!);
  }
  return out;
}

/** Every simple command, plus the remote words of each readable `ssh` call judged as a nested command. */
function collect(command: string, folder: string, depth = 0, outer?: BashSegment): Item[] {
  const out: Item[] = [];
  walkBash(command, folder, (seg) => {
    out.push({ seg, ...(outer ? { outer } : {}) });
    const ssh = sshCall(seg);
    const rw = ssh && ssh.host ? remoteWords(ssh.remote) : [];
    if (rw.length) {
      if (depth >= 5) throw new Error("ssh nested too deep");
      out.push(...collect(rw.join(" "), seg.cwd, depth + 1, seg));
    }
    return undefined;
  });
  return out;
}

const prog = (seg: BashSegment): string => basename(seg.words[0] ?? "");
const isTextProgram = (seg: BashSegment): boolean => {
  const p = prog(seg);
  if (TEXT_PROGRAMS.has(p)) return true;
  if (p === "git") {
    const g = gitCall(seg);
    return !!g && GIT_TEXT_SUBCOMMANDS.has(g.sub);
  }
  return false;
};

/** The words of a segment that can name a place. For a readable `ssh`, the remote words are judged as their own commands. */
function argWords(seg: BashSegment): string[] {
  const ssh = sshCall(seg);
  let w = seg.words.slice(1);
  if (ssh && ssh.host) {
    const n = remoteWords(ssh.remote).length;
    const rawN = ssh.remote.length;
    if (n > 0) w = w.slice(0, Math.max(0, w.length - rawN));
    if (ssh.user) w.push(ssh.user);
    w.push(ssh.host, ...ssh.jumps);
  }
  return w;
}

/** Strings of a segment that can refer to an endpoint: words, the value after `=`, assignment values. */
function refsOf(seg: BashSegment): string[] {
  const out: string[] = [];
  for (const w of argWords(seg)) {
    out.push(w);
    const eq = w.indexOf("=");
    if (eq >= 0) out.push(w.slice(eq + 1));
  }
  for (const a of seg.assigns) out.push(a.value);
  return out;
}

type Lookup = (host: string) => string | undefined;

/** Host candidates of one word: itself, a URL authority, `user@h`, `h:path`, `h:port`, `[v6]:port`. */
function hostCandidates(raw: string): string[] {
  const out = new Set<string>();
  const add = (s: string | undefined) => {
    if (s) out.add(normalizeHostName(s));
  };
  const pieces = raw.includes(",") ? [raw, ...raw.split(",")] : [raw];
  for (const piece of pieces) {
    add(piece);
    let s = piece;
    const url = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(s);
    if (url) {
      s = url[1]!;
      const at = s.lastIndexOf("@");
      if (at >= 0) s = s.slice(at + 1);
    } else {
      s = s.replace(/^[^@/:]*@/, "");
    }
    add(s);
    const noPath = s.replace(/[/?#].*$/, "");
    add(noPath);
    for (const c of [s, noPath]) {
      if (c.startsWith("[")) {
        const close = c.indexOf("]");
        if (close > 0) add(c.slice(1, close));
      } else {
        const colon = c.indexOf(":");
        if (colon > 0) add(c.slice(0, colon));
      }
    }
  }
  return [...out];
}

function referent(raw: string, look: Lookup): string | undefined {
  for (const c of hostCandidates(raw)) {
    const hit = look(c);
    if (hit) return hit;
  }
  return undefined;
}

const endpointLookup = (p: Compiled): Lookup => (h) => {
  const n = p.names.get(h);
  if (n) return n;
  return p.suffixes.some((s) => h.endsWith(s)) ? h : undefined;
};

// ---------------------------------------------------------------- floors

const hasEnv = (name: string): boolean => name.startsWith("NEO_ENV");
const CLAUDE_ENV_FILE = /\$\{?CLAUDE_ENV_FILE\}?/;

function neoEnvRule(command: string, items: Item[]): string | undefined {
  if (/\benv\b[^|;&\n]*?\s(?:-u\s*|--unset[=\s]\s*)NEO_ENV/.test(command)) return "env -u NEO_ENV";
  for (const { seg } of items) {
    for (const a of seg.assigns) if (hasEnv(a.name)) return `${a.name}=…`;
    const ex = exportCall(seg);
    if (ex) for (const n of ex.names) if (hasEnv(n)) return `${ex.kind} ${n}`;
    for (const t of [...seg.redirects, ...writeTargets(seg)]) if (CLAUDE_ENV_FILE.test(t)) return "CLAUDE_ENV_FILE";
  }
  return undefined;
}

const under = (path: string, root: string): boolean => path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

function enginePath(p: Compiled, abs: string): boolean {
  const forms = [abs, realish(abs)];
  return p.engineOnly.some((root) => forms.some((f) => under(f, root)));
}

/** A glob (Glob, Grep) that reaches an engine-only path: its literal prefix lies inside, or it matches the path. */
function globReaches(p: Compiled, glob: string, base: string): boolean {
  const abs = isAbsolute(glob) ? glob : join(base, glob);
  const lit = abs.split(/[*?[{]/)[0] ?? abs;
  const dir = lit.endsWith("/") ? lit.slice(0, -1) : lit;
  if (dir && enginePath(p, dir)) return true;
  const g = new Bun.Glob(abs);
  return p.engineOnly.some((root) => g.match(root) || g.match(`${root}/x`));
}

function identityWord(p: Compiled, w: string): boolean {
  if (w.includes(`${p.deployUser}/1`)) return true;
  const u = p.deployUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[^A-Za-z0-9_-])${u}@`).test(w)) return true;
  if (new RegExp(`^user=${u}$`, "i").test(w)) return true;
  return false;
}

function deployIdentityRule(p: Compiled, tool: string, input: Record<string, unknown>, folder: string, items: () => Item[]): string | undefined {
  if (FILE_TOOLS.has(tool)) {
    const base = typeof input.path === "string" && input.path ? resolve(folder, input.path) : folder;
    for (const k of ["file_path", "notebook_path"]) {
      const v = input[k];
      if (typeof v === "string" && v && enginePath(p, resolve(folder, v))) return basename(v);
    }
    if (typeof input.path === "string" && input.path && enginePath(p, base)) return basename(input.path);
    const globs = [input.glob, tool === "Glob" ? input.pattern : undefined];
    for (const g of globs) if (typeof g === "string" && g && globReaches(p, g, base)) return g;
    return undefined;
  }
  if (tool !== "Bash") return undefined;
  const target = (seg: BashSegment, w: string): boolean => !!w && enginePath(p, resolve(seg.cwd, w));
  for (const { seg } of items()) {
    const ssh = sshCall(seg);
    if (ssh?.user === p.deployUser) return `ssh as ${p.deployUser}`;
    const copy = copyCall(seg);
    if (copy?.rsh) {
      const toks = copy.rsh.trim().split(/\s+/);
      const inner = sshCall({ cwd: seg.cwd, words: [...toks, "h"], redirects: [], assigns: [] });
      if (inner?.user === p.deployUser) return `${copy.tool} as ${p.deployUser}`;
      if (toks.some((t) => identityWord(p, t))) return `${copy.tool} as ${p.deployUser}`;
    }
    const words = [...seg.words, ...seg.redirects, ...seg.assigns.map((a) => a.value)];
    for (const w of words) {
      if (identityWord(p, w)) return w.includes(`${p.deployUser}/1`) ? `${p.deployUser}/1` : p.deployUser;
      if (target(seg, w)) return basename(w);
      const eq = w.indexOf("=");
      if (eq > 0 && target(seg, w.slice(eq + 1))) return basename(w.slice(eq + 1));
    }
    for (const t of writeTargets(seg)) if (target(seg, t)) return basename(t);
  }
  return undefined;
}

// ---------------------------------------------------------------- built-in rules

const DOCKERS: ReadonlySet<string> = new Set(["docker", "podman", "docker-compose", "podman-compose"]);
const DB_CLIENTS: ReadonlySet<string> = new Set(["psql", "mysql", "mariadb", "mongosh", "mongo", "redis-cli", "clickhouse-client", "sqlite3"]);
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const DOCKER_VALUED: ReadonlySet<string> = new Set([
  "--context", "-H", "--host", "-f", "--file", "-p", "--project-name", "--env-file", "--profile", "--project-directory", "-c", "--config", "--log-level", "-l",
]);
const EXEC_VALUED: ReadonlySet<string> = new Set(["-u", "--user", "-e", "--env", "-w", "--workdir", "--env-file", "--index"]);
const DOCKER_MUT1: ReadonlySet<string> = new Set(["up", "down", "pull", "restart", "stop", "start", "rm", "kill", "run", "create", "exec", "service", "stack"]);
const DOCKER_MUT2: Record<string, ReadonlySet<string>> = {
  compose: new Set(["up", "down", "pull", "restart", "stop", "start", "rm", "kill", "run", "create", "exec"]),
  container: new Set(["rm", "stop", "start", "restart", "kill", "run", "create", "exec", "prune"]),
  image: new Set(["rm", "prune"]),
  volume: new Set(["rm", "prune"]),
  system: new Set(["prune"]),
};
const SYSTEMCTL_MUT: ReadonlySet<string> = new Set([
  "start", "stop", "restart", "reload", "enable", "disable", "mask", "unmask", "kill", "daemon-reload", "try-restart", "reload-or-restart", "isolate",
]);
const PACKAGE_MUT: ReadonlySet<string> = new Set([
  "install", "remove", "upgrade", "update", "erase", "autoremove", "dist-upgrade", "full-upgrade", "reinstall", "purge",
]);
const POWER_AND_KILL: ReadonlySet<string> = new Set(["reboot", "shutdown", "poweroff", "halt", "kill", "pkill", "killall"]);
const NO_FILE = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin", "/dev/tty"]);

/** `docker` words after the program, flags and their values skipped: verb and sub-verb. */
function dockerVerbs(words: string[]): { verbs: string[]; rest: string[] } {
  const verbs: string[] = [];
  let i = 1;
  const rest: string[] = [];
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (w.startsWith("-")) {
      if (DOCKER_VALUED.has(w)) i++;
      continue;
    }
    verbs.push(w);
    if (verbs.length === 1 && !(w in DOCKER_MUT2)) {
      rest.push(...words.slice(i + 1));
      break;
    }
    if (verbs.length === 2) {
      rest.push(...words.slice(i + 1));
      break;
    }
  }
  return { verbs, rest };
}

/** For `exec`: the program run inside the container. */
function execCommand(rest: string[]): string | undefined {
  let skippedTarget = false;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (w.startsWith("-")) {
      if (EXEC_VALUED.has(w)) i++;
      continue;
    }
    if (!skippedTarget) {
      skippedTarget = true;
      continue;
    }
    return basename(w);
  }
  return undefined;
}

type DockerKind = { kind: "change"; detail: string } | { kind: "db"; detail: string } | undefined;
function dockerMutation(seg: BashSegment): DockerKind {
  if (!DOCKERS.has(prog(seg))) return undefined;
  const { verbs, rest } = dockerVerbs(seg.words);
  const [v1, v2] = verbs;
  if (!v1) return undefined;
  let mut = false;
  let isExec = false;
  if (DOCKER_MUT1.has(v1)) {
    mut = true;
    isExec = v1 === "exec";
  } else if (v2 && DOCKER_MUT2[v1]?.has(v2)) {
    mut = true;
    isExec = v2 === "exec";
  }
  if (!mut) return undefined;
  if (isExec) {
    const c = execCommand(rest);
    if (c && DB_CLIENTS.has(c)) return { kind: "db", detail: `${prog(seg)} exec ${c}` };
  }
  return { kind: "change", detail: `${prog(seg)} ${verbs.join(" ")}` };
}

const firstOperand = (words: string[]): string | undefined => words.slice(1).find((w) => !w.startsWith("-"));

/** What a command run on a host changes, or undefined. `outer` is the ssh call it runs under. */
function remoteMutation(seg: BashSegment, outer: BashSegment): string | undefined {
  const pg = prog(seg);
  const d = dockerMutation(seg);
  if (d?.kind === "change") return d.detail;
  if (SHELLS.has(pg)) {
    const dashC = seg.words.slice(1).some((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    if (!dashC && (seg.words.slice(1).includes("-s") || outer.stdin)) return `${pg} reading a script from input`;
  }
  if (pg === "systemctl") {
    const v = seg.words.slice(1).find((w) => !w.startsWith("-"));
    if (v && SYSTEMCTL_MUT.has(v)) return `systemctl ${v}`;
  }
  if (pg === "service" && seg.words.slice(1).some((w) => ["start", "stop", "restart"].includes(w))) return "service control";
  if (POWER_AND_KILL.has(pg)) return pg;
  if (["dnf", "yum", "apt", "apt-get"].includes(pg)) {
    const v = firstOperand(seg.words);
    if (v && PACKAGE_MUT.has(v)) return `${pg} ${v}`;
  }
  const files = [...seg.redirects, ...writeTargets(seg)].filter((t) => !NO_FILE.has(t));
  if (files.length) return "a file write";
  return undefined;
}

function remoteChangeRule(items: Item[]): string | undefined {
  for (const { seg, outer } of items) {
    const copy = copyCall(seg);
    if (copy?.remoteDest) return `${copy.tool} to a remote place`;
    const ssh = sshCall(seg);
    if (ssh) {
      if (!ssh.host) return "an ssh call that cannot be read";
      const rw = remoteWords(ssh.remote);
      if (!rw.length && seg.stdin) return "ssh with piped or redirected input";
      if (rw.length) {
        const pub = publicationAction(rw.join(" "), seg.cwd);
        if (pub) return pub;
      }
    }
    if (outer) {
      const m = remoteMutation(seg, outer);
      if (m) return m;
    }
  }
  return undefined;
}

function remoteDbRule(items: Item[]): string | undefined {
  for (const { seg, outer } of items) {
    if (!outer) continue;
    if (DB_CLIENTS.has(prog(seg))) return prog(seg);
    const d = dockerMutation(seg);
    if (d?.kind === "db") return d.detail;
  }
  return undefined;
}

const REMOTE_DAEMON = /^(?:ssh|tcp):\/\//i;

function valueOf(words: string[], i: number, long: readonly string[], short: readonly string[]): string | undefined {
  const w = words[i]!;
  for (const l of long) {
    if (w === l) return words[i + 1];
    if (w.startsWith(`${l}=`)) return w.slice(l.length + 1);
  }
  for (const s of short) {
    if (w === s) return words[i + 1];
    if (w.startsWith(s) && !w.startsWith("--") && w.length > s.length) return w.slice(s.length).replace(/^=/, "");
  }
  return undefined;
}

function dockerRule(p: Compiled, items: Item[]): string | undefined {
  for (const { seg } of items) {
    if (isTextProgram(seg)) continue;
    for (const a of seg.assigns) {
      if (a.name === "DOCKER_HOST" && REMOTE_DAEMON.test(a.value)) return `DOCKER_HOST=${a.value}`;
      if (a.name === "DOCKER_CONTEXT" && p.dockerContexts.has(a.value.toLowerCase())) return `DOCKER_CONTEXT=${a.value}`;
    }
    if (!DOCKERS.has(prog(seg))) continue;
    const words = seg.words;
    for (let i = 1; i < words.length; i++) {
      const ctx = valueOf(words, i, ["--context"], []);
      if (ctx !== undefined && p.dockerContexts.has(ctx.toLowerCase())) return `--context ${ctx}`;
      const host = valueOf(words, i, ["--host"], ["-H"]);
      if (host !== undefined && REMOTE_DAEMON.test(host)) return `host ${host}`;
    }
    if (words[1] === "context" && words[2] === "create" && words.some((w) => /(?:^|[=,])host=(?:ssh|tcp):\/\//i.test(w))) return "docker context create (remote host)";
  }
  return undefined;
}

function dockerDefaultRule(p: Compiled, items: Item[]): string | undefined {
  for (const { seg } of items) {
    const w = seg.words;
    if (DOCKERS.has(prog(seg)) && w[1] === "context" && w[2] === "use" && p.dockerContexts.has((w[3] ?? "").toLowerCase())) return `docker context use ${w[3]}`;
    const ex = exportCall(seg);
    if (!ex) continue;
    for (const [k, v] of Object.entries(ex.values)) {
      if (k === "DOCKER_HOST" && REMOTE_DAEMON.test(v)) return `DOCKER_HOST=${v}`;
      if (k === "DOCKER_CONTEXT" && p.dockerContexts.has(v.toLowerCase())) return `DOCKER_CONTEXT=${v}`;
    }
  }
  return undefined;
}

const KUBES: ReadonlySet<string> = new Set(["kubectl", "helm", "k9s", "kustomize"]);
function kubeRule(p: Compiled, items: Item[]): string | undefined {
  for (const { seg } of items) {
    if (!KUBES.has(prog(seg))) continue;
    if (seg.assigns.some((a) => a.name === "KUBECONFIG")) return "KUBECONFIG=…";
    for (let i = 1; i < seg.words.length; i++) {
      const ctx = valueOf(seg.words, i, ["--context", "--kube-context"], []);
      if (ctx !== undefined && p.kubeContexts.has(ctx.toLowerCase())) return `--context ${ctx}`;
    }
  }
  for (const { seg } of items) {
    const ex = exportCall(seg);
    if (ex?.names.includes("KUBECONFIG") && ex.kind !== "unset") return "KUBECONFIG=…";
  }
  return undefined;
}

function kubeDefaultRule(p: Compiled, items: Item[]): string | undefined {
  for (const { seg } of items) {
    const w = seg.words;
    if (prog(seg) === "kubectl" && w[1] === "config" && w[2] === "use-context" && p.kubeContexts.has((w[3] ?? "").toLowerCase())) return `use-context ${w[3]}`;
    if (prog(seg) === "kubectx" && p.kubeContexts.has((w[1] ?? "").toLowerCase())) return `kubectx ${w[1]}`;
  }
  return undefined;
}

function endpointRule(look: Lookup, items: Item[]): string | undefined {
  for (const { seg } of items) {
    if (isTextProgram(seg)) continue;
    for (const r of refsOf(seg)) {
      const hit = referent(r, look);
      if (hit) return hit;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- prod reach (plan v2 S.2)

/** The path-like tokens of a segment that can name a key file: each word, its `=` value, the value glued to `-i`, every
 *  whitespace-separated piece of an assignment (`GIT_SSH_COMMAND="ssh -i k"`), and the redirections. */
function keyTokens(seg: BashSegment): string[] {
  const out: string[] = [];
  const add = (t: string): void => {
    if (!t) return;
    out.push(t);
    const eq = t.indexOf("=");
    if (eq >= 0) out.push(t.slice(eq + 1));
    if (/^-i./.test(t)) out.push(t.slice(2));
  };
  for (const w of [...seg.words, ...seg.redirects]) for (const t of w.split(/\s+/)) add(t);
  for (const a of seg.assigns) for (const t of a.value.split(/\s+/)) add(t);
  return out;
}

/** What a shell call names of `policy.prodReach`: a host (as `prod-endpoint` reads hosts: text programs never count), or
 *  the key path (any token that resolves to it, as written or through a link). */
function prodReachRule(p: Compiled, items: Item[]): string | undefined {
  if (p.reachNames.size) {
    const hit = endpointRule((h) => p.reachNames.get(h), items);
    if (hit) return hit;
  }
  if (p.reachKeys.length) {
    for (const { seg } of items) {
      for (const t of keyTokens(seg)) {
        const abs = resolve(resolve(seg.cwd), t);
        if (p.reachKeys.includes(abs) || p.reachKeys.includes(realish(abs))) return "the production key";
      }
    }
  }
  return undefined;
}

const reachExempt = (p: Compiled, folder: string): boolean => {
  const f = trimSlash(realish(resolve(folder)));
  return p.reachExempt.some((s) => under(f, s));
};

// ---------------------------------------------------------------- one call

interface Ctx {
  p: Compiled;
  tool: string;
  input: Record<string, unknown>;
  folder: string;
  command: string;
  items: () => Item[];
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16);

function callText(c: Ctx): string {
  if (c.tool === "Bash") return c.command;
  try {
    const v = [c.input.file_path, c.input.notebook_path, c.input.path, c.input.glob, c.input.pattern, c.input.url].filter((x) => typeof x === "string");
    return `${c.tool} ${v.join(" ")}`;
  } catch {
    return c.tool; // an unreadable input is judged by the rule readers, which fail closed
  }
}

function projectOf(p: Compiled, folder: string): string | undefined {
  const rel = relative(p.workRoot, resolve(folder));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split("/")[0];
}

const inShellFolder = (p: Compiled, folder: string): boolean => {
  const f = trimSlash(realish(resolve(folder)));
  return p.shellFolders.some((s) => under(f, s));
};

function filePaths(c: Ctx): string[] {
  if (!FILE_TOOLS.has(c.tool)) return [];
  const out: string[] = [];
  for (const k of ["file_path", "notebook_path", "path"]) {
    const v = c.input[k];
    if (typeof v === "string" && v) out.push(resolve(c.folder, v));
  }
  return out;
}

function bashWritePaths(c: Ctx): string[] {
  const out: string[] = [];
  for (const { seg } of c.items()) for (const t of [...seg.redirects, ...writeTargets(seg)]) if (!NO_FILE.has(t)) out.push(resolve(seg.cwd, t));
  return out;
}

function pathMatches(glob: string, abs: string, folder: string): boolean {
  const g = new Bun.Glob(glob);
  if (isAbsolute(glob)) return g.match(abs);
  const rel = relative(folder, abs);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel) && g.match(rel);
}

function browserUrl(c: Ctx): string | undefined {
  return c.p.browserTools.has(c.tool) && typeof c.input.url === "string" ? c.input.url : undefined;
}

type Reader = (c: Ctx) => string | undefined;
const BUILTIN_READERS: Record<BuiltinRule, Reader> = {
  "prod-endpoint": (c) => (c.tool === "Bash" ? endpointRule(endpointLookup(c.p), c.items()) : undefined),
  "prod-docker": (c) => (c.tool === "Bash" ? dockerRule(c.p, c.items()) : undefined),
  "prod-docker-default": (c) => (c.tool === "Bash" ? dockerDefaultRule(c.p, c.items()) : undefined),
  "prod-kube": (c) => (c.tool === "Bash" ? kubeRule(c.p, c.items()) : undefined),
  "prod-kube-default": (c) => (c.tool === "Bash" ? kubeDefaultRule(c.p, c.items()) : undefined),
  "remote-change": (c) => (c.tool === "Bash" ? remoteChangeRule(c.items()) : undefined),
  "remote-db": (c) => (c.tool === "Bash" ? remoteDbRule(c.items()) : undefined),
  "prod-browser": (c) => {
    const url = browserUrl(c);
    return url === undefined ? undefined : referent(url, endpointLookup(c.p));
  },
};

interface Cand { rule: string; effect: "deny" | "ask" | "ask_trusted"; detail: string; observeOnly: boolean; order: number }

function operatorMatch(row: PolicyRow, c: Ctx): string | undefined {
  const m = row.matcher;
  if (m.kind === "tool") return c.tool === m.name ? m.name : undefined;
  if (m.kind === "program") {
    if (c.tool !== "Bash") return undefined;
    return c.items().some(({ seg }) => prog(seg) === m.value) ? m.value : undefined;
  }
  if (m.kind === "endpoint") {
    const want = normalizeHostName(m.value);
    const look: Lookup = (h) => (h === want ? m.value : undefined);
    const url = browserUrl(c);
    if (url !== undefined) return referent(url, look);
    return c.tool === "Bash" ? endpointRule(look, c.items()) : undefined;
  }
  if (m.kind === "path") {
    const paths = c.tool === "Bash" ? bashWritePaths(c) : filePaths(c);
    const hit = paths.find((a) => pathMatches(m.glob, a, c.folder));
    return hit ? basename(hit) : undefined;
  }
  return undefined;
}

/** The strictest hit for one tool call, or undefined. Pure apart from `realish`. Never throws. */
/** `project` is the session's project folder (the exempt check of `prod-reach` judges it, never the shell folder); absent = `folder`. */
export function policyHit(pol: CompiledPolicy, tool: string, input: Record<string, unknown>, folder: string, project?: string): PolicyHit | undefined {
  const p = impl(pol);
  if (EMERGENCY.has(pol)) {
    try {
      const detail = emergencyDetail(pol as Emergency, tool, input, folder);
      return detail === undefined ? undefined : mk("deploy-identity", "deny", detail, folder, tool + JSON.stringify(input).slice(0, 200), false);
    } catch {
      return mk("deploy-identity", "deny", "the call could not be read", folder, tool, false);
    }
  }
  try {
    return evaluate(p, tool, input, folder, project ?? folder);
  } catch {
    return mk("deploy-identity", "deny", "the call could not be read", folder, `${tool}`, false);
  }
}

function mk(rule: string, effect: "deny" | "ask" | "ask_trusted", detail: string, folder: string, text: string, observeOnly: boolean): PolicyHit {
  return { rule, effect, reason: ruleReason(rule, detail), observeOnly, fingerprint: sha(`${rule}\0${folder}\0${text}`) };
}

function evaluate(p: Compiled, tool: string, input: Record<string, unknown>, folder: string, session: string): PolicyHit | undefined {
  let cache: Item[] | undefined;
  // Monitor runs a shell command too; only the prod-reach rule reads it (the other readers check for Bash themselves).
  const raw = tool === "Bash" || tool === "Monitor" ? input.command : undefined;
  const command = typeof raw === "string" ? raw : "";
  const ctx: Ctx = { p, tool, input, folder, command, items: () => (cache ??= collect(command, folder)) };
  const text = callText(ctx);

  // Floors: a hit is final; a reader that fails is a deny hit of that floor.
  const floors: Array<[FloorRule, boolean, () => string | undefined]> = [
    ["deploy-identity", true, () => deployIdentityRule(p, tool, input, folder, ctx.items)],
    ["neo-env", p.neoEnv, () => (tool === "Bash" ? neoEnvRule(command, ctx.items()) : envFilePath(tool, input, folder))],
  ];
  for (const [rule, on, read] of floors) {
    if (!on) continue;
    let detail: string | undefined;
    try {
      detail = read();
    } catch {
      detail = "the call could not be read";
    }
    if (detail !== undefined) return mk(rule, "deny", detail, folder, text, false);
  }

  const cands: Cand[] = [];
  const project = projectOf(p, folder);
  const trusted = inShellFolder(p, folder);
  const push = (rule: string, effect: PolicyEffect, detail: string, observeOnly: boolean, order: number, downgrade: boolean) => {
    if (effect === "off") return;
    cands.push({ rule, effect: downgrade && effect === "ask" && trusted ? "ask_trusted" : effect, detail, observeOnly, order });
  };

  // Prod reach (plan v2 S.2): whatever the mode, a fenced ask outside the exempt folders. A reader that fails asks.
  if ((tool === "Bash" || tool === "Monitor") && (p.reachNames.size || p.reachKeys.length) && !reachExempt(p, session)) {
    let detail: string | undefined;
    try {
      detail = prodReachRule(p, ctx.items());
    } catch {
      detail = "the call could not be read";
    }
    if (detail !== undefined) push("prod-reach", "ask", detail, false, 50, false);
  }

  if (p.mode !== "off") {
    BUILTIN_RULES.forEach((name, order) => {
      const rows = p.builtinRows.filter((r) => r.matcher.kind === "builtin" && r.matcher.name === name);
      const effective = rows.length ? rows : [{ key: name, origin: "builtin", matcher: { kind: "builtin", name }, effect: BUILTIN_DEFAULT_EFFECT[name] } as PolicyRow];
      const applies = effective.filter((r) => r.effect !== "off" && (!r.project || r.project === project));
      if (!applies.length) return;
      let detail: string | undefined;
      let failed = false;
      try {
        detail = BUILTIN_READERS[name](ctx);
      } catch {
        failed = true;
      }
      if (failed) push(name, "ask", "the call could not be read", p.mode === "observe", order, false);
      else if (detail !== undefined) for (const r of applies) push(name, r.effect, detail, p.mode === "observe", order, TRUSTED_DOWNGRADE.has(name));
    });
  }

  p.operatorRows.forEach((row, i) => {
    if (row.project && row.project !== project) return;
    let detail: string | undefined;
    let failed = false;
    try {
      detail = operatorMatch(row, ctx);
    } catch {
      failed = true;
    }
    if (failed) push(row.key, "ask", "the call could not be read", false, 100 + i, false);
    else if (detail !== undefined) push(row.key, row.effect, detail, false, 100 + i, false);
  });

  // The strictest hit wins. Observe-only hits never beat an enforced one (the verdict must not change in observe).
  let best: Cand | undefined;
  for (const c of cands) {
    if (!best) best = c;
    else if (best.observeOnly !== c.observeOnly ? best.observeOnly : MODE_RANK[c.effect as "deny" | "ask" | "ask_trusted"] > MODE_RANK[best.effect]) best = c;
  }
  return best ? mk(best.rule, best.effect, best.detail, folder, text, best.observeOnly) : undefined;
}

/** `neo-env` for a file tool: a write to the worker env file named by `CLAUDE_ENV_FILE`. */
function envFilePath(tool: string, input: Record<string, unknown>, folder: string): string | undefined {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile || !FILE_TOOLS.has(tool) || tool === "Read" || tool === "Grep" || tool === "Glob") return undefined;
  for (const k of ["file_path", "notebook_path"]) {
    const v = input[k];
    if (typeof v === "string" && v && resolve(folder, v) === resolve(envFile)) return "CLAUDE_ENV_FILE";
  }
  return undefined;
}

// ---------------------------------------------------------------- the emergency policy

interface Emergency extends CompiledPolicy { engine: string[] }
const EMERGENCY = new WeakSet<object>();
const SSH_DIR = /(^|\/)\.ssh(\/|$)/;
const REMOTE_ENV = new Set(["DOCKER_CONTEXT", "DOCKER_HOST", "KUBECONFIG"]);

/**
 * What stands in for the prod rules when they cannot be compiled in `enforce` mode (spec 7, fail closed): it examines nothing but
 * remote reach and denies it, whatever the host: ssh, scp and rsync, docker or kube with a context or host other than the local one,
 * and the deploy identity paths (a `.ssh` folder, the engine-only paths). It never allows; a call it cannot read is a deny. Everything
 * else gets no opinion, so today's verdicts stand.
 */
export function emergencyPolicy(i: { engineOnlyPaths: string[] }): CompiledPolicy {
  const engine = new Set<string>();
  for (const p of i.engineOnlyPaths) {
    if (!p) continue;
    const abs = resolve(p);
    engine.add(abs);
    engine.add(realish(abs));
  }
  const out: Emergency = { mode: "enforce", engine: [...engine] };
  EMERGENCY.add(out);
  return out;
}

function emergencyDetail(p: Emergency, tool: string, input: Record<string, unknown>, folder: string): string | undefined {
  const onEngine = (a: string): boolean => p.engine.some((e) => a === e || a.startsWith(`${e}/`));
  if (tool !== "Bash") {
    if (!FILE_TOOLS.has(tool) && !tool.startsWith("mcp__")) return undefined;
    for (const v of Object.values(input)) {
      if (typeof v !== "string" || !v) continue;
      if (SSH_DIR.test(v) || onEngine(resolve(folder, v)) || onEngine(realish(resolve(folder, v)))) return "a deploy identity path";
    }
    return undefined;
  }
  const raw = input.command;
  if (typeof raw !== "string") return "the call could not be read";
  return walkBash(raw, folder, (seg): string | undefined => {
    if (sshCall(seg)) return "ssh";
    const copy = copyCall(seg);
    if (copy) return copy.tool;
    const name = basename(seg.words[0] ?? "");
    for (const a of seg.assigns) if (REMOTE_ENV.has(a.name) && a.value !== "default" && !a.value.startsWith("unix://")) return `${a.name}=${a.value}`;
    const w = seg.words;
    if (DOCKERS.has(name) || KUBES.has(name)) {
      for (let k = 1; k < w.length; k++) {
        const f = w[k]!;
        const eq = f.indexOf("=");
        const flag = eq > 0 ? f.slice(0, eq) : f;
        const val = eq > 0 ? f.slice(eq + 1) : (w[k + 1] ?? "");
        if (["--context", "-c", "--host", "-H", "--kubeconfig", "--server", "-s", "--tlsverify"].includes(flag)) {
          if (flag === "-c" && KUBES.has(name)) continue;
          if (val !== "default" && !val.startsWith("unix://")) return `${name} ${flag}`;
        }
      }
      if (DOCKERS.has(name) && w[1] === "context" && ["create", "use", "update"].includes(w[2] ?? "")) return "docker context change";
    }
    for (const word of [...seg.words, ...seg.redirects, ...seg.assigns.map((a) => a.value)]) {
      if (SSH_DIR.test(word) || onEngine(resolve(seg.cwd, word))) return "a deploy identity path";
    }
    return undefined;
  });
}
