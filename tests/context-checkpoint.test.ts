// ADR-0021: a SAFE CHECKPOINT is the only mid-task moment the engine may hand a session off — work
// committed (a commit just succeeded, or the plan marked a step done) and a clean tree. The watch is
// fed raw stream facts and arms the governor-hook steer; the resume probe measures orientation.
import { test, expect } from "bun:test";
import { createCheckpointWatch, createResumeProbe, steerAllows } from "../src/engine/context-checkpoint";
import { checkpointSteer, neoNotePath, type ContextPolicyCfg } from "../src/engine/context-policy";

const FOLDER = "/home/proj";
const CFG: ContextPolicyCfg = {
  sweetSpotPct: 0.4,
  checkpointPct: 0.6,
  emergencyPct: 0.9,
  handoffNoteMaxChars: 20_000,
  handoffOrientationMaxSteps: 70,
  maxTurns: 200,
  maxAgeMs: 604_800_000,
  handoffTimeoutMs: 180_000,
  staleResumePct: 0.35,
  cacheTtlFallbackMs: 3_600_000,
  cacheTtlMinObservations: 5,
};
const OPUS = "claude-opus-5-5";
const usage = (tokens: number) => ({ input_tokens: 2, cache_read_input_tokens: tokens - 2, cache_creation_input_tokens: 0 });

function watch(over: { uncommitted?: string[] | undefined; cfg?: Partial<ContextPolicyCfg>; windows?: Record<string, number> } = {}) {
  const armed: unknown[] = [];
  const w = createCheckpointWatch({
    folder: FOLDER,
    cfg: { ...CFG, ...over.cfg },
    windows: () => over.windows ?? { [OPUS]: 1_000_000 },
    now: () => 42,
    uncommitted: () => ("uncommitted" in over ? over.uncommitted : []),
    onArm: (a) => void armed.push(a),
  });
  return { w, armed };
}

function commit(w: ReturnType<typeof watch>["w"], id: string, isError = false) {
  w.onToolUse(id, "Bash", { command: 'git commit -m "phase 2"' });
  w.onToolResult(id, isError);
}

test("a successful commit at a heavy occupancy with a clean tree arms the checkpoint once", () => {
  const { w, armed } = watch();
  w.onUsage(OPUS, usage(650_000));
  commit(w, "c1");
  expect(w.armed()).toEqual({ at: 42, occupancy: 0.65, decision: { verdict: "handoff", reason: "heavy", band: "heavy" } });
  commit(w, "c2");
  expect(armed).toHaveLength(1);
});

test("no arming below the checkpoint line, on a dirty tree, outside git, on an unknown window, or on a failed commit", () => {
  const below = watch();
  below.w.onUsage(OPUS, usage(500_000));
  commit(below.w, "c");
  expect(below.w.armed()).toBeUndefined();

  for (const over of [{ uncommitted: ["src/a.ts"] }, { uncommitted: undefined }, { windows: {} }]) {
    const { w } = watch(over);
    w.onUsage(OPUS, usage(650_000));
    commit(w, "c");
    expect(w.armed()).toBeUndefined();
  }

  const failed = watch();
  failed.w.onUsage(OPUS, usage(650_000));
  commit(failed.w, "c", true);
  expect(failed.w.armed()).toBeUndefined();
});

test("a checkpointPct of 1 or more turns mid-task handoffs off", () => {
  const { w } = watch({ cfg: { checkpointPct: 1 } });
  w.onUsage(OPUS, usage(850_000));
  commit(w, "c");
  expect(w.armed()).toBeUndefined();
});

test("a completed plan step is a checkpoint, and the plan's growth projects the overflow", () => {
  const { w } = watch();
  const plan = (done: number) => ({ todos: Array.from({ length: 5 }, (_, i) => ({ content: `s${i}`, status: i < done ? "completed" : "pending", activeForm: "x" })) });
  w.onUsage(OPUS, usage(300_000));
  w.onToolUse("p1", "TodoWrite", plan(0)); // the plan's starting point: 30%, 0 of 5 done
  w.onUsage(OPUS, usage(450_000));
  w.onToolUse("p2", "TodoWrite", plan(1)); // 45% after one step → +15% per step × 4 left = 105%
  expect(w.armed()?.decision.reason).toBe("projected-overflow");
});

test("a plan step inside the sweet spot never arms, whatever the projection", () => {
  const { w } = watch();
  const plan = (done: number) => ({ todos: Array.from({ length: 10 }, (_, i) => ({ content: `s${i}`, status: i < done ? "completed" : "pending" })) });
  w.onUsage(OPUS, usage(50_000));
  w.onToolUse("p1", "TodoWrite", plan(0));
  w.onUsage(OPUS, usage(350_000));
  w.onToolUse("p2", "TodoWrite", plan(1));
  expect(w.armed()).toBeUndefined();
});

test("steerAllows: only what writing and committing the note needs", () => {
  const ok = (tool: string, input: unknown) => steerAllows(FOLDER, tool, input);
  expect(ok("Read", { file_path: "/home/proj/src/a.ts" })).toBe(true);
  expect(ok("Grep", { pattern: "x" })).toBe(true);
  // ADR-0029: Neo's note, outside the repo — never the project's own HANDOFF.md
  expect(ok("Write", { file_path: neoNotePath("/home/proj"), content: "n" })).toBe(true);
  expect(ok("Edit", { file_path: neoNotePath("/home/proj"), old_string: "a", new_string: "b" })).toBe(true);
  expect(ok("Write", { file_path: "/home/proj/HANDOFF.md", content: "n" })).toBe(false);
  expect(ok("Write", { file_path: "/home/proj/src/a.ts", content: "x" })).toBe(false);
  expect(ok("Write", { file_path: "/home/proj/sub/HANDOFF.md", content: "x" })).toBe(false);
  expect(ok("Bash", { command: "git add HANDOFF.md && git commit -m 'handoff'" })).toBe(true);
  expect(ok("Bash", { command: "git status; git log -1" })).toBe(true);
  expect(ok("Bash", { command: "git commit -m x && rm -rf y" })).toBe(false);
  expect(ok("Bash", { command: "git commit -m $(rm -rf y)" })).toBe(false);
  expect(ok("Bash", { command: "npm test" })).toBe(false);
  expect(ok("Bash", { command: "git push" })).toBe(false);
  expect(ok("Bash", { command: "git status & rm -rf src" })).toBe(false); // a lone & runs both
  expect(ok("Bash", { command: "git log --output=src/a.ts" })).toBe(false); // log can write files
  expect(ok("Bash", { command: "git branch -D main" })).toBe(false); // branch can delete
  expect(ok("Bash", { command: "git rev-parse --abbrev-ref HEAD" })).toBe(true);
  expect(ok("mcp__neo__dispatch", {})).toBe(false);
  expect(ok("Task", { prompt: "go on" })).toBe(false);
});

test("an armed watch steers every other tool to the note; an unarmed one has no opinion", () => {
  const { w } = watch();
  expect(w.steer("Edit", { file_path: "/home/proj/a.ts" })).toBeUndefined();
  w.onUsage(OPUS, usage(650_000));
  commit(w, "c");
  expect(w.steer("Edit", { file_path: "/home/proj/a.ts" })).toBe(checkpointSteer(0.65, "/home/proj"));
  expect(w.steer("Write", { file_path: neoNotePath("/home/proj") })).toBeUndefined(); // ADR-0029: Neo's note, outside the repo
  w.disarm();
  expect(w.steer("Edit", { file_path: "/home/proj/a.ts" })).toBeUndefined();
});

test("the resume probe counts model calls up to the first edit or commit, once", () => {
  const hits: unknown[] = [];
  const p = createResumeProbe((r) => void hits.push(r));
  p.onUsage();
  p.onToolUse("r", "Read", { file_path: "/x" });
  p.onUsage();
  expect(p.report()).toEqual({ productive: false, steps: 2 });
  p.onUsage();
  p.onToolUse("e", "Edit", { file_path: "/x" });
  p.onUsage();
  p.onToolUse("e2", "Edit", { file_path: "/y" });
  expect(hits).toEqual([{ productive: true, steps: 3 }]);
  expect(p.report()).toEqual({ productive: true, steps: 3 });
});

test("a commit is a productive action for the probe", () => {
  const p = createResumeProbe();
  p.onUsage();
  p.onToolUse("c", "Bash", { command: "git commit -am wip" });
  expect(p.report()).toEqual({ productive: true, steps: 1 });
});

test("C.4 the watch ignores a helper agent's frame: occupancy is unchanged", () => {
  const { w } = watch();
  w.onUsage(OPUS, usage(300_000), true);
  expect(w.occupancy()).toBeCloseTo(0.3, 6);
  w.onUsage(OPUS, usage(900_000), false);
  expect(w.occupancy()).toBeCloseTo(0.3, 6);
  w.onUsage(OPUS, usage(400_000)); // unmarked frames still count
  expect(w.occupancy()).toBeCloseTo(0.4, 6);
});


test("launch budget enables the first-turn checkpoint and observed session capacity takes precedence", () => {
  const make = (windows: Record<string, number>) => createCheckpointWatch({ folder: FOLDER, cfg: CFG, windows: () => windows, launchWindowTokens: 1000000, uncommitted: () => [] });
  const first = make({});
  first.onUsage(OPUS, usage(650000));
  commit(first, "c1");
  expect(first.armed()?.occupancy).toBe(0.65);
  const observed = make({ [OPUS]: 200000 });
  observed.onUsage(OPUS, usage(130000));
  commit(observed, "c2");
  expect(observed.armed()?.occupancy).toBe(0.65);
});

test("model transition requests use clean checkpoint even below context thresholds", () => {
  const { w, armed } = watch();
  w.requestHandoff();
  expect(w.armed()).toBeDefined();
  expect(w.steer("Write", { file_path: "/home/proj/implementation.ts" })).toContain("Do NOT start the next step");
  w.requestHandoff();
  expect(armed).toHaveLength(1);
});

test("dirty model transition defers arming and blocks next implementation until commit", () => {
  let dirty = ["owned.ts"];
  const w = createCheckpointWatch({ folder: FOLDER, cfg: CFG, windows: () => ({}), uncommitted: () => dirty });
  w.requestHandoff();
  expect(w.armed()).toBeUndefined();
  expect(w.steer("Edit", { file_path: "/home/proj/next.ts" })).toContain("Do NOT start the next step");
  w.onToolUse("commit", "Bash", { command: "git commit -am step" });
  dirty = [];
  w.onToolResult("commit", false);
  expect(w.armed()).toBeDefined();
});


test("helper commit and TodoWrite frames cannot arm the parent checkpoint", () => {
  const { w } = watch();
  w.onUsage(OPUS, usage(650000), true);
  w.onToolUse("child-commit", "Bash", { command: "git commit -m child" }, false);
  w.onToolResult("child-commit", false, false);
  w.onToolUse("child-plan", "TodoWrite", { todos: [{ status: "pending" }] }, false);
  w.onToolUse("child-plan", "TodoWrite", { todos: [{ status: "completed" }] }, false);
  expect(w.armed()).toBeUndefined();
  commit(w, "parent-commit");
  expect(w.armed()).toBeDefined();
});

for (const windows of [{ [OPUS]: 1000000 }, {}] as Array<Record<string, number>>) test(`absolute count arms at a clean safe point with ${Object.keys(windows).length ? "known" : "unknown"} capacity`, () => {
  const { w } = watch({ cfg: { checkpointTokens: 200000, checkpointPct: 1 }, windows });
  w.onUsage(OPUS, usage(199999)); commit(w, "before");
  expect(w.armed()).toBeUndefined();
  w.onUsage(OPUS, usage(200000)); commit(w, "exact");
  expect(w.armed()?.decision).toMatchObject({ verdict: "handoff", reason: "absolute-checkpoint" });
});

test("absolute count never arms from absent/invalid/helper usage, helper tools/results, dirty work or pending helper boundaries", () => {
  for (const context of [{}, { input_tokens: -1 }, { input_tokens: NaN }, { input_tokens: Number.MAX_VALUE, cache_read_input_tokens: Number.MAX_VALUE }] as Array<Record<string, number>>) {
    const { w } = watch({ cfg: { checkpointTokens: 200000 } });
    w.onUsage(OPUS, context); commit(w, "absent");
    expect(w.armed()).toBeUndefined();
  }
  const { w } = watch({ cfg: { checkpointTokens: 200000 } });
  w.onUsage(OPUS, usage(250000), false); commit(w, "helper-usage");
  expect(w.armed()).toBeUndefined();
  w.onUsage(OPUS, usage(250000), true);
  w.onToolUse("helper", "Bash", { command: "git commit -m helper" }, false);
  w.onToolResult("helper", false, false);
  expect(w.armed()).toBeUndefined();
  w.onToolUse("main", "Bash", { command: "git commit -m main" }, true);
  w.onToolResult("main", false, false);
  expect(w.armed()).toBeUndefined();
  w.onToolResult("main", false, true);
  expect(w.armed()?.decision.reason).toBe("absolute-checkpoint");
  for (const uncommitted of [["owned.ts"], undefined]) {
    const dirty = watch({ cfg: { checkpointTokens: 200000 }, uncommitted });
    dirty.w.onUsage(OPUS, usage(200000)); commit(dirty.w, "dirty");
    expect(dirty.w.armed()).toBeUndefined();
  }
});

test("pending foreground and background helpers hold parent checkpoints until completion and a new parent boundary", () => {
  for (const background of [false, true]) {
    const { w } = watch({ cfg: { checkpointTokens: 200000 } });
    w.onUsage(OPUS, usage(250000), true);
    w.onToolUse("helper", "Agent", { run_in_background: background }, true);
    if (background) w.onToolResult("helper", false, true, "Async agent launched successfully."); // receipt can precede task_started
    commit(w, "while-pending");
    expect(w.pending()).toBe(true);
    expect(w.armed()).toBeUndefined();
    w.onTask({ subtype: "task_started", task_id: "t1", tool_use_id: "helper", task_type: "local_agent" });
    w.onToolResult("helper", false, true);
    expect(w.pending()).toBe(true);
    w.onTask({ subtype: "task_notification", task_id: "t1", tool_use_id: "helper", status: "completed" });
    expect(w.armed()).toBeUndefined(); // a helper's completion never becomes a parent checkpoint
    expect(w.pending()).toBe(false);
    commit(w, "after-completion");
    expect(w.armed()?.decision.reason).toBe("absolute-checkpoint");
  }
});

test("ordinary Bash diagnostic background phrases cannot forge pending helper receipts", () => {
  const { w } = watch({ cfg: { checkpointTokens: 200000 } });
  w.onUsage(OPUS, usage(250000));
  w.onToolUse("log", "Bash", { command: "cat test.log" });
  w.onToolResult("log", false, true, "diagnostic: async agent running in background was logged yesterday");
  expect(w.pending()).toBe(false);
  commit(w, "safe");
  expect(w.armed()?.decision.reason).toBe("absolute-checkpoint");
});

test("terminal helper notification before its receipt cannot resurrect pending work", () => {
  const { w } = watch({ cfg: { checkpointTokens: 200000 } });
  w.onUsage(OPUS, usage(250000));
  w.onToolUse("helper", "Agent", { run_in_background: true });
  w.onTask({ subtype: "task_started", task_id: "fast", tool_use_id: "helper", task_type: "local_agent" });
  w.onTask({ subtype: "task_notification", task_id: "fast", tool_use_id: "helper", status: "completed" });
  w.onToolResult("helper", false, true, "Async agent launched successfully.");
  w.onTask({ subtype: "task_started", task_id: "fast", tool_use_id: "helper", task_type: "local_agent" });
  expect(w.pending()).toBe(false);
  expect(w.armed()).toBeUndefined();
  commit(w, "after");
  expect(w.armed()?.decision.reason).toBe("absolute-checkpoint");
});

test("trusted successful safe boundaries reuse checkpoint and productive action transitions", () => {
  const native = watch();
  const trusted = watch();
  native.w.onUsage(OPUS, usage(650_000));
  trusted.w.onUsage(OPUS, usage(650_000));
  commit(native.w, "commit");
  trusted.w.onSafeBoundary();
  expect(trusted.w.armed()).toEqual(native.w.armed());
  const reports: unknown[] = [];
  const probe = createResumeProbe((r) => reports.push(r));
  probe.onUsage();
  probe.onProductive();
  probe.onProductive();
  expect(reports).toEqual([{ productive: true, steps: 1 }]);
});

test("trusted boundary retains dirty tree, unreadable tree and pending helper holds", () => {
  for (const dirty of [["src/unfinished.ts"], undefined]) {
    const r = watch({ uncommitted: dirty });
    r.w.onUsage(OPUS, usage(650_000));
    r.w.onSafeBoundary();
    expect(r.w.armed()).toBeUndefined();
  }
  const r = watch();
  r.w.onUsage(OPUS, usage(650_000));
  r.w.onToolUse("helper", "Agent", {});
  r.w.onSafeBoundary();
  expect(r.w.armed()).toBeUndefined();
  r.w.onToolResult("helper", false);
  r.w.onSafeBoundary();
  expect(r.w.armed()).toBeDefined();
});
