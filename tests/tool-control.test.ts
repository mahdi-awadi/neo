// ADR-0058: stop or background ONE running tool call — the seam, the marker sweep and the docker sweep.
import { test, expect } from "bun:test";
import { callPids, controlTool, readToolControlCfg, DEFAULT_TOOL_CONTROL_CFG } from "../src/engine/tool-control";
import { markedPids, treeOf, killPids, type ProcFs } from "../src/engine/proc-tree";
import { execTarget, execPidsFor, type DockerApi } from "../src/engine/docker-exec";
import { createRegistry } from "../src/engine/registry";
import { openLedger } from "../src/engine/ledger";
import type { ToolCalls } from "../src/types";

/** A fake /proc: pid -> { ppid, env, argv, cwd }. */
function fakeProc(t: Record<number, { ppid: number; env?: string[]; argv?: string[]; cwd?: string }>): ProcFs {
  return {
    list: () => Object.keys(t).map(Number),
    environ: (p) => t[p]?.env?.join("\0"),
    cmdline: (p) => t[p]?.argv,
    ppid: (p) => t[p]?.ppid,
    cwd: (p) => t[p]?.cwd,
  };
}
const M = (id: string) => [`PATH=/bin`, `NEO_TOOL_USE_ID=${id}`];

test("markedPids finds exactly the call's processes by its marker; treeOf walks children", () => {
  const fs = fakeProc({ 10: { ppid: 1, env: M("toolu_A") }, 11: { ppid: 10, env: M("toolu_A") }, 12: { ppid: 1, env: M("toolu_AB") }, 13: { ppid: 1, env: ["NEO_TOOL_USE_ID=x"] }, 14: { ppid: 11 } });
  expect(markedPids(fs, "toolu_A").sort()).toEqual([10, 11]); // toolu_AB is another call
  expect(treeOf(fs, 10).sort()).toEqual([10, 11, 14]);
});

test("killPids: SIGTERM, then SIGKILL for what survives the grace", async () => {
  const sent: string[] = [];
  const alive = new Set([101, 102]);
  const out = await killPids([1, 101, 102], {
    signal: (p, s) => (sent.push(`${s} ${p}`), s === "SIGTERM" && p === 101 ? alive.delete(101) : s === "SIGKILL" ? alive.delete(p) : true),
    alive: (p) => alive.has(p),
    graceMs: 5,
    sleep: async () => {},
  });
  expect(sent).toEqual(["SIGTERM 101", "SIGTERM 102", "SIGKILL 102"]); // pid 1 (init) is never signalled
  expect(out).toEqual({ killed: [101, 102], survived: [] });
});

test("execTarget parses docker exec and docker compose exec", () => {
  expect(execTarget(["docker", "exec", "-it", "-e", "A=1", "eticket-db", "psql", "-c", "select 1"])).toEqual({ kind: "container", name: "eticket-db", cmd: ["psql", "-c", "select 1"] });
  expect(execTarget(["docker", "compose", "-f", "dev.yml", "exec", "-T", "api", "go", "test", "./..."])).toEqual({ kind: "service", name: "api", cmd: ["go", "test", "./..."], project: undefined });
  expect(execTarget(["docker", "ps"])).toBeUndefined();
});

function fakeDocker(execs: Array<{ id: string; running: boolean; pid: number; cmd: string[] }>, containers: Record<string, string[]> = { "eticket-db": execs.map((e) => e.id) }): DockerApi {
  return {
    async get(path) {
      const c = /^\/containers\/([^/]+)\/json$/.exec(path);
      if (c) return containers[decodeURIComponent(c[1]!)] ? { Id: c[1], ExecIDs: containers[decodeURIComponent(c[1]!)] } : undefined;
      const e = /^\/exec\/([^/]+)\/json$/.exec(path);
      const x = execs.find((y) => y.id === e?.[1]);
      return x ? { Running: x.running, Pid: x.pid, ProcessConfig: { entrypoint: x.cmd[0], arguments: x.cmd.slice(1) } } : undefined;
    },
  };
}

test("execPidsFor: the running exec whose command matches; ambiguous → none, said so", async () => {
  const one = fakeDocker([{ id: "e1", running: true, pid: 900, cmd: ["psql", "-c", "select 1"] }, { id: "e2", running: true, pid: 901, cmd: ["bash"] }, { id: "e3", running: false, pid: 0, cmd: ["psql", "-c", "select 1"] }]);
  expect(await execPidsFor({ argv: ["docker", "exec", "eticket-db", "psql", "-c", "select 1"] }, one)).toEqual({ pids: [900] });
  const two = fakeDocker([{ id: "e1", running: true, pid: 900, cmd: ["sleep", "9"] }, { id: "e2", running: true, pid: 901, cmd: ["sleep", "9"] }]);
  const r = await execPidsFor({ argv: ["docker", "exec", "eticket-db", "sleep", "9"] }, two);
  expect(r.pids).toEqual([]);
  expect(r.note).toContain("2 identical");
});

function rig(tools: ToolCalls) {
  const registry = createRegistry();
  const ledger = openLedger(":memory:");
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/eticket-v3", task: "t", chatId: 1, createdAt: 0 }, 0);
  const steers: string[] = [];
  registry.attachControl(s.id, { followUp: (t: string, timing: string) => void steers.push(`${timing}: ${t}`), interrupt: async () => {}, tools } as never);
  const lines: string[] = [];
  return { registry, ledger, s, steers, lines, reply: (text: string) => void lines.push(text) };
}
const claudeTools = (over: Partial<ToolCalls> = {}): ToolCalls => ({
  provider: "claude",
  running: () => [{ toolUseId: "toolu_A", tool: "Bash", summary: "git push origin dev", since: 5 }],
  background: async () => ({ ok: true, taskId: "bx1" }),
  stop: async () => ({ ok: true, taskId: "bx1" }),
  logOf: () => "/tmp/claude-0/x/tasks/bx1.output",
  ...over,
});

test("stop: SDK stop, then the marker sweep and the docker sweep; the worker is steered; one event and one feed line", async () => {
  const r = rig(claudeTools());
  const fs = fakeProc({ 20: { ppid: 5, env: M("toolu_A"), argv: ["bash", "-c", "x"] }, 21: { ppid: 20, env: M("toolu_A"), argv: ["docker", "exec", "eticket-db", "psql"] }, 900: { ppid: 1, argv: ["psql"] } }); // 5 = the CLI
  const killed: number[] = [];
  const out = await controlTool(
    { registry: r.registry, ledger: r.ledger, reply: r.reply, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fs, docker: fakeDocker([{ id: "e1", running: true, pid: 900, cmd: ["psql"] }]), signal: (p, s) => (s === "SIGTERM" && killed.push(p), true), alive: () => false, sleep: async () => {} },
    { sessionId: r.s.id, action: "stop", by: { kind: "operator", surface: "web" } },
  );
  expect(out).toMatchObject({ ok: true, toolUseId: "toolu_A", command: "git push origin dev" });
  expect(killed.sort()).toEqual([20, 21, 900]);
  expect(r.steers[0]).toContain("steer: The operator stopped your command `git push origin dev`");
  expect(r.steers[0]).toContain("Do not run it again unless told to");
  const ev = r.ledger.listEvents({ kind: "tool_control" })[0]!;
  expect(ev.data).toMatchObject({ action: "stop", outcome: "stopped", by: "operator:web", toolUseId: "toolu_A", summary: "git push origin dev", dockerKilled: [900] });
  expect(r.lines[0]).toContain("⏹");
});

test("background: the SDK backgrounds it and the reply names the log; nothing running → not_running", async () => {
  const r = rig(claudeTools());
  const deps = { registry: r.registry, ledger: r.ledger, reply: r.reply, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {} };
  const out = await controlTool(deps, { sessionId: r.s.id, action: "background", by: { kind: "company" } });
  expect(out).toMatchObject({ ok: true, log: "/tmp/claude-0/x/tasks/bx1.output" });
  expect(out.text).toContain("/tmp/claude-0/x/tasks/bx1.output");
  const idle = rig(claudeTools({ running: () => [] }));
  expect(await controlTool({ ...deps, registry: idle.registry, ledger: idle.ledger }, { sessionId: idle.s.id, action: "stop", by: { kind: "company" } })).toMatchObject({ ok: false, outcome: "not_running" });
});

test("Codex: stop ends the turn (said plainly); background is refused", async () => {
  const r = rig({ provider: "codex", running: () => [{ toolUseId: "codex-turn", tool: "turn", summary: "the current Codex turn", since: 1 }], background: async () => ({ ok: false, reason: "Codex workers cannot move a command to the background" }), stop: async () => ({ ok: true }) });
  const deps = { registry: r.registry, ledger: r.ledger, reply: r.reply, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {} };
  expect((await controlTool(deps, { sessionId: r.s.id, action: "stop", by: { kind: "company" } })).text).toContain("whole turn");
  expect(await controlTool(deps, { sessionId: r.s.id, action: "background", by: { kind: "company" } })).toMatchObject({ ok: false, outcome: "refused" });
});

test("config: defaults, and a bad value keeps its default", () => {
  expect(DEFAULT_TOOL_CONTROL_CFG).toEqual({ killGraceMs: 5000, noticeAfterMs: 120000, dockerSocket: "/var/run/docker.sock", cardSweepMs: 5000, cardRemoveAttempts: 5, waitLoopEndedGraceMs: 60000, waitLoopMaxMs: 7200000 });
  expect(readToolControlCfg({ killGraceMs: -1, noticeAfterMs: 60000, dockerSocket: "relative", cardSweepMs: 0, cardRemoveAttempts: 2 })).toEqual({ ...DEFAULT_TOOL_CONTROL_CFG, noticeAfterMs: 60000, cardRemoveAttempts: 2 });
});

test("controlByProject: the project's main session; several running calls → a numbered list, then pick one", async () => {
  const { controlByProject } = await import("../src/engine/tool-control");
  const r = rig(claudeTools({
    running: () => [
      { toolUseId: "toolu_A", tool: "Bash", summary: "git push origin dev", since: 5 },
      { toolUseId: "toolu_B", tool: "Task", summary: "review the diff", since: 9 },
    ],
  }));
  const deps = { registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {}, now: () => 65_000 };
  const list = await controlByProject(deps, { project: "eticket-v3", action: "stop", by: { kind: "operator", surface: "command" } });
  expect(list.ok).toBe(false);
  expect(list.text).toContain("1. Bash 1m: git push origin dev");
  expect(list.text).toContain("2. Task 1m: review the diff");
  expect(list.text).toContain("/stop eticket-v3 2");
  const picked = await controlByProject(deps, { project: "eticket-v3", pick: 2, action: "background", by: { kind: "operator", surface: "command" } });
  expect(picked).toMatchObject({ ok: true, toolUseId: "toolu_B" });
  expect((await controlByProject(deps, { project: "nope", action: "stop", by: { kind: "company" } })).text).toContain("No open session");
});

test("tool notices: one per call past the threshold, short keys for Telegram, gone when the call ends", async () => {
  const { createToolNotices, parseToolCallback } = await import("../src/engine/tool-control");
  const registry = createRegistry();
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/eticket-v3", task: "t", chatId: 1, createdAt: 0 }, 0);
  let running = [{ toolUseId: "toolu_LONG", tool: "Bash", summary: "git push origin dev", since: 0 }, { toolUseId: "toolu_NEW", tool: "Bash", summary: "ls", since: 100_000 }];
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, tools: { provider: "claude", running: () => running, background: async () => ({ ok: true }), stop: async () => ({ ok: true }) } } as never);
  const n = createToolNotices();
  const due = n.due(registry, 130_000, 120_000);
  expect(due.map((d) => [d.name, d.call.summary, d.provider])).toEqual([["eticket-v3", "git push origin dev", "claude"]]);
  expect(n.due(registry, 200_000, 120_000)).toEqual([]); // once per call (toolu_NEW is only 100 s old)
  expect(n.resolve(due[0]!.key)).toEqual({ sessionId: s.id, toolUseId: "toolu_LONG" });
  expect(`tc:S:${due[0]!.key}`.length).toBeLessThanOrEqual(64);
  running = [];
  n.due(registry, 300_000, 120_000);
  expect(n.resolve(due[0]!.key)).toBeUndefined(); // the call ended: its buttons resolve to nothing
  expect(parseToolCallback("tc:s:7")).toEqual({ step: "stop", key: 7 });
  expect(parseToolCallback("tc:S:7")).toEqual({ step: "confirmStop", key: 7 });
  expect(parseToolCallback("tc:b:7")).toEqual({ step: "background", key: 7 });
  expect(parseToolCallback("att:1:x")).toBeUndefined();
});

// ADR-0058 amendment (2026-10-30): the card of a notice is removed when its call ends.
const noticeRig = (calls: { toolUseId: string; tool: string; summary: string; since: number }[]) => {
  const registry = createRegistry();
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/eticket-v3", task: "t", chatId: 1, createdAt: 0 }, 0);
  let running = calls;
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, tools: { provider: "claude", running: () => running, background: async () => ({ ok: true }), stop: async () => ({ ok: true }) } } as never);
  return { registry, set: (c: typeof calls) => void (running = c) };
};

test("tool notices remember each card; a call that ends hands its card over for removal, once", async () => {
  const { createToolNotices } = await import("../src/engine/tool-control");
  const r = noticeRig([{ toolUseId: "toolu_A", tool: "Bash", summary: "sleep 600", since: 0 }]);
  const n = createToolNotices();
  const [d] = n.due(r.registry, 130_000, 120_000);
  n.attach(d!.key, { chatId: 42, messageId: 7 });
  n.sweep(r.registry);
  expect(n.takeEnded(130_000)).toEqual([]); // still running: the card stays
  r.set([]);
  n.sweep(r.registry); // the call ended by itself
  expect(n.takeEnded(131_000)).toEqual([{ chatId: 42, messageId: 7, attempts: 0, notBefore: 0 }]);
  expect(n.takeEnded(132_000)).toEqual([]); // handed over once
  expect(n.resolve(d!.key)).toBeUndefined();
});

test("tool notices: retire hands back the card at once (a Stop/Background tap); a card attached after its call ended is queued", async () => {
  const { createToolNotices } = await import("../src/engine/tool-control");
  const A = { toolUseId: "toolu_A", tool: "Bash", summary: "a", since: 0 };
  const B = { toolUseId: "toolu_B", tool: "Bash", summary: "b", since: 0 };
  const r = noticeRig([A, B]);
  const n = createToolNotices();
  const [a, b] = n.due(r.registry, 130_000, 120_000);
  n.attach(a!.key, { chatId: 42, messageId: 7 });
  expect(n.retire(a!.key)).toEqual({ chatId: 42, messageId: 7 });
  expect(n.resolve(a!.key)).toBeUndefined();
  expect(n.retire(a!.key)).toBeUndefined();
  r.set([B]);
  n.sweep(r.registry);
  expect(n.takeEnded(130_000)).toEqual([]); // a retired card is not removed twice
  expect(n.due(r.registry, 140_000, 120_000)).toEqual([]); // and nothing is announced again
  r.set([]);
  n.sweep(r.registry); // toolu_B ended while its card was being sent
  n.attach(b!.key, { chatId: 42, messageId: 8 });
  expect(n.takeEnded(140_000)).toEqual([{ chatId: 42, messageId: 8, attempts: 0, notBefore: 0 }]);
});

test("tool notices: a removal Telegram asks to retry waits for notBefore and gives up after maxAttempts", async () => {
  const { createToolNotices } = await import("../src/engine/tool-control");
  const n = createToolNotices();
  expect(n.requeue({ chatId: 42, messageId: 7 }, 10_000, 3)).toBe(true);
  expect(n.takeEnded(9_999)).toEqual([]);
  const [c1] = n.takeEnded(10_000);
  expect(c1).toEqual({ chatId: 42, messageId: 7, attempts: 1, notBefore: 10_000 });
  n.requeue(c1!, 0, 3);
  const [c2] = n.takeEnded(0);
  expect(c2!.attempts).toBe(2);
  expect(n.requeue(c2!, 0, 3)).toBe(false); // the third failure: dropped
  expect(n.takeEnded(1e12)).toEqual([]);
});

// Review fixes (2026-10-29): only the call's own attached processes, the exec looked up before the
// stop and younger than its client, keys that never collide across boots, honest failure text.
test("stop: an exec older than its client is never matched; detached marked daemons are reported, not killed", async () => {
  const r = rig(claudeTools());
  // 20 = the call's shell; 21 = its docker exec client (started at t=500); 30 = a detached daemon (ppid 1) that inherited the marker.
  const fs = { ...fakeProc({ 20: { ppid: 5, env: M("toolu_A") }, 21: { ppid: 20, env: M("toolu_A"), argv: ["docker", "exec", "eticket-db", "npm", "test"] }, 30: { ppid: 1, env: M("toolu_A") }, 900: { ppid: 1 } }), start: (p: number) => ({ 21: 500, 900: 100 })[p] };
  const killed: number[] = [];
  const out = await controlTool(
    { registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fs, docker: fakeDocker([{ id: "e1", running: true, pid: 900, cmd: ["npm", "test"] }]), signal: (p, s) => (s === "SIGTERM" && killed.push(p), true), alive: () => false, sleep: async () => {} },
    { sessionId: r.s.id, action: "stop", by: { kind: "company" } },
  );
  expect(killed.sort()).toEqual([20, 21]); // not the older exec 900 (another worker's), not the detached daemon 30
  expect(out.text).toContain("1 detached process");
});

test("a stop that could not be confirmed says so (never 'already ended'); an out-of-range pick is refused", async () => {
  const { controlByProject } = await import("../src/engine/tool-control");
  const r = rig(claudeTools({ stop: async () => ({ ok: false, reason: "no SDK task for this call" }) }));
  const deps = { registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {} };
  const out = await controlTool(deps, { sessionId: r.s.id, action: "stop", by: { kind: "company" } });
  expect(out.ok).toBe(false);
  expect(out.text).toContain("Could not confirm");
  expect((await controlByProject(deps, { project: "eticket-v3", pick: 5, action: "stop", by: { kind: "company" } })).text).toContain("no running command 5");
});

test("notice keys start at a random point each boot, so a stale button never hits a new call", async () => {
  const { createToolNotices } = await import("../src/engine/tool-control");
  const registry = createRegistry();
  const s = registry.add({ id: "s1", source: "neo", folder: "/home/p", task: "t", chatId: 1, createdAt: 0 }, 0);
  registry.attachControl(s.id, { followUp: () => {}, interrupt: async () => {}, tools: { provider: "claude", running: () => [{ toolUseId: "toolu_L", tool: "Bash", summary: "x", since: 0 }], background: async () => ({ ok: true }), stop: async () => ({ ok: true }) } } as never);
  const keys = new Set([1, 2, 3].map(() => createToolNotices().due(registry, 1e9, 1)[0]!.key));
  expect(keys.size).toBeGreaterThan(1);
  expect(`tc:S:${Math.max(...keys)}`.length).toBeLessThanOrEqual(64);
});

test("a compose exec with no readable folder and no -p matches nothing", async () => {
  const r = await execPidsFor({ argv: ["docker", "compose", "exec", "api", "ls"] }, { get: async () => [{ Id: "c1", Labels: {} }] });
  expect(r.pids).toEqual([]);
});

test("the call's own shell is found by its command line (its environ predates the export)", () => {
  const fs = fakeProc({ 40: { ppid: 5, argv: ["/bin/bash", "-c", "export NEO_TOOL_USE_ID=toolu_Q; while true; do sleep 1; done"] }, 41: { ppid: 5, argv: ["/bin/bash", "-c", "export NEO_TOOL_USE_ID=toolu_QQ; x"] } });
  expect(markedPids(fs, "toolu_Q")).toEqual([40]);
});

test("repeat liveness checks revalidate the marker before rescanning the host, even on PID reuse", async () => {
  const { runningCallAlive } = await import("../src/engine/proc-tree");
  const table = { 12: { ppid: 1, env: M("a") }, 15: { ppid: 1, env: M("other") } };
  const fs = fakeProc(table);
  const list = fs.list;
  let scans = 0;
  fs.list = () => { scans++; return list(); };
  const calls = [{ toolUseId: "a", tool: "Bash", since: 0, summary: "" }];
  for (let i = 0; i < 10; i++) expect(runningCallAlive(calls, fs)).toBe(true);
  expect(scans).toBe(1);
  table[12].env = M("ab");
  table[15].env = M("a");
  expect(runningCallAlive(calls, fs)).toBe(true);
  expect(scans).toBe(2);
  table[15].env = M("other");
  expect(runningCallAlive(calls, fs)).toBe(false);
  expect(scans).toBe(3);
});

test("the first status check looks under the worker before scanning unrelated host processes", async () => {
  const { runningCallAlive } = await import("../src/engine/proc-tree");
  const table = {
    10: { ppid: process.pid },
    11: { ppid: 10, argv: ["bash", "-c", "export NEO_TOOL_USE_ID=example; build"] },
    12: { ppid: 10, env: M("example_other") },
    13: { ppid: 1, env: M("other") },
  };
  const fs = fakeProc(table);
  const list = fs.list;
  let scans = 0;
  fs.list = () => { scans++; return list(); };
  fs.children = pid => pid === process.pid ? [10] : pid === 10 ? [11, 12] : [];
  const calls = [{ toolUseId: "example", tool: "Bash", since: 0, summary: "" }];
  expect(runningCallAlive(calls, fs)).toBe(true);
  expect(scans).toBe(0);
  table[11].argv = ["ls"];
  table[13].env = M("example");
  expect(runningCallAlive(calls, fs)).toBe(true);
  expect(scans).toBe(1);
  // A control operation has to find *all* marked processes, including detached ones.
  table[11].argv = ["bash", "-c", "export NEO_TOOL_USE_ID=example; build"];
  expect(markedPids(fs, "example")).toEqual([11, 13]);
  expect(scans).toBe(2);
});

test("tools that never receive a shell marker do not scan the process table", async () => {
  const { runningCallAlive } = await import("../src/engine/proc-tree");
  const fs = fakeProc({});
  let scans = 0;
  fs.list = () => { scans++; return []; };
  for (const tool of ["Read", "Write", "Agent", "Codex"]) {
    expect(runningCallAlive([{ tool, toolUseId: "other", since: 0, summary: "" }], fs)).toBe(false);
  }
  expect(scans).toBe(0);
});

test("controlTool stops a BACKGROUND call by id (and by default when it is the only one); background on it is refused", async () => {
  const stops: string[] = [];
  const r = rig(claudeTools({ running: () => [], liveBackground: () => [{ toolUseId: "toolu_L", taskId: "t1", waitLoop: { since: 7, names: [] } }], stop: async (id: string) => (stops.push(id), { ok: true, taskId: "t1" }) }));
  const deps = { registry: r.registry, ledger: r.ledger, reply: r.reply, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {} };
  const bg = await controlTool(deps, { sessionId: r.s.id, toolUseId: "toolu_L", action: "background", by: { kind: "company" } });
  expect(bg).toMatchObject({ ok: false, outcome: "not_running" });
  expect(bg.text).toContain("already in the background");
  const out = await controlTool(deps, { sessionId: r.s.id, toolUseId: "toolu_L", action: "stop", by: { kind: "engine", reason: "too long" }, note: "NOTE." });
  expect(out).toMatchObject({ ok: true, outcome: "stopped", toolUseId: "toolu_L", command: "wait loop t1 (background)" });
  expect(r.steers[0]).toBe("steer: Neo stopped your wait loop (too long). NOTE. Do not start another polling loop: end your turn and the SDK wakes you when a background task ends, or read the file once.");
  expect(r.ledger.listEvents({ kind: "tool_control" }).find((e) => (e.data as { action?: string }).action === "stop")!.data).toMatchObject({ by: "engine", outcome: "stopped" });
  expect(r.lines[0]).toContain("Neo's wait-loop guard");
  expect(stops).toEqual(["toolu_L"]);
});

test("controlByProject: a lone background loop with no id or pick is stopped; with a running call it is listed", async () => {
  const { controlByProject } = await import("../src/engine/tool-control");
  const bgOnly = rig(claudeTools({ running: () => [], liveBackground: () => [{ toolUseId: "toolu_L", taskId: "t1", waitLoop: { since: 7, names: [] } }, { taskId: "t2" }] }));
  const mk = (r: ReturnType<typeof rig>) => ({ registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {}, now: () => 65_000 });
  expect(await controlByProject(mk(bgOnly), { project: "eticket-v3", action: "stop", by: { kind: "company" } })).toMatchObject({ ok: true, toolUseId: "toolu_L" });
  const both = rig(claudeTools({ liveBackground: () => [{ toolUseId: "toolu_L", taskId: "t1", waitLoop: { since: 7, names: [] } }] }));
  const list = await controlByProject(mk(both), { project: "eticket-v3", action: "stop", by: { kind: "company" } });
  expect(list.ok).toBe(false);
  expect(list.text).toContain("2. Bash 1m: wait loop t1 (background)");
});

test("controlByProject: two background calls list as two distinct lines with real ages", async () => {
  const { controlByProject } = await import("../src/engine/tool-control");
  const r = rig(claudeTools({
    running: () => [],
    liveBackground: () => [
      { toolUseId: "toolu_X", taskId: "bx1", since: 5_000 },
      { toolUseId: "toolu_Y", taskId: "bw2", since: 35_000, waitLoop: { since: 35_000, names: [] } },
    ],
  }));
  const deps = { registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {}, now: () => 65_000 };
  const list = await controlByProject(deps, { project: "eticket-v3", action: "stop", by: { kind: "operator", surface: "command" } });
  const lines = list.text.split("\n").filter((l) => /^\d\. /.test(l));
  expect(lines).toHaveLength(2);
  expect(new Set(lines).size).toBe(2);
  expect(lines[0]).toContain("background task bx1 (background)");
  expect(lines[1]).toContain("wait loop bw2 (background)");
  expect(list.text).not.toContain("493");
});

// ADR-0167: the pid lookup the hung-holder rule shares with a stop.
const lookup = (proc: ProcFs, docker: DockerApi = fakeDocker([])) => callPids({ cfg: DEFAULT_TOOL_CONTROL_CFG, proc, docker }, { toolUseId: "toolu_A" });
const execDocker = () => fakeDocker([{ id: "e1", running: true, pid: 900, cmd: ["psql"] }]);

test("callPids: attached marked processes, detached ones apart, and the docker exec processes", async () => {
  const fs = fakeProc({
    20: { ppid: 5, env: M("toolu_A"), argv: ["bash", "-c", "x"] },
    21: { ppid: 20, env: M("toolu_A"), argv: ["docker", "exec", "eticket-db", "psql"] },
    30: { ppid: 1, env: M("toolu_A"), argv: ["tmux"] },
    900: { ppid: 1, argv: ["psql"] },
    901: { ppid: 900, argv: ["psql-child"] },
  });
  const out = await lookup(fs, execDocker());
  expect(out.host.sort((a, b) => a - b)).toEqual([20, 21]);
  expect(out.detached).toEqual([30]);
  expect(out.container.sort((a, b) => a - b)).toEqual([900, 901]);
  expect(out.unknown).toBe(false);
});

test("callPids: a container lookup that finds nothing, or a docker client other than exec, is unknown", async () => {
  const missing = fakeProc({ 21: { ppid: 20, env: M("toolu_A"), argv: ["docker", "exec", "gone", "psql"] } });
  expect((await lookup(missing)).unknown).toBe(true);
  for (const argv of [["docker", "build", "."], ["docker", "compose", "up"], ["/usr/bin/docker", "run", "img"], ["docker-compose", "up"], ["podman", "build", "."]]) {
    const fs = fakeProc({ 20: { ppid: 5, env: M("toolu_A"), argv: ["bash"] }, 21: { ppid: 20, argv } });
    expect((await lookup(fs)).unknown).toBe(true);
  }
});

test("callPids: the compose plugin child of a resolved compose exec is not a second, unknown client", async () => {
  const docker: DockerApi = { get: async (p) => (p.startsWith("/containers/json") ? [{ Id: "c1", Labels: { "com.docker.compose.project.working_dir": "/w" } }] : p.startsWith("/containers/") ? { ExecIDs: ["e1"] } : { Running: true, Pid: 900, ProcessConfig: { entrypoint: "psql", arguments: [] } }) };
  const fs = fakeProc({
    21: { ppid: 20, env: M("toolu_A"), argv: ["docker", "compose", "exec", "db", "psql"], cwd: "/w" },
    22: { ppid: 21, env: M("toolu_A"), argv: ["/usr/libexec/docker/cli-plugins/docker-compose", "compose", "exec", "db", "psql"], cwd: "/w" },
    900: { ppid: 1, argv: ["psql"] },
  });
  expect(await lookup(fs, docker)).toMatchObject({ unknown: false, container: [900] });
});

test("an engine stop of a silent command: its own wording, no command text in the event or the worker's steer", async () => {
  const r = rig(claudeTools());
  const out = await controlTool(
    { registry: r.registry, ledger: r.ledger, reply: r.reply, cfg: DEFAULT_TOOL_CONTROL_CFG, proc: fakeProc({}), sleep: async () => {} },
    { sessionId: r.s.id, toolUseId: "toolu_A", action: "stop", by: { kind: "engine", reason: "it was silent and used no CPU", hung: true } },
  );
  expect(out.ok).toBe(true);
  expect(r.steers[0]).toContain("Neo stopped your command (it was silent and used no CPU)");
  expect(r.steers[0]).not.toContain("git push");
  expect(r.steers[0]).not.toContain("wait loop");
  const ev = r.ledger.listEvents({ kind: "tool_control" })[0]!;
  expect(ev.data).toMatchObject({ by: "engine", toolUseId: "toolu_A", outcome: "stopped" });
  expect(JSON.stringify(ev.data)).not.toContain("git push");
  expect(r.lines[0]).not.toContain("wait-loop");
});

/** One marked process of toolu_A; `alive` and `signal` are fakes. */
function oneProcess() {
  const sent: number[] = [];
  return { sent, deps: { proc: fakeProc({ 40: { ppid: 5, env: M("toolu_A"), argv: ["sleep", "inf"] } }), signal: (p: number) => (sent.push(p), true), alive: () => false, sleep: async () => {} } };
}
const stopReq = { sessionId: "s1", toolUseId: "toolu_A", action: "stop" as const, by: { kind: "operator" as const, surface: "web" as const } };

test("stop: an SDK stop that never answers, or throws, still kills the call's processes and says so", async () => {
  for (const stop of [() => new Promise<never>(() => {}), async () => { throw new Error("boom"); }]) {
    const r = rig(claudeTools({ stop }));
    const p = oneProcess();
    const out = await controlTool({ registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, reply: r.reply, stopWaitMs: 15, ...p.deps }, stopReq);
    expect(p.sent).toEqual([40]);
    expect(out).toMatchObject({ ok: true, outcome: "stopped" });
    expect(out.text).toContain("the SDK did not confirm the stop");
    expect(out.text).not.toContain("the session goes on");
    expect(r.lines.join("\n")).toContain("the SDK did not confirm the stop");
    expect(r.ledger.listEvents({ kind: "tool_control" })[0]!.data).toMatchObject({ outcome: "stopped", sdkUnconfirmed: true });
  }
});

test("stop: the SDK wait is a real timer, so an instant fake sleep does not end it", async () => {
  const r = rig(claudeTools({ stop: async () => (await Bun.sleep(10), { ok: true, taskId: "bx1" }) }));
  const out = await controlTool({ registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, ...oneProcess().deps }, stopReq);
  expect(out.text).toContain("the session goes on");
});

test("stop: no SDK answer and nothing killed is not reported as stopped", async () => {
  const r = rig(claudeTools({ stop: () => new Promise<never>(() => {}) }));
  const out = await controlTool({ registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, stopWaitMs: 15, ...oneProcess().deps, proc: fakeProc({}) }, stopReq);
  expect(out).toMatchObject({ ok: false, outcome: "refused" });
  expect(out.text).toContain("Could not confirm the stop");
});

test("stop: a Codex turn stop that never answers is reported as unconfirmed, not as nothing running", async () => {
  const r = rig(claudeTools({ provider: "codex", stop: () => new Promise<never>(() => {}) }));
  const out = await controlTool({ registry: r.registry, ledger: r.ledger, cfg: DEFAULT_TOOL_CONTROL_CFG, stopWaitMs: 15 }, stopReq);
  expect(out).toMatchObject({ ok: false, outcome: "refused" });
  expect(out.text).toContain("Could not confirm the stop");
});
