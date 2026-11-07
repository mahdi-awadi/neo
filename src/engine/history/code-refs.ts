// Code references a history entry names, and whether the named lines still hold (W7 §3.3, §6.3). Pure: no I/O.
// The caller keeps a candidate only if the path exists in that project's repository (anchor or HEAD) and applies
// `history.provenance.maxPathsPerSource`; the git reads and the anchor live in provenance.ts.

/** `from`/`to` are 1-based and inclusive; 0/0 means the whole file. */
export interface CodeRef { project: string; path: string; from: number; to: number }
export type RefState = "ok" | "changed" | "moved" | "gone" | "unknown";

// [optional "/"] dir/…/file.ext [:from[-to]]. The lookbehind stops a match from starting inside a URL, a longer
// path or a word; the file extension must start with a letter (not a version number) and a slash is required
// (a bare "file.ts" is too noisy to name code).
const REF = /(?<![\w./:@~-])(\/?)((?:[\w@+.-]+\/)+[\w@+-][\w@+.-]*\.[A-Za-z]\w{0,7})(?::(\d{1,7})(?:-(\d{1,7}))?)?(?![\w/])/g;

export function findCodeRefs(text: string, ownProject: string | undefined, workRoot: string): CodeRef[] {
  const root = workRoot.replace(/\/+$/, "") + "/";
  const out: CodeRef[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(REF)) {
    let project: string | undefined;
    let path = m[2]!;
    if (m[1]) {
      const full = "/" + path;
      if (!full.startsWith(root)) continue;
      const rest = full.slice(root.length).split("/");
      project = rest.shift();
      path = rest.join("/");
      if (!project || !path.includes(".")) continue;
    } else {
      project = ownProject;
    }
    if (!project || project === "." || project === "..") continue;
    if (path.split("/").some((s) => s === "" || s === "." || s === "..")) continue;
    let from = m[3] ? Number(m[3]) : 0;
    let to = m[4] ? Number(m[4]) : from;
    if (from > to) [from, to] = [to, from];
    if (from === 0) to = 0;
    const key = `${project}\0${path}\0${from}\0${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ project, path, from, to });
  }
  return out;
}

const norm = (l: string): string => l.replace(/\s+$/, "");

/** Compare the named lines of a file at the anchor with the file at HEAD (both whole files as lines; `undefined`
 *  atHead = the file is absent; `undefined` atAnchor = nothing to compare against). Trailing whitespace is ignored.
 *  Unknown (never shown as stale): no anchor content, a window outside the anchor file, or a window of blank lines.
 *  A whole-file reference (0/0) is ok when equal, else changed. Otherwise: same lines at the same place → ok; the
 *  same block elsewhere (nearest to the old place) → moved; not found → changed. */
export function lineWindowState(atAnchor: string[] | undefined, atHead: string[] | undefined, from: number, to: number):
  { state: RefState; nowFrom?: number; nowTo?: number } {
  if (!atAnchor) return { state: "unknown" };
  if (!atHead) return { state: "gone" };
  const a = atAnchor.map(norm);
  const h = atHead.map(norm);
  if (from === 0 && to === 0) {
    return { state: a.length === h.length && a.every((l, i) => l === h[i]) ? "ok" : "changed" };
  }
  if (from < 1 || to < from || to > a.length) return { state: "unknown" };
  const block = a.slice(from - 1, to);
  if (block.every((l) => l === "")) return { state: "unknown" };
  const at = (start: number): boolean => block.every((l, i) => h[start + i] === l);
  if (at(from - 1)) return { state: "ok" };
  let best = -1;
  for (let s = 0; s + block.length <= h.length; s++) {
    if (at(s) && (best < 0 || Math.abs(s - (from - 1)) < Math.abs(best - (from - 1)))) best = s;
  }
  if (best < 0) return { state: "changed" };
  return { state: "moved", nowFrom: best + 1, nowTo: best + block.length };
}
