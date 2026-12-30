// One reader of a shell command's shape, shared by the project fence (ADR-0031), the side-lane rules
// (ADR-0057) and the push rule (ADR-0069). It splits a command into simple commands (quote- and
// heredoc-aware, `splitCommands`), follows `cd`/`pushd`/`env -C`,
// strips leading `VAR=value` words, and checks nested `sh -c '…'` / `eval '…'` code first. Defense in
// depth only: an interpreter that writes files itself (`python -c`) is not read.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Git subcommands that change a repository (a branch, a commit, a worktree, the index or the tree). */
export const GIT_WRITE = /^(commit|checkout|switch|branch|merge|rebase|reset|tag|stash|worktree|cherry-pick|revert|am|apply|add|rm|mv|restore|push|pull|init|update-ref|symbolic-ref)$/;
/** Shell commands that write the file paths they are given. */
export const WRITE_CMD = /^(cp|mv|tee|mkdir|touch|rm|rmdir|rsync|install|ln|truncate|unlink|shred|rename)$/;

/** One simple command of a shell line. */
export interface BashSegment {
  /** The shell's current folder for this command (after any earlier `cd`/`pushd`/`env -C`). */
  cwd: string;
  /** Its words: quotes dropped, `~`/`$HOME` expanded, leading `VAR=value` and `env [-C dir]` removed. */
  words: string[];
  /** Where it redirects output (`> f`, `>> f`, `2>f`), expanded, not yet resolved. */
  redirects: string[];
  /** A leading `GIT_DIR=` / `GIT_WORK_TREE=` value (the repository git will write). */
  gitRepoVar?: string;
  /** The command ran under `xargs`: its real file operands come from stdin and cannot be read here. */
  xargs?: true;
  /** Leading `VAR=value` words and `env VAR=value`, in order (their words are still removed from `words`). */
  assigns: Array<{ name: string; value: string }>;
  /** How stdin is fed: by a `|`/`|&` from the previous command, or by `<`, `<<`, `<<<`. */
  stdin?: "pipe" | "redirect";
}

// `sh -c`, and combined flags that include c (`bash -lc`, `sh -ec`).
const NESTED = /\b(?:(?:ba|z|da)?sh\s+(?:-\w+\s+)*-[A-Za-z]*c[A-Za-z]*|eval)\s+("(?:[^"\\]|\\.)*"|'[^']*')/g;

/** True when the line carries nested shell code (`sh -c '…'`, `eval '…'`): the walker takes its text out of
 *  the outer command, so that command's words are not all of it. */
export const hasNestedShell = (command: string): boolean => command.search(NESTED) >= 0;

/** Words that open or continue a compound command; the simple command comes after them. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);

/** Split a shell line into its simple commands: at `;`, newline, `&&`, `||`, `|`, `|&` and a lone `&`, but
 *  never inside quotes, after a backslash, or in a heredoc body (`<<EOF` … `EOF`, `<<-EOF` with tabs), and
 *  not at the `&` of a redirection (`2>&1`, `&>f`). A backslash-newline continues the command. */
export function splitCommands(command: string): string[] {
  return splitPiped(command).map((p) => p.text);
}

/** `splitCommands` that also says which commands are fed by a pipe from the one before. */
function splitPiped(command: string): Array<{ text: string; piped: boolean }> {
  const text = command.replace(/\\\n/g, " ");
  const out: Array<{ text: string; piped: boolean }> = [];
  let pipeNext = false;
  const heredocs: { tag: string; tabs: boolean }[] = [];
  let cur = "";
  let q: string | undefined;
  const end = () => {
    const t = cur.trim();
    if (t) {
      out.push({ text: t, piped: pipeNext });
      pipeNext = false;
    }
    cur = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      cur += c;
      if (c === "\\" && q === '"' && i + 1 < text.length) cur += text[++i];
      else if (c === q) q = undefined;
      continue;
    }
    if (c === "\\" && i + 1 < text.length) {
      cur += c + text[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      const m = /^<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/.exec(text.slice(i));
      if (m) {
        heredocs.push({ tag: m[3]!, tabs: m[1] === "-" });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === "\n") {
      end();
      // The bodies of the heredocs opened on this line follow it: text up to each end marker.
      for (const h of heredocs) {
        while (i < text.length) {
          const nl = text.indexOf("\n", i + 1);
          const line = text.slice(i + 1, nl < 0 ? text.length : nl);
          i = nl < 0 ? text.length : nl;
          if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.tag) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    if (c === ";") {
      end();
      continue;
    }
    if (c === "|") {
      if (text[i - 1] === ">") {
        cur += c; // `>|` forces a redirection over noclobber: not a pipe
        continue;
      }
      end();
      if (text[i + 1] === "|") i++; // `||` is an or-list, not a pipe
      else {
        if (text[i + 1] === "&") i++; // `|&` pipes stderr too
        pipeNext = true;
      }
      continue;
    }
    if (c === "&") {
      if (text[i + 1] === "&") {
        end();
        i++;
      } else if (text[i - 1] === ">" || text[i - 1] === "<" || text[i + 1] === ">") cur += c;
      else end();
      continue;
    }
    cur += c;
  }
  end();
  return out;
}

/** `p` with symlinks resolved on its longest existing prefix (the rest may not exist yet), so a link
 *  that points elsewhere is judged where it really leads. */
export function realish(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (head !== dirname(head)) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      tail.push(basename(head));
      head = dirname(head);
    }
  }
  return p;
}

/** Where a command redirects its output: each unquoted `>`/`>>` (with an optional fd) and its target,
 *  quoted or not. A `>` inside quotes is text; `>&2` duplicates a descriptor and writes no file. */
function redirectTargets(seg: string): string[] {
  const out: string[] = [];
  let q: string | undefined;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = undefined;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      continue;
    }
    if (c !== ">") continue;
    let j = i + 1;
    if (seg[j] === ">") j++;
    if (seg[j] === "|") j++; // `>|`: the noclobber override
    else if (seg[j] === "&") {
      // `>&2` / `>&-` duplicate or close a descriptor; `>& file` (not a number) writes the file.
      if (/^&(\d+|-)(?![^\s;&|<>])/.test(seg.slice(j))) {
        i = j;
        continue;
      }
      j++;
    }
    while (seg[j] === " " || seg[j] === "\t") j++;
    let target = "";
    if (seg[j] === '"' || seg[j] === "'") {
      const close = seg.indexOf(seg[j]!, j + 1);
      target = seg.slice(j + 1, close < 0 ? undefined : close);
      j = close < 0 ? seg.length : close + 1;
    } else {
      while (j < seg.length && !/[\s;&|<>]/.test(seg[j]!)) target += seg[j++];
    }
    if (target) out.push(target);
    i = j - 1;
  }
  return out;
}

/** True when the command redirects its stdin: an unquoted `<`, `<<`, `<<<`, `<&` or `<>` (with an optional fd).
 *  `<(cmd)` is a process substitution, an argument, not stdin. */
function readsRedirect(seg: string): boolean {
  let q: string | undefined;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = undefined;
      continue;
    }
    if (c === "\\") i++;
    else if (c === '"' || c === "'") q = c;
    else if (c === "<" && seg[i + 1] !== "(") return true;
    else if (c === ">" && seg[i + 1] === "(") i++;
  }
  return false;
}

/** Commands that run another command: the words after them are the real command. Each entry lists the
 *  wrapper's flags that take a value; `timeout` also takes its duration. */
const WRAPPERS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-R"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nohup: new Set(),
  command: new Set(),
  builtin: new Set(),
  exec: new Set(["-a"]),
  time: new Set(["-f", "-o"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  xargs: new Set(["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]),
};

/** The words with leading wrapper commands (`sudo -E`, `timeout 30`, `nohup`, `xargs -n1`, …) removed. */
function unwrap(words: string[], via?: { xargs: boolean }): string[] {
  let w = words;
  for (let guard = 0; guard < 8 && w.length; guard++) {
    const flags = WRAPPERS[w[0]!];
    if (!flags) return w;
    const wrapper = w[0]!;
    if (wrapper === "xargs" && via) via.xargs = true;
    let i = 1;
    while (i < w.length && w[i]!.startsWith("-")) i += flags.has(w[i]!) ? 2 : 1;
    if (wrapper === "timeout" && i < w.length) i++; // the duration
    w = w.slice(i);
  }
  return w;
}

/** Visit each simple command of `command`, run from `folder`; nested shell code first. The first value
 *  `visit` returns stops the walk and is returned. `cd`/`pushd` are followed, not visited. */
export function walkBash<T>(command: string, folder: string, visit: (seg: BashSegment) => T | undefined, depth = 0): T | undefined {
  // Code run by a nested shell is checked as a command of its own, then removed so its quoted text is
  // not read as words here.
  if (depth < 3) {
    for (const m of command.matchAll(NESTED)) {
      const hit = walkBash(m[1]!.slice(1, -1), folder, visit, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  const home = homedir();
  const expand = (p: string) => p.replace(/^~(?=\/|$)/, home).replace(/\$\{?HOME\}?/g, home);
  let cwd = folder;
  for (const { text: raw, piped } of splitPiped(command.replace(NESTED, " "))) {
    const seg = raw.trim().replace(/^[({]\s*/, "").replace(/\s*[)}]$/, "");
    let words = seg.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((w) => expand(w.replace(/["']/g, ""))) ?? [];
    while (words.length && KEYWORDS.has(words[0]!)) words = words.slice(1);
    let gitRepoVar: string | undefined;
    const assigns: Array<{ name: string; value: string }> = [];
    while (words.length && /^\w+=/.test(words[0]!)) {
      const [k, ...v] = words[0]!.split("=");
      assigns.push({ name: k!, value: v.join("=") });
      if (k === "GIT_DIR" || k === "GIT_WORK_TREE") gitRepoVar = v.join("=").replace(/\/\.git$/, "");
      words = words.slice(1);
    }
    const via = { xargs: false };
    // Wrappers and `env` may come in any order (`sudo env -C dir git …`, `env FOO=1 timeout 5 git …`).
    for (let guard = 0; guard < 4; guard++) {
      const before = words.length;
      words = unwrap(words, via);
      if (words[0] === "env") {
        words = words.slice(1);
        // env's own options: -C DIR moves the folder; -u NAME takes a value; -i and the rest do not.
        while (words.length && words[0]!.startsWith("-")) {
          if (words[0] === "-C" && words[1]) {
            cwd = resolve(resolve(cwd), words[1]);
            words = words.slice(2);
          } else words = words.slice(words[0] === "-u" || words[0] === "--unset" ? 2 : 1);
        }
        while (words.length && /^\w+=/.test(words[0]!)) {
          const eq = words[0]!.indexOf("=");
          assigns.push({ name: words[0]!.slice(0, eq), value: words[0]!.slice(eq + 1) });
          words = words.slice(1);
        }
      }
      if (words.length === before) break;
    }
    if (words.length === 0) continue;
    if ((words[0] === "cd" || words[0] === "pushd") && words[1]) {
      cwd = resolve(resolve(cwd), words[1]);
      continue;
    }
    // A redirection writes its target, quoted or not; a `>` inside quotes is text.
    const redirects = redirectTargets(seg).map(expand);
    const stdin = readsRedirect(seg) ? "redirect" : piped ? "pipe" : undefined;
    const hit = visit({ cwd, words, redirects, assigns, ...(stdin ? { stdin } : {}), ...(gitRepoVar ? { gitRepoVar } : {}), ...(via.xargs ? { xargs: true as const } : {}) });
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** A `git` command's repository (absolute), subcommand and the words after it; undefined when the
 *  segment is not git. Reads `-C`, `--git-dir`/`--work-tree` (both forms) and `GIT_DIR=`. */
export function gitCall(seg: BashSegment): { repo: string; /** Where pathspecs resolve: the shell folder, moved by each `-C`. */ base: string; sub: string; args: string[] } | undefined {
  const { words, cwd } = seg;
  if (basename(words[0] ?? "") !== "git") return undefined; // `git`, or `/usr/bin/git`
  let repo = seg.gitRepoVar ? resolve(resolve(cwd), seg.gitRepoVar) : resolve(cwd);
  let base = resolve(cwd);
  let i = 1;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const w = words[i]!;
    if (w === "-C" && words[i + 1]) {
      base = resolve(base, words[++i]!);
      repo = base;
    }
    else if ((w === "--git-dir" || w === "--work-tree") && words[i + 1]) repo = resolve(resolve(cwd), words[++i]!.replace(/\/\.git$/, ""));
    else if (/^--(git-dir|work-tree)=/.test(w)) repo = resolve(resolve(cwd), w.slice(w.indexOf("=") + 1).replace(/\/\.git$/, ""));
    else if (w === "-c" || w === "--namespace") i++; // its value is not the subcommand
  }
  return { repo, base, sub: words[i] ?? "", args: words.slice(i + 1) };
}

/** The values of one option letter (`-o X`, `-oX`, a cluster ending in it as in `-sSo X`) and its long forms
 *  (`--output X`, `--output=X`). `-` (stdout) is no file. */
function optionValues(args: string[], letter: string, long: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--") break;
    const lf = long.find((l) => w === `--${l}` || w.startsWith(`--${l}=`));
    if (lf) {
      const v = w.includes("=") ? w.slice(w.indexOf("=") + 1) : args[++i];
      if (v) out.push(v);
      continue;
    }
    if (w.startsWith("--") || !w.startsWith("-")) continue;
    const k = w.indexOf(letter, 1);
    if (k < 0) continue;
    const v = w.slice(k + 1) || args[++i];
    if (v) out.push(v);
  }
  return out.filter((v) => v !== "-");
}

/** The directory a `cp`/`mv`/`install`/`ln` is told to write into (`-t DIR`, `-tDIR`, `--target-directory[=]DIR`),
 *  and the other positional words. */
function targetDirectory(args: string[]): { dir?: string; rest: string[] } {
  let dir: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "-t" || w === "--target-directory") dir = args[++i];
    else if (w.startsWith("--target-directory=")) dir = w.slice("--target-directory=".length);
    else if (/^-t.+/.test(w) && !w.startsWith("--")) dir = w.slice(2);
    else if (!w.startsWith("-")) rest.push(w);
  }
  return { ...(dir ? { dir } : {}), rest };
}

/** The paths a file-writing command writes. `cp`/`rsync`/`install` their last argument or the target directory;
 *  `mv` and `ln` every operand (a move removes its sources; a link names its target and its link); the others every
 *  path they name; `curl -o`/`wget -O` their output file; `sed -i`, `perl -i` and `awk -i inplace` their files, not
 *  the script; `dd` its `of=`. The program is matched by basename (`/bin/cp`). Empty for any other command. */
export function writeTargets(seg: BashSegment): string[] {
  const { words } = seg;
  const prog = basename(words[0] ?? "");
  const args = words.slice(1);
  if (prog === "dd") return args.filter((w) => w.startsWith("of=") && w.length > 3).map((w) => w.slice(3));
  if (prog === "curl") return optionValues(args, "o", ["output"]);
  if (prog === "wget") return optionValues(args, "O", ["output-document"]);
  if (prog === "sed" || prog === "perl" || prog === "awk" || prog === "gawk") return scriptWriteTargets(prog, args);
  if (!WRITE_CMD.test(prog)) return [];
  if (/^(cp|mv|rsync|install|ln)$/.test(prog)) {
    const { dir, rest } = targetDirectory(args);
    if (dir) return /^(mv|ln)$/.test(prog) ? [dir, ...rest] : [dir];
    return /^(mv|ln)$/.test(prog) ? rest : rest.slice(-1);
  }
  return args.filter((w, i, all) => !w.startsWith("-") && all[i - 1] !== "-t");
}

const PROBE = "\0probe";

/** True when the command writes files (its operands may be unreadable, as under `xargs` or `find -exec`). */
export function writesFiles(words: string[]): boolean {
  const prog = basename(words[0] ?? "");
  if (WRITE_CMD.test(prog) || prog === "patch") return true;
  const seg: BashSegment = { cwd: "/", words, redirects: [], assigns: [] };
  if (prog === "sed" || prog === "perl" || prog === "awk" || prog === "gawk") return scriptWriteTargets(prog, [...words.slice(1), PROBE]).includes(PROBE);
  return writeTargets(seg).length > 0;
}

/** The files `sed -i`, `perl -i` or `awk -i inplace` edit in place: the positional words that are not
 *  the script (the first one unless -e/-f/-E gave it) and not the value of an option. Empty without the
 *  in-place flag. */
function scriptWriteTargets(prog: string, args: string[]): string[] {
  const valued = prog === "sed" ? new Set(["-e", "-f", "--expression", "--file", "-l", "--line-length"]) : prog === "perl" ? new Set(["-e", "-E", "-I", "-M", "-m", "-x"]) : new Set(["-f", "-v", "-F", "-i", "-e", "--file", "--assign", "--include", "--source"]);
  const scriptFlags = prog === "sed" ? ["-e", "-f", "--expression", "--file"] : prog === "perl" ? ["-e", "-E"] : ["-f", "--file", "--source", "-e"];
  let inPlace = false;
  let hasScript = false;
  const pos: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const w = args[k]!;
    if (prog === "awk" || prog === "gawk") {
      if (w === "-i" && args[k + 1] === "inplace") inPlace = true;
      else if (w === "--include=inplace" || w === "-iinplace") inPlace = true;
    } else if (prog === "sed" ? w === "--in-place" || w.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(w) : /^-[A-Za-z]*i/.test(w)) inPlace = true;
    if (w.startsWith("-")) {
      const flag = w.split("=")[0]!;
      if (scriptFlags.includes(flag)) hasScript = true;
      // `-e SCRIPT` is two words; `--expression=SCRIPT` and `-eSCRIPT` are one.
      if (valued.has(w)) k++;
      else if (prog === "sed" && /^-[A-Za-z]*[ef]$/.test(w)) {
        hasScript = true;
        k++;
      } else if (prog === "perl" && /^-[A-Za-z]*[eE]$/.test(w)) {
        hasScript = true;
        k++;
      }
      continue;
    }
    pos.push(w);
  }
  if (!inPlace) return [];
  return hasScript ? pos : pos.slice(1);
}

// ---- ssh, scp/rsync and export calls (W5, spec §3.17) ------------------------------------------------------

/** ssh options that take a value (OpenSSH `ssh.c` getopt string). */
const SSH_VALUED = new Set("bcDEeFIiJLlmOopQRSWw");
const SCP_VALUED = new Set("cDFiJloPS"); // scp's own `-O` is a flag, not a valued option
const RSYNC_VALUED = new Set("eBMTf@");
/** rsync long options whose value may be the next word (`--rsh X`); the `--opt=X` form is always one word. */
const RSYNC_LONG_VALUED = new Set([
  "rsh", "exclude", "include", "exclude-from", "include-from", "filter", "port", "bwlimit", "log-file", "log-file-format", "backup-dir", "partial-dir",
  "files-from", "timeout", "contimeout", "rsync-path", "chmod", "chown", "temp-dir", "compare-dest", "copy-dest", "link-dest", "suffix", "max-size",
  "min-size", "out-format", "password-file", "address", "sockopts", "protocol", "iconv", "info", "debug", "block-size", "usermap", "groupmap", "read-batch",
  "write-batch", "only-write-batch", "skip-compress", "compress-level", "checksum-choice", "max-delete", "modify-window", "stop-after", "stop-at", "bwlimit",
]);

function parsePort(v: string): number | undefined {
  if (!/^\d{1,5}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/** `-o` values come as `Key=value` or `Key value`; the key is case-insensitive. */
function sshOption(v: string): { key: string; value: string } | undefined {
  const m = /^\s*([A-Za-z]+)\s*(?:=\s*|\s+)(.*?)\s*$/.exec(v);
  return m ? { key: m[1]!.toLowerCase(), value: m[2]! } : undefined;
}

/** The ssh program's host, user, port, jump hosts and remote command words; undefined when the segment is not
 *  `ssh`. An `ssh` it cannot read (no destination, a missing or bad option value, a bad port) comes back with
 *  `host: ""`: callers must treat that as an unknown host, never as safe. The destination's `user@` beats `-l`
 *  and `-o User`; the first `-p`/`-o Port` (and `-l`/`-o User`) wins; an `ssh://` port beats them. */
export function sshCall(seg: BashSegment): { user?: string; host: string; port?: number; jumps: string[]; remote: string[] } | undefined {
  const { words } = seg;
  if (basename(words[0] ?? "") !== "ssh") return undefined;
  const bad = { host: "", jumps: [] as string[], remote: words.slice(1) };
  let host: string | undefined;
  let user: string | undefined;
  let port: number | undefined;
  let destUser: string | undefined;
  let destPort: number | undefined;
  let ok = true;
  const jumps: string[] = [];
  const setUser = (v: string) => (user ??= v);
  const setPort = (v: string) => {
    const n = parsePort(v);
    if (n === undefined) ok = false;
    else port ??= n;
  };
  const addJumps = (v: string) => {
    for (const j of v.split(",")) if (j && j !== "none") jumps.push(j);
  };
  let remote: string[] = [];
  let optsDone = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (!optsDone && w === "--") {
      optsDone = true;
      continue;
    }
    if (!optsDone && w.startsWith("-") && w.length > 1) {
      for (let k = 1; k < w.length; k++) {
        const f = w[k]!;
        if (!SSH_VALUED.has(f)) continue;
        const v = k + 1 < w.length ? w.slice(k + 1) : words[++i];
        if (v === undefined) {
          ok = false;
          break;
        }
        if (f === "l") setUser(v);
        else if (f === "p") setPort(v);
        else if (f === "J") addJumps(v);
        else if (f === "o") {
          const o = sshOption(v);
          if (!o) ok = false;
          else if (o.key === "user") setUser(o.value);
          else if (o.key === "port") setPort(o.value);
          else if (o.key === "proxyjump") addJumps(o.value);
        }
        break;
      }
      continue;
    }
    if (host === undefined) {
      const dest = parseDestination(w);
      if (!dest) ok = false;
      else {
        host = dest.host;
        destUser = dest.user;
        destPort = dest.port;
      }
      optsDone = false; // ssh reads options again after the destination
      continue;
    }
    remote = words.slice(i);
    break;
  }
  if (!ok || !host) return { ...bad };
  const u = destUser ?? user;
  const p = destPort ?? port;
  return { ...(u ? { user: u } : {}), host, ...(p !== undefined ? { port: p } : {}), jumps, remote };
}

/** `user@host`, `host`, `ssh://user@host:port/`, with `[v6]` brackets; undefined when it names no host. */
function parseDestination(d: string): { user?: string; host: string; port?: number } | undefined {
  let rest = d;
  let port: number | undefined;
  const uri = /^ssh:\/\//i.test(d);
  if (uri) {
    rest = d.slice(6).replace(/[/?#].*$/, "");
  }
  let user: string | undefined;
  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (!user) return undefined;
  }
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 0) return undefined;
    const tail = rest.slice(close + 1);
    rest = rest.slice(1, close);
    if (tail) {
      if (!uri || !tail.startsWith(":")) return undefined;
      port = parsePort(tail.slice(1));
      if (port === undefined) return undefined;
    }
  } else if (uri) {
    const c = rest.lastIndexOf(":");
    if (c >= 0) {
      port = parsePort(rest.slice(c + 1));
      if (port === undefined) return undefined;
      rest = rest.slice(0, c);
    }
  }
  if (!rest || /[\s/]/.test(rest)) return undefined;
  return { ...(user ? { user } : {}), host: rest, ...(port !== undefined ? { port } : {}) };
}

/** An scp/rsync operand that names a remote place: `host:path`, `user@host:path`, `[v6]:path`, `host::module`,
 *  `scp://…`, `rsync://…`. A path with a `/` before its first `:` is a local file. */
export function remoteOperand(o: string): boolean {
  if (/^(?:scp|rsync|ssh):\/\//i.test(o)) return true;
  return /^(?:[^/:@\s]*@)?(?:\[[^\]\s]+\]|[^/:\s]+):/.test(o);
}

/** `scp` or `rsync`: the sources, the destination (the last operand) and whether it is remote. For rsync `rsh`
 *  is the `-e`/`--rsh` program line; for scp the `-S` program. Redirections (`2>/dev/null`) are not operands.
 *  Too few operands fail closed: `dest: ""`, `remoteDest: true`. Undefined when the segment is not scp/rsync. */
export function copyCall(seg: BashSegment): { tool: "scp" | "rsync"; sources: string[]; dest: string; remoteDest: boolean; rsh?: string } | undefined {
  const { words } = seg;
  const prog = basename(words[0] ?? "");
  if (prog !== "scp" && prog !== "rsync") return undefined;
  const valued = prog === "scp" ? SCP_VALUED : RSYNC_VALUED;
  const pos: string[] = [];
  let rsh: string | undefined;
  let ok = true;
  let optsDone = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const redir = /^(?:\d*|&)(?:>>?|<<?<?|>&|<&)(.*)$/.exec(w);
    if (redir) {
      if (!redir[1]) i++; // `2> err`: the target is the next word
      continue;
    }
    if (optsDone || !w.startsWith("-") || w === "-") {
      pos.push(w);
      continue;
    }
    if (w === "--") {
      optsDone = true;
      continue;
    }
    if (w.startsWith("--")) {
      if (prog !== "rsync") continue;
      const eq = w.indexOf("=");
      const name = w.slice(2, eq < 0 ? undefined : eq);
      if (eq >= 0) {
        if (name === "rsh") rsh = w.slice(eq + 1);
      } else if (RSYNC_LONG_VALUED.has(name)) {
        const v = words[++i];
        if (v === undefined) ok = false;
        else if (name === "rsh") rsh = v;
      }
      continue;
    }
    for (let k = 1; k < w.length; k++) {
      const f = w[k]!;
      if (!valued.has(f)) continue;
      const v = k + 1 < w.length ? w.slice(k + 1) : words[++i];
      if (v === undefined) ok = false;
      else if ((prog === "rsync" && f === "e") || (prog === "scp" && f === "S")) rsh = v;
      break;
    }
  }
  const rshPart = rsh !== undefined ? { rsh } : {};
  if (!ok || pos.length === 0 || (prog === "scp" && pos.length < 2)) return { tool: prog, sources: pos.slice(0, -1), dest: "", remoteDest: true, ...rshPart };
  const dest = pos[pos.length - 1]!;
  return { tool: prog, sources: pos.slice(0, -1), dest, remoteDest: remoteOperand(dest), ...rshPart };
}

/** `export`, `unset` and `declare`/`typeset`/`readonly`/`local` (`kind: "declare"`): the names they touch and the
 *  values they set. Flags (`-x`, `-g`, `-p`, `-v`, …) are skipped. A name is kept raw even when it is not a valid
 *  identifier (`$X`, `a[0]`), so nothing is dropped from view. Undefined for any other command. */
export function exportCall(seg: BashSegment): { kind: "export" | "unset" | "declare"; names: string[]; values: Record<string, string> } | undefined {
  const prog = seg.words[0] ?? "";
  const kind = prog === "export" ? "export" : prog === "unset" ? "unset" : /^(declare|typeset|readonly|local)$/.test(prog) ? "declare" : undefined;
  if (!kind) return undefined;
  const names: string[] = [];
  const values: Record<string, string> = {};
  let optsDone = false;
  for (const w of seg.words.slice(1)) {
    if (!optsDone && w === "--") {
      optsDone = true;
      continue;
    }
    if (!optsDone && /^[-+]\w/.test(w)) continue;
    const eq = w.indexOf("=");
    const name = eq < 0 ? w : w.slice(0, eq);
    if (!name) continue;
    names.push(name);
    // defineProperty: a name such as `__proto__` must be an own key, never the prototype setter.
    if (eq >= 0) Object.defineProperty(values, name, { value: w.slice(eq + 1), enumerable: true, writable: true, configurable: true });
  }
  return { kind, names, values };
}
