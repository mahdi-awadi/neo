// Read-only startup and follow-up timing. The CLI outputs only aggregate counts and durations.
// bun --no-env-file tools/command-timing.ts [--ledger path] [--since UTC] [--until UTC] [--project name]
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { LEDGER_PATH } from "../src/engine/ledger";
import { timingDistribution as distribution } from "../src/engine/queue-timing";

type Window = { since: number; until: number; project?: string };
type Launch = {
  created: number; lane: "queued" | "direct";
  dispatch?: number; preparation?: number; indexWait?: number; contextGate?: number; contextPack?: number;
  priorHandoff?: number; transitionHandoff?: number;
  start?: number; sdk?: "claude" | "codex"; mode?: "fresh" | "resume";
  context?: number; ready?: number; tool?: number; text?: number; activity?: number; repeated?: boolean;
};
type StartEvent = {
  kind: string; at: number; orderId: string; phase: string | null; provider: string | null; resume: number | null;
  preparation: unknown; indexWait: unknown; contextGate: unknown; contextPack: unknown;
  priorHandoff: unknown; transitionHandoff: unknown;
};

const validMs = (ms: unknown): ms is number => typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0;
const inWindow = "at>=? AND at<?";
const folderFilter = "(? IS NULL OR substr(folder,-length(?))=?)";
const safeData = "CASE WHEN json_valid(data) THEN data END";

function launches(db: Database, span: Window, suffix: string | null) {
  const orders = new Map<string, Launch>();
  const input = db.query<{ id: string; created: number; queued: number }, [number, number, string | null, string | null, string | null]>(`
    SELECT id,created_at AS created,todo_id IS NOT NULL AS queued FROM orders
    WHERE source='neo' AND created_at>=? AND created_at<? AND ${folderFilter}`);
  for (const row of input.iterate(span.since, span.until, suffix, suffix, suffix)) {
    orders.set(row.id, { created: row.created, lane: row.queued ? "queued" : "direct" });
  }
  let additionalStarts = 0;
  const events = db.query<StartEvent, [number, number]>(`
    SELECT kind,at,order_id AS orderId,j->>'phase' AS phase,j->>'provider' AS provider,j->>'resume' AS resume,
           j->>'preparationMs' AS preparation,j->>'indexWaitMs' AS indexWait,j->>'contextGateMs' AS contextGate,j->>'contextPackMs' AS contextPack,
           j->>'priorHandoffMs' AS priorHandoff,j->>'transitionHandoffMs' AS transitionHandoff
    FROM (SELECT kind,at,rowid AS seq,order_id,${safeData} AS j FROM events
          WHERE ${inWindow} AND order_id IS NOT NULL AND kind IN ('dispatch_start','session_start','worker_context_launch','worker_startup'))
    ORDER BY at,seq`);
  for (const e of events.iterate(span.since, span.until)) {
    const run = orders.get(e.orderId);
    if (!run || e.at < run.created) continue;
    if (e.kind === "session_start") {
      if (run.start !== undefined) {
        additionalStarts++;
        run.repeated = true; // do not attribute a retry's activity to the initial launch
      } else {
        run.start = e.at;
        run.sdk = e.provider === "codex" ? "codex" : "claude";
        run.mode = e.resume === 1 ? "resume" : "fresh";
      }
    } else if (e.kind === "dispatch_start" && run.start === undefined && run.dispatch === undefined) {
      run.dispatch = e.at;
      for (const field of ["preparation", "indexWait", "contextGate", "contextPack", "priorHandoff", "transitionHandoff"] as const) {
        if (validMs(e[field])) run[field] = e[field];
      }
    } else if (run.start !== undefined && !run.repeated) {
      if (e.kind === "worker_context_launch") run.context ??= e.at;
      if (e.kind === "worker_startup") {
        if (e.phase === "ready") run.ready ??= e.at;
        if (e.phase === "tool" || e.phase === "text") {
          run[e.phase] ??= e.at;
          run.activity ??= e.at;
        }
      }
    }
  }
  const groups = new Map<string, Launch[]>();
  let withoutStart = 0;
  for (const row of orders.values()) {
    if (row.start === undefined) { withoutStart++; continue; }
    const key = [row.lane, row.sdk, row.mode].join("/");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const launches = [...groups.keys()].sort().map(key => {
    const rows = groups.get(key)!;
    const { lane, sdk, mode } = rows[0];
    const sample = (read: (row: Launch) => number | undefined) => distribution(rows.map(read).filter(validMs));
    const after = (field: "context" | "ready" | "tool" | "text" | "activity") =>
      sample(r => r[field] === undefined ? undefined : r[field] - r.start!);
    return {
      lane, sdk, mode, starts: rows.length, orderToSession: sample(r => r.start! - r.created),
      dispatchToSession: sample(r => r.dispatch === undefined ? undefined : r.start! - r.dispatch),
      preparation: sample(r => r.preparation), indexWait: sample(r => r.indexWait),
      priorHandoff: sample(r => r.priorHandoff), transitionHandoff: sample(r => r.transitionHandoff),
      contextGate: sample(r => r.contextGate), contextPack: sample(r => r.contextPack),
      sessionToContext: after("context"), sessionToReady: after("ready"), sessionToText: after("text"),
      sessionToTool: after("tool"), sessionToActivity: after("activity"),
    };
  });
  return { orders: { created: orders.size, withoutStart, additionalStarts }, launches };
}

function queue(db: Database, { since, until, project }: Window) {
  const todos = new Map<number, { created: number; claim?: number; started?: boolean; wait?: string }>();
  const tasks = db.query<{ id: number; created: number }, [number, number, string | null, string | null]>(`
    SELECT id,created_at AS created FROM project_todos WHERE created_at>=? AND created_at<? AND (? IS NULL OR project=?)`);
  for (const task of tasks.iterate(since, until, project ?? null, project ?? null)) todos.set(task.id, { created: task.created });
  const starts: number[] = [], claims: number[] = [], preparations: number[] = [];
  let claimsBeforeStart = 0, repeatedClaimsBeforeStart = 0, additionalStarts = 0;
  const reasons = new Set(["exclusive_run", "exclusive_drain", "host_capacity", "project_capacity", "worker_transition", "handing off", "paused", "plan_held", "tool_approval", "background_task", "busy"]);
  const timings = db.query<{ kind: string; at: number; id: number; phase: string; reason: string }, [number, number]>(`
    SELECT kind,at,CASE WHEN kind='todo_wait' THEN j->>'id' ELSE j->>'todoId' END AS id,j->>'phase' AS phase,j->>'reason' AS reason FROM
      (SELECT kind,at,rowid AS seq,${safeData} AS j FROM events WHERE ${inWindow} AND kind IN ('queue_timing','todo_wait'))
    WHERE kind='todo_wait' OR j->>'v'=1 ORDER BY at,seq`);
  for (const e of timings.iterate(since, until)) {
    const task = todos.get(e.id);
    if (!task || e.at < task.created) continue;
    if (e.kind === "todo_wait") {
      if (!task.started) task.wait ??= reasons.has(e.reason) ? e.reason : "other";
    } else if (e.phase === "started") {
      if (task.started) additionalStarts++;
      else {
        starts.push(e.at - task.created);
        if (task.claim !== undefined) preparations.push(e.at - task.claim);
      }
      task.started = true;
    } else if (e.phase === "claimed" && !task.started) {
      claimsBeforeStart++;
      if (task.claim !== undefined) repeatedClaimsBeforeStart++;
      else {
        task.claim = e.at;
        claims.push(e.at - task.created);
      }
    }
  }
  const firstWait: Record<string, number> = {};
  for (const { wait = "noneRecorded" } of todos.values()) firstWait[wait] = (firstWait[wait] ?? 0) + 1;
  return { created: todos.size, withoutStart: todos.size - starts.length, additionalStarts,
    claimsBeforeStart, repeatedClaimsBeforeStart, firstWait, queuedToClaim: distribution(claims),
    claimToStart: distribution(preparations), queuedToStart: distribution(starts) };
}

function messages(db: Database, { since, until }: Window, suffix: string | null) {
  // A warm session can predate the window. An SDK queue can also contain engine follow-ups.
  // Never correlate the two by order ID or by position.
  const deliveries = { midTurn: [] as number[], afterTurn: [] as number[], resumed: [] as number[], joined: [] as number[] };
  const claudeNext: number[] = [], claudeLater: number[] = [], codexTurn: number[] = [];
  const approvalWaits: number[] = [];
  let timeouts = 0;
  let accepted = 0, heldForApproval = 0, missingTiming = 0;
  type Message = { kind: string; outcome: string; held: unknown; midTurn: number; delivery: unknown; provider: string; priority: string; wait: unknown };
  const events = db.query<Message, [number, number, string | null, string | null, string | null]>(`
    SELECT kind,j->>'outcome' AS outcome,j->>'held' AS held,j->>'midTurn' AS midTurn,j->>'deliveryMs' AS delivery,
           j->>'provider' AS provider,j->>'priority' AS priority,
           CASE WHEN kind='worker_followup' THEN j->>'waitMs'
                WHEN kind='approval_timeout' AND json_type(j,'$.waitedMs')='integer' THEN j->>'waitedMs' END AS wait
    FROM (SELECT kind,${safeData} AS j FROM events WHERE ${inWindow} AND kind IN ('project_message','worker_followup','approval_timeout') AND ${folderFilter})`);
  for (const e of events.iterate(since, until, suffix, suffix, suffix)) {
    if (e.kind === "approval_timeout") {
      // The timeout can follow an approval opened before the window, with
      // zero or many intervening messages. Use only its own elapsed time.
      timeouts++;
      if (validMs(e.wait)) approvalWaits.push(e.wait);
    } else if (e.kind === "project_message") {
      if (e.outcome !== "resumed" && e.outcome !== "joined" && e.outcome !== "steered") continue;
      accepted++;
      if (e.held === "approval") heldForApproval++;
      const route = e.outcome !== "steered" ? e.outcome : e.midTurn === 1 ? "midTurn" : e.midTurn === 0 ? "afterTurn" : undefined;
      if (route && validMs(e.delivery)) deliveries[route].push(e.delivery);
      else missingTiming++;
    } else if (validMs(e.wait)) {
      if (e.provider === "claude" && e.priority === "next") claudeNext.push(e.wait);
      if (e.provider === "claude" && e.priority === "later") claudeLater.push(e.wait);
      if (e.provider === "codex" && e.priority === "turn") codexTurn.push(e.wait);
    }
  }
  return {
    approvalTimeouts: { recorded: timeouts, missingTiming: timeouts - approvalWaits.length, waited: distribution(approvalWaits) },
    forwarding: { accepted, heldForApproval, missingTiming, midTurn: distribution(deliveries.midTurn), afterTurn: distribution(deliveries.afterTurn),
      resumed: distribution(deliveries.resumed), joined: distribution(deliveries.joined) },
    followups: { claudeNext: distribution(claudeNext), claudeLater: distribution(claudeLater), codexTurn: distribution(codexTurn) },
  };
}

function validate(span: Window) {
  if (!validMs(span.since) || !validMs(span.until) || span.until <= span.since || !Number.isFinite(new Date(span.until).getTime())) throw new Error("Invalid time range");
  if (span.project !== undefined && !/^[\w][\w.-]*$/.test(span.project)) throw new Error("Invalid project name");
}

export function commandTiming(path: string, span: Window) {
  validate(span);
  const suffix = span.project === undefined ? null : "/" + span.project;
  const db = new Database(path, { readonly: true });
  try {
    return db.transaction(() => ({
      since: new Date(span.since).toISOString(), until: new Date(span.until).toISOString(),
      ...launches(db, span, suffix), queue: queue(db, span), ...messages(db, span, suffix),
    }))();
  } finally { db.close(); }
}

function utc(value: string) {
  const time = Date.parse(value);
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)?$/.test(value) ||
      !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value.slice(0, 10)) throw new Error("Invalid UTC timestamp");
  return time;
}

export function timingArgs(args: string[], now = Date.now()) {
  const { values } = parseArgs({ args, options: {
    ledger: { type: "string" }, project: { type: "string" }, since: { type: "string" }, until: { type: "string" },
  } });
  const until = values.until === undefined ? now : utc(values.until);
  const since = values.since === undefined ? until - 86_400_000 : utc(values.since);
  const span = { since, until, project: values.project };
  validate(span);
  return { ...span, ledger: values.ledger ?? LEDGER_PATH };
}

if (import.meta.main) {
  try {
    const { ledger, ...span } = timingArgs(Bun.argv.slice(2));
    console.log(JSON.stringify(commandTiming(ledger, span), null, 2));
  } catch {
    console.error("Supply an existing compatible ledger, a project name if needed and a valid UTC interval.");
    console.error("Usage: bun tools/command-timing.ts [--ledger path] [--project name] [--since UTC] [--until UTC]");
    process.exitCode = 1;
  }
}
