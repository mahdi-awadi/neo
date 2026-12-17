// Only synthetic, in-memory ledgers are admitted. The Go process receives IDs,
// states, synthetic ranks and a disposable socket, never a source DB path.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { openLedger } from "../../src/engine/ledger";
import { fixture, score, percentiles, type Event } from "../bench/portfolio/trace";

const sha = (obj: unknown) => createHash("sha256").update(JSON.stringify(obj)).digest("hex");
const home = process.env.HOME!;
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_ALLOW_PROTOCOL: "",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: home };

function script(cmd: string[], input?: object) {
  const shadow = input !== undefined;
  // A small parent keeps forked programs from inheriting the measuring Bun
  // process's RSS high-water mark on Linux. The arguments stay separate.
  const r = Bun.spawnSync(["/bin/sh", "-c", '"$@" || exit 1', "trial", ...cmd], {
    cwd: home, timeout: 60000, stdout: "pipe", stderr: "pipe",
    env: shadow ? { NEO_LAB_SOCKET: process.env.NEO_LAB_SOCKET, GOMAXPROCS: "2", GOMEMLIMIT: "128MiB" } : env,
    stdin: shadow ? Buffer.from(JSON.stringify(input)) : "ignore",
  });
  if (!r.success) throw Error("Lab exercise failed at " + (shadow ? cmd[1] : "Bun fixture"));
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
}

function checkSnapshot(bin: string) {
  const ledger = openLedger(":memory:");
  const decision = ledger.openDecision({ kind: "decision", question: "Proceed?", project: "P02" });
  for (const [index, status] of (["queued", "waiting", "retry", "cancelled"] as const).entries()) {
    const project = "P0" + (1 + index % 3);
    const { id } = ledger.addTodo({ project, folder: project, brief: "Fixture", workClass: "interactive", createdBy: "operator" });
    ledger.updateTodo(id, { status, waitingOn: status === "waiting" ? decision : null,
      retryAt: status === "retry" ? 4102444800000 : null, attempts: status === "retry" || status === "cancelled" ? 1 : 0 });
    ledger.recordEvent("lab_fixture", { data: { id } });
  }
  // This private database has a single synchronous writer, quiescent from here on.
  const snapshot = () => {
    const log = ledger.listEvents({ kind: "lab_fixture" }).reverse();
    const rows = ledger.listTodos({}).sort((a,b) => a.id - b.id).map((t,i) => {
      assert.equal(log[i]?.data?.id, t.id);
      if (t.status === "waiting") assert.equal(t.waitingOn, decision);
      return { id: t.id, seq: log[i]!.id!, project: t.project, state: t.status, hold: t.status === "waiting" ? "approval" : "",
        attempts: t.attempts, retryAt: t.retryAt ?? 0 };
    });
    return { v: 1, cursor: rows.at(-1)!.seq, rows };
  };
  const src = snapshot();
  const { snapshot: dest, reversal } = script([bin, "drill"], src);
  assert.equal(sha(src), sha(snapshot()));
  assert.equal(dest.cursor, src.cursor);
  assert.deepEqual(dest.depth, { queued: 1, held: 1, retry: 1, cancelled: 1 });
  for (const [i,r] of src.rows.entries()) {
    const row = dest.rows[i];
    assert.equal(row.Key, String(r.id));
    assert.equal(row.Project, r.project);
    assert.equal(row.Epoch, r.attempts);
    assert.equal(row.State, r.state === "waiting" ? "held" : r.state);
    assert.equal(row.ReadyAt, r.retryAt * 1000); // µs in PostgreSQL
    assert.equal(row.Receipt, false);
    if (r.state === "waiting") assert.equal(row.Reason, "approval");
  }
  return { snapshot: { ...dest, normalizedSourceSha256: sha(src), sourceUnchanged: true }, reversal };
}

type Trial = { events: Event[]; cpuMs: number; elapsedMs: number; peakRssKiB: number };
function decisions(events: Event[]) {
  // The order of two independent projects within a wave is not observable to
  // either writer. Preserve the entire FIFO order inside each project.
  const projects = [...new Set(events.map(e => e.project))].sort();
  return Object.fromEntries(projects.map(p => [p, events.filter(e => e.project === p)
    .sort((a,b) => a.starts[0]! - b.starts[0]!).map(e => e.id)]));
}
function summarize(runs: Trial[]) {
  const scores = runs.map(r => score(r.events));
  const sum = (field: "jobs" | "missing" | "duplicates" | "violations" | "unstarted") =>
    scores.reduce((n,s) => n + s[field],0);
  const jobs = sum("jobs");
  const elapsed = runs.reduce((n,r) => n + r.elapsedMs,0);
  return {
    jobs, missing: sum("missing"), unstarted: sum("unstarted"), duplicates: sum("duplicates"),
    violations: sum("violations"), starved: scores.flatMap(s => s.starved),
    readyMs: percentiles(scores.flatMap(s => s.samples.ready)),
    backlogMs: percentiles(scores.flatMap(s => s.samples.backlog)),
    elapsedMs: percentiles(runs.map(r => r.elapsedMs)),
    cpuMs: percentiles(runs.map(r => r.cpuMs)),
    jobsPerSecond: jobs / (elapsed / 1000),
    maxRssKiB: Math.max(...runs.map(r => r.peakRssKiB)),
    orderSha256: sha(runs.map(r => decisions(r.events))),
  };
}

function portfolio(bin: string, projects: number, seeds: number[]) {
  const runs: Record<"bun" | "go" | "restart", Trial[]> = { bun: [], go: [], restart: [] };
  const worker = join(import.meta.dir, "../bench/portfolio/worker.ts");
  const differences = [];
  for (const seed of seeds) {
    const input = fixture(projects, seed);
    const warm = fixture(projects, 0, 24);
    const baseline = script([process.execPath, "--no-env-file", worker, String(projects), String(seed), "folder"]);
    assert.equal(sha(baseline.input), sha(input));
    assert.equal(baseline.admitted, input.length);
    runs.bun.push(baseline);
    for (const key of ["go","restart"] as const) {
      const replay = script([bin, "replay"], { input, warm, restart: key === "restart" });
      assert.equal(replay.completed, input.length);
      assert.equal(replay.effects, 0);
      runs[key].push(replay);
      const a = decisions(baseline.events), b = decisions(replay.events);
      for (const p of Object.keys(a)) {
        if (sha(a[p]) !== sha(b[p])) {
          differences.push({ seed, key, p, firstMismatch: a[p]!.findIndex((id,i) => id !== b[p]?.[i]),
            approvalPosition: [a[p]!.indexOf(1), b[p]!.indexOf(1)],
            otherPositionsMatch: sha(a[p]!.filter(i => i !== 1)) === sha(b[p]?.filter(i => i !== 1)) });
        }
      }
    }
  }
  const bun = summarize(runs.bun), go = summarize(runs.go), restart = summarize(runs.restart);
  const clean = [bun,go,restart].every(s => !s.missing && !s.duplicates && !s.violations && !s.unstarted && !s.starved.length);
  return { projects, seeds, inputSha256: sha(seeds.map(seed => fixture(projects,seed))),
    bun, go, restart, clean, differences, secondaryDispatches: 0 };
}

if (import.meta.main) {
  const bin = process.argv[2]!;
  const db = new Database(":memory:");
  const sqlite = db.query("SELECT sqlite_version() AS version, sqlite_source_id() AS source").get();
  db.close();
  const proof = checkSnapshot(bin);
  const portfolios = [1,3,10].map(n => portfolio(bin,n,[1,2,3,4,5]));
  console.log(JSON.stringify({ version: 1, at: new Date().toISOString(), bun: Bun.version, sqlite,
    scope: "Synthetic folder jobs only. Bun dispatch to scripted worker vs Go lease commit. Go CPU/RSS excludes PostgreSQL. Restart reopens the database client.",
    ...proof, portfolios, runtime: "Bun/SQLite retained" }));
}
