// A leaf: walk a relative folder path under a real folder without leaving it through a symlink. Shared by the handoff
// writer and the contract-file writer, so the one fence is not copied.
import { join, sep } from "node:path";
import { nodeNoteFs, type NoteFs } from "./memory-dir";

export type FenceFs = Pick<NoteFs, "stat" | "realpath" | "mkdirp">;
export const nodeFenceFs: FenceFs = nodeNoteFs;

const inside = (root: string, p: string): boolean => p === root || p.startsWith(root + sep);

/** Walk `relDir` under the real folder. A missing one is made (when `create`); a symlink must lead back inside. */
export function fencedDir(folder: string, relDir: string, fs: FenceFs, dirMode: number, create: boolean): string | { error: string } {
  const root = fs.realpath(folder);
  if (!root) return { error: "project folder not found" };
  let cur = root;
  for (const part of relDir.split(sep).filter(Boolean)) {
    const next = join(cur, part);
    if (!fs.stat(next)) {
      if (!create) return { error: "folder missing" };
      fs.mkdirp(next, dirMode);
    }
    const real = fs.realpath(next);
    if (!real || !inside(root, real)) return { error: "path leaves the project folder" };
    cur = real;
  }
  return cur;
}
