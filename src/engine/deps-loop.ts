/**
 * The `dep-updates` built-in loop gate and the dependency card's handler (ADR-0097, spec §6.3-§6.5).
 *
 * The gate (script-only, cron) reads the open dependency PRs from the GitHub rows, builds the card and raises it
 * through the engine-decision seam (`engine-decisions.ts`, never a second mechanism). It asks when the open list has
 * something the operator has not been asked about: each card stores the identities of the PRs it covered, a list that
 * is a subset of an answered card's set is covered (a PR that closes asks nothing new), and a `later` answer sleeps
 * for `snoozeDays`. The handler turns an answer into one local update task per project (`applyDepChoice`) through the
 * same `todo.submit` path as the incident sweep. Neo merges, pulls and pushes nothing.
 */
import EN from "../frontends/web/locales/en/console.json";
import {
  closeEngineDecision, engineText, parseEngineMarker, raiseEngineDecision, renderEngineCard,
  type Catalogue, type EngineHandler,
} from "./engine-decisions";
import { depBrief, depCard, depGroups, depIdentity, selectFor, setIdentities, setIdentity } from "./deps";
import { faults } from "./fault";
import type { AttentionRow, Cause, Ledger } from "./ledger";
import type { BuiltinGate, BuiltinGateArgs } from "./loop-gate";
import { dayKey } from "./local-day";
import type { PrCfg } from "./pr-cfg";
import type { DepChoice, DepGroup } from "./pr-types";
import type { TodoQueue } from "./todo-queue";
import type { WorkKind } from "./verdict";

const DAY_MS = 86_400_000;
/** Where a dependency card's history is kept (ledger `meta`). */
const HISTORY_KEY = "deps:cards";
/** A fixed bound on the kept history, not a work limit. */
const HISTORY_KEEP = 50;
/** The project name of an engine-written line to the chief of staff (as `daemon.ts` uses). */
const ENGINE_PROJECT = "neo-engine";
const COVERING: readonly string[] = ["test_minor", "test_all", "security", "handled"];
const SNOOZING: readonly string[] = ["later", "typed"];
const CHOICES: readonly DepChoice[] = ["test_minor", "test_all", "security", "handled", "later"];
const OPEN_TODO = new Set(["queued", "running", "retry", "awaiting-acceptance"]);

/** One card the gate raised: the PRs it covered and how it was answered. */
export interface CardRecord { id: string; ref: string; ids: string[]; at: number; answer?: string; answeredAt?: number }

export interface DepsHandlerDeps {
  ledger: Ledger;
  cfg: () => PrCfg;
  todo: () => TodoQueue | undefined;
  now: () => number;
  /** `projects.<name>.depsBranch`. */
  depsBranch?: (project: string) => string | undefined;
  /** The catalogue of the reply lines (default: the console's EN catalogue). */
  catalogue?: Catalogue;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const gateError = (detail: string) => ({ fire: false as const, error: true as const, detail });
const isChoice = (v: string): v is DepChoice => (CHOICES as readonly string[]).includes(v);

function readHistory(ledger: Pick<Ledger, "getMeta">): CardRecord[] {
  const v = ledger.getMeta(HISTORY_KEY)?.value;
  return Array.isArray(v) ? (v as CardRecord[]).filter((r) => r && typeof r.id === "string" && Array.isArray(r.ids)) : [];
}
function writeHistory(ledger: Pick<Ledger, "setMeta">, list: CardRecord[], at: number): void {
  ledger.setMeta(HISTORY_KEY, list.slice(-HISTORY_KEEP), at);
}

/** The open dependency PRs of every project, grouped per (project, base branch). */
export function currentGroups(ledger: Pick<Ledger, "attentionProjects" | "attentionRows">, now: number): DepGroup[] {
  const rows: AttentionRow[] = [];
  for (const p of ledger.attentionProjects("github")) rows.push(...ledger.attentionRows(p, "github"));
  return depGroups(rows, rows, now);
}

/** True when nothing new needs asking (spec §6.3 step 4): every PR now open was in the list of an answered card
 *  (`test_minor`, `test_all`, `security`, `handled`), or of a `later`/typed answer still inside `snoozeDays`. */
export function depsCovered(current: readonly string[], history: readonly CardRecord[], snoozeDays: number, now: number): boolean {
  for (const rec of history) {
    if (!rec.answer || !current.every((i) => rec.ids.includes(i))) continue;
    if (COVERING.includes(rec.answer)) return true;
    if (SNOOZING.includes(rec.answer) && rec.answeredAt !== undefined && now - rec.answeredAt < snoozeDays * DAY_MS) return true;
  }
  return false;
}

const depLedger = (d: BuiltinGateArgs): Ledger | undefined => {
  const l = d.ledger as Partial<Ledger> | undefined;
  return l && typeof l.attentionProjects === "function" && typeof l.listOpenDecisions === "function" && typeof l.getMeta === "function" ? (l as Ledger) : undefined;
};

export const depUpdatesGate: BuiltinGate = async (loop, ctx, d) => {
  try {
    const ledger = depLedger(d);
    const pr: PrCfg | undefined = d.pr ?? d.cfg?.pr;
    if (!ledger || !pr) return gateError("built-in gate not available: dep-updates");
    if (!pr.deps.enabled) return { fire: false, detail: "dependency updates are off" };
    const now = (d.now ?? Date.now)();
    const groups = currentGroups(ledger, now);
    const openCards = ledger.listOpenDecisions().filter((x) => parseEngineMarker(x.orderId)?.kind === "deps");
    // 2. Nothing waiting: an open card is moot.
    if (groups.length === 0) {
      if (!ctx.observe) for (const c of openCards) closeEngineDecision(ledger, c.id, "moot: no dependency update is waiting");
      return { fire: false, detail: "no dependency updates waiting" };
    }
    const ids = setIdentities(groups);
    const ref = setIdentity(groups);
    const history = readHistory(ledger);
    // 4. Nothing to ask: an open card covers this list, or an answered one does.
    const covers = (c: { id: string; orderId?: string }): boolean => {
      const rec = history.find((r) => r.id === c.id);
      return rec ? ids.every((i) => rec.ids.includes(i)) : parseEngineMarker(c.orderId)?.ref === ref;
    };
    if (openCards.some(covers)) return { fire: false, detail: "a card for this list is open" };
    if (depsCovered(ids, history, pr.deps.snoozeDays, now)) return { fire: false, detail: "this list was answered already" };
    const card = depCard(groups, pr.deps);
    // 5. Observe: report the card's text, raise nothing.
    if (ctx.observe) {
      const text = renderEngineCard(card, EN as Catalogue);
      return { fire: true, context: `observe · would ask:\n${text.title}\n${text.context}` };
    }
    const engine = d.prExtras?.engine;
    if (!engine) return gateError("built-in gate not available: dep-updates (no decision seam)");
    for (const c of openCards) closeEngineDecision(ledger, c.id, "replaced by a newer list");
    const cause = d.trace?.root({ origin: "loop", title: "dependency updates", folder: loop.folder });
    const id = await raiseEngineDecision(engine, card, cause);
    writeHistory(ledger, [...history, { id, ref, ids, at: now }], now);
    return { fire: true, context: `raised the dependency card: ${groups.flatMap((g) => g.prs).length} updates in ${new Set(groups.map((g) => g.project)).size} projects` };
  } catch (e) {
    return gateError(`dep-updates: ${errMsg(e)}`);
  }
};

const isOpenTodo = (ledger: Ledger, id: number | undefined): id is number => {
  if (id === undefined) return false;
  const t = ledger.todoById(id);
  return t !== undefined && OPEN_TODO.has(t.status);
};

/** The choice of a card (or of one project's buttons): one combined local update per group with a selection and no
 *  open todo. The reply is one line per group. Never merges, pulls or pushes. */
export async function applyDepChoice(d: DepsHandlerDeps, groups: DepGroup[], choice: DepChoice, cause?: Cause, cardId?: string): Promise<string> {
  const cat = d.catalogue ?? (EN as Catalogue);
  const t = (key: string, facts: Record<string, string | number> = {}): string => engineText(cat, `deps.reply.${key}`, facts);
  const pr = d.cfg();
  const lines: string[] = [];
  const day = dayKey(d.now());
  for (const g of groups) {
    const picked = selectFor(choice, g.prs);
    if (picked.length === 0) continue;
    const item = d.ledger.attentionRows(g.project, "github").find((r) => r.kind === "dep_updates" && r.key === g.base && r.resolvedAt === undefined);
    if (isOpenTodo(d.ledger, item?.todoId)) { lines.push(t("existing", { project: g.project, todo: item!.todoId! })); continue; }
    const queue = d.todo();
    const launcher = queue?.launcher();
    if (!queue || !launcher) { lines.push(t("refused", { project: g.project, reason: "the todo queue is not ready" })); continue; }
    try {
      const depsBranch = d.depsBranch?.(g.project);
      const brief = depBrief(g, picked, pr.deps, day, { ...(cardId ? { cardId } : {}), ...(depsBranch ? { depsBranch } : {}) });
      const before = new Set(d.ledger.listTodos({ folder: g.folder }).map((x) => x.id));
      const reply = await queue.submit(
        {
          project: g.folder, brief, workClass: "background", workKind: pr.deps.workKind as WorkKind, engineSize: pr.deps.size, ...(cause ? { cause } : {}),
        },
        launcher.deps, launcher.replyChat,
      );
      const made = d.ledger.listTodos({ folder: g.folder }).find((x) => !before.has(x.id));
      if (!made) { lines.push(t("refused", { project: g.project, reason: reply.split("\n")[0]!.trim() })); continue; }
      if (item) d.ledger.updateAttention(item.id, { todoId: made.id });
      lines.push(t("queued", { project: g.project, count: picked.length, todo: made.id }));
    } catch (e) {
      faults.report("deps.apply", e, { project: g.project });
      lines.push(t("failed", { project: g.project, error: errMsg(e) }));
    }
  }
  return lines.length ? lines.join("\n") : t("none");
}

function markAnswered(d: DepsHandlerDeps, decisionId: string, ref: string, ids: string[], answer: string, at: number): void {
  const history = readHistory(d.ledger);
  const rec = history.find((r) => r.id === decisionId);
  if (rec) { rec.answer = answer; rec.answeredAt = at; } else history.push({ id: decisionId, ref, ids, at, answer, answeredAt: at });
  writeHistory(d.ledger, history, at);
}

/** The handler of kind `deps` (registered by the daemon, T21). A throw is recorded by the answer path as one
 *  `engine_decision_error`; an answer is always taken from the PRs open NOW, not from the card's old list. */
export function depsHandler(d: DepsHandlerDeps): EngineHandler {
  return async (ref, answer, ctx) => {
    const cat = d.catalogue ?? (EN as Catalogue);
    const pr = d.cfg();
    const current = currentGroups(d.ledger, ctx.at);
    // The card's own set: what it asked about, still open now. Anything newer waits for the next card.
    const asked = readHistory(d.ledger).find((r) => r.id === ctx.decisionId)?.ids;
    const groups = asked
      ? current.map((g) => ({ ...g, prs: g.prs.filter((p) => asked.includes(depIdentity(p))) })).filter((g) => g.prs.length > 0)
      : current;
    const ids = setIdentities(groups);
    if ("typed" in answer) {
      markAnswered(d, ctx.decisionId, ref, ids, "typed", ctx.at);
      const all = groups.flatMap((g) => g.prs);
      const text = engineText(cat, "deps.inbox.typed", {
        answer: answer.typed.replace(/\s+/g, " ").trim(), total: all.length, projects: new Set(all.map((p) => p.project)).size,
        major: all.filter((p) => p.jump === "major").length, failing: all.filter((p) => p.ci === "failure").length,
        alerts: all.filter((p) => p.fixesAlert).length, list: all.map((p) => `${p.project}#${p.number}`).join(", "),
      });
      d.ledger.queueDispatcherReport(ENGINE_PROJECT, text, ctx.at, ctx.cause);
      return engineText(cat, "deps.reply.typed", {});
    }
    if (!isChoice(answer.optionId)) throw new Error(`deps card: unknown option "${answer.optionId}"`);
    markAnswered(d, ctx.decisionId, ref, ids, answer.optionId, ctx.at);
    if (answer.optionId === "handled") return engineText(cat, "deps.reply.handled", {});
    if (answer.optionId === "later") return engineText(cat, "deps.reply.later", { snoozeDays: pr.deps.snoozeDays });
    return applyDepChoice(d, groups, answer.optionId, ctx.cause, ctx.decisionId.slice(0, 8));
  };
}
