// Is one `ssh` command provably a read on the server? The upgrade guard (size-guard.ts) then does not count it
// as `prod` tooling. A guard for a production server: FAIL CLOSED, anything not listed here is not a read.
// Pure: it reads only the segment's words. What the walker already removed or rewrote (nested shell code,
// `$HOME`, a backslash-newline) is the caller's to refuse.
import type { BashSegment } from "./bash-walk";

type IsSecret = (word: string) => boolean;

/** ssh's flags without a value that change nothing on either side. */
const SSH_FLAGS = /^-[qTn46]+$/;
/** ssh's valued options that are allowed, and the values they take. */
const SSH_VALUED: Record<string, RegExp> = {
  i: /^[\w./@:+~-]+$/,
  l: /^[\w./@:+~-]+$/,
  p: /^\d+$/,
  o: /^(?:BatchMode|ConnectTimeout|ConnectionAttempts|StrictHostKeyChecking|ServerAliveInterval|ServerAliveCountMax|IdentitiesOnly|LogLevel|Port|User)=[\w.-]+$/i,
};
const HOST = /^(?!-)[\w.@:-]+$/;

/** Redirects that write nothing: `2>&1` and output into `/dev/null`. */
const HARMLESS_REDIRECT = /(?:2>&1|[12]?> ?\/dev\/null)(?=$|[\s;|&])/g;
/** A docker format placeholder (`{{.Names}}`, `{{json .State}}`). */
const PLACEHOLDER = /\{\{ ?(?:json )?\.[\w.]* ?\}\}/g;
/** What the server's shell could expand, substitute, group or redirect with. */
const SHELL_META = /[\\$`<>(){}*?[\]]/;
const SEPARATORS = /&&|\|\||[;|\n\r]/;

const PLAIN = new Set(["cd", "cat", "head", "tail", "ls", "wc", "stat", "du", "df", "free", "uptime", "pwd", "whoami", "id", "uname", "echo", "true", "cut", "tr", "paste", "pgrep"]);
/** `hostname` with a name (or -F/--file) sets it; only these flags only read. */
const HOSTNAME_ARGS = new Set(["-f", "-s", "-I", "-i", "-d"]);
const GREP = new Set(["grep", "egrep", "fgrep", "zcat"]);
/** A grep flag that reads whole folders (GNU accepts any unambiguous start of a long flag). */
const RECURSION = /^(?:-[^-]*[rRd]|--(?:rec|der|di))/;
/** BSD-style `e` prints each process's environment, so only these exact words. */
const PS_ARGS = new Set(["-e", "-f", "-ef", "-A", "aux", "-aux"]);
const DOCKER = new Set(["ps", "logs", "images", "stats", "top"]);
const COMPOSE = new Set(["ps", "logs", "images", "top", "ls"]);
const COMPOSE_VALUED = new Set(["-f", "--file", "-p", "--project-name", "--project-directory"]);
const SYSTEMCTL = new Set(["status", "is-active", "is-enabled", "is-failed", "list-units", "list-timers"]);
const JOURNAL_LONG = new Set([
  "--unit", "--since", "--until", "--lines", "--no-pager", "--priority", "--output", "--follow", "--reverse",
  "--no-hostname", "--boot", "--dmesg", "--grep", "--identifier", "--utc", "--all", "--quiet",
]);

/** Files that hold credentials and that the order-size secret rules do not name. */
const PRIVATE = /shadow|\.pgpass|\.my\.cnf|(?:^|\/)(?:proc|\.ssh|\.aws|\.kube|\.docker)(?:\/|$)/;

/** A word of the remote command that names a secret: itself, a flag's value, or a value glued to a short flag. */
function namesSecret(word: string, isSecret: IsSecret): boolean {
  const forms = [word];
  if (word.startsWith("--") && word.includes("=")) forms.push(word.slice(word.indexOf("=") + 1));
  else if (/^-[^-]/.test(word)) forms.push(word.slice(2));
  return forms.some((f) => {
    const bare = f.replace(/^\/+/, "");
    return PRIVATE.test(f) || (bare !== "" && (isSecret(f) || isSecret(bare)));
  });
}

/** `docker compose` / `docker-compose` after its name. */
function composeReads(args: string[]): boolean {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const [flag, value] = args[i]!.split("=", 2);
    if (!COMPOSE_VALUED.has(flag!) || (value !== undefined && !flag!.startsWith("--"))) return false;
    i += value === undefined ? 2 : 1;
  }
  return COMPOSE.has(args[i] ?? "");
}

function dockerReads(args: string[]): boolean {
  const [sub = "", ...rest] = args;
  if (sub === "compose") return composeReads(rest);
  // `docker top <container> [ps options]` hands the options to ps.
  if (sub === "top") return rest.slice(1).every((a) => PS_ARGS.has(a));
  return DOCKER.has(sub);
}

function commandReads([command = "", ...args]: string[]): boolean {
  if (PLAIN.has(command)) return true;
  if (GREP.has(command)) return !args.some((a) => RECURSION.test(a));
  switch (command) {
    case "hostname": return args.every((a) => HOSTNAME_ARGS.has(a));
    case "ps": return args.every((a) => PS_ARGS.has(a));
    case "docker": return dockerReads(args);
    case "docker-compose": return composeReads(args);
    case "systemctl": return SYSTEMCTL.has(args[0] ?? "");
    case "journalctl": return args.every((a) => !a.startsWith("--") || JOURNAL_LONG.has(a.split("=", 1)[0]!));
    default: return false;
  }
}

/** The words after ssh's options and host (what ssh sends), or undefined when an option or the host is not allowed. */
function remoteWords(words: string[]): string[] | undefined {
  let i = 1;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const w = words[i]!;
    if (SSH_FLAGS.test(w)) continue;
    const allowed = SSH_VALUED[w[1] ?? ""];
    const value = w.length > 2 ? w.slice(2) : words[++i];
    if (!allowed || value === undefined || !allowed.test(value)) return undefined;
  }
  if (!HOST.test(words[i] ?? "")) return undefined;
  const remote = words.slice(i + 1);
  // No command is an interactive shell.
  return remote.length && !remote[0]!.startsWith("-") ? remote : undefined;
}

/** A part's command, with a leading `sudo` or `sudo -n` (no other sudo option, not twice). */
function partReads(words: string[]): boolean {
  if (words[0] !== "sudo") return commandReads(words);
  const rest = words.slice(words[1] === "-n" ? 2 : 1);
  return rest[0] !== "sudo" && commandReads(rest);
}

export function readOnlySsh(seg: BashSegment, isSecret: IsSecret): boolean {
  if (seg.words[0] !== "ssh" || seg.stdin || seg.xargs || seg.assigns.length) return false;
  // An escaped space or quote: the walker's words are then not the shell's.
  if (seg.words.some((w) => w.includes("\\"))) return false;
  const remote = remoteWords(seg.words);
  if (!remote) return false;
  const text = remote.join(" ").replace(/["']/g, "").replace(HARMLESS_REDIRECT, " ").replace(PLACEHOLDER, "x");
  if (SHELL_META.test(text)) return false;
  return text.split(SEPARATORS).every((part) => {
    const words = part.trim().split(/\s+/);
    if (!words[0] || part.includes("&")) return false;
    return partReads(words) && !words.slice(1).some((w) => namesSecret(w, isSecret));
  });
}
