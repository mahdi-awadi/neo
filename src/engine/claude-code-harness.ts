/**
 * The plain Claude Code baseline harness (ADR-0116; plan v2 B.2, "the race").
 *
 * A golden entry runs through the `claude` CLI headless (`-p --output-format json`) in the runner's sealed clone, with
 * the same model and effort a Neo dispatch of that size gets, the project's own CLAUDE.md and settings
 * (`--setting-sources project`), and none of Neo's preamble, governor, helpers or MCP servers. The runner grades it
 * with the same `gradeRun` and writes a `replay_runs` row under its own harness key (`cc-<version>.<cfg hash>`).
 *
 * Safety, all in the CLI's own settings (`--settings`, which outrank the project's): every shell command runs in the
 * OS sandbox and the CLI refuses to start without it (`failIfUnavailable`); the shell writes only the clone and a
 * scratch folder of the run, reads nothing in the fence or the deny list, and reaches no network host. The file tools
 * are denied the fence; web tools are denied; hooks, auto-memory, MCP servers and session files are off. The child
 * env is the engine's scrubbed command env (no keys). One wall-clock bound; the process group is killed after it.
 * Before spawning, `sandboxMissing` refuses the run when bubblewrap or socat is missing (the first gate).
 *
 * Off by default: it runs only when a golden batch names the reserved candidate `claude-code`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customerSandbox, sandboxMissing as realSandboxMissing } from "./customer-session";
import type { ClaudeCodeCfg } from "./efficiency-cfg";
import type { GoldenEntry } from "./golden";
import type { SpendInput } from "./ledger";
import type { OrderSize } from "./order-size";
import type { ReplayOutcome } from "./replay";
import { runCommand, runCommandBaseEnv } from "./run-command";
import { modelUsageReading, readingTotal, type Reading } from "./spend";

/** The reserved candidate name that selects this harness (`/replay run <cohort> --candidate claude-code`). */
export const CLAUDE_CODE_HARNESS = "claude-code";

/** The one line the baseline gets after the brief: `gradeRun` grades only committed work, and a Neo run is told to
 *  commit by its preamble. Part of the harness hash. */
export const COMMIT_LINE = "When the work is done, commit it with git on the current branch.";

/** A brief longer than this does not fit one argv string safely; such a run is not started. */
const MAX_PROMPT_CHARS = 100_000;
const MAX_OUTPUT_CHARS = 4_000_000;
const MINUTE_MS = 60_000;
/** The detail of a finished baseline run (it has no Neo verdict). */
export const NO_VERDICT = "no verdict (plain Claude Code has no verify step); the golden grade decides";

/** The model and effort a Neo dispatch of this size gets, or why there is no Claude model for it. */
export type ModelFor = (size: OrderSize) => { model: string; effort?: string } | { error: string };

/** The CLI flags, in order. The brief is the last argument, after `--`. */
export function claudeCodeArgs(cli: string, i: { model: string; effort?: string; settings: object; prompt: string }): string[] {
  return [
    cli, "-p",
    "--output-format", "json",
    "--model", i.model,
    ...(i.effort ? ["--effort", i.effort] : []),
    "--setting-sources", "project",
    "--settings", JSON.stringify(i.settings),
    "--strict-mcp-config", `--mcp-config=${JSON.stringify({ mcpServers: {} })}`,
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    "--no-session-persistence",
    "--", i.prompt,
  ];
}

const home = (p: string, h: string): string => (p === "~" ? h : p.startsWith("~/") ? join(h, p.slice(2)) : p);

/** The `--settings` JSON of one run. */
export function baselineSettings(i: { clone: string; scratch: string; fence: string[]; home: string; denyRead: string[]; allowedDomains: string[] }): Record<string, unknown> {
  const fence = [...new Set(i.fence)];
  return {
    sandbox: customerSandbox({
      cwd: i.clone, writable: [i.clone, i.scratch], home: i.home,
      denyRead: [...new Set([...fence, ...i.denyRead.map((p) => home(p, i.home))])], autoAllowBash: true, allowedDomains: i.allowedDomains,
    }),
    permissions: {
      defaultMode: "acceptEdits",
      // `//path` is an absolute path in a permission rule.
      deny: ["WebFetch", "WebSearch", ...fence.flatMap((p) => [`Read(/${p}/**)`, `Edit(/${p}/**)`])],
    },
    disableAllHooks: true,
    autoMemoryEnabled: false,
  };
}

/** The harness this baseline runs under: sha `cc-<version>` (dots become `_`, a harness key part has no dot), cfg =
 *  the hash of everything that shapes a run except per-run paths. */
export function claudeCodeHarness(version: string, cfg: ClaudeCodeCfg, models: Partial<Record<OrderSize, { model: string; effort?: string } | { error: string }>>): { sha: string; cfgHash: string } {
  const template = claudeCodeArgs("claude", { model: "<model>", effort: "<effort>", settings: baselineSettings({ clone: "<clone>", scratch: "<scratch>", fence: ["<fence>"], home: "<home>", denyRead: cfg.denyRead, allowedDomains: cfg.allowedDomains }), prompt: "<brief>" });
  const picked = { version, template, commitLine: COMMIT_LINE, timeoutMinutes: cfg.timeoutMinutes, models };
  return { sha: `cc-${version.replace(/\./g, "_")}`, cfgHash: createHash("sha256").update(JSON.stringify(picked)).digest("hex") };
}

/** `claude --version` → `2.1.328`; undefined when it does not answer in 10 s or prints no version. */
export function cliVersion(cli: string, spawn: (argv: string[]) => string | undefined = defaultVersionSpawn): string | undefined {
  return /^(\d+\.\d+\.\d+)/.exec(spawn([cli, "--version"])?.trim() ?? "")?.[1];
}
function defaultVersionSpawn(argv: string[]): string | undefined {
  try {
    const r = Bun.spawnSync(argv, { env: runCommandBaseEnv(), timeout: 10_000, stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
  } catch {
    return undefined;
  }
}

export interface CliResult { tokens: number; reading?: Reading; sessionId: string; isError: boolean; subtype: string; text: string }

/** The CLI's result message (one object; an array with `--verbose`: its last result). Undefined when there is none. */
export function parseCliResult(stdout: string): CliResult | undefined {
  let v: unknown;
  try {
    v = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  const r = (Array.isArray(v) ? [...v].reverse().find((m) => m && typeof m === "object" && (m as { type?: unknown }).type === "result") : v) as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object" || r.type !== "result") return undefined;
  const reading = modelUsageReading(r.modelUsage, r.total_cost_usd);
  return {
    tokens: readingTotal(reading), ...(reading ? { reading } : {}),
    sessionId: typeof r.session_id === "string" ? r.session_id : "",
    isError: r.is_error === true,
    subtype: typeof r.subtype === "string" ? r.subtype : "",
    text: typeof r.result === "string" ? r.result : "",
  };
}

export interface ClaudeCodeRunDeps {
  cfg: ClaudeCodeCfg;
  model: ModelFor;
  home: string;
  now: () => number;
  /** More roots the run may never read or edit (the held-out overlay store). */
  denyAlso: () => string[];
  /** Book the run's spend on its replay run (the golden caps read it). */
  book?: (s: SpendInput) => void;
  /** Why the OS sandbox cannot run here; default the real check (bubblewrap + socat). */
  sandboxMissing?: () => string | undefined;
  /** Test seam: the wall-clock bound in ms (default `cfg.timeoutMinutes`). */
  timeoutMs?: number;
}

const firstLine = (s: string): string => s.trim().split("\n")[0]?.slice(0, 300) ?? "";

/** One baseline run in `clone`. Never throws. `failed` = the harness did not run (never graded); `done` = graded. */
export async function runClaudeCode(e: GoldenEntry, clone: { path: string; fence: string[] }, run: { runId: number; batch: string }, d: ClaudeCodeRunDeps): Promise<ReplayOutcome> {
  const notStarted = (why: string): ReplayOutcome => ({ state: "failed", detail: `not started: ${why}` });
  const missing = (d.sandboxMissing ?? realSandboxMissing)();
  if (missing) return notStarted(`the OS sandbox is not available: ${missing}`);
  const m = d.model(e.size);
  if ("error" in m) return notStarted(`no Claude model for a ${e.size} order: ${m.error}`);
  const prompt = `${e.brief}\n\n${COMMIT_LINE}`;
  if (prompt.length > MAX_PROMPT_CHARS) return notStarted(`the brief is longer than ${MAX_PROMPT_CHARS} characters`);
  let scratch: string;
  try {
    scratch = mkdtempSync(join(tmpdir(), "neo-cc-"));
  } catch (err) {
    return notStarted(`no scratch folder: ${err instanceof Error ? err.message : String(err)}`);
  }
  const abort = new AbortController();
  try {
    const settings = baselineSettings({ clone: clone.path, scratch, fence: [...clone.fence, ...d.denyAlso()], home: d.home, denyRead: d.cfg.denyRead, allowedDomains: d.cfg.allowedDomains });
    const argv = claudeCodeArgs(d.cfg.cli, { model: m.model, ...(m.effort ? { effort: m.effort } : {}), settings, prompt });
    const startedAt = d.now();
    const r = await runCommand(argv, {
      cwd: clone.path,
      env: { TMPDIR: scratch, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      timeoutMs: d.timeoutMs ?? d.cfg.timeoutMinutes * MINUTE_MS,
      maxOutputChars: MAX_OUTPUT_CHARS,
      signal: abort.signal,
    });
    const minutes = Math.max(0, (d.now() - startedAt) / MINUTE_MS);
    if (r.spawnError) return notStarted(`the CLI did not start: ${r.spawnError}`);
    const res = r.timedOut ? undefined : parseCliResult(r.stdout);
    if (r.timedOut) return { state: "done", interventions: 0, minutes, detail: `timed out after ${Math.round(minutes)} min (tokens unknown); ${NO_VERDICT}` };
    if (!res) return { state: "failed", detail: `the CLI gave no result (exit ${r.exit}): ${firstLine(r.stderr) || firstLine(r.stdout)}` };
    // An error before any spend (auth, a refused sandbox, a bad flag) means the harness did not run.
    if (res.isError && res.tokens === 0) return { state: "failed", detail: `the CLI refused: ${firstLine(res.text) || res.subtype}` };
    if (res.reading && d.book) {
      // A booking fault never turns a finished run into a harness failure.
      try { d.book({
        at: d.now(), provider: "claude", sdkSessionId: res.sessionId || `claude-code-${run.runId}`, runKey: `claude-code:${run.batch}:${run.runId}`, seq: 0, rule: "fresh",
        source: "replay", workClass: "background", folder: e.folder, project: e.project, todoId: e.todoId, replayRunId: run.runId,
        spent: res.reading, booked: res.reading, streamed: false, apiCalls: 0, subagentCalls: 0, model: m.model,
      }); } catch { /* the run stands; its tokens are on the run row */ }
    }
    // No verdict: plain Claude Code has no verify step, so runBatch stores the run as `unavailable`; the golden grade
    // (written by the runner) is what the report counts.
    return { state: "done", tokens: res.tokens, interventions: 0, minutes, detail: res.isError || res.subtype !== "success" ? `the CLI ended: ${res.subtype}` : NO_VERDICT };
  } catch (err) {
    return { state: "failed", detail: `the harness failed: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    abort.abort();
    rmSync(scratch, { recursive: true, force: true });
  }
}
