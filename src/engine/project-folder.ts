/**
 * Resolve a project name to its folder (moved out of dispatch.ts in WCCA W2 T25 so the `cause` tool and
 * the incident tick can use it without importing dispatch; dispatch re-exports both names).
 *
 * Leaf module: it imports only node builtins and the default project.
 */
import { realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DEFAULT_PROJECT } from "./default-project";

/** Function-scoped scratch workspaces (research, dev, marketing, …) for work with no project home. */
export const DESKS_DIR = join(DEFAULT_PROJECT.folder, "desks");

/** True when `folder` resolves to (or inside) one of the allowed roots. The deterministic guard
 *  that keeps a dispatch target under /home (+ the agent's desks) — never an out-of-tree absolute
 *  path (/etc, /root, …) or a `..` traversal that escapes the project root. */
function containedInAny(folder: string, roots: string[]): boolean {
  const f = resolve(folder);
  return roots.some((r) => {
    const rr = resolve(r);
    return f === rr || f.startsWith(rr + sep);
  });
}

/**
 * Resolve a project reference to a folder: an absolute path, else a repo under `root` (/home),
 * else a desk under `desks` (the agent's function workspaces). A real project wins over a
 * same-named desk.
 */
export function resolveProject(project: string, root = "/home", desks = DESKS_DIR): string | undefined {
  const candidates = project.startsWith("/") ? [project] : [join(root, project), join(desks, project)];
  const roots = [root, desks];
  const resolvedRoots = roots.flatMap(r => {
    try { return [realpathSync(r)]; }
    catch { return []; } // the optional desks directory may not exist
  });
  for (const c of candidates) {
    try {
      if (!containedInAny(c, [...roots, ...resolvedRoots])) continue;
      // Match /open's identity before the queue reserves a project. A link may point to
      // another project inside the configured roots, but cannot take work outside them.
      const folder = realpathSync(c);
      if (containedInAny(folder, resolvedRoots) && statSync(folder).isDirectory()) return folder;
    } catch {
      // ignore and try the next candidate
    }
  }
  return undefined;
}
