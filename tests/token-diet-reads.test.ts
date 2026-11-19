// Plan P2 2.8: reads that stay small. `workerToolOutput.reads` (off by default): a whole-file Read above a size limit
// gets an outline and is asked for a line range; a second Read of an unchanged file gets "unchanged" once; a Bash
// grep/find/ls gets a hint to use Grep, Glob or codebase-memory. No model call.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createReadWatch, outlineOf, isShellSearch, DEFAULT_WORKER_READS, parseWorkerReadsCfg } from "../src/engine/read-guard";
import { DEFAULT_WORKER_TOOL_OUTPUT, parseWorkerToolOutputCfg } from "../src/engine/worker-tool-output";
import { buildGovernorHook, runOrder, type RunDeps, type RunHandlers } from "../src/engine/session-runner";
import type { HookCallback, HookInput } from "@anthropic-ai/claude-agent-sdk";

const dir = () => mkdtempSync(join(tmpdir(), "neo-reads-"));
const big = (lines: number) => Array.from({ length: lines }, (_, i) => (i % 50 === 0 ? `export function f${i}() {` : `  const x${i} = ${i}; // filler text to make the line long enough`)).join("\n");
const on = parseWorkerReadsCfg({ enabled: true, maxWholeFileBytes: 4000 });

test("config: off by default, absent from workerToolOutput unless enabled; bad values throw like the rest of the section", () => {
  expect(DEFAULT_WORKER_READS).toEqual({ enabled: false, maxWholeFileBytes: 20000, unchanged: true, searchHint: true });
  expect("reads" in parseWorkerToolOutputCfg(undefined)).toBe(false);
  expect(parseWorkerToolOutputCfg({ reads: { enabled: false } })).toEqual({ ...DEFAULT_WORKER_TOOL_OUTPUT });
  expect(parseWorkerToolOutputCfg({ reads: { enabled: true } }).reads).toEqual({ ...DEFAULT_WORKER_READS, enabled: true });
  // Idempotent: the profile parses an already parsed value again.
  const once = parseWorkerToolOutputCfg({ reads: { enabled: true, maxWholeFileBytes: 9000 } });
  expect(parseWorkerToolOutputCfg(once)).toEqual(once);
  expect(() => parseWorkerReadsCfg({ enabled: "yes" })).toThrow();
  expect(() => parseWorkerReadsCfg({ maxWholeFileBytes: 100 })).toThrow();
  expect(() => parseWorkerReadsCfg("x")).toThrow();
});

test("outline: code declarations and markdown headings with line numbers, capped", () => {
  const o = outlineOf("# Title\ntext\n## Part\nexport function a() {}\n  inner();\nclass B {}\ndef c():\n");
  expect(o).toEqual(["1: # Title", "3: ## Part", "4: export function a() {}", "6: class B {}", "7: def c():"]);
  expect(outlineOf(big(10000)).length).toBeLessThanOrEqual(80);
});

test("a whole-file Read above the limit is refused with an outline; a ranged Read and a small file pass", () => {
  const d = dir();
  const file = join(d, "big.ts");
  writeFileSync(file, big(400));
  const small = join(d, "small.ts");
  writeFileSync(small, "export const a = 1;\n");
  const w = createReadWatch(on);
  const r = w.onCall("main", "Read", { file_path: file }, d, d);
  expect(r?.deny).toContain("offset and limit");
  expect(r?.deny).toContain("1: export function f0() {");
  expect(r?.deny).toContain(file);
  // Outside the project folder, or a non-source / secret-like name: the size-only answer, no line of the file.
  const outside = w.onCall("main", "Read", { file_path: file }, d, join(d, "sub"));
  expect(outside?.deny).toContain("offset and limit");
  expect(outside?.deny).not.toContain("f0");
  for (const name of ["config.yaml", "api-key.ts", ".env.ts"]) {
    writeFileSync(join(d, name), big(400));
    const a = w.onCall("main", "Read", { file_path: join(d, name) }, d, d);
    expect(a?.deny).toContain("offset and limit");
    expect(a?.deny).not.toContain("f0");
  }
  expect(w.onCall("main", "Read", { file_path: file, offset: 40, limit: 30 }, d)).toBeUndefined();
  expect(w.onCall("main", "Read", { file_path: small }, d)).toBeUndefined();
  // A missing file, an image or a relative path that does not exist: no opinion (the tool reports it).
  expect(w.onCall("main", "Read", { file_path: join(d, "none.ts") }, d)).toBeUndefined();
  writeFileSync(join(d, "pic.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(9000)]));
  expect(w.onCall("main", "Read", { file_path: join(d, "pic.png") }, d)).toBeUndefined();
  expect(w.onCall("main", "Read", { file_path: join(d, "doc.pdf"), pages: "1-3" }, d)).toBeUndefined();
});

test("a second Read of an unchanged file says unchanged once; the next repeat, another agent and a changed file pass", () => {
  const d = dir();
  const file = join(d, "a.ts");
  writeFileSync(file, "export const a = 1;\n");
  const w = createReadWatch(on);
  expect(w.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
  expect(w.onCall("main", "Read", { file_path: file }, d)?.deny).toContain("unchanged since your last read");
  // Never twice in a row: the content may be gone (a compaction), so the next identical Read runs.
  expect(w.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
  // A helper has its own context.
  expect(w.onCall("helper-1", "Read", { file_path: file }, d)).toBeUndefined();
  // Another range is another read.
  expect(w.onCall("main", "Read", { file_path: file, offset: 1, limit: 1 }, d)).toBeUndefined();
  // A changed file is read again.
  writeFileSync(file, "export const a = 22;\n");
  utimesSync(file, new Date(), new Date(Date.now() + 5000));
  expect(w.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
  expect(w.onCall("main", "Read", { file_path: file }, d)?.deny).toContain("unchanged");
  // After a compaction the record is cleared.
  writeFileSync(file, "export const a = 3;\n");
  utimesSync(file, new Date(), new Date(Date.now() + 9000));
  expect(w.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
  w.reset();
  expect(w.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
  // The switch off: no unchanged answer.
  const off = createReadWatch({ ...on, unchanged: false });
  off.onCall("main", "Read", { file_path: file }, d);
  expect(off.onCall("main", "Read", { file_path: file }, d)).toBeUndefined();
});

test("shell search: grep, rg, find and ls at the head of a command get a hint; a piped grep and other commands do not", () => {
  for (const c of ["grep -rn foo src", "cd src && find . -name '*.ts'", "ls -la", "FOO=1 rg bar", "timeout 5 grep x y"]) expect(isShellSearch(c)).toBe(true);
  for (const c of ["git log | grep fix", "bun test", "echo grep", "cat a.txt"]) expect(isShellSearch(c)).toBe(false);
  const w = createReadWatch(on);
  expect(w.onCall("main", "Bash", { command: "grep -rn foo src" }, "/")?.hint).toContain("Grep");
  expect(w.onCall("main", "Bash", { command: "bun test" }, "/")).toBeUndefined();
  expect(createReadWatch({ ...on, searchHint: false }).onCall("main", "Bash", { command: "ls" }, "/")).toBeUndefined();
});

test("governor hook: the read answer is a deny only on an allowed call; the shell hint joins the other context", async () => {
  const d = dir();
  const file = join(d, "big.ts");
  writeFileSync(file, big(400));
  const sig = { signal: new AbortController().signal };
  const pre = (tool: string, input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: d });
  const hook = buildGovernorHook(d, "allow", undefined, undefined, undefined, undefined, { readWatch: createReadWatch(on) });
  type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string; updatedInput?: { command?: string } } };
  const r = (await hook(pre("Read", { file_path: file }) as never, "r1", sig)) as Out;
  expect(r.hookSpecificOutput?.permissionDecision).toBe("deny");
  expect(r.hookSpecificOutput?.permissionDecisionReason).toContain("offset and limit");
  const g = (await hook(pre("Bash", { command: "grep -rn foo ." }) as never, "g1", sig)) as Out;
  expect(g.hookSpecificOutput?.permissionDecision).toBeUndefined();
  expect(g.hookSpecificOutput?.additionalContext).toContain("Grep");
  expect(g.hookSpecificOutput?.updatedInput?.command).toContain("grep -rn foo .");
  // A call the governor escalates is never answered by the read watch.
  const outside = (await hook(pre("Bash", { command: "git push" }) as never, "p1", sig)) as Out;
  expect(outside.hookSpecificOutput?.permissionDecision).toBe("ask");
  // Without the watch the hook is today's.
  const plain = buildGovernorHook(d, "allow");
  const p = (await plain(pre("Read", { file_path: file }) as never, "r2", sig)) as Out;
  expect(p.hookSpecificOutput?.permissionDecision).toBeUndefined();
});

test("a run: reads on adds a PreCompact reset; off leaves the hooks as today", async () => {
  const handlers: RunHandlers = { onMessage() {}, onEscalation: async () => "deny" };
  async function capture(extra: Partial<RunDeps>) {
    const folder = dir();
    spawnSync("git", ["-C", folder, "init", "-q"]);
    let options!: { hooks: Record<string, Array<{ hooks: HookCallback[] }>> };
    const query = (args: { options: typeof options }) => {
      options = args.options;
      return (async function* () { yield { type: "result", subtype: "success", session_id: "s", result: "done", total_cost_usd: 0 }; })();
    };
    await runOrder({ id: "o", source: "neo" as const, folder, task: "t", chatId: 1, createdAt: 0 }, handlers, { ...extra, query: query as never });
    return { folder, options };
  }
  const off = await capture({});
  expect(off.options.hooks.PreCompact).toBeUndefined();
  const { folder, options } = await capture({ workerToolOutput: parseWorkerToolOutputCfg({ reads: { enabled: true, maxWholeFileBytes: 4000 } }) });
  expect(options.hooks.PreCompact?.length).toBe(1);
  const file = join(folder, "a.ts");
  writeFileSync(file, "export const a = 1;\n");
  const input = (id: string) => ({ hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: folder, tool_name: "Read", tool_use_id: id, tool_input: { file_path: file } }) as HookInput;
  const sig = { signal: new AbortController().signal };
  const preHook = options.hooks.PreToolUse![0]!.hooks[0]!;
  await preHook(input("a"), "a", sig);
  expect(JSON.stringify(await preHook(input("b"), "b", sig))).toContain("unchanged");
  await preHook(input("c"), "c", sig);
  await options.hooks.PreCompact![0]!.hooks[0]!({ hook_event_name: "PreCompact", session_id: "s", transcript_path: "", cwd: folder, trigger: "auto" } as HookInput, undefined, sig);
  expect(JSON.stringify(await preHook(input("d"), "d", sig))).not.toContain("unchanged");
});
