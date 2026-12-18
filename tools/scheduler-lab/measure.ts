// Only synthetic, in-memory ledgers are admitted. The Go process receives IDs,
// states, synthetic ranks and a disposable socket, never a source DB path.
import { exerciseTimeoutMs } from "./limits";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { openLedger } from "../../src/engine/ledger";
import { fixture, score, percentiles, type Event } from "../bench/portfolio/trace";
import { projectReversal } from "./reverse";
import { completionSamples, compareCompletion, type TerminalEvent } from "./completion";

const sha = (obj: unknown) => createHash("sha256").update(JSON.stringify(obj)).digest("hex");
const timeoutMs = exerciseTimeoutMs(process.env.NEO_LAB_TIMEOUT_MS);
const home = process.env.HOME!;
const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_ALLOW_PROTOCOL: "",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: home };

function script(cmd: string[], input?: object) {
  const shadow = input !== undefined;
  // GNU timeout owns the process group, including child Git processes. It also
  // keeps the measuring Bun process's RSS high-water mark out of the samples.
  const r = Bun.spawnSync(["/usr/bin/timeout", "--kill-after=5s", String(timeoutMs / 1000), ...cmd], {
    cwd: home, stdout: "pipe", stderr: "pipe",
    env: shadow ? { NEO_LAB_SOCKET: process.env.NEO_LAB_SOCKET, GOMAXPROCS: "2", GOMEMLIMIT: "128MiB" } : env,
    stdin: shadow ? Buffer.from(JSON.stringify(input)) : "ignore",
  });
  if (!r.success) {
    const stage = shadow ? cmd[1] : "Bun fixture";
    const reason = r.exitCode === 124 ? `timeout after ${timeoutMs} ms` : `exit ${r.exitCode}`;
    throw Error(`Lab exercise failed at ${stage} (${reason})`);
  }
  return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!);
}

export function checkSnapshot(bin: string) {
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
  type Drill = {
    Projects: number; FrozenProof: unknown; TerminalProof: unknown; Milestones: {Hash:string}[];
  };
  const verified = (reversal as Drill[]).map(({FrozenProof, TerminalProof,...r}) => ({
    ...r, reverseProjection: projectReversal(r.Projects, FrozenProof, TerminalProof,
      r.Milestones[4]!.Hash, r.Milestones[5]!.Hash),
  }));
  assert.deepEqual(verified.map(r => r.Projects), [1,3,10]);
  return { snapshot: { ...dest, normalizedSourceSha256: sha(src), sourceUnchanged: true }, reversal: verified };
}

type Trial = { events: TerminalEvent[]; reconnectMs?: number; cpuMs: number; elapsedMs: number; peakRssKiB: number };
function decisions(events: Event[]) {
  // The order of two independent projects within a wave is not observable to
  // either writer. Preserve the entire FIFO order inside each project.
  const projects = [...new Set(events.map(e => e.project))].sort();
  return Object.fromEntries(projects.map(p => [p, events.filter(e => e.project === p)
    .sort((a,b) => a.starts[0]! - b.starts[0]!).map(e => e.id)]));
}
function summarize(runs: Trial[], projects: number, seeds: number[]) {
  assert.equal(runs.length, seeds.length);
  const completed = runs.map((r,i)=>completionSamples(fixture(projects, seeds[i]!), r.events));
  const scores = runs.map(r => score(r.events));
  const sum = (field: "jobs" | "missing" | "duplicates" | "violations" | "unstarted") =>
    scores.reduce((n,s) => n + s[field],0);
  const jobs = sum("jobs");
  const elapsed = runs.reduce((n,r) => n + r.elapsedMs,0);
  return {
    jobs, missing: sum("missing"), unstarted: sum("unstarted"), duplicates: sum("duplicates"),
    violations: sum("violations"), starved: scores.flatMap(s => s.starved),
    terminalSha256: sha(runs.map(r => r.events.map(e => [e.id, e.project, e.result]))),
    readyToDoneMs: percentiles(completed.flatMap(c => c.readyToDone)),
    releasedToDoneMs: percentiles(completed.flatMap(c => c.releasedToDone)),
    reconnectMs: percentiles(runs.flatMap(r => r.reconnectMs ? [r.reconnectMs] : [])),
    perSeed: completed.map((c,i) => ({ seed: seeds[i], readyToDoneMs: percentiles(c.readyToDone),
      releasedToDoneMs: percentiles(c.releasedToDone), elapsedMs: runs[i]!.elapsedMs, traceSha256: sha(runs[i]!.events) })),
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
  const worker = join(import.meta.dir, "baseline.ts");
  const arms = ["bun","go","restart"] as const;
  const runOrder = [];
  const differences = [];
  for (const seed of seeds) {
    const input = fixture(projects, seed);
    const warm = fixture(projects, 0, 24);
    // Rotate the first arm to avoid systematically warming one runtime for the other.
    const offset = (seed-1) % arms.length;
    const order = [...arms.slice(offset),...arms.slice(0,offset)];
    runOrder.push({seed,order});
    for (const key of order) {
      if (key === "bun") {
        const baseline = script([process.execPath, "--no-env-file", worker, String(projects), String(seed)]);
        assert.equal(sha(baseline.input), sha(input));
        assert.equal(baseline.admitted, input.length);
        runs.bun.push(baseline);
      } else {
        const replay = script([bin, "replay"], { input, warm, restart: key === "restart" });
        assert.equal(replay.completed, input.length);
        assert.equal(replay.effects, 0);
        assert.equal(replay.reconnectMs > 0, key === "restart");
        runs[key].push(replay);
      }
    }
    const baseline = runs.bun.at(-1)!;
    for (const key of ["go", "restart"] as const) {
      const replay = runs[key].at(-1)!;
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
  const bun = summarize(runs.bun, projects, seeds);
  const go = summarize(runs.go, projects, seeds);
  const restart = summarize(runs.restart, projects, seeds);
  const clean = differences.length === 0 && [bun, go, restart].every(s => s.terminalSha256 === bun.terminalSha256 &&
    !s.missing && !s.duplicates && !s.violations && !s.unstarted && !s.starved.length);
  const compare = (candidate: typeof go) => ({
    readyToDone: compareCompletion(bun.readyToDoneMs.p90, candidate.readyToDoneMs.p90, clean),
    releasedToDone: compareCompletion(bun.releasedToDoneMs.p90, candidate.releasedToDoneMs.p90, clean),
  });
  return { projects, seeds, runOrder, inputSha256: sha(seeds.map(seed => fixture(projects,seed))),
    bun, go, restart, clean, differences, secondaryDispatches: 0,
    p90Comparison: { go: compare(go), restart: compare(restart) } };

}

if (import.meta.main) {
  const bin = process.argv[2]!;
  const db = new Database(":memory:");
  const sqlite = db.query("SELECT sqlite_version() AS version, sqlite_source_id() AS source").get();
  db.close();
  const proof = checkSnapshot(bin);
  const portfolios = [1,3,10].map(n => portfolio(bin,n,[1,2,3,4,5]));
  console.log(JSON.stringify({ version: 2, timeoutMs, at: new Date().toISOString(), bun: Bun.version, sqlite,
    scope: "Preloaded synthetic folder jobs, on-disk Bun/SQLite and Go/PostgreSQL. readyToDoneMs ends when the committed scripted result is read back. readyMs has different start boundaries and must not be compared. Go CPU/RSS excludes PostgreSQL. Restart reopens only its client.",
    ...proof, portfolios, runtime: "Bun/SQLite retained" }));
}
