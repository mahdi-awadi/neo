// ADR-0092 Tasks 3-4: the hook notes each call's shell folder, canUseTool reads it back by tool-use id, and every
// governor rule starts from that folder (while the project fence still judges against the session's folder).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCanUseTool, buildGovernorHook } from "../src/engine/session-runner";
import { createShellFolderLog } from "../src/engine/shell-folder";
import { causeGateTarget } from "../src/engine/governor";
import { HELD_OUT_DENY, decide, setBisectGuard, setHeldOutRoots, type GovernorCtx } from "../src/engine/governor";

const FENCE = { root: "/home" };
const pre = (command: string, cwd?: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command },
  tool_use_id: "t1", session_id: "s", transcript_path: "", ...(cwd !== undefined ? { cwd } : {}), ...extra,
});
const sig = { signal: new AbortController().signal };

afterEach(() => {
  setHeldOutRoots([]);
  setBisectGuard();
});

test("SF.3 the hook notes the call's shell folder; canUseTool judges the same call from it", async () => {
  const shells = createShellFolderLog();
  const hook = buildGovernorHook("/home/gold", "allow", undefined, FENCE, undefined, undefined, { shells });
  const out = await hook(pre("echo x > notes.txt", "/home/eticket-v3") as never, "t1", sig);
  expect(out).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("/home/eticket-v3") } });
  const can = buildCanUseTool({ onMessage: () => {}, onEscalation: async () => "deny" }, "/home/gold", "neo", "allow", FENCE, undefined, undefined, { shells });
  expect(await can("Bash", { command: "echo x > notes.txt" }, { toolUseID: "t1" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("/home/eticket-v3") });
  expect(await can("Bash", { command: "echo x > notes.txt" }, { toolUseID: "t9" })).toMatchObject({ behavior: "allow" });
});

test("SF.15 a subagent's call is noted and judged from its own reported folder (S3)", async () => {
  const shells = createShellFolderLog();
  const hook = buildGovernorHook("/home/gold", "allow", undefined, FENCE, undefined, undefined, { shells });
  await hook(pre("echo x > f", "/home/eticket-v3", { agent_id: "agent-1", tool_use_id: "s1" }) as never, "s1", sig);
  const can = buildCanUseTool({ onMessage: () => {}, onEscalation: async () => "deny" }, "/home/gold", "neo", "allow", FENCE, undefined, undefined, { shells });
  expect(await can("Bash", { command: "echo x > f" }, { toolUseID: "s1", agentID: "agent-1" })).toMatchObject({ behavior: "deny" });
});

test("SF.17 no cwd, or a relative one: the hook's verdicts equal today's", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ["Bash", { command: "git push origin main" }],
    ["Write", { file_path: "/etc/passwd", content: "x" }],
    ["WebFetch", { url: "https://example.com" }],
    ["Bash", { command: "git status" }],
    ["Write", { file_path: "/home/gold/a.txt", content: "x" }],
    ["Bash", { command: 5 }],
    ["Bash", { command: "echo x > ../../eticket-v3/f" }],
  ];
  for (const [tool, input] of calls) {
    for (const cwd of [undefined, "ui", ""]) {
      const plain = buildGovernorHook("/home/gold", "ask", undefined, FENCE);
      const withLog = buildGovernorHook("/home/gold", "ask", undefined, FENCE, undefined, undefined, { shells: createShellFolderLog() });
      const ev = { ...pre("x", cwd), tool_name: tool, tool_input: input };
      expect(await withLog(ev as never, "t1", sig)).toEqual(await plain(ev as never, "t1", sig));
    }
  }
});

test("SF.17 a throwing log changes no verdict", async () => {
  const boom = () => { throw new Error("log down"); };
  const shells = { note: boom, of: boom, drop: boom } as never;
  const plain = buildGovernorHook("/home/gold", "ask", undefined, FENCE);
  const withLog = buildGovernorHook("/home/gold", "ask", undefined, FENCE, undefined, undefined, { shells });
  for (const cmd of ["git status", "git push origin main", "echo x > ../../eticket-v3/f"]) {
    expect(await withLog(pre(cmd, "/home/gold/ui") as never, "t1", sig)).toEqual(await plain(pre(cmd, "/home/gold/ui") as never, "t1", sig));
  }
});

test("SF.18 a Bash call with no noted folder records shell_folder_unknown once per run", async () => {
  const events: string[] = [];
  const can = buildCanUseTool({ onMessage: () => {}, onEscalation: async () => "deny", onEvent: (k) => void events.push(k) }, "/home/gold", "neo", "allow", FENCE, undefined, undefined, { shells: createShellFolderLog() });
  await can("Bash", { command: "ls" }, { toolUseID: "x1" });
  await can("Bash", { command: "ls" }, { toolUseID: "x2" });
  expect(events.filter((k) => k === "shell_folder_unknown")).toHaveLength(1);
});

// ---- Task 4: decide() ----

const ctx = (shellFolder?: string): GovernorCtx => ({ folder: "/home/gold", outOfFolderWrites: "allow", projectFence: { root: "/home" }, ...(shellFolder ? { shellFolder } : {}) });

test("SF.5 the fence reads from the shell folder and judges against the project", () => {
  expect(decide("Bash", { command: "echo x > ../../eticket-v3/f" }, ctx("/home/gold/ui"))).toMatchObject({ escalate: expect.stringContaining("/home/eticket-v3"), fenced: true });
  expect(decide("Bash", { command: "echo x > ../README.md" }, ctx("/home/gold/ui"))).toEqual({ allow: true });
  expect(decide("Bash", { command: "git commit -m x" }, ctx("/home/eticket-v3"))).toMatchObject({ fenced: true });
  expect(decide("Bash", { command: "echo x > ../../eticket-v3/f" }, ctx())).toEqual({ allow: true }); // the old start, kept
});

const ROOT = "/nonexistent-neo-sf/company/heldout";
test("SF.6 a shell standing in the held-out root is fenced on every call", () => {
  setHeldOutRoots([ROOT]);
  const c = { folder: "/nonexistent-neo-sf", outOfFolderWrites: "allow" as const, shellFolder: `${ROOT}/neo` };
  expect(decide("Bash", { command: "cat a.test.ts" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Bash", { command: "ls" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Bash", { command: "cat a.test.ts" }, { folder: "/nonexistent-neo-sf" })).toEqual({ allow: true });
});

test("SF.7 the cause gate reads from the shell folder", () => {
  const gate = { mode: "enforce" as const, root: "/r", allow: ["**/tests/**", "docs/**"], open: () => false };
  expect(causeGateTarget("Bash", { command: "echo x > src/a.ts" }, "/r/ui", gate)).toBe("ui/src/a.ts");
  expect(causeGateTarget("Bash", { command: "echo t > tests/a.test.ts" }, "/r/ui", gate)).toBeUndefined();
  expect(decide("Bash", { command: "echo x > src/a.ts" }, { folder: "/r", shellFolder: "/r/ui", causeGate: gate })).toMatchObject({ deny: expect.any(String) });
  const ui = { ...gate, allow: ["ui/**"] };
  expect(decide("Bash", { command: "echo x > a.ts" }, { folder: "/r", shellFolder: "/r/ui", causeGate: ui })).toEqual({ allow: true });
  expect(decide("Bash", { command: "echo x > a.ts" }, { folder: "/r", causeGate: ui })).toMatchObject({ deny: expect.any(String) });
});

test("SF.8 side lanes read from the shell folder", () => {
  const ro: GovernorCtx = { folder: "/p", outOfFolderWrites: "allow", lane: { kind: "read-only", projectFolder: "/p", todoId: 1 }, shellFolder: "/p/ui" };
  expect(decide("Bash", { command: "echo x > out.txt" }, ro)).toMatchObject({ deny: expect.stringContaining("/p/ui/out.txt") });
  const code: GovernorCtx = { folder: "/wt", outOfFolderWrites: "allow", lane: { kind: "code", projectFolder: "/p", todoId: 2 }, shellFolder: "/wt/sub" };
  expect(decide("Bash", { command: "git commit -m x" }, code)).toEqual({ allow: true });
  // the shell standing in the main project from a code lane's worktree session is refused
  expect(decide("Bash", { command: "git commit -m x" }, { ...code, shellFolder: "/p/ui" })).toMatchObject({ deny: expect.stringContaining("main project folder") });
});

test("SF.9 the bisect guard reads from the shell folder", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "sf-bisect-")));
  const main = join(base, "main");
  const wt = join(main, ".neo/scratch/wt");
  mkdirSync(join(main, ".git"), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: x\n");
  setBisectGuard({ enabled: true, oracleMaxBytes: 4096 });
  const c: GovernorCtx = { folder: main, outOfFolderWrites: "allow" };
  expect(decide("Bash", { command: "git bisect start" }, { ...c, shellFolder: wt })).toEqual({ allow: true });
  expect(decide("Bash", { command: "git bisect start" }, c)).toMatchObject({ deny: expect.any(String) });
});

test("SF.10 publication reads the same from a sub-folder", () => {
  const a = decide("Bash", { command: "git push origin main" }, ctx("/home/gold/ui"));
  const b = decide("Bash", { command: "git push origin main" }, ctx("/home/gold"));
  expect(a).toMatchObject({ escalate: expect.any(String), fenced: true });
  expect(a).toEqual(b);
});

test("SF.20 no fence: a write above the shell folder is allowed", () => {
  expect(decide("Bash", { command: "echo x > ../x.md" }, { folder: "/home/gold", outOfFolderWrites: "allow", shellFolder: "/home/gold/ui" })).toEqual({ allow: true });
});

test("a shell folder that is a symlink into another project is fenced where it leads", () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "sf-link-")));
  mkdirSync(join(work, "proj"));
  mkdirSync(join(work, "other"));
  symlinkSync(join(work, "other"), join(work, "proj/link"));
  const c: GovernorCtx = { folder: join(work, "proj"), outOfFolderWrites: "allow", projectFence: { root: work }, shellFolder: join(work, "proj/link") };
  expect(decide("Bash", { command: "echo x > f" }, c)).toMatchObject({ escalate: expect.stringContaining(join(work, "other")), fenced: true });
});

test("SF.16 (governor half) a relative file-tool path follows the shell folder (S5)", () => {
  const c = ctx("/home/gold/ui");
  expect(decide("Write", { file_path: "../../eticket-v3/f", content: "x" }, c)).toMatchObject({ escalate: expect.stringContaining("/home/eticket-v3"), fenced: true });
  expect(decide("Write", { file_path: "package.json", content: "x" }, c)).toEqual({ allow: true });
  const out: GovernorCtx = { folder: "/home/gold", outOfFolderWrites: "ask", shellFolder: "/tmp/elsewhere" };
  expect(decide("Write", { file_path: "package.json", content: "x" }, out)).toMatchObject({ escalate: expect.stringContaining("outside the project folder"), fenced: true });
  setHeldOutRoots([ROOT]);
  expect(decide("Read", { file_path: "a.test.ts" }, { folder: "/nonexistent-neo-sf", outOfFolderWrites: "allow", shellFolder: ROOT })).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Write", { file_path: "package.json", content: "x" }, ctx())).toEqual({ allow: true }); // no shell folder: today's verdict
});

test("a Grep or Glob with no path searches the shell folder: fenced in the held-out root", () => {
  setHeldOutRoots([ROOT]);
  const inRoot: GovernorCtx = { folder: "/nonexistent-neo-sf", outOfFolderWrites: "allow", shellFolder: ROOT };
  expect(decide("Grep", { pattern: "." }, inRoot)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Glob", { pattern: "**/*.ts" }, inRoot)).toEqual({ deny: HELD_OUT_DENY });
  const outside: GovernorCtx = { folder: "/nonexistent-neo-sf", outOfFolderWrites: "allow" };
  expect(decide("Grep", { pattern: "." }, outside)).toEqual({ allow: true });
  expect(decide("Glob", { pattern: "**/*.ts" }, outside)).toEqual({ allow: true });
});

test("a relative Glob pattern or Grep glob is joined to the search root for the held-out fence", () => {
  setHeldOutRoots([ROOT]);
  const c: GovernorCtx = { folder: "/nonexistent-neo-sf", outOfFolderWrites: "allow", shellFolder: "/nonexistent-neo-sf/company" };
  expect(decide("Glob", { pattern: "heldout/**/*.ts" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Grep", { pattern: "x", glob: "heldout/*" }, c)).toEqual({ deny: HELD_OUT_DENY });
  expect(decide("Glob", { pattern: "other/**/*.ts" }, c)).toEqual({ allow: true });
});

test("a symlinked shell folder resolves `..` through the link", () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "sf-dots-")));
  mkdirSync(join(work, "proj"));
  mkdirSync(join(work, "elsewhere/deep"), { recursive: true });
  symlinkSync(join(work, "elsewhere/deep"), join(work, "proj/link"));
  const c: GovernorCtx = { folder: join(work, "proj"), outOfFolderWrites: "allow", projectFence: { root: work }, shellFolder: join(work, "proj/link") };
  // physically ../f is work/elsewhere/f, another project (logically it would be work/proj/f, inside)
  expect(decide("Bash", { command: "echo x > ../f" }, c)).toMatchObject({ escalate: expect.stringContaining(join(work, "elsewhere")), fenced: true });
});
