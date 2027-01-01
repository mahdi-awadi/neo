// The required test check (GitHub #18): run every file under tests/ in parallel `bun test` processes, then prove from
// Bun's JUnit reports that each file ran once. `bun test` alone cannot prove it: a test that calls `process.exit(0)` ends
// the run with exit 0, and a file with no tests is silent. Any doubt is exit 1. Settings: tests/shards.json.
//   bun tools/test-shards.ts
import { Glob } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RUN_COMMAND_CFG, runCommand, setRunCommandCfg } from "../src/engine/run-command";

const CFG_PATH = "tests/shards.json";
/** The names Bun takes for test files (bunfig.toml sets the root to tests/). */
const TEST_FILES = new Glob("tests/**/*{.,_}{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");
const MAX_SHARDS = 16;
const TEST_TIMEOUT_MS = 30_000;
const SLOWEST = 10;
/** Shorter than the engine's own grace, so a stopped check has killed its shards before the engine kills it. */
const KILL_GRACE_MS = 2_000;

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

/** The slowest files by the time in the reports, e.g. "12.3s tests/a.test.ts". */
function slowest(reports: Array<string | undefined>): string[] {
  const time = new Map<string, number>();
  for (const xml of reports) {
    for (const [tag] of (xml ?? "").matchAll(/<testsuite\s[^>]*>/g)) {
      const file = attr(tag, "file");
      time.set(file, Math.max(time.get(file) ?? 0, Number(attr(tag, "time")) || 0));
    }
  }
  return [...time].sort((a, b) => b[1] - a[1]).slice(0, SLOWEST).map(([f, s]) => `${s.toFixed(1)}s ${f}`);
}

/** Returns the exit code: 0 only when each test file ran once and every shard passed. */
export async function runShards(o: { root: string; cfg: ShardCfg; signal?: AbortSignal; out: (line: string) => void }): Promise<number> {
  const files = listTests(o.root);
  if (files.length === 0) {
    o.out("tests: no test files found");
    return 1;
  }
  const tmp = mkdtempSync(join(tmpdir(), "neo-test-shards-"));
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  const bunTest = async (name: string, list: string[]) => {
    const xml = join(tmp, `${name}.xml`);
    const cmd = [process.execPath, "test", "--timeout", String(TEST_TIMEOUT_MS), "--only-failures", "--reporter=junit", `--reporter-outfile=${xml}`, ...list.map((f) => `./${f}`)];
    const r = await runCommand(cmd, { cwd: o.root, timeoutMs: 0, env, ...(o.signal ? { signal: o.signal } : {}) });
    let report: string | undefined;
    try {
      report = readFileSync(xml, "utf8");
    } catch {
      // the process ended before Bun wrote it; the coverage check names its files
    }
    return { ...r, report };
  };
  try {
    const shards = splitTests(files, o.cfg);
    const runs = await Promise.all(shards.map(async (list, i) => {
      const r = await bunTest(String(i + 1), list);
      o.out(`shard ${i + 1}/${shards.length}: ${list.length} files, ${(r.durationMs / 1000).toFixed(1)}s, exit ${r.exit ?? r.spawnError ?? "stopped"}`);
      return r;
    }));
    if (o.signal?.aborted) {
      o.out("tests: stopped");
      return 1;
    }
    const reports = runs.map((r) => r.report);
    const c = checkCoverage(files, reports);
    o.out(`slowest: ${slowest(reports).join(", ")}`);
    for (const r of runs) if (r.exit !== 0) o.out(`${r.stdout}\n${r.stderr}`.trim());
    // The second run only helps to find the cause. It never changes the result.
    for (const f of c.failed) {
      const again = await bunTest("again", [f]);
      o.out(`${f}: ${again.exit === 0 ? "passed alone: check for shared state or load" : "failed again alone"}`);
    }
    if (c.missing.length) o.out(`no result: ${c.missing.join(", ")}`);
    if (c.repeated.length) o.out(`ran more than once: ${c.repeated.join(", ")}`);
    if (c.unexpected.length) o.out(`not in the list of test files: ${c.unexpected.join(", ")}`);
    o.out(`tests: ${files.length} files, ${files.length - c.missing.length} ran, ${c.failed.length} failed`);
    return runs.every((r) => r.exit === 0) && Object.values(c).every((l) => l.length === 0) ? 0 : 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  setRunCommandCfg({ ...DEFAULT_RUN_COMMAND_CFG, killGraceMs: KILL_GRACE_MS });
  const stop = new AbortController();
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => stop.abort());
  const root = process.cwd();
  process.exitCode = await runShards({ root, cfg: readShardCfg(readFileSync(join(root, CFG_PATH), "utf8")), signal: stop.signal, out: console.log });
}
