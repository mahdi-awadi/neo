/** Shared local Git exclude writer. Worktrees use Git's common metadata path; tracked ignore files stay untouched. */
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { git, type GitRunner } from "./git-read";
import { nodeNoteFs, type NoteFs } from "./memory-dir";

export interface LocalExcludeIo {
  fs: Pick<NoteFs, "stat" | "read" | "realpath" | "mkdirp"> & { append(path: string, text: string): void; chmod(path: string, mode: number): void };
  git: GitRunner;
}
/** Append one record with a single O_APPEND write. No read/replace cycle can discard another
 * process's pattern, and existing permissions are preserved. Concurrent duplicate rows are safe. */
function appendExclude(path: string, text: string): void {
  let parent: number | undefined;
  let file: number | undefined;
  try {
    const directory = dirname(path);
    parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const parentStat = fstatSync(parent);
    if (realpathSync(directory) !== directory) throw new Error("exclude parent is not canonical");
    file = openSync(`/proc/self/fd/${parent}/${basename(path)}`, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o644);
    const opened = fstatSync(file);
    const before = lstatSync(path);
    if (!opened.isFile() || opened.nlink !== 1 || !before.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) throw new Error("exclude file changed before append");
    const bytes = Buffer.from(text, "utf8");
    if (writeSync(file, bytes) !== bytes.length) throw new Error("incomplete local exclude append");
    fsyncSync(file);
    fsyncSync(parent);
    const after = lstatSync(path);
    const currentParent = lstatSync(directory);
    if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || currentParent.dev !== parentStat.dev || currentParent.ino !== parentStat.ino || realpathSync(directory) !== directory) throw new Error("exclude path changed during append");
  } finally {
    if (file !== undefined) closeSync(file);
    if (parent !== undefined) closeSync(parent);
  }
}
export const nodeLocalExcludeIo = { fs: { ...nodeNoteFs, chmod: (p: string, mode: number) => chmodSync(p, mode), append: appendExclude }, git } satisfies LocalExcludeIo;

/** Existing handoff seam: preserve contents, append one idempotent pattern atomically, never .gitignore.
 * The caller owns pattern semantics. Metadata directories and the exclude itself cannot be symlinks. */
export function ensureLocalExclude(folder: string, line: string, d: LocalExcludeIo = nodeLocalExcludeIo): { error: string } | undefined {
  if (!line || /[\x00-\x1f\x7f]/.test(line)) return { error: "invalid local exclude pattern" };
  try {
    const raw = d.git(folder, ["rev-parse", "--git-path", "info/exclude"])?.trim();
    const common = d.git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
    if (!raw || !common || !isAbsolute(common)) return { error: "not a git repository: cannot write the local exclude" };
    const reported = isAbsolute(raw) ? resolve(raw) : resolve(folder, raw);
    if (reported !== join(resolve(common), "info", "exclude")) return { error: "unexpected local exclude metadata path" };
    const realCommon = d.fs.realpath(common);
    if (!realCommon) return { error: "git metadata folder unavailable" };
    const parent = join(realCommon, "info");
    const parentStat = d.fs.stat(parent);
    if (parentStat && (parentStat.file || parentStat.symlink)) return { error: "exclude parent is not a plain directory" };
    if (!parentStat) d.fs.mkdirp(parent, 0o755);
    if (d.fs.realpath(parent) !== parent) return { error: "exclude parent changed" };
    const path = join(parent, "exclude");
    const st = d.fs.stat(path);
    if (st && (!st.file || st.symlink)) return { error: "exclude file is not a regular file" };
    const cur = st ? d.fs.read(path) : "";
    if (cur === undefined) return { error: "exclude file unreadable" };
    if (cur.split("\n").some((l) => l.trim() === line)) return undefined;
    // Leading newline makes this a complete independent record even if a preceding writer
    // supplied unterminated text. Blank lines are harmless in Git exclude files.
    d.fs.append(path, `\n${line}\n`);
    return undefined;
  } catch (e) { return { error: `exclude not written: ${(e as Error).message}` }; }
}
