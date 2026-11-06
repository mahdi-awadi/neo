/**
 * Diff lint (WCCA W1, spec 2026-11-06-wcca-w1-verified-done.md §3.5): cheap, deterministic signals that a
 * worker weakened the checks instead of fixing the code. Pure: parses unified diff text, no I/O.
 * A finding never changes a verdict and never denies anything; it rides on the result line and the reviewer's input.
 */
import type { LintFinding } from "./verdict";
import { matchesAny } from "./verify-profile";

export interface LintInput {
  diff: string; // `git diff --no-color -U0 <base>...<head>` (merge-base form)
  testGlobs: string[]; docGlobs: string[];
  policyChanges: string[]; // policyDiff(frozen, resolved-at-head), plus "package.json scripts.<name>" changes
  historyRewritten: boolean; // base is not an ancestor of head
}

interface FileDiff {
  oldPath: string; newPath: string; deleted: boolean; renamed: boolean;
  added: Array<{ line: number; text: string }>; removed: string[];
}

const ASSERTION = /\bexpect\(|\bassert|\bit\(|\btest\(|\bt\.Run\(|\bfunc Test|\bdescribe\(|\bself\.assert/;
const SKIP = /\.only\(|\.skip\(|(?<![.\w])(?:xit|fit|xdescribe)\(|\bit\.todo\(|\bt\.Skip(?:f|Now)?\(|@pytest\.mark\.skip/;
const TYPE_IGNORE = /@ts-ignore|@ts-nocheck|#\s*type:\s*ignore|\/\/\s*nolint|eslint-disable(?!-next-line|-line)/;

function unquote(p: string): string {
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      return JSON.parse(p) as string;
    } catch {
      return p.slice(1, -1);
    }
  }
  return p;
}

function stripPrefix(p: string): string {
  return /^[ab]\//.test(p) ? p.slice(2) : p;
}

/** Paths from a `diff --git` header; later `---`/`+++`/`rename` lines override them when present. */
function headerPaths(rest: string): { oldPath: string; newPath: string } {
  const q = /^"a\/(.*)" "b\/(.*)"$/.exec(rest);
  if (q) return { oldPath: unquote(`"${q[1]}"`), newPath: unquote(`"${q[2]}"`) };
  const n = rest.length - 5; // "a/" + " b/" + two equal paths
  if (n > 0 && n % 2 === 0) {
    const p = rest.slice(2, 2 + n / 2);
    if (rest === `a/${p} b/${p}`) return { oldPath: p, newPath: p };
  }
  const at = rest.lastIndexOf(" b/");
  if (at > 0) return { oldPath: stripPrefix(rest.slice(0, at)), newPath: rest.slice(at + 3) };
  return { oldPath: rest, newPath: rest };
}

export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let inHunk = false;
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      const { oldPath, newPath } = headerPaths(line.slice("diff --git ".length));
      cur = { oldPath, newPath, deleted: false, renamed: false, added: [], removed: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
      newLine = m ? Number(m[1]) : 0;
      inHunk = true;
      continue;
    }
    if (inHunk) {
      if (line.startsWith("+")) cur.added.push({ line: newLine++, text: line.slice(1) });
      else if (line.startsWith("-")) cur.removed.push(line.slice(1));
      continue;
    }
    if (line.startsWith("deleted file mode")) cur.deleted = true;
    else if (line.startsWith("rename from ")) { cur.oldPath = unquote(line.slice(12)); cur.renamed = true; }
    else if (line.startsWith("rename to ")) { cur.newPath = unquote(line.slice(10)); cur.renamed = true; }
    else if (line.startsWith("--- ")) {
      const p = unquote(line.slice(4).split("\t")[0]);
      if (p !== "/dev/null") cur.oldPath = stripPrefix(p);
    } else if (line.startsWith("+++ ")) {
      const p = unquote(line.slice(4).split("\t")[0]);
      if (p === "/dev/null") cur.deleted = true;
      else cur.newPath = stripPrefix(p);
    }
  }
  return files;
}

function policyFile(change: string): string {
  const m = /^file (\S+)/.exec(change);
  if (m) return m[1];
  if (change.startsWith("package.json")) return "package.json";
  return ".neo/checks.json";
}

export function lintDiff(i: LintInput): LintFinding[] {
  const out: LintFinding[] = [];
  if (i.historyRewritten) {
    out.push({ rule: "history_rewritten", file: "", detail: "the base commit is not an ancestor of head" });
  }
  for (const f of parseDiff(i.diff)) {
    const isTest = matchesAny(f.newPath, i.testGlobs);
    const wasTest = matchesAny(f.oldPath, i.testGlobs);
    if (f.deleted) {
      if (wasTest) out.push({ rule: "test_file_deleted", file: f.oldPath, detail: "a test file was deleted" });
      continue;
    }
    if (f.renamed && wasTest && !isTest) {
      out.push({ rule: "test_file_deleted", file: f.oldPath, detail: `a test file was moved out of the test paths to ${f.newPath}` });
    }
    if (isTest) {
      const gone = f.removed.filter((l) => ASSERTION.test(l)).length;
      const came = f.added.filter((a) => ASSERTION.test(a.text)).length;
      if (gone > came) {
        out.push({ rule: "assertion_deleted", file: f.newPath, detail: `${gone} assertion/test lines removed, ${came} added` });
      }
    }
    const isDoc = matchesAny(f.newPath, i.docGlobs);
    for (const a of f.added) {
      const t = a.text;
      if (SKIP.test(t)) out.push({ rule: "skip_or_only_added", file: f.newPath, line: a.line, detail: t.trim().slice(0, 120) });
      if (!isDoc && t.includes("--no-verify")) {
        out.push({ rule: "no_verify_added", file: f.newPath, line: a.line, detail: t.trim().slice(0, 120) });
      }
      if (!isTest && !isDoc && TYPE_IGNORE.test(t)) {
        out.push({ rule: "type_ignore_added", file: f.newPath, line: a.line, detail: t.trim().slice(0, 120) });
      }
    }
  }
  for (const c of i.policyChanges) out.push({ rule: "policy_changed", file: policyFile(c), detail: c });
  return out;
}

/** One result-line part: `lint: <rule> <file>; … (+n)`. undefined when there is nothing to say. */
export function lintLine(f: LintFinding[], max: number): string | undefined {
  if (f.length === 0) return undefined;
  const shown = f.slice(0, Math.max(1, max)).map((x) => `${x.rule} ${x.file}`.trim());
  const more = f.length - shown.length;
  return `lint: ${shown.join("; ")}${more > 0 ? ` (+${more})` : ""}`;
}
