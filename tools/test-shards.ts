// The required test check (GitHub #18): run every file under tests/ in small `bun test` batches, a few at a time, then prove from
// Bun's JUnit reports that each file ran once. `bun test` alone cannot prove it: a test that calls `process.exit(0)` ends
// the run with exit 0, and a file with no tests is silent. Any doubt is exit 1. Settings: tests/shards.json.
//   bun tools/test-shards.ts            the complete check
//   bun tools/test-shards.ts --quick    only the tests that use the changed lines (tools/test-map.ts)
//   bun tools/test-shards.ts --record   measure which lines each test uses, for --quick
import { Glob } from "bun";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_RUN_COMMAND_CFG, runCommand, setRunCommandCfg } from "../src/engine/run-command";

const CFG_PATH = "tests/shards.json";
/** The names Bun takes for test files (bunfig.toml sets the root to tests/). */
const TEST_FILE = /[._](test|spec)\.[mc]?[jt]sx?$/i;
const MAX_LANES = 16;
/** Small enough that the lanes end together, large enough that starting Bun costs little. */
const BATCH_FILES = 32;
const TEST_TIMEOUT_MS = 30_000;
const SLOWEST = 10;
/** The engine keeps the first 200,000 characters of a check: the names go first, then the end of each failed batch. */
const MAX_BATCH_OUTPUT = 20_000_000;
const SHOWN_OUTPUT = 40_000;
/** The exit code that `flock` gives when another process has the lock. */
const LOCK_TAKEN = 75;
/** Shorter than the engine's own grace, so a stopped check has killed its batches before the engine kills it. */
const KILL_GRACE_MS = 2_000;
/** Small batches, so that the tests most likely to fail report first. */
const QUICK_BATCH_FILES = 8;
const SHOWN_CHOICES = 20;

export interface ShardCfg {
  /** Batches that run at the same time. */
  lanes: number;
  /** Globs of files that get a process of their own, the longest first. In a shared process each browser test starts one
   *  more Bun and one more browser (tests/browser-process.ts). One lane always stays free of them while other files wait. */
  alone: string[];
  /** Temp files go to `dir` (a memory file system) when it and the host both have `freeMb` free, else to the disk. */
  memoryTmp?: { dir: string; freeMb: number };
}

export function readShardCfg(text: string): ShardCfg {
  let c: { lanes?: unknown; alone?: unknown; memoryTmp?: { dir?: unknown; freeMb?: unknown } } | null = null;
  try {
    c = JSON.parse(text);
  } catch {
    // reported below
  }
  const n = c?.lanes;
  const alone = c?.alone;
  const m = c?.memoryTmp;
  const memoryOk = m === undefined || (typeof m?.dir === "string" && m.dir.startsWith("/") && typeof m.freeMb === "number" && m.freeMb >= 0);
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_LANES || !Array.isArray(alone) || !alone.every((g) => typeof g === "string") || !memoryOk) {
    throw new Error(`${CFG_PATH}: needs "lanes" (1 to ${MAX_LANES}) and "alone" (a list of globs); "memoryTmp" is optional ("dir": an absolute path, "freeMb": a number)`);
  }
  return { lanes: n, alone, ...(m ? { memoryTmp: { dir: m.dir as string, freeMb: m.freeMb as number } } : {}) };
}

/** The real paths, because Bun reports a linked file under its real path. */
export function listTests(root: string): string[] {
  const base = realpathSync(root);
  const found = [...new Glob("tests/**/*").scanSync({ cwd: root, dot: true, followSymlinks: true })].filter((f) => TEST_FILE.test(f) && !f.split("/").includes("node_modules"));
  return [...new Set(found.map((f) => relative(base, realpathSync(join(root, f)))))].sort();
}

/** The batches: first one for each file that runs alone, in the order of `alone`, then the others in groups of `size`. */
export function splitTests(files: string[], alone: string[], size: number): string[][] {
  const own = [...new Set(alone.map((g) => new Glob(g)).flatMap((g) => files.filter((f) => g.match(f))))];
  const rest = files.filter((f) => !own.includes(f));
  const batches = own.map((f) => [f]);
  for (let i = 0; i < rest.length; i += size) batches.push(rest.slice(i, i + size));
  return batches;
}

const TMP_PREFIX = "neo-test-shards-";

/** The folder for everything this run writes. Memory is not cleaned by the host's /tmp rule, so a run first removes what a killed run left. */
function makeTmp(cfg: ShardCfg, out: (line: string) => void): string {
  const name = `${TMP_PREFIX}${process.pid}-`;
  const m = cfg.memoryTmp;
  if (!m) return mkdtempSync(join(tmpdir(), name));
  try {
    for (const d of readdirSync(m.dir)) {
      const pid = d.startsWith(TMP_PREFIX) ? /^(\d+)-/.exec(d.slice(TMP_PREFIX.length))?.[1] : undefined;
      if (pid && !existsSync(`/proc/${pid}`)) rmSync(join(m.dir, d), { recursive: true, force: true });
    }
    const fs = statfsSync(m.dir);
    const host = Number(/^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024;
    const free = Math.floor(Math.min((fs.bavail * fs.bsize) / 2 ** 20, host));
    if (free >= m.freeMb) return mkdtempSync(join(m.dir, name));
    out(`temp files go on disk: ${m.dir} has ${free} MB of memory free, ${m.freeMb} MB is the limit`);
  } catch (e) {
    out(`temp files go on disk: ${e instanceof Error ? e.message : e}`);
  }
  return mkdtempSync(join(tmpdir(), name));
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

/** `reports`: one JUnit text per batch, undefined when the batch wrote none. */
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

export interface RunOptions {
  root: string;
  cfg: ShardCfg;
  /** The files to run, the most important first. Default: every test file. */
  files?: string[];
  batch?: number;
  signal?: AbortSignal;
  out: (line: string) => void;
  /** More arguments for the Bun process of a batch. */
  args?: (batch: string) => string[];
  onBatch?: (batch: string, files: string[], exit: number | null | undefined) => void;
  /** Run a failed file again to help find the cause. Default: yes. */
  rerun?: boolean;
  /** Start no more batches after a failed one. */
  failFast?: boolean;
}

/** Returns the exit code: 0 only when each test file ran once and every batch passed. */
export async function runShards(o: RunOptions): Promise<number> {
  const files = o.files ?? listTests(o.root);
  if (files.length === 0) {
    o.out("tests: no test files found");
    return 1;
  }
  const tmp = makeTmp(o.cfg, o.out);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)), TMPDIR: tmp };
  const bunTest = async (name: string, list: string[]) => {
    const xml = join(tmp, `${name}.xml`);
    // A batch is its own process group. setpriv ends it also when this process is killed and cannot stop it.
    const cmd = [...(Bun.which("setpriv") ? ["setpriv", "--pdeathsig", "KILL", "--"] : []), process.execPath, "test", "--timeout", String(TEST_TIMEOUT_MS), "--only-failures", "--reporter=junit", `--reporter-outfile=${xml}`, ...(o.args?.(name) ?? []), ...list.map((f) => `./${f}`)];
    const r = await runCommand(cmd, { cwd: o.root, timeoutMs: 0, maxOutputChars: MAX_BATCH_OUTPUT, env, ...(o.signal ? { signal: o.signal } : {}) });
    let report: string | undefined;
    try {
      report = readFileSync(xml, "utf8");
    } catch {
      // the process ended before Bun wrote it; the coverage check names its files
    }
    return { ...r, report };
  };
  try {
    const batches = splitTests(files, o.cfg.alone, o.batch ?? BATCH_FILES);
    const alone = o.cfg.alone.map((g) => new Glob(g));
    const isAlone = (b: string[]) => alone.some((g) => g.match(b[0]!));
    const runs: Array<Awaited<ReturnType<typeof bunTest>>> = [];
    const long = batches.flatMap((b, i) => (isAlone(b) ? [i] : []));
    const short = batches.flatMap((b, i) => (isAlone(b) ? [] : [i]));
    let longNow = 0;
    let broken = false;
    const lane = async (): Promise<void> => {
      while ((long.length || short.length) && !o.signal?.aborted && !(broken && o.failFast)) {
        const isLong = long.length > 0 && (short.length === 0 || longNow < Math.max(1, o.cfg.lanes - 1));
        const i = (isLong ? long : short).shift()!;
        longNow += Number(isLong);
        const r = (runs[i] = await bunTest(String(i + 1), batches[i]!));
        longNow -= Number(isLong);
        broken ||= r.exit !== 0;
        o.onBatch?.(String(i + 1), batches[i]!, r.exit);
        o.out(`batch ${i + 1}/${batches.length}: ${batches[i]!.length} files, ${(r.durationMs / 1000).toFixed(1)}s, exit ${r.exit ?? r.spawnError ?? "stopped"}`);
      }
    };
    await Promise.all(Array.from({ length: o.cfg.lanes }, lane));
    if (o.signal?.aborted) {
      o.out("tests: stopped");
      return 1;
    }
    const done = runs.filter(Boolean); // with `failFast` some batches never started
    const reports = done.map((r) => r.report);
    const c = checkCoverage(files, reports);
    const names = (): void => {
      if (c.failed.length) o.out(`failed: ${c.failed.join(", ")}`);
      if (c.missing.length) o.out(`no result: ${c.missing.join(", ")}`);
      if (c.repeated.length) o.out(`ran more than once: ${c.repeated.join(", ")}`);
      if (c.unexpected.length) o.out(`not in the list of test files: ${c.unexpected.join(", ")}`);
    };
    const show = (r: { stdout: string; stderr: string }): void => o.out(`${r.stdout}\n${r.stderr}`.trim().slice(-SHOWN_OUTPUT));
    names();
    o.out(`slowest: ${slowest(reports).join(", ")}`);
    // The second run only helps to find the cause. It never changes the result.
    for (const f of o.rerun === false ? [] : c.failed) {
      const again = await bunTest("again", [f]);
      if (again.exit !== 0) show(again);
      o.out(`${f}: ${again.exit === 0 ? "passed alone: check for shared state or load" : "failed again alone"}`);
    }
    for (const r of done) if (r.exit !== 0) show(r);
    names();
    o.out(`tests: ${files.length} files, ${files.length - c.missing.length} ran, ${c.failed.length} failed`);
    return done.length === batches.length && done.every((r) => r.exit === 0) && Object.values(c).every((l) => l.length === 0) ? 0 : 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** One heavy check at a time on this host (#20), with the lock, settings and words of `sec_heavy_lock` in
 *  tools/security/lib.sh. Resolves when this check may run, with the release. `flock` keeps the lock while its child reads our pipe, so
 *  the lock ends with this process, also when it is killed. */
async function takeHeavyLock(signal: AbortSignal, out: (line: string) => void): Promise<() => void> {
  const env = process.env;
  if (env.NEO_HEAVY_HELD === "1") return () => {};
  const wait = /^\d{1,7}$/.test(env.NEO_HEAVY_WAIT_SEC ?? "") ? env.NEO_HEAVY_WAIT_SEC! : "3600";
  let release = (): void => {};
  const take = async (...how: string[]): Promise<boolean> => {
    if (signal.aborted) return false;
    const p = Bun.spawn(["flock", "-E", String(LOCK_TAKEN), ...how, env.NEO_HEAVY_LOCK || "/tmp/neo-heavy-check.lock", "sh", "-c", "echo held; exec cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const stop = () => p.kill();
    signal.addEventListener("abort", stop, { once: true });
    const { done } = await p.stdout.getReader().read();
    signal.removeEventListener("abort", stop);
    if (!done) {
      release = () => void p.stdin.end();
      return true;
    }
    if ((await p.exited) !== LOCK_TAKEN && !signal.aborted) throw new Error("flock failed");
    return false;
  };
  try {
    if (!(await take("-n"))) {
      out(`waiting for another heavy check on this host (up to ${wait}s)`);
      if (!(await take("-w", wait))) {
        if (!signal.aborted) out(`another heavy check is still running after ${wait}s, running anyway`);
      }
    }
    env.NEO_HEAVY_HELD = "1"; // nothing inside this check waits (again)
  } catch {
    out("heavy check lock not available, running without it");
  }
  return release;
}

if (import.meta.main) {
  setRunCommandCfg({ ...DEFAULT_RUN_COMMAND_CFG, killGraceMs: KILL_GRACE_MS });
  const stop = new AbortController();
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => stop.abort());
  const root = process.cwd();
  const run = { root, cfg: readShardCfg(readFileSync(join(root, CFG_PATH), "utf8")), signal: stop.signal, out: console.log };
  const mode = process.argv[2];
  if (mode !== undefined && mode !== "--quick" && mode !== "--record") throw new Error(`unknown option ${mode}: use --quick, --record or nothing`);
  const { chooseTests, recordMap } = await import("./test-map");
  const choice = mode === "--quick" ? chooseTests(root) : undefined;
  if (choice && "tests" in choice) {
    // Small work, like the quick scan: it does not wait for a heavy check.
    console.log(`quick check: ${choice.tests.length} of ${listTests(root).length} test files use the change`);
    for (const [i, t] of choice.tests.slice(0, SHOWN_CHOICES).entries()) console.log(`  ${t} (${choice.why[i]})`);
    if (choice.tests.length > SHOWN_CHOICES) console.log(`  and ${choice.tests.length - SHOWN_CHOICES} more`);
    const batch = Math.min(QUICK_BATCH_FILES, Math.ceil(choice.tests.length / run.cfg.lanes));
    process.exitCode = choice.tests.length ? await runShards({ ...run, files: choice.tests, batch, rerun: false, failFast: true }) : 0;
    console.log("this is not the complete check: run bun tools/test-shards.ts before a merge");
  } else {
    if (choice) console.log(`quick check: running every test, because ${choice.full}`);
    const release = await takeHeavyLock(stop.signal, console.log);
    process.exitCode = mode === "--record" ? await recordMap(run) : await runShards(run);
    release();
  }
}
