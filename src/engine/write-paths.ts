// The one reader of what a tool call writes, shared by the cause gate and the instruction-file rule
// (ADR-0094). File tools name their path; Bash is read through the shell walk (redirects, write commands,
// in-place editors, git rm/mv/checkout/restore paths, mv sources, rm/unlink/shred, curl -o, wget -O). A git or
// `patch` command whose targets cannot be read gives a `hidden` item; `guarded` marks one the instruction rule
// must treat as a write (find -exec, xargs, patch with no file). A git command that rewrites the whole tree
// (checkout of a branch, `checkout -- .`, stash, clean) gives a `tree` item for its folder.
// Pure apart from the walk's `realish` and a stat of the named paths.
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { gitCall, walkBash, writeTargets, writesFiles, type BashSegment } from "./bash-walk";

export type WriteItem = { path: string } | { hidden: string; guarded?: true } | { tree: string; deep?: true };

const isDir = (abs: string): boolean => {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
};

/** Positional words of a git call, skipping the values of `--source`/`-s`/`-b`/`-B`/... (a lone `-` counts). */
function gitPositionals(args: string[]): string[] {
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--source" || w === "-s" || w === "-b" || w === "-B" || w === "-c" || w === "-C" || w === "--orphan" || w === "--create" || w === "--force-create" || w === "--pathspec-from-file") i++;
    else if (!w.startsWith("-") || w === "-") pos.push(w);
  }
  return pos;
}

/** The paths a `git checkout` / `git restore` / `git rm` / `git mv` call writes: every word after `--`; otherwise
 *  the positional words (restore, rm, mv: all of them; checkout: all but the leading ref, and a lone word only when
 *  it names an existing file, since it may be a branch). Values of `--source`/`-s`/`-b`/`-B` are skipped. */
function gitPathArgs(sub: string, args: string[], cwd: string): string[] {
  const dd = args.indexOf("--");
  if (dd >= 0) return args.slice(dd + 1);
  const pos = gitPositionals(args.filter((w) => w !== "-c" && w !== "-C"));
  if (sub !== "checkout") return pos;
  if (pos.length > 1) return pos.slice(1);
  return pos.length === 1 && existsSync(resolve(cwd, pos[0]!)) ? pos : [];
}

/** True when this git call rewrites the working tree as a whole (a branch switch, a stash, a forced clean). */
function rewritesTree(sub: string, args: string[], base: string): boolean {
  const flags = args.filter((w) => w.startsWith("-") && w !== "-" && w !== "--");
  const hasLetter = (c: string) => flags.some((w) => !w.startsWith("--") && w.includes(c));
  switch (sub) {
    case "checkout": {
      if (args.includes("--")) return false;
      const fresh = args.some((w) => w === "-b" || w === "-B" || w === "--orphan");
      const pos = gitPositionals(args);
      if (fresh) return pos.length >= 1;
      return pos.length === 1 && !existsSync(resolve(base, pos[0]!));
    }
    case "switch":
      return gitPositionals(args).length >= 1;
    case "stash":
      return args[0] === undefined || args[0].startsWith("-") || /^(push|save|pop|apply|branch)$/.test(args[0]);
    case "clean":
      return (hasLetter("f") || flags.includes("--force")) && !hasLetter("n") && !flags.includes("--dry-run");
    case "reset":
      return args.includes("--hard");
    default:
      return false;
  }
}

/** The operands of `rm -r` and `mv` that can name a folder (its sources, not the destination). */
function removedFolders(prog: string, args: string[], targets: string[]): string[] {
  if (prog === "rm") return args.some((w) => /^-[A-Za-z]*[rR]/.test(w) || w === "--recursive") ? targets : [];
  if (prog === "mv") return args.some((w) => /^-t./.test(w) || w === "-t" || w.startsWith("--target-directory")) ? targets.slice(1) : targets.slice(0, -1);
  return [];
}

/** The file `patch` edits (its first operand), `-o` output, or none. */
function patchTargets(seg: BashSegment): { files: string[]; base: string } {
  const args = seg.words.slice(1);
  const valued = new Set(["-i", "-o", "-d", "-p", "-r", "-B", "-V", "-Y", "-z", "-F", "-g", "-D", "-x", "--input", "--output", "--directory", "--strip", "--reject-file", "--prefix", "--suffix", "--fuzz", "--get", "--ifdef", "--basename-prefix"]);
  const files: string[] = [];
  let base = seg.cwd;
  let operand: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const [flag, inline] = w.startsWith("--") && w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, undefined];
    if (valued.has(flag)) {
      const v = inline ?? args[++i];
      if ((flag === "-o" || flag === "--output") && v) files.push(v);
      if ((flag === "-d" || flag === "--directory") && v) base = resolve(resolve(seg.cwd), v);
    } else if (!w.startsWith("-") && operand === undefined) operand = w;
  }
  if (operand) files.unshift(operand);
  return { files, base };
}

/** The paths one call writes, in walk order, as absolute paths from `start` (the shell folder, ADR-0092): file
 *  tools; Bash redirects, write commands, in-place editors, `git rm/mv`, `git checkout/restore` paths; a
 *  `{ hidden }` item for a git or `patch` command whose targets cannot be read; a `{ tree }` item for a git
 *  command that rewrites the whole tree. */
export function writeItemsOf(tool: string, input: Record<string, unknown>, start: string): WriteItem[] {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const file = (p: string): WriteItem[] => (p ? [{ path: resolve(resolve(start), p) }] : []);
  switch (tool) {
    case "Write":
    case "Edit":
    case "MultiEdit":
      return file(str("file_path"));
    case "NotebookEdit":
      return file(str("notebook_path") || str("file_path"));
    case "Bash":
    case "Monitor": {
      const items: WriteItem[] = [];
      const at = (p: string, base: string) => items.push({ path: resolve(resolve(base), p) });
      walkBash<never>(str("command"), start, (seg) => {
        for (const r of seg.redirects) at(r, seg.cwd);
        const hiddenText = `(hidden targets: ${seg.words.join(" ").slice(0, 80)})`;
        const git = gitCall(seg);
        if (git) {
          const a = git.args;
          // These rewrite the tree from a source whose files cannot be read here.
          if (/^(apply|am|cherry-pick|merge|revert)$/.test(git.sub)) items.push({ hidden: hiddenText });
          else if (git.sub === "stash" && /^(pop|apply)$/.test(a[0] ?? "")) items.push({ hidden: hiddenText });
          else if (git.sub === "reset" && a.includes("--hard")) items.push({ hidden: hiddenText });
          else if (/^(checkout|restore|rm|mv)$/.test(git.sub)) {
            const stagedOnly = git.sub === "restore" && a.includes("--staged") && !a.includes("--worktree") && !a.includes("-W");
            if (!stagedOnly) {
              for (const p of gitPathArgs(git.sub, a, git.base)) {
                at(p, git.base);
                const abs = resolve(git.base, p);
                if (/^(checkout|restore)$/.test(git.sub) && (p === "." || p.endsWith("/.") || isDir(abs))) items.push({ tree: abs });
              }
            }
          }
          if (rewritesTree(git.sub, a, git.base)) items.push({ tree: git.base });
          return undefined;
        }
        const prog = basename(seg.words[0]!);
        if (prog === "patch") {
          const { files, base } = patchTargets(seg);
          if (files.length === 0) items.push({ hidden: hiddenText, guarded: true });
          for (const f of files) at(f, base);
          return undefined;
        }
        if (prog === "find") {
          const w = seg.words;
          let opaque = w.includes("-delete");
          for (let i = 0; i < w.length && !opaque; i++) {
            if (!/^-(exec|execdir|ok|okdir)$/.test(w[i]!)) continue;
            const end = w.findIndex((x, j) => j > i && (x === ";" || x === "\\;" || x === "+"));
            if (writesFiles(w.slice(i + 1, end < 0 ? undefined : end))) opaque = true;
          }
          if (opaque) items.push({ hidden: hiddenText, guarded: true });
          return undefined;
        }
        const targets = writeTargets(seg);
        for (const p of targets) at(p, seg.cwd);
        // A recursive removal, or a move, of a folder takes every file below it: a `deep` tree item.
        for (const p of removedFolders(prog, seg.words.slice(1), targets)) {
          const abs = resolve(resolve(seg.cwd), p);
          if (isDir(abs)) items.push({ tree: abs, deep: true });
        }
        // Under xargs the real operands come from stdin: only a copy-like command with a readable destination is read.
        if (seg.xargs && writesFiles(seg.words) && (targets.length === 0 || !/^(cp|install|rsync|ln|dd|mkdir|tee|curl|wget)$/.test(prog))) {
          items.push({ hidden: hiddenText, guarded: true });
        }
        return undefined;
      });
      return items;
    }
    default:
      return [];
  }
}
