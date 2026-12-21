// ADR-0058: the runner knows each running tool call (and its SDK task) of a session.
import { test, expect } from "bun:test";
import { createToolCalls, markCommand, MARKER_ENV, logPathOf } from "../src/engine/tool-calls";

test("the start of a file check survives backgrounding without retaining its command in background status", () => {
  const c = createToolCalls(() => 123);
  const command = "echo start\nuntil ls /private-name/out-*.txt; do sleep 1; done";
  c.onToolUse("watch", "Bash", { command });
  expect(c.running()[0]?.fileWaitSince).toBe(123);
  c.onTask({ subtype: "task_started", task_id: "job", tool_use_id: "watch" });
  c.onToolResult("watch", "Output is being written to: /tmp/task.output. If needed…");
  expect(c.liveBackground()).toEqual([{ toolUseId: "watch", taskId: "job", log: "/tmp/task.output", fileWaitSince: 123 }]);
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
  expect(c.liveBackground()).toEqual([{ toolUseId: "bg", taskId: "t-bg", log: "/tmp/claude-0/x/tasks/t-bg.output" }]);
  c.onTask({ subtype: "task_notification", task_id: "t-bg", tool_use_id: "bg", status: "completed", output_file: "/tmp/claude-0/x/tasks/t-bg.output" });
  expect(c.liveBackground()).toEqual([]);
});
