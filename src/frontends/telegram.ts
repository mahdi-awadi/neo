// The channel you talk to projects through. Thin grammy glue over the engine pipeline:
// it translates Telegram updates into handleOrder() calls and renders escalations as
// Allow/Deny inline buttons. All the logic lives in engine/pipeline.ts (tested); this
// file is I/O wiring, verified at the daemon e2e step.
import { DEFAULT_TOOL_CONTROL_CFG, parseToolCallback, type ToolNotices } from "../engine/tool-control";
import type { ProjectNotes } from "../engine/project-notes";
import type { Catalogue } from "../engine/tools-catalogue";
import type { TaskHistory } from "../engine/history/index";
import type { VerifyHub } from "../engine/verify-hub";
import type { ConsultRunner } from "../engine/project-notes";
import { forgetReply } from "../engine/history/operator";
import { randomBytes } from "node:crypto";
import { currentAttentionStamp } from "../engine/card-actions";
import { attentionDepsFrom, isAttentionAction, attentionLabel, type AttentionAction, type PrWiring } from "../engine/attention-actions";
import { DEFAULT_ATTENTION_CFG } from "../engine/producers/engine";
import { Api, Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import type { ApiClientOptions } from "grammy";
import type { MessageEntity, UserFromGetMe } from "grammy/types";
import { basename } from "node:path";
import { saveInbound, withAttachments } from "../engine/files";
import { DEFAULT_CARDS_CFG, DEFAULT_TRACE, type NeoConfig } from "../config";
import type { Ledger, DecisionRow } from "../engine/ledger";
import type { Registry } from "../engine/registry";
import type { Meter } from "../engine/budget";
import type { AdminStore } from "../engine/admin";
import type { UsageMeter } from "../engine/usage";
import type { TrustStore } from "../engine/trust";
import type { Inbox } from "../engine/inbox";
import type { TodoQueue } from "../engine/todo-queue";
import { createRegistry } from "../engine/registry";
import { createMeter } from "../engine/budget";
import { openTrustStore } from "../engine/trust";
import { handleMessage, dispatchDepsFrom } from "../engine/pipeline";
import { ledgerIndexStore, sharedCodebaseMemoryIndexer } from "../engine/codebase-memory";
import { createMessageRoutes, type MessageRoutes } from "../engine/message-routes";
import type { DispatchDeps } from "../engine/dispatch";
import { routeReply } from "../engine/reply-routing";
import { createCardActions, type ActionResult, type CardActions, type DecisionAnswer } from "../engine/card-actions";
import { answerLine, resultLine, resultText, translator } from "../engine/card-text";
import { WEB_CHAT } from "../engine/chats";
import EN from "./web/locales/en/console.json";
import { handleDeployTap, type TelegramDeployCards } from "../engine/deploy-taps";
import type { DeployFrontendDeps } from "../engine/deploy-boot";
import type { DeployRunner } from "../engine/deploy-runner";
import type { EfficiencyWiring } from "../engine/efficiency-boot";
import { applyMemoryForget, handleCommand, selectProject, killProject, telegramCommands, type CommandDeps, type MemoryForgetCard, type CommandResult, type SelectableProject, type TelegramCommand } from "../engine/commands";
import { handleLoop, listLoops, matchLoop, launchLoop, operatorLoopShouldStop } from "../engine/loops";
import { renderInboxItem, type InboxListEntry } from "../engine/inbox-actions";
import { createCardInbox } from "../engine/card-inbox";
import { attentionRowsNow } from "../engine/card-rows";
import { customerLauncher, type IngressDeps } from "../engine/ingress";
import { deliverChunked, projectHashtag } from "../engine/format";
import { createFloodGate, isToolStepLine, type FloodGate } from "./telegram-flood";
import { handleToolCardTap } from "./telegram-tool-cards";
import { knownIds, type CardChange, type LineIds, type OperatorBus, type OperatorSink } from "../engine/operator-bus";
import { refSuffix, type Cause, type Trace } from "../engine/trace";
import type { ReplyMeta } from "../engine/pipeline";
import { surfaceFor, routeChat, priorityBadge, accentPrefix, type Priority } from "../engine/priority";
import { createAnswerPins, readAnswersCfg, type PinPort } from "../engine/answer-pins";
import { quietHolder } from "../engine/quiet-hours";
import { createEscalationDesk, type EscalationDesk, type EscalationDeskDeps } from "../engine/escalation";
import { DEFAULT_GOVERNOR_CFG } from "../engine/governor";
import type { ApiCooldown } from "../engine/api-retry";
import { faults } from "../engine/fault";
import { isPlanAction, planActions, planDepsFrom, PLAN_LABELS, planState, type EditPlanCard, type PlanAction, type PlanState, type PostPlan } from "../engine/plans";
import type { PlanStatus } from "../engine/ledger";
import { answerable, hasOwnCardEditor, isEscalationRow } from "../engine/decision-settle";
import type { ApiWaits } from "../engine/api-wait";
import {
  keyboardRows,
  parseDecisionCallback,
  emptySelection,
  applyTap,
  isComplete,
  needsSubmit,
  decisionBody,
  type StructuredAsk,
  type Selection,
  type DecisionTap,
} from "../engine/structured-question";

/** Telegram's limit for the toast that answers a button tap (answerCallbackQuery text). */
const TAP_TOAST_MAX = 200;
/** Forget buttons (ADR-0067) waiting for their tap; the oldest goes when there are more. */
const FORGET_PENDING_MAX = 50;

/** Prefix for every project-attributed outbound line: a clickable Telegram hashtag
 *  (#waselni, #eticket_v3, ...) so tapping it filters the chat to that project. Kept as plain
 *  text — never wrapped in <code>/<pre> — so Telegram auto-links it under parse_mode HTML too. */
export function projectTagPrefix(project?: string): string {
  return project ? `${projectHashtag(project)} ` : "";
}

/** Telegram's hard cap on one message's text. */
const TELEGRAM_TEXT_MAX = 4096;

/** The first `n` UTF-16 units of `text`, cut on a code-point boundary: a lone high surrogate (half an
 *  emoji) renders as a broken character, so it is dropped. The ONE surrogate-safe cut for every card. */
function cutAtCodePoint(text: string, n: number): string {
  const end = n > 0 && text.length > n && /[\uD800-\uDBFF]/.test(text[n - 1] ?? "") ? n - 1 : n;
  return text.slice(0, Math.max(0, end));
}

/** One card's text within Telegram's 4096 limit (an over-long send fails with "message is too long"
 *  and the card is lost). `head` (badge, title, project/tool line) stays whole; `body` (the long
 *  tool input or message) is cut on a code-point boundary and a note says how much was cut. The full
 *  text stays in the console. `tail` (the answer line of a closed card) is kept whole after the cut text, inside the
 *  limit. Offsets are UTF-16 units, as Telegram counts them. Pure. */
export function fitCardText(head: string, body: string, opts: { max?: number; tail?: string } = {}): string {
  const tail = opts.tail ?? "";
  const max = (opts.max ?? TELEGRAM_TEXT_MAX) - tail.length;
  const full = head + body;
  if (full.length <= max) return full + tail;
  // Reserve room for the note at its widest (the count has at most as many digits as the full length).
  const note = (n: number) => `… (${n} chars cut — full text in the console)`;
  const kept = cutAtCodePoint(full, max - note(full.length).length);
  return kept + note(full.length - kept.length) + tail;
}

/** An inbox item view (header lines, a blank line, then the message): the header stays whole. */
function fitInboxView(text: string): string {
  const at = text.indexOf("\n\n");
  return at < 0 ? fitCardText("", text) : fitCardText(text.slice(0, at + 2), text.slice(at + 2));
}

/** The Decisions-group card (plain text): badge, #project tag, the decision — the whole body
 *  (`decisionBody`: context, numbered options with their explanations, the recommendation) when the
 *  decision carries a spec (ADR-0049), else the bare question — then, when the decision has a thread
 *  and refs are on, its thread's ref (spec §4.3) as a code entity (tap to copy). Kept within
 *  Telegram's 4096-character limit. Offsets are UTF-16 units, as Telegram counts them. Pure. */
export function decisionCard(
  rec: { project?: string; ref?: string },
  question: string,
  mode: "auto" | "off",
  spec?: StructuredAsk,
  /** The answer line of a closed card: kept whole after the card, inside the limit. */
  tail = "",
): { text: string; entities?: MessageEntity[] } {
  const showRef = !!rec.ref && !!refSuffix("decision", false, rec.ref, mode);
  const suffix = showRef ? ` · ${rec.ref}` : "";
  const full = `${priorityBadge("decision")} ${projectTagPrefix(rec.project)}${spec ? decisionBody(spec) : question}`;
  const room = TELEGRAM_TEXT_MAX - suffix.length - tail.length;
  const body = full.length > room ? `${cutAtCodePoint(full, room - 1)}…` : full;
  if (!showRef) return { text: body + tail };
  const card = body + suffix;
  return { text: card + tail, entities: [{ type: "code", offset: card.length - rec.ref!.length, length: rec.ref!.length }] };
}

/** The full first-chunk prefix for an outbound line: the priority's single colored accent (🟢/🔴/…
 *  from the central style map, empty for the silent `progress` firehose) then the clickable #project
 *  tag. This is the ONE place styling + attribution compose, so every Telegram outbound line reads
 *  consistently (Feature 2). Both parts stay plain text (outside any code entity) so Telegram renders
 *  the emoji and auto-links the hashtag under parse_mode HTML. */
export function outboundTag(project?: string, priority?: Priority): string {
  return `${accentPrefix(priority)}${projectTagPrefix(project)}`;
}

/** Build the Telegram operator sink (pure — no Bot instance, so it's unit-testable). Lines mirrored
 *  from the OTHER surface (the web console) render in the admin's DM: a `reply` as project-tagged
 *  worker output, an `echo` as the operator's own web-typed message, a `notice` as display-only
 *  chrome (e.g. an approval pending on the web). Output-only — it never re-enters the pipeline, so a
 *  mirrored line can't become an order (see operator-bus.ts). No admin claimed yet → no-op. */
export function makeTelegramSink(deps: {
  adminId: () => number | undefined;
  /** The unmuted "Decisions" chat (cfg.decisionsChatId). A DECISION/ALERT reply routes here; a
   *  PROGRESS/DONE reply stays in the admin DM (the muted firehose). Unset/undefined → decisions
   *  degrade safely to the DM. Optional so tests/older call sites that don't split surfaces work. */
  decisionsChatId?: () => number | undefined;
  /** `ids`: the mirrored line's recorded message and thread (ADR-0015), when traced. */
  reply: (chatId: number, text: string, project?: string, priority?: Priority, ids?: LineIds) => void;
  plain: (chatId: number, text: string) => void;
  /** Draws a card change (ADR-0102): the posted card follows the answer. Absent: a card line is dropped, never said as text. */
  card?: (change: CardChange) => void;
}): OperatorSink {
  return {
    id: "telegram",
    deliver: (line) => {
      // A card change (ADR-0102) is drawn by the card editor, never said as a line.
      if (line.kind === "card") return deps.card?.(line.change);
      const dm = deps.adminId();
      if (dm === undefined) return; // nowhere to deliver — no operator has claimed admin yet
      if (line.kind === "reply") {
        // Two-surface routing: DECISION/ALERT → the notified Decisions chat (fall back to the DM
        // when it isn't configured); PROGRESS/DONE → the muted DM firehose. Deterministic (surfaceFor).
        const target = surfaceFor(line.priority ?? "progress") === "decisions" ? (deps.decisionsChatId?.() ?? dm) : dm;
        deps.reply(target, line.text, line.project, line.priority, { msgId: line.msgId, threadId: line.threadId, answerTo: line.answerTo });
      } else if (line.kind === "echo") deps.plain(dm, `🌐 you (web): ${line.text}`);
      else deps.plain(dm, line.text);
    },
  };
}

/** The parts of a Telegram message the trace reads: its id and the message it replies to. */
type TracedMessage = { message_id: number; from?: { id: number }; reply_to_message?: { message_id: number; chat?: { id: number } } };

async function downloadTelegramFile(token: string, filePath: string): Promise<Uint8Array> {
  const r = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  return new Uint8Array(await r.arrayBuffer());
}

// One flood gate per process: the bot (startTelegram) and the loop scheduler's raw sends
// (sendOperatorLine) share a token, so they must share Telegram's rate-limit state too.
// startTelegram replaces it with one built from config that can post the "not delivered" notice.
let floodGate: FloodGate = createFloodGate({ maxWaitMs: 30_000 });

/** Put a Bot API client behind the shared flood gate (read at call time, so a client made before
 *  startTelegram swaps the gate still shares it). The bot and the daemon's own operator lines (loop
 *  output, alerts) both go through it, so no send bypasses Telegram's rate-limit state. */
export function installFloodGate(api: Api): Api {
  api.config.use((prev, method, payload, signal) =>
    floodGate.run(method, (payload as { chat_id?: number | string } | undefined)?.chat_id, () => prev(method, payload, signal)),
  );
  return api;
}

/** A Bot API client for engine-side sends (alerts, scheduled-loop lines), behind the flood gate. */
export function createOperatorApi(token: string): Api {
  return installFloodGate(new Api(token));
}

/** Send worker output as formatted HTML (bold/code/bullets), falling back to plain text if
 *  Telegram rejects the markup. `project` tags which project the line came from. Returns the sent
 *  message id (so the caller can route a later reply back to the right session), or undefined if
 *  the send failed. Worker output is sent as plain messages — NOT quote-replies to the operator's
 *  order — so a streamed run doesn't show every line threaded under one old message.
 *  This and sendOperatorLine are the only Telegram egress for worker output, so the tool-step
 *  filter lives here once: a "🔧 Tool: …" / "↳ …" line is dropped unless `toolSteps` (config
 *  `telegramToolSteps`) opts in. The web console and the ledger still get every line. */
export async function sendFormatted(
  bot: { api: Pick<Bot["api"], "sendMessage"> },
  chatId: number,
  text: string,
  opts: { project?: string; priority?: Priority; toolSteps?: boolean } = {},
): Promise<number | undefined> {
  const { project, priority } = opts;
  if (!opts.toolSteps && isToolStepLine(text)) return undefined;
  // Feature 2: the first chunk leads with the priority's single colored accent, then the #project
  // tag. progress (the default) is silent, so streamed worker output reads exactly as it did before.
  const tag = outboundTag(project, priority);
  // Chunk long output: Telegram rejects any single message over 4096 chars, so a long/table-heavy
  // report must be split into multiple rich messages (never dropped). deliverChunked builds each
  // body (rich HTML, or plain hard-split fallback); we just send whatever body it hands us.
  return deliverChunked(
    async (body, html) => {
      try {
        const m = await bot.api.sendMessage(chatId, body, html ? { parse_mode: "HTML" } : {});
        return { ok: true, id: m.message_id };
      } catch {
        return { ok: false };
      }
    },
    text,
    tag,
  );
}

/** Post a single line to the operator's chat over the raw Bot API (no grammy Bot instance needed),
 *  project-tagged + HTML-formatted with a plain-text fallback — the same #project style as streamed
 *  worker/dispatch output. Used by the daemon's loop scheduler so scheduled-loop worker output
 *  reaches the operator's Telegram channel, not just daemon stdout. A dropped line never throws.
 *  Tool-step lines are dropped unless `toolSteps` opts in (see sendFormatted); the loop mirror
 *  still sends them to the web console. */
export async function sendOperatorLine(
  api: Pick<Api, "sendMessage">,
  chatId: number,
  text: string,
  project?: string,
  opts: { toolSteps?: boolean } = {},
): Promise<void> {
  if (!opts.toolSteps && isToolStepLine(text)) return;
  const tag = projectTagPrefix(project);
  // Chunk long output so a >4096-char line/report is split into multiple messages instead of being
  // rejected+dropped by Telegram. deliverChunked handles rich-HTML-then-plain fallback per chunk.
  await deliverChunked(
    async (body, html) => {
      try {
        await api.sendMessage(chatId, body, html ? { parse_mode: "HTML" } : {});
        return { ok: true };
      } catch {
        return { ok: false }; // a dropped loop line must never crash the daemon (the flood gate logged it)
      }
    },
    text,
    tag,
  );
}

/** Build the bot with every handler wired, without polling (tests drive it through `handleUpdate`).
 *  `startTelegram` is this plus the command menu and long polling. */
export function createTelegramBot(
  cfg: NeoConfig,
  ledger: Ledger,
  admin: AdminStore,
  registry: Registry = createRegistry(),
  meter: Meter = createMeter({
    windowBudgetUsd: cfg.budgetWindowUsd,
    reservePct: cfg.subscriptionInteractiveReservePct,
    windowMs: cfg.budgetWindowMs,
  }),
  trust: TrustStore,
  usage?: UsageMeter,
  inbox?: Inbox,
  gatewaySendUrl?: string,
  /** Engine-control hooks (daemon-injected): the reload drain gate, the /reload trigger, and the
   *  shared API-throttle gate that holds background work while Anthropic is rate-limiting us. */
  /** `postPlan`: the daemon's one plan poster (ADR-0019) — every run this bot starts sends its plans through it. */
  reload?: { desk?: EscalationDesk; cards?: CardActions; lifecycle?: { draining(): boolean }; requestReload?: () => void; requestReloadWhenIdle?: () => string[]; cooldown?: ApiCooldown; apiWaits?: ApiWaits; todo?: TodoQueue; admission?:import("../engine/queue-main-workspace").QueueMainWorkspace; updates?: CommandDeps["updates"]; gated?: CommandDeps["gated"]; deployGap?: CommandDeps["deployGap"]; trace?: Trace; postPlan?: PostPlan; editPlan?: EditPlanCard; neoFolder?: string; gitRead?: CommandDeps["gitRead"]; notes?: ProjectNotes; tools?: Catalogue; toolNotices?: ToolNotices; history?: TaskHistory; memory?: CommandDeps["memory"]; verify?: VerifyHub; consult?: ConsultRunner; pr?: PrWiring; efficiency?: EfficiencyWiring; deploy?: { runner: Pick<DeployRunner, "answer">; cards?: Pick<TelegramDeployCards, "heal"> }; deployFront?: DeployFrontendDeps; deployTools?: import("../engine/pipeline").PipelineDeps["deploy"] },
  /** Operator-channel broadcast bus — mirror this surface to the web console and vice-versa. */
  bus?: OperatorBus,
  opts: { botInfo?: UserFromGetMe; client?: ApiClientOptions } = {},
): Bot {
  const bot = new Bot(cfg.telegramToken, { botInfo: opts.botInfo, client: opts.client });
  // Every Bot API call goes through the flood gate: failed sends are logged (never silently
  // swallowed again), a long 429 holds that chat instead of extending the ban, and when it lifts
  // the operator is told how many messages they missed.
  floodGate = createFloodGate({
    maxWaitMs: cfg.telegramFloodMaxWaitMs,
    planEditRetryMs: cfg.telegramPlanEditRetryMs,
    onRecovered: (chatId, dropped) =>
      faults.contain("telegram.send", () =>
        bot.api.sendMessage(
          chatId,
          `⚠️ Telegram rate-limited Neo in this chat — ${dropped} message(s) were not delivered.` +
            (cfg.publicUrl ? ` The full log is in the web console: ${cfg.publicUrl}` : " The full log is in the web console."),
        ),
      ),
  });
  installFloodGate(bot.api);
  // A failed update is one unit of work (ADR-0010): the error boundary reports it and polling goes
  // on. bot.catch is the backstop for anything outside it — grammy's default handler stops polling.
  const reportUpdate = (err: { error: unknown; ctx: Context }) =>
    faults.report("telegram.update", err.error, { updateId: err.ctx.update.update_id, chatId: err.ctx.chat?.id });
  bot.catch(reportUpdate);
  const on = bot.errorBoundary(reportUpdate);
  // A send nobody awaits: its failure (already logged by the flood gate) is reported, never an
  // unhandled rejection.
  const say = (chatId: number, text: string, extra?: Parameters<Bot["api"]["sendMessage"]>[2]): void =>
    faults.contain("telegram.send", () => bot.api.sendMessage(chatId, text, extra), { chatId });
  const allow = new Set(cfg.telegramAllowFrom);
  // Every waiting approval lives in the escalation desk (ADR-0102). The daemon builds one desk for both
  // surfaces; a bot started without it (tests) gets its own, which shows the card on Telegram only.
  const desk: EscalationDesk =
    reload?.desk ??
    createEscalationDesk({
      ledger,
      post: createEscalationPoster(bot.api, () => cfg.decisionsChatId ?? admin.adminId()),
      consoleLive: () => false,
      announce: (change) => bus?.mirror("engine", { kind: "card", change }),
    });
  // The one action path (ADR-0102): every escalation and decision press is a `cards.apply`. The daemon builds one for
  // both surfaces; a bot started without it (tests) gets its own. Telegram runs a resumed project on its chats.
  const cards: CardActions =
    reload?.cards ??
    createCardActions({
      ledger, registry, desk, ...(bus ? { bus } : {}), ...(reload?.trace ? { trace: reload.trace } : {}),
      answers: { worker: cfg.providers.ownWork, ...(reload?.todo ? { todo: reload.todo } : {}), ...(reload?.pr?.engine ? { engine: reload.pr.engine } : {}) },
      plans: () => planDeps(),
      attention: () => attentionDepsFrom({ ledger, registry, todo: reload?.todo, trace, cfg, ...(reload?.pr ? { pr: reload.pr } : {}), ...(reload?.deployFront?.attention ? { deploy: reload.deployFront.attention } : {}) }),
      tools: () => ({ registry, ledger, cfg: cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG }),
      ...(inbox
        ? {
            inbox: createCardInbox({
              inbox,
              briefDeps: (actor) => briefDeps(actor.chatId ?? 0),
              ...(gatewaySendUrl && cfg.agentIngressSecret ? { gateway: { url: gatewaySendUrl, secret: cfg.agentIngressSecret } } : {}),
              patience: cfg.governor ?? DEFAULT_GOVERNOR_CFG,
              say: (text) => {
                const to = cfg.decisionsChatId ?? admin.adminId();
                if (to !== undefined) say(to, text);
              },
              operatorChat: () => cfg.decisionsChatId ?? admin.adminId(),
            }),
          }
        : {}),
    });
  cards.registerResumer({
    surface: "telegram",
    owns: (chatId) => chatId !== WEB_CHAT,
    run: async (brief, chatId, cause) => void (await handleMessage(brief, chatId, pipelineDeps(), "neo", cause)),
  });
  const tEn = translator(EN);
  // Remembers which project each sent worker message came from, so replying to a specific
  // message routes the follow-up back to that project (see send() + the reply handling below).
  // Ledger-backed so a mapping survives /reload — a lost route used to misroute the reply to the company.
  const routes = createMessageRoutes({ ledger, cacheCap: cfg.messageRoutesCacheCap });
  // The cause seam (ADR-0015), shared with every other surface. Absent → nothing is traced.
  const trace = reload?.trace;
  // The plan registry (ADR-0019): plan taps, and the loops this bot starts (only where a card can be posted).
  const planDeps = () => planDepsFrom({ ledger, postPlan: reload?.postPlan, editPlan: reload?.editPlan, trace, todo: reload?.todo, registry }, cfg.plans);
  const loopPlans = reload?.postPlan ? planDeps() : undefined;
  /** Trace an operator line (spec §4.1). Contained (ADR-0010): a trace fault costs the thread, never
   *  the message — without a cause the pipeline records the line itself, as before. */
  const inbound = (chatId: number, text: string, msg?: TracedMessage, threadId?: number): Cause | undefined => {
    if (!trace) return undefined;
    const r = msg?.reply_to_message;
    return faults.guard("telegram.inbound", () =>
      trace.inbound({
        chatId, text, surface: "telegram", channelMsgId: msg?.message_id, threadId,
        ...(r ? { replyTo: { chatId: r.chat?.id ?? chatId, channelMsgId: r.message_id } } : {}),
      }), { chatId });
  };

  // Every worker-output line this bot sends goes through here, so `telegramToolSteps` applies on
  // every path (sessions, Telegram-started loops, company briefs, web mirrors) — not just send().
  const sendWorkerLine = (chatId: number, text: string, opts: { project?: string; priority?: Priority } = {}) =>
    sendFormatted(bot, chatId, text, { ...opts, toolSteps: cfg.telegramToolSteps });

  // Send a worker line and record which project it belongs to, so the operator can REPLY to that
  // specific message to route a follow-up into its project (see routeReply). The line itself is
  // a normal message, not a quote-reply. `chatId` is already the resolved TARGET surface (the
  // caller applied surfaceFor); the route is recorded on whichever chat the message actually
  // lands in, so a reply to it (in the DM or the Decisions chat) routes back to the right project.
  // `ids` names the line's recorded row and thread (ADR-0015): the posted message is bound to the row,
  // so a reply to it joins the thread (spec §4.1 rule 1). The bind is best-effort (ADR-0010).
  // Quiet hours (plan v2 T.2): a listed priority inside the window waits for the next digest; alerts always go.
  const quietHold = quietHolder({ cfg: () => cfg.quietHours, store: ledger });
  // ADR-0127: an answer's first message is pinned in the chat it landed in, silently. The state lives in the
  // ledger, so this instance and the answer tool's agree on which questions are claimed.
  const answerPins = createAnswerPins({ ledger, cfg: () => readAnswersCfg(cfg.answers), now: Date.now });
  const pinPort: PinPort = {
    pin: async (chat, id) => void (await bot.api.pinChatMessage(chat, id, { disable_notification: true })),
    unpin: async (chat, id) => void (await bot.api.unpinChatMessage(chat, id)),
  };
  async function send(chatId: number, text: string, project?: string, priority?: Priority, ids: LineIds = {}): Promise<void> {
    if (quietHold(text, project, priority)) return;
    const messageId = await sendWorkerLine(chatId, text, { project, priority });
    if (messageId === undefined) return;
    const { msgId, threadId, answerTo } = ids;
    if (answerTo !== undefined) faults.contain("telegram.answerPin", () => answerPins.posted(answerTo, chatId, messageId, pinPort), { chatId });
    if (trace && msgId !== undefined) faults.guard("telegram.bind", () => trace.bindChannel(msgId, chatId, messageId), { chatId });
    if (project) {
      const session = registry.findByName(project);
      const cause = msgId !== undefined && threadId !== undefined ? { msgId, threadId } : undefined;
      if (session) routes.remember(chatId, messageId, { sessionId: session.id, folder: session.order.folder, project }, cause);
    }
  }

  // Resolve which chat a priority renders in (delegates to the pure routeChat rule): DECISION/ALERT/
  // RESULT → the Decisions group (or the DM if unset); PROGRESS/DONE → the DM firehose. `dm` is the
  // caller's intended chat. Defense in depth: even if `dm` IS the group (a session mistakenly homed
  // there), a firehose line still diverts to the admin DM — routine progress can never flood the group.
  const surfaceChat = (dm: number, priority?: Priority): number =>
    routeChat(priority, { cid: dm, adminDm: admin.adminId(), group: cfg.decisionsChatId });

  // Post a raised decision (from the `ask_operator` tool) to the operator's high-priority Decisions
  // channel with a tappable inline keyboard (option buttons + an "other / type an answer"
  // affordance). Registers the sent message in the reply-routing map so a plain REPLY to it also
  // resumes the raising project. Returns the sent message id so the engine can store it on the
  // decision row (a tap/reply then resolves that exact decision). Best-effort — a send failure just
  // means the decision stays queued (surfaced by the secretary digest / /decisions) with no channel post.
  const postDecision = createDecisionPoster(bot.api, {
    target: () => cfg.decisionsChatId ?? admin.adminId(),
    showRefs: () => (cfg.trace ?? DEFAULT_TRACE).showRefs,
    registry,
    routes,
  });

  // Register this surface as an operator sink: lines mirrored from the OTHER surface (the web
  // console) render in the admin's DM (admin.adminId()) or the Decisions chat by priority.
  // Output-only — never re-enters the pipeline.
  const redrawRows = createRowRedrawer({
    api: bot.api, ledger, ...(inbox ? { inbox } : {}),
    snoozeHours: () => (cfg.attention ?? DEFAULT_ATTENTION_CFG).snoozeHours,
    perSubject: () => (cfg.cards ?? DEFAULT_CARDS_CFG).postsPerSubject,
  });
  const editCard = createCardEditor({ api: bot.api, ledger, ...(reload?.trace ? { trace: reload.trace } : {}), showRefs: () => (cfg.trace ?? DEFAULT_TRACE).showRefs });
  bus?.register(
    makeTelegramSink({
      adminId: () => admin.adminId(),
      card: (change) => {
        // A decision closed elsewhere: a selection in progress is dropped (Submit then answers "already").
        if (change.subject.startsWith("dec:") && (change.event === "answered" || change.event === "closed")) pendingStructuredSelection.delete(change.subject.slice(4));
        faults.contain("telegram.cardEdit", () => (change.subject.startsWith("dec:") ? editCard(change) : redrawRows(change)), { subject: change.subject });
      },
      decisionsChatId: () => cfg.decisionsChatId,
      reply: (cid, text, project, priority, ids) => faults.contain("telegram.send", () => send(cid, text, project, priority, ids), { project }),
      plain: (cid, text) => faults.contain("telegram.send", () => sendWorkerLine(cid, text)),
    }),
  );
  // Inbox items awaiting an operator-typed edit, keyed by chat id -> inbox item id (Slice 3).
  const pendingInboxEdit = new Map<number, { id: string; stamp?: string }>();
  // A /forget card's button (ADR-0067): token → the chat it was sent to, the ref and the reason. The tap acts
  // only in that chat, and only once.
  const pendingForget = new Map<string, { chatId: number; ref: string; reason: string }>();
  // A `/memory forget` card's Remove button (spec §9.4): same rules — its chat only, once.
  const pendingMemoryForget = new Map<string, { chatId: number; card: MemoryForgetCard }>();
  // A plan's "Changes" tap takes the next message as the change request: chat id -> the card it was pressed on.
  const pendingPlanChanges = new Map<number, { planId: number; version: number; stamp?: string }>();
  // Decisions awaiting a typed "Other / type an answer", keyed by chat id -> decision id: the
  // operator tapped ✏️ on a raised decision, so their next message is the free-text answer.
  const pendingDecisionAnswer = new Map<number, string>();
  // In-progress selection for a STRUCTURED decision, keyed by decision id. Ephemeral UI state: the
  // decision row itself is durable, so a restart mid-selection just re-renders fresh from empty.
  const pendingStructuredSelection = new Map<string, Selection>();

  // Answer a tracked decision through the one action path (ADR-0102). One path behind every gesture: a plain REPLY to
  // the card, a tapped option, a Submit or a typed "Other" answer. The result is the toast on a tap (at most 200
  // characters; a longer line is also posted) or one line in the chat for a typed answer. `msg`: the operator's
  // typed message, bound to its row; a tap has none.
  async function answerCard(ctx: Context | undefined, id: string, answer: DecisionAnswer, chatId: number, msg?: TracedMessage, notSent?: string): Promise<ActionResult> {
    pendingStructuredSelection.delete(id); // drop any in-progress selection — this decision is done
    const operatorId = ctx?.from?.id ?? msg?.from?.id ?? admin.adminId() ?? 0;
    const r = await cards.apply({ kind: "decision", id, answer }, { surface: "telegram", operatorId, chatId, ...(msg ? { channelMsgId: msg.message_id } : {}) });
    const line = resultText(r, tEn) + (notSent && r.outcome !== "applied" ? ` ${notSent}` : "");
    if (ctx) await ackCallback(ctx, line.slice(0, TAP_TOAST_MAX));
    if (!ctx || line.length > TAP_TOAST_MAX) say(chatId, line);
    return r;
  }

  // Handle a tap on a raised decision's keyboard: an option, a Submit (structured), or "✏️ Other".
  // Thin wiring — the pure structured-question module owns the selection logic; a flat (legacy)
  // decision keeps its one-tap-resolves behavior. All three answer gestures end at answerAndResume.
  async function handleDecisionTap(ctx: Context, tap: DecisionTap): Promise<void> {
    const chatId = ctx.chat?.id ?? 0;
    const dec = ledger.decisionById(tap.id);
    if (dec && !answerable(dec)) {
      // The row is closed: the one action path says who answered it, where and when (AC3.4); the press changes nothing.
      await answerCard(ctx, tap.id, { option: tap.kind === "option" ? tap.optIdx : 0 }, chatId);
      await ctx.editMessageReplyMarkup().catch(() => {});
      return;
    }
    if (!dec) {
      await ackCallback(ctx, "already answered");
      try {
        await ctx.editMessageReplyMarkup();
      } catch {
        // buttons already gone / "not modified" — ignore
      }
      return;
    }

    // "✏️ Other / type an answer": capture the operator's next message as a free-text answer.
    if (tap.kind === "other") {
      pendingDecisionAnswer.set(chatId, tap.id);
      await ackCallback(ctx);
      await bot.api.sendMessage(chatId, "✏️ Send your answer as your next message — I'll deliver it to the project.");
      return;
    }

    // A STRUCTURED decision (multi-select / multi-question): accumulate a selection; Submit resolves.
    if (dec.spec) {
      const ask = dec.spec;
      if (tap.kind === "submit") {
        const sel = pendingStructuredSelection.get(tap.id) ?? emptySelection(ask);
        if (!isComplete(ask, sel)) {
          await ackCallback(ctx, "pick an option for each question");
          return;
        }
        await answerCard(ctx, dec.id, { picks: sel }, chatId);
        await ctx.editMessageReplyMarkup().catch(() => {}); // drop the buttons
        return;
      }
      const sel = applyTap(ask, pendingStructuredSelection.get(tap.id) ?? emptySelection(ask), tap.qIdx, tap.optIdx);
      pendingStructuredSelection.set(tap.id, sel);
      // A single single-select question resolves on this one tap (today's UX — no Submit needed).
      if (!needsSubmit(ask) && isComplete(ask, sel)) {
        await answerCard(ctx, dec.id, { picks: sel }, chatId);
        await ctx.editMessageReplyMarkup().catch(() => {}); // drop the buttons
        return;
      }
      // Multi-select / multi-question: re-render the keyboard with the updated (✓) selection.
      await ackCallback(ctx);
      try {
        await ctx.editMessageReplyMarkup({ reply_markup: structuredKeyboard(tap.id, ask, sel) });
      } catch {
        // "not modified" — ignore
      }
      return;
    }

    // A FLAT (legacy) decision: options[] only. Submit doesn't apply; an option tap resolves directly.
    if (tap.kind === "submit") {
      await ackCallback(ctx);
      return;
    }
    await answerCard(ctx, dec.id, { option: tap.optIdx }, chatId);
    await ctx.editMessageReplyMarkup().catch(() => {}); // drop the option buttons
  }

  // Gate: an optional pre-allowlist, then trust-on-first-use — the first allowed id to
  // message the bot becomes the sole admin (shared with the web console).
  const isOperator = (userId: number | undefined): userId is number =>
    userId !== undefined && !(allow.size > 0 && !allow.has(userId)) && admin.claimAdmin(userId);

  // Factory: build the full PipelineDeps object, closing over bot/pending/cfg/ledger/etc.
  // Used by both the message:text and file intake handlers so deps are never duplicated.
  const pipelineDeps = (): import("../engine/pipeline").PipelineDeps => ({
    cfg,
    ledger,
    registry,
    meter,
    usage,
    trust,
    lifecycle: reload?.lifecycle,
    cooldown: reload?.cooldown,
    apiWaits: reload?.apiWaits,
    codebaseMemory: sharedCodebaseMemoryIndexer(cfg, ledgerIndexStore(ledger)),
    todo: reload?.todo,
    admission:reload?.admission,
    trace,
    reply: (cid, text, project, priority, meta?: ReplyMeta) => {
      const ids = knownIds({ msgId: meta?.msgId, threadId: meta?.cause?.threadId, answerTo: meta?.answerTo });
      faults.contain("telegram.send", () => send(surfaceChat(cid, priority), text, project, priority, ids), { project }); // routed + styled by priority
      bus?.mirror("telegram", { kind: "reply", text, project, priority, ...ids }); // + mirror to the web console
    },
    postDecision, // lets the ask_operator tool post a tappable decision to the Decisions channel
    postPlan: reload?.postPlan, // plans the run writes reach the operator as cards (ADR-0019)
    editPlan: reload?.editPlan, // and their cards follow the plan's state (ADR-0036)
    notes: reload?.notes, // the project_notes tool (ADR-0043): operator surfaces only
    tools: reload?.tools, // the tool_api relay (ADR-0044): operator surfaces only
    history: reload?.history, // history_search + remember (ADR-0067): operator surfaces only
    verify: reload?.verify, // W1 verification hub (ADR-0085): operator dispatches only, never ingress
    ...(reload?.deployTools ? { deploy: reload.deployTools } : {}), // W5 T25: the worker deploy tools, operator paths only
    ...(reload?.deployFront?.changeset?.pipeline ?? {}), // W6 T22: the change_set tool and the what_changed dependencies, operator paths only
    consult: reload?.consult, // W1 no-progress diagnosis (ADR-0085 §6.7)
    ...(reload?.efficiency?.archive ? { archive: reload.efficiency.archive } : {}), // W4 §6.4: the PreCompact archive
    ...(reload?.efficiency?.spendBook ? { spendBook: reload.efficiency.spendBook } : {}), // W4 §6.2: the journal's session facts
    ...(reload?.efficiency?.contextCfg ? { contextCfg: reload.efficiency.contextCfg } : {}),
    askApproval: (cid, reason, signal, cause, ctx) => {
      // A run that asks names itself (ctx); a bare ask (a command path) falls back to the chat's session.
      const sess = ctx ? undefined : registry.findByChat(cid);
      return desk.ask(
        { chatId: cid, reason, ...(cause ? { cause } : {}), ...(ctx ?? { project: sess?.name, folder: sess?.order.folder, sessionId: sess?.id }) },
        signal,
      );
    },
    sendFile: (cid, path, caption) =>
      faults.contain("telegram.sendFile", () => bot.api.sendDocument(cid, new InputFile(path), caption ? { caption } : {}), { chatId: cid }),
  });

  // Todo-queue releases that no dispatch is driving (the daemon tick, a resume, the restart) start
  // from the operator's own channel: the admin DM, with the same deps the company's dispatches use.
  reload?.todo?.setLauncher(() => {
    const chat = admin.adminId();
    return chat === undefined ? undefined : { deps: dispatchDepsFrom(pipelineDeps(), chat), replyChat: chat };
  });

  // Customer todos (ADR-0093) start only with the customer launcher: the ingress deps (operator-only deps
  // stripped, nothing trusted, every escalation denied), the customer chat, lines to the admin DM.
  reload?.todo?.setCustomerLauncher(() => {
    const chat = admin.adminId();
    return chat === undefined
      ? undefined
      : customerLauncher(dispatchDepsFrom(pipelineDeps(), chat), cfg, (_cid, text, project) => faults.contain("telegram.send", () => sendWorkerLine(chat, text, { project }), { project }));
  });

  // Deps for running the company to draft a customer reply — identical to the web path: stream
  // progress back to this chat, and auto-deny risky tools (customer work never auto-approves).
  const briefDeps = (chatId: number): IngressDeps => ({
    cfg,
    ledger,
    registry,
    meter,
    usage,
    trust,
    // runCompanyBrief replies on the internal CUSTOMER_CHAT id; ignore it and stream to the
    // operator's chat (the web path likewise ignores the cid and notifies its own channel).
    reply: (_cid, text, project) => faults.contain("telegram.send", () => sendWorkerLine(chatId, text, { project }), { project }),
    askApproval: async () => "deny",
    todo: reload?.todo, // ADR-0093: the same queue the launcher above serves
    lifecycle: reload?.lifecycle, // customer work is held in a reload drain and an API cooldown like any other
    cooldown: reload?.cooldown,
    trace, // a tainted (customer) brief is never rooted — ingress decides; an untainted one gets its root
  });

  // Receive a document or photo from the operator: save to the active project's inbox,
  // then feed an augmented message to the pipeline so the worker knows the file arrived.
  async function intakeFile(ctx: any, name: string, captionText: string): Promise<void> {
    const userId = ctx.from?.id;
    if (!isOperator(userId)) return;
    const chatId = ctx.chat.id;
    // A reply on the attachment targets that project; resolve it (focus, or clarify) before saving.
    const routing = routeReply(
      { registry, ledger, routes, worker: cfg.providers.ownWork },
      {
        chatId,
        replyToMessageId: ctx.message?.reply_to_message?.message_id,
        replyToText: ctx.message?.reply_to_message?.text,
        text: captionText,
      },
    );
    if ("clarify" in routing) {
      say(chatId, routing.clarify);
      return;
    }
    const target = registry.findByChat(chatId) ?? registry.getDefault();
    if (!target) {
      say(chatId, "No active project to receive the file.");
      return;
    }
    const file = await ctx.getFile();
    const bytes = await downloadTelegramFile(cfg.telegramToken, file.file_path!);
    const path = saveInbound(target.order.folder, name, bytes);
    // The caption and its file are one message, in the one format both surfaces use (ADR-0026).
    const text = withAttachments(routing.deliver, [{ name: basename(path), path }]);
    await handleMessage(text, chatId, pipelineDeps(), "neo", inbound(chatId, text, ctx.message));
  }

  // The deps every engine command runs with on this bot (typed commands and the /project buttons).
  const commandDeps = (replyTo?: { chatId: number; channelMsgId: number }): CommandDeps => ({
    registry,
    ledger,
    ...(cfg.toolControl ? { toolControl: cfg.toolControl } : {}),
    usage,
    trust,
    inbox,
    requestReload: reload?.requestReload,
    requestReloadWhenIdle: reload?.requestReloadWhenIdle,
    cfg,
    windowTokensByModel: cfg.contextPolicy.windowTokensByModel,
    contextPolicy: cfg.contextPolicy,
    todo: reload?.todo,
    ...(reload?.pr?.links ? { prLinks: reload.pr.links } : {}),
    updates: reload?.updates,
    gated: reload?.gated,
    deployGap: reload?.deployGap,
    trace,
    neoFolder: reload?.neoFolder,
    gitRead: reload?.gitRead,
    history: reload?.history, // /find, /remember, /forget (ADR-0067)
    ...(reload?.memory ? { memory: reload.memory } : {}), // /memory, /correct (W7 §9)
    ...(reload?.pr?.memoryTidy ? { memoryTidy: reload.pr.memoryTidy } : {}), // /memory tidy (W7 §9.7)
    ...(reload?.efficiency?.spendBook ? { spendBook: reload.efficiency.spendBook } : {}), // /usage spend block (W4 §11.1)
    ...(reload?.efficiency?.spendSince !== undefined ? { spendSince: reload.efficiency.spendSince } : {}),
    ...(reload?.efficiency?.replay ? { replay: reload.efficiency.replay } : {}), // /replay run|stop (W4 §11.3)
    isAdmin: (id) => admin.isAdmin(id), // /incidents and /incident are admin-only (W2 §8.1)
    ...(reload?.deployFront?.commands ? { deploy: reload.deployFront.commands } : {}), // /deploy, /hosts (W5 §10.2)
    ...(reload?.deployFront?.rulesChanged ? { rulesChanged: reload.deployFront.rulesChanged } : {}), // /rules recompiles the policy
    ...(reload?.deployFront?.audit ? { audit: reload.deployFront.audit } : {}), // /audit
    ...(reload?.deployFront?.targets ? { deployTargets: reload.deployFront.targets } : {}), // /project environments
    ...(reload?.deployFront?.changeset?.commands ?? {}), // /changeset, /catalog, /blast, /compat (W6 §10.2)
    ...(replyTo ? { replyTo } : {}),
  });
  // One command answer with the buttons its result carries. An async command (/project) is sent when
  // its reads settle, never awaited here: grammY runs updates one at a time, so a slow git read must
  // not hold back the next update (an approval tap). Contained (ADR-0010): a failure is reported.
  // One message whose buttons belong to subjects: sent, then remembered (chat, message, row, subject, actions) so a later
  // change can redraw it (ADR-0102 §6.2). A send that fails rejects (the caller reports it); a record that fails is a fault.
  const sendRecorded = async (chatId: number, text: string, extra: Parameters<Bot["api"]["sendMessage"]>[2], kind: "attention_list" | "inbox_view", rows: Array<{ subject: string; actions: string[] }>): Promise<void> => {
    const m = await bot.api.sendMessage(chatId, text, extra);
    faults.guard("telegram.cardPosts", () => ledger.recordCardPosts({ chatId, messageId: m.message_id, kind, rows, at: Date.now() }), { chatId });
  };
  const sendCommand = (chatId: number, command: CommandResult): void => {
    if (command.later) {
      const later = command.later;
      faults.contain("telegram.command", () => later.then((r) => sendCommand(chatId, { ...r, later: undefined })), { chatId });
      return;
    }
    if (command.select?.length) {
      say(chatId, command.text, { reply_markup: projectKeyboard(command.select) });
    } else if (command.inbox?.length) {
      say(chatId, command.text, { reply_markup: inboxKeyboard(command.inbox) });
    } else if (command.attention?.length) {
      const items = command.attention;
      faults.contain("telegram.send", () => sendRecorded(
        chatId, command.text,
        { reply_markup: attentionKeyboard(items.map((it) => ({ ...it, stamp: currentAttentionStamp(ledger, it.id, Date.now()) })), (cfg.attention ?? DEFAULT_ATTENTION_CFG).snoozeHours) },
        "attention_list", items.map((it) => ({ subject: `att:${it.id}`, actions: it.actions ?? DEFAULT_ROW_ACTIONS })),
      ), { chatId });
    } else if (command.forget) {
      const token = randomBytes(8).toString("hex");
      pendingForget.set(token, { chatId, ...command.forget });
      while (pendingForget.size > FORGET_PENDING_MAX) pendingForget.delete(pendingForget.keys().next().value!);
      say(chatId, command.text, { reply_markup: new InlineKeyboard().text("🗑 Forget", `hf:${token}`) });
    } else if (command.memoryForget) {
      const token = randomBytes(8).toString("hex");
      pendingMemoryForget.set(token, { chatId, card: command.memoryForget });
      while (pendingMemoryForget.size > FORGET_PENDING_MAX) pendingMemoryForget.delete(pendingMemoryForget.keys().next().value!);
      say(chatId, command.text, { reply_markup: new InlineKeyboard().text("🗑 Remove", `mf:${token}`) });
    } else if (command.project) {
      const kb = projectDashKeyboard(command.project);
      say(chatId, command.text, kb.inline_keyboard.flat().length ? { reply_markup: kb } : undefined);
    } else {
      say(chatId, command.text);
    }
  };

  on.on("message:text", async (ctx) => {
    const userId = ctx.from?.id;
    if (!isOperator(userId)) return;
    const chatId = ctx.chat.id;

    // A pending inbox edit takes the next message as the revised reply (not an order/command).
    const pendingEdit = pendingInboxEdit.get(chatId);
    const editId = pendingEdit?.id;
    if (editId !== undefined && inbox) {
      pendingInboxEdit.delete(chatId);
      const r = await cards.apply({ kind: "inbox", id: editId, action: "edit", text: ctx.message.text, ...(pendingEdit?.stamp ? { stamp: pendingEdit.stamp } : {}) }, { surface: "telegram", operatorId: userId ?? 0, chatId, channelMsgId: ctx.message.message_id });
      const view = r.ok ? renderInboxItem(inbox, editId) : undefined;
      if (view) {
        const kb = inboxItemKeyboard(editId, view.item.status, view.item.draftVersion)!;
        faults.contain("telegram.send", () => sendRecorded(chatId, fitInboxView(view.text), { reply_markup: kb }, "inbox_view", [{ subject: `inbox:${editId}`, actions: postedActions(kb) }]), { chatId });
      } else say(chatId, resultLine(r, tEn));
      return;
    }

    // A pending plan "Changes" takes this message as the change request (one `apply`; the worker that wrote the plan resumes).
    const planChange = pendingPlanChanges.get(chatId);
    if (planChange !== undefined) {
      pendingPlanChanges.delete(chatId);
      const r = await cards.apply({ kind: "plan", id: planChange.planId, version: planChange.version, action: "changes", text: ctx.message.text, ...(planChange.stamp ? { stamp: planChange.stamp } : {}) }, { surface: "telegram", operatorId: userId ?? 0, chatId, channelMsgId: ctx.message.message_id });
      say(chatId, resultLine(r, tEn));
      return;
    }

    // A pending "Other / type an answer" for a raised decision takes this message as the answer
    // (not an order/command): resolve the decision and resume the project that raised it.
    const answerDecId = pendingDecisionAnswer.get(chatId);
    if (answerDecId !== undefined) {
      pendingDecisionAnswer.delete(chatId);
      const dec = ledger.decisionById(answerDecId);
      // A decision answered elsewhere meanwhile: the reply names who answered and says this text went nowhere.
      if (dec) await answerCard(undefined, dec.id, { text: ctx.message.text }, chatId, ctx.message, tEn("card.tg.notSent"));
      else say(chatId, "That decision is no longer open.");
      return;
    }

    // Bare /loop → tappable run buttons; /loop <name> starts a background loop (streams progress).
    if (ctx.message.text.trim() === "/loop") {
      const kb = new InlineKeyboard();
      for (const l of listLoops(ledger)) kb.text(`▶ ${l.usage.replace("/loop ", "")}`, `runloop:${l.name}`).row();
      say(chatId, "Run a loop:", { reply_markup: kb });
      return;
    }
    if (
      handleLoop(ctx.message.text, chatId, {
        reply: (cid, t) => faults.contain("telegram.send", () => sendWorkerLine(cid, t)),
        store: ledger,
        shouldStop: operatorLoopShouldStop(meter),
        cfg,
        trace,
        plans: loopPlans,
      })
    )
      return;

    // Engine commands (/list, /kill, /help, …) resolve here (an async one, /project, when its reads
    // settle); everything else is an order or a follow-up handled by the pipeline.
    const command = handleCommand(
      ctx.message.text,
      chatId,
      // A bare /trace replied to a Neo line traces that line's thread (spec §4.4).
      commandDeps(ctx.message.reply_to_message ? { chatId: ctx.message.reply_to_message.chat?.id ?? chatId, channelMsgId: ctx.message.reply_to_message.message_id } : undefined),
    );
    // Engine commands open no thread (spec §4.1 rule 3): they are answered here, never traced as work.
    if (command !== null) {
      sendCommand(chatId, command);
      return;
    }

    // If the operator REPLIED to a tracked decision's channel message, that reply IS the answer:
    // resolve it and resume the raising project. Checked before routeReply — the decision row carries
    // its own resume target (folder), so nothing blocking is ever lost to a generic reply route.
    const replyToId = ctx.message.reply_to_message?.message_id;
    if (replyToId !== undefined) {
      const dec = ledger.decisionByMessage(chatId, replyToId);
      if (dec && answerable(dec) && dec.kind === "decision") {
        await answerCard(undefined, dec.id, { text: ctx.message.text }, chatId, ctx.message);
        return;
      }
    }

    // Traced BEFORE delivery is decided: the reply target's thread (rule 1) or a new thread (rule 4).
    // So a reply routeReply cannot deliver ("which project?") is still filed in the line's thread.
    const cause = inbound(chatId, ctx.message.text, ctx.message);

    // If the operator replied to a specific worker message, route this follow-up to that project.
    // An unattributable reply is NOT silently sent to the company — we ask them to name the project.
    const routing = routeReply(
      { registry, ledger, routes, worker: cfg.providers.ownWork },
      {
        chatId,
        replyToMessageId: ctx.message.reply_to_message?.message_id,
        replyToText: ctx.message.reply_to_message?.text,
        text: ctx.message.text,
      },
    );
    if ("clarify" in routing) {
      say(chatId, routing.clarify);
      return;
    }
    // Echo the operator's own message to the web console so both surfaces show the thread. Only
    // real conversation/orders reach here — commands returned above. Telegram already shows the
    // sent message, so origin "telegram" is excluded from the fan-out.
    bus?.mirror("telegram", { kind: "echo", text: ctx.message.text, ...knownIds({ msgId: cause?.msgId, threadId: cause?.threadId }) });
    await handleMessage(routing.deliver, chatId, pipelineDeps(), "neo", cause);
  });

  on.on("message:document", (ctx) =>
    intakeFile(
      ctx,
      ctx.message.document.file_name ?? `file-${ctx.message.document.file_unique_id}`,
      ctx.message.caption ?? "",
    ),
  );
  on.on("message:photo", (ctx) => {
    const photo = ctx.message.photo.at(-1)!; // largest size
    return intakeFile(ctx, `photo-${photo.file_unique_id}.jpg`, ctx.message.caption ?? "");
  });

  on.on("callback_query:data", async (ctx) => {
    if (!admin.isAdmin(ctx.from?.id ?? -1)) {
      await ackCallback(ctx);
      return;
    }

    const cb = ctx.callbackQuery.data;
    // Deploy cards (W5 T26): a thin step to DeployRunner.answer, which owns the admin, state and hash checks.
    if (cb.startsWith("dep:")) {
      const tapped = ctx.callbackQuery.message;
      if (!reload?.deploy || !tapped) return ackCallback(ctx, "This card is out of date.");
      const out = await handleDeployTap(cb, { id: ctx.from.id, chatId: tapped.chat.id, messageId: tapped.message_id }, { ...reload.deploy, ledger });
      await ackCallback(ctx, out.text.slice(0, TAP_TOAST_MAX));
      if (!out.ok) await ctx.reply(out.text);
      return;
    }
    // ADR-0058: Stop (a second tap confirms) or Background ONE long-running tool call from its notice.
    const tcb = parseToolCallback(cb);
    const tcMessage = ctx.callbackQuery.message;
    if (tcb && !tcMessage) return ackCallback(ctx); // the card is not reachable any more
    if (tcb && tcMessage) {
      const tc = cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG;
      // Without the notice store (a frontend started without it), every card is stale.
      const notices = reload?.toolNotices ?? { resolve: () => undefined, retire: () => undefined, requeue: () => false };
      await handleToolCardTap(tcb, {
        notices,
        api: ctx.api,
        card: { chatId: tcMessage.chat.id, messageId: tcMessage.message_id },
        cfg: tc,
        now: Date.now,
        control: (target, action) => cards.apply({ kind: "tool", ...target, action }, { surface: "telegram", operatorId: ctx.from.id, chatId: tcMessage.chat.id, channelMsgId: tcMessage.message_id }),
        ack: (text) => ackCallback(ctx, text),
        reply: (text) => ctx.reply(text),
        confirmStop: async () => {
          await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [[{ text: "⏹ Confirm stop", callback_data: `tc:S:${tcb.key}` }, { text: "⏩ Background", callback_data: `tc:b:${tcb.key}` }]] } });
        },
      });
      return;
    }
    // Tap a project to make it active (use:) or kill it (kill:) — shared engine functions.
    if (cb.startsWith("use:") || cb.startsWith("kill:")) {
      const id = cb.slice(cb.indexOf(":") + 1);
      const chatId = ctx.chat?.id ?? 0;
      const result = cb.startsWith("use:")
        ? selectProject(id, chatId, { registry, ledger, usage, trust, windowTokensByModel: cfg.contextPolicy.windowTokensByModel, contextPolicy: cfg.contextPolicy })
        : killProject(id, chatId, { registry, ledger, usage, trust, windowTokensByModel: cfg.contextPolicy.windowTokensByModel, contextPolicy: cfg.contextPolicy }, { surface: "telegram" });
      await ackCallback(ctx, cb.startsWith("use:") ? "switched" : "killed");
      try {
        await ctx.editMessageText(
          result.text,
          result.select?.length ? { reply_markup: projectKeyboard(result.select) } : undefined,
        );
      } catch {
        // "message is not modified" — ignore
      }
      return;
    }

    // Tap an inbox row to view the full customer message (plain data — no AI).
    if (cb.startsWith("inbox:")) {
      const id = cb.slice("inbox:".length);
      const view = inbox ? renderInboxItem(inbox, id) : undefined;
      await ackCallback(ctx);
      if (!view) {
        await ctx.reply("That message is no longer in the inbox.");
        return;
      }
      const kb = inboxItemKeyboard(view.item.id, view.item.status, view.item.draftVersion);
      const notice = cfg.geminiEmailModel && view.item.channel === "email" && view.item.status !== "replied"
        ? "Drafting shares this email and your notes with Gemini. API charges may apply.\n" : "";
      await sendRecorded(ctx.chat?.id ?? 0, fitInboxView(notice + view.text), kb ? { reply_markup: kb } : undefined, "inbox_view", [{ subject: `inbox:${id}`, actions: postedActions(kb) }]);
      return;
    }

    // The inbox taps (draft, edit, send) are `inbox-<action>:<id>[:<draft version>]`. Draft and Send are one `apply`
    // each (the engine owns the rules, the Allow/Deny card and the detached drafting); Edit takes the next message.
    const inboxTap = /^inbox-(draft|edit|send):([^:]+)(?::(\d+))?$/.exec(cb);
    if (inboxTap) {
      const action = inboxTap[1] as "draft" | "edit" | "send";
      const id = inboxTap[2]!;
      const stamp = inboxTap[3];
      const chatId = ctx.chat?.id ?? 0;
      const actor = { surface: "telegram" as const, operatorId: ctx.from.id, chatId, ...(ctx.callbackQuery.message ? { channelMsgId: ctx.callbackQuery.message.message_id } : {}) };
      if (action === "edit") {
        await ackCallback(ctx);
        if (!inbox || !inbox.get(id)) {
          await ctx.reply("That message is no longer in the inbox.");
          return;
        }
        pendingInboxEdit.set(chatId, { id, ...(stamp ? { stamp } : {}) });
        await bot.api.sendMessage(chatId, "✏️ Send the revised reply as your next message — I'll stage it for sending.");
        return;
      }
      const r = await cards.apply({ kind: "inbox", id, action, ...(stamp ? { stamp } : {}) }, actor);
      const line = resultText(r, tEn);
      await ackCallback(ctx, line.slice(0, TAP_TOAST_MAX));
      if (line.length > TAP_TOAST_MAX) say(chatId, line);
      // A started draft changes the item (the buttons would mislead), and a card answered elsewhere has nothing left.
      // A Send keeps its buttons: a second press is busy, and a cancelled send leaves the item as it was.
      if ((r.ok && action === "draft") || r.drop) await ctx.editMessageReplyMarkup().catch(() => {});
      return;
    }

    // Tap a loop run button.
    if (cb.startsWith("runloop:")) {
      const loop = matchLoop(cb.slice("runloop:".length), ledger);
      await ackCallback(ctx, loop ? "running" : "unknown loop");
      if (loop)
        launchLoop(loop, ctx.chat?.id ?? 0, {
          reply: (cid, t) => faults.contain("telegram.send", () => sendWorkerLine(cid, t)),
          store: ledger,
          shouldStop: operatorLoopShouldStop(meter),
          cfg,
          trace,
          plans: loopPlans,
        });
      return;
    }

    // Tap on a raised decision's keyboard — an option, a Submit (structured multi-select /
    // multi-question), or "✏️ Other" (free-form). All decision callbacks parse here (backward
    // compatible with the legacy flat `dec:<id>:<idx>`); the pure structured-question module owns the
    // selection logic, so this stays thin I/O wiring.
    const tap = parseDecisionCallback(cb);
    if (tap) {
      await handleDecisionTap(ctx, tap);
      return;
    }

    // Tap on a /forget card's button (ADR-0067): only in the chat the card went to, only once.
    const hfTap = /^hf:([0-9a-f]{16})$/.exec(cb);
    if (hfTap) {
      const entry = pendingForget.get(hfTap[1]!);
      if (!entry) {
        await ackCallback(ctx, "this Forget button has expired: send /forget again");
        return;
      }
      if (ctx.chat?.id !== entry.chatId) {
        await ackCallback(ctx); // another chat: ignored, the card's own chat can still tap it
        return;
      }
      pendingForget.delete(hfTap[1]!);
      const history = reload?.history;
      const text = history ? forgetReply(entry.ref, await history.forget(entry.ref, entry.reason, Date.now())) : "Task history is not available.";
      await ackCallback(ctx, text.length > TAP_TOAST_MAX ? `${text.slice(0, TAP_TOAST_MAX - 1)}…` : text);
      try {
        await ctx.editMessageText(text);
      } catch {
        // "message is not modified" — ignore
      }
      return;
    }

    // Tap on a `/memory forget` card's Remove button: only in the chat the card went to, only once, admin only.
    const mfTap = /^mf:([0-9a-f]{16})$/.exec(cb);
    if (mfTap) {
      const entry = pendingMemoryForget.get(mfTap[1]!);
      if (!entry) {
        await ackCallback(ctx, "this Remove button has expired: send /memory forget again");
        return;
      }
      if (ctx.chat?.id !== entry.chatId) {
        await ackCallback(ctx);
        return;
      }
      pendingMemoryForget.delete(mfTap[1]!);
      const text = await applyMemoryForget(entry.card, commandDeps(), Date.now(), ctx.from?.id ?? -1);
      await ackCallback(ctx, text.length > TAP_TOAST_MAX ? `${text.slice(0, TAP_TOAST_MAX - 1)}…` : text);
      try {
        await ctx.editMessageText(text);
      } catch {
        // "message is not modified" — ignore
      }
      return;
    }

    // Tap on a /project button (P6): `a` sends what `/attention <name>` sends, `t` the project's threads.
    const pjTap = /^pj:([at]):(.+)$/.exec(cb);
    if (pjTap) {
      await ackCallback(ctx);
      const chatId = ctx.chat?.id ?? admin.adminId();
      if (chatId === undefined) return;
      const text = pjTap[1] === "a" ? `/attention ${pjTap[2]}` : `/project ${pjTap[2]} threads`;
      const command = handleCommand(text, chatId, commandDeps());
      if (command) sendCommand(chatId, command);
      return;
    }

    // Tap on an attention item (ADR-0018): → todo, snooze, dismiss — the engine owns the rules. A
    // snoozed or dismissed item's row leaves the message; → todo keeps it (a second tap shows the todo).
    const attTap = /^att:(\d+):([a-z_]+)(?::([a-z0-9.]+))?$/.exec(cb);
    if (attTap && isAttentionAction(attTap[2]!)) {
      const id = Number(attTap[1]);
      const action = attTap[2];
      const chatId = ctx.chat?.id ?? 0;
      const r = await cards.apply({ kind: "attention", id, action, ...(attTap[3] ? { stamp: attTap[3] } : {}) }, { surface: "telegram", operatorId: ctx.from.id, chatId, ...(ctx.callbackQuery.message ? { channelMsgId: ctx.callbackQuery.message.message_id } : {}) });
      const text = resultLine(r, tEn);
      // The toast holds TAP_TOAST_MAX characters: a longer answer (the ignored files a remove deletes)
      // is also posted in full, so the operator never consents to a list they could not read.
      const long = text.length > TAP_TOAST_MAX;
      await ackCallback(ctx, long ? `${text.slice(0, TAP_TOAST_MAX - 1)}…` : text);
      if (long) {
        try {
          await ctx.reply(text);
        } catch (e) {
          faults.report("telegram.attentionAnswer", e, { id }); // contained: the tap's outcome still applies below
        }
      }
      // Snoozed, dismissed, removed or already resolved: the row has nothing left to do. A refusal
      // keeps it (its answer may point at → todo).
      if (r.drop) {
        const rows = (ctx.callbackQuery.message?.reply_markup?.inline_keyboard ?? []).filter(
          (row) => !row.some((b) => "callback_data" in b && b.callback_data.startsWith(`att:${id}:`)),
        );
        try {
          await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: rows } });
        } catch {
          // "not modified" — ignore
        }
      }
      bus?.mirror("telegram", { kind: "notice", text: `attention #${id}: ${text}` });
      return;
    }

    // Tap on a plan card (ADR-0019). The engine owns every rule; this answers the tap and redraws the
    // card's buttons for the plan's new status. "Changes" takes the next message as the review answer
    // (the same path as a decision's "✏️ Other"), which resumes the worker that wrote the plan.
    const planTap = /^plan:(\d+):(\d+):([a-z]+)(?::([a-z]+))?(?::(yes))?$/.exec(cb);
    if (planTap && isPlanAction(planTap[3]!)) {
      const planId = Number(planTap[1]);
      const version = Number(planTap[2]);
      const action = planTap[3];
      const stamp = planTap[4];
      const chatId = ctx.chat?.id ?? 0;
      const actor = { surface: "telegram" as const, operatorId: ctx.from.id, chatId, ...(ctx.callbackQuery.message ? { channelMsgId: ctx.callbackQuery.message.message_id } : {}) };
      const current = ledger.planById(planId);
      if ((action === "drop" || action === "dismiss" || action === "adopt") && !planTap[5] &&
          current?.version === version && (!stamp || stamp === planState(current)) && planActions(current).includes(action)) {
        const prompt = action === "dismiss" ? tEn("item.plan.confirmDismiss") :
          action === "adopt" ? tEn("item.plan.confirmAdopt") : tEn("item.plan.confirmDrop");
        await ackCallback(ctx);
        await bot.api.sendMessage(chatId, prompt, {
          reply_markup: new InlineKeyboard().text(PLAN_LABELS[action], `plan:${planId}:${version}:${action}:${stamp ?? planState(current)}:yes`),
        });
        return;
      }
      if (action === "changes") {
        // The next message is the change request (an input mode, so it stays here); the rules run in `apply`.
        const plan = ledger.planById(planId);
        if (plan && plan.version !== version) {
          await ackCallback(ctx, `this card is v${version} — the newest is v${plan.version}; use that card`);
          return;
        }
        const dec = plan?.decisionId ? ledger.decisionById(plan.decisionId) : undefined;
        if (dec?.status !== "open") {
          await ackCallback(ctx, "This plan's review is closed.");
          return;
        }
        pendingPlanChanges.set(chatId, { planId, version, ...(stamp ? { stamp } : {}) });
        await ackCallback(ctx);
        await bot.api.sendMessage(chatId, "✏️ Send your changes as your next message — I'll deliver them to the worker that wrote the plan.");
        return;
      }
      // The engine redraws the card itself (ADR-0036): caption and buttons follow the plan's state.
      const r = await cards.apply({ kind: "plan", id: planId, version, action, ...(stamp ? { stamp } : {}) }, actor);
      const text = resultLine(r, tEn);
      await ackCallback(ctx, text.slice(0, TAP_TOAST_MAX));
      if (r.ok && (action === "approve" || action === "execute" || action === "anyway" || action === "after") || r.offer) {
        // A build's verdict (ADR-0034) is a message, not only a toast: the operator sees why nothing
        // new started, or where it runs. A done plan offers Run anyway.
        const kb = r.offer ? new InlineKeyboard().text(PLAN_LABELS[r.offer], `plan:${planId}:${version}:${r.offer}${stamp ? `:${stamp}` : ""}`) : undefined;
        await bot.api.sendMessage(chatId, fitCardText("", text), kb ? { reply_markup: kb } : {}).catch((e) => faults.report("telegram.planReply", e, { planId }));
      }
      bus?.mirror("telegram", { kind: "notice", text: `plan #${planId}: ${text}` });
      return;
    }

    // An escalation card (ADR-0102): Allow or Deny goes to the desk, which owns the waiting call and the row.
    const esc = /^esc:([ad]):([0-9a-f-]{36})$/.exec(cb);
    if (esc) {
      const verdict = esc[1] === "a" ? "allow" : "deny";
      const chatId = ctx.chat?.id ?? 0;
      const out = await cards.apply({ kind: "escalation", id: esc[2]!, verdict }, { surface: "telegram", operatorId: ctx.from.id, chatId, ...(ctx.callbackQuery.message ? { channelMsgId: ctx.callbackQuery.message.message_id } : {}) });
      // Answered elsewhere, timed out, or a restart dropped it: the toast says so; it never looks like it worked.
      const line = resultText(out, tEn);
      await ackCallback(ctx, line.slice(0, TAP_TOAST_MAX));
      if (line.length > TAP_TOAST_MAX) say(chatId, line);
      await ctx.editMessageReplyMarkup().catch(() => {}); // drop the buttons
      return;
    }
    if (/^[ad]:.+$/.test(cb)) {
      // A card posted before the desk existed: its in-memory resolver is gone.
      await ackCallback(ctx, "No longer pending — this approval timed out or expired.");
      await ctx.editMessageReplyMarkup().catch(() => {});
      return;
    }
    await ackCallback(ctx);
  });

  return bot;
}

export function startTelegram(...args: Parameters<typeof createTelegramBot>): Bot {
  const bot = createTelegramBot(...args);
  // Publish the "/" command menu so Telegram autocompletes the operator's commands (Telegram only
  // shows the list for commands the bot has registered). Best-effort + fire-and-forget so a Bot API
  // hiccup can't stop the bot from starting.
  faults.contain("telegram.commands", () => registerTelegramCommands(bot));
  const lifecycle = args[9]?.lifecycle; // the `reload` engine-control hooks
  superviseTelegramPolling(() => bot.start(), {
    report: (e) => faults.report("telegram.polling", e),
    stopping: () => lifecycle?.draining() ?? false,
    exit: (code) => {
      console.error("[telegram] long polling stopped for good — exiting so the supervisor restarts Neo");
      setTimeout(() => process.exit(code), 1_000).unref();
    },
  });
  return bot;
}

/** Publish the engine's command list to Telegram so typing "/" shows the autocomplete menu. The
 *  list is derived from the COMMANDS registry (telegramCommands()), so new commands appear
 *  automatically. Only re-sends when the list actually changed (a cheap getMyCommands diff, so a
 *  restart is a no-op when nothing changed). Best-effort: any Bot API failure is logged and
 *  swallowed — registering the menu must never break bot startup. */
export async function registerTelegramCommands(bot: Bot): Promise<void> {
  const desired = telegramCommands();
  try {
    const current = await bot.api.getMyCommands();
    if (commandsEqual(current, desired)) return; // already up to date — skip the write
    await bot.api.setMyCommands(desired);
  } catch (err) {
    console.error("[telegram] failed to register the / command menu:", err);
  }
}

function commandsEqual(a: { command: string; description: string }[], b: TelegramCommand[]): boolean {
  return a.length === b.length && a.every((c, i) => c.command === b[i]!.command && c.description === b[i]!.description);
}

/** The inline keyboard for a raised decision: one tappable button per option (`dec:<id>:<idx>`),
 *  then an "✏️ Other / type an answer" affordance (`deco:<id>`) that captures the operator's next
 *  message as a free-text answer. A free-form question (no options) shows just the Other button —
 *  the operator can also simply REPLY to the message. Kept pure/exported so it's unit-testable. */
export function decisionKeyboard(id: string, options?: string[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  // Cap at 8 options so the callback data stays well under Telegram's 64-byte limit and the keyboard
  // stays tappable; each on its own row since option labels can be long.
  if (options?.length) options.slice(0, 8).forEach((label, i) => kb.text(label.slice(0, 60), `dec:${id}:${i}`).row());
  kb.text("✏️ Other / type an answer", `deco:${id}`);
  return kb;
}

/** Build the inline keyboard for a STRUCTURED decision (Feature 1) from the pure keyboard spec:
 *  option buttons (checkmarked when selected), a "✅ Submit" when the ask needs one (multi-select /
 *  multi-question), and the "✏️ Other" free-form affordance last. `sel` shows the in-progress picks.
 *  Kept pure/exported (the module owns the layout) so it's unit-testable without a Bot. */
export function structuredKeyboard(id: string, ask: StructuredAsk, sel?: Selection): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const row of keyboardRows(id, ask, sel)) {
    for (const btn of row) kb.text(btn.label, btn.data);
    kb.row();
  }
  return kb;
}

/** One button per open project; the active one is starred. Tapping fires a `use:<id>` callback. */
function projectKeyboard(select: SelectableProject[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const p of select) kb.text(p.active ? `★ ${p.label}` : p.label, `use:${p.id}`).text("✕", `kill:${p.id}`).row();
  return kb;
}

/** One button per inbox row; tapping fires `inbox:<id>` to open the full message. */
function inboxKeyboard(items: InboxListEntry[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const i of items) kb.text(i.label.slice(0, 60), `inbox:${i.id}`).row();
  return kb;
}

/** Per-item action buttons, gated by status — mirrors the web review loop's per-row actions.
 *  Returns undefined when a status offers no actions (e.g. while drafting or once replied). */
export function inboxItemKeyboard(id: string, status: string, draftVersion: number): InlineKeyboard | undefined {
  // The draft version rides each button (`inbox-<action>:<id>:<version>`, at most 53 bytes): a press on a card
  // drawn for an older draft is judged against the draft now.
  if (status === "new") return new InlineKeyboard().text("🤖 Send to agent", `inbox-draft:${id}:${draftVersion}`);
  if (status === "drafted")
    return new InlineKeyboard()
      .text("✏️ Edit", `inbox-edit:${id}:${draftVersion}`)
      .text("📤 Send", `inbox-send:${id}:${draftVersion}`)
      .row()
      .text("↩ Re-draft", `inbox-draft:${id}:${draftVersion}`);
  return undefined;
}

/** The buttons of an item row that names none. */
const DEFAULT_ROW_ACTIONS: AttentionAction[] = ["todo", "snooze", "dismiss"];

const ID_LABELLED: ReadonlySet<AttentionAction> = new Set<AttentionAction>(["todo", "accept", "reject", "reverify"]);

/** One row per attention item — its actions (`remove` for a clean leftover worktree, `#7 → todo`,
 *  `snooze 24h`, `dismiss`) as `att:<id>:<action>` callbacks. The actions that decide something (→ todo,
 *  accept, reject, re-verify) carry the item id, so rows of a many-item keyboard stay distinguishable. */
export function attentionKeyboard(items: Array<{ id: number; actions?: AttentionAction[]; stamp?: string }>, snoozeHours: number): InlineKeyboard {
  const kb = new InlineKeyboard();
  items.forEach((it, i) => {
    if (i > 0) kb.row();
    for (const a of it.actions ?? DEFAULT_ROW_ACTIONS) kb.text(ID_LABELLED.has(a) ? `#${it.id} ${attentionLabel(a, snoozeHours)}` : attentionLabel(a, snoozeHours), `att:${it.id}:${a}${it.stamp ? `:${it.stamp}` : ""}`);
  });
  return kb;
}

/** Telegram's limit on a button's callback data, in bytes (Bot API). */
const CALLBACK_DATA_MAX = 64;

/** A project dashboard's buttons (`/project <name>`, P6): `attention (N)` (what `/attention <name>`
 *  sends) and `threads` as `pj:a:<name>` / `pj:t:<name>` taps, and `open console` as a URL button
 *  when the console URL is set. A name too long for the callback data keeps only the link. */
export function projectDashKeyboard(p: { name: string; attention: number; consoleUrl?: string }): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (Buffer.byteLength(`pj:a:${p.name}`) <= CALLBACK_DATA_MAX) kb.text(`attention (${p.attention})`, `pj:a:${p.name}`).text("threads", `pj:t:${p.name}`);
  if (p.consoleUrl && /^https?:\/\//.test(p.consoleUrl)) kb.url("open console", p.consoleUrl);
  return kb;
}

/** A plan card's buttons (ADR-0019, ADR-0036): the actions the engine names for the plan's state
 *  (`planActions`), each a `plan:<id>:<version>:<action>` tap — the version keeps an older card from
 *  acting on newer content. */
export function planKeyboard(planId: number, version: number, actions: PlanAction[], state?: PlanState): InlineKeyboard {
  const kb = new InlineKeyboard();
  // The state rides each button (`plan:<id>:<version>:<action>:<state>`): a press on a card drawn for an older state
  // is judged against the plan's state now (ADR-0102).
  for (const a of actions) kb.text(PLAN_LABELS[a], `plan:${planId}:${version}:${a}${state ? `:${state}` : ""}`);
  return kb;
}

/** The one plan card editor (ADR-0036): a state change redraws the posted card — caption and buttons
 *  — in place. "message is not modified" counts as done; any other failure is reported. */
export function createPlanEditor(api: Api): EditPlanCard {
  return async (at, card) => {
    try {
      await api.editMessageCaption(at.chatId, at.messageId, { caption: card.caption.slice(0, 1024), reply_markup: planKeyboard(card.planId, card.version, card.actions, card.state) });
      return true;
    } catch (e) {
      if (e instanceof GrammyError && /message is not modified/.test(e.description)) return true;
      faults.report("telegram.planEdit", e, { planId: card.planId, chatId: at.chatId });
      return false;
    }
  };
}

/** The Telegram card editor (ADR-0102 §6.2): a decision or escalation card that is answered or closed, on any surface or
 *  by the engine, is edited in ONE call: the card text rebuilt, the answer line whole after it, and no buttons. A plan
 *  card's decision (a document caption the plan editor owns) and a deploy card are never text-edited. "Message is not
 *  modified" counts as done; any other failure is one fault report, and the card heals on its next tap. */
export function createCardEditor(d: {
  api: Pick<Api, "editMessageText">;
  ledger: Pick<Ledger, "decisionById" | "decisionSettleFactsByIds" | "planByCard">;
  trace?: Pick<Trace, "ref">;
  showRefs: () => "auto" | "off";
  now?: () => number;
}): (change: CardChange) => Promise<void> {
  const t = translator(EN);
  return async (change) => {
    if (!change.subject.startsWith("dec:") || (change.event !== "answered" && change.event !== "closed") || !change.answer) return;
    const row = d.ledger.decisionById(change.subject.slice(4));
    if (!row || row.decisionChatId === undefined || row.decisionMessageId === undefined) return;
    if (hasOwnCardEditor(row.question) || d.ledger.planByCard(row.id)) return;
    const escalation = isEscalationRow(row, d.ledger);
    const tail = `\n\n${answerLine(change.answer, t, { now: (d.now ?? Date.now)(), style: "telegram" })}`;
    let text: string;
    let entities: MessageEntity[] | undefined;
    if (escalation) text = escalationCardText(row.project, row.question, tail);
    else {
      const ref = row.cause?.threadId !== undefined ? d.trace?.ref(row.cause.threadId) : undefined;
      const card = decisionCard({ project: row.project, ...(ref ? { ref } : {}) }, row.question, d.showRefs(), row.spec, tail);
      text = card.text;
      entities = card.entities;
    }
    try {
      await d.api.editMessageText(row.decisionChatId, row.decisionMessageId, text, { reply_markup: { inline_keyboard: [] }, ...(entities ? { entities } : {}) });
    } catch (e) {
      if (e instanceof GrammyError && /message is not modified/.test(e.description)) return;
      faults.report("telegram.cardEdit", e, { subject: change.subject, chatId: row.decisionChatId });
    }
  };
}

/** The action names a keyboard's callback data carries (`att:<id>:<action>…`, `inbox-<action>:<id>…`), in order. */
function postedActions(kb: InlineKeyboard | undefined): string[] {
  const out: string[] = [];
  for (const b of kb?.inline_keyboard.flat() ?? []) {
    const data = (b as { callback_data?: string }).callback_data ?? "";
    const m = /^inbox-(\w+):/.exec(data) ?? /^att:[^:]+:(\w+)/.exec(data);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** The Telegram list-row redrawer (ADR-0102 §6.2): when an attention item or an inbox item changes anywhere, the newest
 *  `perSubject` posted messages that carry it are redrawn: an item that is closed or snoozed loses its row, a changed one
 *  gets its new stamp, an inbox view gets its new text and buttons. Which rows stay is the engine's rule
 *  (`attentionRowsNow`); this draws it. "Message is not modified" counts as done; any other failure is one fault report
 *  and the message heals on its next tap. */
export function createRowRedrawer(d: {
  api: Pick<Api, "editMessageReplyMarkup" | "editMessageText">;
  ledger: Pick<Ledger, "attentionById" | "lastAppliedCardAction" | "cardPostsFor" | "cardPostRows" | "settleCardPost">;
  inbox?: Inbox;
  snoozeHours: () => number;
  perSubject: () => number;
  now?: () => number;
}): (change: CardChange) => Promise<void> {
  const edit = async (what: () => Promise<unknown>, subject: string, chatId: number): Promise<void> => {
    try {
      await what();
    } catch (e) {
      if (e instanceof GrammyError && /message is not modified/.test(e.description)) return;
      faults.report("telegram.cardEdit", e, { subject, chatId });
    }
  };
  return async (change) => {
    if (change.event === "opened") return;
    const att = change.subject.startsWith("att:");
    if (!att && !change.subject.startsWith("inbox:")) return;
    const now = (d.now ?? Date.now)();
    for (const post of d.ledger.cardPostsFor(change.subject, d.perSubject())) {
      const { chatId, messageId } = post;
      if (post.settledAt !== undefined) continue;
      if (att) {
        const rows = d.ledger.cardPostRows(chatId, messageId);
        const keep = attentionRowsNow(d.ledger, rows, now);
        for (const r of rows) if (r.settledAt === undefined && !keep.some((k) => k.row === r.row)) d.ledger.settleCardPost(chatId, messageId, r.subject, now);
        const kb = attentionKeyboard(keep.map((k) => ({ id: Number(k.subject.slice(4)), actions: k.actions as AttentionAction[], ...(k.stamp ? { stamp: k.stamp } : {}) })), d.snoozeHours());
        await edit(() => d.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: kb }), change.subject, chatId);
      } else {
        const id = change.subject.slice(6);
        const view = d.inbox ? renderInboxItem(d.inbox, id) : undefined;
        if (!view) {
          d.ledger.settleCardPost(chatId, messageId, change.subject, now);
          await edit(() => d.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: new InlineKeyboard() }), change.subject, chatId);
          continue;
        }
        const kb = inboxItemKeyboard(view.item.id, view.item.status, view.item.draftVersion);
        // Only a replied item has nothing left to offer: a running draft returns Edit and Send when it ends.
        if (!kb && view.item.status === "replied") d.ledger.settleCardPost(chatId, messageId, change.subject, now);
        await edit(() => d.api.editMessageText(chatId, messageId, fitInboxView(view.text), { reply_markup: kb ?? new InlineKeyboard() }), change.subject, chatId);
      }
    }
  };
}

/** The one decision poster: a raised decision (the `ask_operator` tool) as a card with its tappable
 *  keyboard in the Decisions channel (else the admin DM; `target` is read at send time). The Telegram
 *  bot and the web console both wire it, so a decision from any operator surface looks and routes the
 *  same. A reply to the card resumes the raising project (via `routes`). Best-effort: a failed send
 *  returns undefined and the decision stays queued. */
export function createDecisionPoster(
  api: Pick<Api, "sendMessage">,
  d: { target: () => number | undefined; showRefs: () => "auto" | "off"; registry: Pick<Registry, "findByFolder">; routes: Pick<MessageRoutes, "remember"> },
): NonNullable<DispatchDeps["postDecision"]> {
  return async (rec, question, options, spec) => {
    const target = d.target();
    if (target === undefined) return undefined; // no operator claimed yet — the queue still holds it
    const card = decisionCard(rec, question, d.showRefs(), spec);
    // A structured ask renders the richer keyboard; a flat single choice keeps the one-tap keyboard.
    const keyboard = spec ? structuredKeyboard(rec.id, spec) : decisionKeyboard(rec.id, options);
    try {
      const m = await api.sendMessage(target, card.text, { reply_markup: keyboard, ...(card.entities ? { entities: card.entities } : {}) });
      // Wire a plain reply to this message back into the raising project, when its session is still around.
      if (rec.folder) {
        const session = d.registry.findByFolder(rec.folder);
        if (session) d.routes.remember(target, m.message_id, { sessionId: session.id, folder: rec.folder, project: rec.project ?? session.name });
      }
      return { chatId: target, messageId: m.message_id };
    } catch {
      return undefined;
    }
  };
}

/** The escalation card (ADR-0102): badge, #project tag and the reason, cut to Telegram's 4096 with a note that the
 *  full text is in the console. `tail` (the answer line, once answered) stays whole and the total stays within 4096. */
export function escalationCardText(project: string | undefined, reason: string, tail = ""): string {
  const head = `${priorityBadge("decision")} ${projectTagPrefix(project)}Approve this action?\n`;
  return fitCardText(head, reason, { tail });
}

/** Post an escalation to the Decisions chat with Allow and Deny (`esc:a:<id>`, `esc:d:<id>`). A failed send
 *  rejects: the desk reports it and fails closed when no surface can show the ask. */
export function createEscalationPoster(api: Pick<Api, "sendMessage">, target: () => number | undefined): NonNullable<EscalationDeskDeps["post"]> {
  return async (card) => {
    const chatId = target();
    if (chatId === undefined) return undefined; // no operator has claimed admin yet
    const kb = new InlineKeyboard().text("Allow", `esc:a:${card.id}`).text("Deny", `esc:d:${card.id}`);
    const m = await api.sendMessage(chatId, escalationCardText(card.project, card.reason), { reply_markup: kb });
    return { chatId, messageId: m.message_id };
  };
}

/** The memory_tidy card (W7 spec §9.7): the proposal's `tidy.diff` as a document, captioned with the card's title and
 *  carrying the item's buttons. `target` is read at send time; a failed send is reported and returns undefined (the
 *  digest and the console still show the item). */
export function createTidyCardPoster(api: Pick<Api, "sendDocument">, target: () => number | undefined, snoozeHours: number) {
  return async (c: { id: number; project: string; title: string; diffPath: string; actions: AttentionAction[] }): Promise<{ chatId: number; messageId: number } | undefined> => {
    const chatId = target();
    if (chatId === undefined) return undefined;
    try {
      const m = await api.sendDocument(chatId, new InputFile(c.diffPath), { caption: c.title.slice(0, 1024), reply_markup: attentionKeyboard([{ id: c.id, actions: c.actions }], snoozeHours) });
      return { chatId, messageId: m.message_id };
    } catch (e) {
      faults.report("telegram.tidyCard", e, { project: c.project, chatId });
      return undefined;
    }
  };
}

/** The one plan poster (ADR-0019): the reviewed plan text as a document with its caption and buttons, in the
 *  Decisions channel (else the admin DM; `target` is read at send time). The daemon builds it once
 *  over the operator Bot API, so a plan from any surface, dispatch or loop reaches the operator the
 *  same way. A failed send is reported and returns undefined (the next run end tries again). */
export function createPlanPoster(api: Api, target: () => number | undefined): PostPlan {
  return async (rec, path, caption, reviewedContent) => {
    const chatId = target();
    if (chatId === undefined) return undefined;
    try {
      // Telegram caps a document caption at 1024 characters.
      const m = await api.sendDocument(chatId, new InputFile(Buffer.from(reviewedContent, "utf8"), basename(path)), {
        caption: caption.slice(0, 1024), reply_markup: planKeyboard(rec.planId, rec.version, rec.actions, rec.state),
      });
      return { chatId, messageId: m.message_id };
    } catch (e) {
      faults.report("telegram.plan", e, { project: rec.project, chatId });
      return undefined;
    }
  };
}

/** Telegram only lets a callback query be answered for a short window. A tap redelivered after a
 *  restart is past it, and the answer fails with this 400. */
export function isStaleCallbackQuery(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400 && /query is too old|query ID is invalid/.test(err.description);
}

/** Answer a button tap. The answer is a best-effort UX ack, so a stale query never aborts the
 *  handler (the edit that drops the buttons must still run). Any other failure propagates. */
export async function ackCallback(ctx: Context, text?: string): Promise<void> {
  try {
    await ctx.answerCallbackQuery(text);
  } catch (err) {
    if (!isStaleCallbackQuery(err)) throw err;
    console.debug(`[telegram] stale callback query not answered: ${(err as GrammyError).description}`);
  }
}

/** A stop of long polling that no retry can fix: a revoked token (401) or another poller on the same
 *  token (409). grammy retries everything else inside getUpdates itself. */
export function pollingStopIsUnrecoverable(err: unknown): boolean {
  return err instanceof GrammyError && (err.error_code === 401 || err.error_code === 409);
}

/** Keep long polling alive (ADR-0010). `start` rejects when polling stops: an unrecoverable stop is
 *  an UNRECOVERABLE STATE — a daemon that cannot hear the operator — so it is reported and the process
 *  exits for the supervisor. Any other stop (a network error on the startup getMe) is reported and
 *  polling restarts after a backoff; the last `retryMs` step repeats. A clean stop does nothing. */
export function superviseTelegramPolling(
  start: () => Promise<void>,
  deps: {
    report: (e: unknown) => void;
    exit: (code: number) => void;
    sleep?: (ms: number) => Promise<void>;
    retryMs?: number[];
    /** True once the engine is shutting down (a reload drain): polling is never restarted then. */
    stopping?: () => boolean;
  },
): void {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const ladder = deps.retryMs ?? [5_000, 30_000, 120_000];
  const run = async (): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      try {
        await start();
        return;
      } catch (e) {
        deps.report(e);
        if (pollingStopIsUnrecoverable(e)) return deps.exit(1);
        await sleep(ladder[Math.min(attempt, ladder.length - 1)]);
        if (deps.stopping?.()) return;
      }
    }
  };
  void run().catch((e) => deps.report(e)); // report/exit/sleep throwing must not become a rejection
}
