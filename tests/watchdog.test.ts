import { test, expect } from "bun:test";
import { describeSession, stateOf } from "../src/engine/session-status";
import { createRegistry } from "../src/engine/registry";
import { sweepStuck } from "../src/engine/watchdog";
import type { SessionControl, SessionInfo } from "../src/types";

function mk(now = 0) {
  const r = createRegistry();
  const s = r.add({ id: "w1", source: "neo", folder: "/p", task: "t", chatId: 1, createdAt: now }, now);
  return { r, s };
}
const OPTS = { stuckAfterMs: 600_000, longTurnAlertMs: 1_200_000, alertRepeatMs: 900_000 };
const control = (over: Partial<SessionControl> = {}): SessionControl => ({
  followUp: () => {},
  interrupt: async () => {},
  queued: () => 0,
  active: () => true,
  ...over,
});

test("a resumed project cannot inherit a lost-idle warning from an earlier turn", () => {
  const { r, s } = mk(0);
  const now = 4_192_158;
  r.noteOutput(s.id, 0);
  r.noteActivity(s.id, "waiting", 100);
  r.setStatus(s.id, "idle");
  r.setStatus(s.id, "running", now - 8_362);
  r.attachControl(s.id, control());
  r.noteHeartbeat(s.id, now - 6_836);
  const alerts: string[] = [];
  const scan = (time: number) => sweepStuck(r, { ...OPTS, now: time, alert: (_, text) => alerts.push(text) });
  expect(scan(now)).toEqual([]);
  expect(s.activity).toBeUndefined();
  expect(s.lastOutputAt).toBe(0);
  expect(s.lastActivityAt).toBe(now - 6_836);
  expect(stateOf(r, s, now)).toBe("working");
  expect(scan(now - 6_836 + OPTS.stuckAfterMs)).toEqual([s]);
  expect(alerts[0]).toContain("no activity");
});

test("a new turn starts its own label and warning clocks without clearing a decision", () => {
  const { r, s } = mk(0);
  const owed = { kind: "decision" as const, label: "question", since: 20 };
  r.noteActivity(s.id, "waiting", 100);
  r.noteSpinning(s.id, { label: "loop", since: 100 });
  r.noteBlocked(s.id, owed);
  r.noteAlert(s.id, 300_000);
  r.noteTurnActive(s.id, 400_000);
  expect(s.blockedOn).toEqual(owed);
  expect(s.alertedAt).toBeUndefined();
  expect(s.spinning).toEqual({ label: "loop", since: 100 }); // dispatch owns multi-turn digest evidence
  r.noteActivity(s.id, "waiting", 400_100);
  r.noteHeartbeat(s.id, 600_000);
  expect(s.activity).toEqual({ label: "waiting", since: 400_100 });
  expect(s.lastActivityAt).toBe(600_000);
});

test("alerts once when an in-turn session shows NO ACTIVITY past stuckAfterMs, with dedup + re-alert", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  const alerts: string[] = [];
  const alert = (_s: SessionInfo, reason: string) => void alerts.push(reason);
  expect(sweepStuck(r, { ...OPTS, now: 300_000, alert })).toHaveLength(0); // not yet
  expect(sweepStuck(r, { ...OPTS, now: 700_000, alert })).toHaveLength(1); // silent 700s > 600s
  expect(alerts[0]).toContain("no activity");
  expect(sweepStuck(r, { ...OPTS, now: 800_000, alert })).toHaveLength(0); // deduped
  expect(sweepStuck(r, { ...OPTS, now: 1_700_000, alert })).toHaveLength(1); // re-alert after alertRepeatMs
});

// The old watchdog judged "silence" by operator-visible output, so a worker mid-generation (a long
// turn writing one huge file) was alerted on as stuck. ANY streamed event is proof of life.
test("a heartbeat alone keeps an in-turn session out of the alert, with no output at all", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "Write: giant-file.ts", 0);
  for (let t = 0; t <= 1_000_000; t += 100_000) r.noteHeartbeat(s.id, t); // partial deltas only
  const alerts: string[] = [];
  expect(sweepStuck(r, { ...OPTS, now: 1_050_000, alert: (_s, reason) => void alerts.push(reason) })).toHaveLength(0);
});

test("a long-but-alive turn is an FYI, never reported as wedged", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "Write: giant-file.ts", 0);
  for (let t = 0; t <= 2_000_000; t += 100_000) r.noteHeartbeat(s.id, t);
  const alerts: string[] = [];
  sweepStuck(r, { ...OPTS, now: 2_050_000, alert: (_s, reason) => void alerts.push(reason) });
  expect(alerts[0]).toContain("still producing activity");
  expect(alerts[0]).not.toContain("wedged");
});

test("alerts when one activity label grinds past longTurnAlertMs even while it keeps pulsing", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "dispatch: gold", 0);
  r.noteHeartbeat(s.id, 1_250_000); // alive -> not "no activity"
  const alerts: string[] = [];
  const out = sweepStuck(r, { ...OPTS, now: 1_300_000, alert: (_s, reason) => void alerts.push(reason) });
  expect(out).toHaveLength(1);
  expect(alerts[0]).toContain("dispatch: gold");
  expect(alerts[0]).toContain("still producing activity"); // an FYI, not a "it is stuck" claim
});

test("never alerts a session that is sitting between turns, however old", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control({ active: () => false }));
  r.noteActivity(s.id, "waiting", 0);
  const alerts: string[] = [];
  const alert = (_s: SessionInfo, reason: string) => void alerts.push(reason);
  expect(sweepStuck(r, { ...OPTS, now: 10_000_000, alert })).toHaveLength(0);
});

// The old blanket exemption was on the LABEL ("waiting"), which made a session wedged AT a turn
// boundary permanently invisible. The exemption must be on the turn state, not the label.
test("alerts a session whose label is 'waiting' but whose turn is genuinely in flight and silent", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "waiting", 0);
  const alerts: string[] = [];
  expect(sweepStuck(r, { ...OPTS, now: 700_000, alert: (_s, reason) => void alerts.push(reason) })).toHaveLength(1);
});

test("never alerts a session that is waiting on the operator", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteBlocked(s.id, { kind: "approval", label: "Write outside project", since: 0 });
  const alerts: string[] = [];
  const alert = (_s: SessionInfo, reason: string) => void alerts.push(reason);
  expect(sweepStuck(r, { ...OPTS, now: 10_000_000, alert })).toHaveLength(0);
});

test("alerts when a session never got its worker attached (a dead prepare step)", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running"); // registered, no control ever attached
  const alerts: string[] = [];
  const out = sweepStuck(r, { ...OPTS, now: 700_000, alert: (_s, reason) => void alerts.push(reason) });
  expect(out).toHaveLength(1);
  expect(alerts[0]).toContain("no worker");
});

test("records the evidence behind an alert before raising it", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "Bash: cp -i a b", 0);
  const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];
  sweepStuck(r, {
    ...OPTS,
    now: 700_000,
    alert: () => {},
    record: (kind, data) => void events.push({ kind, data }),
  });
  expect(events[0]!.kind).toBe("session_stuck");
  expect(events[0]!.data).toMatchObject({ state: "wedged", activity: "Bash: cp -i a b", stdinWait: true });
});

test("a stdin-wait suspect is named in the alert so the hang is diagnosable", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "Bash: cp -i a b", 0);
  const alerts: string[] = [];
  sweepStuck(r, { ...OPTS, now: 700_000, alert: (_s, reason) => void alerts.push(reason) });
  expect(alerts[0]).toContain("stdin");
});

test("never alerts on closed sessions or after errors in the alert callback", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "idle");
  expect(sweepStuck(r, { ...OPTS, now: 10_000_000, alert: () => { throw new Error("boom"); } })).toHaveLength(0);
  r.setStatus(s.id, "running");
  // alert throws -> caught, still counted as alerted (no crash, no throw out of sweepStuck)
  expect(() => sweepStuck(r, { ...OPTS, now: 10_000_000, alert: () => { throw new Error("boom"); } })).not.toThrow();
});

// 3 Dec 2026 (eticket-v3 #1850): the worker's turn ended ("waiting" is the label a `result` sets), but the
// session stayed in turn for 16 h while stream pulses kept it looking alive. That is a fault, not an FYI.
test("in turn on the turn-end label past stuckAfterMs is a lost idle, alerted as stuck and repeated", () => {
  const { r, s } = mk(0);
  r.setStatus(s.id, "running");
  r.attachControl(s.id, control());
  r.noteActivity(s.id, "waiting", 0);
  for (let t = 0; t <= 2_000_000; t += 100_000) r.noteHeartbeat(s.id, t); // pulses keep coming
  const alerts: string[] = [];
  const alert = (_s: SessionInfo, reason: string) => void alerts.push(reason);
  expect(sweepStuck(r, { ...OPTS, now: 500_000, alert })).toHaveLength(0); // under stuckAfterMs
  expect(sweepStuck(r, { ...OPTS, now: 700_000, alert })).toHaveLength(1);
  expect(alerts[0]).toContain("finished its turn");
  expect(alerts[0]).not.toContain("FYI");
  expect(sweepStuck(r, { ...OPTS, now: 1_700_000, alert })).toHaveLength(1); // repeats after alertRepeatMs
});

test("the watchdog distinguishes a marked command from a stale task ID without changing the activity clock", () => {
  const { r, s } = mk();
  r.setStatus(s.id, "running");
  r.noteActivity(s.id, "Bash: build", 0);
  const tools: NonNullable<SessionControl["tools"]> = {
    provider: "claude",
    running: () => [{ toolUseId: "tool_one", tool: "Bash", taskId: "t", summary: "build", since: 0 }],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  };
  r.attachControl(s.id, control({ tools }));
  let alive = true;
  const procFs = { list: () => [11], environ: () => alive ? "NEO_TOOL_USE_ID=tool_one" : undefined,
    cmdline: () => undefined, cwd: () => undefined, ppid: () => undefined };
  const events: string[] = [];
  const alerts: string[] = [];
  const run = (now: number) => sweepStuck(r, { ...OPTS, procFs, now,
    alert: (_, text) => alerts.push(text), record: kind => events.push(kind) });
  run(700_000);
  expect(events).toEqual(["session_long_turn"]);
  expect(alerts[0]).not.toContain("/kill");
  expect(s.lastActivityAt).toBe(0);
  alive = false;
  run(701_000); // A new fault is not hidden by the notice cooldown.
  expect(events.at(-1)).toBe("session_stuck");
  expect(alerts.at(-1)).toContain("wedged");
});

test("a background command holding the turn open is visible to status and the watchdog", () => {
  const { r, s } = mk();
  r.setStatus(s.id, "running");
  r.noteActivity(s.id, "waiting", 0);
  r.attachControl(s.id, control({ tools: {
    provider: "claude", running: () => [], liveBackground: () => [{ toolUseId: "t", taskId: "a" }],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  } }));
  const alerts: string[] = [];
  sweepStuck(r, { ...OPTS, now: 700_000, alert: (_, text) => alerts.push(text) });
  expect(alerts[0]).toContain("command");
  expect(alerts[0]).not.toContain("/kill");
  expect(stateOf(r, s, 700_000, { wedgedAfterMs: 600_000, quietAfterMs: 30_000 })).toBe("quiet");
});

test("an idle turn with background work never claims there is nothing in flight", () => {
  const { r, s } = mk();
  r.setStatus(s.id, "running", 0);
  let running = true;
  r.attachControl(s.id, control({ active: () => false, tools: {
    provider: "claude", running: () => [],
    liveBackground: () => running ? [{ toolUseId: "private-id", taskId: "private-task", log: "private-log" }] : [],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  } }));
  const line = describeSession(r, s, 700_000);
  expect(line).toContain("background task");
  expect(line).not.toMatch(/private|nothing in flight|wedged/);
  expect(sweepStuck(r, { ...OPTS, now: 700_000, alert: () => {} })).toHaveLength(0);
  const notices: string[] = [], events: string[] = [];
  for (const now of [1_200_000, 2_500_000, 6_000_000]) {
    sweepStuck(r, { ...OPTS, now, alert: (_, text) => notices.push(text), record: kind => events.push(kind) });
  }
  expect(events).toEqual(["session_long_turn"]);
  expect(notices[0]).toContain("background task");
  expect(notices[0]).not.toMatch(/private|wedged|\/kill|\/stop/);
  running = false;
  expect(describeSession(r, s, 6_000_001)).toContain("nothing in flight");
});

test("an SDK pulse while waiting for a background tool does not mean a lost idle", () => {
  const { r, s } = mk();
  r.setStatus(s.id, "running");
  r.noteActivity(s.id, "waiting", 0);
  r.noteHeartbeat(s.id, 699_999);
  r.attachControl(s.id, control({ tools: {
    provider: "claude", running: () => [], liveBackground: () => [{ toolUseId: "t", taskId: "a" }],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  } }));
  const alerts: string[] = [];
  sweepStuck(r, { ...OPTS, now: 700_000, alert: (_, text) => alerts.push(text) });
  expect(alerts.join(" ")).not.toContain("never went idle");
});

test("an SDK background file wait is visible between turns and explained once per check", () => {
  const { r, s } = mk();
  r.setStatus(s.id, "running");
  r.noteActivity(s.id, "waiting", 0);
  let since = 0;
  const target = () => ({ toolUseId: "t", taskId: "a", fileWaitSince: since });
  let attached = true;
  let inTurn = false;
  r.attachControl(s.id, control({ active: () => inTurn, tools: {
    provider: "claude", running: () => [], liveBackground: () => attached ? [target()] : [],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  } }));
  const alerts: string[] = [], events: string[] = [];
  const run = (now: number) => sweepStuck(r, { ...OPTS, now,
    alert: (_, text) => alerts.push(text), record: kind => events.push(kind) });
  expect(run(300_000)).toHaveLength(0);
  expect(describeSession(r, s, 700_000)).toContain("file check");
  expect(describeSession(r, s, 700_000)).not.toContain("nothing in flight");
  expect(run(700_000)).toHaveLength(1);
  expect(events).toEqual(["session_file_wait"]);
  expect(alerts[0]).toContain("expected files");
  expect(alerts[0]).not.toMatch(/\/kill|\/stop|wedged/);
  r.noteHeartbeat(s.id, 710_000);
  inTurn = true;
  expect(run(1_750_000)).toHaveLength(0);
  since = 1_800_000;
  expect(run(2_500_000)).toHaveLength(1);
  expect(events).toEqual(["session_file_wait", "session_file_wait"]);
  attached = false;
  expect(run(2_510_000)).toHaveLength(1);
  expect(events.at(-1)).toBe("session_stuck");
  inTurn = false;
  expect(describeSession(r, s, 2_510_000)).toContain("nothing in flight");
});

function silentShell(wait = false) {
  const { r, s } = mk();
  r.setStatus(s.id, "running");
  r.noteActivity(s.id, "Bash: first line of a long script", 0);
  r.attachControl(s.id, control({ tools: {
    provider: "claude",
    running: () => [{ toolUseId: "tool_one", tool: "Bash", taskId: "t", summary: "first line", since: 0, ...(wait && { fileWaitSince: 0 }) }],
    stop: async () => ({ ok: false }), background: async () => ({ ok: false }),
  } }));
  const fs = {
    list: () => [11, 12], children: (_pid: number) => [12],
    environ: (pid: number): string | undefined => pid === 12 ? "NEO_TOOL_USE_ID=tool_one" : undefined,
    cmdline: (pid: number) => pid === 11 ? ["bash", "-c", "export NEO_TOOL_USE_ID=tool_one; example"] : ["reader"],
    ppid: (pid: number) => pid === 12 ? 11 : 1,
    cwd: () => undefined,
    stdinSocket: (_pid: number): string | undefined => "socket:[1234]",
    readingStdin: (pid: number): boolean => pid === 12,
  };
  const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const alerts: string[] = [];
  const run = (now: number) => sweepStuck(r, { ...OPTS, procFs: fs, now,
    alert: (_, text) => alerts.push(text), record: (kind, data) => events.push({ kind, data }) });
  return { r, s, fs, events, alerts, run };
}

test("a foreground file check needs a live matching shell and never hides a subsequent fault or stdin wait", () => {
  const { run, fs, events } = silentShell(true);
  fs.readingStdin = () => false;
  run(700_000);
  expect(events[0]?.kind).toBe("session_file_wait");
  fs.readingStdin = pid => pid === 12;
  run(710_000);
  expect(events[1]?.kind).toBe("session_stdin_wait");
  fs.environ = () => undefined;
  fs.list = () => [];
  run(720_000);
  expect(events.at(-1)?.kind).toBe("session_stuck");
});

test("a verified inherited stdin wait is actionable once, even late in a multiline script", () => {
  const { s, run, events, alerts } = silentShell();
  run(700_000);
  expect(events[0]).toMatchObject({ kind: "session_stdin_wait", data: { liveCommand: true, stdinWait: true } });
  expect(alerts[0]).toContain("waiting for input");
  expect(alerts[0]).toContain("/stop " + s.name);
  expect(alerts[0]).not.toContain("/kill");
  expect(s.lastActivityAt).toBe(0);
  expect(s.alertedAt).toBeUndefined();
  run(1_700_000);
  expect(alerts).toHaveLength(1);
});

test("a concurrent background task cannot mask a verified foreground stdin wait", () => {
  const { r, s, run, events, alerts } = silentShell();
  r.getControl(s.id)!.tools!.liveBackground = () => [{ taskId: "unrelated" }];
  run(700_000);
  run(1_700_000);
  expect(events.map(e => e.kind)).toEqual(["session_stdin_wait"]);
  expect(alerts[0]).toContain("/stop " + s.name);
  expect(alerts[0]).not.toMatch(/unrelated|\/kill/);
  expect(s.lastActivityAt).toBe(0);
});

test("a concurrent background task stays visible without a verified or unique foreground reader", () => {
  for (const other of ["missing", "ambiguous", "unreadable"]) {
    const { r, s, run, fs, events, alerts } = silentShell();
    const tools = r.getControl(s.id)!.tools!;
    tools.liveBackground = () => [{ taskId: "unrelated" }];
    if (other !== "ambiguous") fs.children = () => [];
    if (other === "missing") fs.list = () => [];
    if (other === "unreadable") fs.list = () => { throw new Error("gone"); };
    if (other === "ambiguous") {
      const call = tools.running()[0]!;
      tools.running = () => [call, { ...call, toolUseId: "another" }];
    }
    run(700_000);
    expect(events.map(e => e.kind)).toEqual(["session_long_turn"]);
    expect(alerts[0]).not.toMatch(/\/stop|\/kill/);
  }
});

test("inherited waits require a marked reader, a verified shell parent, the same socket and a read on fd 0", () => {
  for (const mist of ["pipe", "another socket", "another tool", "another parent", "idle", "unreadable"]) {
    const { run, fs, events } = silentShell();
    if (mist === "pipe") fs.stdinSocket = () => undefined;
    if (mist === "another socket") fs.stdinSocket = pid => "socket:[" + pid + "]";
    if (mist === "another tool") fs.environ = () => "NEO_TOOL_USE_ID=tool_one_other";
    if (mist === "another parent") fs.ppid = () => 1;
    if (mist === "idle") fs.readingStdin = () => false;
    if (mist === "unreadable") fs.readingStdin = () => { throw new Error("gone"); };
    run(700_000);
    expect(events[0]).toMatchObject({ kind: "session_long_turn", data: { liveCommand: true, stdinWait: false } });
  }
});

test("the same silent command gives one notice until new evidence or new activity arrives", () => {
  const { r, s, run, fs, events } = silentShell();
  const reading = fs.readingStdin;
  fs.readingStdin = () => false;
  run(700_000);
  run(1_700_000);
  expect(events).toHaveLength(1);
  fs.readingStdin = reading;
  run(1_701_000);
  expect(events.at(-1)?.kind).toBe("session_stdin_wait");
  r.noteHeartbeat(s.id, 1_800_000);
  run(2_900_000);
  expect(events).toHaveLength(3);
});

test("a silent Bash turn without a verifiable process gives one fault, even for hours of silence", () => {
  for (const [label, ages] of [
    ["Bash: python3 - <<'EOF'\np='private/source'…", [10, 26, 42, 58, 73, 89, 540, 589]],
    ["Bash: cd /private/source && python3 - 2>/dev/n…", [10, 25, 41, 56, 72, 87, 103, 118, 134, 149]],
  ] as const) {
    const { r, s } = mk();
    r.setStatus(s.id, "running");
    r.attachControl(s.id, control());
    r.noteActivity(s.id, label, 0);
    const alerts: string[] = [], events: string[] = [];
    for (const age of ages) sweepStuck(r, { ...OPTS, now: age * 60_000,
      alert: (_, text) => alerts.push(text), record: kind => events.push(kind) });
    expect(events).toEqual(["session_stuck"]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("/list");
    expect(alerts[0]).not.toMatch(/\/kill|\/stop|private\/source|python3/);
    expect(s.lastActivityAt).toBe(0);
    expect(stateOf(r, s, 36_000_000)).toBe("wedged");
  }
});

test("a missing marker cannot hide a confirmed input wait or repeat on intermittent process reads", () => {
  const { r, s, run, fs, alerts, events } = silentShell();
  const { environ, cmdline } = fs;
  let visible = false;
  fs.environ = pid => visible ? environ(pid) : undefined;
  fs.cmdline = pid => visible ? cmdline(pid) : [];
  run(700_000);
  expect(events[0]).toMatchObject({ kind: "session_stuck", data: { liveCommand: false, shellProcessUnconfirmed: true } });
  visible = true;
  run(701_000);
  expect(events[1]?.kind).toBe("session_stdin_wait");
  expect(alerts[1]).toContain("/stop");
  visible = false;
  run(1_700_000);
  visible = true;
  run(2_700_000);
  expect(events).toHaveLength(2);
  expect(alerts.join(" ")).not.toContain("/kill");
  // A new turn can have the same label and no marker again.
  visible = false;
  r.noteTurnActive(s.id, 2_800_000);
  r.noteActivity(s.id, "Bash: first line of a long script", 2_800_001);
  run(3_500_000);
  expect(events.map(e => e.kind)).toEqual(["session_stuck", "session_stdin_wait", "session_stuck"]);
});

test("a pending Bash call identifies a command even if another label overwrote it, never liveness", () => {
  const { r, s, run, fs, alerts, events } = silentShell();
  r.noteActivity(s.id, "thinking", 1);
  fs.list = () => { throw new Error("unreadable"); };
  fs.environ = () => undefined;
  run(700_000);
  run(1_700_000);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: "session_stuck", data: { state: "wedged", liveCommand: false } });
  expect(alerts[0]).not.toContain("/kill");
  r.noteHeartbeat(s.id, 1_800_000);
  run(2_900_000);
  expect(events).toHaveLength(2);
});
