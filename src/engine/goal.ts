// Goal checks for loops. A goal is "met" either when a deterministic command succeeds (exit 0)
// — the engine judging the work, not trusting a claim — or when an LLM-judge worker votes DONE.
// The engine stays AI-free: the judge's verdict comes from a worker (Claude, your subscription),
// and the engine only parses its strict last line (docs/loops.md).
import { runOrder, type RunDeps, type RunTokens } from "./session-runner";
import { runCommand } from "./run-command";
import { UNAVAILABLE_EXIT, UNAVAILABLE_MARKER } from "./maintenance-check";
import { limitMs, startLimitTimer } from "./limits";
import type { Order } from "../types";
import type { SpendLabels } from "./spend-sink";

/** `output`: a command goal's whole stdout (capped at GOAL_OUTPUT_MAX), for a loop that reports its
 *  goal (ADR-0045). `detail` stays the one-line summary. `costUsd`: what the check itself spent (a
 *  judge run), so the loop's budget counts it. `tokens`: the judge run's tokens, only when it reported any
 *  (a command goal never has them). */
export type GoalCheck = () => Promise<{ met: boolean; detail: string; unavailable?: true; output?: string; costUsd?: number; tokens?: RunTokens }>;

/** The most stdout a command goal keeps as `output`. */
export const GOAL_OUTPUT_MAX = 4000;

/** A declarative goal: a verifiable command, or an LLM-judge condition. */
export type Goal =
  | { kind: "command"; command: string[]; timeoutMs?: number }
  | { kind: "judge"; criteria: string; timeoutMs?: number };

/** Met when `command` exits 0 in `cwd`. `detail` is the exit code + the last output line.
 * An explicit unavailable signal stops the loop. Other failures keep it going. */
export function commandGoal(opts: { command: string[]; cwd: string; timeoutMs?: number }): GoalCheck {
  return async () => {
    const r = await runCommand(opts.command, { cwd: opts.cwd, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
    if (r.spawnError !== undefined) return { met: false, detail: `spawn error: ${r.spawnError}` };
    if (r.timedOut) return { met: false, detail: `timed out after ${opts.timeoutMs ?? "the default"}ms` };
    if (r.exit === UNAVAILABLE_EXIT && r.stderr.trim().startsWith(UNAVAILABLE_MARKER)) {
      return { met: false, unavailable: true, detail: "check unavailable — " + r.stderr.trim().slice(UNAVAILABLE_MARKER.length, 140) };
    }
    const tail = `${r.stdout}${r.stderr}`.trim().split("\n").filter(Boolean).at(-1) ?? "";
    return { met: r.exit === 0, detail: `exit ${r.exit}${tail ? `: ${tail.slice(0, 140)}` : ""}`, output: r.stdout.trim().slice(0, GOAL_OUTPUT_MAX) };
  };
}

const JUDGE_CHAT_ID = -1; // judge runs aren't bound to a chat
/** Exported so callers building a judge RunDeps overlay (e.g. profileDeps(cfg, "judge", …)) can
 *  reuse the same read-only denial list as the base, rather than duplicating it. */
export const READONLY_DENY = ["Write", "Edit", "NotebookEdit", "Bash"];

function judgePrompt(criteria: string): string {
  return [
    "You are a STRICT, READ-ONLY verifier. Do not modify, create, or run anything that changes state.",
    "Inspect the project and decide whether the following condition holds:",
    "",
    criteria,
    "",
    "Explain your reasoning briefly, then on the FINAL line output EXACTLY one of:",
    "VERDICT: DONE — <one-line reason>",
    "VERDICT: CONTINUE — <what is still missing>",
  ].join("\n");
}

/** LLM-as-judge goal: a fresh, read-only worker returns the verdict. The engine stays AI-free —
 * it only parses the worker's strict last line. Unparseable ⇒ not met (never falsely "done").
 * `timeoutMs` aborts the judge run (not met). Its cost is the run's `costUsd`; the Claude SDK sends
 * that only with its final result, so a timed-out Claude judge run reports 0. */
export function judgeGoal(opts: {
  criteria: string;
  cwd: string;
  run?: typeof runOrder;
  timeoutMs?: number;
  /** RunDeps overlay for the judge worker (model/effort/skills via profileDeps(cfg, "judge", …)).
   *  Unset ⇒ the fixed read-only denial list only (today's behavior). */
  runDeps?: RunDeps;
  /** Receives the judge run's instruction check (ADR-0094): only `instruction_files_changed`. */
  onEvent?: (kind: string, data?: Record<string, unknown>) => void;
  /** What the judge run is booked as (W4 §4.5: source `judge`, with the loop run id). Absent: unlabelled. */
  spend?: SpendLabels;
  requireCompletion?: boolean;
}): GoalCheck {
  const run = opts.run ?? runOrder;
  return async () => {
    const order: Order = {
      id: crypto.randomUUID(),
      source: "neo",
      folder: opts.cwd,
      task: judgePrompt(opts.criteria),
      chatId: JUDGE_CHAT_ID,
      createdAt: Date.now(),
    };
    let text = "";
    let timedOut = false;
    const abort = limitMs(opts.timeoutMs) !== undefined ? new AbortController() : undefined; // 0 or absent = no limit
    const timer = abort ? startLimitTimer(opts.timeoutMs, () => ((timedOut = true), abort.abort())) : undefined;
    const base: RunDeps = { ...(opts.runDeps ?? { disallowedTools: READONLY_DENY }), ...(opts.spend ? { spend: { labels: opts.spend } } : {}) };
    let result;
    try {
      result = await run(
        order,
        { onMessage: (t) => void (text += `${t}\n`), onEscalation: async () => "deny", ...(opts.onEvent ? { onEvent: (k, d) => { if (k === "instruction_files_changed") opts.onEvent!(k, d); } } : {}) },
        abort ? { ...base, abortController: abort } : base,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    const cost = {
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      ...(result.tokens ? { tokens: result.tokens } : {}),
    };
    if (opts.requireCompletion && (timedOut || !result.ok || result.stopped || result.apiError)) {
      return { met: false, unavailable: true, detail: "judge unavailable", ...cost };
    }
    if (timedOut) return { met: false, detail: `judge: timed out after ${opts.timeoutMs}ms`, ...cost };
    const blob = `${text}\n${result.summary}`;
    const met = /^\s*VERDICT:\s*DONE\b/im.test(blob);
    const reason = (blob.match(/VERDICT:\s*(?:DONE|CONTINUE)\s*[—-]?\s*(.*)$/im)?.[1] ?? "").trim();
    return { met, detail: `judge: ${met ? "done" : "continue"}${reason ? ` — ${reason}` : ""}`, ...cost };
  };
}

/** Build the GoalCheck for a declarative Goal. Verifiable command is preferred; judge is for
 * docs/refactor-style sweeps (docs/loops.md). */
export function makeGoalCheck(goal: Goal, deps: { cwd: string; run?: typeof runOrder; runDeps?: RunDeps; onEvent?: (kind: string, data?: Record<string, unknown>) => void; spend?: SpendLabels; requireCompletion?: boolean }): GoalCheck {
  if (goal.kind === "command") {
    return commandGoal({ command: goal.command, cwd: deps.cwd, timeoutMs: goal.timeoutMs });
  }
  return judgeGoal({ criteria: goal.criteria, cwd: deps.cwd, run: deps.run, timeoutMs: goal.timeoutMs, runDeps: deps.runDeps, onEvent: deps.onEvent, requireCompletion: deps.requireCompletion, ...(deps.spend ? { spend: deps.spend } : {}) });
}
