// ADR-0116 (plan v2 B.2): the plain Claude Code baseline harness. A fake CLI script plays `claude -p`; the real CLI
// and a real model are never called. The script records its argv, cwd and env, commits a file in the clone and prints
// a result like the CLI's `--output-format json`.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_CODE_HARNESS, baselineSettings, claudeCodeArgs, claudeCodeHarness, parseCliResult, runClaudeCode, type ClaudeCodeRunDeps,
} from "../src/engine/claude-code-harness";
import { readReplayCfg } from "../src/engine/efficiency-cfg";
import { harnessKey, parseComparisonId, type GoldenEntry } from "../src/engine/golden";
import type { SpendInput } from "../src/engine/ledger";
import { customerSandbox } from "../src/engine/customer-session";
import { fixtureRepo, gitIn } from "./fixtures/golden/repos";

const FAKE = join(import.meta.dir, "fixtures", "claude-code", "fake-claude.sh");
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const RESULT = {
  type: "result", subtype: "success", is_error: false, num_turns: 4, session_id: "sess-1", result: "done", total_cost_usd: 0.5,
  modelUsage: { "claude-sonnet-4-6": { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, costUSD: 0.5 } },
};

/** A copy of the fake `claude` (tests/fixtures/claude-code/fake-claude.sh) in a temp folder with what it prints. */
function fakeCli(o: { out?: string; body?: string; exit?: number } = {}): { cli: string; dir: string; log(): { argv: string[]; cwd: string; env: Record<string, string> } | undefined } {
  const dir = mkdtempSync(join(tmpdir(), "neo-fakecc-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "claude");
  copyFileSync(FAKE, cli);
  chmodSync(cli, 0o755);
  const files: Record<string, string> = { "out.json": o.out ?? JSON.stringify(RESULT), exit: String(o.exit ?? 0) };
  if (o.body) files["body.sh"] = o.body;
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const log = () => {
    if (!existsSync(join(dir, "cwd"))) return undefined;
    const argv = readFileSync(join(dir, "argv"), "utf8").split("\n--ARG--\n").slice(0, -1);
    const env = Object.fromEntries(readFileSync(join(dir, "env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { argv, cwd: readFileSync(join(dir, "cwd"), "utf8").trim(), env };
  };
  return { cli, dir, log };
}

function entry(folder: string, base: string, head: string): GoldenEntry {
  return {
    cohort: "g", todoId: 5, label: "bug", project: "fx", folder, workKind: "bug", size: "standard", brief: "fix the sum function",
    baseSha: base, headSha: head, policyHash: "ph", verifyMode: "observe", orderIds: ["o1"], how: "run_commits",
    overlay: { key: `5-${head.slice(0, 12)}`, files: [], deleted: [], run: ["bun", "test"], baseClass: "assertion_failure", symbols: [], proof: { baseRuns: [], headRuns: [], at: 1 } },
  };
}

function world(cli: string, over: Partial<ClaudeCodeRunDeps> = {}) {
  const r = fixtureRepo("assertion");
  cleanups.push(r.cleanup);
  const clone = mkdtempSync(join(tmpdir(), "neo-ccclone-"));
  cleanups.push(() => rmSync(clone, { recursive: true, force: true }));
  gitIn(clone, ["init", "-q", "-b", "golden/x"]);
  gitIn(clone, ["commit", "-q", "--allow-empty", "-m", "base"]);
  const booked: SpendInput[] = [];
  let t = 1_000_000;
  const cfg = readReplayCfg({ claudeCode: { cli } }).claudeCode;
  const deps: ClaudeCodeRunDeps = {
    cfg, home: "/home/op", now: () => (t += 90_000), model: () => ({ model: "claude-sonnet-4-6", effort: "high" }),
    denyAlso: () => ["/overlays"], book: (s) => void booked.push(s), sandboxMissing: () => undefined, ...over,
  };
  return { r, clone, deps, booked, e: entry(r.dir, r.base, r.head) };
}

describe("the CLI invocation", () => {
  test("headless JSON, same model, project settings only, no MCP, no prompts, brief after --", () => {
    const args = claudeCodeArgs("/bin/claude", { model: "claude-sonnet-4-6", effort: "high", settings: { a: 1 }, prompt: "--do it" });
    expect(args[0]).toBe("/bin/claude");
    expect(args).toContain("-p");
    expect(args.slice(args.indexOf("--output-format"), args.indexOf("--output-format") + 2)).toEqual(["--output-format", "json"]);
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "claude-sonnet-4-6"]);
    expect(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2)).toEqual(["--effort", "high"]);
    expect(args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "project"]);
    expect(args.slice(args.indexOf("--settings"), args.indexOf("--settings") + 2)).toEqual(["--settings", JSON.stringify({ a: 1 })]);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain(`--mcp-config=${JSON.stringify({ mcpServers: {} })}`);
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "acceptEdits"]);
    expect(args.slice(args.indexOf("--permission-prompts"), args.indexOf("--permission-prompts") + 2)).toEqual(["--permission-prompts", "none"]);
    expect(args).toContain("--no-session-persistence");
    expect(args.slice(-2)).toEqual(["--", "--do it"]);
    for (const banned of ["--bare", "--dangerously-skip-permissions", "--safe-mode", "--add-dir", "--continue", "--resume"]) expect(args).not.toContain(banned);
  });

  test("no effort flag when the profile names none", () => {
    expect(claudeCodeArgs("c", { model: "m", settings: {}, prompt: "p" })).not.toContain("--effort");
  });
});

describe("the settings", () => {
  const s = baselineSettings({ clone: "/r/golden/k", scratch: "/tmp/cc-1", fence: ["/home/p", "/mem/p"], home: "/home/op", denyRead: ["~/.ssh", "/etc/secret"], allowedDomains: [] });
  test("bash runs in the OS sandbox, fails closed, writes only the clone and its scratch, no network", () => {
    const sb = s.sandbox as ReturnType<typeof customerSandbox>;
    expect(sb).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
    expect(sb.filesystem.allowWrite).toEqual(["/r/golden/k", "/tmp/cc-1"]);
    expect(sb.filesystem.denyRead).toEqual(expect.arrayContaining(["/home/p", "/mem/p", "/home/op/.ssh", "/etc/secret"]));
    expect(sb.filesystem.denyRead).not.toContain("/home/op");
    expect(sb.network).toEqual({ allowedDomains: [], strictAllowlist: true });
  });
  test("file tools are denied the fence; web tools denied; hooks and auto-memory off", () => {
    const p = s.permissions as { defaultMode: string; deny: string[] };
    expect(p.defaultMode).toBe("acceptEdits");
    expect(p.deny).toEqual(expect.arrayContaining(["WebFetch", "WebSearch", "Read(//home/p/**)", "Edit(//home/p/**)", "Read(//mem/p/**)", "Edit(//mem/p/**)"]));
    expect(s.disableAllHooks).toBe(true);
    expect(s.autoMemoryEnabled).toBe(false);
  });
  test("the customer sandbox is unchanged by the new options", () => {
    const c = customerSandbox({ cwd: "/x", writable: ["/x"], home: "/home/op" });
    expect(c.autoAllowBashIfSandboxed).toBe(false);
    expect(c.filesystem.denyRead).toEqual(["/home/op"]);
  });
});

describe("the harness key", () => {
  const models = { quick: { model: "a" }, standard: { model: "b", effort: "high" }, big: { model: "c" } } as const;
  const cfg = readReplayCfg({}).claudeCode;
  test("the sha names the CLI version and the key parses in a comparison id", () => {
    const h = claudeCodeHarness("2.1.328", cfg, models);
    expect(h.sha).toBe("cc-2_1_328");
    const key = harnessKey(h.sha, h.cfgHash);
    expect(parseComparisonId(`g@${key}..abcdefabcdef.012345678901`)).toEqual({ cohort: "g", a: key, b: "abcdefabcdef.012345678901" });
  });
  test("the cfg hash is stable and changes with a model or a flag knob", () => {
    const a = claudeCodeHarness("2.1.328", cfg, models).cfgHash;
    expect(claudeCodeHarness("2.1.328", cfg, models).cfgHash).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(claudeCodeHarness("2.1.328", cfg, { ...models, big: { model: "d" } }).cfgHash).not.toBe(a);
    expect(claudeCodeHarness("2.1.328", { ...cfg, timeoutMinutes: 5 }, models).cfgHash).not.toBe(a);
  });
});

describe("the result parse", () => {
  test("tokens and cost from modelUsage", () => {
    const p = parseCliResult(JSON.stringify(RESULT))!;
    expect(p.tokens).toBe(1350);
    expect(p.sessionId).toBe("sess-1");
    expect(p.isError).toBe(false);
    expect(p.reading!.costUsd).toBeCloseTo(0.5);
  });
  test("a verbose array keeps the last result; junk is undefined", () => {
    expect(parseCliResult(JSON.stringify([{ type: "system" }, RESULT]))!.tokens).toBe(1350);
    expect(parseCliResult("not json")).toBeUndefined();
    expect(parseCliResult(JSON.stringify({ type: "assistant" }))).toBeUndefined();
  });
});

describe("one run", () => {
  test("runs in the clone, commits there, books its spend on the replay run, scrubbed env", async () => {
    const f = fakeCli({ body: "echo x > made.txt && git -c user.name=t -c user.email=t@t add made.txt && git -c user.name=t -c user.email=t@t commit -qm made" });
    const w = world(f.cli);
    process.env.NEO_TEST_MARKER_UNSHARED = "marker";
    cleanups.push(() => { delete process.env.NEO_TEST_MARKER_UNSHARED; });
    const o = await runClaudeCode(w.e, { path: w.clone, fence: [w.r.dir, "/mem/fx"] }, { runId: 7, batch: "b" }, w.deps);
    expect(o).toMatchObject({ state: "done", tokens: 1350, interventions: 0 });
    expect(o.minutes).toBeCloseTo(1.5);
    expect(o.verdict).toBeUndefined();
    const log = f.log()!;
    expect(log.cwd).toBe(w.clone);
    expect(log.argv.at(-1)).toContain("fix the sum function");
    expect(log.argv.at(-1)).toContain("commit");
    const settings = JSON.parse(log.argv[log.argv.indexOf("--settings") + 1]!) as { permissions: { deny: string[] }; sandbox: { filesystem: { allowWrite: string[] } } };
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(/${w.r.dir}/**)`, "Read(//overlays/**)"]));
    expect(settings.sandbox.filesystem.allowWrite[0]).toBe(w.clone);
    expect(log.env.NEO_TEST_MARKER_UNSHARED).toBeUndefined();
    expect(log.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(log.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(log.env.DISABLE_AUTOUPDATER).toBe("1");
    // The scratch dir is gone after the run.
    expect(existsSync(log.env.TMPDIR!)).toBe(false);
    expect(gitIn(w.clone, ["log", "--format=%s", "-1"]).trim()).toBe("made");
    expect(w.booked).toHaveLength(1);
    expect(w.booked[0]).toMatchObject({ replayRunId: 7, provider: "claude", source: "replay", workClass: "background", sdkSessionId: "sess-1", folder: w.r.dir, project: "fx", todoId: 5 });
    expect(w.booked[0]!.spent.input).toBe(100);
  });

  test("no OS sandbox: not started, nothing spawned", async () => {
    const f = fakeCli();
    const w = world(f.cli, { sandboxMissing: () => "bwrap and socat not installed" });
    const o = await runClaudeCode(w.e, { path: w.clone, fence: [] }, { runId: 1, batch: "b" }, w.deps);
    expect(o.state).toBe("failed");
    expect(o.detail).toContain("not started");
    expect(o.detail).toContain("bwrap");
    expect(f.log()).toBeUndefined();
  });

  test("no Claude model for the size: not started", async () => {
    const f = fakeCli();
    const w = world(f.cli, { model: () => ({ error: "the worker SDK is Codex" }) });
    const o = await runClaudeCode(w.e, { path: w.clone, fence: [] }, { runId: 1, batch: "b" }, w.deps);
    expect(o).toMatchObject({ state: "failed" });
    expect(o.detail).toContain("Codex");
    expect(f.log()).toBeUndefined();
  });

  test("no result JSON: failed, never graded; an error result with no spend: failed", async () => {
    const w1 = world(fakeCli({ out: "boom", exit: 1 }).cli);
    const o1 = await runClaudeCode(w1.e, { path: w1.clone, fence: [] }, { runId: 1, batch: "b" }, w1.deps);
    expect(o1.state).toBe("failed");
    expect(o1.detail).toContain("no result");
    const w2 = world(fakeCli({ out: JSON.stringify({ ...RESULT, is_error: true, result: "Error: sandbox required but unavailable", modelUsage: {}, total_cost_usd: 0 }), exit: 1 }).cli);
    const o2 = await runClaudeCode(w2.e, { path: w2.clone, fence: [] }, { runId: 1, batch: "b" }, w2.deps);
    expect(o2.state).toBe("failed");
    expect(o2.detail).toContain("sandbox required");
    expect(w2.booked).toHaveLength(0);
  });

  test("an error result that spent tokens is done (graded) and its spend is booked", async () => {
    const w = world(fakeCli({ out: JSON.stringify({ ...RESULT, subtype: "error_max_turns", is_error: true }) }).cli);
    const o = await runClaudeCode(w.e, { path: w.clone, fence: [] }, { runId: 1, batch: "b" }, w.deps);
    expect(o).toMatchObject({ state: "done", tokens: 1350 });
    expect(o.detail).toContain("error_max_turns");
    expect(w.booked).toHaveLength(1);
  });

  test("the wall-clock bound kills the CLI; the run is done (graded) with unknown tokens", async () => {
    const f = fakeCli({ body: "sleep 30" });
    const w = world(f.cli);
    const o = await runClaudeCode(w.e, { path: w.clone, fence: [] }, { runId: 1, batch: "b" }, { ...w.deps, timeoutMs: 300 });
    expect(o.state).toBe("done");
    expect(o.detail).toContain("timed out");
    expect(o.tokens).toBeUndefined();
  }, 15_000);
});

test("the reserved name", () => {
  expect(CLAUDE_CODE_HARNESS).toBe("claude-code");
});
