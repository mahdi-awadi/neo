import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ScopedPlannerCommand } from "./planner-command";
import type {
  PlannerContext, PlannerFact, PlannerFacts, PlannerInterval, PlannerMoney, PlannerNotice,
  PlannerObligation, PlannerScope, PlannerView,
} from "./planner-types";

export const DEFAULT_PLANNER_CURRENCIES = ["USD", "EUR", "GBP"];
const DEFAULT_REPORT_DAYS = 90;
const DAY_MS = 86_400_000;
export const PLANNER_ACTIVE_LIMIT = 500;
// An eight-digit whole amount with up to four decimal places, times this cap, stays a safe integer.
const REPORT_LIMIT = 1_000;

export type PlannerOptions = {
  followupsEnabled?: boolean;
  currencies?: readonly string[];
  reportDays?: number;
  busyTimeoutMs?: number;
};

type FactDraft = Extract<ScopedPlannerCommand, { action: "record-financial" }>;
type FactDecision = Extract<ScopedPlannerCommand, { action: "confirm-financial" | "discard-financial" }>;
type ObligationChange = Extract<ScopedPlannerCommand, { action: "reschedule" | "complete-obligation" }>;
type ObligationRow = { scope: string; id: string; revision: number; followup: string; payload: string };
type NoticeSink = (id: string) => "acknowledged" | "retry";
type NoticeAttempt = { id: string; outcome: ReturnType<NoticeSink> | "uncertain" };
type FactRow = {
  scope: string;
  payload: string;
  digest: string;
  confirmedAt: number | null;
  discardedAt: number | null;
  supersededBy: string | null;
  root: string;
};

const hash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const startOfDay = (now: number) => Math.floor(now / DAY_MS) * DAY_MS;
const COMPANY_PLANNER_SCOPE = { kind: "company" } as const;
function plannerScopeKey(scope: PlannerScope): string {
  return JSON.stringify(scope.kind === "company" ? COMPANY_PLANNER_SCOPE : {
    kind: "project", project: scope.project, stamp: scope.stamp, environment: scope.environment,
  });
}
const scopesFor = (context: PlannerContext) => [COMPANY_PLANNER_SCOPE, ...context.scopes];
const scopeFilter = (context: PlannerContext) => JSON.stringify(scopesFor(context).map(plannerScopeKey));

function currencyExponents(codes: readonly string[]): Record<string, number> {
  const valid = new Set(Intl.supportedValuesOf("currency"));
  if (!codes.length || new Set(codes).size !== codes.length || codes.some(code => !valid.has(code))) {
    throw new Error("Planner currencies must be distinct supported currency codes.");
  }
  return Object.fromEntries(codes.map(code => {
    const exponent = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits;
    if (exponent === undefined || exponent < 0 || exponent > 4) throw new Error("Unsupported Planner currency precision.");
    return [code, exponent];
  }));
}

function moneyOf(currencies: Record<string, number>, currency: string, amount: string): PlannerMoney | undefined {
  const exponent = currencies[currency];
  if (exponent === undefined) return;
  const [whole, fraction = ""] = amount.split(".");
  if (fraction.length > exponent) return;
  return { currency, exponent, minor: Number(whole) * 10 ** exponent + Number(fraction.padEnd(exponent, "0")) };
}

function obligationOf(row: ObligationRow): PlannerObligation {
  const { id, revision, followup, scope, payload } = row;
  return { ...JSON.parse(payload), id, revision, followup, scope: JSON.parse(scope) };
}

function factOf(row: FactRow): PlannerFact {
  const { scope, payload, digest, confirmedAt } = row;
  return { ...JSON.parse(payload), scope: JSON.parse(scope), digest, ...(confirmedAt === null ? {} : { confirmedAt }) };
}

export function openPlannerRecords(db: Database, options: PlannerOptions) {
  const currencies = currencyExponents(options.currencies ?? DEFAULT_PLANNER_CURRENCIES);
  const reportDays = options.reportDays ?? DEFAULT_REPORT_DAYS;
  if (!Number.isInteger(reportDays) || reportDays < 1 || reportDays > 365) {
    throw new Error("Planner reporting days must be an integer from 1 through 365.");
  }
  const enabled = options.followupsEnabled === true;

  // Additive tables preserve ADR-0137's manual records and their local calendar semantics.
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS planner_receipt(
      id TEXT PRIMARY KEY, digest TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS planner_obligation(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision INTEGER NOT NULL,
      followup TEXT NOT NULL, payload TEXT NOT NULL, completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS planner_obligation_active
      ON planner_obligation(followup,id) WHERE completed_at IS NULL;
    CREATE TABLE IF NOT EXISTS planner_notice(
      id TEXT PRIMARY KEY, obligation_id TEXT NOT NULL REFERENCES planner_obligation(id),
      scope TEXT NOT NULL, revision INTEGER NOT NULL, date TEXT NOT NULL,
      created_at INTEGER NOT NULL, resolved_at INTEGER,
      UNIQUE(scope,obligation_id,revision,date)
    );
    CREATE INDEX IF NOT EXISTS planner_notice_active
      ON planner_notice(date,id) WHERE resolved_at IS NULL;
    CREATE TABLE IF NOT EXISTS planner_notice_attempt(
      id TEXT PRIMARY KEY, notice_id TEXT NOT NULL REFERENCES planner_notice(id),
      attempted_at INTEGER NOT NULL, outcome TEXT
    );
    CREATE INDEX IF NOT EXISTS planner_notice_attempt_held ON planner_notice_attempt(notice_id)
      WHERE outcome IS NULL OR outcome<>'retry';
    CREATE TABLE IF NOT EXISTS planner_financial(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
      payload TEXT NOT NULL, digest TEXT NOT NULL, observed TEXT NOT NULL,
      effective TEXT NOT NULL, period_end TEXT, source_id TEXT NOT NULL, source_line TEXT NOT NULL,
      confirmed_at INTEGER, discarded_at INTEGER, superseded_by TEXT REFERENCES planner_financial(id),
      replaces TEXT REFERENCES planner_financial(id), root TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS planner_financial_replacement
      ON planner_financial(replaces) WHERE replaces IS NOT NULL AND discarded_at IS NULL;
    CREATE INDEX IF NOT EXISTS planner_financial_active
      ON planner_financial(observed,id) WHERE discarded_at IS NULL AND superseded_by IS NULL;
    CREATE INDEX IF NOT EXISTS planner_financial_source
      ON planner_financial(source_id,source_line) WHERE discarded_at IS NULL;
    CREATE TABLE IF NOT EXISTS planner_interval(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, source_id TEXT UNIQUE NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS planner_interval_end ON planner_interval(end,id)
  `)).immediate();

  const activeCount = db.query<{ n: number }, []>(`
    SELECT (SELECT count(*) FROM planner WHERE completed IS NULL) +
      (SELECT count(*) FROM planner_obligation WHERE completed_at IS NULL) AS n
  `);
  const countPending = db.query<{ n: number }, []>(`
    SELECT count(*) AS n FROM planner_financial WHERE confirmed_at IS NULL AND discarded_at IS NULL
  `);

  function addSchedule(op: Extract<ScopedPlannerCommand, { action: "schedule" }>, scope: string) {
    if (activeCount.get()!.n >= PLANNER_ACTIVE_LIMIT) return false;
    const { id, kind, title, due, followup, currency, amount, resource } = op;
    const money = currency && amount !== undefined ? moneyOf(currencies, currency, amount) : undefined;
    if (currency && !money) return false;
    db.run("INSERT INTO planner_obligation(id,scope,revision,followup,payload) VALUES(?,?,1,?,?)",
      [id, scope, followup, JSON.stringify({ kind, title, due, money, resource })]);
    return true;
  }

  function changeObligation(op: ObligationChange, scope: string, now: number) {
    const updated = op.action === "reschedule"
      ? db.run(`UPDATE planner_obligation SET revision=revision+1, followup=?
        WHERE id=? AND scope=? AND revision=? AND completed_at IS NULL AND followup<>?`,
      [op.followup, op.id, scope, op.revision, op.followup])
      : db.run(`UPDATE planner_obligation SET revision=revision+1, completed_at=?
        WHERE id=? AND scope=? AND revision=? AND completed_at IS NULL`, [now, op.id, scope, op.revision]);
    if (updated.changes !== 1) return false;
    db.run("UPDATE planner_notice SET resolved_at=? WHERE obligation_id=? AND scope=? AND resolved_at IS NULL", [now, op.id, scope]);
    return true;
  }

  const findFact = db.query<FactRow & { revision: number; kind: string }, [string]>(`
    SELECT scope,payload,digest,kind,revision,root,confirmed_at AS confirmedAt,
      discarded_at AS discardedAt,superseded_by AS supersededBy FROM planner_financial WHERE id=?
  `);

  function addFact(op: FactDraft, scope: string, now: number) {
    if (countPending.get()!.n >= PLANNER_ACTIVE_LIMIT || op.observed > utcDay(now)) return false;
    if ((op.kind === "infrastructure-cost" || op.kind === "realized-revenue") && op.effective > op.observed) return false;
    const money = moneyOf(currencies, op.currency, op.amount);
    const fees = op.fees === undefined ? undefined : moneyOf(currencies, op.currency, op.fees);
    if (!money || (op.fees !== undefined && !fees)) return false;
    const { id, kind, sourceId, sourceLine, resource, observed, effective, period, replaces } = op;
    const prior = replaces ? findFact.get(replaces) : undefined;
    if (replaces && (!prior || prior.scope !== scope || prior.kind !== kind || prior.confirmedAt === null || prior.supersededBy)) return false;
    const root = prior?.root ?? id;
    if (db.query(`SELECT 1 FROM planner_financial
      WHERE discarded_at IS NULL AND ((source_id=? AND source_line=? AND root<>?) OR replaces=?) LIMIT 1`)
      .get(sourceId, sourceLine, root, replaces ?? null)) return false;
    const revision = (prior?.revision ?? 0) + 1;
    const payload = { id, revision, kind, money, fees, sourceId, sourceLine, resource, observed, effective, period, replaces };
    db.run(`INSERT INTO planner_financial(id,scope,kind,revision,payload,digest,observed,effective,period_end,
      source_id,source_line,replaces,root) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, scope, kind, revision, JSON.stringify(payload), hash({ scope: JSON.parse(scope), ...payload }),
      observed, effective, period?.end ?? null, sourceId, sourceLine, replaces ?? null, root]);
    return true;
  }

  function decideFact(op: FactDecision, scope: string, now: number) {
    const saved = findFact.get(op.id);
    if (!saved || saved.scope !== scope || saved.revision !== op.revision || saved.digest !== op.digest ||
      saved.confirmedAt !== null || saved.discardedAt !== null) return false;
    if (op.action === "discard-financial") {
      return db.run("UPDATE planner_financial SET discarded_at=? WHERE id=?", [now, op.id]).changes === 1;
    }
    const draft = factOf(saved);
    if (draft.observed > utcDay(now)) return false;
    if (draft.replaces) {
      const updated = db.run(`UPDATE planner_financial SET superseded_by=?
        WHERE id=? AND scope=? AND confirmed_at<=? AND superseded_by IS NULL`, [op.id, draft.replaces, scope, now]);
      if (updated.changes !== 1) return false;
    }
    db.run("UPDATE planner_financial SET confirmed_at=? WHERE id=?", [now, op.id]);
    return true;
  }

  function addInterval(op: Extract<ScopedPlannerCommand, { action: "record-interval" }>, scope: string, now: number) {
    if (op.end > now || db.query("SELECT 1 FROM planner_interval WHERE end>? AND start<? LIMIT 1").get(op.start, op.end) ||
      db.query("SELECT 1 FROM planner_interval WHERE source_id=?").get(op.sourceId)) return false;
    db.run("INSERT INTO planner_interval(id,scope,source_id,start,end) VALUES(?,?,?,?,?)", [op.id, scope, op.sourceId, op.start, op.end]);
    return true;
  }

  function save(op: ScopedPlannerCommand, scope: string, now: number): boolean {
    switch (op.action) {
      case "schedule": return addSchedule(op, scope);
      case "reschedule":
      case "complete-obligation": return changeObligation(op, scope, now);
      case "record-financial": return addFact(op, scope, now);
      case "confirm-financial":
      case "discard-financial": return decideFact(op, scope, now);
      case "record-interval": return addInterval(op, scope, now);
    }
  }

  const apply = db.transaction((op: ScopedPlannerCommand, context: PlannerContext) => {
    const scope = plannerScopeKey(op.scope);
    if (!scopesFor(context).some(s => plannerScopeKey(s) === scope)) return false;
    const id = "opId" in op ? op.opId : op.id;
    const digest = hash(op);
    const existing = db.query<{ digest: string }, [string]>("SELECT digest FROM planner_receipt WHERE id=?").get(id);
    if (existing) return existing.digest === digest;
    if (!save(op, scope, context.now)) return false;
    db.run("INSERT INTO planner_receipt(id,digest) VALUES(?,?)", [id, digest]);
    return true;
  });

  const tick = db.transaction((context: PlannerContext) => {
    const due = db.query<ObligationRow, [string, string]>(`
      SELECT id,scope,revision,followup,payload FROM planner_obligation
      WHERE completed_at IS NULL AND followup<=? AND scope IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM planner_notice AS n WHERE n.scope=planner_obligation.scope
          AND n.obligation_id=planner_obligation.id AND n.revision=planner_obligation.revision AND n.date=planner_obligation.followup)
      ORDER BY followup,id`).all(utcDay(context.now), scopeFilter(context));
    for (const { id, scope, revision, followup } of due) {
      const key = hash([scope, id, revision, followup]);
      db.run("INSERT INTO planner_notice(id,obligation_id,scope,revision,date,created_at) VALUES(?,?,?,?,?,?)",
        [key, id, scope, revision, followup, context.now]);
    }
    return due.length;
  });

  const nextDue = db.query<{ id: string }, [string]>(`
    SELECT id FROM planner_obligation WHERE completed_at IS NULL AND followup<=?
      AND NOT EXISTS (SELECT 1 FROM planner_notice AS n WHERE n.scope=planner_obligation.scope
        AND n.obligation_id=planner_obligation.id AND n.revision=planner_obligation.revision AND n.date=planner_obligation.followup)
    LIMIT 1`);

  // The daemon has no second delivery sink. This seam verifies acknowledgement behavior with local fixtures.
  function deliverNotices(context: PlannerContext, sink: NoticeSink): NoticeAttempt[] {
    if (!enabled) return [];
    const candidates = db.query<{ id: string }, [number, string]>(`
      SELECT id FROM planner_notice WHERE resolved_at IS NULL AND created_at<=?
        AND scope IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM planner_notice_attempt WHERE notice_id=planner_notice.id
          AND (outcome IS NULL OR outcome<>'retry'))
      ORDER BY date,id`).all(context.now, scopeFilter(context));
    const attempted: NoticeAttempt[] = [];
    for (const { id } of candidates) {
      const attempt = crypto.randomUUID();
      // Commit the attempt BEFORE calling the sink. A crash or uncertain result leaves it held.
      const claim = db.run(`INSERT INTO planner_notice_attempt(id,notice_id,attempted_at)
        SELECT ?,id,? FROM planner_notice WHERE id=? AND resolved_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM planner_notice_attempt WHERE notice_id=planner_notice.id
            AND (outcome IS NULL OR outcome<>'retry'))`, [attempt, context.now, id]);
      if (claim.changes !== 1) continue;
      let outcome: NoticeAttempt["outcome"] = "uncertain";
      try {
        const reported = sink(id);
        if (reported === "retry" || reported === "acknowledged") outcome = reported;
      } catch { /* An exception cannot establish whether the sink accepted the ID. */ }
      db.run("UPDATE planner_notice_attempt SET outcome=? WHERE id=?", [outcome, attempt]);
      attempted.push({ id, outcome });
    }
    return attempted;
  }

  const read = db.transaction((context: PlannerContext) => {
    const scopeKeys = scopeFilter(context);
    const today = utcDay(context.now);
    const since = startOfDay(context.now) - (reportDays - 1) * DAY_MS;
    const from = utcDay(since);
    const obligations = db.query<ObligationRow, [string]>(`
      SELECT id,scope,revision,followup,payload FROM planner_obligation
      WHERE completed_at IS NULL AND scope IN (SELECT value FROM json_each(?)) ORDER BY followup,id
    `).all(scopeKeys).map(obligationOf);
    const notices = db.query<Omit<PlannerNotice, "scope"> & { scope: string }, [number, string]>(`
      SELECT id,obligation_id AS obligationId,scope,revision,date,created_at AS createdAt FROM planner_notice
      WHERE resolved_at IS NULL AND created_at<=? AND scope IN (SELECT value FROM json_each(?)) ORDER BY date,id
    `).all(context.now, scopeKeys).map(row => ({ ...row, scope: JSON.parse(row.scope) as PlannerScope }));
    const rows = db.query<FactRow, [string, string, string, string, string, number, number]>(`
      SELECT scope,payload,digest,confirmed_at AS confirmedAt FROM planner_financial
      WHERE discarded_at IS NULL AND superseded_by IS NULL AND scope IN (SELECT value FROM json_each(?))
        AND observed<=? AND (confirmed_at IS NULL OR ((observed>=? OR effective>=? OR period_end>?) AND confirmed_at<=?))
      ORDER BY confirmed_at IS NOT NULL,observed DESC,id LIMIT ?
    `).all(scopeKeys, today, from, from, from, context.now, REPORT_LIMIT + 1);
    const intervals = db.query<Omit<PlannerInterval, "scope"> & { scope: string }, [number, number, string, number]>(`
      SELECT id,scope,source_id AS sourceId,start,end FROM planner_interval
      WHERE start>=? AND end<=? AND scope IN (SELECT value FROM json_each(?)) ORDER BY end DESC,id LIMIT ?
    `).all(since, context.now, scopeKeys, REPORT_LIMIT + 1);
    return {
      obligations, notices, today, scopes: scopesFor(context), currencies: { ...currencies }, followupsEnabled: enabled,
      financial: rows.slice(0, REPORT_LIMIT).map(factOf),
      intervals: intervals.slice(0, REPORT_LIMIT).map(row => ({ ...row, scope: JSON.parse(row.scope) as PlannerInterval["scope"] })),
      factsSince: since, partial: !!context.partial || rows.length > REPORT_LIMIT || intervals.length > REPORT_LIMIT,
    } satisfies Omit<PlannerView, "items" | "totals">;
  });

  return {
    activeCount: () => activeCount.get()!.n,
    apply: (command: ScopedPlannerCommand, context: PlannerContext) => apply.immediate(command, context),
    tick: (context: PlannerContext) => enabled ? tick.immediate(context) : 0,
    hasDueFollowups: (now: number) => enabled && nextDue.get(utcDay(now)) !== null,
    deliverNotices,
    read,
  };
}

export function plannerFacts(view: ReturnType<ReturnType<typeof openPlannerRecords>["read"]>): PlannerFacts {
  return {
    money: view.financial.filter((row): row is PlannerFact & { confirmedAt: number } => row.confirmedAt !== undefined),
    intervals: view.intervals,
    since: view.factsSince,
    partial: view.partial,
  };
}
