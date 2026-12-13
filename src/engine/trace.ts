// The cause seam (ADR-0015): the one module that owns message ids, threads and refs. Frontends call
// inbound() for every operator line, the pipeline calls outbound() for every Neo line, and engine-
// started work calls root(). Thread choice is deterministic (spec §4.1) — no time window, no text
// matching. Thread state is derived by refreshThread() only (spec §5). Contained: nothing here
// throws for an unknown reply target or a pruned thread.
import type { Cause, Ledger, MessageKind, ThreadArtifacts, ThreadOrigin, ThreadRow, ThreadState } from "./ledger";
import type { Priority } from "./priority";
import type { Registry } from "./registry";
import { faults } from "./fault";
import { deriveThreadState } from "./thread-state";
import { applyStale, staleDecisions, type DecisionSettleCfg } from "./decision-settle";
import { todoLabel, todoTitle } from "./todo-title";

export type { Cause };

/** The system chat that owns engine-started roots (no operator chat exists for them). A reserved id of
 *  its own: 0 is the web console, -1 the default, -2 SUB_CHAT, -3 CUSTOMER_CHAT, -5 SIDE_CHAT (ADR-0057). */
export const ENGINE_CHAT_ID = -4;

const TREE_LIMIT = 200;
const EMPTY = { orders: [], todos: [], decisions: [], toolActions: 0 };

/** A thread and what it produced (spec §4.4). `thread` is undefined when its row is gone: retention
 *  pruned it (`pruned: true`), or the message never had a thread. `truncated`: more messages exist than `limit`. */
export interface TraceTree extends ThreadArtifacts {
  thread: ThreadRow | undefined;
  pruned: boolean;
  /** The thread's messages, oldest first, the newest `limit` of them. */
  messages: Array<ReturnType<Ledger["messagesInThread"]>[number]>;
  truncated: boolean;
}

/** The reason a closed thread's open decisions keep (ADR-0038). */
export const THREAD_CLOSE_REASON = "thread closed by the operator";

/** What closing a thread did (ledger.closeThread). */
export type ThreadCloseResult = ReturnType<Ledger["closeThread"]>;

export interface Trace {
  /** An operator line arrives. Picks its thread (§4.1), writes the row, returns its cause. */
  inbound(p: {
    chatId: number; text: string; surface: "telegram" | "web"; channelMsgId?: number;
    replyTo?: { chatId: number; channelMsgId: number };
    /** The web composer opened inside a thread. */
    threadId?: number;
  }): Cause;
  /** A Neo line goes out. Writes the row under `cause` (none: a line nobody caused), returns its id.
   *  `role: "user"` files an operator reply that is not a new message (an approval verdict). */
  outbound(p: {
    chatId: number; text: string; cause?: Cause; kind?: MessageKind; role?: "assistant" | "user";
    /** When the line was written (default: the trace's clock). */
    at?: number;
    project?: string; folder?: string; orderId?: string; priority?: Priority;
  }): number;
  /** The channel posted an outbound row; remember its Telegram id (reply → thread). */
  bindChannel(msgId: number, chatId: number, channelMsgId: number): void;
  /** Engine-started work (loop fire, attention todo, ingress) gets its own root. */
  root(p: { origin: ThreadOrigin; title: string; project?: string; folder?: string }): Cause;
  /** Compact ref: base36 of the id with an 'm' prefix — `m4f2`. Parse accepts `m4f2`, `#m4f2`, `4f2`. */
  ref(msgId: number): string;
  parseRef(s: string): number | undefined;
  /** Everything a message (or its thread) produced, oldest first. Bounded. */
  tree(msgId: number, opts?: { limit?: number }): TraceTree;
  /** Re-derive and store a thread's state from its linked facts. Idempotent; a no-op for a pruned thread. */
  refreshThread(threadId: number): void;
  /** The operator closes a thread (ADR-0038): the ledger's close, an event, then a re-derive. */
  close(threadId: number): ThreadCloseResult;
  /** Hear every thread whose state changed or that a new line joined (the console moves its row live, ADR-0017). Returns the
   *  unsubscribe. A listener that throws is reported; the refresh is never affected. */
  onThreadChange(listener: (c: ThreadChange) => void): () => void;
}

/** One thread state change, as the console's `thread` event carries it. */
export interface ThreadChange {
  id: number;
  state: ThreadState;
  project?: string;
  title: string;
  updatedAt: number;
}

/** The ref a line carries (spec §4.3): acks, a turn's first reply and result-like lines; never progress. */
export function refSuffix(kind: MessageKind, firstOfTurn: boolean, ref: string, mode: "auto" | "off"): string {
  if (mode === "off") return "";
  const show =
    kind === "ack" || kind === "result" || kind === "decision" || kind === "alert" || kind === "digest" || kind === "plan" || kind === "answer" ||
    (kind === "text" && firstOfTurn);
  return show ? ` · \`${ref}\`` : "";
}

/** /trace shows every child up to this many; over it, the head and tail below and a console link (spec §4.4). */
const RENDER_ALL_MAX = 40;
const RENDER_HEAD = 10;
const RENDER_TAIL = 25;

/** The two ledger lines project-notes writes for a question: its send and its answer (ADR-0050). */
const SENT_NOTE_LINE = /^note #(\d+) → /;
const ANSWERED_LINE = /^↩ .+ answered note #(\d+) in (\d+)s$/;

/** Where the console serves a thread's full tree (GET /api/trace/:ref), under the configured base URL. */
export function traceUrl(consoleUrl: string, ref: string): string {
  return `${consoleUrl.replace(/\/+$/, "")}/api/trace/${ref}`;
}

/**
 * A thread tree as /trace text (spec §4.4): the root line, its state and project, then every child
 * (messages, orders, todos, decisions) in time order with its ref, kind and status. Over 40 children
 * it shows the first 10, "… N more …", the last 25 and a link to the console. A pruned thread says so
 * and lists what still exists. Pure.
 */
export function renderTrace(tree: TraceTree, ref: (id: number) => string, opts: { consoleUrl?: string } = {}): string {
  const rootId = tree.thread?.id;
  // A question and its answer are two lines in the ledger ("note #N → x: title", "↩ x answered note #N in 42s");
  // /trace shows them as one: "note #N question → answered 42s" (ADR-0050).
  const answered = new Map<number, string>();
  const sentIds = new Set<number>();
  for (const m of tree.messages) {
    const sent = SENT_NOTE_LINE.exec(m.content);
    if (sent) sentIds.add(Number(sent[1]));
  }
  for (const m of tree.messages) {
    const a = ANSWERED_LINE.exec(m.content);
    if (a && sentIds.has(Number(a[1]))) answered.set(Number(a[1]), a[2]!);
  }
  const children: Array<{ at: number; line: string }> = [
    ...tree.messages
      .filter((m) => {
        if (m.id === rootId) return false;
        const a = ANSWERED_LINE.exec(m.content);
        return !(a && answered.has(Number(a[1]))); // folded into its send line; an orphan answer stays
      })
      .map((m) => {
        const sent = SENT_NOTE_LINE.exec(m.content);
        const secs = sent ? answered.get(Number(sent[1])) : undefined;
        const text = sent && secs !== undefined ? `note #${sent[1]} question → answered ${secs}s` : todoTitle(m.content);
        return { at: m.at, line: `${ref(m.id)} · ${m.kind} · ${m.role === "user" ? "you: " : ""}${text}` };
      }),
    ...tree.orders.map((o) => ({ at: o.createdAt, line: `${o.id.slice(0, 8)} · order · ${o.status ?? "running"} · ${o.folder}` })),
    ...tree.todos.map((t) => ({ at: t.createdAt, line: `#${t.id} · todo · ${t.status} · ${todoLabel(t)}` })),
    ...tree.decisions.map((d) => ({ at: d.createdAt, line: `${d.id.slice(0, 8)} · ${d.kind} · ${d.status} · ${todoTitle(d.question)}` })),
  ].sort((a, b) => a.at - b.at); // stable: equal times keep their kind order

  const head = tree.thread
    ? [`🧵 ${ref(tree.thread.id)} · ${tree.thread.title}`, `${tree.thread.state} · ${tree.thread.project ?? "no project"} · ${tree.thread.origin}`]
    : [tree.pruned ? "🧵 thread pruned — what still exists:" : "🧵 no thread"];
  const body =
    children.length <= RENDER_ALL_MAX
      ? children.map((c) => c.line)
      : [
          ...children.slice(0, RENDER_HEAD).map((c) => c.line),
          `… ${children.length - RENDER_HEAD - RENDER_TAIL} more …`,
          ...children.slice(-RENDER_TAIL).map((c) => c.line),
        ];
  if (tree.pruned && children.length === 0) body.push("(nothing left)");
  const tail: string[] = [];
  if (tree.toolActions > 0) tail.push(`tool actions: ${tree.toolActions}`);
  if (tree.truncated) tail.push("(only the newest messages are listed)");
  if (tree.thread && (children.length > RENDER_ALL_MAX || tree.truncated)) tail.push(`full thread: ${traceUrl(opts.consoleUrl ?? "", ref(tree.thread.id))}`);
  return [...head, ...body, ...tail].join("\n");
}

/** A message's compact ref: base36 of its id with an `m` prefix (`m4f2`) — the one encoding. */
export const msgRef = (msgId: number): string => `m${msgId.toString(36)}`;

export function createTrace(deps: {
  ledger: Ledger;
  registry: Registry;
  now?: () => number;
  /** The company's folder: its own lines never name a thread's project (spec §3.2). */
  companyFolder?: string;
  /** Config `decisionSettle.enabled` (ADR-0038), read live: supersede a thread's stale decisions
   *  before deriving its state. Default on. */
  settleDecisions?: boolean | (() => boolean);
  /** Config `decisionSettle` (ADR-0053), read live: expiry days and the keep patterns. Absent → no
   *  expiry (the ADR-0038 rules only). */
  settleCfg?: () => DecisionSettleCfg | undefined;
}): Trace {
  const { ledger, registry } = deps;
  const now = deps.now ?? Date.now;
  /** Threads being re-derived now: a decision the settle closes must not re-enter its own refresh. */
  const refreshing = new Set<number>();

  /** `touchedAt`: a line just joined the thread — tell the listeners even when the state holds, so
   *  the console moves the row to the top. */
  function refreshThread(threadId: number, touchedAt?: number): void {
    if (refreshing.has(threadId)) return; // the outer refresh derives after its settle
    refreshing.add(threadId);
    try {
      derive(threadId, touchedAt);
    } finally {
      refreshing.delete(threadId);
    }
  }
  // Every decision that closes, by any path, re-derives its thread (ADR-0053).
  ledger.onDecisionClosed((e) => {
    if (e.threadId !== undefined) refreshThread(e.threadId);
  });
  function derive(threadId: number, touchedAt?: number): void {
    const thread = ledger.threadById(threadId);
    if (!thread) return; // pruned: artifacts keep the ids, nothing to update
    if (settleOn()) settle(threadId);
    const facts = ledger.threadFacts(threadId);
    // A session works this thread while a cause of the thread is delivered to it and not yet answered.
    const inThread = registry.list().filter((s) => registry.pendingCauses(s.id).some((c) => c.threadId === threadId));
    const state = deriveThreadState({
      openDecisions: facts.openDecisions,
      // Only a running session can be waiting on an approval (ADR-0038).
      pendingApprovals: inThread.filter((s) => s.status === "running" && s.blockedOn?.kind === "approval").length,
      // A todo that is ready but waits for the operator's check (ADR-0085) is theirs to move, not work.
      awaitingAcceptance: ledger.listTodos({ statuses: ["awaiting-acceptance"] }).filter((t) => t.cause?.threadId === threadId).length,
      activeWork: facts.activeTodos + inThread.length,
      lastEnd: facts.lastEnd,
      closedByOperator: facts.closedByOperator,
    });
    let at: number;
    if (state !== thread.state) {
      at = now();
      ledger.setThreadState(threadId, state, at);
    } else if (touchedAt !== undefined) at = thread.updatedAt;
    else return;
    const change: ThreadChange = { id: threadId, state, ...(thread.project !== undefined ? { project: thread.project } : {}), title: thread.title, updatedAt: at };
    for (const l of threadListeners) faults.guard("trace.threadListener", () => l(change), { threadId });
  }
  const threadListeners = new Set<(c: ThreadChange) => void>();
  const settleOn = (): boolean => {
    const v = deps.settleDecisions;
    return typeof v === "function" ? v() : v !== false;
  };
  /** Close the thread's decisions that no longer need an answer (ADR-0038, ADR-0053). Best-effort: a
   *  fault costs the settle, never the state derive. */
  function settle(threadId: number): void {
    faults.guard("trace.settleDecisions", () => {
      const f = ledger.decisionSettleFacts(threadId);
      if (f.open.length === 0) return;
      const cfg = deps.settleCfg?.();
      const at = now();
      const stale = staleDecisions(f, cfg ? { now: at, expireAfterDays: cfg.expireAfterDays, keepPatterns: cfg.keepPatterns } : {});
      applyStale(ledger, stale, at);
      if (stale.length) ledger.recordEvent("decisions_superseded", { data: { threadId, decisions: stale } });
    }, { threadId });
  }

  function newThread(rootMsgId: number, origin: ThreadOrigin, title: string, at: number, project?: string, folder?: string): void {
    ledger.setMessageThread(rootMsgId, rootMsgId);
    ledger.insertThread({ id: rootMsgId, origin, title, state: "done", createdAt: at, project, folder });
  }

  /** A line joined a thread: mark it the newest and re-derive the state. Best-effort (ADR-0010): the
   *  line is already written, so a fault here is reported, never thrown at the operator's line. */
  function bookkeep(component: string, line: Cause, at: number, learn?: { project: string; folder: string }): void {
    faults.guard(component, () => {
      ledger.touchThread(line.threadId, line.msgId, at, learn);
      refreshThread(line.threadId, at);
    }, { msgId: line.msgId, threadId: line.threadId });
  }

  /** Rule 1: the thread (and message) a Telegram reply target belongs to, if we know it. */
  function replyTarget(r: { chatId: number; channelMsgId: number }): { threadId: number; msgId?: number } | undefined {
    const m = ledger.messageByChannel(r.chatId, r.channelMsgId);
    if (m?.threadId !== undefined) return { threadId: m.threadId, msgId: m.id };
    const c = ledger.routeCause(r.chatId, r.channelMsgId);
    return c ? { threadId: c.threadId, msgId: c.msgId } : undefined;
  }

  return {
    inbound(p) {
      const at = now();
      const target = (p.replyTo && replyTarget(p.replyTo)) || undefined;
      const web = p.threadId !== undefined && ledger.threadById(p.threadId) ? p.threadId : undefined;
      const joined = target && ledger.threadById(target.threadId) ? target : web !== undefined ? { threadId: web } : undefined;
      // The row and (for a new thread) its thread land together: a crash never leaves a message
      // pointing at a thread that does not exist. This part is the must-have — a throw here is the caller's.
      const cause = ledger.transaction((): Cause => {
        const msgId = ledger.insertMessage({
          chatId: p.chatId, role: "user", content: p.text, at, surface: p.surface, channelMsgId: p.channelMsgId, kind: "text",
          threadId: joined?.threadId, causeId: joined && "msgId" in joined ? joined.msgId : undefined,
        });
        if (joined) {
          ledger.reopenThread(joined.threadId); // the operator wrote again: a closed thread is open again (ADR-0038)
          return { msgId, threadId: joined.threadId };
        }
        newThread(msgId, "operator", todoTitle(p.text), at);
        return { msgId, threadId: msgId };
      });
      bookkeep("trace.inbound", cause, at);
      return cause;
    },
    outbound(p) {
      const at = p.at ?? now();
      const msgId = ledger.insertMessage({
        chatId: p.chatId, role: p.role ?? "assistant", content: p.text, at, surface: "engine", kind: p.kind ?? "text",
        threadId: p.cause?.threadId, causeId: p.cause?.msgId,
        project: p.project, folder: p.folder, orderId: p.orderId, priority: p.priority,
      });
      // A line that worked in a project (not the company) teaches its thread that project, once.
      const learn = p.project && p.folder && p.folder !== deps.companyFolder ? { project: p.project, folder: p.folder } : undefined;
      if (p.cause) bookkeep("trace.outbound", { msgId, threadId: p.cause.threadId }, at, learn);
      return msgId;
    },
    bindChannel(msgId, chatId, channelMsgId) {
      ledger.setChannelMsg(msgId, chatId, channelMsgId);
    },
    root(p) {
      const at = now();
      const msgId = ledger.transaction(() => {
        const id = ledger.insertMessage({
          chatId: ENGINE_CHAT_ID, role: "assistant", content: p.title, at, surface: "engine", kind: "notice",
          project: p.project, folder: p.folder,
        });
        newThread(id, p.origin, todoTitle(p.title), at, p.project, p.folder);
        return id;
      });
      bookkeep("trace.root", { msgId, threadId: msgId }, at);
      return { msgId, threadId: msgId };
    },
    ref: msgRef,
    parseRef(s) {
      const m = /^(#?m|#)?([0-9a-z]+)$/.exec(s.trim().toLowerCase());
      if (!m) return undefined;
      // A bare word ("hello") is not a ref: without an m/# marker it must hold a digit.
      if (!m[1] && !/\d/.test(m[2]!)) return undefined;
      const n = parseInt(m[2]!, 36);
      return Number.isSafeInteger(n) && n > 0 ? n : undefined;
    },
    tree(msgId, opts) {
      const limit = opts?.limit ?? TREE_LIMIT;
      const threadId = ledger.messageById(msgId)?.threadId;
      if (threadId === undefined) return { thread: undefined, pruned: false, messages: [], truncated: false, ...EMPTY };
      const thread = ledger.threadById(threadId);
      // The newest page, shown oldest first; one extra row tells us whether more exist.
      const page = ledger.messagesInThread(threadId, { limit: limit + 1 });
      return {
        thread,
        pruned: thread === undefined,
        messages: page.slice(0, limit).reverse(),
        truncated: page.length > limit,
        ...ledger.threadArtifacts(threadId, limit),
      };
    },
    refreshThread: (threadId) => refreshThread(threadId),
    close(threadId) {
      const r = ledger.closeThread(threadId, THREAD_CLOSE_REASON, now());
      if (r.closed) {
        ledger.recordEvent("thread_closed", { data: { threadId, decisions: r.decisions, todosCancelled: r.todosCancelled, stillActive: r.stillActive } });
        refreshThread(threadId);
      }
      return r;
    },
    onThreadChange(listener) {
      threadListeners.add(listener);
      return () => void threadListeners.delete(listener);
    },
  };
}
