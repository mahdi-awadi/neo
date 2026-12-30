import { isMonitorIncident } from "./incident-monitor-identity";
// The incident tick (WCCA W2 §3.14, §7.1-§7.3, ADR-0086): an engine job, not a model. Each call reads the
// configured incident sources (at most every `incidents.readEveryMs`), then derives every incident's state
// from facts the ledger and git already hold (a `ready` order, a deployed sha, a successful source read),
// reopens regressions and sends the cross-project ticket. A state never comes from a claim, a merge or a
// branch name. Single-flight; never throws (a fault is reported, the next call starts clean).
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { faults } from "./fault";
import { git as defaultGit, isAncestor, type GitRunner } from "./git-read";
import { resolveProject } from "./project-folder";
import { advanceIncident, incidentDrafts, OPEN_INCIDENT_TODO, type IncidentFacts, type IncidentRow } from "./incidents";
import { readCommandSource, readEngineFaults, readTrackerSource, sourceAllowed, type SourceRead, type TrackerFetch } from "./incident-sources";
import { DEFAULT_INCIDENTS_CFG, DEFAULT_OBSERVABILITY_CFG, DEFAULT_SOURCE_MAX_ITEMS, DEFAULT_SOURCE_TIMEOUT_MS, type IncidentSourceCfg } from "./diagnose-cfg";
import { raise } from "./attention";
import { dayKey } from "./local-day";
import { SOURCES_DEFAULTS } from "./history/defaults";
import { DEFAULT_RUN_COMMAND_CFG, type runCommand } from "./run-command";
import { quoteData, type ProjectNotes } from "./project-notes";
import { ENGINE_CHAT_ID } from "./trace";
import type { Ledger, TodoStatus } from "./ledger";
import type { NeoConfig } from "../config";
import { deployedVersion } from "./live-facts";
import type { Environment } from "./deploy-types";

export interface IncidentTickDeps {
  ledger: Ledger;
  cfg: () => NeoConfig;
  run: typeof runCommand;
  neoFolder: string;
  workRoot: string;
  now: () => number;
  /** Fix containment reads (default: git-read's bounded git). */
  git?: GitRunner;
  /** The cross-project ticket (§7.3). */
  notes?: Pick<ProjectNotes, "send">;
  /** The engine's own environment, where a tracker source's token variable lives (default: `process.env`). */
  env?: Record<string, string | undefined>;
  /** The tracker HTTP seam (default: global `fetch`). */
  fetch?: TrackerFetch;
}

const DAY_MS = 86_400_000;
/** Fixed facts, not knobs: how far back a deploy history is searched, and the most rows one tick derives. */
const DEPLOY_HISTORY_LIMIT = 200;
const DERIVE_ROW_LIMIT = 10_000;
/** A todo in one of these states can still change the incident (a `waiting` one is parked on a decision). */
const TICKET_VERDICTS: ReadonlySet<string> = new Set(["handback", "blocked"]);
/** A git object name: hex only, so a sha can never be read as an option. */
const SHA = /^[0-9a-f]{4,64}$/i;

/** True when the deployed code holds the fix: the fix is an ancestor of the deployed sha, or the test file's
 *  blob is the same at both (a squash or rebase merge). Any git failure is `false`. */
export function fixContained(folder: string, fixSha: string, deployedSha: string, testPath: string | undefined, run: GitRunner = defaultGit): boolean {
  if (!SHA.test(fixSha) || !SHA.test(deployedSha)) return false;
  if (isAncestor(folder, fixSha, deployedSha, run)) return true;
  if (!testPath) return false;
  const blob = (sha: string): string | undefined => run(folder, ["rev-parse", "--verify", "--quiet", `${sha}:${testPath}`])?.trim() || undefined;
  const atDeploy = blob(deployedSha);
  return atDeploy !== undefined && atDeploy === blob(fixSha);
}

/** The ledger meta key of one source's read state. The id is a hash of what makes the source that source (kind,
 *  env, command), so two sources of one project and kind never share a `lastOkAt` (edge 14). */
export function incidentSourceMetaKey(project: string, s: IncidentSourceCfg): string {
  const id = createHash("sha256").update(JSON.stringify(s.kind === "tracker" ? [s.kind, s.env, s.command ?? null, s.url ?? null, s.org ?? null, s.trackerProject ?? null] : [s.kind, s.env, s.command ?? null])).digest("hex").slice(0, 12);
  return `incident-source:${project}:${s.kind}:${id}`;
}

interface SourceMeta { lastReadAt: number; lastOkAt?: number; error?: string; invalid: number }

export function createIncidentTick(d: IncidentTickDeps): () => Promise<void> {
  const gitRun = d.git ?? defaultGit;
  let running = false;
  let lastIngestAt: number | undefined;

  const readSourceMeta = (project: string, s: IncidentSourceCfg): SourceMeta | undefined => {
    const v = d.ledger.getMeta(incidentSourceMetaKey(project, s))?.value;
    return v && typeof v === "object" ? (v as SourceMeta) : undefined;
  };
  const projectOf = (s: IncidentSourceCfg): string => (s.kind === "engine-faults" ? basename(d.neoFolder) : s.project);
  /** The last OK read of an incident's sources: the OLDEST across every source of its project and kind, and none
   *  when any of them has never read OK, so a healthy source cannot vouch for a failing one. */
  function sourceOkAt(row: IncidentRow, cfg: NeoConfig): number | undefined {
    const mine = (cfg.incidents ?? DEFAULT_INCIDENTS_CFG).sources.filter((s) => s.kind === row.source && projectOf(s) === row.project);
    let oldest: number | undefined;
    for (const s of mine) {
      const ok = readSourceMeta(row.project, s)?.lastOkAt;
      if (ok === undefined) return undefined;
      oldest = oldest === undefined ? ok : Math.min(oldest, ok);
    }
    return oldest;
  }

  /** Record an event at most once per source per local day (§7.1: refused and error notices). */
  function onceADay(eventKind: string, project: string, sourceKind: string, folder: string, data: Record<string, unknown>, now: number): void {
    const key = `incident-notice:${project}:${sourceKind}:${eventKind}`;
    const day = dayKey(now);
    if (d.ledger.getMeta(key)?.value === day) return;
    d.ledger.setMeta(key, day, now);
    d.ledger.recordEvent(eventKind, { folder, at: now, data: { project, source: sourceKind, ...data } });
  }

  async function readSource(s: IncidentSourceCfg, project: string, folder: string | undefined, cfg: NeoConfig, now: number): Promise<SourceRead> {
    const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
    if (s.kind === "engine-faults") {
      return readEngineFaults({
        ledger: d.ledger, since: now - inc.engineFaults.lookbackDays * DAY_MS, until: now,
        exclude: inc.engineFaults.excludeComponents, lineageDepth: (cfg.history?.sources ?? SOURCES_DEFAULTS).lineageDepth, maxItems: s.maxItems ?? DEFAULT_SOURCE_MAX_ITEMS,
      });
    }
    if (!folder) return { ok: false, error: `no project folder for ${project}` };
    if (s.kind === "tracker") {
      return readTrackerSource(s, {
        ...(d.fetch ? { fetch: d.fetch } : {}), timeoutMs: s.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS, maxItems: s.maxItems ?? DEFAULT_SOURCE_MAX_ITEMS,
        maxBodyBytes: (cfg.observability?.adapter ?? DEFAULT_OBSERVABILITY_CFG.adapter).maxBodyBytes,
        token: s.tokenEnv ? (d.env ?? process.env)[s.tokenEnv] : undefined,
      });
    }
    return readCommandSource(s, {
      run: d.run, folder, timeoutMs: s.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS, maxOutputChars: DEFAULT_RUN_COMMAND_CFG.maxOutputChars, maxItems: s.maxItems ?? DEFAULT_SOURCE_MAX_ITEMS,
    });
  }

  async function ingest(cfg: NeoConfig, now: number): Promise<void> {
    const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
    const prodTelemetry = (cfg.observability ?? DEFAULT_OBSERVABILITY_CFG).prodTelemetry;
    for (const s of inc.sources) {
      await faults.guard("incident.ingest", async () => {
        const isFaults = s.kind === "engine-faults";
        const project = isFaults ? basename(d.neoFolder) : s.project;
        const folder = isFaults ? d.neoFolder : resolveProject(s.project, d.workRoot);
        const allowed = sourceAllowed(s, prodTelemetry);
        if (!allowed.ok) {
          onceADay("incident_source_refused", project, s.kind, folder ?? d.neoFolder, { why: allowed.why }, now);
          return;
        }
        const read = await readSource(s, project, folder, cfg, now);
        const prev = readSourceMeta(project, s);
        // A cut read (output cap, scan limit, maxItems) did not see everything: it cannot vouch for "no new sighting".
        const meta: SourceMeta = read.ok && !read.truncated
          ? { lastReadAt: now, lastOkAt: now, invalid: read.invalid }
          : read.ok
          ? { lastReadAt: now, ...(prev?.lastOkAt !== undefined ? { lastOkAt: prev.lastOkAt } : {}), invalid: read.invalid }
          : { lastReadAt: now, ...(prev?.lastOkAt !== undefined ? { lastOkAt: prev.lastOkAt } : {}), error: read.error, invalid: 0 };
        d.ledger.setMeta(incidentSourceMetaKey(project, s), meta, now);
        if (!read.ok) {
          onceADay("incident_source_error", project, s.kind, folder ?? d.neoFolder, { error: read.error }, now);
          return;
        }
        for (const issue of read.issues) {
          const known = d.ledger.incidentByFingerprint(project, issue.fingerprint);
          if (isMonitorIncident({ source: s.kind, fingerprint: issue.fingerprint }) || known && isMonitorIncident(known)) continue;
          const around = known ? undefined : deploysAround(project, issue.firstSeen, s.env);
          const { created, row } = d.ledger.upsertIncidentFromSource(
            { ...issue, project, folder: folder ?? d.neoFolder, source: s.kind, env: s.env, ...(around ?? {}) }, now,
          );
          if (created) {
            d.ledger.recordEvent("incident_opened", { folder: row.folder, at: now, data: { id: row.id, project, source: s.kind, title: row.title } });
          }
        }
      }, { project: s.project });
    }
  }

  /** The deployed shas before and at `firstSeen`: the newest deploy at or before it, and what it replaced. */
  function deploysAround(project: string, firstSeen: number, env: Environment): { whatChangedFrom?: string; whatChangedTo?: string } | undefined {
    // The incident's environment: a deploy of another environment is no cause (an env-less legacy row counts for all).
    const hit = d.ledger.deployHistory(project, DEPLOY_HISTORY_LIMIT, env).find((h) => h.at <= firstSeen);
    if (!hit) return undefined;
    return { ...(hit.from !== undefined ? { whatChangedFrom: hit.from } : {}), whatChangedTo: hit.to };
  }

  function derive(cfg: NeoConfig, now: number): void {
    const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
    const contained = new Map<string, boolean>(); // one git answer per (folder, fix, deploy, test) per call
    for (const row of d.ledger.listIncidents({ limit: DERIVE_ROW_LIMIT })) {
      if (isMonitorIncident(row)) continue;
      faults.guard("incident.derive", () => deriveOne(row, cfg, inc, contained, now), { project: row.project });
    }
  }

  function factsFor(row: IncidentRow, cfg: NeoConfig, contained: Map<string, boolean>): IncidentFacts & { linkedTodos: number } {
    const todos = d.ledger.todosForIncident(row.id);
    const facts: IncidentFacts & { linkedTodos: number } = {
      openTodo: todos.some((t) => OPEN_INCIDENT_TODO.has(t.status)), linkedTodos: todos.length,
    };
    const reopened = d.ledger.getMeta(`incident-reopened:${row.id}`)?.value;
    if (typeof reopened === "number") facts.reopenedAt = reopened;
    const ok = sourceOkAt(row, cfg);
    if (ok !== undefined) facts.sourceOkAt = ok;
    if (row.state === "open" || row.state === "fix_verified") {
      const fix = d.ledger.incidentFixFacts(row.id);
      if (fix) {
        facts.fix = { orderId: fix.orderId, headSha: fix.headSha, at: fix.at };
        if (fix.causeId !== undefined) facts.fix.causeId = fix.causeId;
        if (fix.testPath !== undefined) facts.fix.testPath = fix.testPath;
      }
    }
    if (row.state === "fix_verified" && row.fixSha) {
      const m = deployedVersion(d.ledger, row.project, row.env);
      if (m) {
        const key = `${row.folder}\0${row.fixSha}\0${m.sha}\0${row.testPath ?? ""}`;
        let has = contained.get(key);
        if (has === undefined) {
          has = fixContained(row.folder, row.fixSha, m.sha, row.testPath, gitRun);
          contained.set(key, has);
        }
        facts.deploy = { sha: m.sha, at: m.at, contains: has };
      }
    }
    return facts;
  }

  function deriveOne(row: IncidentRow, cfg: NeoConfig, inc: NonNullable<NeoConfig["incidents"]>, contained: Map<string, boolean>, now: number): void {
    const facts = factsFor(row, cfg, contained);
    const step = advanceIncident(row, facts, { observeDays: inc.observeDays, reopenGraceMs: inc.reopenGraceMs }, now);
    if (!step) return;
    d.ledger.updateIncident(row.id, step.patch, now);
    d.ledger.recordEvent(step.event.kind, { folder: row.folder, at: now, data: step.event.data });
    if (!step.reopened) return;
    d.ledger.setMeta(`incident-reopened:${row.id}`, now, now); // no column for it (v20 is frozen)
    const after = d.ledger.incidentById(row.id);
    if (!after) return;
    const draft = incidentDrafts([after], new Map([[row.id, facts]]), [], inc, now).find((x) => x.kind === "incident_reopened");
    if (draft) raise(d.ledger, draft, now);
  }

  /** §7.3: an open incident whose newest linked todo handed back with a cause in another project. */
  function ticket(now: number): void {
    const notes = d.notes;
    if (!notes) return;
    for (const row of d.ledger.listIncidents({ states: ["open"], limit: DERIVE_ROW_LIMIT })) {
      faults.guard("incident.ticket", () => {
        if (row.ticketNoteId) return;
        const metaKey = `incident-ticket:${row.id}`;
        if (d.ledger.getMeta(metaKey)) return; // sent or refused already: never retried in a loop
        const todos = d.ledger.todosForIncident(row.id);
        const last = todos[todos.length - 1];
        if (!last || last.status !== "failed" || !last.orderId) return;
        const verdict = d.ledger.orderFacts(last.orderId).verdict;
        if (!verdict || !TICKET_VERDICTS.has(verdict)) return;
        const cause = d.ledger.latestCause({ todoId: last.id, orderId: last.orderId });
        const to = cause?.causeProject;
        if (!cause || !to || to === row.project) return;
        const body = cause.body as unknown as Record<string, unknown>;
        const field = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : undefined);
        const lines = [
          `Incident #${row.id} in ${row.project}: ${quoteData(row.title)}`,
          `Fingerprint: ${quoteData(row.fingerprint)}. Seen ${row.events} times${row.users !== undefined ? ` by ${row.users} users` : ""}.`,
          `Cause (quoted data): file ${quoteData(cause.file ?? field("file") ?? "")}${cause.line !== undefined ? `, line ${cause.line}` : ""}.`,
          ...(field("condition") ? [`Condition: ${quoteData(field("condition")!)}.`] : []),
          ...(field("whyUpstream") ? [`Why upstream: ${quoteData(field("whyUpstream")!)}.`] : []),
        ];
        const res = notes.send(
          { project: row.project, folder: row.folder, chatId: ENGINE_CHAT_ID },
          { to, kind: "request", severity: "normal", title: `Incident #${row.id} in ${row.project} traces to your code`, body: lines.join("\n"), ref: `incident-${row.id}` },
          now,
        );
        d.ledger.setMeta(metaKey, { at: now, to, ok: res.ok, ...(res.id !== undefined ? { id: res.id } : {}) }, now);
        if (res.ok && res.id !== undefined) {
          d.ledger.updateIncident(row.id, { ticketNoteId: String(res.id) }, now);
          d.ledger.recordEvent("incident_ticket", { folder: row.folder, at: now, data: { id: row.id, to, noteId: res.id } });
        } else {
          d.ledger.recordEvent("incident_ticket", { folder: row.folder, at: now, data: { id: row.id, to, refused: res.text } });
        }
      }, { project: row.project });
    }
  }

  return async () => {
    if (running) return;
    running = true;
    try {
      const cfg = d.cfg();
      if (!(cfg.incidents ?? DEFAULT_INCIDENTS_CFG).enabled) return;
      const inc = cfg.incidents ?? DEFAULT_INCIDENTS_CFG;
      const now = d.now();
      if (lastIngestAt === undefined || now - lastIngestAt >= inc.readEveryMs) {
        lastIngestAt = now;
        await ingest(cfg, now);
      }
      derive(cfg, now);
      ticket(now);
    } catch (e) {
      faults.report("incident.tick", e);
    } finally {
      running = false;
    }
  };
}
