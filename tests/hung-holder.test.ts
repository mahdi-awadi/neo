// ADR-0167 (AC6): a silent command that uses no CPU and holds a queue is stopped; then its run.
// Every process, signal and docker answer here is a fake: no real process is read or signalled.
import { test, expect } from "bun:test";
import { createHungHolderGuard, judgeHungHolder, type HungFacts } from "../src/engine/hung-holder";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import { DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import type { ProcFs } from "../src/engine/proc-tree";
import type { DockerApi } from "../src/engine/docker-exec";
import type { RunStop } from "../src/engine/run-stop";
import type { ToolCalls } from "../src/types";

const MIN = 60_000;
const cfg = { queueHungHolderMs: 60 * MIN, wedgedAfterMs: 5 * MIN };
const facts = (over: Partial<HungFacts> = {}): HungFacts => ({ silentMs: 60 * MIN, cpuIdleMs: 60 * MIN, toolUseId: "toolu_A", todoWaiting: true, exempt: false, ...over });
const T = 1_000_000_000;

test("judgeHungHolder: 60 min silent and idle with a todo waiting stops the command", () => {
  expect(judgeHungHolder(facts(), T, cfg)).toBe("stop_command");
});

test("judgeHungHolder: anything less, or unknown, does nothing", () => {
  for (const over of [
    { silentMs: 59 * MIN }, { cpuIdleMs: 59 * MIN }, { cpuIdleMs: undefined }, { toolUseId: undefined }, { todoWaiting: false }, { exempt: true },
  ] satisfies Partial<HungFacts>[]) expect(judgeHungHolder(facts(over), T, cfg)).toBe("none");
  expect(judgeHungHolder(facts(), T, { ...cfg, queueHungHolderMs: 0 })).toBe("none");
});

test("judgeHungHolder: a stopped command and wedgedAfterMs more silence stops the run; progress after the stop does not", () => {
  const stopped = { commandStoppedAt: T - 5 * MIN, toolUseId: undefined, cpuIdleMs: undefined, silentMs: 65 * MIN };
  expect(judgeHungHolder(facts(stopped), T, cfg)).toBe("stop_run");
  expect(judgeHungHolder(facts({ ...stopped, commandStoppedAt: T - 4 * MIN }), T, cfg)).toBe("none");
  expect(judgeHungHolder(facts({ ...stopped, silentMs: 1 * MIN }), T, cfg)).toBe("none");
  expect(judgeHungHolder(facts({ ...stopped, todoWaiting: false }), T, cfg)).toBe("none");
  expect(judgeHungHolder(facts({ ...stopped, exempt: true }), T, cfg)).toBe("none");
  expect(judgeHungHolder(facts(stopped), T, { ...cfg, queueHungHolderMs: 0 })).toBe("none");
});

type Proc = { ppid: number; env?: string[]; argv?: string[]; cwd?: string; ticks?: number; tcp?: boolean | "unreadable" };

function rig(over: { queueHungHolderMs?: number; docker?: DockerApi; stopWaitMs?: number } = {}) {
  const clock = { t: T };
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/proj", task: "t", chatId: 1, createdAt: T }, T);
  registry.setStatus(s.id, "running", T);
  registry.noteRun(s.id, { orderId: "order-1" });
  registry.noteProgress(s.id, T);
  const procs: Record<number, Proc> = {
    20: { ppid: 5, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["bash", "-c", "x"], ticks: 10 },
    21: { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["sleep", "inf"], ticks: 1 },
  };
  const proc: ProcFs = {
    list: () => Object.keys(procs).map(Number),
    environ: (p) => procs[p]?.env?.join("\0"),
    cmdline: (p) => procs[p]?.argv,
    ppid: (p) => procs[p]?.ppid,
    cwd: (p) => procs[p]?.cwd,
    cpuTicks: (p) => procs[p]?.ticks,
    established: (p) => (procs[p]?.tcp === "unreadable" ? undefined : (procs[p]?.tcp ?? false)),
  };
  const running = [{ toolUseId: "toolu_A", tool: "Bash", summary: "sleep inf --secret-word", since: T }];
  const stops: string[] = [];
  const interrupts: RunStop[] = [];
  const tools: ToolCalls = {
    provider: "claude",
    running: () => [...running],
    background: async () => ({ ok: false }),
    stop: async (id) => (stops.push(id), running.splice(0), { ok: true }),
  };
  const control = { followUp: () => {}, interrupt: async (stop?: RunStop) => void (stop && interrupts.push(stop)), tools };
  registry.attachControl(s.id, control as never);
  const waiting = { value: true };
  const exempt = { value: false };
  const signalled: number[] = [];
  const guard = createHungHolderGuard({
    registry, ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc,
    docker: over.docker ?? { get: async () => undefined },
    signal: (p) => (signalled.push(p), true), alive: () => false, sleep: async () => {},
    queueHungHolderMs: over.queueHungHolderMs ?? 60 * MIN,
    ...(over.stopWaitMs !== undefined ? { stopWaitMs: over.stopWaitMs } : {}),
    todoWaiting: () => waiting.value,
    exempt: () => exempt.value,
    now: () => clock.t,
  });
  /** Daemon ticks: one sweep each minute for `minutes`. */
  const run = async (minutes: number) => {
    let acted = 0;
    for (let i = 0; i < minutes; i++) {
      clock.t += MIN;
      acted += await guard.sweep();
    }
    return acted;
  };
  return { clock, registry, ledger, s, proc, procs, running, stops, interrupts, signalled, waiting, exempt, guard, control, run };
}

test("sampler: the clock starts at the first sample and resets on new CPU time or a changed process set", async () => {
  const r = rig();
  await r.run(1);
  const first = r.clock.t;
  await r.run(3);
  expect(r.guard.cpuIdleSince("s1")).toBe(first);
  r.procs[21]!.ticks = 2;
  await r.run(1);
  expect(r.guard.cpuIdleSince("s1")).toBe(r.clock.t);
  const ticked = r.clock.t;
  await r.run(1);
  expect(r.guard.cpuIdleSince("s1")).toBe(ticked);
  r.procs[22] = { ppid: 21, argv: ["true"], ticks: 0 };
  await r.run(1);
  expect(r.guard.cpuIdleSince("s1")).toBe(r.clock.t);
});

test("sampler: a new command, or no command, has no inherited clock", async () => {
  const r = rig();
  await r.run(2);
  r.running.splice(0, 1, { toolUseId: "toolu_B", tool: "Bash", summary: "other", since: r.clock.t });
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
  r.running.splice(0);
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
});

test("sampler: an unreadable CPU counter or a command with no process is unknown", async () => {
  const r = rig();
  await r.run(2);
  delete r.procs[21]!.ticks;
  await r.run(1);
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
  delete r.procs[20];
  delete r.procs[21];
  await r.run(1);
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
});

const execDocker = (): DockerApi => ({
  get: async (path) => (path.startsWith("/containers/") ? { ExecIDs: ["e1"] } : { Running: true, Pid: 900, ProcessConfig: { entrypoint: "make", arguments: [] } }),
});

test("a silent build inside a container counts its CPU and is never stopped", async () => {
  const r = rig({ docker: execDocker() });
  r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
  r.procs[900] = { ppid: 1, argv: ["make"], ticks: 100 };
  for (let i = 0; i < 90; i++) {
    r.procs[900]!.ticks!++;
    await r.run(1);
  }
  expect(r.guard.cpuIdleSince("s1")).toBe(r.clock.t);
  expect(r.stops).toEqual([]);
  expect(r.signalled).toEqual([]);
});

test("a failed container lookup is unknown: nothing is stopped", async () => {
  const r = rig();
  r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
  await r.run(90);
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
  expect(r.stops).toEqual([]);
});

test("sweep: it samples with the knob at 0 and stops nothing", async () => {
  const r = rig({ queueHungHolderMs: 0 });
  expect(await r.run(90)).toBe(0);
  expect(r.guard.cpuIdleSince("s1")).toBeDefined();
  expect(r.stops).toEqual([]);
  expect(r.interrupts).toEqual([]);
});

test("sweep: the command is stopped once, then the run, each with ages and ids only in the event", async () => {
  const r = rig();
  expect(await r.run(60)).toBe(0);
  expect(await r.run(2)).toBe(1);
  expect(r.stops).toEqual(["toolu_A"]);
  expect(r.interrupts).toEqual([]);
  expect(r.ledger.listEvents({ kind: "tool_control" })[0]!.data).toMatchObject({ by: "engine", toolUseId: "toolu_A" });
  expect(await r.run(10)).toBe(1);
  expect(r.interrupts).toHaveLength(1);
  expect(r.interrupts[0]).toMatchObject({ code: "stall", by: { kind: "engine" } });
  const events = ["tool_control", "hung_holder_stopped", "run_stop_requested"].flatMap((kind) => r.ledger.listEvents({ kind }));
  expect(events.filter((e) => e.kind === "hung_holder_stopped").map((e) => e.data?.action).sort()).toEqual(["stop_command", "stop_run"]);
  expect(JSON.stringify(events)).not.toContain("secret-word");
});

test("sweep: output after the stop keeps the run", async () => {
  const r = rig();
  await r.run(62);
  r.registry.noteProgress("s1", r.clock.t + 1);
  await r.run(30);
  expect(r.interrupts).toEqual([]);
});

test("sweep: no waiting todo, an exempt state, an approval or a plan card: nothing is stopped", async () => {
  for (const set of [
    (r: ReturnType<typeof rig>) => void (r.waiting.value = false),
    (r: ReturnType<typeof rig>) => void (r.exempt.value = true),
    (r: ReturnType<typeof rig>) => void (r.registry.get("s1")!.blockedOn = { kind: "approval" } as never),
    (r: ReturnType<typeof rig>) => void Object.assign(r.control, { held: () => "plan" }),
  ]) {
    const r = rig();
    set(r);
    await r.run(90);
    expect(r.stops).toEqual([]);
    expect(r.interrupts).toEqual([]);
  }
});

test("sweep: a holder that changed during the check is left alone", async () => {
  for (const change of [
    (r: ReturnType<typeof rig>) => r.running.splice(0, 1, { toolUseId: "toolu_B", tool: "Bash", summary: "next", since: r.clock.t }),
    (r: ReturnType<typeof rig>) => void r.registry.noteProgress("s1", r.clock.t),
    (r: ReturnType<typeof rig>) => void r.registry.noteRun("s1", { orderId: "order-2" }),
    (r: ReturnType<typeof rig>) => void (r.waiting.value = false),
  ]) {
    let armed = false;
    let r!: ReturnType<typeof rig>;
    // The change lands while the sweep awaits the container lookup.
    r = rig({ docker: { get: async (p) => { if (armed) { armed = false; change(r); } return execDocker().get(p); } } });
    r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
    r.procs[900] = { ppid: 1, argv: ["make"], ticks: 1 };
    await r.run(60);
    armed = true;
    await r.run(1);
    expect(armed).toBe(false);
    await r.guard.sweep();
    expect(r.stops).toEqual([]);
  }
});

test("sweep: two overlapping sweeps act once", async () => {
  const r = rig();
  await r.run(60);
  r.clock.t += 2 * MIN;
  const [a, b] = await Promise.all([r.guard.sweep(), r.guard.sweep()]);
  expect([a, b]).toEqual([1, 1]);
  expect(r.stops).toEqual(["toolu_A"]);
  expect(r.ledger.listEvents({ kind: "hung_holder_stopped" })).toHaveLength(1);
});

test("sweep: a stop that fails is tried three times, then recorded and left", async () => {
  const r = rig();
  let tries = 0;
  Object.assign(r.control.tools, { stop: async () => (tries++, { ok: false, reason: "no" }) });
  r.signalled.length = 0;
  delete r.procs[20]!.env;
  delete r.procs[21]!.env;
  r.procs[20]!.argv = ["bash", "-c", "export NEO_TOOL_USE_ID=toolu_A; x"];
  // With `alive` false every signalled pid counts as killed, so no attached process may remain for a failure.
  r.procs[20]!.ppid = 1;
  delete r.procs[21];
  await r.run(80);
  expect(tries).toBe(3);
  expect(r.ledger.listEvents({ kind: "hung_holder_stop_failed" })).toHaveLength(1);
});

const neverStops = async (r: ReturnType<typeof rig>) => {
  await r.run(90);
  expect(r.guard.cpuIdleSince("s1")).toBeUndefined();
  expect(r.stops).toEqual([]);
  expect(r.signalled).toEqual([]);
  expect(r.interrupts).toEqual([]);
};

test("remote work: an open TCP connection, or an unreadable answer, is unknown CPU: nothing is stopped", async () => {
  for (const tcp of [true, "unreadable"] as const) {
    const r = rig();
    r.procs[21]!.tcp = tcp;
    await neverStops(r);
  }
  const without = rig();
  delete without.proc.established;
  await neverStops(without);
});

test("remote work: a connection held inside the command's container counts", async () => {
  const r = rig({ docker: execDocker() });
  r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
  r.procs[900] = { ppid: 1, argv: ["make"], ticks: 100, tcp: true };
  await neverStops(r);
});

test("remote work: a known remote or database client is never stopped, on the host or in a container", async () => {
  const names = "ssh scp sftp rsync psql pg_dump pg_dumpall pg_restore mysql mariadb mysqldump mongosh mongo mongodump mongorestore redis-cli clickhouse clickhouse-client sqlcmd".split(" ");
  for (const name of names) {
    const r = rig();
    r.procs[21]!.argv = [`/usr/bin/${name}`, "x"];
    await neverStops(r);
  }
  const r = rig({ docker: execDocker() });
  r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
  r.procs[900] = { ppid: 1, argv: ["psql", "-f", "migrate.sql"], ticks: 100 };
  await neverStops(r);
});

test("a migration is never stopped: a migrat argument or a migration tool, on the host or in a container", async () => {
  const commands = [
    ["bun", "run", "db:Migrate"], ["node", "scripts/migrations/run.js"], ["bash", "-c", "make migrate"],
    ...["goose", "flyway", "liquibase", "alembic", "atlas"].map((n) => [`/usr/bin/${n}`, "up"]),
  ];
  for (const argv of commands) {
    const r = rig();
    r.procs[21]!.argv = argv;
    await neverStops(r);
  }
  const r = rig({ docker: execDocker() });
  r.procs[21] = { ppid: 20, env: ["NEO_TOOL_USE_ID=toolu_A"], argv: ["docker", "exec", "box", "make"], ticks: 1 };
  r.procs[900] = { ppid: 1, argv: ["goose", "up"], ticks: 100 };
  await neverStops(r);
});

test("remote work: time spent connected does not count towards a stop after the connection closes", async () => {
  const r = rig();
  r.procs[21]!.tcp = true;
  await r.run(90);
  r.procs[21]!.tcp = false;
  await r.run(60);
  expect(r.stops).toEqual([]);
  await r.run(2);
  expect(r.stops).toEqual(["toolu_A"]);
});

const within = <T,>(p: Promise<T>, ms = 1_000) => Promise.race([p, Bun.sleep(ms).then(() => "pending" as const)]);

test("sweep: a stop that never answers delays no other session and is not asked twice while pending", async () => {
  const r = rig({ stopWaitMs: 60_000 });
  let asked = 0;
  Object.assign(r.control.tools, { stop: () => (asked++, new Promise(() => {})) });
  await r.run(60);
  r.clock.t += MIN;
  void r.guard.sweep();
  await Bun.sleep(5);
  const other = r.registry.add({ id: "s2", source: "neo", folder: "/home/other", task: "t", chatId: 1, createdAt: T }, T);
  r.registry.setStatus(other.id, "running", T);
  r.registry.noteRun(other.id, { orderId: "order-2" });
  r.registry.noteProgress(other.id, T);
  r.procs[30] = { ppid: 5, env: ["NEO_TOOL_USE_ID=toolu_Z"], argv: ["sleep", "inf"], ticks: 1 };
  const stops: string[] = [];
  r.registry.attachControl(other.id, { followUp() {}, interrupt: async () => {}, tools: { provider: "claude", running: () => (stops.length ? [] : [{ toolUseId: "toolu_Z", tool: "Bash", summary: "x", since: T }]), background: async () => ({ ok: false }), stop: async (id: string) => (stops.push(id), { ok: true }) } } as never);
  // The first session's check stays pending; every later pass still serves the second one.
  for (let i = 0; i < 62; i++) {
    r.clock.t += MIN;
    void r.guard.sweep();
    await Bun.sleep(1);
  }
  expect(stops).toEqual(["toolu_Z"]);
  expect(asked).toBe(1);
});

test("sweep: processes killed but no SDK answer still leads to the run stop", async () => {
  const r = rig({ stopWaitMs: 10 });
  // The SDK never answers, so the stopped call stays listed as running.
  Object.assign(r.control.tools, { stop: () => new Promise(() => {}) });
  await r.run(60);
  r.clock.t += MIN;
  expect(await within(r.guard.sweep())).toBe(1);
  expect(r.signalled).toContain(21);
  delete r.procs[20];
  delete r.procs[21];
  await r.run(10);
  expect(r.interrupts).toHaveLength(1);
});

/** The sweep that stops the command (minute 61). */
const toStop = async (r: ReturnType<typeof rig>) => {
  await r.run(62);
  expect(r.stops).toEqual(["toolu_A"]);
};

test("second stage: the SDK's own messages about the stop do not keep the run", async () => {
  const r = rig();
  Object.assign(r.control.tools, {
    // A slow stop that emits progress while it runs.
    stop: async (id: string) => {
      r.stops.push(id);
      r.running.splice(0);
      r.clock.t += 2 * MIN;
      r.registry.noteProgress("s1", r.clock.t);
      return { ok: true };
    },
  });
  await r.run(61);
  expect(r.stops).toEqual(["toolu_A"]);
  r.registry.noteProgress("s1", r.clock.t + 20_000); // the tool result, shortly after the call settled
  await r.run(10);
  expect(r.interrupts).toHaveLength(1);
});

test("second stage: progress after the settle window keeps the run", async () => {
  const r = rig();
  await r.run(61);
  r.registry.noteProgress("s1", r.clock.t + 31_000);
  await r.run(30);
  expect(r.interrupts).toEqual([]);
});

test("second stage: another tool call, even inside the settle window, keeps the run", async () => {
  for (const tool of ["Bash", "Agent"]) {
    const r = rig();
    await r.run(61);
    r.running.push({ toolUseId: "toolu_B", tool, summary: "next", since: r.clock.t });
    r.clock.t += 10_000;
    await r.guard.sweep();
    r.running.splice(0);
    await r.run(30);
    expect(r.interrupts).toEqual([]);
  }
});

test("second stage: a background task started after the stop keeps the run", async () => {
  const r = rig();
  await r.run(61);
  let live = [{ toolUseId: "toolu_B", taskId: "b1" }];
  Object.assign(r.control.tools, { liveBackground: () => live });
  await r.run(1);
  live = [];
  await r.run(30);
  expect(r.interrupts).toEqual([]);
});

test("second stage: a turn that ended drops the record for good", async () => {
  const r = rig();
  await toStop(r);
  let active = false;
  Object.assign(r.control, { active: () => active });
  await r.run(1);
  active = true;
  await r.run(30);
  expect(r.interrupts).toEqual([]);
});
