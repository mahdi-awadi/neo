// The one reader of what a tool call writes, shared by the cause gate and the instruction-file rule
// (ADR-0094). File tools name their path; Bash is read through the shell walk (redirects, write commands,
// in-place editors, git rm/mv/checkout/restore paths). A git or `patch` command whose targets cannot be
// read gives a `hidden` item. Pure apart from the walk's `realish`.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { gitCall, walkBash, writeTargets } from "./bash-walk";

export type WriteItem = { path: string } | { hidden: string };

/** The paths a `git checkout` / `git restore` / `git rm` / `git mv` call writes: every word after `--`; otherwise
 *  the positional words (restore, rm, mv: all of them; checkout: all but the leading ref, and a lone word only when
 *  it names an existing file, since it may be a branch). Values of `--source`/`-s`/`-b`/`-B` are skipped. */
function gitPathArgs(sub: string, args: string[], cwd: string): string[] {
  const dd = args.indexOf("--");
  if (dd >= 0) return args.slice(dd + 1);
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "--source" || w === "-s" || w === "-b" || w === "-B" || w === "--orphan" || w === "--pathspec-from-file") i++;
    else if (!w.startsWith("-")) pos.push(w);
  }
  if (sub !== "checkout") return pos;
  if (pos.length > 1) return pos.slice(1);
  return pos.length === 1 && existsSync(resolve(cwd, pos[0]!)) ? pos : [];
}

/** The paths one call writes, in walk order, as absolute paths from `start` (the shell folder, ADR-0092): file
 *  tools; Bash redirects, write commands, in-place editors, `git rm/mv`, `git checkout/restore` paths; a
 *  `{ hidden }` item for a git or `patch` command whose targets cannot be read. */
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
    case "Bash": {
      const items: WriteItem[] = [];
      const at = (p: string, base: string) => items.push({ path: resolve(resolve(base), p) });
      walkBash<never>(str("command"), start, (seg) => {
        for (const r of seg.redirects) at(r, seg.cwd);
        const hidden = `(hidden targets: ${seg.words.join(" ").slice(0, 80)})`;
        const git = gitCall(seg);
        if (git) {
          const a = git.args;
          // These rewrite the tree from a source whose files cannot be read here.
          if (/^(apply|am|cherry-pick|merge|revert)$/.test(git.sub)) items.push({ hidden });
          else if (git.sub === "stash" && /^(pop|apply)$/.test(a[0] ?? "")) items.push({ hidden });
          else if (git.sub === "reset" && a.includes("--hard")) items.push({ hidden });
          else if (/^(checkout|restore|rm|mv)$/.test(git.sub)) for (const p of gitPathArgs(git.sub, a, resolve(seg.cwd))) at(p, seg.cwd);
          return undefined;
        }
        if (seg.words[0]!.split("/").pop() === "patch") {
          items.push({ hidden });
          return undefined;
        }
        for (const p of writeTargets(seg)) at(p, seg.cwd);
        return undefined;
      });
      return items;
    }
    default:
      return [];
  }
}
