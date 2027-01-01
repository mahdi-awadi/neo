// The required test check (GitHub #18): run every file under tests/ in parallel `bun test` processes, then prove from
// Bun's JUnit reports that each file ran once. `bun test` alone cannot prove it: a test that calls `process.exit(0)` ends
// the run with exit 0, and a file with no tests is silent. Any doubt is exit 1. Settings: tests/shards.json.
//   bun tools/test-shards.ts
import { Glob } from "bun";

const CFG_PATH = "tests/shards.json";
/** The names Bun takes for test files (bunfig.toml sets the root to tests/). */
const TEST_FILES = new Glob("tests/**/*{.,_}{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");
const MAX_SHARDS = 16;

export interface ShardCfg {
  shards: number;
  /** Globs of files that share one shard, so they never run beside each other (browser suites). */
  together: string[];
}

export function readShardCfg(text: string): ShardCfg {
  let c: { shards?: unknown; together?: unknown } | null = null;
  try {
    c = JSON.parse(text);
  } catch {
    // reported below
  }
  const n = c?.shards;
  const together = c?.together;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_SHARDS || !Array.isArray(together) || !together.every((g) => typeof g === "string")) {
    throw new Error(`${CFG_PATH}: needs "shards" (1 to ${MAX_SHARDS}) and "together" (a list of globs)`);
  }
  return { shards: n, together };
}

export function listTests(root: string): string[] {
  return [...TEST_FILES.scanSync({ cwd: root })].filter((f) => !f.split("/").includes("node_modules")).sort();
}

export function splitTests(files: string[], cfg: ShardCfg): string[][] {
  if (cfg.shards === 1) return files.length ? [files] : [];
  const globs = cfg.together.map((g) => new Glob(g));
  const together = files.filter((f) => globs.some((g) => g.match(f)));
  const rest = files.filter((f) => !together.includes(f));
  const lanes = cfg.shards - (together.length ? 1 : 0);
  const shards = Array.from({ length: lanes }, (_, lane) => rest.filter((_f, i) => i % lanes === lane));
  return [together, ...shards].filter((s) => s.length > 0);
}

export interface Coverage {
  /** No test of the file was reported: it did not run, did not load or holds no test. */
  missing: string[];
  repeated: string[];
  unexpected: string[];
  failed: string[];
}

const attr = (tag: string, name: string): string => {
  const v = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
  return v.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]!);
};

/** `reports`: one JUnit text per shard, undefined when the shard wrote none. */
export function checkCoverage(expected: string[], reports: Array<string | undefined>): Coverage {
  const runs = new Map<string, number>();
  const failed = new Set<string>();
  for (const xml of reports) {
    const ran = new Set<string>(); // a `describe` is a nested suite of the same file
    for (const [tag] of (xml ?? "").matchAll(/<testsuite\s[^>]*>/g)) {
      const file = attr(tag, "file");
      if (Number(attr(tag, "tests")) > 0) ran.add(file);
      if (Number(attr(tag, "failures")) > 0) failed.add(file);
    }
    for (const f of ran) runs.set(f, (runs.get(f) ?? 0) + 1);
  }
  const known = new Set(expected);
  return {
    missing: expected.filter((f) => !runs.has(f)),
    repeated: [...runs].filter(([, n]) => n > 1).map(([f]) => f),
    unexpected: [...runs.keys()].filter((f) => !known.has(f)),
    failed: [...failed],
  };
}
