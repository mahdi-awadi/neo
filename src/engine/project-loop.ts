// Integration: run a verifiable OR judged loop on a project by composing the governed SDK worker
// (session-runner) with the loop primitive (loop-runner) and a Goal (goal). Each iteration opens
// the folder and resumes the prior session so the worker keeps its context; the engine checks the
// goal between iterations. Escalations are AUTO-DENIED: an autonomous loop can read/edit/test/
// commit, but never push/deploy/rm — those still need a human. This is the safe shape for
// "Neo works while you sleep" (docs/loops.md).
import { runLoop, type LoopOutcome, type ResumeGateResult } from "./loop-runner";
import { makeGoalCheck, type Goal, type GoalCheck } from "./goal";
import { runOrder, type RunDeps, type RunHandlers } from "./session-runner";
import type { Order } from "../types";
import { loopBrief } from "./standing-rules";
import type { SpendLabels } from "./spend-sink";

const LOOP_CHAT_ID = -1; // loops aren't bound to a chat

export interface Bounds {
  maxIterations: number;
  /** Optional cost ceiling (USD) summed across iterations (incl. judge runs). */
  budgetUsd?: number;
  /** Per fire, worker + judge tokens; over it the loop ends "over-budget" before the next iteration. */
  maxTokens?: number;
  /** Scheduled fires allowed per server-local day. */
  dailyFires?: number;
  /** Tokens allowed per server-local day, summed from loop_runs. */
  dailyTokens?: number;
}

export interface ProjectLoopOpts {
  folder: string;
  /** What the worker should attempt each iteration (e.g. "run the tests; fix any failures"). */
  prompt: string;
  /** The goal: a verifiable command or an LLM-judge condition. */
  goal: Goal;
  bounds: Bounds;
  /** Engine-side per-iteration chrome ("iteration N: …"), plus worker text when onMessage is absent. */
  onProgress?: (msg: string) => void;
  /** Worker assistant text (the SDK stream). When set, worker text goes HERE, not to onProgress —
   *  so a caller can forward only real worker output (e.g. a scheduled reminder) without the chrome. */
  onMessage?: (text: string) => void;
  shouldStop?: () => boolean;
  scheduled?: boolean;
  requireWorkerSuccess?: boolean;
  /** Structured run events (the instruction check's `instruction_files_changed`, ADR-0094); the caller records them. */
  onEvent?: (kind: string, data?: Record<string, unknown>) => void;
  withWindowBatch?: RunHandlers["withWindowBatch"];
  /** RunDeps overlay for every iteration (model/effort/skills via profileDeps(cfg, "loop")). */
  runDeps?: RunDeps;
  /** Resolve again at each iteration so provider changes take effect. */
  resolveRunDeps?: () => RunDeps;
  /** Never resume across iterations — each one starts a fresh session (judge/report loops). */
  freshSession?: boolean;
  /** Resume gate (context policy); wired by the caller so this module stays config-free. */
  gateResume?: (resumeId: string, target?: RunDeps) => Promise<ResumeGateResult>;
  /** Builds each iteration's `order.task` from the loop prompt. Default `loopBrief`. */
  brief?: (prompt: string) => string;
  /** What each iteration is booked as (W4 §4.5): source `loop`/`secretary`, background, the loop run id. */
  spendLabels?: SpendLabels;
  /** The `system` carrier (W4 §5.3): the loop's rules ride as a system-prompt append and each iteration's task is the
   *  loop prompt only (the caller's `brief` then adds nothing but its own sections). Claude gets the append; Codex gets
   *  the block in front of the prompt on a new thread only. Absent: the `brief` carries the rules, as before. */
  systemRules?: { append: string; excludeDynamicSections: boolean };
  /** The transcript archive's PreCompact hook (W4 §6.4): a loop run copies its transcript before the CLI compacts it. */
  onPreCompact?: NonNullable<RunHandlers["onPreCompact"]>;
  /** A compact boundary (W4 C.6): records `context_compacted` and fills the archive row. */
  onCompacted?: NonNullable<RunHandlers["onCompacted"]>;
  /** Let the CLI trim the live transcript (the archive is on and `transcripts.localGc` allows loops). */
  transcriptGc?: boolean;
  /** The escalation answer (plan v2 S.3: the unknown-tool second opinion). Absent = every escalation is denied. It can
   *  only answer "allow" through an operator card; the default deny stays for every other call. */
  onEscalation?: RunHandlers["onEscalation"];
}

export async function runProjectLoop(
  opts: ProjectLoopOpts,
  deps: { run?: typeof runOrder; check?: GoalCheck } = {},
): Promise<LoopOutcome> {
  const run = deps.run ?? runOrder;
  const check = deps.check ?? makeGoalCheck(opts.goal, { cwd: opts.folder, run, ...(opts.onEvent ? { onEvent: opts.onEvent } : {}), ...(opts.spendLabels ? { spend: { ...opts.spendLabels, source: "judge" as const } } : {}) });
  let lastProvider: RunDeps["provider"];
  let prepared: RunDeps | undefined;

  return runLoop({
    maxIterations: opts.bounds.maxIterations,
    budgetUsd: opts.bounds.budgetUsd,
    maxTokens: opts.bounds.maxTokens,
    shouldStop: opts.shouldStop,
    scheduled: opts.scheduled,
    billableCheck: opts.scheduled && opts.goal.kind === "judge",
    requireWorkerSuccess: opts.requireWorkerSuccess,
    onProgress: opts.onProgress,
    check,
    gateResume: async (id) => {
      prepared = { ...(opts.resolveRunDeps?.() ?? opts.runDeps) };
      if (opts.freshSession || (lastProvider !== undefined && lastProvider !== (prepared.provider ?? "subscription"))) return undefined;
      return opts.gateResume ? opts.gateResume(id, prepared) : id;
    },
    iterate: async (resumeId) => {
      const current = prepared ?? { ...(opts.resolveRunDeps?.() ?? opts.runDeps) };
      prepared = undefined;
      const provider = current.provider ?? "subscription";
      delete current.resume;
      const safeResume = lastProvider === provider ? resumeId : undefined;
      const rules = opts.systemRules;
      const codex = provider === "codex";
      // The standing rules first (ADR-0063), then the loop's own standing prompt, unchanged. On the system carrier the
      // rules are not in the task: Claude takes them as an append, Codex only on a thread that has none yet.
      const body = (opts.brief ?? (rules ? (p: string) => p : loopBrief))(opts.prompt);
      const order: Order = {
        id: crypto.randomUUID(),
        source: "neo",
        folder: opts.folder,
        task: rules && codex && !safeResume ? `${rules.append}\n\n${body}` : body,
        chatId: LOOP_CHAT_ID,
        createdAt: Date.now(),
      };
      if (rules && !codex) current.systemPrompt = rules;
      if (opts.transcriptGc) current.transcriptGc = true;
      if (opts.spendLabels) current.spend = { labels: opts.spendLabels };
      const result = await run(
        order,
        {
          onMessage: (t) => (opts.onMessage ?? opts.onProgress)?.(t),
          ...(opts.onPreCompact ? { onPreCompact: opts.onPreCompact } : {}),
          ...(opts.onCompacted ? { onCompacted: opts.onCompacted } : {}),
          onEscalation: opts.onEscalation ?? (async () => "deny"), // autonomous loop never does risky/irreversible ops unasked
          // Persist instruction checks and session capability facts needed by the next resume gate.
          ...(opts.onEvent ? { onEvent: (kind: string, data?: Record<string, unknown>) => { if (kind === "instruction_files_changed" || kind === "worker_context_launch" || kind === "worker_context_window") opts.onEvent!(kind, data); } } : {}),
          ...(opts.withWindowBatch ? { withWindowBatch: opts.withWindowBatch } : {}),
        },
        { ...current, ...(safeResume ? { resume: safeResume } : {}) },
      );
      lastProvider = provider;
      const denials: Record<string, number> = {};
      for (const d of result.permissionDenials ?? []) denials[d.tool] = (denials[d.tool] ?? 0) + 1;
      return {
        sessionId: result.sessionId,
        ok: result.ok && !result.stopped && !result.apiError,
        summary: result.summary,
        costUsd: result.costUsd,
        ...(result.tokens ? { tokens: result.tokens } : {}),
        ...(Object.keys(denials).length > 0 ? { denials } : {}),
      };
    },
  });
}
