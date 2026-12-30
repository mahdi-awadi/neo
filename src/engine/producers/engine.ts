/** The engine producer (ADR-0018, spec §7 + §8): what the engine itself knows needs the operator — a
 *  stuck approval, a dispatch that repeats itself (the mark dispatch.ts sets, spec §8.1), a paused
 *  queue, a failed or long-waiting thread, a stale decision, an impossible context %, and (ADR-0067) the
 *  task history's services off or down too long and a failing snapshot backup. It reads only the ledger,
 *  the registry and in-memory states (an injectable context measure, the newest indexer pass, the backup
 *  schedule), so it runs on every heartbeat tick. Plain code, no AI. */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { PAGE_MAX, type AttentionDraft, type Ledger, type ThreadRow } from "../ledger";
import type { Registry } from "../registry";
import type { SessionInfo } from "../../types";
import { liveDrafts, reconcileAll } from "../attention";
import { faults } from "../fault";
import { isValidCron } from "../trigger";
import type { HistoryCfg } from "../history/defaults";
import type { ServiceReport } from "../history/indexer";
import { operatorStep, type HistoryService } from "../history/services";
import type { BackupState } from "../backup/schedule";
import { DEFAULT_INSTRUCTION_FILES_CFG, readRegularInstruction } from "../instruction-files";
import { readMemoryIndex, nodeNoteFs, type NoteFs } from "../memory-dir";
import type { AutoMemoryCfg } from "../learn-cfg";
import type { RepoTarget } from "../history/repo-feed";
import { METER_KEYS, type MeterFinding } from "../direct-meter";
import type { Pace } from "../pace";
import type { UsageCfg } from "../usage-cfg";

const HOUR = 3_600_000;

/** Every kind this producer raises (the attention briefs need one template per kind). */
export const ENGINE_KINDS = [
  "approval_stuck", "dispatch_spinning", "queue_paused", "thread_failed", "thread_waiting", "decision_stale", "ctx_window_suspect",
  "history_off", "history_degraded", "backup_failed", "instruction_changed",
] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];

/** The auto-memory health kinds (W7 §9.6, ADR-0100). Their own list: they offer `tidy`, not `→ todo`, so they have
 *  no brief template (the engine kinds above all have one). */
export const MEMORY_KINDS = ["memory_over_limit", "memory_near_limit"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
/** The ledger meta key that holds the requested memory tidy (`{ project, at }`); the `memory-tidy` loop's gate reads it. */
export const MEMORY_TIDY_REQUEST_KEY = "memory-tidy:request";

/** Ask for a memory tidy of one project (W7 §9.7): write the request, then fire the `memory-tidy` loop when the daemon
 *  gave a fire hook. The one path for the console button, the `tidy` tap and `/memory tidy`. The write is synchronous,
 *  before any await. Returns whether the loop was fired (false: the request waits for the loop's next fire). */
/** `busy` (optional) lets a synchronous caller (the `/memory tidy` command) say "already running" without awaiting. */
export type MemoryTidyFire = { fire: () => Promise<void | "running">; busy?: () => boolean };
/** `started`: the loop was fired. `queued`: no fire hook, the request waits for the loop's next fire. `running`: a tidy
 *  fire is already in flight (single-flight); the request stays written for it or the next fire. */
export type MemoryTidyRequest = "started" | "queued" | "running";
export async function requestMemoryTidy(ledger: Pick<Ledger, "setMeta">, project: string, now: number, memoryTidy?: MemoryTidyFire): Promise<MemoryTidyRequest> {
  ledger.setMeta(MEMORY_TIDY_REQUEST_KEY, { project, at: now }, now);
  if (!memoryTidy) return "queued";
  return (await memoryTidy.fire()) === "running" ? "running" : "started";
}

/** The usage alert kinds (ADR-0113, spec §5 0.3). Their own list, like MEMORY_KINDS: snooze or dismiss only, no brief. Off unless
 *  `usage.alerts.enabled`. */
export const USAGE_KINDS = ["usage_pace_projected", "usage_model_week", "usage_fork_context", "usage_session_burn", "usage_cache_write"] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];

/** The meter's findings, from its ledger meta (`usage.meter.findings`); a missing or malformed value gives none. */
export function readMeterFindings(ledger: Pick<Ledger, "getMeta">): MeterFinding[] {
  const v = ledger.getMeta(METER_KEYS.findings)?.value;
  if (!Array.isArray(v)) return [];
  return v.filter((f): f is MeterFinding =>
    !!f && typeof f === "object" && (f.kind === "usage_fork_context" || f.kind === "usage_session_burn") &&
    typeof f.key === "string" && typeof f.runKey === "string" && typeof f.project === "string" && typeof f.value === "number" && typeof f.at === "number");
}

/** One alert line per usage item that was just opened (the daemon sends them with `alertOperator`). */
export function usageAlertLines(ledger: Pick<Ledger, "attentionById">, opened: readonly number[]): string[] {
  const out: string[] = [];
  for (const id of opened) {
    const row = ledger.attentionById(id);
    if (row && (USAGE_KINDS as readonly string[]).includes(row.kind)) out.push(`⚠️ ${row.title}`);
  }
  return out;
}

/** Config `attention` (config.json): how long a state may last before it needs the operator. */
export interface AttentionCfg {
  queuePausedHours: number;
  waitingHours: number;
  decisionStaleHours: number;
  /** A failed thread stays an item this long after it failed. */
  failedLookbackHours: number;
  /** Resolved items are deleted this long after they resolved (a dismissed one is kept). */
  keepResolvedDays: number;
  /** How long `snooze` hides an item. */
  snoozeHours: number;
  /** `/attention`: at most this many lines, and one-tap buttons for the first `listButtons` items. */
  listLines: number;
  listButtons: number;
  /** The git scan: an unmerged branch with no commit this long is stale. */
  staleBranchDays: number;
  /** The git scan: a linked worktree nobody worked in this long is left over. */
  worktreeIdleHours: number;
  /** When the daily digest is sent (cron, server time). */
  digestAt: string;
}

export const DEFAULT_ATTENTION_CFG: AttentionCfg = { queuePausedHours: 6, waitingHours: 12, decisionStaleHours: 24, failedLookbackHours: 72, keepResolvedDays: 30, snoozeHours: 24, listLines: 30, listButtons: 10, staleBranchDays: 21, worktreeIdleHours: 12, digestAt: "0 8 * * *" };

/** Config `attention` from config.json: each positive number is kept, anything else is the default. */
export function readAttentionCfg(raw: unknown): AttentionCfg {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const positive = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
  const d = DEFAULT_ATTENTION_CFG;
  return {
    queuePausedHours: positive(r.queuePausedHours, d.queuePausedHours),
    waitingHours: positive(r.waitingHours, d.waitingHours),
    decisionStaleHours: positive(r.decisionStaleHours, d.decisionStaleHours),
    failedLookbackHours: positive(r.failedLookbackHours, d.failedLookbackHours),
    keepResolvedDays: positive(r.keepResolvedDays, d.keepResolvedDays),
    snoozeHours: positive(r.snoozeHours, d.snoozeHours),
    listLines: Math.floor(positive(r.listLines, d.listLines)),
    listButtons: Math.floor(positive(r.listButtons, d.listButtons)),
    staleBranchDays: positive(r.staleBranchDays, d.staleBranchDays),
    worktreeIdleHours: positive(r.worktreeIdleHours, d.worktreeIdleHours),
    digestAt: typeof r.digestAt === "string" && isValidCron(r.digestAt) ? r.digestAt : d.digestAt,
  };
}

/** One session's measured context: the occupancy and the model and window it was divided by. */
export type ContextMeasure = (s: SessionInfo) => { occupancy: number; model?: string; windowTokens?: number } | undefined;

export interface EngineProducerDeps {
  ledger: Ledger;
  registry: Registry;
  cfg: AttentionCfg & {
    /** The governor's approval reminder: an approval older than this is stuck. */
    approvalRemindMs: number;
    /** Items with no project are filed under the company. */
    companyFolder: string;
  };
  /** Measures a live session's context (the daemon passes sessionContext over the SDK-reported windows). */
  measure?: ContextMeasure;
  /** Where the engine's own items (history, backup) are filed; default the company. */
  neoFolder?: string;
  /** The task history (ADR-0067), absent when it is off: its config and the service states of the newest
   *  indexer pass (undefined before the first pass — the live items are kept, never resolved by mistake). */
  history?: { cfg: Pick<HistoryCfg, "embedder" | "vectors" | "degradedAlertMinutes">; services: () => { embedder: ServiceReport; vectors: ServiceReport; upload?: ServiceReport } | undefined };
  /** The snapshot backup schedule's state (ADR-0067 Decision 8). */
  backups?: () => Pick<BackupState, "failing">;
  /** How long an `instruction_files_changed` event stays an item (ADR-0094: `governor.instructionFiles.check.itemHours`). */
  instructionItemHours?: number;
  /** Use the instruction snapshot's byte cap for the later check as well. */
  instructionMaxFileBytes?: number;
  /** Auto-memory health (W7 §9.6): the limits, and the tracked repositories (the daemon's newest target list). Absent = no items. */
  /** The usage alerts (ADR-0113): the config, the pace of each window with a known share, and the meter's findings. Absent = no items. */
  usage?: { cfg: () => UsageCfg; pace: () => Pace[]; findings: () => MeterFinding[] };
  memory?: { cfg: Pick<AutoMemoryCfg, "indexMaxLines" | "indexMaxBytes" | "nearRatio" | "health">; targets: () => readonly RepoTarget[]; fs?: NoteFs };
}

/** What the engine sees now, as drafts. */
export function engineDrafts(deps: EngineProducerDeps, now: number): AttentionDraft[] {
  return engineScan(deps, now).drafts;
}

/** The drafts, plus the kinds whose read failed or was cut at a page. Each kind is read on its own: a
 *  failed read is reported and costs that kind only, never the others. */
function engineScan(deps: EngineProducerDeps, now: number): { drafts: AttentionDraft[]; failed: Set<EngineKind | MemoryKind | UsageKind> } {
  const { ledger, registry, cfg } = deps;
  const company = { project: basename(cfg.companyFolder), folder: cfg.companyFolder };
  // One name per project for every kind: the folder's (a session may be named `gold-2`).
  const at = (folder: string | undefined) => (folder ? { project: basename(folder), folder } : company);
  const out: AttentionDraft[] = [];
  // `kind` is an EngineKind: a new kind must join ENGINE_KINDS, so the brief-coverage test sees it.
  const draft = (d: Omit<AttentionDraft, "source" | "severity" | "kind"> & { kind: EngineKind | MemoryKind | UsageKind; severity?: AttentionDraft["severity"] }): void =>
    void out.push({ source: "engine", severity: "normal", ...d });
  const failed = new Set<EngineKind | MemoryKind | UsageKind>();
  const kind = (name: EngineKind | MemoryKind | UsageKind, read: () => void): void => {
    const before = out.length;
    if (faults.guard(`attention.engine.${name}`, () => (read(), true)) === undefined) {
      out.length = before; // a half-read kind reports nothing; its live rows are carried instead
      failed.add(name);
    }
  };
  const sessions = registry.list();

  kind("approval_stuck", () => {
    for (const s of sessions) {
      const b = s.blockedOn;
      if (b?.kind !== "approval" || now - b.since <= cfg.approvalRemindMs) continue;
      draft({ ...at(s.order.folder), kind: "approval_stuck", key: s.id, severity: "high", title: `approval pending ${age(now - b.since)}: ${b.label}`, facts: { since: b.since, label: b.label } });
    }
  });

  kind("dispatch_spinning", () => {
    for (const s of sessions) {
      if (!s.spinning || s.status !== "running") continue;
      draft({ ...at(s.order.folder), kind: "dispatch_spinning", key: s.id, severity: "high", title: `repeating itself for ${age(now - s.spinning.since)}: ${s.spinning.label}`, facts: { since: s.spinning.since, label: s.spinning.label } });
    }
  });

  kind("queue_paused", () => {
    for (const p of ledger.listTodoPaused()) {
      if (now - p.at <= cfg.queuePausedHours * HOUR) continue;
      draft({ ...at(p.folder), kind: "queue_paused", key: p.folder, title: `todo queue paused ${age(now - p.at)}: ${p.reason}`, facts: { since: p.at, reason: p.reason } });
    }
  });

  // A read cut at one page is partial: its drafts count, and its other live rows are kept, so the
  // threads past the page are never resolved by mistake. Oldest first: those are the ones that matter.
  const page = (name: EngineKind, rows: ThreadRow[]): ThreadRow[] => {
    if (rows.length <= PAGE_MAX) return rows;
    failed.add(name);
    return rows.slice(0, PAGE_MAX);
  };

  kind("thread_failed", () => {
    for (const t of page("thread_failed", ledger.threadsByState("failed", { since: now - cfg.failedLookbackHours * HOUR, limit: PAGE_MAX + 1 }))) {
      draft({ ...at(t.folder), kind: "thread_failed", key: String(t.id), title: `thread failed: ${t.title}`, facts: { thread: t.id, threadTitle: t.title } });
    }
  });

  // Waiting with no new line for waitingHours (the thread's clock is its last update).
  kind("thread_waiting", () => {
    for (const t of page("thread_waiting", ledger.threadsByState("waiting", { until: now - cfg.waitingHours * HOUR, limit: PAGE_MAX + 1 }))) {
      draft({ ...at(t.folder), kind: "thread_waiting", key: String(t.id), title: `thread waiting ${age(now - t.updatedAt)}: ${t.title}`, facts: { thread: t.id, threadTitle: t.title, since: t.updatedAt } });
    }
  });

  kind("decision_stale", () => {
    for (const d of ledger.listOpenDecisions()) {
      if (d.kind !== "decision" || d.tainted || now - d.createdAt <= cfg.decisionStaleHours * HOUR) continue;
      draft({ ...at(d.folder), kind: "decision_stale", key: d.id, title: `decision open ${age(now - d.createdAt)}: ${d.question}`, facts: { decision: d.id.slice(0, 8), question: d.question, since: d.createdAt } });
    }
  });

  kind("ctx_window_suspect", () => {
    if (!deps.measure) return;
    for (const s of sessions) {
      if (!s.sdkSessionId || s.status !== "running") continue;
      const m = deps.measure(s);
      if (!m || m.occupancy <= 1) continue;
      draft({
        ...at(s.order.folder), kind: "ctx_window_suspect", key: s.order.folder,
        title: `ctx ${Math.round(m.occupancy * 100)}% is impossible: model ${m.model ?? "unknown"}, window ${m.windowTokens ?? "unknown"} tokens`,
        detail: JSON.stringify({ occupancy: m.occupancy, model: m.model ?? null, windowTokens: m.windowTokens ?? null }),
        facts: { pct: Math.round(m.occupancy * 100), model: m.model ?? "unknown", window: m.windowTokens ?? 0 },
      });
    }
  });
  // The task history's services (ADR-0067): `off` needs the operator at once, and the item names the step;
  // `down` (or slow) becomes an item only after `degradedAlertMinutes`. One item per service.
  const neo = at(deps.neoFolder);
  const history = deps.history;
  const services = history ? faults.guard("attention.engine.history", () => history.services()) : undefined;
  if (history && services === undefined) failed.add("history_off").add("history_degraded");
  const serviceList: Array<[HistoryService, ServiceReport]> = services
    ? [["embedder", services.embedder], ["vectors", services.vectors], ...(services.upload ? [["upload", services.upload] as [HistoryService, ServiceReport]] : [])]
    : [];
  kind("history_off", () => {
    if (!history) return;
    for (const [service, s] of serviceList) {
      if (s.state !== "off" || !s.reason) continue;
      const step = operatorStep(service, s.reason, history.cfg);
      draft({ ...neo, kind: "history_off", key: service, severity: "high", title: `history search off (${service}): ${s.reason}`, facts: { service, reason: s.reason, step, since: s.since } });
    }
  });
  kind("history_degraded", () => {
    if (!history) return;
    const limit = history.cfg.degradedAlertMinutes * 60_000;
    for (const [service, s] of serviceList) {
      if (s.state !== "down" || !s.reason || now - s.since < limit) continue;
      const step = operatorStep(service, s.reason, history.cfg);
      draft({ ...neo, kind: "history_degraded", key: service, title: `history ${service} down ${age(now - s.since)}: ${s.reason}`, facts: { service, reason: s.reason, step, since: s.since } });
    }
  });

  // A snapshot backup or the restore drill in a failure streak; the next success ends it.
  kind("backup_failed", () => {
    for (const f of deps.backups?.().failing ?? []) {
      const drill = f.kind === "drill";
      draft({
        ...neo, kind: "backup_failed", key: f.job, severity: "high",
        title: `${drill ? "restore drill" : "snapshot backup"} of ${f.path} failed: ${f.code}`,
        facts: { path: f.path, code: f.code, reason: `${drill ? "restore drill, " : ""}${f.code}: ${f.reason}`, since: f.since, streak: f.streak },
      });
    }
  });

  // The instruction check's events (ADR-0094): one item per event for itemHours; the item resolves after that, and a
  // dismissed one stays closed (its key is the event's row id).
  kind("instruction_changed", () => {
    const hours = deps.instructionItemHours ?? DEFAULT_INSTRUCTION_FILES_CFG.check.itemHours;
    const engineWrote = memoryWriteCheck(ledger, deps.instructionMaxFileBytes ?? DEFAULT_INSTRUCTION_FILES_CFG.check.maxFileBytes);
    const rows = ledger.listEvents({ kind: "instruction_files_changed", since: now - hours * HOUR, limit: PAGE_MAX + 1 });
    // A read cut at one page is partial (the page() rule): the items past it stay open.
    if (rows.length > PAGE_MAX) failed.add("instruction_changed");
    // Runs whose lives overlapped (the operator's session, a second run) all saw the same change: the first
    // event to end claims a path, and a later event that began before it ended adds no second item for it.
    const claimed = new Map<string, number>();
    const drafts: Array<{ id: number; make: () => void }> = [];
    for (const e of rows.slice(0, PAGE_MAX).sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0))) {
      if (e.id === undefined) continue;
      const d = e.data ?? {};
      const listed = Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === "string") : [];
      // The engine's own memory writes (`/correct` during an unattended run, a tidy, `/memory forget`) are known:
      // a file whose content is exactly what the latest `memory_write` recorded is no change to report (W7 §9.9.3).
      const project = typeof d.project === "string" ? d.project : "";
      const all = project ? listed.filter((p) => !engineWrote(project, p)) : listed;
      if (all.length === 0) continue;
      const startedAt = typeof d.startedAt === "number" ? d.startedAt : e.at;
      const overlap = typeof d.overlap === "number" ? d.overlap : 0;
      const paths = overlap > 0 ? all.filter((p) => (claimed.get(p) ?? -1) < startedAt) : all;
      for (const p of all) claimed.set(p, Math.max(claimed.get(p) ?? -1, e.at));
      if (paths.length === 0) continue;
      const total = (typeof d.count === "number" ? d.count : listed.length) - (listed.length - all.length);
      const count = paths.length === all.length ? total : paths.length;
      const more = Math.max(0, count - Math.min(paths.length, INSTRUCTION_PATHS_SHOWN));
      const shown = paths.slice(0, INSTRUCTION_PATHS_SHOWN).join(", ");
      const folder = typeof d.folder === "string" ? d.folder : e.folder;
      const launch = typeof d.launch === "string" ? d.launch : "unattended";
      drafts.push({ id: e.id, make: () => draft({
        ...at(folder), kind: "instruction_changed", key: String(e.id),
        // Another session was live in the folder: the change may be theirs, so it is not a high item.
        severity: overlap > 0 ? "normal" : "high",
        title: `Instruction files changed during an unattended run: ${shown}${more > 0 ? ` and ${more} more` : ""}`,
        facts: { paths: shown, more, count, launch, overlap, project: typeof d.project === "string" ? d.project : at(folder).project, at: e.at, since: e.at, date: new Date(e.at).toISOString().slice(0, 10) },
      }) });
    }
    // Emitted newest first, as the read lists them.
    for (const d of drafts.sort((a, b) => b.id - a.id)) d.make();
  });

  // Auto-memory health (W7 §9.6): one item per project, keyed by project. Over the load limit needs the operator;
  // near is housekeeping; ok raises nothing, so the item resolves. A failed target list keeps the live items.
  const mem = deps.memory;
  if (mem?.cfg.health) {
    const targets = faults.guard("attention.engine.memory", () => mem.targets());
    if (targets === undefined) for (const k of MEMORY_KINDS) failed.add(k);
    else kind("memory_over_limit", () => {
      const fs = mem.fs ?? nodeNoteFs;
      for (const t of targets) {
        if (!t.memoryDir) continue;
        const h = readMemoryIndex(t.memoryDir, fs, { maxLines: mem.cfg.indexMaxLines, maxBytes: mem.cfg.indexMaxBytes, nearRatio: mem.cfg.nearRatio });
        if (h.index.state === "ok") continue;
        const over = h.index.state === "over";
        const sizes = `${h.index.lines}/${h.index.maxLines} lines, ${h.index.bytes}/${h.index.maxBytes} bytes`;
        draft({
          ...at(t.folder), kind: over ? "memory_over_limit" : "memory_near_limit", key: t.project, severity: over ? "high" : "normal",
          title: over ? `memory index of ${t.project} is over the load limit: ${h.index.notLoadedLines} lines not loaded (${sizes})` : `memory index of ${t.project} is near the load limit (${sizes})`,
          facts: { project: t.project, lines: h.index.lines, maxLines: h.index.maxLines, bytes: h.index.bytes, maxBytes: h.index.maxBytes, notLoaded: h.index.notLoadedLines },
        });
      }
    });
    // One read feeds both kinds: a read that failed keeps the rows of the other kind too.
    if (failed.has("memory_over_limit")) failed.add("memory_near_limit");
  }

  // Usage alerts (ADR-0113): off unless `usage.alerts.enabled`, then the items resolve like any other. One read feeds the
  // pace kinds, one the finding kinds: a read that failed keeps the live rows of its kinds.
  const usage = deps.usage;
  const alerts = usage?.cfg().alerts;
  if (usage && alerts?.enabled) {
    const pct = (n: number): string => `${Math.round(n * 100)}%`;
    const paces = faults.guard("attention.engine.usage.pace", () => usage.pace());
    if (paces === undefined) failed.add("usage_pace_projected").add("usage_model_week");
    else {
      kind("usage_pace_projected", () => {
        for (const p of paces) {
          if (p.type.startsWith("model:") || p.projected === undefined || p.projected < alerts.projectedShare) continue;
          draft({
            ...neo, kind: "usage_pace_projected", key: `${p.type}:${p.resetsAt}`, severity: "high",
            title: `${p.type} window: ${pct(p.projected)} at reset if the last 24 hours repeat (${pct(p.share)} used)`,
            facts: { window: p.type, share: pct(p.share), projected: pct(p.projected), days: p.daysLeft },
          });
        }
      });
      kind("usage_model_week", () => {
        for (const p of paces) {
          if (!p.type.startsWith("model:") || p.share < alerts.modelWeekShare) continue;
          draft({
            ...neo, kind: "usage_model_week", key: `${p.type}:${p.resetsAt}`,
            title: `${p.type.slice(6)} weekly window is ${pct(p.share)} used`,
            facts: { window: p.type.slice(6), share: pct(p.share), days: p.daysLeft },
          });
        }
      });
    }
    const found = faults.guard("attention.engine.usage.findings", () => usage.findings());
    if (found === undefined) failed.add("usage_fork_context").add("usage_session_burn");
    else {
      const since = now - alerts.findingHours * HOUR;
      const tokens = (n: number): string => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : `${Math.round(n / 1e3)}k`);
      for (const f of found) {
        if (f.at < since) continue;
        const fork = f.kind === "usage_fork_context";
        draft({
          ...neo, kind: f.kind, key: f.key, severity: fork ? "normal" : "high",
          title: fork ? `a fork in ${f.project} started with ${tokens(f.value)} tokens of context` : `session in ${f.project} used ${tokens(f.value)} tokens in one hour`,
          facts: { project: f.project, tokens: tokens(f.value), since: f.at },
        });
      }
    }
    // Plan P2 2.12: a run whose cache writes pass `cacheWriteShare` of its input side, over the finding window. One item per
    // run key; a run under `cacheWriteMinTokens` never counts (its first call is nearly all writes). 0 = off.
    if (alerts.cacheWriteShare > 0) {
      const runs = faults.guard("attention.engine.usage.cache", () => deps.ledger.spendCacheByRun(now - alerts.findingHours * HOUR, now));
      if (runs === undefined) failed.add("usage_cache_write");
      else {
        const tokens = (n: number): string => (n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : `${Math.round(n / 1e3)}k`);
        for (const r of runs) {
          if (r.inputSide < alerts.cacheWriteMinTokens) continue;
          const s = r.cacheWrite / r.inputSide;
          if (s < alerts.cacheWriteShare) continue;
          const project = r.project ?? "neo";
          draft({
            ...neo, kind: "usage_cache_write", key: r.runKey,
            title: `a run in ${project} wrote ${pct(s)} of its input to the cache (${tokens(r.cacheWrite)} of ${tokens(r.inputSide)} tokens)`,
            facts: { project, share: pct(s), tokens: tokens(r.cacheWrite), since: r.at },
          });
        }
      }
    }
  }
  return { drafts: out, failed };
}

const INSTRUCTION_PATHS_SHOWN = 3;

/** One heartbeat step: read the drafts, reconcile them (ADR-0018). A kind whose read failed keeps
 *  its live rows as they are — a failed read never resolves anything. */
export function runEngineProducer(deps: EngineProducerDeps, now: number): { opened: number[]; resolved: number[] } {
  const { drafts, failed } = engineScan(deps, now);
  drafts.push(...liveDrafts(deps.ledger, "engine", failed));
  const r = reconcileAll(deps.ledger, "engine", drafts, now, { keepResolvedMs: deps.cfg.keepResolvedDays * 24 * HOUR });
  // An impossible ctx% is also an event (spec §8.5) — once, when its item opens.
  for (const id of r.opened) {
    const row = deps.ledger.attentionById(id);
    if (row?.kind !== "ctx_window_suspect") continue;
    deps.ledger.recordEvent("ctx_window_suspect", { folder: row.folder, data: { project: row.project, ...(JSON.parse(row.detail ?? "{}") as object) } });
  }
  return r;
}

/** A compact age for a title: `45m`, `7h`, `3d`. */
function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** Read the newest writes once per scan, only when a path needs checking.
 * Without a complete byte match the change remains visible to the operator. */
function memoryWriteCheck(ledger: Pick<Ledger, "listEvents">, maxBytes: number) {
  let latest: Map<string, unknown> | undefined;
  return (project: string, path: string): boolean => {
    if (!latest) {
      latest = new Map();
      try {
        for (const { data } of ledger.listEvents({ kind: "memory_write", limit: 500 })) {
          if (typeof data?.project !== "string" || typeof data.file !== "string") continue;
          const key = JSON.stringify([data.project, data.file]);
          if (!latest.has(key)) latest.set(key, data.sha256);
        }
      } catch { latest.clear(); }
    }
    const sha = latest.get(JSON.stringify([project, basename(path)]));
    if (typeof sha !== "string") return false;
    const bytes = readRegularInstruction(path, maxBytes);
    return bytes !== undefined && createHash("sha256").update(bytes).digest("hex") === sha;
  };
}
