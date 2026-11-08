/**
 * W6 change-set text (T11, spec §5.4, §10, ADR-0103). Pure: no I/O, no ledger rows. The runner passes plain facts;
 * this file turns them into the Telegram card text, the decision-card input (`checkDecision` shape), the tap data,
 * one thread line per leg move, the `/changeset` list and sheet, and the console views (catalogue keys + params,
 * no English). Every id, step number, sha, count, environment and date is an LTR isolate (`ltrIsolate`).
 * Modelled on deploy-card.ts.
 */
import { ltrIsolate as ltr, numbersLtrText, stripControl } from "./bidi";
import { TELEGRAM_MAX } from "./format";
import { DECISION_LIMITS, type DecisionInput } from "./structured-question";
import type { ChangesetKind, ChangesetState, LegDecisionWhy, LegRole, LegState } from "./changeset-types";

// ---- facts (the runner supplies these) ----

export interface CsLiveFact { env: string; state: "live" | "not_live" | "unknown" | "not_applicable" }
export interface CsLegFacts {
  key: string; seq: number; project: string; role: LegRole; state: LegState;
  live?: CsLiveFact[]; sha?: string; todoId?: number; reason?: string; waitsOn?: string[];
}
export interface CsAffected { project: string; via: string }
export interface CsCheckFact { project: string; side: "provider" | "consumer"; count: number }
export interface CsFacts {
  id: number; title: string; kind: ChangesetKind; provider: string; apis: string[]; envs: string[];
  state: ChangesetState; planHash: string; legs: CsLegFacts[]; liveCount?: number;
  affected?: CsAffected[]; checks?: CsCheckFact[]; at?: number;
}

const MAX_ITEMS = 12;
const MAX_FIELD = 120;
const HASH_LEN = 12;
const cap = (s: string, n = MAX_FIELD): string => { const t = stripControl(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const hash12 = (h: string): string => h.slice(0, HASH_LEN);
const short = (sha: string): string => sha.slice(0, 7);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};
/** "a, b and c" with the environments (or projects) as given; capped. */
function and(xs: string[], wrap: (s: string) => string = (s) => s): string {
  const shown = (xs.length > MAX_ITEMS ? [...xs.slice(0, MAX_ITEMS), `+${xs.length - MAX_ITEMS}`] : xs).map((x) => wrap(cap(x, 60)));
  if (shown.length <= 1) return shown.join("");
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
const names = (xs: string[]): string => and(xs);
const envs = (xs: string[]): string => and(xs, ltr);
const at = (ms: number | undefined): string => (ms === undefined ? "" : ` · ${ltr(day(ms))}`);
const stepOf = (l: CsLegFacts): string => `Step ${ltr(l.seq)}`;
const legsOf = (f: CsFacts, seq: number): CsLegFacts[] => f.legs.filter((l) => l.seq === seq);

// ---- tap data ----

export type CsAction = "approve" | "reject" | "retry" | "skip" | "confirm" | "cancel" | "handled" | "keep";
/** One letter per action; the data is `cs:<letter>:<id>:<hash12>` (the id is the change-set's, or the leg's for a leg card). */
export const CS_LETTERS: Record<CsAction, string> = {
  approve: "a", reject: "r", retry: "t", skip: "s", confirm: "c", cancel: "x", handled: "h", keep: "k",
};
const ACTION_BY_LETTER = new Map<string, CsAction>((Object.entries(CS_LETTERS) as Array<[CsAction, string]>).map(([a, l]) => [l, a]));
const BUTTON_LABEL: Record<CsAction, string> = {
  approve: "Approve and start", reject: "Reject", retry: "Retry", skip: "Skip this step", confirm: "I confirm it",
  cancel: "Cancel the change", handled: "Handled by me", keep: "Keep waiting",
};
export const csButtonKey = (a: CsAction): string => `cs.card.button.${a}`;

export function csCallbackData(action: CsAction, id: number, hash: string): string {
  return `cs:${CS_LETTERS[action]}:${id}:${hash12(hash)}`;
}
export function parseCsCallback(data: string): { action: CsAction; id: number; hash: string } | undefined {
  if (Buffer.byteLength(data) > 64) return undefined;
  const m = /^cs:([a-z]):([1-9]\d{0,14}):([0-9a-f]{12})$/.exec(data);
  if (!m) return undefined;
  const action = ACTION_BY_LETTER.get(m[1]!);
  const id = Number(m[2]);
  if (!action || !Number.isSafeInteger(id)) return undefined;
  return { action, id, hash: m[3]! };
}

const CARD_ACTIONS: Partial<Record<ChangesetState, CsAction[]>> = { proposed: ["approve", "reject"] };
export function csCardButtons(f: CsFacts): Array<Array<{ text: string; data: string }>> {
  const acts = CARD_ACTIONS[f.state] ?? [];
  return acts.length ? [acts.map((a) => ({ text: BUTTON_LABEL[a], data: csCallbackData(a, f.id, f.planHash) }))] : [];
}

// ---- the approval card (§5.4) ----

function stepLine(f: CsFacts, l: CsLegFacts): string {
  const label = stepOf(l);
  const provider = names([l.project]);
  switch (l.role) {
    case "provider": return `${label}: ${provider} adds the new form.`;
    case "expand": return `${label}: ${provider} serves the old and the new form side by side.`;
    case "contract": return `${label}, when every step ${ltr(2)} is live: ${provider} removes the old form.`;
    case "consumer": {
      const others = legsOf(f, l.seq).filter((x) => x.role === "consumer").map((x) => x.project);
      return others[0] === l.project ? `${label}, when step ${ltr(1)} is live in ${envs(f.envs)}: ${names(others)} switch to the new form.` : "";
    }
  }
}
function stepLines(f: CsFacts): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of [...f.legs].sort((a, b) => a.seq - b.seq)) {
    const key = l.role === "consumer" ? `c${l.seq}` : l.key;
    if (seen.has(key)) continue;
    seen.add(key);
    const s = stepLine(f, l);
    if (s) out.push(s);
  }
  return out;
}
function affectedLine(f: CsFacts): string | undefined {
  if (!f.affected?.length) return undefined;
  const parts = f.affected.slice(0, MAX_ITEMS).map((a) => `${cap(a.project, 60)} (it depends on ${cap(a.via, 60)})`);
  return `Also affected, not changed here: ${parts.join(", ")}. A project that uses this API is checked against its contract before the old form goes. A project that only depends on one of these is not checked.`;
}
function checksLine(f: CsFacts): string | undefined {
  if (!f.checks?.length) return undefined;
  const parts = f.checks.slice(0, MAX_ITEMS).map((c) =>
    `${cap(c.project, 60)} ${c.side === "provider" ? "compares contracts" : "checks its code against a contract"} (${ltr(c.count)} ${c.count === 1 ? "check" : "checks"})`);
  return `Checks found: ${parts.join("; ")}.`;
}
const NOTHING = "Neo pushes, merges and deploys nothing: you make each step live.";
const RECOMMENDED = "Each running version keeps working at every step.";
const heading = (f: CsFacts): string => `Change-set ${ltr(f.id)}: ${cap(f.title)} (${f.kind === "breaking" ? "breaking" : "additive"} change to ${names([f.provider])})`;

/** Telegram text of the approval card: plain words, within TELEGRAM_MAX. */
export function csCardText(f: CsFacts): string {
  const out = [heading(f), ...stepLines(f)];
  for (const x of [affectedLine(f), checksLine(f)]) if (x) out.push(x);
  out.push(NOTHING);
  if (f.state !== "proposed") out.push(`State: ${f.state}`);
  const text = out.join("\n");
  return text.length <= TELEGRAM_MAX ? text : `${text.slice(0, TELEGRAM_MAX - 1)}…`;
}

/** The approval as a decision (`checkDecision` shape, ADR-0049): the context drops the optional lines first to fit. */
export function csApprovalDecision(f: CsFacts): DecisionInput {
  const title = cap(`Change-set ${f.id}: ${f.title} (${f.kind} change to ${f.provider})`, DECISION_LIMITS.title);
  const must = [...stepLines(f), NOTHING];
  const extra = [affectedLine(f), checksLine(f)].filter((x): x is string => !!x);
  let lines = [...stepLines(f), ...extra, NOTHING];
  if (lines.join("\n").length > DECISION_LIMITS.context) lines = must;
  let context = lines.join("\n");
  if (context.length > DECISION_LIMITS.context) context = `${context.slice(0, DECISION_LIMITS.context - 1)}…`;
  return {
    title, context,
    options: [
      { label: "Approve and start", explanation: "Step 1 starts now. Each later step starts when the one before it is live." },
      { label: "Reject", explanation: "Nothing starts and no project changes. You can propose the change again later." },
    ],
    recommended: { option: "Approve and start", reason: RECOMMENDED },
  };
}

// ---- leg decisions (§5.11, §5.12, §8) ----

export interface CsLegDecisionFacts {
  changesetId: number; title: string; leg: CsLegFacts; why: LegDecisionWhy; detail?: string; canSkip?: boolean; waitingOn?: string[];
}
const WHY_TEXT: Record<LegDecisionWhy, string> = {
  failed: "failed", confirm: "needs your confirmation", coverage: "has a gap in its checks", regressed: "stopped being live", split: "cannot be split safely",
};
const WHY_OPTIONS: Record<LegDecisionWhy, CsAction[]> = {
  failed: ["retry", "skip", "cancel"], confirm: ["confirm", "keep"], coverage: ["confirm", "cancel"], regressed: ["handled", "cancel"], split: ["cancel", "handled"],
};
export function csLegActions(d: Pick<CsLegDecisionFacts, "why" | "canSkip">): CsAction[] {
  return WHY_OPTIONS[d.why].filter((a) => a !== "skip" || d.canSkip);
}
const OPTION_EXPLAIN: Record<CsAction, string> = {
  approve: "", reject: "",
  retry: "The step runs again from where it stopped. Later steps keep waiting.",
  skip: "This step is left out. Later steps that wait on it can start, so check that nothing needs it.",
  confirm: "You tell Neo the step is live or safe. Neo records your name and goes on.",
  cancel: "The whole change stops. Steps already live stay as they are; nothing after this one starts.",
  handled: "You fixed it yourself. Neo checks again and goes on.",
  keep: "Neo keeps waiting and asks again later.",
};
export function csLegDecision(d: CsLegDecisionFacts): DecisionInput {
  const acts = csLegActions(d);
  const title = cap(`Change-set ${d.changesetId}: step ${d.leg.seq} (${d.leg.project}) ${WHY_TEXT[d.why]}`, DECISION_LIMITS.title);
  const ctx = [`Change: ${cap(d.title)}.`, d.detail ? cap(d.detail, 300) : "", d.waitingOn?.length ? `Waiting on it: ${names(d.waitingOn)}.` : ""].filter(Boolean).join("\n");
  const options = acts.map((a) => ({ label: BUTTON_LABEL[a], explanation: OPTION_EXPLAIN[a] }));
  return { title, context: cap(ctx, DECISION_LIMITS.context), options, recommended: { option: options[0]!.label, reason: legReason(d.why) } };
}
function legReason(why: LegDecisionWhy): string {
  switch (why) {
    case "failed": return "A second try often works; the old form still runs meanwhile.";
    case "confirm": return "Neo cannot see this itself, so only you can say it is true.";
    case "coverage": return "Confirm only if you know the missing checks are fine.";
    case "regressed": return "Fix the cause first, then tell Neo.";
    case "split": return "Cancel and propose the change again in an order that works.";
  }
}
export function csLegButtons(d: CsLegDecisionFacts & { hash: string }): Array<Array<{ text: string; data: string }>> {
  return [csLegActions(d).map((a) => ({ text: BUTTON_LABEL[a], data: csCallbackData(a, d.changesetId, d.hash) }))];
}

// ---- thread lines (§5.6 step 4) ----

export type CsMove = "ready" | "live" | "failed" | "skipped" | "paused";
export function csThreadLine(f: Pick<CsFacts, "id" | "title" | "envs">, l: CsLegFacts, move: CsMove): string {
  const head = `Change-set ${ltr(f.id)}, ${stepOf(l).toLowerCase()} (${ltr(cap(l.project, 60))})`;
  const why = (r: string): string => numbersLtrText(cap(r, 160));
  const sha = l.sha ? ` at ${ltr(short(l.sha))}` : "";
  switch (move) {
    case "ready": return `${head}: done${sha}. Make it live in ${envs(f.envs)}.`;
    case "live": return `${head}: live${sha}.`;
    case "failed": return `${head}: failed${l.reason ? ` (${why(l.reason)})` : ""}. Waiting for your decision.`;
    case "skipped": return `${head}: skipped${l.reason ? ` (${why(l.reason)})` : ""}.`;
    case "paused": return `${head}: paused${l.waitsOn?.length ? `, it waits on ${and(l.waitsOn, ltr)}` : ""}.`;
  }
}
/** The `result` line when the change-set ends. */
export function csResultLine(f: Pick<CsFacts, "id" | "title" | "state"> & { outcome?: string }): string {
  const verb: Partial<Record<ChangesetState, string>> = {
    done: "is done: every step is live", cancelled: "was cancelled", rejected: "was rejected", expired: "expired without an answer", superseded: "was replaced by a newer plan",
  };
  return `Change-set ${ltr(f.id)} (${cap(f.title)}) ${verb[f.state] ?? `is ${f.state}`}.${f.outcome ? ` ${cap(f.outcome, 200)}` : ""}`;
}

// ---- /changeset list and sheet (§10.2) ----

const legsLive = (f: CsFacts): number => f.liveCount ?? f.legs.filter((l) => l.state === "live" || l.state === "skipped").length;
function waitsLine(f: CsFacts): string {
  const l = f.legs.find((x) => !["live", "skipped", "cancelled"].includes(x.state));
  if (!l) return "";
  if (f.state === "proposed") return " · waits for your tap";
  if (l.state === "ready") return ` · waits: ${cap(l.project, 60)} live in ${envs(f.envs)} (tap needed)`;
  if (l.state === "failed") return ` · waits: ${cap(l.project, 60)} failed (your decision)`;
  return ` · waits: ${cap(l.project, 60)} ${l.state}`;
}
export function csListLine(f: CsFacts): string {
  const live = f.state === "proposed" ? "" : ` · ${ltr(`${legsLive(f)}/${f.legs.length}`)} live`;
  return `cs-${ltr(f.id)} ${f.kind} ${cap(f.provider, 60)} "${cap(f.title, 80)}" · ${f.state}${live}${waitsLine(f)}`;
}
export function csListText(all: CsFacts[]): string {
  if (!all.length) return "No open change-sets.";
  const text = all.map(csListLine).join("\n");
  return text.length <= TELEGRAM_MAX ? text : `${text.slice(0, TELEGRAM_MAX - 1)}…`;
}
function liveWord(s: CsLiveFact["state"]): string {
  return s === "live" ? "live" : s === "not_live" ? "not live" : s === "not_applicable" ? "not applicable" : "unknown";
}
export function csSheetText(f: CsFacts): string {
  const out = [heading(f), `State: ${f.state}${at(f.at)}`];
  for (const l of [...f.legs].sort((a, b) => a.seq - b.seq)) {
    const live = l.live?.length ? ` · ${l.live.map((x) => `${ltr(x.env)} ${liveWord(x.state)}`).join(", ")}` : "";
    const sha = l.sha ? ` · ${ltr(short(l.sha))}` : "";
    const todo = l.todoId !== undefined ? ` · todo ${ltr(`#${l.todoId}`)}` : "";
    out.push(`${stepOf(l)} ${l.role} ${cap(l.project, 60)}: ${l.state}${sha}${todo}${live}`);
  }
  const text = out.join("\n");
  return text.length <= TELEGRAM_MAX ? text : `${text.slice(0, TELEGRAM_MAX - 1)}…`;
}

// ---- console views: catalogue keys + params, no English ----

export interface CsLine { key: string; params: Record<string, string | number | string[]> }
export interface CsCardView {
  id: number; kind: ChangesetKind; state: ChangesetState; hash: string; lines: CsLine[];
  buttons: Array<{ action: CsAction; key: string }>;
}
export function csCardView(f: CsFacts): CsCardView {
  const lines: CsLine[] = [];
  const add = (key: string, params: CsLine["params"] = {}): void => void lines.push({ key: `cs.card.${key}`, params });
  add("title", { id: f.id, title: cap(f.title), kind: f.kind, provider: f.provider });
  const done = new Set<string>();
  for (const l of [...f.legs].sort((a, b) => a.seq - b.seq)) {
    const grp = l.role === "consumer" ? `c${l.seq}` : l.key;
    if (done.has(grp)) continue;
    done.add(grp);
    const projects = l.role === "consumer" ? legsOf(f, l.seq).filter((x) => x.role === "consumer").map((x) => x.project) : [l.project];
    add(`step.${l.role}`, { seq: l.seq, prev: l.seq - 1, projects, envs: f.envs });
  }
  if (f.affected?.length) add("affected", { items: f.affected.slice(0, MAX_ITEMS).map((a) => `${a.project}|${a.via}`), count: f.affected.length });
  if (f.checks?.length) for (const c of f.checks.slice(0, MAX_ITEMS)) add(`checks.${c.side}`, { project: c.project, count: c.count });
  add("nothing");
  if (f.state !== "proposed") add("state", { state: f.state });
  return {
    id: f.id, kind: f.kind, state: f.state, hash: hash12(f.planHash), lines,
    buttons: (CARD_ACTIONS[f.state] ?? []).map((a) => ({ action: a, key: csButtonKey(a) })),
  };
}
export interface CsLegCardView { changesetId: number; leg: string; why: LegDecisionWhy; lines: CsLine[]; buttons: Array<{ action: CsAction; key: string }> }
export function csLegCardView(d: CsLegDecisionFacts): CsLegCardView {
  const lines: CsLine[] = [
    { key: `cs.leg.title.${d.why}`, params: { id: d.changesetId, seq: d.leg.seq, project: d.leg.project, role: d.leg.role } },
    { key: "cs.leg.change", params: { title: cap(d.title) } },
  ];
  if (d.detail) lines.push({ key: "cs.leg.detail", params: { detail: cap(d.detail, 300) } });
  if (d.waitingOn?.length) lines.push({ key: "cs.leg.waitingOn", params: { projects: d.waitingOn } });
  return { changesetId: d.changesetId, leg: d.leg.key, why: d.why, lines, buttons: csLegActions(d).map((a) => ({ action: a, key: csButtonKey(a) })) };
}
export interface CsListRowView { id: number; kind: ChangesetKind; state: ChangesetState; provider: string; title: string; live: number; total: number; legs: Array<{ project: string; role: LegRole; state: LegState; envs: CsLiveFact[] }> }
export function csListView(all: CsFacts[]): CsListRowView[] {
  return all.map((f) => ({
    id: f.id, kind: f.kind, state: f.state, provider: f.provider, title: cap(f.title), live: legsLive(f), total: f.legs.length,
    legs: [...f.legs].sort((a, b) => a.seq - b.seq).map((l) => ({ project: l.project, role: l.role, state: l.state, envs: l.live ?? [] })),
  }));
}
