// The /loop command: a registry of named loops the operator can fire and the scheduler can run.
// Each loop bundles a folder, a worker prompt, a Goal (verifiable command or LLM-judge), a Trigger
// (manual/interval/cron), and Bounds (iterations + budget). /loop lists them; /loop <name> starts
// one now; /loop <name> on|off toggles its schedule. Work runs through runProjectLoop, so it's
// governed and escalation-auto-denied (never pushes/deploys). See docs/loops.md.
import { registerCodexMcpTools } from "./codex-mcp-bridge";
import { basename, join } from "node:path";
import { appendFileSync, mkdirSync } from "node:fs";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { askOperatorTool, loopDecisionMarker } from "./ask-operator-tool";
import { runProjectLoop, type Bounds } from "./project-loop";
import { makeGoalCheck, type Goal, type GoalCheck } from "./goal";
import type { Trigger } from "./trigger";
import { isScriptOnly, type LoopGate } from "./loop-types";
import { DEFAULT_LOOPS_CFG } from "./loop-cfg";
import { asFireStore, asLedger, failFire, finishFire, preFire, READONLY_DENY, setLoopObserve, type FireDeps } from "./loop-fire";
import { memoryScopeRule, openDecisionsRule } from "./loop-gate";
import { DEFAULT_PR_CFG, type PrCfg } from "./pr-cfg";
import { briefWithProjectDocs, raiseOperatorDecision, type DispatchDeps } from "./dispatch";
import type { SchedulableLoop, LoopStateStore } from "./scheduler";
import type { LoopOutcome } from "./loop-runner";
import type { runOrder, RunDeps } from "./session-runner";
import { LOOP_PUSH_RULE, PUSH_RULE, loopBrief } from "./standing-rules";
import { validateLoopInput, type LoopInput } from "./loop-validate";
import { profileDeps } from "./worker-profile";
import { sessionContext, contextWindows, decideContext, effectiveCacheTtlMs, CACHE_OBS_WINDOW, windowTokensFor } from "./context-policy";
import { memoryDir } from "./memory";
import { memoryTools } from "./memory-tool";
import { DEFAULT_TRACE, type NeoConfig } from "../config";
import type { Ledger, DecisionRow } from "./ledger";
import { faults } from "./fault";
import { headSha, onRunEndPlans, type PlanDeps } from "./plans";
import { refSuffix, type Cause, type Trace } from "./trace";
import type { MessageKind } from "./ledger";
import { instructionEventSink } from "./instruction-files";

/** Persistence of operator-authored (custom) loop defs — opaque JSON keyed by name. */
export interface LoopDefStore {
  listLoopDefs(): Array<{ name: string; json: string }>;
  saveLoopDef(name: string, json: string): void;
  deleteLoopDef(name: string): void;
}
/** The ledger satisfies all three halves; commands/UX take the combined store. `listCacheObservations`
 *  feeds the LEARNED-cache-TTL resume gate in loopRunExtras (see context-policy.ts). */
export type LoopStore = LoopDefStore &
  LoopStateStore &
  Pick<Ledger, "listCacheObservations" | "modelWindows"> &
  Partial<Pick<Ledger, "recordContextEvent">>;

export interface LoopDef extends SchedulableLoop {
  name: string; // canonical key, e.g. "docs-sweep"
  usage: string; // "/loop docs-sweep"
  summary: string;
  folder: string; // where the worker opens
  prompt: string; // what the worker attempts each iteration
  goal: Goal; // verifiable command or LLM-judge
  trigger: Trigger; // manual / interval / cron
  bounds: Bounds; // maxIterations + optional budgetUsd
  enabledByDefault?: boolean; // for scheduled loops
  freshSession?: boolean; // never resume across iterations (judge/report loops)
  /** A scheduled run sends only the goal's output, once, when it is not empty; the worker's text is
   *  recorded in the loop's thread but never sent (ADR-0045). Unset: the worker's text is sent. */
  report?: "goal";
  /** Marks the memory-dream consolidation loop (additive, optional — every other loop leaves this
   *  unset and is untouched). The static `folder`/`prompt` above are placeholders: the fire path
   *  (resolveDreamLoop) rewrites `folder` to `cfg.companyFolder` and interpolates `prompt`'s
   *  lookback-days placeholder from `cfg.memory.dreamLookbackDays`, because the real company path
   *  isn't known until cfg loads (unlike the other built-ins' fixed SELF_REPO/`/home/...` folders).
   *  loopRunExtras also attaches a dream-budgeted `memory` MCP server ONLY when this is set, and
   *  the fire path pre-checks `memoryScopeEnabled` so a company folder that isn't in
   *  `cfg.memory.scopes` no-ops instead of burning a worker run (the `memory-scope` gate). */
  dreamMemory?: boolean;
  /** Marks the secretary digest loop (additive, optional — every other loop leaves this unset). Like
   *  `dreamMemory`, the static `folder`/`prompt`/`trigger` are placeholders: the fire path
   *  (resolveSecretaryLoop) rewrites `folder` to `cfg.companyFolder`, `trigger` to `cfg.secretaryCron`,
   *  and interpolates the open-decisions queue into `prompt` (stamping a reminder on each). The fire
   *  path pre-checks the queue so an empty queue no-ops instead of burning a worker run
   *  (the `open-decisions` gate). Runs on the `workers.secretary` profile (the latest model). */
  secretary?: boolean;
  /** A gate that decides whether a fire wakes the worker (W2, spec 3.2). Absent = always fire. */
  gate?: LoopGate;
  /** Observe mode: effective value = loop_state override ?? this ?? false. */
  observe?: boolean;
  /** Use the big dispatch preamble with the loop push rule, instead of the loop standing rules. */
  preamble?: boolean;
  /** Decision 4: the worker may ask the operator; also needs loops.askOperator in config. */
  askOperator?: boolean;
}

export interface LoopDeps {
  reply: (chatId: number, text: string) => void | Promise<void>;
  /** Injectable worker runner (tests); defaults to the real session-runner. */
  run?: typeof runOrder;
  /** Injectable goal (tests); defaults to the loop's Goal. */
  check?: GoalCheck;
  /** Throttle / kill-switch wired in by the daemon (meter.shouldThrottleBackground). */
  shouldStop?: () => boolean;
  /** Loop store (def CRUD + state) for /loop <name> on|off, custom-loop run, and schedule status. */
  store?: LoopStore;
  now?: () => number;
  /** Config for per-path worker profiles (loop/judge via profileDeps) + context-policy resume
   *  gating. Omitted (e.g. in tests that don't care) ⇒ today's behavior: no profile, no gate. */
  cfg?: NeoConfig;
  /** The cause seam (ADR-0015): each fire roots its own `loop` thread and files its lines there.
   *  Absent → no thread, exactly as before. */
  trace?: Trace;
  /** The plan registry (ADR-0019): a fire's end sends the plans it wrote. Absent → none. */
  plans?: PlanDeps;
  /** Where a fire controller alert goes (default: `reply`). */
  alert?: (text: string) => void | Promise<void>;
  /** Posts a decision card to the Decisions channel (wired by the daemon on the operator surface). With
   *  `loops.askOperator` and `LoopDef.askOperator` it lets the loop worker raise decisions (W2 §4.5). */
  postDecision?: DispatchDeps["postDecision"];
}

/** A loop fire is engine-started work: it gets its own thread (spec §4.2, background roots). Returns
 *  a line writer filed under that root — it returns the ref suffix the line's channel copy ends with
 *  (spec §4.3: a result carries its thread's ref; progress none) — or a no-op ("") when there is no
 *  trace. Best-effort (ADR-0010): a trace fault never stops the loop. */
function loopThread(
  trace: Trace | undefined,
  loop: LoopDef,
  chatId: number,
  cfg?: NeoConfig,
): { line: (text: string, kind: MessageKind) => string; cause?: Cause } {
  if (!trace) return { line: () => "" };
  const project = basename(loop.folder);
  const cause: Cause | undefined = faults.guard("loop.root", () => trace.root({ origin: "loop", title: `loop ${loop.name}`, project, folder: loop.folder }), {
    loop: loop.name,
  });
  if (!cause) return { line: () => "" };
  const mode = (cfg?.trace ?? DEFAULT_TRACE).showRefs;
  return {
    cause,
    line: (text, kind) => {
      void faults.guard("loop.line", () => trace.outbound({ chatId, text, cause, kind, project, folder: loop.folder }), { loop: loop.name });
      return refSuffix(kind, false, trace.ref(cause.threadId), mode);
    },
  };
}

/** A loop fire is a run (ADR-0019): at its end, the plan files it changed since `startSha` are sent,
 *  filed in the fire's thread. Its own unit (ADR-0010): a failure never changes the loop's outcome. */
async function loopPlans(plans: PlanDeps | undefined, loop: LoopDef, chatId: number, startSha: string | undefined, cause: Cause | undefined): Promise<void> {
  if (!plans) return;
  await onRunEndPlans(plans, { project: basename(loop.folder), folder: loop.folder, startSha, cause, chatId }).catch((e) =>
    faults.report("loop.plans", e, { loop: loop.name, folder: loop.folder }),
  );
}

// The built-in loops are generic, deployment-neutral examples of the trigger → action → goal model.
// They maintain the engine's OWN repo (the folder the daemon runs in), so they work out of the box
// on a fresh clone; operators author their own project loops from the web console (persisted as data,
// merged by effectiveLoops). All are escalation-auto-denied and never push/deploy.
const SELF_REPO = process.cwd();

const GREEN: LoopDef = {
  name: "green",
  usage: "/loop green",
  summary: "run the test suite + typecheck until green (never pushes)",
  folder: SELF_REPO,
  prompt:
    "Run `bun test` and `bunx tsc --noEmit`. Diagnose and fix any failures you find, then re-run. Do NOT push or deploy.",
  goal: { kind: "command", command: ["sh", "-c", "bun test && bunx tsc --noEmit"] },
  trigger: { kind: "manual" },
  bounds: { maxIterations: 5, budgetUsd: 5 },
};

// Script-only (W2 §4.3): the built-in `incident-sweep` gate reads Neo's own errors and queues a bug todo for each
// new one; no worker runs. The goal is a placeholder that is never met (a script-only fire never reaches it).
const NEVER_MET: Goal = { kind: "command", command: ["sh", "-c", "false"] };

const ERROR_SWEEP: LoopDef = {
  name: "error-sweep",
  usage: "/loop error-sweep",
  summary: "nightly: queue a bug todo for each new error of Neo itself (never pushes)",
  folder: SELF_REPO,
  prompt: "",
  gate: { kind: "builtin", name: "incident-sweep" },
  goal: NEVER_MET,
  trigger: { kind: "cron", expr: "30 3 * * *" },
  bounds: { maxIterations: 1 },
  enabledByDefault: false,
};

const INCIDENT_ACTIONS: LoopDef = {
  name: "incident-actions",
  usage: "/loop incident-actions",
  summary: "nightly: act on the incident tickets that are due (never pushes)",
  folder: SELF_REPO,
  prompt: "",
  gate: { kind: "builtin", name: "incident-actions" },
  goal: NEVER_MET,
  trigger: { kind: "cron", expr: "15 4 * * *" },
  bounds: { maxIterations: 1 },
  enabledByDefault: false,
};

// Script-only built-ins of ADR-0097 (W3): the PR reactions and the dependency card. Both start observed and off;
// the trigger comes from the `pr` config (`prLoopFor`), which the daemon applies when it schedules them.
export function prReactionsLoop(pr: PrCfg = DEFAULT_PR_CFG): LoopDef {
  return {
    name: "pr-reactions",
    usage: "/loop pr-reactions",
    summary: "every few minutes: deliver new failed checks and review text of linked PRs to their owner, one round at a time (never pushes)",
    folder: SELF_REPO,
    prompt: "",
    gate: { kind: "builtin", name: "pr-reactions" },
    goal: NEVER_MET,
    trigger: { kind: "interval", everyMs: pr.reactions.everyMs },
    bounds: { maxIterations: 1 },
    enabledByDefault: false,
    observe: true,
  };
}
export function depUpdatesLoop(pr: PrCfg = DEFAULT_PR_CFG): LoopDef {
  return {
    name: "dep-updates",
    usage: "/loop dep-updates",
    summary: "weekly: one card for all dependency-update PRs, one locally tested update per project (never pushes or merges)",
    folder: SELF_REPO,
    prompt: "",
    gate: { kind: "builtin", name: "dep-updates" },
    goal: NEVER_MET,
    trigger: { kind: "cron", expr: pr.deps.cron },
    bounds: { maxIterations: 1 },
    enabledByDefault: false,
    observe: true,
  };
}
/** The PR loops with their trigger read from the `pr` config; any other loop comes back as it is. */
export function prLoopFor(loop: LoopDef, pr?: PrCfg): LoopDef {
  if (!pr) return loop;
  if (loop.name === "pr-reactions") return { ...loop, trigger: prReactionsLoop(pr).trigger };
  if (loop.name === "dep-updates") return { ...loop, trigger: depUpdatesLoop(pr).trigger };
  return loop;
}

const DOCS_SWEEP: LoopDef = {
  name: "docs-sweep",
  usage: "/loop docs-sweep",
  summary: "nightly: sync docs to the day's diff — LLM-judge (never pushes)",
  folder: SELF_REPO,
  prompt: "Review today's `git diff` and update the docs to match it. Commit the doc updates. Do NOT push.",
  goal: {
    kind: "judge",
    criteria:
      "The repo's docs accurately reflect today's code changes: every changed command, config flag, or public behavior is documented, and no doc references a removed feature.",
  },
  trigger: { kind: "cron", expr: "45 3 * * *" },
  bounds: { maxIterations: 3, budgetUsd: 10 },
  enabledByDefault: false,
};

// An operator-specific built-in (unlike the deployment-neutral self-repo loops above): a daily
// morning wellbeing check-in for the operator's personal `/home/mywell-being` project (Type-2
// diabetes / sleep). It's DISABLED by default, so it's inert on any host that lacks that folder —
// the operator turns it on with `/loop mywellbeing-checkin on` where the project exists.
//
// Fire-once: the action isn't a "converge to a measurable state" loop — it's a single daily
// touch-point. runLoop checks the goal BEFORE iterating, so a met goal would skip the run; we use a
// goal that NEVER holds (`sh -c false`, exit 1) with maxIterations 1, which fires exactly one
// iteration (docs/loops.md gotcha; same shape as the reminder loop in tests).
//
// Schedule: `0 6 * * *` is 06:00 in the SERVER's LOCAL time (the cron matcher uses local hours —
// see trigger.ts), which lands ~09:00 Asia/Baghdad (UTC+3) when the server clock is UTC. If this
// daemon runs on Baghdad local time instead, change the expr to `0 9 * * *`.
//
// Only the worker's TEXT reaches the operator on a scheduled fire (no chrome), so the prompt makes
// the worker write its questions + proposals out as its text reply, or the check-in would be silent.
const MYWELLBEING_CHECKIN: LoopDef = {
  name: "mywellbeing-checkin",
  usage: "/loop mywellbeing-checkin",
  summary: "daily morning wellbeing check-in — diabetes/sleep questions + concrete next steps (never pushes)",
  folder: "/home/mywell-being",
  prompt:
    "Run today's wellbeing check-in for the operator (Neo), following this project's check-in protocol in CLAUDE.md. " +
    "Read `profile/about-me.md`, the latest entries in `data/glucose-log.md`, and `plan/wellbeing-plan.md` first. " +
    "Then write — as your TEXT reply, since only your text reaches the operator — a short, warm check-in with: " +
    "(a) the right small set of questions for today, prioritizing the missing high-value data (this morning's " +
    "fasting glucose, what time he slept, a recent HbA1c if he has one, meds taken, and weight on the weekly " +
    "weigh-in day); and (b) one or two concrete, Iraqi-food-realistic, no-hunger, prayer-anchored next steps. " +
    "Keep it to a few lines — a focused touch-point, not a survey. Do NOT push, deploy, or invent any readings.",
  goal: { kind: "command", command: ["sh", "-c", "false"] }, // never met → fire-once with maxIterations 1
  trigger: { kind: "cron", expr: "0 6 * * *" }, // 06:00 server-local ≈ 09:00 Asia/Baghdad under a UTC clock
  bounds: { maxIterations: 1, budgetUsd: 2 },
  enabledByDefault: false,
};

// Placeholder in MEMORY_DREAM.prompt, interpolated with cfg.memory.dreamLookbackDays at fire time
// (resolveDreamLoop) — the static def is built before cfg loads, so the real lookback window
// isn't known until then (same reason `folder` below is a sentinel — see resolveDreamLoop).
const DREAM_LOOKBACK_PLACEHOLDER = "{{DREAM_LOOKBACK_DAYS}}";

// Nightly memory consolidation ("dreaming"): reviews the company workspace's recent daily-log
// entries plus MEMORY.md/USER.md and proposes consolidations via the `memory` tool, running in
// DREAM MODE — engine-enforced mutation/add/net-chars budgets (cfg.memory.dreamMax*) attached
// ONLY to this loop's run (loopRunExtras + dreamMcpServers), never to any other worker.
//
// Folder: `folder` below is a SENTINEL, not a real path — the company workspace's actual path
// (cfg.companyFolder) isn't known until cfg loads, so resolveDreamLoop rewrites it at fire time
// (mirrors how `prompt`'s lookback-days placeholder is resolved). The daemon's scheduler tick
// resolves every loop's folder (via this exported resolveDreamLoop) BEFORE checking
// scheduler.ts's folderBusy, so the busy-guard sees the REAL company folder here, not the
// sentinel — and folderBusy is company-folder aware (only a RUNNING company session counts as
// busy; the always-registered IDLE default project never starves this loop). See scheduler.ts's
// folderBusy for the full reasoning.
//
// Fire-once, same "goal never met" shape as mywellbeing-checkin (docs/loops.md gotcha): runLoop
// checks the goal BEFORE each iteration, so a goal that can be met on the FIRST check (e.g. exit 0
// with zero iterations run) would skip the worker run entirely — the opposite of what this loop is
// for (the run itself, and its "zero changes is success" verdict, IS the point). `sh -c false`
// (exit 1, never met) with maxIterations 1 fires exactly one iteration, same as mywellbeing.
const MEMORY_DREAM: LoopDef = {
  name: "memory-dream",
  usage: "/loop memory-dream",
  summary: "nightly: consolidate memory/log/ + MEMORY.md/USER.md via dream-budgeted memory writes (never pushes)",
  folder: "company", // sentinel — see the comment above; resolveDreamLoop rewrites this at fire time
  prompt:
    `Review the last ${DREAM_LOOKBACK_PLACEHOLDER} days of \`memory/log/\` entries, plus MEMORY.md and USER.md, ` +
    "in this company workspace. Propose consolidations via the `memory` tool, in priority order: prefer " +
    "`replace` over `remove` over `add`. Supersede facts that have gone stale with an updated `replace`; " +
    "`remove` entries that no longer apply; only `add` a genuinely new, durable fact. If two entries " +
    "contradict each other and you can't tell which is current, do not guess — `add` a `CONFLICT: <summary>` " +
    "entry describing the contradiction for a human to resolve later. Every `memory` call is budget-enforced " +
    "by the engine (mutation/add/net-char caps) — a rejection just means this run's budget is spent, not an " +
    "error to retry. Making ZERO changes is a fully successful run when nothing needs consolidating — do not " +
    "force a change just to have something to show.",
  goal: { kind: "command", command: ["sh", "-c", "false"] }, // never met → fire-once with maxIterations 1
  trigger: { kind: "cron", expr: "0 3 * * *" },
  bounds: { maxIterations: 1, budgetUsd: 3 },
  enabledByDefault: false,
  freshSession: true,
  dreamMemory: true,
  gate: { kind: "builtin", name: "memory-scope" },
};

// Placeholders in SECRETARY.prompt, interpolated at fire time (resolveSecretaryLoop) once the queue
// is known — the static def is built before cfg/the ledger load (same reason `folder`/`trigger` below
// are placeholders). The engine renders the queue DETERMINISTICALLY into {{OPEN_DECISIONS}}; the
// worker only phrases + prioritises it (no AI in the engine; the worker never invents/mutates facts).
const OPEN_DECISIONS_PLACEHOLDER = "{{OPEN_DECISIONS}}";
const STALE_HOURS_PLACEHOLDER = "{{STALE_HOURS}}";
const DEFAULT_STALE_HOURS = 24;

// The secretary digest loop: a scheduled worker (latest model, `workers.secretary`) that reviews the
// open-decisions queue and writes ONE consolidated digest to the operator's high-priority Decisions
// channel, flagging stale items. SILENT when the queue is empty (the `open-decisions` gate no-ops before
// spending a worker run). Read-only over the queue — only the operator (answer/dismiss) or the engine
// changes decision state; the data reaches the worker through the prompt, not a tool.
//
// Fire-once, same "goal never met" shape as memory-dream/mywellbeing (docs/loops.md gotcha): the run
// itself IS the point, so `sh -c false` (exit 1, never met) + maxIterations 1 fires exactly once.
// `folder`/`trigger` are placeholders resolved from cfg at fire time (resolveSecretaryLoop), like the
// dream loop — the real company path + cadence aren't known until cfg loads.
export const SECRETARY: LoopDef = {
  name: "secretary",
  usage: "/loop secretary",
  summary: "waking hours: digest the open-decisions queue to the Decisions channel; silent when empty",
  folder: "company", // sentinel — resolveSecretaryLoop rewrites this to cfg.companyFolder at fire time
  prompt:
    "You are Neo's secretary. These blocking decisions are still waiting on the operator (READ-ONLY — " +
    "the engine tracks them; do NOT try to answer, resolve, or change them):\n\n" +
    `${OPEN_DECISIONS_PLACEHOLDER}\n\n` +
    "Write ONE short, warm digest as your reply — the operator reads it on their high-priority " +
    'Decisions channel. Lead with the headline count ("N decisions wait on you across M projects"). ' +
    "Group by project, stalest first. For each, one line: what is blocked and the clear ask. Flag any " +
    `item waiting longer than ${STALE_HOURS_PLACEHOLDER}h as an escalation (it has been reminded before). ` +
    "Be concise — no preamble, no essay, plain English. Do not invent anything not in the list above.",
  goal: { kind: "command", command: ["sh", "-c", "false"] }, // never met → fire-once with maxIterations 1
  trigger: { kind: "cron", expr: "0 8-22/2 * * *" }, // resolveSecretaryLoop overrides expr from cfg.secretaryCron
  bounds: { maxIterations: 1, budgetUsd: 2 },
  enabledByDefault: false,
  freshSession: true,
  secretary: true,
  gate: { kind: "builtin", name: "open-decisions" },
};

export const LOOPS: LoopDef[] = [GREEN, ERROR_SWEEP, INCIDENT_ACTIONS, prReactionsLoop(), depUpdatesLoop(), DOCS_SWEEP, MYWELLBEING_CHECKIN, MEMORY_DREAM, SECRETARY];

export function isBuiltin(name: string): boolean {
  return LOOPS.some((l) => l.name === name);
}

export { isScriptOnly };

function isLoopDef(x: unknown): x is LoopDef {
  const d = x as Record<string, unknown> | null;
  if (!d || typeof d.name !== "string" || typeof d.folder !== "string" || !d.goal || !d.trigger || !d.bounds) return false;
  return typeof d.prompt === "string" ? d.prompt !== "" || !!d.gate : true;
}

/** Built-in loops (code) ∪ custom loops (store). Built-ins win on a name clash; bad rows are skipped. */
export function effectiveLoops(store?: LoopDefStore): LoopDef[] {
  const rows = typeof store?.listLoopDefs === "function" ? store.listLoopDefs() : [];
  const builtinNames = new Set(LOOPS.map((l) => l.name));
  const custom: LoopDef[] = [];
  for (const row of rows) {
    if (builtinNames.has(row.name)) continue;
    try {
      const d = JSON.parse(row.json);
      if (isLoopDef(d)) custom.push(d);
    } catch {
      // skip a corrupt/hand-edited row rather than crash a scheduler tick
    }
  }
  return [...LOOPS, ...custom];
}

export function matchLoop(args: string, store?: LoopDefStore): LoopDef | undefined {
  const key = args.trim().toLowerCase().replace(/\s+/g, "-");
  return effectiveLoops(store).find((l) => l.name === key);
}

export interface LoopInfo {
  name: string;
  usage: string;
  summary: string;
  scheduled: boolean;
  custom: boolean;
  triggerDesc: string;
  enabled?: boolean;
  /** Effective observe mode: the loop_state override, else the def's own, else false. */
  observe: boolean;
  scriptOnly: boolean;
  /** The last recorded fire; present only when the store keeps loop runs. */
  lastFire?: { at: number; outcome: string; tokens: number };
}

/** The parts of the fire store listLoops reads when it has them (duck typed; a plain store lacks them). */
type RunReader = {
  lastLoopRun?: (name: string) => { startedAt: number; outcome?: string; totalTokens: number } | undefined;
  getObserve?: (name: string) => boolean | undefined;
};

function triggerDesc(t: Trigger): string {
  if (t.kind === "at") return `at ${new Date(t.atMs).toISOString()}`;
  return t.kind === "manual" ? "manual" : t.kind === "cron" ? `cron ${t.expr}` : `every ${Math.round(t.everyMs / 60_000)}m`;
}

/** The available loops as render-friendly rows. Pass the store to merge custom loops + show on/off. */
export function listLoops(store?: LoopStore): LoopInfo[] {
  const rd = (store ?? {}) as RunReader;
  return effectiveLoops(store).map((l) => {
    const run = typeof rd.lastLoopRun === "function" ? rd.lastLoopRun(l.name) : undefined;
    const override = typeof rd.getObserve === "function" ? rd.getObserve(l.name) : undefined;
    return {
    name: l.name,
    usage: l.usage,
    summary: l.summary,
    scheduled: l.trigger.kind !== "manual",
    custom: !isBuiltin(l.name),
    triggerDesc: triggerDesc(l.trigger),
    enabled: store ? (store.isEnabled(l.name) ?? l.enabledByDefault ?? false) : undefined,
    observe: override ?? l.observe ?? false,
    scriptOnly: isScriptOnly(l),
    ...(run ? { lastFire: { at: run.startedAt, outcome: run.outcome ?? "running", tokens: run.totalTokens } } : {}),
    };
  });
}

/** Observe mode ends only by the operator's go-live tap (`/loop <name> live`), which records `loop_observe_off`. */
const OBSERVE_OFF_REFUSAL = "observe can only be turned off by the operator's go-live tap (/loop <name> live)";

type CrudResult = { ok: true; def: LoopDef } | { ok: false; error: string };

export function createLoop(
  input: LoopInput,
  store: LoopDefStore,
  root?: string,
  opts?: { observeDefault?: boolean; now?: number },
): CrudResult {
  if (input.observe === false) return { ok: false, error: OBSERVE_OFF_REFUSAL };
  const res = validateLoopInput(input, { existingNames: effectiveLoops(store).map((l) => l.name), root, now: opts?.now });
  if ("error" in res) return { ok: false, error: res.error };
  const def: LoopDef = { ...res.def, observe: input.observe ?? opts?.observeDefault ?? DEFAULT_LOOPS_CFG.observeNewLoops };
  store.saveLoopDef(def.name, JSON.stringify(def));
  return { ok: true, def };
}

export function updateLoop(name: string, input: LoopInput, store: LoopDefStore, root?: string, opts?: { now?: number }): CrudResult {
  if (isBuiltin(name)) return { ok: false, error: "built-in loops can't be edited" };
  if (input.observe === false) return { ok: false, error: OBSERVE_OFF_REFUSAL };
  const stored = effectiveLoops(store).find((l) => l.name === name);
  if (!stored) return { ok: false, error: `no custom loop "${name}"` };
  const existingNames = effectiveLoops(store)
    .map((l) => l.name)
    .filter((n) => n !== name);
  const res = validateLoopInput({ ...input, name }, { existingNames, root, now: opts?.now });
  if ("error" in res) return { ok: false, error: res.error };
  const def: LoopDef = stored.observe !== undefined && res.def.observe === undefined ? { ...res.def, observe: stored.observe } : res.def;
  store.saveLoopDef(def.name, JSON.stringify(def));
  return { ok: true, def };
}

export function deleteLoop(name: string, store: LoopDefStore): { ok: true } | { ok: false; error: string } {
  if (isBuiltin(name)) return { ok: false, error: "built-in loops can't be deleted" };
  store.deleteLoopDef(name);
  return { ok: true };
}

function schedLabel(l: LoopDef, store?: LoopStore): string {
  if (l.trigger.kind === "manual") return "";
  const cadence =
    l.trigger.kind === "cron"
      ? l.trigger.expr
      : l.trigger.kind === "at"
        ? `at ${new Date(l.trigger.atMs).toISOString()}`
        : `every ${Math.round(l.trigger.everyMs / 60_000)}m`;
  const on = store?.isEnabled(l.name) ?? l.enabledByDefault ?? false;
  return ` [${cadence}: ${on ? "on" : "off"}]`;
}

function formatLoops(store?: LoopStore): string {
  const info = new Map(listLoops(store).map((i) => [i.name, i]));
  const marks = (l: LoopDef) => `${info.get(l.name)?.observe ? " · observe" : ""}${isScriptOnly(l) ? " · script" : ""}`;
  return ["Available loops:", ...effectiveLoops(store).map((l) => `${l.usage} — ${l.summary}${schedLabel(l, store)}${marks(l)}`)].join("\n");
}

/** Rewrites `loop`'s `folder` (sentinel "company" → cfg.companyFolder) and interpolates its
 *  `prompt`'s lookback-days placeholder from cfg — the ONE resolution step every dream-memory
 *  fire path (startLoop, startScheduledLoop) runs before doing anything else with the loop, so
 *  every downstream use (reply text, loopRunExtras, runProjectLoop, loopProjectTag,
 *  memory-scope gate) sees the real folder/prompt. A no-op for every other loop (dreamMemory unset)
 *  and for a dream loop fired with no cfg (falls back to the static placeholders — the memory-scope gate
 *  refuses to run in that case anyway, so the placeholder folder is never actually opened). */
export function resolveDreamLoop(loopIn: LoopDef, cfg?: NeoConfig): LoopDef {
  const loop = withGoalTimeout(loopIn, cfg);
  if (!loop.dreamMemory) return loop;
  return {
    ...loop,
    folder: cfg ? cfg.companyFolder : loop.folder,
    prompt: cfg ? loop.prompt.replace(DREAM_LOOKBACK_PLACEHOLDER, String(cfg.memory.dreamLookbackDays)) : loop.prompt,
  };
}

/** Render the open-decisions queue into a compact, factual list for the secretary prompt — one line
 *  per decision (project · age · reminder count · question), stale items marked. Deterministic + AI-
 *  free: the engine grounds the digest in real queue data; the worker only phrases and prioritises. */
function renderOpenDecisions(rows: DecisionRow[], now: number, staleHours: number): string {
  const staleMs = staleHours * 3_600_000;
  return rows
    .map((d) => {
      const ageH = Math.max(0, Math.round((now - d.createdAt) / 3_600_000));
      const stale = now - d.createdAt >= staleMs ? " ⚠️ STALE" : "";
      const proj = d.project ? `[${d.project}] ` : "";
      const reminded = d.reminderCount > 0 ? ` (reminded ${d.reminderCount}×)` : "";
      return `- ${proj}${d.question} — waiting ${ageH}h${reminded}${stale}`;
    })
    .join("\n");
}

/** A loop's goal with no timeout of its own (built-in or custom) gets `loops.goalTimeoutMs` (0 = none). A loop that
 *  sets its own `timeoutMs` keeps it. */
function withGoalTimeout(loop: LoopDef, cfg?: NeoConfig): LoopDef {
  const ms = cfg?.loops?.goalTimeoutMs ?? 0;
  if (ms <= 0 || loop.goal.timeoutMs !== undefined) return loop;
  return { ...loop, goal: { ...loop.goal, timeoutMs: ms } };
}

/** Fire-time resolution for the secretary loop (mirrors resolveDreamLoop). Rewrites the sentinel
 *  `folder` to `cfg.companyFolder` and `trigger` to `cfg.secretaryCron` (both known only once cfg
 *  loads). WITH a ledger it also does the full fire-time step: render the open-decisions queue into
 *  the `{{OPEN_DECISIONS}}` placeholder and stamp a reminder on each open row (the operator keeps
 *  being reminded). WITHOUT a ledger — the scheduler's folder/trigger pre-resolve — it leaves the
 *  placeholder for the fire path to interpolate once, when the worker actually runs. A no-op for
 *  every other loop (secretary unset). Idempotent on folder/trigger; the queue interpolation runs
 *  only while the placeholder is still present, so a second (ledger) call won't double-stamp. */
export function resolveSecretaryLoop(
  loop: LoopDef,
  cfg?: NeoConfig,
  ledger?: Pick<Ledger, "listOpenDecisions" | "noteDecisionsReminded">,
  now: number = Date.now(),
): LoopDef {
  if (!loop.secretary) return loop;
  const resolved: LoopDef = {
    ...loop,
    folder: cfg ? cfg.companyFolder : loop.folder,
    trigger: cfg ? { kind: "cron", expr: cfg.secretaryCron } : loop.trigger,
  };
  if (!ledger || !resolved.prompt.includes(OPEN_DECISIONS_PLACEHOLDER)) return resolved;
  const staleHours = cfg?.secretaryStaleHours ?? DEFAULT_STALE_HOURS;
  const open = ledger.listOpenDecisions();
  resolved.prompt = resolved.prompt
    .replace(OPEN_DECISIONS_PLACEHOLDER, renderOpenDecisions(open, now, staleHours))
    .replace(STALE_HOURS_PLACEHOLDER, String(staleHours));
  ledger.noteDecisionsReminded(
    open.map((d) => d.id),
    now,
  );
  return resolved;
}

/** The secretary loop's quiet-queue check as a completed 0-iteration LoopOutcome, or undefined (proceed). A thin
 *  wrapper over the `open-decisions` gate rule (loop-gate.ts); a no-op for every other loop (secretary unset). */
export function secretaryGateOutcome(loop: LoopDef, ledger: Pick<Ledger, "listOpenDecisions">): LoopOutcome | undefined {
  if (!loop.secretary) return undefined;
  const g = openDecisionsRule(loop, ledger);
  if (g.fire) return undefined;
  return { met: false, iterations: 0, reason: "stopped", lastDetail: g.detail, spentUsd: 0 };
}

/** A loop that uses the big dispatch preamble (`loop.preamble`): the same rules, with the loop push rule in place
 *  of the interactive one (a loop cannot ask the operator). */
export function loopPreambleBrief(prompt: string): string {
  return briefWithProjectDocs(prompt).replace(PUSH_RULE, LOOP_PUSH_RULE);
}

/** Builds the dream-mode `memory` MCP server for one dream-loop run: dream-budgeted
 *  `memory`/`memory_search` tools (memory-tool.ts) scoped to `folder`, with a diary callback that
 *  appends every mutation ATTEMPT (applied or rejected) to `<folder>/memory/DREAMS.md`, engine-side
 *  and deterministic (plain appendFileSync with a timestamp prefix — no AI in the engine). A fresh
 *  server (and so a fresh, zeroed budget closure) is built per call — callers must build one per
 *  run, never share/reuse across fires. */
function dreamMcpServers(folder: string, cfg: NeoConfig): Record<string, unknown> {
  const dir = memoryDir(folder);
  const diaryPath = join(dir, "DREAMS.md");
  const diary = (line: string): void => {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(diaryPath, `[${new Date().toISOString()}] ${line}\n`, "utf-8");
    } catch {
      // best-effort — a diary write failure must never block or fail the dream run
    }
  };
  const windowTokens = windowTokensFor(undefined, cfg.contextPolicy.windowTokensByModel);
  const tools = memoryTools(folder, cfg.memory, windowTokens, {
    dream: {
      maxMutations: cfg.memory.dreamMaxMutations,
      maxAdds: cfg.memory.dreamMaxAdds,
      maxNetChars: cfg.memory.dreamMaxNetChars,
      diary,
    },
  });
  const makeServer = () => createSdkMcpServer({ name: "memory", version: "1.0.0", tools });
  const server = makeServer();
  registerCodexMcpTools(server, tools.map((t) => t.name), makeServer);
  return { memory: server };
}

const ANSWERS_HEADING = "## Operator answers since the last fire";
const ANSWERS_MAX = 20;
const ANSWER_CHARS = 500;
const answersKey = (name: string): string => `loop:${name}:answersThrough`;

/** The engine-rendered block of the operator's answers to THIS loop's decisions since the mark kept in
 *  ledger meta `loop:<name>:answersThrough` (W2 §4.5). Advances the mark. "" when there is nothing new. */
function takeLoopAnswers(loop: LoopDef, ledger: Pick<Ledger, "answeredDecisionsFor" | "getMeta" | "setMeta">, now: number): string {
  const mark = ledger.getMeta(answersKey(loop.name))?.value;
  const after = typeof mark === "number" ? mark : 0;
  const rows = ledger.answeredDecisionsFor(loopDecisionMarker(loop.name), after, ANSWERS_MAX);
  if (rows.length === 0) return "";
  ledger.setMeta(answersKey(loop.name), Math.max(...rows.map((r) => r.answeredAt ?? after)), now);
  const lines = rows.map((r) => `- ${r.question}\n  Answer: ${(r.answer ?? "").slice(0, ANSWER_CHARS)}`);
  return `${ANSWERS_HEADING}\n${lines.join("\n")}`;
}
const withAnswers = (base: (p: string) => string, block: string): ((p: string) => string) => (block ? (p) => `${base(p)}\n\n${block}` : base);

/** The loop worker's `neo` server: ONLY `ask_operator` (no dispatch, todo, notes or relay). */
function loopAskServer(loop: LoopDef, ledger: Ledger, postDecision: NonNullable<DispatchDeps["postDecision"]>, chatId: number, trace?: Trace) {
  const raiseDeps = { ledger, postDecision, ...(trace ? { trace } : {}) };
  const makeServer = () =>
    createSdkMcpServer({
      name: "neo",
      version: "1.0.0",
      tools: [
        askOperatorTool({
          raise: (p) => raiseOperatorDecision(raiseDeps, p),
          replyChat: chatId,
          folder: loop.folder,
          projectName: basename(loop.folder),
          loopName: loop.name,
          causeFor: () => undefined,
        }),
      ],
    });
  const server = makeServer();
  registerCodexMcpTools(server, ["ask_operator"], makeServer);
  return server;
}

/** cfg-derived extras for a loop run: per-path RunDeps profiles (loop worker + judge), the
 *  freshSession flag, and a context-policy gate on the carried resume id — plus the (possibly
 *  test-injected) GoalCheck, so every run site spreads exactly ONE object into runProjectLoop.
 *  cfg omitted ⇒ today's behavior (no profile, no gate). For the memory-dream loop ONLY
 *  (loop.dreamMemory), also attaches the dream-budgeted `memory` MCP server to runDeps.mcpServers —
 *  every other loop's runDeps is untouched (dreamMcpServers is never called for them). `loop` must
 *  already be folder-resolved (resolveDreamLoop) so the server + diary target the real folder. */
function loopRunExtras(
  loop: LoopDef,
  deps: { run?: typeof runOrder; check?: GoalCheck; cfg?: NeoConfig; store?: LoopStore; trace?: Trace; postDecision?: DispatchDeps["postDecision"]; now?: () => number },
  readOnly = false,
  chatId?: number,
): {
  runDeps?: RunDeps;
  resolveRunDeps?: () => RunDeps;
  freshSession?: boolean;
  gateResume?: (id: string) => Promise<string | undefined>;
  /** Records the run's structured events (ADR-0094: the instruction check) in the ledger. */
  onEvent?: (kind: string, data?: Record<string, unknown>) => void;
  check: GoalCheck;
  /** The engine-rendered operator answers for this fire's brief ("" = none). */
  answers: string;
} {
  const cfg = deps.cfg;
  // W2 §4.5: only a loop the operator switched on (config AND the loop) may ask; never an observe fire.
  const ledger = asLedger(deps.store);
  const asking = !!(cfg?.loops?.askOperator && loop.askOperator && !readOnly && deps.postDecision && ledger && chatId !== undefined);
  const answers = asking && ledger ? takeLoopAnswers(loop, ledger, (deps.now ?? Date.now)()) : "";
  // The secretary digest runs on its own worker profile (the latest model, `workers.secretary`);
  // every other loop uses the shared `loop` profile.
  // An observe fire is read-only: every iteration's RunDeps gains READONLY_DENY (W2 §4.1).
  const readOnlyDeps = (base: RunDeps): RunDeps =>
    readOnly ? { ...base, disallowedTools: [...new Set([...(base.disallowedTools ?? []), ...READONLY_DENY])] } : base;
  const baseRunDeps = cfg ? () => {
    // The project name is the configured identity (as everywhere else in Neo), never a path-prefix
    // authorization. It selects only this loop's explicit Docker opt-in.
    const codexDockerSocket = cfg.projects?.[basename(loop.folder)]?.codexDockerSocket;
    const runDeps = profileDeps(cfg, loop.secretary ? "secretary" : "loop", codexDockerSocket ? { codexDockerSocket } : {});
    if (loop.dreamMemory) runDeps.mcpServers = dreamMcpServers(loop.folder, cfg);
    if (asking && ledger && deps.postDecision && chatId !== undefined) {
      runDeps.mcpServers = { ...runDeps.mcpServers, neo: loopAskServer(loop, ledger, deps.postDecision, chatId, deps.trace) };
    }
    return runDeps;
  } : undefined;
  const resolveRunDeps = baseRunDeps ? () => readOnlyDeps(baseRunDeps()) : readOnly ? () => readOnlyDeps({}) : undefined;
  return {
    answers,
    resolveRunDeps,
    ...(ledger ? { onEvent: (kind: string, data?: Record<string, unknown>) => { if (kind === "instruction_files_changed") ledger.recordEvent(kind, { folder: loop.folder, ...(data ? { data } : {}) }); } } : {}),
    freshSession: loop.freshSession,
    gateResume: cfg
      ? async (id: string) => {
          const ctx = await sessionContext(loop.folder, id, {
            windowTokensByModel: deps.store ? contextWindows(deps.store, cfg.contextPolicy.windowTokensByModel) : cfg.contextPolicy.windowTokensByModel,
          });
          const obs = deps.store?.listCacheObservations(cfg.contextPolicy.cacheObsWindow ?? CACHE_OBS_WINDOW) ?? [];
          const ttlMs = effectiveCacheTtlMs(obs, cfg.contextPolicy);
          const decision = decideContext(ctx, cfg.contextPolicy, ttlMs, { boundary: "resume" });
          if (decision.verdict === "keep") return id;
          // A loop's standing brief is re-read every iteration, so a fresh start loses nothing — but
          // it is still a context reset, recorded with its reason (ADR-0021).
          try {
            deps.store?.recordContextEvent?.(loop.folder, "fresh", ctx.occupancy, undefined, { reason: decision.reason, boundary: "resume", sessionId: id });
          } catch {
            // observer only
          }
          return undefined;
        }
      : undefined,
    check:
      deps.check ??
      (() => makeGoalCheck(loop.goal, {
        cwd: loop.folder,
        run: deps.run,
        runDeps: cfg ? profileDeps(cfg, "judge", { disallowedTools: READONLY_DENY }) : undefined,
        onEvent: instructionEventSink(ledger, { folder: loop.folder }),
      })()),
  };
}

/** Run a loop end to end, streaming progress and a final outcome line to the channel. */
/** Start an operator-requested loop in the background (Telegram `/loop <name>`, a run button, the web
 *  console). The run is its own unit of work (ADR-0010): a crash is reported as an engine fault and the
 *  operator's chat is told the loop failed — never an unhandled rejection, never silence. */
export function launchLoop(loop: LoopDef, chatId: number, deps: LoopDeps): void {
  faults.contain(
    "loop.manual",
    () =>
      startLoop(loop, chatId, deps).catch((e) => {
        faults.contain("loop.manual.reply", () => deps.reply(chatId, `🔁 ${loop.name}: ❌ failed — ${e instanceof Error ? e.message : String(e)}`));
        throw e;
      }),
    { loop: loop.name, folder: loop.folder },
  );
}

const OBSERVE_PREFIX = "🔎 observe · ";

/** The fire controller's deps from a fire's own deps (W2 §4.1): no store/ledger → no rows, caps or counter. */
function fireDepsOf(deps: { cfg?: NeoConfig; store?: unknown; now?: () => number }): FireDeps {
  const store = asFireStore(deps.store);
  const ledger = asLedger(deps.store);
  return {
    loops: deps.cfg?.loops ?? DEFAULT_LOOPS_CFG,
    ...(deps.cfg ? { cfg: deps.cfg } : {}),
    ...(store ? { store } : {}),
    ...(ledger ? { ledger } : {}),
    now: deps.now ?? Date.now,
  };
}

export async function startLoop(loopIn: LoopDef, chatId: number, deps: LoopDeps): Promise<LoopOutcome> {
  const resolved = resolveDreamLoop(loopIn, deps.cfg);
  const fd = fireDepsOf(deps);
  const plan = await preFire(resolved, "manual", fd);
  if (plan.kind === "skip") {
    await deps.reply(chatId, `🔁 ${resolved.name}: ⚠️ ${plan.outcome.lastDetail}`);
    return plan.outcome;
  }
  if (plan.kind === "done") {
    if (plan.report) await deps.reply(chatId, plan.report);
    if (plan.alert) await (deps.alert ?? ((t: string) => deps.reply(chatId, t)))(plan.alert);
    return plan.outcome;
  }
  const loop = plan.loop;
  const { line, cause } = loopThread(deps.trace, loop, chatId, deps.cfg);
  await deps.reply(chatId, `🔁 ${loop.name}: starting on ${loop.folder}…`);
  const { check, answers, ...extras } = loopRunExtras(loop, deps, plan.readOnly, chatId);
  const planStart = deps.plans ? headSha(loop.folder) : undefined;
  let out: LoopOutcome;
  try {
    out = await runProjectLoop(
      {
        folder: loop.folder,
        prompt: loop.prompt,
        goal: loop.goal,
        bounds: loop.bounds,
        onProgress: (m) => {
          // An observe fire's text is the whole report (what it would change): never cut it.
          const text = !plan.observe && m.length > 220 ? `${m.slice(0, 220)}…` : m;
          line(text, "progress");
          void deps.reply(chatId, text);
        },
        shouldStop: deps.shouldStop,
        brief: withAnswers(loop.preamble ? loopPreambleBrief : (p) => loopBrief(p), answers),
        ...extras,
      },
      { run: deps.run, check },
    ).finally(() => loopPlans(deps.plans, loop, chatId, planStart, cause));
  } catch (e) {
    failFire(loop, plan, e, fd);
    throw e;
  }
  const outcome = `🔁 ${loop.name}: ${out.met ? "✅ goal met" : `⚠️ ${out.reason}`} after ${out.iterations} iteration(s) — ${out.lastDetail}`;
  await deps.reply(chatId, outcome + line(outcome, "result"));
  // A goal-report loop's goal output is its message (ADR-0045) — a manual run sends it too, or the
  // reminder its goal just recorded as sent would never reach the operator.
  const report = loop.report === "goal" && out.met ? (out.lastOutput ?? "").trim() : "";
  if (report) await deps.reply(chatId, report);
  // A manual fire always answers with its progress and outcome lines, so it is never "quiet".
  const fin = finishFire(loop, plan, { outcome: out, delivered: true }, fd);
  if (fin.denialsLine) await deps.reply(chatId, fin.denialsLine);
  if (fin.alert) await (deps.alert ?? ((t: string) => deps.reply(chatId, t)))(fin.alert);
  return out;
}

/** Deliver a scheduled loop's worker output to the operator channel, tagged with the loop's project. */
export interface ScheduledLoopDeps {
  /** Operator-channel sink, same shape as dispatch's reply — `(chatId, text, project)`. */
  reply: (chatId: number, text: string, project?: string) => void | Promise<void>;
  /** Where to deliver (the operator's admin chat id). */
  chatId: number;
  /** Injectable worker runner (tests); defaults to the real session-runner. */
  run?: typeof runOrder;
  /** Injectable goal (tests); defaults to the loop's Goal. */
  check?: GoalCheck;
  /** Throttle / kill-switch wired in by the daemon (meter.shouldThrottleBackground). */
  shouldStop?: () => boolean;
  /** Config for per-path worker profiles (loop/judge via profileDeps) + context-policy resume
   *  gating. Omitted (e.g. in tests that don't care) ⇒ today's behavior: no profile, no gate. */
  cfg?: NeoConfig;
  /** Loop store — only `listCacheObservations` is used here, to derive the LEARNED cache TTL for
   *  the resume gate. Omitted ⇒ the gate falls back to cacheTtlFallbackMs (no observations). */
  store?: LoopStore;
  /** The cause seam (ADR-0015): each fire roots its own `loop` thread and files the worker's lines
   *  there. Absent → no thread, exactly as before. */
  trace?: Trace;
  /** The plan registry (ADR-0019): a fire's end sends the plans it wrote. Absent → none. */
  plans?: PlanDeps;
  /** Where a fire controller alert goes (the daemon passes its operator alert; default: `reply`). */
  alert?: (text: string) => void | Promise<void>;
  /** Posts a decision card to the Decisions channel (wired by the daemon on the operator surface). With
   *  `loops.askOperator` and `LoopDef.askOperator` it lets the loop worker raise decisions (W2 §4.5). */
  postDecision?: DispatchDeps["postDecision"];
  now?: () => number;
}

/** The project tag for a scheduled loop's worker lines — the folder's basename (e.g. /home/acme →
 *  "acme"), matching how dispatch attributes a project (registry uses basename too). */
export function loopProjectTag(loop: LoopDef): string {
  return basename(loop.folder);
}

/**
 * Run a SCHEDULED loop quietly, forwarding ONLY real worker text to the operator's channel tagged
 * with the loop's project — the same #project streaming style as dispatch. Unlike the interactive
 * startLoop, it emits no "starting" / per-iteration / outcome chrome: a loop that produces no worker
 * text sends nothing (silent success), so a reminder loop (e.g. a nightly hearings reminder) is quiet
 * when there's nothing to report. Escalations stay auto-denied (via runProjectLoop). Used by the
 * daemon's loop scheduler so scheduled-loop output reaches Telegram/web, not just daemon stdout.
 */
export async function startScheduledLoop(loopIn: LoopDef, deps: ScheduledLoopDeps): Promise<LoopOutcome> {
  const resolved = resolveDreamLoop(loopIn, deps.cfg);
  const project = loopProjectTag(resolved);
  const fd = fireDepsOf(deps);
  const alertTo = deps.alert ?? ((t: string) => deps.reply(deps.chatId, t));
  const plan = await preFire(resolved, "scheduled", fd);
  if (plan.kind === "skip") {
    if (plan.notice) await deps.reply(deps.chatId, plan.notice, project);
    return plan.outcome;
  }
  if (plan.kind === "done") {
    if (plan.report) await deps.reply(deps.chatId, plan.report, project);
    if (plan.alert) await alertTo(plan.alert);
    return plan.outcome;
  }
  const loop = plan.loop;
  const silentToken = fd.loops.silentToken;
  const { line, cause } = loopThread(deps.trace, loop, deps.chatId, deps.cfg);
  const { check, answers, ...extras } = loopRunExtras(loop, deps, plan.readOnly, deps.chatId);
  const planStart = deps.plans ? headSha(loop.folder) : undefined;
  let delivered = false;
  let out: LoopOutcome;
  try {
    out = await runProjectLoop(
      {
        folder: loop.folder,
        prompt: loop.prompt,
        goal: loop.goal,
        bounds: loop.bounds,
        // worker text only — no engine chrome; the silence token means "nothing to report"
        onMessage: (t) => {
          if (silentToken && t.trim() === silentToken) return;
          line(t, "text");
          if (loop.report === "goal" && !plan.observe) return;
          delivered = true;
          void deps.reply(deps.chatId, plan.observe ? `${OBSERVE_PREFIX}${t}` : t, project);
        },
        shouldStop: deps.shouldStop,
        brief: withAnswers(loop.preamble ? loopPreambleBrief : (p) => loopBrief(p, silentToken ? { silentToken } : undefined), answers),
        ...extras,
      },
      { run: deps.run, check },
    ).finally(() => loopPlans(deps.plans, loop, deps.chatId, planStart, cause));
  } catch (e) {
    failFire(loop, plan, e, fd);
    throw e;
  }
  // A goal-report loop's one message is its goal's output (deterministic), sent once, and only when
  // the goal was met — a failing goal's output is not a report.
  const report = out.met ? (out.lastOutput ?? "").trim() : "";
  if (loop.report === "goal" && report) {
    line(report, "text");
    await deps.reply(deps.chatId, plan.observe ? `${OBSERVE_PREFIX}${report}` : report, project);
    delivered = true;
  }
  const fin = finishFire(loop, plan, { outcome: out, delivered }, fd);
  if (fin.denialsLine) await deps.reply(deps.chatId, fin.denialsLine, project);
  if (fin.alert) await alertTo(fin.alert);
  return out;
}

/** Parse + dispatch a /loop command. Returns true if it was a /loop (handled), else false. */
export function handleLoop(text: string, chatId: number, deps: LoopDeps): boolean {
  const t = text.trim();
  if (t !== "/loop" && !t.startsWith("/loop ")) return false;
  const args = t.slice("/loop".length).trim();
  if (!args) {
    void deps.reply(chatId, formatLoops(deps.store));
    return true;
  }
  // "<name> live|observe" — set the observe override (matched before the on|off toggle).
  const observe = args.match(/^(.*?)\s+(live|observe)$/i);
  if (observe) {
    const loop = matchLoop(observe[1], deps.store);
    if (!loop) {
      void deps.reply(chatId, `No loop "${observe[1]}".\n\n${formatLoops(deps.store)}`);
      return true;
    }
    const store = asFireStore(deps.store);
    const ledger = asLedger(deps.store);
    if (!store || !ledger) {
      void deps.reply(chatId, "Observe control is unavailable right now.");
      return true;
    }
    const on = observe[2].toLowerCase() === "observe";
    setLoopObserve({ store, ledger, now: (deps.now ?? Date.now)() }, loop, on, "operator");
    void deps.reply(chatId, `🔁 ${loop.name}: ${on ? "observe (read-only)" : "live"}`);
    return true;
  }
  // "<name> on|off" — toggle a schedule.
  const toggle = args.match(/^(.*?)\s+(on|off)$/i);
  if (toggle) {
    const loop = matchLoop(toggle[1], deps.store);
    if (!loop) {
      void deps.reply(chatId, `No loop "${toggle[1]}".\n\n${formatLoops(deps.store)}`);
      return true;
    }
    if (!deps.store) {
      void deps.reply(chatId, "Schedule control is unavailable right now.");
      return true;
    }
    const on = toggle[2].toLowerCase() === "on";
    deps.store.setEnabled(loop.name, on);
    void deps.reply(chatId, `🔁 ${loop.name}: schedule ${on ? "on" : "off"}`);
    return true;
  }
  const loop = matchLoop(args, deps.store);
  if (!loop) {
    void deps.reply(chatId, `No loop "${args}".\n\n${formatLoops(deps.store)}`);
    return true;
  }
  launchLoop(loop, chatId, deps); // background; streams via deps.reply
  return true;
}
