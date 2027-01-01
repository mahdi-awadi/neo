// Install the security kit for every Claude Code session on this host (ADR-0024): copy the kit to
// ~/.claude/security, add its two hooks to ~/.claude/settings.json and the /security-scan command
// to ~/.claude/commands (named so it never shadows Claude Code's built-in /security-review). Running it again changes nothing. Other hooks and settings are kept.
//
//   bun tools/security/install.ts [--claude-dir ~/.claude] [--no-rules] [--host-env dev|prod] | --check
//   (--no-rules: skip downloading the semgrep packs; the scans warn until update-rules.sh runs)
//   (--host-env: what this server is, written to <kit>/host.json; without it the file is kept, and
//    no file means prod. On a dev host the guard lets workers write secret files — ADR-0039.)
//   (--check: change nothing; list the kit files that are missing or differ from this repo, exit 1 when there are any.
//    The kit does not update itself: an old one sends small changes to the deep scan, #20.)
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { type HostEnv, hostEnvAt } from "./guard";

type Json = Record<string, unknown>;
interface HookEntry {
  matcher?: string;
  hooks: Array<{ type: string; command: string; timeout?: number }>;
}

/** The tools whose input names a path or command the guard checks for secret files. */
const GUARD_MATCHER = "Read|Edit|Write|MultiEdit|NotebookEdit|Bash|Grep|Glob";
const EDIT_MATCHER = "Edit|Write|MultiEdit|NotebookEdit";
/** The post-edit hook's Claude Code timeout in seconds. It runs on every edit, so it is a guard: the default
 *  is 90 s (30 s above the 60 s scan bound, `NEO_POST_EDIT_SCAN_TIMEOUT_S`), and `NEO_POST_EDIT_TIMEOUT_S`
 *  sets it (a whole number of seconds above 0; anything else keeps the default). */
const DEFAULT_POST_EDIT_TIMEOUT_S = 90;
export function postEditTimeoutS(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.NEO_POST_EDIT_TIMEOUT_S);
  return env.NEO_POST_EDIT_TIMEOUT_S !== undefined && Number.isInteger(n) && n > 0 ? n : DEFAULT_POST_EDIT_TIMEOUT_S;
}
/** Our entries are recognised by their script, wherever the kit was installed. */
const OURS = /\/security\/hooks\/(guard|post-edit)\.sh$/;
/** Files in the source kit that are build notes or host-local state, not part of the installed kit
 *  (a stray host.json or ssh-identities.json in the source must never overwrite the host's own
 *  setting; ADR-0039, ADR-0070). */
const NOT_INSTALLED = new Set(["WIP.md", "host.json", "ssh-identities.json"]);

/** Rule packs that update-rules.sh downloads into a kit: they change without a change in the repo. */
const DOWNLOADED = /^rules\/(registry|merged)\//;

/** The files of the source kit that the installed kit lacks or holds in another version. Reads only. */
export function kitDiff(src: string, claudeDir: string): string[] {
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
  return readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !NOT_INSTALLED.has(e.name))
    .map((e) => relative(src, join(e.parentPath, e.name)))
    .filter((f) => !DOWNLOADED.test(f) && read(join(src, f)) !== read(join(claudeDir, "security", f)))
    .sort();
}

const isOurs = (e: HookEntry) => e.hooks?.some((h) => OURS.test(h.command ?? "")) ?? false;

/** `settings` with the kit's hooks, pointing at `kit`. Pure; idempotent; our old entries are replaced. */
export function mergeHooks(settings: Json, kit: string, env: Record<string, string | undefined> = process.env): Json {
  const hooks = { ...((settings.hooks as Record<string, HookEntry[]>) ?? {}) };
  const put = (event: string, entry: HookEntry) => {
    hooks[event] = [...(hooks[event] ?? []).filter((e) => !isOurs(e)), entry];
  };
  put("PreToolUse", { matcher: GUARD_MATCHER, hooks: [{ type: "command", command: `bash ${kit}/hooks/guard.sh` }] });
  put("PostToolUse", { matcher: EDIT_MATCHER, hooks: [{ type: "command", command: `bash ${kit}/hooks/post-edit.sh`, timeout: postEditTimeoutS(env) }] });
  return { ...settings, hooks };
}

/** Copy the kit and update settings + the command. Throws (and writes nothing) on a broken settings.json. */
export function installKit(opts: { src: string; claudeDir: string; hostEnv?: HostEnv }): { dest: string; settingsChanged: boolean; hostEnv: HostEnv } {
  if (opts.hostEnv !== undefined && opts.hostEnv !== "dev" && opts.hostEnv !== "prod")
    throw new Error(`--host-env must be dev or prod, not "${opts.hostEnv}" (nothing was changed)`);
  const settingsPath = join(opts.claudeDir, "settings.json");
  const before = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "{}";
  let settings: Json;
  try {
    settings = JSON.parse(before) as Json;
  } catch {
    throw new Error(`${settingsPath} is not valid JSON — fix it, then run the install again (nothing was changed)`);
  }

  const dest = join(opts.claudeDir, "security");
  mkdirSync(dest, { recursive: true });
  // force: Bun drops Node's default (overwrite) when a filter is given, and a re-install must update the kit
  cpSync(opts.src, dest, { recursive: true, force: true, filter: (from) => !NOT_INSTALLED.has(basename(from)) });
  const hostFile = join(dest, "host.json");
  if (opts.hostEnv) {
    // Only hostEnv is the installer's: the operator's other host settings (pushScan) are kept.
    let kept: Record<string, unknown> = {};
    try {
      const old: unknown = JSON.parse(readFileSync(hostFile, "utf8"));
      if (old && typeof old === "object" && !Array.isArray(old)) kept = old as Record<string, unknown>;
    } catch {
      // no host file yet, or an unreadable one: written fresh
    }
    writeFileSync(hostFile, `${JSON.stringify({ ...kept, hostEnv: opts.hostEnv })}\n`);
  }
  const command = join(opts.src, "security-scan.md");
  if (existsSync(command)) {
    mkdirSync(join(opts.claudeDir, "commands"), { recursive: true });
    cpSync(command, join(opts.claudeDir, "commands", "security-scan.md"));
  }

  const after = `${JSON.stringify(mergeHooks(settings, dest), null, 2)}\n`;
  const settingsChanged = JSON.stringify(JSON.parse(after)) !== JSON.stringify(settings);
  if (settingsChanged) {
    const tmp = `${settingsPath}.tmp-${process.pid}`;
    writeFileSync(tmp, after);
    renameSync(tmp, settingsPath); // atomic: a crash never leaves half a settings file
  }
  return { dest, settingsChanged, hostEnv: hostEnvAt(hostFile) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--claude-dir");
  const claudeDir = at >= 0 ? args[at + 1]! : join(homedir(), ".claude");
  if (args.includes("--check")) {
    const old = kitDiff(import.meta.dir, claudeDir);
    console.log(old.length ? `[security] the installed kit differs from this repo: ${old.join(", ")} (to update it: bun tools/security/install.ts)` : "[security] the installed kit matches this repo");
    process.exit(old.length ? 1 : 0);
  }
  const he = args.findIndex((a) => a === "--host-env" || a.startsWith("--host-env="));
  const heValue = he < 0 ? undefined : args[he]!.includes("=") ? args[he]!.slice("--host-env=".length) : (args[he + 1] ?? "");
  const { dest, settingsChanged, hostEnv } = installKit({ src: import.meta.dir, claudeDir, hostEnv: heValue as HostEnv | undefined });
  console.log(`[security] kit installed in ${dest}; settings ${settingsChanged ? "updated" : "already current"}; host env ${hostEnv}`);
  if (!args.includes("--no-rules")) {
    const r = Bun.spawnSync(["bash", join(dest, "update-rules.sh")], { stdout: "inherit", stderr: "inherit" });
    if (r.exitCode !== 0) console.error("[security] warn: update-rules.sh failed; scans warn until it succeeds");
  }
}
