// ADR-0058: the runner knows each running tool call (and its SDK task) of a session.
import { test, expect } from "bun:test";
import { createToolCalls, markCommand, MARKER_ENV, logPathOf } from "../src/engine/tool-calls";

test("background membership replaces missed events without granting command control", () => {
  const c = createToolCalls();
  const snapshot = (tasks: unknown) => c.onTask({ subtype: "background_tasks_changed", tasks });
  c.onToolUse("t", "Bash", { command: "true" });
  c.onTask({ subtype: "task_started", task_id: "job", tool_use_id: "t" });
  c.onToolResult("t", "Output is being written to: /tmp/job.output");
  snapshot([{ task_id: "job" }]);
  expect(c.liveBackground()).toEqual([{ taskId: "job", toolUseId: "t", log: "/tmp/job.output", since: expect.any(Number) }]);
  snapshot([{ task_id: "unknown", description: "private" }, { task_id: "watch", ambient: true }]);
  expect(c.liveBackground()).toEqual([{ taskId: "unknown" }]);
  expect(c.liveTasks()).toBe(1);
  expect(c.taskOf("t")).toBeUndefined();
  expect(c.taskOf("unknown")).toBeUndefined();
  // An incomplete snapshot is not evidence that work ended.
  for (const bad of [null, {}, [{}], [{ task_id: "bad", ambient: "yes" }], [{ task_id: "" }]]) {
    snapshot(bad);
    expect(c.liveBackground()).toEqual([{ taskId: "unknown" }]);
  }
  snapshot([]);
  expect(c.liveTasks()).toBe(0);
  expect(c.liveBackground()).toEqual([]);
});

test("background membership survives reordered events and never hides a foreground call", () => {
  const c = createToolCalls();
  const item = { task_id: "job", run_id: "002" };
  c.onTask({ subtype: "background_tasks_changed", tasks: [item] });
  c.onTask({ subtype: "task_started", tool_use_id: "old", task_id: "job", run_id: "001", is_backgrounded: true });
  c.onToolResult("old", "Output is being written to: /tmp/old.output");
  expect(c.liveBackground()).toEqual([{ taskId: "job" }]);
  expect(c.taskOf("old")).toBeUndefined();
  c.onTask({ subtype: "task_notification", ...item });
  expect(c.liveTasks()).toBe(1);
  c.onToolUse("fg", "Bash", { command: "true" });
  c.onTask({ subtype: "task_started", tool_use_id: "fg", task_id: "foreground", is_backgrounded: false });
  expect(c.liveTasks()).toBe(2);
  c.onTask({ subtype: "background_tasks_changed", tasks: [] });
  expect(c.liveBackground()).toEqual([]);
  expect(c.taskOf("fg")).toBe("foreground");
  expect(c.liveTasks()).toBe(1);
  c.onToolResult("fg");
  expect(c.liveTasks()).toBe(0);
});

test("a completion without a tool id ends only its own task and run on older streams", () => {
  const c = createToolCalls();
  for (const id of ["one", "two"]) {
    c.onToolUse(id, "Bash", { command: "true" });
    c.onTask({ subtype: "task_started", task_id: id, tool_use_id: id, run_id: "002" });
    c.onToolResult(id, "Output is being written to: /tmp/" + id + ".output");
  }
  for (const wrong of [{ task_id: "other", run_id: "002" }, { task_id: "one", run_id: "001" }]) {
    c.onTask({ subtype: "task_notification", tool_use_id: "one", ...wrong });
    expect(c.liveTasks()).toBe(2);
  }
  c.onTask({ subtype: "task_notification", task_id: "one", run_id: "002", output_file: "/tmp/new.output" });
  expect(c.taskOf("one")).toBeUndefined();
  expect(c.logOf("one")).toBe("/tmp/new.output");
  expect(c.liveBackground().map(t => t.taskId)).toEqual(["two"]);
});

test("legacy streams can identify a background task without English output or a log path", () => {
  const c = createToolCalls();
  c.onToolUse("t", "Bash", { command: "true" });
  c.onTask({ subtype: "task_started", task_id: "job", tool_use_id: "t", is_backgrounded: true });
  c.onToolResult("t", "launched");
  expect(c.liveBackground()).toEqual([{ taskId: "job", toolUseId: "t", since: expect.any(Number) }]);
  c.onTask({ subtype: "task_notification", task_id: "job", status: "completed" });
  expect(c.liveBackground()).toEqual([]);
  c.onTask({ subtype: "task_started", task_id: "watch", tool_use_id: "other", is_backgrounded: true, ambient: true });
  expect(c.liveTasks()).toBe(0);
});

test("the start of a file check survives backgrounding without retaining its command in background status", () => {
  const c = createToolCalls(() => 123);
  const command = "echo start\nuntil ls /private-name/out-*.txt; do sleep 1; done";
  c.onToolUse("watch", "Bash", { command });
  expect(c.running()[0]?.fileWaitSince).toBe(123);
  c.onTask({ subtype: "task_started", task_id: "job", tool_use_id: "watch" });
  c.onToolResult("watch", "Output is being written to: /tmp/task.output. If needed…");
  expect(c.liveBackground()).toEqual([{ toolUseId: "watch", taskId: "job", log: "/tmp/task.output", since: 123, fileWaitSince: 123, waitLoop: { since: 123, names: [] } }]);
  c.onTask({ subtype: "task_notification", task_id: "job", tool_use_id: "watch" });
  expect(c.liveBackground()).toEqual([]);
  c.onToolUse("watch", "Bash", { command: "true" });
  c.onTask({ subtype: "task_started", task_id: "next", tool_use_id: "watch" });
  c.onToolResult("watch", "Output is being written to: /tmp/next.output. If needed…");
  expect(c.liveBackground()[0]?.fileWaitSince).toBeUndefined();
  c.onToolUse("text", "Agent", { description: command });
  expect(c.running()[0]?.fileWaitSince).toBeUndefined();
});

test("a tool call runs from its tool_use to its tool_result; its summary is the command or description", () => {
  let t = 1000;
  const c = createToolCalls(() => t);
  c.onToolUse("tu1", "Bash", { command: "git push origin dev\nsecond line" });
  t = 2000;
  c.onToolUse("tu2", "Task", { description: "review the diff", prompt: "…" });
  expect(c.running()).toEqual([
    { toolUseId: "tu1", tool: "Bash", summary: "git push origin dev", since: 1000 },
    { toolUseId: "tu2", tool: "Task", summary: "review the diff", since: 2000 },
  ]);
  c.onToolResult("tu1", "done");
  expect(c.running().map((r) => r.toolUseId)).toEqual(["tu2"]);
  c.onToolUse(undefined, "Bash", { command: "x" }); // no id: never trackable
  expect(c.running()).toHaveLength(1);
});

test("task_started names the call's SDK task (foreground too); a backgrounded call leaves the running list with its log", () => {
  const c = createToolCalls(() => 0);
  c.onToolUse("tu1", "Bash", { command: "sleep 300" });
  c.onTask({ subtype: "task_started", task_id: "bx1", tool_use_id: "tu1" });
  expect(c.running()[0]!.taskId).toBe("bx1");
  expect(c.taskOf("tu1")).toBe("bx1");
  c.onToolResult("tu1", "Command was manually backgrounded by user with ID: bx1. Output is being written to: /tmp/claude-0/x/tasks/bx1.output. If it is still running…");
  expect(c.running()).toEqual([]);
  expect(c.logOf("tu1")).toBe("/tmp/claude-0/x/tasks/bx1.output");
  expect(c.taskOf("tu1")).toBe("bx1"); // still known: a backgrounded task can be stopped
  c.onTask({ subtype: "task_notification", task_id: "bx1", tool_use_id: "tu1", status: "stopped", output_file: "/tmp/o" });
  expect(c.taskOf("tu1")).toBeUndefined(); // ended: nothing left to stop
});

test("logPathOf reads the SDK's backgrounded-call text", () => {
  expect(logPathOf("…Output is being written to: /tmp/a b/c.output. If it…")).toBe("/tmp/a b/c.output");
  expect(logPathOf("plain output")).toBeUndefined();
});

test("the marker: one exported env per call, added once", () => {
  expect(MARKER_ENV).toBe("NEO_TOOL_USE_ID");
  expect(markCommand("toolu_1", "git push")).toBe("exec </dev/null; export NEO_TOOL_USE_ID=toolu_1; git push");
  expect(markCommand("toolu_1", markCommand("toolu_1", "git push"))).toBe("exec </dev/null; export NEO_TOOL_USE_ID=toolu_1; git push");
  expect(markCommand("bad id;rm -rf /", "x")).toBe("exec </dev/null; x"); // an id that is not a plain token is never put in a shell
});

test("liveBackground lists backgrounded calls whose task has not ended; a foreground call's task is not one", () => {
  const c = createToolCalls(() => 0);
  c.onToolUse("fg", "Bash", { command: "ls" });
  c.onTask({ subtype: "task_started", task_id: "t-fg", tool_use_id: "fg" });
  c.onToolResult("fg", "file list");
  expect(c.liveBackground()).toEqual([]);
  c.onToolUse("bg", "Bash", { command: "sleep 900", run_in_background: true });
  c.onTask({ subtype: "task_started", task_id: "t-bg", tool_use_id: "bg" });
  c.onToolResult("bg", "Command running in background with ID: t-bg. Output is being written to: /tmp/claude-0/x/tasks/t-bg.output. If it is still running");
  expect(c.running()).toEqual([]);
  expect(c.liveBackground()).toEqual([{ toolUseId: "bg", taskId: "t-bg", log: "/tmp/claude-0/x/tasks/t-bg.output", since: 0 }]);
  c.onTask({ subtype: "task_notification", task_id: "t-bg", tool_use_id: "bg", status: "completed", output_file: "/tmp/claude-0/x/tasks/t-bg.output" });
  expect(c.liveBackground()).toEqual([]);
});

const WAIT = "until grep -q done /tmp/x/tasks/abc.output; do sleep 3; done";
const bgStart = (c: ReturnType<typeof createToolCalls>, id: string, task: string) => {
  c.onToolUse(id, "Bash", { command: WAIT });
  c.onTask({ subtype: "task_started", task_id: task, tool_use_id: id, is_backgrounded: true });
};

test("a wait loop survives backgrounding and is dropped on the notification", () => {
  let clock = 100;
  const c = createToolCalls(() => clock);
  c.onToolUse("fg", "Bash", { command: WAIT });
  expect(c.running()[0]?.waitLoop).toEqual({ since: 100, names: ["abc.output"] });
  clock = 150;
  bgStart(c, "bg", "t-bg");
  c.onToolResult("bg", "Output is being written to: /tmp/x/tasks/t-bg.output");
  expect(c.liveBackground()[0]?.waitLoop).toEqual({ since: 150, names: ["abc.output"] });
  c.onTask({ subtype: "task_notification", task_id: "t-bg", tool_use_id: "bg", status: "completed" });
  expect(c.liveBackground()).toEqual([]);
});

test("taskLogs: live has no endedAt, a notification stamps now()", () => {
  let clock = 10;
  const c = createToolCalls(() => clock);
  bgStart(c, "bg", "t-bg");
  c.onToolResult("bg", "Output is being written to: /tmp/x/tasks/t-bg.output");
  expect(c.taskLogs().get("t-bg.output")).toEqual({});
  clock = 99;
  c.onTask({ subtype: "task_notification", task_id: "t-bg", tool_use_id: "bg", output_file: "/tmp/x/tasks/t-bg.output" });
  clock = 500;
  expect(c.taskLogs().get("t-bg.output")).toEqual({ endedAt: 99 });
});

test("taskLogs: a task dropped from membership gets one stable endedAt", () => {
  let clock = 10;
  const c = createToolCalls(() => clock);
  bgStart(c, "bg", "t-bg");
  c.onToolResult("bg", "Output is being written to: /tmp/x/tasks/t-bg.output");
  c.onTask({ subtype: "background_tasks_changed", tasks: [{ task_id: "t-bg" }] });
  expect(c.taskLogs().get("t-bg.output")?.endedAt).toBeUndefined();
  c.onTask({ subtype: "background_tasks_changed", tasks: [] });
  clock = 40;
  expect(c.taskLogs().get("t-bg.output")).toEqual({ endedAt: 40 });
  clock = 80;
  expect(c.taskLogs().get("t-bg.output")).toEqual({ endedAt: 40 });
});

test("liveBackground reports when each task was registered (since)", () => {
  let clock = 100;
  const t = createToolCalls(() => clock);
  t.onToolUse("tu1", "Bash", { command: "sleep 99" });
  t.onTask({ subtype: "task_started", task_id: "k1", tool_use_id: "tu1", is_backgrounded: true });
  t.onToolResult("tu1", "Output is being written to: /t/k1.output.");
  clock = 700;
  t.onToolUse("tu2", "Bash", { command: "sleep 98" });
  t.onTask({ subtype: "task_started", task_id: "k2", tool_use_id: "tu2", is_backgrounded: true });
  t.onToolResult("tu2", "Output is being written to: /t/k2.output.");
  expect(t.liveBackground().map((b) => [b.taskId, b.since])).toEqual([["k1", 100], ["k2", 700]]);
});
