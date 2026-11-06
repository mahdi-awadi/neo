/** What the operator does with an attention item (ADR-0018, spec §7): `→ todo`, `snooze`, `dismiss` —
 *  one set of rules for the Telegram buttons, the console and `/attention`. `→ todo` builds the brief
 *  from the item's template, roots an `attention` thread, and queues it through the project's todo
 *  queue as the operator's own work; a second tap shows the existing todo, never a second one. */
import { engineTimeouts } from "./limits";
import type { AttentionRow, Ledger } from "./ledger";
import type { TodoQueue } from "./todo-queue";
import { ENGINE_CHAT_ID, type Trace } from "./trace";
import { isDue } from "./trigger";
import { dismiss, listOpen, snooze } from "./attention";
import { attentionBrief, ATTENTION_BRIEFS } from "./attention-briefs";
import { DEFAULT_SIZES_CFG, type OrderSize, type SizesCfg } from "./order-size";
import { badgeLabel, explainAttention, whyEn } from "./attention-explain";
import { todoTitle } from "./todo-title";
import { faults } from "./fault";
import { exec } from "./update-sys";
import type { ExecResult } from "./updater";
import type { Registry } from "./registry";
import { attentionClass } from "./needs-you";
import { factsOf } from "./attention-facts";
import { headOf } from "./git-read";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { effectiveLoops } from "./loops";
import { setLoopObserve } from "./loop-fire";
import { incidentBrief, operatorStep, type IncidentRow } from "./incidents";
import { DEFAULT_INCIDENTS_CFG } from "./diagnose-cfg";
import { realPolicyGit, resolvePolicy } from "./verify-policy";

/** A remove that deletes ignored files needs a second tap within this window. */
const REMOVE_CONFIRM_MS = 5 * 60_000;
/** Ignored files named by name in the warning (git collapses an ignored folder to one line). */
const REMOVE_NAMED_MAX = 20;

export type AttentionAction = "remove" | "todo" | "snooze" | "dismiss" | "accept" | "reject" | "reverify" | "golive" | "resolve" | "deployed";
const ACTIONS: AttentionAction[] = ["remove", "todo", "snooze", "dismiss", "accept", "reject", "reverify", "golive", "resolve", "deployed"];
export const isAttentionAction = (s: string): s is AttentionAction => (ACTIONS as string[]).includes(s);

/** The Telegram button labels (engine text, like the plan buttons); snooze names its configured hours. */
export function attentionLabel(action: AttentionAction, snoozeHours: number): string {
  switch (action) {
    case "todo": return "→ todo";
    case "snooze": return `snooze ${snoozeHours}h`;
    case "remove": return "remove";
    case "accept": return "accept";
    case "reject": return "reject";
    case "reverify": return "re-verify";
    case "golive": return "go live";
    case "resolve": return "resolve";
    case "deployed": return "deployed";
    default: return "dismiss";
  }
}

/** The verification kinds' taps (WCCA W1 spec 7.2): each kind offers its own set and no → todo (it has no
 *  brief template — the fix is the tap itself). */
const VERIFY_ACTIONS: Record<string, AttentionAction[]> = {
  policy_changed: ["accept", "snooze", "dismiss"],
  acceptance: ["accept", "reject", "snooze"],
  verify_unavailable: ["reverify", "snooze", "dismiss"],
  verdict_stale: ["reverify", "snooze", "dismiss"],
};
const VERIFY_TAPS: ReadonlySet<AttentionAction> = new Set(["accept", "reject", "reverify"]);

/** The loop and incident kinds' taps (WCCA W2 spec 8.2). `→ todo` on an incident item has no brief template:
 *  its brief is the incident's own (`incidentBrief`). */
const W2_ACTIONS: Record<string, AttentionAction[]> = {
  loop_observing: ["golive", "snooze", "dismiss"],
  incident_reopened: ["todo", "resolve", "snooze"],
  incident_no_todo: ["todo", "resolve", "snooze", "dismiss"],
  incident_stuck: ["todo", "resolve", "snooze"],
  incident_no_test: ["snooze", "dismiss"],
  incident_undeployed: ["deployed", "resolve", "snooze"],
  incident_source_refused: ["snooze", "dismiss"],
};
const W2_TAPS: ReadonlySet<AttentionAction> = new Set(["golive", "resolve", "deployed"]);

/** What a leftover worktree item knows (the git scan's facts, spec §8.6). */
interface WorktreeFacts {
  path: string;
  dirty: boolean | null;
  merged: boolean | null;
  pushed: boolean | null;
}
const worktreeFacts = (row: Pick<AttentionRow, "kind" | "detail">): WorktreeFacts | undefined => {
  if (row.kind !== "worktree" || !row.detail) return undefined;
  try {
    const f = JSON.parse(row.detail) as WorktreeFacts;
    return typeof f.path === "string" ? f : undefined;
  } catch {
    return undefined;
  }
};

/** The buttons an item offers, in order: a clean leftover worktree whose branch is pushed or merged
 *  can be removed; every item can become a todo, be snoozed or dismissed. */
export function attentionActions(row: Pick<AttentionRow, "kind" | "detail">): AttentionAction[] {
  const verify = VERIFY_ACTIONS[row.kind];
  if (verify) return [...verify];
  const w2 = W2_ACTIONS[row.kind];
  if (w2) return [...w2];
  const f = worktreeFacts(row);
  const removable = !!f && f.dirty === false && (f.merged === true || f.pushed === true);
  // No brief template, no → todo (ADR-0059): the tap could only be refused, on every surface.
  const todo: AttentionAction[] = ATTENTION_BRIEFS[row.kind] ? ["todo"] : [];
  return [...(removable ? (["remove"] as AttentionAction[]) : []), ...todo, "snooze", "dismiss"];
}

export interface AttentionActionDeps {
  ledger: Ledger;
  /** Who works where: a worktree a session runs in is never removed. */
  registry?: Registry;
  /** The bounded process runner (the worktree remove). Default: update-sys exec. */
  exec?: (cmd: string[], opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>;
  todo?: TodoQueue;
  trace?: Trace;
  /** How long `snooze` hides an item (config attention.snoozeHours). */
  snoozeMs: number;
  /** Bound on the worktree status read and remove (config `engineTimeouts.worktreeRemoveMs`, default 30 s; 0 = none). */
  worktreeRemoveMs?: number;
  /** The hash the folder's policy resolves to at its CURRENT HEAD (spec 7.2). Default: read it through
   *  verify-policy's resolver. `undefined` (HEAD or file unreadable) falls back to the newest saved row. */
  currentPolicyHash?: (folder: string) => string | undefined;
  /** The verification limits the default resolver reads the policy with. */
  verifyCfg?: VerifyCfg;
  /** The observe window an operator's `deployed` tap opens (config incidents.observeDays). Default: DEFAULT_INCIDENTS_CFG. */
  incidentsCfg?: () => { observeDays: number };
}

/** The policy hash at the folder's HEAD, or undefined when HEAD or the file cannot be read or is invalid. */
function headPolicyHash(folder: string, cfg: VerifyCfg): string | undefined {
  const head = headOf(folder);
  if (!head) return undefined;
  const r = resolvePolicy(folder, head, realPolicyGit, cfg);
  return r.kind === "ok" ? r.hash : undefined;
}

/** Items whose `→ todo` is being queued right now: a second tap meanwhile is refused, not doubled. */
const queueing = new Set<number>();

/** A tap's answer. `drop`: the item's row has nothing left to do (snoozed, dismissed, removed, or
 *  already resolved elsewhere) — the frontend takes its buttons away. A refusal keeps them. */
export interface AttentionActionResult {
  ok: boolean;
  text: string;
  drop?: boolean;
}

export async function applyAttentionAction(deps: AttentionActionDeps, id: number, action: AttentionAction, now: number): Promise<AttentionActionResult> {
  const r = await apply(deps, id, action, now);
  return r.ok && action !== "todo" && r.drop === undefined ? { ...r, drop: true } : r;
}

async function apply(deps: AttentionActionDeps, id: number, action: AttentionAction, now: number): Promise<AttentionActionResult> {
  const { ledger } = deps;
  const row = ledger.attentionById(id);
  if (!row) return { ok: false, text: `no attention item #${id}`, drop: true };
  if (row.resolvedAt !== undefined) return { ok: false, text: `#${id} is already resolved`, drop: true };
  // A verification tap only works on the kinds that offer it (one rule set for every surface).
  if ((VERIFY_TAPS.has(action) || W2_TAPS.has(action)) && !attentionActions(row).includes(action)) return { ok: false, text: `${action} does not apply to ${row.kind}` };
  switch (action) {
    case "accept":
    case "reject":
    case "reverify":
      // Contained (ADR-0010): a fault in the queue or the ledger is the tap's answer, never a throw.
      try {
        return await verifyTap(deps, row, action, now);
      } catch (e) {
        faults.report("attention.verifyTap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "golive":
    case "resolve":
    case "deployed":
      try {
        return w2Tap(deps, row, action, now);
      } catch (e) {
        faults.report("attention.w2Tap", e, { id, action });
        return { ok: false, text: `${action} failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "snooze":
      snooze(ledger, id, now + deps.snoozeMs);
      return { ok: true, text: `#${id} snoozed for ${Math.round(deps.snoozeMs / 3_600_000)}h` };
    case "dismiss":
      dismiss(ledger, id, now);
      return { ok: true, text: `#${id} dismissed — it comes back only if it goes away and returns` };
    case "remove":
      try {
        return await removeWorktree(deps, row, now);
      } catch (e) {
        faults.report("attention.removeWorktree", e, { id });
        return { ok: false, text: `remove failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    case "todo":
      // Contained (ADR-0010): a fault in the trace or the queue is the tap's answer, never a throw.
      try {
        return await toTodo(deps, row);
      } catch (e) {
        faults.report("attention.toTodo", e, { id });
        return { ok: false, text: `→ todo failed: ${e instanceof Error ? e.message : String(e)}` };
      }
  }
}

/** Remove a leftover worktree (AC5.4): only a clean one (checked live, not from the scan) whose
 *  branch is pushed or merged, and never one a session runs in. `git worktree remove` without
 *  --force, so git itself refuses anything it would lose. The item resolves. */
async function removeWorktree(deps: AttentionActionDeps, row: AttentionRow, now: number): Promise<AttentionActionResult> {
  const f = worktreeFacts(row);
  if (!f) return { ok: false, text: `#${row.id} is not a leftover worktree` };
  if (!attentionActions(row).includes("remove")) return { ok: false, text: `${f.path}: not pushed or merged, or not clean — → todo instead` };
  // Any session for it, idle too: a resume would land in a folder that no longer exists.
  const session = deps.registry?.findByFolder(f.path);
  if (session) return { ok: false, text: `in use by ${session.name}` };
  const run = deps.exec ?? exec;
  const removeMs = deps.worktreeRemoveMs ?? engineTimeouts().worktreeRemoveMs; // config engineTimeouts.worktreeRemoveMs
  const status = await run(["git", "-C", f.path, "status", "--porcelain", "--ignored", "--untracked-files=normal"], { timeoutMs: removeMs, env: { GIT_OPTIONAL_LOCKS: "0" } });
  if (status.code !== 0) return { ok: false, text: `could not read ${f.path}: ${status.err.trim()}` };
  const lines = status.out.split("\n").filter(Boolean);
  if (lines.some((l) => !l.startsWith("!! "))) return { ok: false, text: `${f.path} has uncommitted changes now — → todo instead` };
  // git deletes ignored files (a .env, local data) without asking: name them, and remove only on a
  // second tap within REMOVE_CONFIRM_MS — consent to exactly what is lost.
  const ignored = lines.map((l) => l.slice(3)).sort();
  const key = `rmconfirm:${row.id}`;
  if (ignored.length) {
    const asked = deps.ledger.getMeta(key)?.value as { at: number; files?: string[] } | undefined;
    // The consent covers exactly the files named: one that appeared since asks again.
    const same = asked?.files !== undefined && asked.files.join("\0") === ignored.join("\0");
    if (!asked || !same || now - asked.at > REMOVE_CONFIRM_MS) {
      deps.ledger.setMeta(key, { at: now, files: ignored }, now);
      const shown = ignored.slice(0, REMOVE_NAMED_MAX).join(", ") + (ignored.length > REMOVE_NAMED_MAX ? ` (+${ignored.length - REMOVE_NAMED_MAX} more)` : "");
      return { ok: false, text: `tap remove again within ${REMOVE_CONFIRM_MS / 60_000} min to also delete the ignored files in ${f.path}: ${shown}` };
    }
  }
  const r = await run(["git", "-C", row.folder, "worktree", "remove", f.path], { timeoutMs: removeMs });
  if (r.code !== 0) return { ok: false, text: `git refused: ${r.err.trim()}` };
  deps.ledger.deleteMeta(key);
  deps.ledger.updateAttention(row.id, { resolvedAt: now });
  return { ok: true, text: `removed worktree ${f.path}` };
}

/** The todo a verification item is about: its `todo` fact, else the id in its `todo:<id>` key. */
function itemTodoId(row: AttentionRow): number | undefined {
  const f = factsOf(row).todo;
  const fromKey = /^todo:(\d+)$/.exec(row.key)?.[1];
  const n = typeof f === "number" ? f : fromKey !== undefined ? Number(fromKey) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** accept / reject / reverify (spec 7.2). `accept` on `policy_changed` accepts the hash in the item's facts
 *  while it is the policy the folder's HEAD resolves to; a hash that is stale or unknown asks for `/verify policy` (which
 *  refreshes the item) and accepts nothing. The todo taps go to the todo queue, which settles the item. */
async function verifyTap(deps: AttentionActionDeps, row: AttentionRow, action: "accept" | "reject" | "reverify", now: number): Promise<AttentionActionResult> {
  const { ledger } = deps;
  if (row.kind === "policy_changed") {
    const hash = factsOf(row).hash;
    // Only the policy the folder's HEAD resolves to NOW can be accepted (spec 7.2): an older card accepts
    // nothing, but a policy seen before that HEAD is back at accepts with a tap. If HEAD cannot be read,
    // the newest saved row stands in.
    const current = (deps.currentPolicyHash ?? ((f: string) => headPolicyHash(f, deps.verifyCfg ?? DEFAULT_VERIFY_CFG)))(row.folder) ?? ledger.newestPolicy(row.folder)?.hash;
    if (typeof hash !== "string" || hash === "" || !ledger.policyByHash(row.folder, hash) || current !== hash) {
      return { ok: false, text: `the policy for ${row.project} changed again — run /verify policy ${row.project} to refresh this item` };
    }
    ledger.transaction(() => {
      ledger.acceptPolicy(row.folder, hash, "operator", now);
      ledger.recordEvent("policy_accepted", { folder: row.folder, data: { folder: row.folder, hash, by: "operator" } });
      ledger.updateAttention(row.id, { resolvedAt: now });
    });
    return { ok: true, text: `accepted the verification policy of ${row.project} (${hash.slice(0, 12)})` };
  }
  const id = itemTodoId(row);
  if (id === undefined) return { ok: false, text: `#${row.id} names no todo` };
  if (!deps.todo) return { ok: false, text: "the todo queue is unavailable — this tap needs it" };
  if (action === "accept") return { ok: true, text: await deps.todo.acceptTodo(id, now) };
  if (action === "reject") return { ok: true, text: await deps.todo.rejectTodo(id, now) };
  const text = await deps.todo.reverify(id, "operator");
  // The verdict settles the item itself; keep the buttons only while it is still open.
  return { ok: true, text, drop: ledger.attentionById(row.id)?.resolvedAt !== undefined };
}

/** golive / resolve / deployed (spec 8.2). `golive` turns the loop's observe override off (which resolves its item);
 *  `resolve` and `deployed` run the incident's operator step: a refusal returns `ok: false` and keeps the buttons. */
function w2Tap(deps: AttentionActionDeps, row: AttentionRow, action: "golive" | "resolve" | "deployed", now: number): AttentionActionResult {
  const { ledger } = deps;
  if (action === "golive") {
    const name = typeof factsOf(row).loop === "string" ? String(factsOf(row).loop) : row.key;
    const loop = effectiveLoops(ledger).find((l) => l.name === name);
    if (!loop) return { ok: false, text: `no loop named ${name}` };
    setLoopObserve({ store: ledger, ledger, now }, loop, false, "operator");
    ledger.updateAttention(row.id, { resolvedAt: now });
    return { ok: true, text: `${name} is live — its next fire acts for real` };
  }
  const inc = incidentOf(ledger, row);
  if (!inc) return { ok: false, text: `#${row.id} names no incident` };
  const cfg = (deps.incidentsCfg ?? (() => DEFAULT_INCIDENTS_CFG))();
  const step = operatorStep(inc, action, { observeDays: cfg.observeDays }, now);
  if ("refusal" in step) return { ok: false, text: step.refusal };
  ledger.transaction(() => {
    ledger.updateIncident(inc.id, step.patch, now);
    ledger.recordEvent(step.event.kind, { folder: inc.folder, at: now, data: step.event.data });
    ledger.updateAttention(row.id, { resolvedAt: now });
  });
  return { ok: true, text: action === "resolve" ? `incident #${inc.id} resolved` : `incident #${inc.id} marked deployed — observed for ${cfg.observeDays} days` };
}

/** The incident an item is about: its `incident` fact, else the id in its `incident:<id>` key. */
function incidentOf(ledger: Ledger, row: AttentionRow): IncidentRow | undefined {
  const f = factsOf(row).incident;
  const fromKey = /^incident:(\d+)$/.exec(row.key)?.[1];
  const n = typeof f === "number" ? f : fromKey !== undefined ? Number(fromKey) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? ledger.incidentById(n) : undefined;
}

/** The cause of a project note: its operator message and that message's thread, when both are known. */
function noteCause(ledger: Ledger, row: AttentionRow): { msgId: number; threadId: number } | undefined {
  if (row.source !== "note" || row.causeMsgId === undefined) return undefined;
  const threadId = ledger.messageById(row.causeMsgId)?.threadId;
  return threadId !== undefined ? { msgId: row.causeMsgId, threadId } : undefined;
}

/** An item's title as its lines show it: a project note also names its sender (ADR-0043). */
/** One bounded Telegram line for an item (ADR-0059): its kind badge (the console's EN catalogue name) and its
 *  plain title, then who sent it when it is a project note. */
export const attentionTitle = (r: AttentionRow, now: number = Date.now()): string => {
  const e = explainAttention(r);
  // A note's sender says why it is there; for the rest, the English reason carries its facts (ages, PR numbers).
  const why = r.fromProject ? "" : whyEn(e, now);
  return `[${badgeLabel(e.badge)}] ${todoTitle(e.plain)}${why ? ` — ${why}` : ""}${r.fromProject ? ` — from ${r.fromProject}` : ""}`;
};

/** An attention todo's size (ADR-0072, spec §9): `sizes.attention[kind]`, else the brief's size; an unknown
 *  kind is big (today's full flow). */
export function attentionSize(kind: string, cfg: SizesCfg): OrderSize {
  return cfg.attention[kind] ?? ATTENTION_BRIEFS[kind]?.size ?? "big";
}

async function toTodo(deps: AttentionActionDeps, row: AttentionRow): Promise<AttentionActionResult> {
  const { ledger } = deps;
  // The linked todo is THE todo unless it failed or was cancelled — even "done": a brief delivered into
  // an open session is done at once while the item is still open. A returning item has no link (reopen).
  const existing = row.todoId !== undefined ? ledger.todoById(row.todoId) : undefined;
  if (existing && existing.status !== "failed" && existing.status !== "cancelled") return { ok: true, text: `already todo #${existing.id} (${existing.status})` };
  // A failed linked todo is re-run as the SAME row, never copied (ADR-0027).
  if (existing?.status === "failed" && deps.todo) return { ok: true, text: deps.todo.retry(existing.id) };
  const launcher = deps.todo?.launcher();
  if (!deps.todo || !launcher || !deps.trace) return { ok: false, text: "the todo queue is unavailable — → todo needs it" };
  const inc = row.source === "incident" ? incidentOf(ledger, row) : undefined;
  if (row.source === "incident" && !inc) return { ok: false, text: `#${row.id} names no incident` };
  const brief = inc ? incidentBrief(inc) : attentionBrief(row);
  if (!brief) return { ok: false, text: `no brief template for ${row.kind}` };
  if (queueing.has(row.id)) return { ok: false, text: `#${row.id} is being queued` };
  queueing.add(row.id);
  try {
    // A project note joins the thread of the operator message it traces to (ADR-0043), so /trace shows
    // the chain from the finding to the fix; anything else gets its own thread (origin attention).
    const cause = noteCause(ledger, row) ?? deps.trace.root({ origin: "attention", title: row.title, project: row.project, folder: row.folder });
    // The todo THIS tap made: a project note joins a thread that may already hold todos (ADR-0043), so
    // never "the thread's first todo" — the one in this folder that was not there before the submit.
    const before = ledger.newestTodoInThread(cause.threadId, row.folder)?.id ?? 0;
    const engineSize = attentionSize(row.kind, launcher.deps.sizes ?? DEFAULT_SIZES_CFG);
    const text = await deps.todo.submit({ project: row.folder, brief, workClass: "interactive", cause, engineSize, ...(inc ? { workKind: "bug" as const, incidentId: inc.id } : {}) }, launcher.deps, launcher.replyChat);
    const made = ledger.newestTodoInThread(cause.threadId, row.folder);
    const todo = made && made.id > before ? made : undefined;
    if (!todo || todo.status === "cancelled") return { ok: false, text }; // refused or held: nothing runs
    ledger.updateAttention(row.id, { todoId: todo.id });
    return { ok: true, text: `queued as todo #${todo.id}` };
  } finally {
    queueing.delete(row.id);
  }
}

const SEVERITY_ICON: Record<AttentionRow["severity"], string> = { high: "🔴", normal: "🟡", low: "⚪" };

/** `/attention [project]`: open items grouped by project (the project with the most severe item
 *  first), severity first inside, at most `maxLines` lines, then the console link. `buttons`: the
 *  items that get one-tap buttons (the first `maxButtons` shown). */
export function renderAttention(
  ledger: Ledger,
  o: { project?: string; now: number; maxLines: number; maxButtons: number; consoleUrl?: string },
): { text: string; buttons: AttentionRow[] } {
  const rows = listOpen(ledger, { project: o.project, now: o.now });
  if (!rows.length) return { text: o.project ? `✓ nothing needs attention in ${o.project}` : "✓ nothing needs attention", buttons: [] };
  const byProject = new Map<string, AttentionRow[]>();
  // Needs-you items first (ADR-0065), each class in listOpen's order (severity, then newest).
  const ranked = [...rows].sort((a, b) => Number(attentionClass(a.kind) !== "needs_you") - Number(attentionClass(b.kind) !== "needs_you"));
  for (const r of ranked) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  const lines = [`⚠ attention: ${rows.length} open${o.project ? ` in ${o.project}` : ""}`];
  const buttons: AttentionRow[] = [];
  let shown = 0;
  for (const [project, items] of byProject) {
    if (lines.length >= o.maxLines) break;
    lines.push(`${project}:`);
    for (const r of items) {
      if (lines.length >= o.maxLines) break;
      // One bounded line per item: a title may hold a long, multi-line question (the brief keeps it all).
      lines.push(`  ${SEVERITY_ICON[r.severity]} #${r.id} ${attentionTitle(r)}${r.todoId !== undefined ? ` → todo #${r.todoId}` : ""}`);
      shown++;
      if (buttons.length < o.maxButtons) buttons.push(r);
    }
  }
  if (shown < rows.length) lines.push(`… +${rows.length - shown} more`);
  if (o.consoleUrl) lines.push(o.consoleUrl);
  return { text: lines.join("\n"), buttons };
}

/** The daily digest (spec §7, AC5.5): per project the count by severity and its top `TOP_HIGH` high
 *  items (each with → todo), at most `maxLines` lines, then the console link; `result` priority (the
 *  Decisions group) only when something is high. Nothing new and nothing high → one line. Counts
 *  cover every open item. `prevIds`: the items open at the last digest. */
export function renderDigest(
  ledger: Ledger,
  o: { now: number; prevIds: number[]; consoleUrl?: string; maxLines: number },
): { text: string; priority: "result" | "progress"; buttons: Array<AttentionRow & { actions: AttentionAction[] }>; ids: number[] } {
  const rows = ledger.allOpenAttention(o.now);
  const ids = rows.map((r) => r.id);
  const prev = new Set(o.prevIds);
  const fresh = rows.filter((r) => !prev.has(r.id)).length;
  // ADR-0065: what needs the operator is classed by kind, never by the producer's severity.
  const needs = (r: AttentionRow): boolean => attentionClass(r.kind) === "needs_you";
  const high = rows.filter(needs).length;
  const priority = high > 0 ? "result" : "progress";
  if (!fresh && !high) return { text: `☀ attention today: ${rows.length} open, nothing new, nothing needs you — /attention`, priority, buttons: [], ids };
  const lines = [`☀ attention today: ${rows.length} open, ${high} need you, ${fresh} new since the last digest`];
  const buttons: Array<AttentionRow & { actions: AttentionAction[] }> = [];
  const byProject = new Map<string, AttentionRow[]>();
  for (const r of rows) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]); // severity first
  let shownProjects = 0;
  for (const [project, items] of byProject) {
    const top = items.filter(needs).slice(0, TOP_HIGH);
    if (lines.length + 1 + top.length > o.maxLines) break; // one bounded message (Telegram: 4096)
    const n = top.length ? items.filter(needs).length : 0;
    const house = items.length - items.filter(needs).length;
    lines.push(`${project}: ${[...(n ? [`${n} need you`] : []), ...(house ? [`${house} housekeeping`] : [])].join(" · ")}`);
    for (const r of top) {
      lines.push(`  ${SEVERITY_ICON[r.severity]} #${r.id} ${attentionTitle(r)}`);
      buttons.push({ ...r, actions: attentionActions(r).filter((a) => a === "todo") });
    }
    shownProjects++;
  }
  if (shownProjects < byProject.size) lines.push(`… +${byProject.size - shownProjects} more projects — /attention`);
  if (o.consoleUrl) lines.push(o.consoleUrl);
  return { text: lines.join("\n"), priority, buttons, ids };
}

/** Needs-you items shown per project in the digest. */
const TOP_HIGH = 3;

export interface DigestDeps {
  ledger: Ledger;
  trace?: Trace;
  /** Cron (server time), config attention.digestAt. */
  digestAt: string;
  consoleUrl?: string;
  /** The digest's line cap (config attention.listLines). */
  maxLines: number;
  /** Post the digest: `result` → the Decisions group, `progress` → the operator's DM. Returns the
   *  posted message, so a reply to it joins the digest's thread. */
  send(text: string, priority: "result" | "progress", buttons: Array<{ id: number; actions: AttentionAction[] }>): Promise<{ chatId: number; messageId: number } | void>;
}

/** The heartbeat's digest step: when `digestAt` is due (once per matching minute — the last send is
 *  kept in meta, so a restart in that minute does not send twice), roots an `attention` thread and
 *  sends the digest. Returns whether it sent. */
export async function runDigest(deps: DigestDeps, now: number): Promise<boolean> {
  const last = deps.ledger.getMeta("digest:last")?.value as { at: number; ids: number[] } | undefined;
  if (!isDue({ kind: "cron", expr: deps.digestAt }, last?.at, now)) return false;
  const d = renderDigest(deps.ledger, { now, prevIds: last?.ids ?? [], consoleUrl: deps.consoleUrl, maxLines: deps.maxLines });
  // Written before the send, so a restart or a retry never sends twice; a failed send loses that
  // day's digest (logged by the heartbeat), and /attention still shows everything.
  deps.ledger.setMeta("digest:last", { at: now, ids: d.ids }, now);
  const cause = deps.trace?.root({ origin: "attention", title: "daily attention digest" });
  const posted = await deps.send(d.text, d.priority, d.buttons.map((b) => ({ id: b.id, actions: b.actions })));
  // The line is filed under the chat it was posted in and bound to its message (like a plan card),
  // so a reply to the digest joins the digest's thread.
  if (deps.trace && cause) {
    const msgId = deps.trace.outbound({ chatId: posted ? posted.chatId : ENGINE_CHAT_ID, text: d.text, cause, kind: "digest" });
    if (posted) deps.trace.bindChannel(msgId, posted.chatId, posted.messageId);
  }
  return true;
}
