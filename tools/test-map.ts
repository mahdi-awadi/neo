// The quick test check (ADR-0194): a recorded map says which lines each test file runs; a change runs the tests that run
// its lines. What the map cannot see is found through the code that names the file. What nobody can tell is the complete
// check. It is for work in progress: the complete check (tools/test-shards.ts) stays the gate before a merge.
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { listTests, runShards, type ShardCfg } from "./test-shards";

const VERSION = 1;
/** These change how every test runs or what it loads. */
const EVERYTHING = /(^|\/)(package\.json|bun\.lock|tsconfig[^/]*\.json|bunfig\.toml)$|^tests\/shards\.json$/;
const PROSE = /\.md$/;
/** Files that can name another file of the repo. */
const READABLE = /\.(tsx?|mjs|js|sh|html|css|json|ya?ml)$/;
const MAX_READ_BYTES = 2_000_000;

export interface TestRecord {
  /** The commit whose line numbers `lines` uses. */
  at: string;
  /** For each source file the lines that ran, as from, to, from, to. */
  lines: Record<string, number[]>;
}
export interface TestMap {
  version: number;
  tests: Record<string, TestRecord>;
}
export type Choice = { full: string } | { tests: string[]; why: string[] };

const git = (root: string, ...args: string[]): string => {
  const r = Bun.spawnSync(["git", "--no-pager", "-c", "core.quotePath=false", ...args], { cwd: root, stdin: "ignore" });
  if (!r.success) throw new Error(`git ${args[0]}: ${r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout.toString();
};

/** In the shared Git folder: untracked, and the same file for every worktree. */
export const mapPath = (root: string): string => join(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "neo-test-map.json.gz");

export function readMap(root: string): TestMap | undefined {
  try {
    const map = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(readFileSync(mapPath(root))))) as TestMap;
    return map?.version === VERSION && typeof map.tests === "object" ? map : undefined;
  } catch {
    return undefined; // no map, or one that cannot be read: the caller runs everything
  }
}

/** A line that changes nothing when it changes: blank, a comment or a type import. */
const INERT = /^\s*(\/\/.*|\/?\*(\s.*|\*.*|\/.*)?|import type .*)?$/;

/** For each part of a `git diff -U0`, the lines of the old side that it changes. An insertion counts as both lines around it. */
export function parseHunks(diff: string, code: boolean): number[][] {
  return diff.split(/^(?=@@ -)/m).flatMap((part) => {
    const m = /^@@ -(\d+)(?:,(\d+))? \+/.exec(part);
    if (!m) return [];
    if (code && part.split("\n").slice(1).every((l) => !/^[-+]/.test(l) || INERT.test(l.slice(1)))) return [];
    const from = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    return [n === 0 ? [from, from + 1] : Array.from({ length: n }, (_, i) => from + i)];
  });
}

const has = (ranges: number[], line: number): boolean => {
  for (let i = 0; i < ranges.length; i += 2) if (line >= ranges[i]! && line <= ranges[i + 1]!) return true;
  return false;
};
const size = (ranges: number[]): number => ranges.reduce((n, v, i) => n + (i % 2 ? v + 1 : -v), 0);

interface Link {
  from: string;
  line: number;
  kind: "import" | "name";
}

/** Who imports or names each file. A name is any path or file name in code that is not a comment. */
function findLinks(root: string, files: string[]): Map<string, Link[]> {
  const known = new Set(files);
  const byName = Map.groupBy(files, (f) => basename(f));
  const links = new Map<string, Link[]>();
  for (const from of files) {
    if (!READABLE.test(from) || !existsSync(join(root, from)) || statSync(join(root, from)).size > MAX_READ_BYTES) continue;
    const dir = dirname(from);
    const code = /\.(tsx?|mjs|js)$/.test(from);
    for (const [i, text] of readFileSync(join(root, from), "utf8").split("\n").entries()) {
      if (code && /^\s*(\/\/|\*|\/\*)/.test(text)) continue;
      const add = (to: string, kind: Link["kind"]) => to !== from && (links.get(to) ?? links.set(to, []).get(to)!).push({ from, line: i + 1, kind });
      if (code) {
        for (const [, spec] of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)) {
          const path = normalize(join(dir, spec!));
          const to = spec!.startsWith(".") ? [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find((p) => known.has(p)) : undefined;
          if (to) add(to, "import");
        }
      }
      const rest = code ? text.replace(/(?:\bfrom|\bimport)\s*\(?\s*["'][^"']+["']/g, "") : text;
      for (const [token] of rest.matchAll(/[\w@.-]*(?:\/[\w@.-]+)*\.[A-Za-z]\w*/g)) {
        const path = token.replace(/^\/+/, "");
        const exact = [normalize(join(dir, path)), normalize(path)].find((p) => known.has(p));
        if (exact) add(exact, "name");
        // A bare name, or a path behind a variable such as `$KIT/lib.sh`: a file of that name below the same folder.
        else for (const f of byName.get(basename(path)) ?? []) if (f.startsWith(dir === "." ? "" : `${dir}/`) && f.endsWith(`/${path}`)) add(f, "name");
      }
    }
  }
  return links;
}

/** The test files for the difference between the recorded commits and the files as they are now. */
export function chooseTests(root: string): Choice {
  const map = readMap(root);
  if (!map) return { full: "there is no recorded map (bun tools/test-shards.ts --record)" };
  const now = listTests(root);
  const chosen = new Map<string, { score: number; why: string }>();
  const add = (test: string, score: number, why: string): void => {
    if (now.includes(test) && !((chosen.get(test)?.score ?? -1) >= score)) chosen.set(test, { score, why });
  };
  const records = Object.entries(map.tests);
  const recorded = new Set(Object.keys(map.tests));
  for (const t of now) if (!recorded.has(t)) add(t, Infinity, "no record");

  const untracked = git(root, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean);
  let links: Map<string, Link[]> | undefined;
  const linksTo = (f: string): Link[] => (links ??= findLinks(root, [...new Set([...git(root, "ls-files", "-z").split("\0").filter(Boolean), ...untracked])])).get(f) ?? [];

  for (const [at, group] of Map.groupBy(records, ([, r]) => r.at)) {
    let changed: string[];
    try {
      changed = [...new Set([...git(root, "diff", "--name-only", "-z", "--no-renames", at, "--").split("\0").filter(Boolean), ...untracked])];
    } catch {
      for (const [t] of group) add(t, Infinity, "its recorded commit is gone");
      continue;
    }
    const uses = (file: string) => group.filter(([, r]) => r.lines[file]);
    /** The tests that run a changed line. A part that no test runs (a type, an import) stands for the lines next to it. */
    const running = (file: string, hunks: number[][], why: string): void => {
      const users = uses(file);
      const marks = users.flatMap(([, r]) => r.lines[file]!);
      // What every one of them runs is the loading of the file. A line in it is no sign that a test uses the file, so such
      // a line runs the tests that run more than that. It can miss a test that uses only a constant: see ADR-0194.
      const least = Math.min(...users.map(([, r]) => size(r.lines[file]!)));
      const real = users.filter(([, r]) => size(r.lines[file]!) > least);
      for (const hunk of hunks) {
        const ran = hunk.filter((l) => users.some(([, r]) => has(r.lines[file]!, l)));
        const near = ran.length ? ran : [Math.max(...marks.filter((m) => m < hunk[0]!)), Math.min(...marks.filter((m) => m > hunk.at(-1)!))];
        for (const l of near) {
          const hit = users.filter(([, r]) => has(r.lines[file]!, l));
          for (const [t, r] of hit.length === users.length && real.length ? real : hit) add(t, size(r.lines[file]!), why);
        }
      }
    };
    /** Tests reached through the code that names `file`. False: nothing names it. */
    const seen = new Set<string>();
    const through = (file: string, why: string): boolean => {
      if (seen.has(file)) return true;
      seen.add(file);
      let found = false;
      for (const l of linksTo(file)) {
        if (now.includes(l.from)) add(l.from, 0, why), (found = true);
        else if (PROSE.test(file)) continue; // code that names a document mostly means the one of another project
        else if (uses(l.from).length) {
          found = true;
          if (l.kind === "import") for (const [t, r] of uses(l.from)) add(t, size(r.lines[l.from]!), why);
          else running(l.from, [[l.line]], why);
        } else if (through(l.from, why)) found = true;
      }
      return found;
    };
    /** Programs that a test starts by name have no lines in the map: follow the imports up to a file that a test names. */
    const started = (file: string, why: string, up = new Set<string>()): void => {
      if (up.has(file)) return;
      up.add(file);
      for (const l of linksTo(file)) {
        if (l.kind === "import" && !now.includes(l.from)) started(l.from, why, up);
        else if (l.kind === "name" && now.includes(l.from) && /\.(tsx?|mjs|js|sh)$/.test(file)) add(l.from, 0, why);
      }
    };
    for (const file of changed) {
      if (EVERYTHING.test(file)) return { full: `${file} changed` };
      if (now.includes(file)) {
        add(file, Infinity, "changed");
        continue;
      }
      if (uses(file).length) {
        running(file, untracked.includes(file) ? [[1]] : parseHunks(git(root, "diff", "-U0", "--no-renames", "--no-ext-diff", at, "--", file), /\.(tsx?|mjs|js)$/.test(file)), file);
        started(file, file);
      } else if (file.startsWith("tests/") && /\.test\.tsx?$/.test(file)) continue; // a deleted test
      else {
        const known = through(file, file);
        started(file, file);
        if (!known && !PROSE.test(file)) return { full: `${file} changed, and no test or code names it` };
      }
    }
  }
  const order = [...chosen].sort(([a, x], [b, y]) => (x.score === y.score ? a.localeCompare(b) : y.score > x.score ? 1 : -1));
  return { tests: order.map(([t]) => t), why: order.map(([, c]) => c.why) };
}

/** Lines that ran, by file, from Bun's coverage report. Bun 1.3 counts characters, not runs: a 1 is the end of a function
 *  that did not run. tests/test-map.test.ts fails when a Bun version counts in another way. */
function readCoverage(path: string): Record<string, number[]> | undefined {
  if (!existsSync(path)) return undefined;
  const lines: Record<string, number[]> = {};
  let file = "";
  let last = 0;
  for (const l of readFileSync(path, "utf8").split("\n")) {
    if (l.startsWith("SF:")) (file = l.slice(3)), (last = 0);
    else if (l.startsWith("DA:") && !file.startsWith("..") && !file.startsWith("/")) {
      const [n, hits] = l.slice(3).split(",").map(Number) as [number, number];
      if (!(hits > 1)) continue;
      const r = (lines[file] ??= []);
      if (r.length && n === last + 1) r[r.length - 1] = n;
      else r.push(n, n);
      last = n;
    }
  }
  return lines;
}

/** Measures the tests that the change since the last record touches (all of them the first time). Each one runs alone. */
export async function recordMap(o: { root: string; cfg: ShardCfg; signal?: AbortSignal; out: (line: string) => void }): Promise<number> {
  if (git(o.root, "status", "--porcelain").trim()) {
    o.out("record: commit your changes first, the recorded lines belong to a commit");
    return 1;
  }
  const at = git(o.root, "rev-parse", "HEAD").trim();
  const all = listTests(o.root);
  const choice = chooseTests(o.root);
  const files = "full" in choice ? all : choice.tests;
  const old = "full" in choice ? {} : (readMap(o.root)?.tests ?? {});
  const tests: Record<string, TestRecord> = Object.fromEntries(Object.entries(old).filter(([t]) => all.includes(t) && !files.includes(t)));
  const dir = mkdtempSync(join(tmpdir(), "neo-test-map-"));
  try {
    if (files.length) {
      await runShards({
        ...o, files, batch: 1, rerun: false,
        args: (name) => ["--coverage", "--coverage-reporter=lcov", `--coverage-dir=${join(dir, name)}`],
        onBatch: (name, [test], exit) => {
          const lines = exit === 0 ? readCoverage(join(dir, name, "lcov.info")) : undefined;
          if (lines) tests[test!] = { at, lines };
          rmSync(join(dir, name), { recursive: true, force: true });
        },
      });
    }
    if (o.signal?.aborted) return 1;
    if (git(o.root, "rev-parse", "HEAD").trim() !== at || git(o.root, "status", "--porcelain").trim()) {
      o.out("record: the files changed while the tests ran, nothing is saved");
      return 1;
    }
    const path = mapPath(o.root);
    const part = `${path}.${process.pid}`;
    writeFileSync(part, Bun.gzipSync(new TextEncoder().encode(JSON.stringify({ version: VERSION, tests } satisfies TestMap))));
    renameSync(part, path);
    o.out(`record: ${files.length} test files measured, ${Object.keys(tests).length} of ${all.length} in the map; the others run each time`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
