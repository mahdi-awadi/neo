import { test, expect } from "bun:test";
import { buildGovernorHook, buildCanUseTool } from "../src/engine/session-runner";

const id = "toolu_stdin";
const signal = new AbortController().signal;
async function pre(command: string, hookId: string | null = id, fallback?: string) {
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: fallback };
  const output = await buildGovernorHook("/tmp", "allow")(input as never, hookId ?? undefined, { signal });
  return { prepared: (output.hookSpecificOutput?.updatedInput?.command ?? command) as string, decision: output.hookSpecificOutput?.permissionDecision };
}

// Hold the sender open, as the headless SDK does. Always finish our own bounded
// fixture, even if an old runner is waiting for input halfway through a script.
async function withOpenInput(command: string) {
  const p = Bun.spawn(["/bin/bash", "--noprofile", "--norc", "-c", command], {
    cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(p.stdout).text();
  const stderr = new Response(p.stderr).text();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.stdin.end(); }, 1500);
  try {
    const exit = await p.exited;
    return { exit, timedOut, stdout: await stdout, stderr: await stderr };
  } finally { clearTimeout(timer); p.stdin.end(); }
}

test("a later stdin reader in a multiline tool cannot wait on the SDK socket", async () => {
  const command = [
    "cat <<'TEXT'", "first", "TEXT",
    "cat >> /dev/null; printf 'after %s' \"$NEO_TOOL_USE_ID\"",
  ].join("\n");
  const { prepared } = await pre(command);
  expect(await withOpenInput(prepared)).toEqual({ exit: 0, timedOut: false, stdout: "first\nafter " + id, stderr: "" });
});

test("an interpreter after cd receives its heredoc, then EOF when a program is missing", async () => {
  // Use the reported interpreter where installed. Bash -s exercises the same
  // open descriptor on minimal test images without Python.
  const python = Bun.which("python3", { PATH: "/usr/bin:/bin" });
  const reader = python ? "python3 -" : "/bin/bash -s";
  const command = [
    reader + " <<'END'", python ? "print('script')" : "echo script", "END",
    "cd . && " + reader + " 2>/dev/null && printf done",
  ].join("\n");
  const check = buildCanUseTool({ onEscalation: async () => "allow" } as never, "/tmp", "neo");
  const permission = await check("Bash", { command }, { toolUseID: id });
  if (permission.behavior !== "allow" || typeof permission.updatedInput?.command !== "string") {
    throw new Error("expected the permission callback to supply a Bash command");
  }
  for (const script of [(await pre(command)).prepared, permission.updatedInput.command]) {
    expect(await withOpenInput(script)).toEqual({ exit: 0, timedOut: false, stdout: "script\ndone", stderr: "" });
  }
});

test("explicit stdin, working directory, status and process marker survive preparation", async () => {
  const command = [
    "printf 'pipe ' | cat", "cat <<< 'here string'", "cat < /dev/null",
    "cd / && printf '%s %s' \"$PWD\" \"$NEO_TOOL_USE_ID\"", "exit 17",
  ].join("\n");
  const { prepared } = await pre(command);
  expect((await pre(prepared)).prepared).toBe(prepared);
  expect(await withOpenInput(prepared)).toEqual({ exit: 17, timedOut: false, stdout: "pipe here string\n/ " + id, stderr: "" });
});

test("a missing callback id still uses the SDK event id and unattended input", async () => {
  const { prepared } = await pre("read -r line || printf '%s' \"$NEO_TOOL_USE_ID\"", null, id);
  expect(await withOpenInput(prepared)).toEqual({ exit: 0, timedOut: false, stdout: id, stderr: "" });
});

test("without an id Bash gets EOF but no synthetic process identity", async () => {
  const { prepared } = await pre("read -r line", null);
  expect(prepared).not.toContain("NEO_TOOL_USE_ID");
  expect(await withOpenInput(prepared)).toEqual({ exit: 1, timedOut: false, stdout: "", stderr: "" });
});

test("unattended input cannot change an escalated decision or authorize a write", async () => {
  const { prepared, decision } = await pre("git push");
  expect(decision).toBe("ask");
  expect(prepared).toContain("</dev/null");
  let asked = 0;
  const check = buildCanUseTool({ onEscalation: async () => { asked++; return "deny"; } } as never, "/tmp", "neo");
  expect((await check("Bash", { command: prepared }, { toolUseID: id })).behavior).toBe("deny");
  expect(asked).toBe(1);
});

test("the permission callback also closes inherited stdin when the SDK sends the original input", async () => {
  const check = buildCanUseTool({ onEscalation: async () => "allow" } as never, "/tmp", "neo");
  const input = { command: "cat >> /dev/null", description: "test" };
  const result = await check("Bash", input, { toolUseID: id });
  expect(result.behavior).toBe("allow");
  const prepared = result.updatedInput as Record<string, unknown>;
  expect(prepared.description).toBe("test");
  expect(prepared.command).toContain("</dev/null");
  expect(prepared.command).toContain("NEO_TOOL_USE_ID=" + id);
  expect((await check("Bash", prepared, { toolUseID: id })).updatedInput).toEqual(prepared);
});

test("the permission callback can lack the hook's id without rewriting a prepared command", async () => {
  const { prepared } = await pre("ls");
  const check = buildCanUseTool({ onEscalation: async () => "deny" } as never, "/tmp", "neo");
  expect(await check("Bash", { command: prepared })).toEqual({ behavior: "allow", updatedInput: { command: prepared } });
});
