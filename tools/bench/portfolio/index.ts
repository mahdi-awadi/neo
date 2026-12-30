// Run from the repository root with Bun. Each arm has a frozen source tree, a private temporary
// home and a fresh process. The wrappers are identical, even when the baseline predates this tool.
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { compare, fixture, fixtureMode, percentiles, score } from "./trace";
import type { exercise } from "./worker";

const baseline = "073dcf6e1175293c58f644ad195c5ae1fb7065bc";
const runner = "tools/bench/portfolio";
const root = resolve(import.meta.dir, "../../..");
type Arm = "original" | "candidate";
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function run(cmd: string[], cwd = root, home?: string, stdin?: Buffer) {
  const r = Bun.spawnSync(cmd, {
    cwd, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    ...(home ? { env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: home, GIT_ALLOW_PROTOCOL: "" } } : {}),
  });
  if (!r.success) throw Error(`${cmd[0]} failed (${r.exitCode}): ${r.stderr.toString().slice(-1200)}`);
  return r.stdout;
}

function snapshot(dir: string, arm: Arm) {
  mkdirSync(dir);
  const paths = ["src", "tools", "package.json", "bun.lock"];
  if (arm === "original") {
    const archive = run(["git", "archive", baseline, "--", ...paths]);
    run(["tar", "-xf", "-"], dir, undefined, archive);
  } else {
    const files = run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths]);
    for (const f of files.toString().split("\0")) {
      if (!f || f.startsWith(runner + "/")) continue;
      const from = join(root, f);
      if (!lstatSync(from, { throwIfNoEntry: false })?.isFile()) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      copyFileSync(from, join(dir, f));
    }
  }
  const sha256 = createHash("sha256");
  for (const f of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
    if (lstatSync(join(dir, f)).isFile()) sha256.update(f + "\0" + hash(readFileSync(join(dir, f))));
  }
  cpSync(join(root, runner), join(dir, runner), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  return { revision: arm === "original" ? baseline : run(["git", "rev-parse", "HEAD"]).toString().trim() + " + working tree", sha256: sha256.digest("hex") };
}

type Run = Awaited<ReturnType<typeof exercise>> & { input: ReturnType<typeof fixture>; projects: number; seed: number };
function summarize(runs: Run[]) {
  const facts = runs.map(r => score(r.events));
  const total = (key: "missing" | "duplicates" | "unstarted" | "jobs" | "violations" | "approvalMs") => facts.reduce((sum, f) => sum + f[key], 0);
  return {
    jobs: total("jobs"), missing: total("missing"), unstarted: total("unstarted"), duplicates: total("duplicates"),
    violations: total("violations"), starved: facts.flatMap(f => f.starved),
    readyMs: percentiles(facts.flatMap(f => f.samples.ready)), backlogMs: percentiles(facts.flatMap(f => f.samples.backlog)),
    approvalMs: total("approvalMs"), elapsedMs: runs.reduce((sum, r) => sum + r.elapsedMs, 0),
    cpuMs: runs.reduce((sum, r) => sum + r.cpuMs, 0), peakRssKiB: Math.max(...runs.map(r => r.peakRssKiB)),
    peakWorkers: Math.max(...runs.map(r => r.peakWorkers)),
  };
}

function benchmark(tmp: string, out: string, mode: ReturnType<typeof fixtureMode>) {
  const arms: Arm[] = ["original", "candidate"];
  const versions = arms.map(arm => ({ arm, ...snapshot(join(tmp, arm), arm) }));
  const harness = Object.fromEntries(["index.ts", "trace.ts", "worker.ts", "git-fixture.ts"].map(f => [f, hash(readFileSync(join(root, runner, f)))]));
  const host = { platform: platform(), os: release(), arch: arch(), cpu: cpus()[0]?.model, bun: Bun.version,
    git: run(["git", "--version"]).toString().trim(), lock: hash(readFileSync(join(root, "bun.lock"))) };
  const traces = [];
  const comparisons = [];
  for (const projects of [1, 3, 10]) {
    const results: Record<Arm, Run[]> = { original: [], candidate: [] };
    for (const seed of [1, 2, 3, 4, 5]) {
      const input = JSON.stringify(fixture(projects, seed));
      for (const arm of (seed % 2 ? arms : [...arms].reverse())) {
        const home = mkdtempSync(join(tmp, "home-"));
        const result = run([process.execPath, "--no-env-file", runner + "/worker.ts", String(projects), String(seed), mode], join(tmp, arm), home);
        const sample: Run = JSON.parse(result.toString().trim().split("\n").at(-1)!);
        if (sample.mode !== mode || sample.projects !== projects || sample.seed !== seed ||
          sample.cleanLocalRepos !== (mode === "git" ? projects : 0) || sample.admitted !== sample.input.length ||
          JSON.stringify(sample.input) !== input || sample.events.length !== sample.input.length) throw Error("unmatched trace");
        const file = `${projects}-${seed}-${arm}.json`;
        const raw = JSON.stringify(sample) + "\n";
        writeFileSync(join(out, file), raw);
        results[arm].push(sample);
        const { samples, ...facts } = score(sample.events);
        traces.push({ file, sha256: hash(raw), inputSha256: hash(input), ...facts });
      }
    }
    const original = summarize(results.original), candidate = summarize(results.candidate);
    const decision = compare(original, candidate);
    comparisons.push({ projects, original, candidate, ...decision });
    console.log(`${projects} projects · p90 ${original.readyMs.p90} → ${candidate.readyMs.p90} ms · ratio ${decision.ratio}`);
  }
  const complete = comparisons.every(c => [c.original, c.candidate].every(r =>
    !r.duplicates && !r.missing && !r.starved.length && !r.violations && r.peakWorkers <= 10 && r.approvalMs > 0));
  const pass = complete && comparisons.find(c => c.projects === 10)!.pass;
  writeFileSync(join(out, "report.json"), JSON.stringify({ mode, host, versions, harness, comparisons, traces, pass }, null, 2) + "\n");
  const table = [
    "# Local queue replay · " + mode, "",
    "| Projects | Engine | Jobs | Ready p50 / p90 / p99 ms | Elapsed ms | Bun CPU ms | Peak KiB | Missing / duplicates / violations / starvation |",
    "|---:|---|---:|---|---:|---:|---:|---|",
    ...comparisons.flatMap(c => arms.map(arm => {
      const r = c[arm], p = r.readyMs;
      return `| ${c.projects} | ${arm} | ${r.jobs} | ${[p.p50, p.p90, p.p99].map(v => v?.toFixed(2) ?? "–").join(" / ")} | ${r.elapsedMs.toFixed(1)} | ${r.cpuMs.toFixed(1)} | ${r.peakRssKiB} | ${[r.missing, r.duplicates, r.violations, r.starved.length].join(" / ")} |`;
    })),
    "", `10-project p90 ratio (original / candidate) = ${comparisons.at(-1)!.ratio?.toFixed(3) ?? "unavailable"} · ${pass ? "PASS" : "HOLD"}`,
    "", "Local scheduling only. See report.json for individual traces, snapshot hashes and host details.", "",
  ];
  writeFileSync(join(out, "report.md"), table.join("\n"));
  if (!pass) process.exitCode = 1;
}

if (import.meta.main) {
  const output = resolve(process.argv[2] ?? tmpdir());
  const mode = fixtureMode(process.argv[3]);
  mkdirSync(output, { recursive: true });
  const out = mkdtempSync(join(output, `queue-${mode}-`));
  console.log("Output", out);
  const tmp = mkdtempSync(join(tmpdir(), "neo-queue-bench-"));
  try { benchmark(tmp, out, mode); } finally { rmSync(tmp, { recursive: true, force: true }); }
}
