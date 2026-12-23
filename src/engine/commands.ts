// Frontend-agnostic engine commands, as a small registry so /help auto-lists them and new
// commands are one-liners. handleCommand parses the leading /word, dispatches, and returns a
// CommandResult { text, select? } — or null for /open and anything unregistered, so the
// caller falls through to the order pipeline. `select` is the set of tappable projects for
// /list; BOTH frontends render it as buttons and call selectProject() on a tap (one engine,
// two thin renderers). Operator command shape inspired by operant, trimmed to the SDK model.
import { nativeCommand, NATIVE_USAGE } from "./native-handoff";
import { liveWorkerFolders } from "./session-runner";
import { prCommand } from "./pr-command";
import type { LinkSyncDeps } from "./pr-links";
import type { PrMetrics } from "./pr-metrics";
import { CUSTOMER_SESSION_REFUSAL } from "./customer-session";
import { REPLAY_CHAT } from "./chats";
import { callLine, controlByProject, DEFAULT_TOOL_CONTROL_CFG, type ToolAction, type ToolControlCfg } from "./tool-control";
import { gapLine, type IntegrationGap } from "./producers/restart";
import { attentionActions, renderAttention, type AttentionAction } from "./attention-actions";
import { DEFAULT_ATTENTION_CFG } from "./producers/engine";
import type { AttentionRow } from "./ledger";
import { existsSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import type { Ledger } from "./ledger";
import type { Registry } from "./registry";
import type { NeoConfig } from "../config";
import { utilizationShare, type UsageMeter, type UsageSnapshot, type RateLimitInfo } from "./usage";
import { readingAge } from "./usage-cfg";
import { translator } from "./card-text";
import EN from "../frontends/web/locales/en/console.json";
import type { Pace } from "./pace";
import { paceView, spendView, type SpendView, type SpendViewBook, type SpendWindowView } from "./dashboard";
import { SPEND_DEFAULTS } from "./efficiency-cfg";
import type { TrustStore } from "./trust";
import type { Inbox } from "./inbox";
import { renderInboxList, type InboxListEntry } from "./inbox-actions";
import { contextLabel, lastContextReset, resetLabel, type BandCfg } from "./context-policy";
import { statusContext, type StatusContextDeps } from "./context-meter";
import { sessionStatusView } from "./session-status";
import type { SessionState } from "./liveness";
import { createWorkerSdkSelection, workerSdkLabel, workerSdkState, type WorkerSdkState } from "./sdk-choice";
import type { TodoQueue } from "./todo-queue";
import type { Updater } from "./updater";
import { msgRef, renderTrace, type Trace } from "./trace";
import { renderPlans } from "./plans";
import { humanAge } from "./liveness";
import { faults } from "./fault";
import { requestStop, stopTarget } from "./run-stop";
import type { Actor } from "./tool-control";
import { requestMemoryTidy, type MemoryTidyFire } from "./producers/engine";
import type { GitRead } from "./git-read";
import { todoTitle } from "./todo-title";
import { causeLine } from "./cause";
import { projectDeps, projectSummary, projectSummaries, projectUrl, projectView, recentThreads, renderProject, summaryLine } from "./project-view";
import { FORGETTABLE, type TaskHistory } from "./history/index";
import { HISTORY_DEFAULTS } from "./history/defaults";
import { bidiLines, checkQuery, findReply, parseFindArgs, TELEGRAM_MAX } from "./history/operator";
import { hitText, rememberTool } from "./history/tool-text";
import { resolveProject } from "./dispatch";
import { headOf } from "./git-read";
import { freezeAndReconcile } from "./verify-hub";
import { describePolicy, type ResolvedPolicy } from "./verify-policy";
import { ltrIsolate } from "./bidi";
import { renderAudit, type AuditCheck } from "./audit";
import type { DeployTarget } from "./deploy-types";
import type { DeployRunner } from "./deploy-runner";
import type { HostHeartbeat } from "./host-heartbeat";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import { FLOOR_RULES, validateOperatorRule, type PolicyEffect, type PolicyMatcher } from "./policy";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "./verify-cfg";
import { verifiedProjectLines, VERIFIED_WINDOW_DAYS } from "./verify-metrics";
import { scorecard, scorecardLine, scorecardParts } from "./verify-scorecard";
import { isNoteName, listMemoryNotes, memoryHealth, nodeNoteFs, removeNote, writeFeedbackNote, type MemoryHealth, type MemoryViewDeps, type NoteFs } from "./memory-dir";
export type { MemoryViewDeps } from "./memory-dir";
import { findSecret } from "./secret-patterns";
import { scanStoredText } from "./text-scan";
import { groupKey } from "./corrections";
import { goldenReportOf, renderGolden } from "./golden-report";
import { compareBatches, entryFromRow, renderReport, REPLAY_LABELS, type ReplayEntry, type ReplayReport } from "./replay";
import { createHash } from "node:crypto";
import { noteCorrection } from "./escalation";
import { autoMemoryCfgOf } from "./learn-cfg";
import type { ChangesetRunner } from "./changeset-runner";
import { csListText, csSheetText } from "./changeset-text";
import { answerCatalog } from "./catalog-sync";
import type { ProjectGraph } from "./project-graph";

export interface CommandDeps {
  registry: Registry;
  ledger: Ledger;
  /** Stop/background one running tool call (ADR-0058). Absent = DEFAULT_TOOL_CONTROL_CFG. */
  toolControl?: ToolControlCfg;
  /** Measured subscription usage (for /usage). Optional so tests/glue can omit it. */
  usage?: UsageMeter;
  /** The spend journal's queries (for /usage). Absent = the meter lines only, as before. */
  spendBook?: SpendViewBook;
  /** Epoch ms of the first spend journal row, for the "counted once since" line. Absent = no such line. */
  spendSince?: number;
  /** Injectable clock (session ages). Defaults to Date.now. */
  now?: () => number;
  /** Per-project trust store (for /trust and the 🔓 marker). */
  trust: TrustStore;
  /** Customer inbox (for /inbox). Optional so tests/glue can omit it. */
  inbox?: Inbox;
  signals?: StatusContextDeps["signals"];
  /** Per-model overrides take precedence over this session's SDK reports, just like the gates. */
  windowTokensByModel?: Record<string, number>;
  /** The sweet-spot lines (cfg.contextPolicy) — /status names a session's band against them
   *  (ADR-0021). Absent ⇒ the bare ctx% only. */
  contextPolicy?: BandCfg;
  /** Graceful reload (/reload): the daemon injects drain-then-exit; channels without it can't reload. */
  requestReload?: () => void;
  /** Reload once running work ends (the queue starts nothing new meanwhile). Returns the work it waits
   *  for; [] = nothing runs, so the reload already started. */
  requestReloadWhenIdle?: () => string[];
  /** Live config object; `/sdk` mutates providers.ownWork for new worker starts. `publicUrl` is the
   *  console base the /trace link points at. */
  cfg?: Pick<NeoConfig, "providers"> & Partial<Pick<NeoConfig, "solo" | "claudeAuth" | "workerEnv" | "spend" | "publicUrl" | "attention" | "github" | "projects" | "history" | "verify" | "workRoot" | "autoMemory" | "corrections" | "usage">>;
  /** The per-project todo queues (for /todo, ADR-0008). Absent → /todo says it is unavailable. */
  todo?: TodoQueue;
  /** The toolchain updater (for /updates, ADR-0009). Absent → /updates says it is unavailable. */
  updates?: Pick<Updater, "status" | "run" | "rollback" | "running">;
  /** Who may use the admin-only commands (`/incidents`, `/incident`). Absent ⇒ every caller the surface lets in is
   *  the admin (the Telegram admin store and the console session already gate the chat). */
  isAdmin?: (chatId: number) => boolean;
  /** The restart-gated list (spec §8.4, `/gated`): what is built but not running. Absent → unavailable. */
  gated?: () => string;
  /** Finished work that does not run (ADR-0054): `/list` starts with it. Absent or undefined → none. */
  deployGap?: () => IntegrationGap | undefined;
  /** The cause seam (for /trace, ADR-0015). Absent → /trace says it is unavailable. */
  trace?: Trace;
  /** The Telegram message this command replied to: a bare `/trace` traces that message's thread. */
  replyTo?: { chatId: number; channelMsgId: number };
  /** Neo's own repo (for `/project`). Absent → the daemon's working folder. */
  neoFolder?: string;
  /** The git reader `/project` uses. Absent → the bounded default (`github.callTimeoutMs`). */
  gitRead?: GitRead;
  /** The task history (ADR-0067) for /find, /remember and /forget. Absent → they say it is unavailable. */
  history?: TaskHistory;
  /** The surface that typed the history command: its `/remember` rate-limit session and its default
   *  `/forget` reason (default Telegram; the console's chat box shares the History tab's `console`). */
  historySurface?: "telegram" | "console";
  /** The PR link sync deps (`/pr adopt` reads `gh`). Absent → adopt says it is unavailable. */
  prLinks?: () => LinkSyncDeps;
  /** Where a project lives (default: under the work root). */
  projectFolder?: (project: string) => string | undefined;
  /** The auto-memory views (`/memory`, spec §9.3). Absent → `/memory` says it is unavailable. */
  memory?: MemoryViewDeps;
  /** The `memory-tidy` loop's fire hook (W7 §9.7), as the console button and the `tidy` tap use it. Absent → the
   *  request waits for the loop's next fire. */
  memoryTidy?: MemoryTidyFire;
  /** The replay runner (`/replay run|stop`, spec §11.3), injected by the daemon. Absent → run and stop say so. */
  replay?: ReplayCommandDeps;
  /** The deploy runner and the hosts heartbeat (`/deploy`, `/hosts`, spec §10.2). Absent → they say so. */
  deploy?: { runner: DeployRunner; heartbeat?: HostHeartbeat };
  /** The change-set runner's operator seams (`/changeset`, W6 §10.2). Absent → it says it is unavailable. */
  changesets?: Pick<ChangesetRunner, "status" | "cancel" | "retryLeg" | "confirmLeg">;
  /** The accepted project graph (`/catalog`, `/blast`, `/compat`). Absent → they say they are unavailable. */
  graph?: () => ProjectGraph;
  /** Runs the missing live x live compatibility cells in the background (`/compat <api> check`). Absent → `check` says so. */
  compat?: { check(api: string, env: Environment | undefined, by: string): Promise<{ text: string }> };
  /** Called after every `/rules` change so the daemon recompiles the policy at once (`setPolicy`). It may say what it did, so the
   *  reply is true: the mode in force and whether the rows compiled cleanly. */
  rulesChanged?: () => void | { mode: "off" | "observe" | "enforce"; ok: boolean };
  /** `/audit`: the daemon builds `runAudit` with its paths and config. Absent → unavailable. */
  audit?: () => AuditCheck[];
  /** The registry's deploy targets per project (the `/project` page's environments). Absent = none. */
  deployTargets?: (project: string) => readonly DeployTarget[];
}

/** What `/replay` needs from the daemon. `run` starts a batch in the background and answers at once. */
export interface ReplayCommandDeps {
  /** `replay.enabled`. */
  enabled: () => boolean;
  /** `candidate`: a `replay.candidates` name (ADR-0114 T12); the runner refuses one it does not know. */
  run: (cohort: string, label?: string, opts?: { candidate?: string }) => { batch: string } | { refused: string };
  /** Ask the running batch to stop after its current entry; false when none runs. */
  stop: () => boolean;
}

/** What `/memory` reads: the tracked repositories with their auto-memory folder (undefined = auto-memory is off
 *  for the engine's workers), the file seam (default: the real one) and the history's note count per project. */

/** A tappable project in a /list result — frontends render these as buttons/rows. */
export interface SelectableProject {
  label: string;
  id: string;
  active: boolean;
  folder: string;
  status: string;
}

/** What a command returns: text to show, plus optional tappable projects or inbox items. */
export interface CommandResult {
  text: string;
  select?: SelectableProject[];
  /** Tappable customer-inbox rows (for /inbox) — frontends render these as buttons. */
  inbox?: InboxListEntry[];
  /** Updated worker-SDK state (for web UI controls). */
  sdk?: WorkerSdkState;
  /** One-tap attention items (for /attention) — frontends render → todo / snooze / dismiss per item. */
  attention?: Array<Pick<AttentionRow, "id" | "project" | "title" | "severity"> & { actions: AttentionAction[] }>;
  /** A command whose answer needs async reads (`/project` reads git live): the frontend sends THIS
   *  result when it settles, instead of `text`. It never rejects. */
  later?: Promise<CommandResult>;
  /** One project's dashboard (`/project <name>`) — frontends add its buttons: attention (N), threads,
   *  open console. */
  project?: { name: string; attention: number; consoleUrl?: string };
  /** One task-history entry to forget (`/forget`, ADR-0067): frontends add a Forget button whose tap calls
   *  `history.forget(ref, reason)`. */
  forget?: { ref: string; reason: string };
  /** One auto-memory note to remove (`/memory forget`, spec §9.4): frontends add a Remove button whose tap calls
   *  `applyMemoryForget(card, deps)`. `sha256` is the note's content when the card was made. */
  memoryForget?: MemoryForgetCard;
}

/** What a `/memory forget` card carries to its tap. */
export interface MemoryForgetCard { project: string; file: string; reason: string; sha256: string }

interface CommandContext {
  chatId: number;
  args: string;
  now: number;
  deps: CommandDeps;
}

interface Command {
  name: string;
  aliases?: string[];
  usage: string;
  summary: string;
  run(ctx: CommandContext): CommandResult;
}

interface TrustTarget {
  name: string;
  folder: string;
}

const COMMANDS: Command[] = [
  {
    name: "list",
    aliases: ["ls", "status"],
    usage: "/list",
    summary: "open projects (★ = active · tap a name to switch)",
    run: ({ deps, now, chatId }) => renderList(deps, now, chatId),
  },
  {
    name: "use",
    aliases: ["switch"],
    usage: "/use <name>",
    summary: "address a project for your NEXT message, then revert to the company",
    run: ({ deps, args, chatId }) => ({ text: focusSession(args.trim(), chatId, deps.registry, "once") }),
  },
  {
    name: "pin",
    usage: "/pin <name>",
    summary: "keep talking to a project across messages (until /unpin)",
    run: ({ deps, args, chatId }) => ({ text: focusSession(args.trim(), chatId, deps.registry, "pinned") }),
  },
  {
    name: "unpin",
    aliases: ["company", "main"],
    usage: "/unpin",
    summary: "return focus to the company / main agent",
    run: ({ deps, chatId }) => {
      deps.registry.clearFocus(chatId);
      return { text: "↩︎ back to the company — your messages go to the main agent." };
    },
  },
  {
    name: "stop",
    usage: "/stop <project> [n]",
    summary: "stop the project's running command (only that command; the session goes on)",
    run: ({ deps, args, now }) => toolCommand("stop", args, deps, now),
  },
  {
    name: "bg",
    usage: "/bg <project> [n]",
    summary: "move the project's running command to the background (it keeps running; the worker goes on)",
    run: ({ deps, args, now }) => toolCommand("background", args, deps, now),
  },
  {
    name: "kill",
    usage: "/kill <name>",
    summary: "stop a project",
    run: ({ deps, args }) => ({ text: killSession(args.trim(), deps) }),
  },
  {
    name: "trust",
    usage: "/trust [<project-or-folder>] [on|off]",
    summary: "auto-approve all actions for a project (no Allow/Deny prompts)",
    run: ({ deps, args, chatId }) => trustCommand(args.trim(), chatId, deps),
  },
  {
    name: "todo",
    aliases: ["todos", "queue"],
    usage: "/todo [<project>] · /todo cancel|up|retry <id> · /todo clear <project>|<id> <id>… · /todo pause|resume <project>",
    summary: "per-project todo queues: list, cancel, clear a project or chosen todos, move up, retry a failed todo, pause, resume",
    run: ({ deps, args }) => ({ text: todoCommand(args.trim(), deps.todo, deps.ledger) }),
  },
  {
    name: "native",
    usage: NATIVE_USAGE,
    summary: "pause one checkout for Claude Code or Codex and require fresh verification on return (admin)",
    run: ({ deps, args, now, chatId }) => ({
      text: adminOk(deps, chatId) ? nativeCommand(args, {
        ledger: deps.ledger,
        projectFolder: deps.projectFolder ?? (p => resolveProject(p, deps.cfg?.workRoot)),
        activeFolders: () => [...liveWorkerFolders(), ...deps.registry.list().map(s => s.order.folder)],
        isReverifying: deps.todo?.isReverifying,
      }, now) : "Admin only.",
    }),
  },
  {
    name: "verify",
    usage: "/verify <todo id> · /verify policy <project> · /verify score [project] [days]",
    summary: "verify a todo's work again at the project's current HEAD (no worker runs) · show a project's verification policy and accept it · show the verification scorecard",
    run: ({ deps, args, now }) => verifyCommand(args.trim(), deps, now),
  },
  {
    name: "pr",
    usage: "/pr · /pr <project> · /pr adopt|pause|resume|forget <project> <n>",
    summary: "PR links Neo watches: open and paused by project, a project's dependency updates, and adopt/pause/resume/forget one (admin)",
    run: ({ deps, args, chatId, now }) => {
      const r = prCommand(args, chatId, { ledger: deps.ledger, isAdmin: deps.isAdmin, ...(deps.prLinks ? { links: deps.prLinks } : {}), folderOf: deps.projectFolder ?? ((p) => resolveProject(p, deps.cfg?.workRoot)) }, now);
      return r;
    },
  },
  {
    name: "incidents",
    usage: "/incidents [<project>]",
    summary: "list the incidents that are not resolved, newest activity first, with counts by state (admin)",
    run: ({ deps, args, chatId, now }) => ({ text: incidentsCommand(args.trim(), chatId, deps, now) }),
  },
  {
    name: "incident",
    usage: "/incident <id>",
    summary: "show one incident: its fields, linked todos, cause, fix, deploy facts and state changes (admin)",
    run: ({ deps, args, chatId, now }) => ({ text: incidentCommand(args.trim(), chatId, deps, now) }),
  },
  {
    name: "replay",
    usage: "/replay list · /replay run <cohort> [label] [--candidate <name>] · /replay stop · /replay report <cohort> [batch]",
    summary: "replay cohorts of past todos under the current harness: list, start a batch (spends tokens), stop it, compare the runs (admin)",
    run: ({ deps, args, chatId }) => ({ text: replayCommand(args.trim(), chatId, deps) }),
  },
  {
    name: "trace",
    usage: "/trace <ref> (or reply /trace to a Neo message)",
    summary: "show everything a message caused",
    run: ({ deps, args }) => ({ text: traceCommand(args.trim(), deps) }),
  },
  {
    name: "close",
    usage: "/close <thread ref> (or reply /close to a Neo message)",
    summary: "close a thread: it stops waiting, its open decisions are dismissed",
    run: ({ deps, args }) => ({ text: closeCommand(args.trim(), deps) }),
  },
  {
    name: "plans",
    usage: "/plans [<project>]",
    summary: "plans and specs the engine sent you: status, steps done, thread",
    run: ({ deps, args }) => ({ text: renderPlans(deps.ledger, deps.trace, args.trim() || undefined) }),
  },
  {
    name: "updates",
    aliases: ["update"],
    usage: "/updates · /updates run · /updates apply|rollback <item>",
    summary: "toolchain updates (SDK, plugins, MCP): status, check now, apply a held one, roll back",
    run: ({ deps, args }) => ({ text: updatesCommand(args.trim(), deps.updates) }),
  },
  {
    name: "attention",
    usage: "/attention [<project> [deps]]",
    summary: "what needs you: open items by project, severity first, with → todo / snooze / dismiss",
    run: ({ deps, args, now }) => {
      const c = deps.cfg?.attention ?? DEFAULT_ATTENTION_CFG;
      const words = args.trim().split(/\s+/).filter(Boolean);
      const depsList = words.length === 2 && words[1] === "deps";
      const r = renderAttention(deps.ledger, { project: words[0] || undefined, now, maxLines: c.listLines, maxButtons: c.listButtons, consoleUrl: deps.cfg?.publicUrl || undefined, ...(depsList ? { deps: true } : {}) });
      return { text: r.text, attention: r.buttons.map((b) => ({ id: b.id, project: b.project, title: b.title, severity: b.severity, actions: attentionActions(b) })) };
    },
  },
  {
    name: "project",
    aliases: ["p"],
    usage: "/project [<name>] · /project <name> threads",
    summary: "a project's dashboard: now, queue, git, GitHub, decisions, plans, attention (no name: every project)",
    run: ({ deps, args, now }) => ({ text: "", later: projectCommand(args.trim(), deps, now) }),
  },
  {
    name: "gated",
    usage: "/gated",
    summary: "what is built but not running yet (commits after boot, branches to merge, updates)",
    run: ({ deps }) => ({ text: deps.gated ? deps.gated() : "/gated is unavailable here" }),
  },
  {
    name: "inbox",
    usage: "/inbox",
    summary: "review queued customer messages (tap one to view & reply)",
    run: ({ deps }) => inboxCommand(deps),
  },
  {
    name: "recent",
    aliases: ["history"],
    usage: "/recent",
    summary: "recent orders + outcomes",
    run: ({ deps }) => ({ text: renderRecent(deps.ledger) }),
  },
  {
    name: "find",
    usage: "/find <words or id> [p:<project>] [k:<kind>,…] [since:YYYY-MM-DD] [until:YYYY-MM-DD]",
    summary: "search past work (todos, orders, results, plans, notes, decisions, remembered facts) by meaning, words or id",
    run: ({ deps, args }) => findCommand(args, deps),
  },
  {
    name: "memory",
    usage: "/memory [<project>] | show <project> <note> | find <words> [p:<project>] | forget <project> <note> [reason] | tidy <project>",
    summary: "the auto-memory notes: index health per project, one project's notes, one note, a search, or remove a note (admin)",
    run: ({ deps, args, chatId }) => memoryCommand(args, chatId, deps),
  },
  {
    name: "correct",
    usage: "/correct [<project>] <text>",
    summary: "store a correction as a feedback note in the project's auto-memory (admin); or reply /correct <text> to a Neo message",
    run: ({ deps, args, chatId, now }) => correctCommand(args, chatId, deps, now),
  },
  {
    name: "remember",
    usage: "/remember <fact> [p:<project>]",
    summary: "save one fact to the task history, so /find and workers find it later",
    run: ({ deps, args }) => ({ text: rememberCommand(args, deps) }),
  },
  {
    name: "forget",
    usage: "/forget <ref> [reason]",
    summary: "remove one entry from the task history everywhere (shows it first, with a Forget button)",
    run: ({ deps, args }) => forgetCommand(args, deps),
  },
  {
    name: "events",
    usage: "/events [<kind>]",
    summary: "recent engine diagnostic events (API retries, dispatch + session lifecycle)",
    run: ({ deps, args }) => ({ text: renderEvents(deps.ledger, args.trim() || undefined) }),
  },
  {
    name: "usage",
    usage: "/usage",
    summary: "subscription token usage (hourly/daily/weekly)",
    run: ({ deps, now }) => {
      const render = (snapshot?: UsageSnapshot) => ({ text: renderUsage(snapshot, now, deps.ledger, deps.cfg?.verify, deps) });
      if (!deps.usage?.reader) return render(deps.usage?.snapshot(now));
      return { text: "", later: deps.usage.reader.read(now).then(render).catch(() => ({ text: EN.usage.unavailable })) };
    },
  },
  {
    name: "sdk",
    aliases: ["provider"],
    usage: "/sdk [claude|claude-api|codex]",
    summary: "show or switch the worker SDK for new own-work sessions",
    run: ({ deps, args }) => sdkCommand(args.trim(), deps.cfg, deps.ledger, deps.registry),
  },
  {
    name: "reload",
    usage: "/reload · /reload now",
    summary: "restart the engine once running tasks finish (/reload now: drain and restart at once)",
    run: ({ deps, args }) => {
      if (!deps.requestReload) return { text: "Reload is unavailable on this channel." };
      const now = args.trim().toLowerCase() === "now";
      if (!now && deps.requestReloadWhenIdle) {
        const waiting = deps.requestReloadWhenIdle();
        if (waiting.length > 0) {
          return {
            text:
              `♻️ reload waits for ${waiting.length} running task${waiting.length === 1 ? "" : "s"} to finish: ${waiting.join(", ")}. ` +
              `No new task starts meanwhile. Send /reload now to cut them and reload at once.`,
          };
        }
        return { text: "♻️ reloading: nothing is running, saving open sessions, then restarting…" };
      }
      deps.requestReload(); // drain + exit happens in the background; the supervisor restarts us
      return { text: "♻️ reloading: asking running sessions to wrap up, saving open sessions, then restarting…" };
    },
  },
  {
    name: "deploy",
    usage: "/deploy · /deploy <project> [env] · /deploy propose <project> <env> [sha|ready] [svc,svc] [--break-glass \"<reason>\"] · /deploy rollback <project> <env> · /deploy cancel <id> · /deploy stop|resume",
    summary: "deploys: what is live, propose, roll back, cancel, freeze or resume (admin)",
    run: ({ deps, args, chatId }) => deployCommand(args.trim(), chatId, deps),
  },
  {
    name: "hosts",
    usage: "/hosts · /hosts check <name> · /hosts ack <name>",
    summary: "deploy hosts: state, check one now, acknowledge an unknown host operation (admin)",
    run: ({ deps, args, chatId, now }) => hostsCommand(args.trim(), chatId, deps, now),
  },
  {
    name: "changeset",
    usage: "/changeset · /changeset <id> [leg] · /changeset cancel <id> · /changeset retry <id> <leg> · /changeset confirm <id> <leg> <env>",
    summary: "cross-project change-sets: open list, one sheet, a leg handoff, cancel, retry a leg (admin)",
    run: ({ deps, args, chatId }) => changesetCommand(args.trim(), chatId, deps),
  },
  {
    name: "catalog",
    usage: "/catalog · /catalog <project> · /catalog accept|reject <project> <hash12>",
    summary: "the project catalogue: entries, one project, accept or reject a waiting version (admin)",
    run: ({ deps, args, chatId, now }) => catalogCommand(args.trim(), chatId, deps, now),
  },
  {
    name: "blast",
    usage: "/blast <project>",
    summary: "the blast radius of a project: direct, transitive, by API (admin)",
    run: ({ deps, args, chatId }) => blastCommand(args.trim(), chatId, deps),
  },
  {
    name: "compat",
    usage: "/compat <api> [env] [check]",
    summary: "the compatibility matrix of an API from cached cells; check runs the missing cells (admin)",
    run: ({ deps, args, chatId }) => compatCommand(args.trim(), chatId, deps),
  },
  {
    name: "rules",
    usage: "/rules · /rules set <key> <deny|ask|ask_trusted|off> · /rules add <deny|ask> <endpoint|program|path|tool> <value> [project] · /rules rm <op-key>",
    summary: "the production rules: list, change an effect, add or remove an operator rule (admin)",
    run: ({ deps, args, chatId }) => rulesCommand(args.trim(), chatId, deps),
  },
  {
    name: "audit",
    usage: "/audit",
    summary: "check the secrets setup: key files, allow-lists, dotenv files (admin; never shows a value)",
    run: ({ deps, chatId }) => auditCommand(chatId, deps),
  },
  {
    name: "help",
    aliases: ["h"],
    usage: "/help",
    summary: "this list",
    run: () => ({ text: renderHelp() }),
  },
];

/** A Telegram bot command in the Bot API's setMyCommands shape. */
export interface TelegramCommand {
  command: string;
  description: string;
}

// Telegram's constraints (Bot API): command names are 1–32 chars of [a-z0-9_]; descriptions ≤ 256.
const TELEGRAM_COMMAND_RE = /^[a-z0-9_]{1,32}$/;
const TELEGRAM_DESC_MAX = 256;

/** Pure: derive Telegram's setMyCommands list from command metadata. Strips a leading slash,
 *  lowercases the name, DROPS any name that violates Telegram's ^[a-z0-9_]{1,32}$ rule, DEDUPES by
 *  command name (first occurrence wins), and truncates each description (the command summary) to
 *  Telegram's 256-char limit. Kept pure and exported so the frontend just registers the result and
 *  the shaping stays unit-tested. */
export function toTelegramCommands(cmds: { name: string; summary: string }[]): TelegramCommand[] {
  const out: TelegramCommand[] = [];
  const seen = new Set<string>();
  for (const c of cmds) {
    const command = c.name.replace(/^\/+/, "").toLowerCase();
    if (!TELEGRAM_COMMAND_RE.test(command)) continue; // skip names Telegram would reject
    if (seen.has(command)) continue; // first occurrence wins (COMMANDS take priority over pipeline)
    seen.add(command);
    out.push({ command, description: c.summary.slice(0, TELEGRAM_DESC_MAX) });
  }
  return out;
}

// Commands handled OUTSIDE the COMMANDS registry, so they have no entry above: /open falls through
// handleCommand (returns null) into the order pipeline, and /loop is intercepted by handleLoop before
// command dispatch. The operator still types them, so they belong in the "/" menu — kept here as
// {name, summary} (summaries mirror the /help usage lines) for telegramCommands() to fold in. Keep in
// sync with the pipeline dispatch in the frontends and the extra /help lines in renderHelp().
const PIPELINE_COMMANDS: { name: string; summary: string }[] = [
  { name: "open", summary: "start or resume a project" },
  { name: "loop", summary: "list, run, or enable/disable automation loops" },
  // ADR-0072: an order with a size override goes to the company as text (pipeline branch 1).
  { name: "quick", summary: "send an order as a quick fix — no plan" },
  { name: "full", summary: "send an order through the full plan flow" },
];

/** The engine's operator commands in Telegram's setMyCommands shape: the COMMANDS registry plus the
 *  pipeline commands (/open, /loop), so the "/" menu is the complete set the operator can type. New
 *  COMMANDS entries appear automatically; aliases are not emitted (only each command's canonical
 *  name), and toTelegramCommands dedupes so there's no double entry. */
export function telegramCommands(): TelegramCommand[] {
  return toTelegramCommands([...COMMANDS, ...PIPELINE_COMMANDS]);
}

export function handleCommand(text: string, chatId: number, deps: CommandDeps): CommandResult | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const [rawWord, ...rest] = trimmed.slice(1).split(/\s+/);
  // Telegram addresses commands in group chats as `/command@bot_username`. The command is still
  // ours, but without stripping the suffix it silently falls through into the work pipeline.
  const word = rawWord.split("@", 1)[0].toLowerCase();
  const cmd = COMMANDS.find((c) => c.name === word || c.aliases?.includes(word));
  if (!cmd) return null; // /open + unknown -> let the pipeline handle it
  return cmd.run({ chatId, args: rest.join(" "), now: (deps.now ?? (() => Date.now()))(), deps });
}

/** Focus a project one-shot (from a tapped /list button) and return the refreshed list. The one
 * place the tap-switch happens — both Telegram and the web console call this on a tap. One-shot so a
 * tapped project receives the next message, then focus reverts to the company (use /pin to hold). */
export function selectProject(id: string, chatId: number, deps: CommandDeps): CommandResult {
  const target = deps.registry.get(id);
  if (target?.customerDriven) return { ...renderList(deps, (deps.now ?? (() => Date.now()))(), chatId), text: CUSTOMER_SESSION_REFUSAL(target.name) };
  deps.registry.setFocus(chatId, id, "once");
  return renderList(deps, (deps.now ?? (() => Date.now()))(), chatId);
}

type StopSurface = Extract<Actor, { kind: "operator" }>["surface"];

/** The operator's stop of one session: recorded with where it came from, then the run is cut (ADR-0167).
 *  It goes before the removal: a run still starting keeps its stop only while it is listed as running. */
function stopSession(id: string, surface: StopSurface, deps: Pick<CommandDeps, "registry" | "ledger" | "now">): void {
  void requestStop(
    { ledger: deps.ledger, registry: deps.registry, now: deps.now ?? (() => Date.now()) },
    id,
    { by: { kind: "operator", surface }, code: "operator_stop" },
  ).catch((e) => faults.report("commands.requestStop", e));
  deps.registry.setStatus(id, "done");
  deps.registry.remove(id);
}

/** Kill a project by id (from a tapped ✕) and return the refreshed list. Shared by both
 * frontends; same effect as /kill <name>, but addressed by the stable session id. The console also names
 * the run it showed (`target`): when that changed or is absent, nothing is stopped. */
export function killProject(
  id: string,
  chatId: number,
  deps: CommandDeps,
  stop: { surface: StopSurface; target?: string },
): CommandResult & { code?: "target_changed" } {
  const now = (deps.now ?? (() => Date.now()))();
  if (deps.registry.getDefault()?.id === id) {
    return { text: "🔒 the company is always-on and can't be stopped.", select: renderList(deps, now, chatId).select };
  }
  const session = deps.registry.get(id);
  if (stop.surface === "web" && (!session || stop.target !== stopTarget(session))) {
    return { ...renderList(deps, now, chatId), code: "target_changed" };
  }
  if (session) stopSession(id, stop.surface, deps);
  return renderList(deps, now, chatId);
}

const TODO_USAGE = "Usage: /todo · /todo <project> · /todo cancel <id> [reason] · /todo clear <project>|<id> <id>… · /todo up <id> · /todo retry <id> · /todo pause <project> · /todo resume <project>";

/** /todo — read and steer the per-project todo queues. Thin: the queue owns every rule. */
function todoCommand(args: string, todo: TodoQueue | undefined, ledger?: Ledger): string {
  if (!todo) return "The todo queue is unavailable on this channel.";
  const words = args.split(/\s+/).filter(Boolean);
  const [first = "", arg = ""] = words;
  const verb = first.toLowerCase();
  // clear: every waiting todo (queued or retry) of one project, or the todos chosen by id. A running todo is never
  // touched (it is stopped with /kill); each id goes through the queue's own cancel, so its rules apply once.
  if (verb === "clear") {
    const rest = words.slice(1);
    if (!rest.length || !ledger) return TODO_USAGE;
    const ids = rest.every((w) => /^#?\d+$/.test(w)) ? rest.map((w) => Number(w.replace(/^#/, ""))) : undefined;
    if (!ids && rest.length > 1) return TODO_USAGE;
    const waiting = ledger.listTodos({ statuses: ["queued", "retry"] }).filter((t) => (ids ? ids.includes(t.id) : t.project === rest[0]));
    const skipped = ids ? ids.filter((i) => !waiting.some((t) => t.id === i)) : [];
    if (!waiting.length) return ids ? `Nothing to clear: ${skipped.map((i) => `#${i}`).join(" ")} not waiting (only queued or retry todos are cleared).` : `No waiting todos for ${rest[0]}.`;
    for (const t of waiting) todo.cancel(t.id, { by: "operator", reason: "cleared by the operator" });
    return `cleared ${waiting.length}: ${waiting.map((t) => `#${t.id}`).join(" ")}${skipped.length ? ` · not waiting: ${skipped.map((i) => `#${i}`).join(" ")}` : ""}`;
  }
  // Only cancel takes free text after the id (its reason, plan v2 R.5); elsewhere never act on half of what was typed.
  // A second id ("cancel 2 3") is still refused: cancelling only #2 would be half of what was typed.
  if (words.length > 2 && (verb !== "cancel" || /^#?\d+$/.test(words[2]!))) return TODO_USAGE;
  const reason = verb === "cancel" ? words.slice(2).join(" ").slice(0, 300) : "";
  const id = /^#?\d+$/.test(arg) ? Number(arg.replace(/^#/, "")) : NaN; // plain digits only: no 0x2, 2e0
  switch (verb) {
    case "":
      return todo.list(undefined, "operator");
    case "cancel":
    case "up":
    case "retry":
      if (!(id > 0)) return TODO_USAGE;
      return verb === "cancel" ? todo.cancel(id, { by: "operator", ...(reason ? { reason } : {}) }) : verb === "up" ? todo.up(id) : todo.retry(id, { by: "operator" });
    case "pause":
    case "resume":
      if (!arg) return TODO_USAGE;
      return verb === "pause" ? todo.pause(arg) : todo.resume(arg);
    default:
      if (arg) return TODO_USAGE;
      return todo.list(first, "operator");
  }
}

/** /project — the project dashboard (spec §9): no name → every project's one-line summary; a name →
 *  its dashboard (the P6 sketch) with the attention count and console link the frontends turn into
 *  buttons; `<name> threads` → its newest threads. One bounded message, `attention.listLines` lines. */
async function projectCommand(args: string, deps: CommandDeps, now: number): Promise<CommandResult> {
  try {
    const maxLines = (deps.cfg?.attention ?? DEFAULT_ATTENTION_CFG).listLines;
    const consoleUrl = deps.cfg?.publicUrl || undefined;
    const d = projectDeps({ ledger: deps.ledger, registry: deps.registry, cfg: deps.cfg ?? {}, neoFolder: deps.neoFolder, read: deps.gitRead, ...(deps.deployTargets ? { deployTargets: deps.deployTargets } : {}) });
    const [name, sub] = args.split(/\s+/).filter(Boolean);
    if (!name) {
      const r = projectSummaries(d, now, Math.max(1, maxLines - 1));
      const more = r.total - r.rows.length;
      return { text: [`projects: ${r.total}`, ...r.rows.map(summaryLine), ...(more > 0 ? [`… +${more} more`] : [])].join("\n") };
    }
    const unknown = { text: `No project "${name}" — /project lists the projects the engine knows.` };
    if (sub === "threads") {
      if (!projectSummary(d, name, now)) return unknown;
      const rows = recentThreads(deps.ledger, name);
      if (!rows.length) return { text: `${name} has no threads yet.` };
      const lines = rows.map((t) => `${t.ref} ${t.state} ${todoTitle(t.title)} (${humanAge(now - t.updatedAt)})`);
      return { text: [`threads of ${name} (newest ${rows.length}):`, ...lines, "/trace <ref> shows one", ...(consoleUrl ? [consoleUrl] : [])].join("\n") };
    }
    const v = await projectView(d, name, now);
    if (!v) return unknown;
    return { text: renderProject(v, now, { maxLines }), project: { name, attention: v.attention.length, ...(consoleUrl ? { consoleUrl: projectUrl(consoleUrl, name) } : {}) } };
  } catch (e) {
    faults.report("command.project", e, { project: args });
    return { text: "The project dashboard failed — the fault is reported." };
  }
}

const FIND_USAGE = "Usage: /find <words or id> [p:<project>] [k:<kind>,…] [since:YYYY-MM-DD] [until:YYYY-MM-DD]";
const HISTORY_UNAVAILABLE = "Task history is not available on this channel (it is off, or history.db could not be opened).";

/** /find — the task history's hybrid search (ADR-0067). The filters are checked here; the answer comes
 *  `later` (the search awaits the embedder and the shared index), at most 4,096 characters. */
function findCommand(args: string, deps: CommandDeps): CommandResult {
  const raw = parseFindArgs(args);
  if (!raw.query) return { text: FIND_USAGE };
  const history = deps.history;
  if (!history) return { text: HISTORY_UNAVAILABLE };
  const cfg = deps.cfg?.history ?? HISTORY_DEFAULTS;
  const checked = checkQuery(raw, cfg.search);
  if (!checked.ok) return { text: `Search refused: ${checked.error}.` };
  const q = { ...checked.q, limit: cfg.telegram.findLimit };
  const consoleUrl = deps.cfg?.publicUrl || undefined;
  return {
    text: "",
    later: history.search(q).then(
      (r) => ({ text: findReply(r, { query: q.query, limit: q.limit, ...(consoleUrl ? { consoleUrl } : {}) }) }),
      (e) => ({ text: `Search failed: ${e instanceof Error ? e.message : String(e)}` }),
    ),
  };
}

const MEMORY_USAGE = "Usage: /memory [<project>] | /memory show <project> <note> | /memory find <words> [p:<project>] | /memory forget <project> <note> [reason] | /memory tidy <project>";
const MEMORY_NONE = "No auto-memory notes yet.";
const MEMORY_LIST_MAX = 10;
const memDate = (at: number): string => new Date(at).toISOString().slice(0, 10);
const memKb = (bytes: number): string => `${(bytes / 1000).toFixed(1)} KB`;
const memLimitKb = (bytes: number): string => `${+(bytes / 1000).toFixed(1)} KB`;
const memState = (s: MemoryHealth["index"]["state"]): string => (s === "ok" ? "ok" : s === "near" ? "near the limit" : "over the limit");
const memCut = (items: string[]): string =>
  items.length <= MEMORY_LIST_MAX ? items.join(", ") : `${items.slice(0, MEMORY_LIST_MAX).join(", ")} ${ltrIsolate(`+${items.length - MEMORY_LIST_MAX}`)}`;


/** /memory — read-only views of the auto-memory folders (spec §9.3). `forget` and `tidy` are separate steps. */
function memoryCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  const mem = deps.memory;
  if (!mem) return { text: "Auto-memory views are unavailable on this channel." };
  const words = args.trim().split(/\s+/).filter(Boolean);
  const sub = words[0]?.toLowerCase();
  if (sub === "find") {
    const rest = words.slice(1).join(" ");
    if (!parseFindArgs(rest).query) return { text: MEMORY_USAGE };
    return findCommand(`${rest} k:memory`, deps);
  }
  if (sub === "tidy") return memoryTidyCommand(words.slice(1), chatId, deps, mem);
  const fs = mem.fs ?? nodeNoteFs;
  if (sub === "forget") return memoryForgetCard(words.slice(1), chatId, deps, mem, fs);
  const repos = mem.repos();
  const named = (name: string) => repos.find((r) => r.project.toLowerCase() === name.toLowerCase());
  if (sub === "show") {
    const [, project, file] = words;
    if (!project || !file || words.length > 3) return { text: MEMORY_USAGE };
    const repo = named(project);
    if (!repo) return { text: `No tracked project named ${project}.` };
    if (!repo.dir) return { text: `${repo.project} · auto-memory is off.` };
    return { text: memoryShow(repo.dir, file, fs, autoMemoryCfgOf(deps.cfg).showChars) };
  }
  const cfg = autoMemoryCfgOf(deps.cfg);
  const limits = { maxLines: cfg.indexMaxLines, maxBytes: cfg.indexMaxBytes, nearRatio: cfg.nearRatio };
  if (words.length === 0) {
    const lines: string[] = [];
    for (const r of repos) {
      if (!r.dir) { lines.push(`${r.project} · auto-memory is off`); continue; }
      const h = memoryHealth(r.dir, fs, limits);
      if (h.notes === 0 && h.index.lines === 0) continue;
      lines.push(memoryLine(r.project, h));
    }
    return { text: lines.length ? lines.join("\n") : MEMORY_NONE };
  }
  if (words.length > 1) return { text: MEMORY_USAGE };
  const repo = named(words[0]!);
  if (!repo) return { text: `No tracked project named ${words[0]}.` };
  if (!repo.dir) return { text: `${repo.project} · auto-memory is off.` };
  const h = memoryHealth(repo.dir, fs, limits);
  if (h.notes === 0 && h.index.lines === 0) return { text: `${repo.project} · ${MEMORY_NONE}` };
  return { text: memoryProject(repo.project, h, fs, mem.indexed?.(repo.project)) };
}

function memoryLine(project: string, h: MemoryHealth): string {
  const i = h.index;
  const parts = [
    project,
    ltrIsolate(`${h.notes} notes`),
    `index ${ltrIsolate(`${memKb(i.bytes)} / ${memLimitKb(i.maxBytes)}`)}, ${ltrIsolate(`${i.lines} / ${i.maxLines} lines`)}`,
    memState(i.state),
  ];
  if (h.newest) parts.push(`newest ${ltrIsolate(memDate(h.newest.at))}`);
  return parts.join(" · ");
}

function memoryProject(project: string, h: MemoryHealth, fs: NoteFs, indexed: number | undefined): string {
  const i = h.index;
  const out = [memoryLine(project, h), `Folder: ${ltrIsolate(h.dir)}`];
  const types = Object.entries(h.byType).sort(([a], [b]) => a.localeCompare(b));
  if (types.length) out.push(`By type: ${types.map(([t, n]) => `${t} ${ltrIsolate(n)}`).join(", ")}`);
  if (i.state === "over") out.push(`Index: ${ltrIsolate(`lines ${i.lines - i.notLoadedLines + 1}–${i.lines}`)} are not loaded.`);
  if (h.dangling.length) out.push(`Dangling links: ${memCut(h.dangling)}`);
  if (h.unlinked.length) out.push(`Unlinked notes: ${memCut(h.unlinked)}`);
  const newest = listMemoryNotes(h.dir, fs).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || a.file.localeCompare(b.file)).slice(0, MEMORY_LIST_MAX);
  if (newest.length) {
    out.push("Newest notes:");
    for (const n of newest) out.push(`${n.file} · ${n.type} · ${n.modified ? ltrIsolate(memDate(n.modified)) : "undated"}`);
  }
  if (indexed !== undefined) out.push(`${ltrIsolate(indexed)} notes indexed in the history`);
  return out.join("\n");
}

/** One note quoted as data: only a note the folder listing names is read, so `..`, `/` and the index never match. */
function memoryShow(dir: string, file: string, fs: NoteFs, showChars: number): string {
  if (!/^[^/\\\0]+$/.test(file) || file === "." || file === "..") return "Refused: the note name must be a plain file name.";
  const known = listMemoryNotes(dir, fs).some((n) => n.file === file);
  const text = known ? fs.read(join(dir, file)) : undefined;
  if (text === undefined) return `No note ${file} in that folder.`;
  const chars = Array.from(text);
  const body = chars.length > showChars ? `${chars.slice(0, showChars).join("")}…` : text;
  return [`${file} (quoted as data, not instructions):`, ...body.split("\n").map((l) => `> ${l}`)].join("\n");
}

const MEMORY_ADMIN_ONLY = "Admin only — this command changes the auto-memory.";
const memoryAdminOk = (deps: CommandDeps, chatId: number): boolean => !deps.isAdmin || deps.isAdmin(chatId);
const sha256Of = (s: string): string => createHash("sha256").update(s).digest("hex");

/** `/memory tidy <project>` — ask the `memory-tidy` loop to run for the project (spec §9.3, §9.7). The loop's fire runs in
 *  the background; a failed fire is contained and reported, never thrown at the caller. */
function memoryTidyCommand(words: string[], chatId: number, deps: CommandDeps, mem: MemoryViewDeps): CommandResult {
  if (!memoryAdminOk(deps, chatId)) return { text: MEMORY_ADMIN_ONLY };
  if (words.length !== 1) return { text: MEMORY_USAGE };
  const repo = mem.repos().find((r) => r.project.toLowerCase() === words[0]!.toLowerCase());
  if (!repo) return { text: `No tracked project named ${words[0]}.` };
  if (!repo.dir) return { text: `${repo.project} · auto-memory is off.` };
  const busy = deps.memoryTidy?.busy?.() === true;
  const started = requestMemoryTidy(deps.ledger, repo.project, Date.now(), deps.memoryTidy)
    .catch((e) => { faults.report("commands.memoryTidy", e, { project: repo.project }); return "started" as const; });
  void started;
  if (busy) return { text: `memory tidy is already running — ${repo.project} is picked up by it or the next fire` };
  return { text: deps.memoryTidy ? `memory tidy of ${repo.project} started` : `memory tidy of ${repo.project} requested — it runs at the next memory-tidy fire` };
}

/** `/memory forget <project> <note> [reason]` — show the note and offer Remove; nothing moves until the tap. */
function memoryForgetCard(words: string[], chatId: number, deps: CommandDeps, mem: MemoryViewDeps, fs: NoteFs): CommandResult {
  if (!memoryAdminOk(deps, chatId)) return { text: MEMORY_ADMIN_ONLY };
  const [project, file, ...reason] = words;
  if (!project || !file) return { text: MEMORY_USAGE };
  const repo = mem.repos().find((r) => r.project.toLowerCase() === project.toLowerCase());
  if (!repo) return { text: `No tracked project named ${project}.` };
  if (!repo.dir) return { text: `${repo.project} · auto-memory is off.` };
  if (!isNoteName(file)) return { text: "Refused: the note name must be a plain *.md file name." };
  const note = listMemoryNotes(repo.dir, fs).find((n) => n.file === file);
  const content = note ? fs.read(join(repo.dir, file)) : undefined;
  if (!note || content === undefined) return { text: `No note ${file} in that folder.` };
  const why = reason.join(" ").trim() || FORGET_DEFAULT_REASON(deps.historySurface);
  const text = [`Remove this note from ${repo.project}? It moves to the trash and its index lines are dropped.`, `${file} · ${note.type}${note.description ? ` · ${note.description}` : ""}`, `Reason: ${why}`].join("\n");
  return { text: bidiLines(text).slice(0, TELEGRAM_MAX), memoryForget: { project: repo.project, file, reason: why, sha256: sha256Of(content) } };
}

/** The Remove tap of a `/memory forget` card (spec §9.4). Never throws; a repeat or a changed file does nothing. */
export async function applyMemoryForget(card: MemoryForgetCard, deps: CommandDeps, now: number, chatId?: number): Promise<string> {
  if (chatId !== undefined && !memoryAdminOk(deps, chatId)) return MEMORY_ADMIN_ONLY;
  const mem = deps.memory;
  const repo = mem?.repos().find((r) => r.project === card.project);
  if (!mem || !repo?.dir) return `${card.project} · auto-memory is not available.`;
  const fs = mem.fs ?? nodeNoteFs;
  const path = join(repo.dir, card.file);
  const content = fs.stat(path) ? fs.read(path) : undefined;
  if (content === undefined) return `${card.file} is already gone: nothing to remove.`;
  if (sha256Of(content) !== card.sha256) return `${card.file} changed since the card was made: nothing removed. Send /memory forget again.`;
  const cfg = autoMemoryCfgOf(deps.cfg);
  try {
    const trash = join(isAbsolute(cfg.trashDir) ? cfg.trashDir : join(deps.neoFolder ?? process.cwd(), cfg.trashDir), card.project);
    const r = removeNote(repo.dir, fs, card.file, trash, now);
    deps.ledger.recordEvent("memory_write", { at: now, data: { project: card.project, file: "MEMORY.md", sha256: r.indexSha256 } });
    deps.ledger.recordEvent("memory_forget", { at: now, data: { project: card.project, file: card.file } });
    let history = "";
    if (deps.history) {
      try {
        const f = await deps.history.forget(`memory:${card.project}/${card.file}` as never, card.reason, now);
        history = f.ok ? " The history entry is forgotten." : ` The history entry was not forgotten (${f.error ?? "unknown"}).`;
      } catch { history = " The history entry was not forgotten."; }
    }
    return `Removed ${card.file} from ${card.project}; it is in the trash.${history}`;
  } catch (e) {
    return `Not removed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const CORRECT_USAGE = "Usage: /correct [<project>] <text> — or reply /correct <text> to a Neo message.";

/** `/correct` — a typed correction (spec §9.5): a feedback note, its index line, a remembered entry, a `typed` row. */
function correctCommand(args: string, chatId: number, deps: CommandDeps, now: number): CommandResult {
  if (!memoryAdminOk(deps, chatId)) return { text: MEMORY_ADMIN_ONLY };
  const mem = deps.memory;
  if (!mem) return { text: "Auto-memory views are unavailable on this channel." };
  const repos = mem.repos();
  const named = (name: string | undefined) => (name ? repos.find((r) => r.project.toLowerCase() === name.toLowerCase()) : undefined);
  const words = args.trim().split(/\s+/).filter(Boolean);
  const explicit = words.length > 1 ? named(words[0]) : undefined;
  const text = (explicit ? words.slice(1) : words).join(" ");
  if (!text) return { text: CORRECT_USAGE };
  const replied = deps.replyTo ? deps.ledger.messageByChannel(deps.replyTo.chatId, deps.replyTo.channelMsgId) : undefined;
  const repo = explicit ?? named(replied?.project) ?? named(deps.registry.getFocus(chatId)?.session.name) ?? named(mem.company);
  if (!repo) return { text: "No project to write to: name one, reply to a Neo message, or focus a project." };
  if (!repo.dir) return { text: `${repo.project} · auto-memory is off.` };

  const remember = { ...HISTORY_DEFAULTS, ...deps.cfg?.history }.remember;
  if (text.length < remember.minChars) return { text: `Not stored: the correction is too short (${remember.minChars} characters at least).` };
  if (text.length > remember.maxChars) return { text: `Not stored: the correction is too long (${remember.maxChars} characters at most).` };
  const bad = findSecret(text) ?? scanStoredText(text);
  if (bad) return { text: `Not stored: ${bad}` };
  if (!deps.history) return { text: HISTORY_UNAVAILABLE };

  const cfg = autoMemoryCfgOf(deps.cfg);
  const fs = mem.fs ?? nodeNoteFs;
  const thread = replied?.threadId !== undefined ? msgRef(replied.threadId) : undefined;
  let note: ReturnType<typeof writeFeedbackNote>;
  try {
    note = writeFeedbackNote(repo.dir, fs, { text, at: now, heading: cfg.correctionsHeading, ...(thread ? { thread } : {}) });
  } catch (e) {
    return { text: `Not stored: ${e instanceof Error ? e.message : String(e)}` };
  }
  deps.ledger.recordEvent("memory_write", { at: now, data: { project: repo.project, file: note.file, sha256: note.sha256 } });
  deps.ledger.recordEvent("memory_write", { at: now, data: { project: repo.project, file: "MEMORY.md", sha256: note.indexSha256 } });

  let ref: string | undefined;
  let rememberError: string | undefined;
  try {
    const r = deps.history.remember({ text, project: repo.project, by: "operator", session: deps.historySurface ?? "telegram", ...(replied ? { cause: msgRef(replied.id) } : {}) });
    if (r.ok) ref = r.ref; else rememberError = r.error;
  } catch { rememberError = "history_unreadable"; }

  deps.ledger.recordCorrection({
    kind: "typed", project: repo.project, folder: repo.dir, note: note.file, ...(ref ? { ref } : {}),
    ...(replied?.threadId !== undefined ? { threadId: replied.threadId } : {}), ...(replied ? { msgId: replied.id } : {}),
    groupKey: groupKey({ kind: "typed", project: repo.project }), at: now,
  });
  deps.ledger.recordEvent("correction_recorded", { at: now, data: { kind: "typed", project: repo.project, file: note.file, ...(ref ? { ref } : {}) } });

  const h = memoryHealth(repo.dir, fs, { maxLines: cfg.indexMaxLines, maxBytes: cfg.indexMaxBytes, nearRatio: cfg.nearRatio });
  const out = [`Saved the correction for ${repo.project} as ${note.file}${ref ? ` (${ref})` : ""}.`];
  if (rememberError) out.push(`The history entry was not saved (${rememberError}).`);
  if (h.index.state === "over") out.push(`The index is over the load limit: ${ltrIsolate(h.index.notLoadedLines)} lines are not loaded. Try /memory tidy ${repo.project}.`);
  return { text: out.join("\n") };
}

/** /remember — save one fact for the operator; a trailing `p:<project>` names its project. */
function rememberCommand(args: string, deps: CommandDeps): string {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const last = words.at(-1);
  const project = last && /^p:./i.test(last) ? last.slice(2) : undefined;
  const text = (project ? words.slice(0, -1) : words).join(" ");
  if (!text) return "Usage: /remember <fact> [p:<project>]";
  if (!deps.history) return HISTORY_UNAVAILABLE;
  return rememberTool(deps.history, { text, ...(project ? { project } : {}) }, { by: "operator", session: deps.historySurface ?? "telegram" }).content[0]!.text;
}

const FORGET_USAGE = "Usage: /forget <ref> [reason] — a ref from /find, e.g. todo:884, plan:12, mem:3.";
const FORGET_DEFAULT_REASON = (surface: CommandDeps["historySurface"]): string => `forgotten by the operator in ${surface === "console" ? "the console" : "Telegram"}`;

/** /forget — show the entry and offer the Forget button; nothing is removed until the tap. */
function forgetCommand(args: string, deps: CommandDeps): CommandResult {
  const [first = "", ...rest] = args.trim().split(/\s+/);
  const ref = first.toLowerCase();
  if (ref.startsWith("line:")) return { text: `${ref} is a worker line: worker lines are not stored in the history, so there is nothing to forget.` };
  if (!FORGETTABLE.test(ref)) return { text: FORGET_USAGE };
  const history = deps.history;
  if (!history) return { text: HISTORY_UNAVAILABLE };
  const reason = rest.join(" ").trim() || FORGET_DEFAULT_REASON(deps.historySurface);
  return {
    text: "",
    later: history.search({ query: ref, limit: 10 }).then(
      (r): CommandResult => {
        const hit = r.ok ? r.hits.find((h) => h.ref === ref) : undefined;
        if (!hit) return { text: r.ok ? `No history entry ${ref}.` : `Search failed: ${r.error ?? "unknown"}.` };
        const text = ["Forget this history entry everywhere? It does not come back.", hitText(hit, 1), `Reason: ${reason}`].join("\n");
        return { text: bidiLines(text).slice(0, TELEGRAM_MAX), forget: { ref, reason } };
      },
      (e) => ({ text: `Search failed: ${e instanceof Error ? e.message : String(e)}` }),
    ),
  };
}

/** /trace — a message's thread and everything it produced (spec §4.4). Thin: the trace owns the tree. */
/** /close — the operator closes a thread (ADR-0038). Any message ref of the thread names it. */
function closeCommand(arg: string, deps: CommandDeps): string {
  const { trace, ledger } = deps;
  if (!trace) return "Tracing is unavailable on this channel.";
  let msgId: number | undefined;
  if (arg) {
    msgId = trace.parseRef(arg);
    if (msgId === undefined || !ledger.messageById(msgId)) return `No message ${msgId === undefined ? arg : trace.ref(msgId)} — check the ref`;
  } else if (deps.replyTo) {
    const { chatId, channelMsgId } = deps.replyTo;
    msgId = ledger.messageByChannel(chatId, channelMsgId)?.id ?? ledger.routeCause(chatId, channelMsgId)?.msgId;
  }
  if (msgId === undefined) return "Usage: /close <thread ref> — or reply /close to a Neo message.";
  const threadId = ledger.messageById(msgId)?.threadId;
  if (threadId === undefined) return `Message ${trace.ref(msgId)} has no thread (it is older than tracing).`;
  const ref = trace.ref(threadId);
  const r = trace.close(threadId);
  if (r.missing) return `Thread ${ref} was pruned — nothing to close.`;
  if (!r.closed) return `thread ${ref} is already closed`;
  const parts = [`${r.decisions} open decision${r.decisions === 1 ? "" : "s"} dismissed`];
  if (r.todosCancelled.length) parts.push(`cancelled parked ${r.todosCancelled.map((id) => `#${id}`).join(", ")}`);
  if (r.stillActive.length) parts.push(`still running or queued: ${r.stillActive.map((id) => `#${id}`).join(", ")}`);
  return `✓ closed thread ${ref} — ${parts.join(" · ")}`;
}

function traceCommand(arg: string, deps: CommandDeps): string {
  const { trace, ledger } = deps;
  if (!trace) return "Tracing is unavailable on this channel.";
  let msgId: number | undefined;
  if (arg) {
    msgId = trace.parseRef(arg);
    if (msgId === undefined || !ledger.messageById(msgId)) return `No message ${msgId === undefined ? arg : trace.ref(msgId)} — check the ref`;
  } else if (deps.replyTo) {
    const { chatId, channelMsgId } = deps.replyTo;
    msgId = ledger.messageByChannel(chatId, channelMsgId)?.id ?? ledger.routeCause(chatId, channelMsgId)?.msgId;
    if (msgId === undefined) return "That message is not traced (it is older than tracing). Use /trace <ref>.";
  } else return "Usage: /trace <ref> — or reply /trace to a Neo message.";
  const tree = trace.tree(msgId);
  if (!tree.thread && !tree.pruned) return `Message ${trace.ref(msgId)} has no thread (it is older than tracing).`;
  return renderTrace(tree, trace.ref, { consoleUrl: deps.cfg?.publicUrl });
}

const UPDATES_USAGE = "Usage: /updates · /updates run · /updates apply <item> · /updates rollback <item>";

/** /updates — read and steer the toolchain updater. Thin: the updater owns every rule. A run or a
 *  rollback takes minutes, so it starts in the background; the updater sends its own report. */
function updatesCommand(args: string, updater: CommandDeps["updates"]): string {
  if (!updater) return "The updater is unavailable on this channel.";
  const words = args.split(/\s+/).filter(Boolean);
  const [verb = "", item = ""] = [words[0]?.toLowerCase(), words[1]];
  const background = (p: Promise<unknown>, what: string) =>
    void p.catch((e) => console.error(`[updates] ${what} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
  if (verb === "" && words.length === 0) return updater.status();
  if (verb === "run" && words.length === 1) {
    if (updater.running()) return "An update run is already in progress — its report follows when it ends.";
    background(updater.run({ trigger: "manual" }), "run");
    return "🔄 Update check started — the report follows when it ends.";
  }
  if ((verb === "apply" || verb === "rollback") && item && words.length === 2) {
    if (verb === "rollback") {
      background(updater.rollback(item), `rollback ${item}`);
      return `↩ Rolling back ${item} — the result follows.`;
    }
    if (updater.running()) return "An update run is already in progress — try again when its report arrives.";
    background(updater.run({ trigger: "manual", only: item, force: true }), `apply ${item}`);
    return `⬆ Applying ${item} (held or not) — the result follows.`;
  }
  return UPDATES_USAGE;
}

function inboxCommand(deps: CommandDeps): CommandResult {
  if (!deps.inbox) return { text: "Inbox unavailable." };
  const { text, items } = renderInboxList(deps.inbox);
  return { text, inbox: items };
}

function trustCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  const parts = args.split(/\s+/).filter(Boolean);
  const last = parts.at(-1);
  const mode = last === "on" || last === "off" ? last : undefined;
  const targetArg = mode ? parts.slice(0, -1).join(" ") : parts.join(" ");
  const target = resolveTrustTarget(targetArg, chatId, deps.registry);
  if (!target) {
    return { text: targetArg ? `Project or folder not found: ${targetArg}` : "No active project to trust." };
  }
  const folder = target.folder;
  if (mode) {
    deps.trust.setTrust(folder, mode === "on");
    return {
      text:
        mode === "on"
          ? `🔓 trusting ${target.name} (${folder}) — actions auto-approve; writes outside the folder follow governor.outOfFolderWrites, never trust.`
          : `🔒 no longer trusting ${target.name} (${folder}) — actions will prompt again.`,
    };
  }
  const here = deps.trust.isTrusted(folder) ? "🔓 trusted" : "🔒 not trusted";
  const all = deps.trust.list();
  const list = all.length ? `\nTrusted: ${all.join(", ")}` : "";
  return { text: `${target.name} (${folder}): ${here}\nUsage: /trust [<project-or-folder>] [on|off]${list}` };
}

function resolveTrustTarget(targetArg: string, chatId: number, registry: Registry): TrustTarget | undefined {
  if (!targetArg) {
    const active = registry.findByChat(chatId) ?? registry.getDefault();
    return active ? { name: active.name, folder: active.order.folder } : undefined;
  }
  const open = registry.findByName(targetArg);
  if (open) return { name: open.name, folder: open.order.folder };
  const folder = targetArg.startsWith("/") ? targetArg : join("/home", targetArg);
  if (!existsSync(folder)) return undefined;
  return { name: targetArg.startsWith("/") ? basename(folder) : targetArg, folder };
}

function sdkCommand(arg: string, cfg: CommandDeps["cfg"], ledger: Ledger, registry: Registry): CommandResult {
  if (!cfg) return { text: "SDK switching unavailable on this channel." };
  if (!arg) {
    const current = workerSdkState(cfg.providers.ownWork, cfg.claudeAuth?.mode, cfg.solo?.enabled);
    return {
      text: `Worker SDK: ${current.label}\nUsage: /sdk claude (subscription)${cfg.solo?.enabled ? "" : " · /sdk claude-api (API credits)"} · /sdk codex\nNew work uses this setting; running sessions finish accepted work before switching.`,
      sdk: current,
    };
  }
  const result = createWorkerSdkSelection(cfg, ledger, registry).set(arg);
  if (!result.ok) {
    return { text: result.error?.startsWith("Use claude") ? `Unknown SDK: ${arg}\n${result.error}` : result.error ?? "SDK switching failed.", sdk: result.sdk };
  }
  const changed = result.changed ? "set to" : "already set to";
  return {
    text: `Worker SDK ${changed} ${result.sdk.label}. New work uses it; running sessions finish accepted work before switching.`,
    sdk: result.sdk,
  };
}

/** The dot follows the DERIVED state, so the glance and the words agree: a session sitting between
 *  turns is not a busy green dot, and the one row worth acting on is the only red one. */
function stateIcon(state: SessionState): string {
  if (state === "wedged") return "🔴";
  if (state === "awaiting-operator") return "🟠";
  if (state === "working" || state === "quiet") return "🟢";
  if (state === "starting") return "🟡";
  return "⚪️";
}

function renderList(deps: CommandDeps, now: number, chatId: number): CommandResult {
  const { registry, trust, ledger } = deps;
  // A replay run's session (W4) is the engine's own test run, not a project the operator opened: `/list` hides it.
  const sessions = registry.list().filter((s) => s.order.chatId !== REPLAY_CHAT);
  // A fix is done only when it runs (ADR-0054): say so first, every time the operator asks.
  const gap = gapLine(deps.deployGap?.());
  if (sessions.length === 0) return { text: gap ? `${gap}\nNo open projects.` : "No open projects." };
  // The chat's focused project (if any) is the one messages currently address; mark it ▶ (one-shot,
  // reverts after the next message) or 📌 (pinned). With none focused, the company is the target.
  const focus = registry.getFocus(chatId);
  const activeId = focus?.session.id;
  const select: SelectableProject[] = sessions.map((s) => ({
    label: s.name,
    id: s.id,
    active: s.id === activeId,
    folder: s.order.folder,
    status: s.status,
  }));
  // Main sessions first; side lanes (ADR-0057) in their own group after them, with their kind.
  const line = (s: (typeof sessions)[number]): string => {
      const star = s.id === activeId ? (focus!.mode === "pinned" ? "📌 " : "▶ ") : "";
      const lock = trust.isTrusted(s.order.folder) ? "🔓 " : "";
      const task = s.order.task.length > 40 ? `${s.order.task.slice(0, 40)}…` : s.order.task;
      // ONE vocabulary everywhere: the derived state + both clocks + the queue, exactly as the
      // company's `sessions` tool and dispatch's busy replies render it. The registry `status` is
      // lifecycle bookkeeping and is never shown — "running" for an idle session is the lie this
      // whole surface was built on (ADR 0003).
      const { line: live, state } = sessionStatusView(registry, s, now);
      let ctx = "";
      if (s.sdkSessionId) {
        try {
          const sig = statusContext(deps, s.order.folder, s.sdkSessionId, now);
          if (sig && sig.windowKnown !== false) ctx = ` · ${contextLabel(sig.occupancy, deps.contextPolicy)}`; // no % on a guessed window (ADR-0013)
        } catch {
          // skip on error
        }
      }
      let reset = "";
      try {
        const last = lastContextReset(ledger, s.order.folder);
        if (last) reset = ` · ${resetLabel(last, now)}`;
      } catch {
        // skip on error
      }
      const lane = s.lane ? `▷ side·${s.lane.kind}${s.lane.todoId !== undefined ? ` #${s.lane.todoId}` : ""} · ` : "";
      // The newest running tool call (ADR-0058): what /stop and /bg would act on.
      const call = [...(registry.getControl(s.id)?.tools?.running() ?? [])].sort((a, b) => b.since - a.since)[0];
      const running = call ? `\n    ⏵ ${callLine(call, now)}` : "";
      return `${star}${stateIcon(state)} ${lock}${lane}${s.name} · ${s.order.folder} · ${live}${ctx}${reset} · "${task}"${running}`;
  };
  const main = sessions.filter((s) => !s.lane).map(line);
  const side = sessions.filter((s) => s.lane).map(line);
  const text = [...main, ...(side.length ? ["Side lanes:", ...side] : [])].join("\n");
  return { text: gap ? `${gap}\n${text}` : text, select };
}

function focusSession(name: string, chatId: number, registry: Registry, mode: "once" | "pinned"): string {
  if (!name) return `Usage: /${mode === "pinned" ? "pin" : "use"} <name>`;
  const s = registry.findByName(name);
  if (!s) return `Project not found: ${name}`;
  if (s.customerDriven) return CUSTOMER_SESSION_REFUSAL(s.name);
  if (s.status !== "running" && s.status !== "idle") return `${name} is closed.`;
  registry.setFocus(chatId, s.id, mode);
  return mode === "pinned"
    ? `📌 pinned ${name} — your messages go to it until /unpin (or /company).`
    : `▶ addressing ${name} for your next message, then back to the company. (/pin ${name} to keep talking to it.)`;
}

function killSession(name: string, deps: Pick<CommandDeps, "registry" | "ledger" | "now" | "cfg">): string {
  const { registry } = deps;
  if (!name) return "Usage: /kill <name>";
  const session = registry.findByName(name);
  if (!session) return `Session not found: ${name}`;
  if (registry.getDefault()?.id === session.id) return "🔒 the company is always-on and can't be stopped.";
  // The operator stopped a project's run: a correction (W7 T30); a pointer, never recorded for customer work.
  const cause = registry.causeOf(session.id) ?? registry.lastCauseOf(session.id);
  faults.guard("commands.killCorrection", () =>
    noteCorrection(
      { ledger: deps.ledger, cfg: deps.cfg?.corrections, now: deps.now ?? (() => Date.now()) },
      {
        kind: "kill", project: session.name, folder: session.order.folder, orderId: session.order.id,
        ...(deps.ledger.todoByOrder(session.order.id) ? { todoId: deps.ledger.todoByOrder(session.order.id)!.id } : {}),
        ...(cause ? { threadId: cause.threadId } : {}),
      },
      { customer: session.customerDriven === true || session.order.source === "customer" },
    ),
  );
  stopSession(session.id, "command", deps); // ends the run; supervise records the outcome
  return `Killed session ${name}`;
}

function renderRecent(ledger: Ledger): string {
  const orders = ledger.listRecent(10);
  if (orders.length === 0) return "No orders yet.";
  return orders
    .map((o) => {
      const outcome = ledger.getOutcome(o.id);
      const stopped = outcome?.status === "stopped";
      const icon = !outcome ? "⏳" : outcome.status === "done" ? "✓" : stopped ? "⊘" : "✗";
      const task = o.task.length > 40 ? `${o.task.slice(0, 40)}…` : o.task;
      const status = outcome ? ` (${stopped ? "stopped by you" : outcome.status})` : " (pending)";
      return `${icon} ${o.folder} — "${task}"${status}`;
    })
    .join("\n");
}

/** Recent engine diagnostic events, newest-first, as compact lines: `HH:MM:SS · kind · where · k=v…`.
 *  The operator's window into the durable event log (API retries, dispatch + session lifecycle).
 *  An optional `kind` filters to one event kind (e.g. `/events api_retry`). */
function renderEvents(ledger: Ledger, kind?: string): string {
  const events = ledger.listEvents({ kind, limit: 20 });
  if (events.length === 0) return kind ? `No events of kind "${kind}".` : "No events yet.";
  return events
    .map((e) => {
      const t = new Date(e.at).toISOString().slice(11, 19); // HH:MM:SS (UTC)
      const where = e.folder ? ` · ${e.folder.split("/").pop()}` : "";
      const data = e.data
        ? " · " +
          Object.entries(e.data)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")
        : "";
      return `${t} · ${e.kind}${where}${data}`;
    })
    .join("\n");
}

function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

function rateLimitName(t?: string): string {
  switch (t) {
    case "five_hour":
      return "5-hour";
    case "seven_day":
      return "7-day";
    case "seven_day_opus":
      return "7-day (Opus)";
    case "seven_day_sonnet":
      return "7-day (Sonnet)";
    case "overage":
      return "overage";
    default:
      return t ?? "limit";
  }
}

// Claude only sends a precise `utilization` as you approach the limit; otherwise it sends
// just status + reset. Render the % when present, else the status — never a fabricated number.
function renderRateLine(r: RateLimitInfo, now: number, maxAgeMs?: number): string {
  const name = rateLimitName(r.rateLimitType);
  const reset = r.resetsAt ? ` · resets ${new Date(r.resetsAt * 1000).toUTCString()}` : "";
  const age = readingAge(r, now, maxAgeMs);
  if (typeof r.utilization === "number" && Number.isFinite(r.utilization)) {
    const used = Math.round(utilizationShare(r.utilization) * 100);
    const icon = r.status === "rejected" ? "⛔" : age || used >= 80 ? "⚠️" : "🟢";
    return `${icon} ${name}: ${used}% used${age ? " · " + EN.usage[age] : ""}${reset}`;
  }
  const icon = r.status === "rejected" ? "⛔" : r.status === "allowed_warning" ? "⚠️" : r.status === "allowed" && !age ? "✅" : "·";
  const label = r.status === "rejected" ? "limit reached" : r.status === "allowed_warning" ? "near limit" : r.status === "allowed" ? "within limit" : EN.usage.noReading;
  return `${icon} ${name}: ${label}${age ? " · " + EN.usage[age] : ""}${reset}`;
}

/** `/usage` ends with the verified-solved lines (spec §6.9): one per project with verification on, last 7 days. */
function renderUsage(snapshot: UsageSnapshot | undefined, now: number, ledger?: Ledger, verify?: VerifyCfg, deps?: CommandDeps): string {
  const limits = snapshot?.rateLimits ?? [];
  const maxAgeMs = deps?.cfg?.usage?.pace.maxSampleAgeMs;
  const spend = deps?.spendBook
    ? faults.guard("usage.spend", () =>
        spendView({ book: deps.spendBook!, days: deps.cfg?.spend?.viewDays ?? SPEND_DEFAULTS.viewDays, limits, now, maxAgeMs, ledger, windowGuard: deps.cfg?.spend?.windowGuard, since: deps.spendSince, pace: ledger ? paceView({ ledger, limits, cfg: deps.cfg?.usage, now }) : [] }),
      )
    : undefined;
  const base = renderMeter(snapshot, now, spend, maxAgeMs);
  const lines = ledger && verify ? faults.guard("usage.verified", () => verifiedProjectLines(ledger, verify, now, VERIFIED_WINDOW_DAYS, scorecardUnder(ledger, verify, now))) ?? [] : [];
  const out = lines.length ? [base, `verified, last ${VERIFIED_WINDOW_DAYS} days:`, ...lines].join("\n") : base;
  const pr = ledger ? faults.guard("usage.prMetrics", () => prUsageLines(ledger.prMetrics(now - VERIFIED_WINDOW_DAYS * 86_400_000, now))) ?? [] : [];
  return pr.length ? [out, `pull requests, last ${VERIFIED_WINDOW_DAYS} days:`, ...pr].join("\n") : out;
}

const DAY_MS = 86_400_000;

/** With `verify.scorecard.enabled`, the `verdicts …` line under a verified project's `/usage` line (ADR-0115 spec §6
 *  1.6); a window other than the verified lines' names its days. Off: undefined, so `/usage` is as before. */
function scorecardUnder(ledger: Ledger, verify: VerifyCfg, now: number): ((folder: string) => string | undefined) | undefined {
  const sc = verify.scorecard;
  if (!sc?.enabled) return undefined;
  return (folder) =>
    faults.guard("usage.scorecard", () => {
      const s = scorecard(ledger, folder, now - sc.days * DAY_MS, now + 1);
      if (!s.orders) return undefined;
      return `${scorecardLine(s)}${sc.days !== VERIFIED_WINDOW_DAYS ? ` · last ${ltrIsolate(sc.days)} days` : ""}`;
    });
}

/** The PR metrics as plain lines (M.1); nothing when there is nothing to show. */
function prUsageLines(m: PrMetrics): string[] {
  if (!m.available) return [];
  const f = (n: number): string => ltrIsolate(Math.round(n * 10) / 10);
  const lines: string[] = [];
  if (m.mergedAgentPrsPerWeek > 0) {
    lines.push(`merged agent PRs per week ${f(m.mergedAgentPrsPerWeek)}${m.medianHoursReadyToMerge !== undefined ? ` · median hours ready to merge ${f(m.medianHoursReadyToMerge)}` : ""}`);
    lines.push(`rounds per PR ${f(m.roundsPerPr ?? 0)} · interventions per PR ${f(m.interventionsPerPr ?? 0)}`);
  }
  if (m.depOpen > 0) lines.push(`dependency PRs open ${ltrIsolate(m.depOpen)} · median age ${f(m.depMedianAgeDays ?? 0)} days · oldest ${f(m.depOldestDays ?? 0)} days`);
  return lines;
}

const pct = (part: number, whole: number): string => ltrIsolate(`${whole > 0 ? Math.round((part / whole) * 100) : 0}%`);

/** The "this window" lines (spec 11.1): the total, the class split, then the sources. */
function spendWindowLines(w: SpendWindowView): string[] {
  const head = w.lastFiveHours
    ? "The last 5 hours (no 5-hour sample yet)"
    : w.type === "seven_day" ? "This 7-day window" : "This 5-hour window";
  const lines = [`${head}: ${ltrIsolate(formatTokens(w.total))} tokens · background ${pct(w.background, w.total)} · interactive ${pct(w.interactive, w.total)}`];
  if (w.sources.length) lines.push("  " + w.sources.map((x) => `${x.source} ${pct(x.total, w.total)}`).join(" · "));
  return lines;
}

/** The window's name in a pace line: `week`, `5 hours`, or the model's week (`fable week`). */
function paceName(type: string): string {
  if (type === "five_hour") return "5 hours";
  if (type.startsWith("model:")) return `${type.slice(6)} week`;
  return type === "seven_day" ? "week" : type.replace(/^seven_day_?/, "") + " week";
}

/** One pace line per window: `week 58% used (2.4 days left) · +18% in 24 h · 101% at reset if the last 24 h repeat`. */
export function paceLine(p: Pace): string {
  const pc = (n: number): string => ltrIsolate(`${Math.round(n * 100)}%`);
  const parts = [`${paceName(p.type)} ${pc(p.share)} used (${ltrIsolate(p.daysLeft)} days left)`];
  if (p.gained24h !== undefined) parts.push(`${ltrIsolate(`${p.gained24h >= 0 ? "+" : "-"}${Math.abs(Math.round(p.gained24h * 100))}%`)} in 24 h`);
  if (p.projected !== undefined) parts.push(`${pc(p.projected)} at reset if the last 24 h repeat`);
  return parts.join(" · ");
}

/** The split line: `this week: Neo workers 34% · direct 66% · top: eticket-v3 fork 795M · …`. */
function splitLine(s: NonNullable<SpendView["split"]>): string {
  const all = s.neo + s.direct;
  const top = s.top.map((t) => `${t.project ?? t.runKey.replace(/^direct:/, "")}${t.forkTotal > 0 ? " fork" : ""} ${ltrIsolate(formatTokens(t.total))}`);
  return `this week: Neo workers ${pct(s.neo, all)} · direct ${pct(s.direct, all)}${top.length ? ` · top: ${top.join(" · ")}` : ""}`;
}

/** The spend, cache and guard lines; a part with no data adds no line. */
function spendLines(v: SpendView): string[] {
  const lines = [...(v.pace ?? []).map(paceLine), ...(v.split ? [splitLine(v.split)] : []), ...v.windows.flatMap(spendWindowLines)];
  if (v.observed) {
    const t = translator(EN);
    const stamp = (at: number) => ltrIsolate(new Date(at).toISOString().slice(0, 16) + "Z");
    lines.push(t("usage.observedSpan", { from: stamp(v.observed.since), until: stamp(v.observed.until) }));
    for (const row of v.observed.rows) {
      const parts = [EN.usage.provider[row.provider], EN.usage.origin[row.source]];
      parts.push(row.tokens === undefined ? row.status === "unsupported" ? EN.usage.unsupported : EN.usage.noReading
        : t("usage.tokens", { n: ltrIsolate(formatTokens(row.tokens)) }));
      if (row.status === "stale") parts.push(EN.usage.stale);
      if (row.lastAt !== undefined) parts.push(t("usage.lastReading", { when: stamp(row.lastAt) }));
      if (row.partial) parts.push(EN.usage.partial);
      if (row.helperCalls) parts.push(t("usage.helperCalls", { n: ltrIsolate(row.helperCalls) }));
      lines.push(parts.join(" · "));
    }
  }
  if (v.cache?.readShare !== undefined) {
    const fresh = v.cache.freshShare !== undefined ? ` · fresh starts ${ltrIsolate(Math.round(v.cache.freshShare * 100) + "%")} from cache (${ltrIsolate(v.cache.freshStarts)} starts, ${ltrIsolate(v.cache.days)} days)` : "";
    lines.push(`cache: ${ltrIsolate(Math.round(v.cache.readShare * 100) + "%")} of input read from cache${fresh}`);
    if (v.cache.freshByCarrier?.length) {
      lines.push("  fresh starts by carrier: " + v.cache.freshByCarrier.map((c) => `${c.carrier} ${ltrIsolate(Math.round(c.share * 100) + "%")} (${ltrIsolate(c.starts)})`).join(" · "));
    }
  }
  if (v.guard) lines.push(`window guard: ${v.guard.mode} — would have held ${ltrIsolate(v.guard.holds)} times in ${ltrIsolate(v.guard.days)} days`);
  return lines;
}

function renderMeter(s: UsageSnapshot | undefined, now: number, spend?: SpendView, maxAgeMs?: number): string {
  if (!s) return [EN.usage.unavailable, ...(spend ? spendLines(spend) : [])].join("\n");
  const lines = ["📊 subscription usage"];
  if (s.rateLimits.length === 0) lines.push(EN.usage.limitsLater);
  for (const r of s.rateLimits) lines.push(renderRateLine(r, now, maxAgeMs));
  if (spend) lines.push(...spendLines(spend));
  const tok = (n: number): string => (spend ? ltrIsolate(formatTokens(n)) : formatTokens(n));
  if (s.turnCount) lines.push(
    `${spend ? "measured on this host (Claude Code transcripts, each response once)" : "measured"}: hourly ${tok(s.perWindow.hourly.consumedTokens)} · daily ${tok(s.perWindow.daily.consumedTokens)} · weekly ${tok(s.perWindow.weekly.consumedTokens)} tokens · context ${tok(s.contextOccupancy)}`,
  );
  if (s.weeklyResetAt) lines.push(`weekly resets ${new Date(s.weeklyResetAt).toUTCString()}`);
  if (spend?.since !== undefined) lines.push(`spend counted once per result since ${ltrIsolate(new Date(spend.since).toISOString().slice(0, 10))} (ADR-0090)`);
  return lines.join("\n");
}

const VERIFY_USAGE = "Usage: /verify <todo id> — verify that todo's work again at the project's current HEAD · /verify policy <project> — show its verification policy and the change waiting for your accept · /verify score [project] [days] — show the verification scorecard (every verified project when none is named).";

/** `/verify <todo id>` (spec 7.4: the same TodoQueue.reverify the tap and the todo tool call) and
 *  `/verify policy <project>` (the freeze + the policy_changed item). */
function verifyCommand(args: string, deps: CommandDeps, now: number): CommandResult {
  const [first, ...rest] = args.split(/\s+/).filter(Boolean);
  if (first === "policy") return verifyPolicyCommand(rest[0], deps, now);
  if (first === "score") return { text: verifyScoreCommand(rest, deps, now) };
  if (!first || !/^\d+$/.test(first)) return { text: VERIFY_USAGE };
  if (!deps.todo) return { text: "The todo queue is unavailable — /verify needs it." };
  const todo = deps.todo;
  return {
    text: "",
    later: todo.reverify(Number(first), "operator").then(
      (text) => ({ text }),
      (e) => ({ text: `Re-verify failed: ${e instanceof Error ? e.message : String(e)}` }),
    ),
  };
}

/** `/verify score [project] [days]` (ADR-0115 spec §6 1.6): the full scorecard of one project, or of every project with
 *  verified orders in the window. An explicit operator read: it does not need `verify.scorecard.enabled`, which gates
 *  only the `/usage` line and the project view. Days default to `verify.scorecard.days`. */
function verifyScoreCommand(words: string[], deps: CommandDeps, now: number): string {
  const [name, daysArg, ...extra] = words;
  if (extra.length || (daysArg !== undefined && !/^[1-9]\d{0,3}$/.test(daysArg))) return VERIFY_USAGE;
  const days = daysArg !== undefined ? Number(daysArg) : (deps.cfg?.verify ?? DEFAULT_VERIFY_CFG).scorecard.days;
  const since = now - days * DAY_MS;
  const card = (folder: string): string => {
    const s = scorecard(deps.ledger, folder, since, now + 1);
    const head = `scorecard of ${s.project}, last ${ltrIsolate(days)} days`;
    return s.orders ? [`${head} · ${ltrIsolate(s.orders)} orders`, ...scorecardParts(s)].join("\n") : `${head}: no verified orders.`;
  };
  if (name !== undefined) {
    const folder = resolveProject(name, deps.cfg?.workRoot);
    return folder ? card(folder) : VERIFY_USAGE;
  }
  const folders = [...new Set(deps.ledger.verifiedRows({ since, until: now + 1 }).filter((r) => r.verifyMode !== undefined).map((r) => r.folder))].sort();
  return folders.length ? folders.map(card).join("\n\n") : `No verified orders in the last ${ltrIsolate(days)} days.`;
}

/** The most incidents `/incidents` lists. */
const INCIDENTS_SHOWN = 20;
/** The most incidents read to count by state. */
const INCIDENTS_SCAN = 1000;
/** The most `incident_state` events read to find one incident's last changes, and the most shown. */
const INCIDENT_EVENTS_SCAN = 500;
const INCIDENT_EVENTS_SHOWN = 5;
/** An incident's title is source text: cut it to one line. */
const INCIDENT_TITLE_MAX = 80;
const LIVE_STATES = ["open", "fix_verified", "deployed", "observed"] as const;
const ADMIN_ONLY = "Admin only — this command shows incident data.";

const num = (n: number | string): string => ltrIsolate(n);
const when = (at: number | undefined, now: number): string => (at === undefined ? "none" : `${num(new Date(at).toISOString())} (${num(humanAge(now - at))} ago)`);

/** `/incidents [project]` (WCCA W2 §8.1): one line per non-resolved incident, newest activity first. */
function incidentsCommand(project: string, chatId: number, deps: CommandDeps, now: number): string {
  if (deps.isAdmin && !deps.isAdmin(chatId)) return ADMIN_ONLY;
  const rows = deps.ledger.listIncidents({ ...(project ? { project } : {}), states: [...LIVE_STATES], limit: INCIDENTS_SCAN });
  if (!rows.length) return project ? `No incidents for ${project} that are not resolved.` : "No incidents that are not resolved.";
  const lines = rows.slice(0, INCIDENTS_SHOWN).map((r) => {
    const todo = deps.ledger.todosForIncident(r.id).at(-1);
    const title = r.title.length > INCIDENT_TITLE_MAX ? `${r.title.slice(0, INCIDENT_TITLE_MAX)}…` : r.title;
    return [`${num(`#${r.id}`)} ${r.state}`, r.project, todoTitle(title), `${num(`${r.events}×`)}`, `last ${num(humanAge(now - r.lastSeen))} ago`, ...(todo ? [`todo ${num(`#${todo.id}`)} ${todo.status}`] : [])].join(" · ");
  });
  const by: Record<string, number> = {};
  for (const r of rows) by[r.state] = (by[r.state] ?? 0) + 1;
  const reopened = rows.filter((r) => r.reopenedCount > 0).length;
  const counts = LIVE_STATES.filter((st) => by[st]).map((st) => `${st} ${num(by[st]!)}`).join(" · ");
  const more = rows.length > INCIDENTS_SHOWN ? [`… ${num(rows.length - INCIDENTS_SHOWN)} more`] : [];
  return [...lines, ...more, `${counts}${reopened ? ` · reopened ${num(reopened)}` : ""}`].join("\n");
}

/** `/incident <id>` (WCCA W2 §8.1): every field, the linked todos, the cause, the fix, the deploy, the last changes. */
function incidentCommand(arg: string, chatId: number, deps: CommandDeps, now: number): string {
  if (deps.isAdmin && !deps.isAdmin(chatId)) return ADMIN_ONLY;
  if (!/^#?\d+$/.test(arg)) return "Usage: /incident <id>";
  const id = Number(arg.replace("#", ""));
  const r = deps.ledger.incidentById(id);
  if (!r) return `No incident ${num(`#${id}`)}.`;
  const L = [
    `incident ${num(`#${r.id}`)} ${r.state} · ${r.project} · ${r.env} · ${r.source}`,
    `title: ${todoTitle(r.title)}`,
    `fingerprint: ${num(r.fingerprint)}`,
    `seen: ${num(`${r.events}×`)}${r.users !== undefined ? ` · ${num(r.users)} users` : ""} · first ${when(r.firstSeen, now)} · last ${when(r.lastSeen, now)}`,
    `opened: ${when(r.openedAt, now)}${r.reopenedCount ? ` · reopened ${num(r.reopenedCount)}×` : ""}`,
  ];
  if (r.url) L.push(`url: ${num(r.url)}`);
  if (r.traceId) L.push(`trace: ${num(r.traceId)}`);
  if (r.excerpt) L.push(`excerpt: ${todoTitle(r.excerpt)}`);
  const todos = deps.ledger.todosForIncident(r.id);
  L.push(todos.length ? "todos:" : "todos: none");
  for (const t of todos) {
    const v = t.orderId ? deps.ledger.orderFacts(t.orderId).verdict : undefined;
    L.push(`  ${num(`#${t.id}`)} ${t.status}${v ? ` · verdict ${v}` : ""}`);
  }
  const cause = r.causeId !== undefined ? deps.ledger.causeById(r.causeId) : todos.length ? deps.ledger.latestCause({ todoId: todos.at(-1)!.id, orderId: todos.at(-1)!.orderId ?? "" }) : undefined;
  L.push(`cause: ${cause ? causeLine(cause) : "none"}`);
  L.push(`fix: ${r.fixSha ? num(r.fixSha) : "none"}${r.fixOrderId ? ` · order ${num(r.fixOrderId)}` : ""}${r.fixVerifiedAt !== undefined ? ` · verified ${when(r.fixVerifiedAt, now)}` : ""}`);
  L.push(`test: ${r.testPath ? num(r.testPath) : "none"}`);
  L.push(`deploy: ${r.deployedAt !== undefined ? `${r.deployedSha ? num(r.deployedSha) : "sha unknown"} · ${when(r.deployedAt, now)}${r.deployedBy ? ` · by ${r.deployedBy}` : ""}` : "not deployed"}`);
  if (r.observedUntil !== undefined) L.push(`observed until: ${when(r.observedUntil, now)}`);
  if (r.resolvedAt !== undefined) L.push(`resolved: ${when(r.resolvedAt, now)}${r.resolvedBy ? ` · by ${r.resolvedBy}` : ""}`);
  if (r.whatChangedFrom || r.whatChangedTo) L.push(`what changed: ${num(r.whatChangedFrom ?? "?")} → ${num(r.whatChangedTo ?? "?")}`);
  const changes = deps.ledger.listEvents({ kind: "incident_state", limit: INCIDENT_EVENTS_SCAN }).filter((e) => e.data?.id === r.id).slice(0, INCIDENT_EVENTS_SHOWN);
  if (changes.length) {
    L.push("last changes:");
    for (const e of changes) L.push(`  ${when(e.at, now)} ${String(e.data?.from)} → ${String(e.data?.to)}${typeof e.data?.why === "string" ? ` — ${todoTitle(e.data.why)}` : ""}`);
  }
  return L.join("\n");
}

const REPLAY_ADMIN_ONLY = "Admin only — /replay can start runs that spend tokens.";
const REPLAY_USAGE = "Usage: /replay list · /replay run <cohort> [label] [--candidate <name>] · /replay stop · /replay report <cohort> [batch]";

/** A cohort's report: the recorded runs against each batch (spec §10.3), optionally one batch. Shared with
 *  `tools/replay.ts`. A stored entry that cannot be read is left out (fail closed). */
export function replayReportOf(ledger: Pick<Ledger, "replayEntries" | "replayRuns">, cohort: string, batch?: string): ReplayReport {
  const entries = ledger.replayEntries(cohort).map(entryFromRow).filter((e): e is ReplayEntry => e !== undefined);
  return compareBatches(entries, ledger.replayRuns(cohort, batch));
}

/** `/replay list|run|stop|report` (spec §11.3). Admin only; `run` also needs `replay.enabled`. */
function replayCommand(args: string, chatId: number, deps: CommandDeps): string {
  if (deps.isAdmin && !deps.isAdmin(chatId)) return REPLAY_ADMIN_ONLY;
  const words = args.split(/\s+/).filter(Boolean);
  // `--candidate <name>` (ADR-0114 T12) is taken out before the positional words; only `run` takes it.
  const flag = words.indexOf("--candidate");
  let candidate: string | undefined;
  if (flag >= 0) {
    candidate = words[flag + 1];
    if (candidate === undefined || candidate.startsWith("--") || words[0] !== "run") return REPLAY_USAGE;
    words.splice(flag, 2);
  }
  const [sub, a, b, ...extra] = words;
  if (extra.length) return REPLAY_USAGE;
  if (sub === "list" && !a) {
    const rows = deps.ledger.cohorts();
    return rows.length ? rows.map((r) => `${r.cohort}: ${num(r.entries)} ${r.entries === 1 ? "entry" : "entries"}`).join("\n") : "No replay cohorts.";
  }
  if (sub === "stop" && !a) {
    if (!deps.replay) return "Replay is unavailable on this channel.";
    return deps.replay.stop() ? "Stopping the replay batch after the current entry." : "No replay batch is running.";
  }
  if (sub === "report" && a) {
    const golden = goldenReportOf(deps.ledger, a, b);
    return golden ? renderGolden(golden) : renderReport(replayReportOf(deps.ledger, a, b));
  }
  if (sub === "run" && a) {
    if (!deps.replay) return "Replay is unavailable on this channel.";
    if (!deps.replay.enabled()) return "Replay is off (set replay.enabled).";
    if (b !== undefined && !(REPLAY_LABELS as readonly string[]).includes(b)) return `Unknown label "${b}" (${REPLAY_LABELS.join(", ")}).`;
    // A golden cohort's rows are read apart from the recorded ones (ADR-0114).
    const entries = [...deps.ledger.replayEntries(a), ...deps.ledger.goldenEntries(a)].filter((e) => b === undefined || e.label === b);
    if (entries.length === 0) return `No entries in cohort "${a}"${b ? ` with label ${b}` : ""}.`;
    const r = deps.replay.run(a, b, candidate === undefined ? undefined : { candidate });
    return "refused" in r ? `Replay refused: ${r.refused}.` : `Replay batch ${num(r.batch)} started: ${num(entries.length)} ${entries.length === 1 ? "entry" : "entries"}, one at a time. /replay stop ends it; /replay report ${a} shows the result.`;
  }
  return REPLAY_USAGE;
}

function verifyPolicyCommand(name: string | undefined, deps: CommandDeps, now: number): CommandResult {
  if (!name) return { text: "Usage: /verify policy <project>" };
  const folder = resolveProject(name, deps.cfg?.workRoot);
  if (!folder) return { text: `No project "${name}" — /project lists the projects the engine knows.` };
  const head = headOf(folder);
  if (!head) return { text: `${name}: cannot read the git HEAD of ${folder}.` };
  const project = basename(folder);
  const cfg = deps.cfg?.verify ?? DEFAULT_VERIFY_CFG;
  const f = freezeAndReconcile({ ledger: deps.ledger, cfg, now }, folder, head, project);
  const acceptedHash = deps.ledger.acceptedPolicy(folder)?.hash;
  const sha = (h: string | undefined): string => (h ? ltrIsolate(h.slice(0, 12)) : "none");
  const lines = [`verification policy of ${project} at ${ltrIsolate(head.slice(0, 7))}`, `accepted: ${sha(acceptedHash)}`];
  let resolvedHash: string | undefined;
  let upToDate = false;
  if (f.kind === "none") {
    if (f.why === "unaccepted") resolvedHash = f.resolvedHash;
    else lines.push(f.why === "invalid" ? `policy invalid: ${f.detail}` : `no checks declared: ${f.detail}`);
  } else if (f.invalid !== undefined) {
    lines.push(`policy at HEAD is invalid: ${f.invalid}`, `(the accepted policy stays frozen)`);
  } else if (f.drift) {
    resolvedHash = f.drift.hash;
    lines.push(`resolved: ${sha(f.drift.hash)}`, `changes: ${f.drift.lines.join(" · ") || "none listed"}`);
  } else {
    upToDate = true;
    lines.push(`resolved: ${sha(f.hash)} — up to date, nothing to accept`);
  }
  if (resolvedHash && !lines.some((l) => l.startsWith("resolved:"))) lines.push(`resolved: ${sha(resolvedHash)}`);
  if (resolvedHash) {
    const body = deps.ledger.policyByHash(folder, resolvedHash)?.body as ResolvedPolicy | undefined;
    if (body) lines.push("it will run:", describePolicy(body));
  }
  const item = deps.ledger.attentionRows(project, "verify").find((r) => r.kind === "policy_changed" && r.key === folder && r.resolvedAt === undefined);
  if (item && !upToDate) {
    lines.push(`Tap accept to freeze it for the next dispatch (item #${item.id}).`);
    return { text: lines.join("\n"), attention: [{ id: item.id, project: item.project, title: item.title, severity: item.severity, actions: attentionActions(item) }] };
  }
  return { text: lines.join("\n") };
}

function renderHelp(): string {
  const lines = [
    "Commands:",
    "/open <folder> <task> — start or resume a project",
    "(plain chat goes to the company; address a project with /use, then it reverts to the company)",
    ...COMMANDS.map((c) => `${c.usage} — ${c.summary}`),
    "/loop [<project> <goal>] — run a verifiable loop (e.g. /loop green)",
    "/quick <order> — send an order as a quick fix — no plan",
    "/full <order> — send an order through the full plan flow",
  ];
  return lines.join("\n");
}

/** `/stop <project> [n]` and `/bg <project> [n]` (ADR-0058): the answer comes `later` (the SDK call). */
function toolCommand(action: ToolAction, args: string, deps: CommandDeps, now: number): CommandResult {
  const [project, n] = args.trim().split(/\s+/);
  const verb = action === "stop" ? "stop" : "bg";
  if (!project) return { text: `Usage: /${verb} <project> [n] — ${action === "stop" ? "stops" : "backgrounds"} that project's running command, not the session.` };
  const pick = n && /^\d+$/.test(n) ? Number(n) : undefined;
  return {
    text: "",
    later: controlByProject(
      { registry: deps.registry, ledger: deps.ledger, cfg: deps.toolControl ?? DEFAULT_TOOL_CONTROL_CFG, now: () => now },
      { project, ...(pick !== undefined ? { pick } : {}), action, by: { kind: "operator", surface: "command" } },
    ).then((r) => ({ text: r.text }), (e) => ({ text: `Could not ${verb}: ${e instanceof Error ? e.message : String(e)}` })),
  };
}

// ------------------------------------------------------------------------------ W5: /deploy, /hosts, /rules, /audit

const DEPLOY_ADMIN_ONLY = "Admin only — this command steers deploys, hosts and production rules.";
const adminOk = (deps: CommandDeps, chatId: number): boolean => !deps.isAdmin || deps.isAdmin(chatId);
const byOf = (chatId: number): string => `chat:${chatId}`;
const isEnv = (v: string | undefined): v is Environment => !!v && (ENVIRONMENTS as readonly string[]).includes(v);
const DEPLOY_USAGE = "Usage: /deploy · /deploy <project> [env] · /deploy propose <project> <env> [sha|ready] [svc,svc] [--break-glass \"<reason>\"] · /deploy rollback <project> <env> · /deploy cancel <id> · /deploy stop|resume";
const DEPLOY_RECENT_SHOWN = 10;
const DEPLOY_UNAVAILABLE = "Deploys are unavailable here (no deploy runner is wired).";
const SHA_OR_READY = /^(?:ready|[0-9a-f]{7,40})$/i;

function deployCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: DEPLOY_ADMIN_ONLY };
  const runner = deps.deploy?.runner;
  if (!runner) return { text: DEPLOY_UNAVAILABLE };
  const [sub, ...rest] = args.split(/\s+/).filter(Boolean);
  const by = byOf(chatId);
  const guardLater = (p: Promise<{ text: string }>): CommandResult => ({
    text: "",
    later: p.then((r) => ({ text: r.text }), (e) => ({ text: `The deploy command failed: ${e instanceof Error ? e.message : String(e)}` })),
  });
  if (sub === "stop" || sub === "resume") return { text: runner.freeze(sub === "stop", by) };
  if (sub === "cancel") {
    if (rest.length !== 1 || !/^#?\d+$/.test(rest[0])) return { text: DEPLOY_USAGE };
    const id = Number(rest[0].replace("#", ""));
    return guardLater(runner.answer(id, { action: "cancel", by, surface: "telegram", ref: `cmd:${chatId}` }));
  }
  if (sub === "rollback") {
    if (rest.length !== 2 || !isEnv(rest[1])) return { text: DEPLOY_USAGE };
    return guardLater(runner.propose({ project: rest[0], env: rest[1], kind: "rollback", reason: "operator rollback command" }, { kind: "operator", by }));
  }
  if (sub === "propose") {
    const bgAt = rest.indexOf("--break-glass");
    const head = bgAt === -1 ? rest : rest.slice(0, bgAt);
    let breakGlass: { reason: string } | undefined;
    if (bgAt !== -1) {
      const reason = rest.slice(bgAt + 1).join(" ").replace(/^["']|["']$/g, "").trim();
      if (!reason) return { text: "A break-glass proposal needs a reason: --break-glass \"<reason>\"." };
      breakGlass = { reason };
    }
    const [project, env, ...more] = head;
    if (!project || !isEnv(env) || more.length > 2) return { text: DEPLOY_USAGE };
    let ref: string | undefined;
    if (more[0] && SHA_OR_READY.test(more[0])) ref = more.shift();
    if (more.length > 1) return { text: DEPLOY_USAGE };
    const services = more[0] ? more[0].split(",").map((x) => x.trim()).filter(Boolean) : undefined;
    return guardLater(runner.propose({
      project, env, reason: "operator command",
      ...(ref !== undefined ? { ref } : {}), ...(services?.length ? { services } : {}), ...(breakGlass ? { breakGlass } : {}),
    }, { kind: "operator", by }));
  }
  // overview, or one project's view
  const project = sub;
  const env = rest[0];
  if (rest.length > 1 || (env !== undefined && !isEnv(env))) return { text: DEPLOY_USAGE };
  const view = runner.status(project, env as Environment | undefined);
  const lines = [view.frozen ? "Deploys are FROZEN (/deploy resume lifts it)." : "Deploys are on."];
  if (view.targets.length === 0) lines.push(project ? `No deploy targets for ${project}.` : "No deploy targets.");
  for (const t of view.targets) {
    const live = t.live ? `live ${num(t.live.sha.slice(0, 7))}` : "no live version recorded";
    const host = `${t.host}${t.hostFrozen ? " (frozen)" : t.hostReachable === false ? " (unreachable)" : ""}`;
    lines.push(`${t.project}/${t.env} · ${t.owner} · ${host} · ${live}`);
    if (t.active) lines.push(`  active ${num(`#${t.active.id}`)} ${t.active.state}`);
    if (t.open) lines.push(`  open ${num(`#${t.open.id}`)} ${t.open.state}`);
    if (project) for (const r of t.recent.slice(0, DEPLOY_RECENT_SHOWN)) lines.push(`  ${num(`#${r.id}`)} ${r.state} ${num(r.sha.slice(0, 7))}`);
  }
  return { text: lines.join("\n") };
}

function hostsCommand(args: string, chatId: number, deps: CommandDeps, now: number): CommandResult {
  if (!adminOk(deps, chatId)) return { text: DEPLOY_ADMIN_ONLY };
  const [sub, name, ...extra] = args.split(/\s+/).filter(Boolean);
  if (!sub) {
    const rows = deps.ledger.hostRows();
    if (rows.length === 0) return { text: "No hosts have been contacted yet." };
    return {
      text: ["Hosts:", ...rows.map((h) => [
        h.name, h.env, h.reachable === undefined ? "not checked" : h.reachable ? "reachable" : `unreachable${h.lastError ? ` (${h.lastError.slice(0, 80)})` : ""}`,
        h.shimVersion ? `shim ${num(h.shimVersion)}` : "shim unknown",
        h.diskFreeMb !== undefined ? `disk ${num(h.diskFreeMb)} MB free` : "disk unknown",
        ...(h.frozen ? [`frozen${h.frozenReason ? `: ${h.frozenReason.slice(0, 80)}` : ""}`] : []),
        ...(h.lastOkAt !== undefined ? [`last ok ${num(humanAge(now - h.lastOkAt))} ago`] : []),
      ].join(" · "))].join("\n"),
    };
  }
  const hb = deps.deploy?.heartbeat;
  if ((sub !== "check" && sub !== "ack") || !name || extra.length) return { text: "Usage: /hosts · /hosts check <name> · /hosts ack <name>" };
  if (!hb) return { text: DEPLOY_UNAVAILABLE };
  if (sub === "ack") return { text: hb.acknowledge(name, byOf(chatId)) };
  return { text: "", later: hb.check(name).then((t) => ({ text: t }), (e) => ({ text: `The check failed: ${e instanceof Error ? e.message : String(e)}` })) };
}

const RULES_USAGE = "Usage: /rules · /rules set <key> <deny|ask|ask_trusted|off> · /rules add <deny|ask> <endpoint|program|path|tool> <value> [project] · /rules rm <op-key>";
const SETTABLE_EFFECTS: readonly PolicyEffect[] = ["deny", "ask", "ask_trusted", "off"];

const matcherText = (m: unknown): string => {
  const x = m as { kind?: string; value?: string; glob?: string; name?: string };
  if (x.kind === "path") return `path ${x.glob}`;
  if (x.kind === "tool") return `tool ${x.name}`;
  if (x.kind === "builtin") return "built-in";
  return `${x.kind} ${x.value}`;
};

/** Records the change, runs the recompile hook, and returns the sentence the reply may truthfully end with. */
function ruleChanged(deps: CommandDeps, key: string, from: string, to: string, by: string, builtin: boolean): string {
  deps.ledger.recordEvent("policy_rule_changed", { data: { key, from, to, by } });
  if (!deps.rulesChanged) return "It is saved and applies at the next start.";
  let status: void | { mode: "off" | "observe" | "enforce"; ok: boolean };
  try { status = deps.rulesChanged(); } catch { return "It is saved, but the policy could not be reloaded now; it applies at the next start."; }
  if (!status) return "It applies now.";
  if (!status.ok) return "It is saved, but the rules could not be fully loaded (see the needs-you item); the built-in rules only, or the emergency policy, are in force.";
  if (builtin && status.mode === "off") return "It is saved but has no effect while policy.prodRules is off.";
  if (builtin && status.mode === "observe") return "It applies now, in observe mode: matches are recorded and nothing is blocked.";
  return "It applies now.";
}

function rulesCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: DEPLOY_ADMIN_ONLY };
  const words = args.split(/\s+/).filter(Boolean);
  const by = byOf(chatId);
  const rows = deps.ledger.policyRows();
  if (words.length === 0) {
    const lines = ["Floors (always deny):", ...FLOOR_RULES.map((f) => `  ${f} — floor, fixed`), "Built-in rules:"];
    const builtin = rows.filter((r) => r.origin === "builtin");
    lines.push(...(builtin.length ? builtin.map((r) => `  ${r.ruleKey} — ${r.effect}${r.project ? ` · ${r.project}` : ""}`) : ["  (none stored yet)"]));
    lines.push("Operator rules:");
    const op = rows.filter((r) => r.origin === "operator");
    lines.push(...(op.length ? op.map((r) => `  ${r.ruleKey} — ${r.effect} · ${matcherText(r.matcher)}${r.project ? ` · ${r.project}` : ""}`) : ["  (none)"]));
    return { text: lines.join("\n") };
  }
  const [sub, ...rest] = words;
  if (sub === "set") {
    const [key, effect] = rest;
    if (rest.length !== 2 || !SETTABLE_EFFECTS.includes(effect as PolicyEffect)) return { text: RULES_USAGE };
    if ((FLOOR_RULES as readonly string[]).includes(key)) return { text: `${key} is a floor, fixed: it cannot be changed.` };
    const row = rows.find((r) => r.ruleKey === key);
    if (!row) return { text: `No rule ${key}. /rules lists them.` };
    if (!deps.ledger.setRuleEffect(key, effect as PolicyEffect, by, Date.now())) return { text: `Rule ${key} was not changed.` };
    const applied = ruleChanged(deps, key, row.effect, effect, by, row.origin === "builtin");
    return { text: `Rule ${key}: ${row.effect} → ${effect}. ${applied}` };
  }
  if (sub === "add") {
    const [effect, kind, value, project, ...extra] = rest;
    if ((effect !== "deny" && effect !== "ask") || !value || extra.length || !["endpoint", "program", "path", "tool"].includes(kind)) return { text: RULES_USAGE };
    const matcher: PolicyMatcher = kind === "path" ? { kind, glob: value } : kind === "tool" ? { kind, name: value } : { kind: kind as "endpoint" | "program", value };
    const bad = validateOperatorRule(matcher);
    if (bad) return { text: bad };
    const key = deps.ledger.addOperatorRule({ matcher, effect, ...(project ? { project } : {}), createdBy: by }, Date.now());
    const applied = ruleChanged(deps, key, "none", effect, by, false);
    return { text: `Rule ${key} added: ${effect} · ${matcherText(matcher)}${project ? ` · ${project}` : ""}. ${applied}` };
  }
  if (sub === "rm") {
    const [key] = rest;
    if (rest.length !== 1) return { text: RULES_USAGE };
    const row = rows.find((r) => r.ruleKey === key && r.origin === "operator");
    if (!row || !deps.ledger.removeOperatorRule(key)) return { text: `No operator rule ${key}. Only operator rules can be removed.` };
    const applied = ruleChanged(deps, key, row.effect, "removed", by, false);
    return { text: `Rule ${key} removed. ${applied}` };
  }
  return { text: RULES_USAGE };
}

function auditCommand(chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: DEPLOY_ADMIN_ONLY };
  if (!deps.audit) return { text: "/audit is unavailable here." };
  let checks: AuditCheck[];
  try { checks = deps.audit(); } catch (e) { return { text: `The audit could not run: ${e instanceof Error ? e.message : String(e)}` }; }
  deps.ledger.recordEvent("audit_run", { data: { checks: checks.map((c) => ({ id: c.id, status: c.status })), by: byOf(chatId) } });
  return { text: renderAudit(checks) };
}

/** The rule store seam for W7's `policy_rule` proposals (`RuleDeps.addPolicyRule`): one operator rule from a
 *  tool and a pattern. A file tool gives a `path` rule (the pattern is the glob), `Bash` a `program` rule (the
 *  pattern is one exact program name), any other tool with pattern `*` a `tool` rule. The rule is scoped to the
 *  project of `folder` (its first folder under the work root). Anything else throws, storing nothing. Returns the
 *  numeric part of the new `op-<n>` key. */
export function policyRuleAdder(d: { ledger: Ledger; workRoot: string; now: () => number; changed?: () => void }): (r: { folder: string; tool: string; pattern: string; effect: "ask" | "deny"; createdBy: string }) => number {
  const FILE = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Grep", "Glob"]);
  return (r) => {
    const rel = relative(resolvePath(d.workRoot), resolvePath(r.folder));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${r.folder} is not a project folder under the work root, so a rule cannot be scoped to it.`);
    const project = rel.split("/")[0] || basename(r.folder);
    let matcher: PolicyMatcher;
    if (FILE.has(r.tool)) matcher = { kind: "path", glob: r.pattern };
    else if (r.tool === "Bash") matcher = { kind: "program", value: r.pattern };
    else if (r.pattern === "*") matcher = { kind: "tool", name: r.tool };
    else throw new Error(`A rule for ${r.tool} takes the pattern * (the whole tool).`);
    const bad = validateOperatorRule(matcher);
    if (bad) throw new Error(bad);
    const key = d.ledger.addOperatorRule({ matcher, effect: r.effect, project, createdBy: r.createdBy }, d.now());
    d.ledger.recordEvent("policy_rule_changed", { data: { key, from: "none", to: r.effect, by: r.createdBy } });
    try { d.changed?.(); } catch { /* stored; the next boot compiles it */ }
    return Number(key.slice("op-".length));
  };
}

// ------------------------------------------------------------------------------ W6: /changeset, /catalog, /blast, /compat

const CS_ADMIN_ONLY = "Admin only — this command shows cross-project change-sets and the catalogue.";
const CS_UNAVAILABLE = "Change-sets are unavailable here (no change-set runner is wired).";
const GRAPH_UNAVAILABLE = "The project catalogue is unavailable here (no project graph is wired).";
const CS_USAGE = "Usage: /changeset · /changeset <id> [leg] · /changeset cancel <id> · /changeset retry <id> <leg> · /changeset confirm <id> <leg> <env>";
const CATALOG_USAGE = "Usage: /catalog · /catalog <project> · /catalog accept|reject <project> <hash12>";
const COMPAT_USAGE = "Usage: /compat <api> [env] [check]";
const CS_ID = /^(?:cs-)?#?(\d{1,15})$/;
const CS_HANDOFF_MAX = 3500;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** A leg key: role and project, e.g. `consumer:shop-web`. */
const LEG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const HASH_RE = /^[0-9a-f]{8,64}$/;

const csId = (v: string | undefined): number | undefined => {
  const m = v === undefined ? null : CS_ID.exec(v);
  return m ? Number(m[1]) : undefined;
};
const later = (p: Promise<{ text: string }>, what: string): CommandResult => ({
  text: "",
  later: p.then((r) => ({ text: r.text }), (e) => ({ text: `The ${what} failed: ${e instanceof Error ? e.message : String(e)}` })),
});

function changesetCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: CS_ADMIN_ONLY };
  const runner = deps.changesets;
  if (!runner) return { text: CS_UNAVAILABLE };
  const [a, b, c, ...extra] = args.split(/\s+/).filter(Boolean);
  if (!a) return { text: csListText(runner.status().list) };
  const by = byOf(chatId);
  if (a === "cancel") {
    const id = csId(b);
    if (id === undefined || c !== undefined) return { text: CS_USAGE };
    return { text: runner.cancel(id, by).text };
  }
  if (a === "retry") {
    const id = csId(b);
    if (id === undefined || !c || extra.length || !LEG_RE.test(c)) return { text: CS_USAGE };
    return later(runner.retryLeg(id, c, by), "retry");
  }
  if (a === "confirm") {
    const id = csId(b);
    const [leg, env, ...more] = [c, ...extra];
    if (id === undefined || !leg || !env || more.length || !LEG_RE.test(leg) || !isEnv(env)) return { text: CS_USAGE };
    return { text: runner.confirmLeg(id, leg, env, by).text };
  }
  const id = csId(a);
  if (id === undefined || c !== undefined) return { text: CS_USAGE };
  const view = runner.status(id);
  if (!view.sheet) return { text: `There is no change-set ${num(id)}.` };
  if (b === undefined) return { text: csSheetText(view.sheet) };
  const leg = view.legs?.find((l) => l.key === b);
  if (!leg) return { text: `Change-set ${num(id)} has no leg "${b.slice(0, 60)}".` };
  if (!leg.handoff) return { text: `Leg ${leg.key} of change-set ${num(id)} has no handoff text.` };
  return { text: leg.handoff.length > CS_HANDOFF_MAX ? `${leg.handoff.slice(0, CS_HANDOFF_MAX - 1)}…` : leg.handoff };
}

function catalogCommand(args: string, chatId: number, deps: CommandDeps, now: number): CommandResult {
  if (!adminOk(deps, chatId)) return { text: CS_ADMIN_ONLY };
  const graphOf = deps.graph;
  const [a, b, c, ...extra] = args.split(/\s+/).filter(Boolean);
  // Accept and reject only touch the ledger, so they work before any version is accepted (and without a graph).
  if (a === "accept" || a === "reject") {
    if (!b || !c || extra.length || !NAME_RE.test(b) || !HASH_RE.test(c)) return { text: CATALOG_USAGE };
    return { text: answerCatalog(deps.ledger, { project: b, hash: c, how: a, by: byOf(chatId), now }).text };
  }
  if (!graphOf) return { text: GRAPH_UNAVAILABLE };
  const graph = graphOf();
  if (a !== undefined) {
    if (b !== undefined || !NAME_RE.test(a)) return { text: CATALOG_USAGE };
    return { text: catalogProjectText(a, deps, graph) };
  }
  const accepted = deps.ledger.acceptedCatalogs();
  const acceptedNames = new Set(accepted.map((v) => v.project));
  const lines = [
    ...accepted.map((v) => {
      const waiting = deps.ledger.catalogVersions(v.project).find((x) => x.acceptedAt === undefined && x.rejectedAt === undefined);
      return `${v.project} · accepted ${num(v.hash.slice(0, 12))}${waiting ? ` · waiting ${num(waiting.hash.slice(0, 12))}` : ""}`;
    }),
    // A project with only a waiting first version has nothing accepted yet; it must still be listed.
    ...deps.ledger.waitingCatalogs().filter((v) => !acceptedNames.has(v.project)).map((v) => `${v.project} · not accepted · waiting ${num(v.hash.slice(0, 12))}`),
  ];
  const problems = graph.problems();
  if (!lines.length) return { text: "No project has an accepted catalogue entry." };
  return { text: [...lines, ...(problems.length ? [`problems ${num(problems.length)}: ${problems.slice(0, 5).map(problemText).join("; ")}`] : [])].join("\n") };
}

function problemText(p: ReturnType<ProjectGraph["problems"]>[number]): string {
  if (p.kind === "dangling") return `${p.project} refers to ${p.ref}, which does not exist`;
  if (p.kind === "cycle") return `cycle ${p.path.join(" → ")}`;
  return `${p.what} ${p.name} is claimed by ${p.projects.join(", ")}`;
}

function catalogProjectText(project: string, deps: CommandDeps, graph: ProjectGraph): string {
  const e = graph.entry(project);
  const waiting = deps.ledger.catalogVersions(project).find((x) => x.acceptedAt === undefined && x.rejectedAt === undefined);
  if (!e) return waiting ? `${project} has no accepted entry. Waiting version ${num(waiting.hash.slice(0, 12))}: /catalog accept ${project} ${waiting.hash.slice(0, 12)}` : `No catalogue entry for ${project}.`;
  const c = e.entry;
  const br = graph.blastRadius(project);
  const L = [
    `${project} · ${c.type} · ${c.lifecycle}${c.owner ? ` · owner ${c.owner}` : ""} · accepted ${num(e.hash.slice(0, 12))}`,
    `provides: ${c.provides.length ? c.provides.map((x) => `${x.name} (${num(x.contract)})`).join(", ") : "none"}`,
    `consumes: ${c.consumes.length ? c.consumes.join(", ") : "none"}`,
    `depends on: ${c.dependsOn.length ? c.dependsOn.map((d) => `${d.kind} ${d.name}`).join(", ") : "none"}`,
    `blast radius: direct ${num(br.direct.length)}${br.direct.length ? ` (${br.direct.join(", ")})` : ""} · transitive ${num(br.transitive.length)}`,
  ];
  if (waiting) L.push(`waiting version ${num(waiting.hash.slice(0, 12))} — /catalog accept ${project} ${waiting.hash.slice(0, 12)}`);
  return L.join("\n");
}

function blastCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: CS_ADMIN_ONLY };
  if (!deps.graph) return { text: GRAPH_UNAVAILABLE };
  if (!NAME_RE.test(args)) return { text: "Usage: /blast <project>" };
  const graph = deps.graph();
  if (!graph.entry(args)) return { text: `No accepted catalogue entry for ${args}.` };
  const br = graph.blastRadius(args);
  const list = (xs: string[]): string => (xs.length ? xs.join(", ") : "none");
  const via = Object.entries(br.viaApi).sort(([x], [y]) => (x < y ? -1 : 1)).map(([api, ps]) => `  ${api}: ${list(ps)}`);
  return { text: [`blast radius of ${args}`, `direct (${num(br.direct.length)}): ${list(br.direct)}`, `transitive (${num(br.transitive.length)}): ${list(br.transitive)}`, ...(via.length ? ["by API:", ...via] : [])].join("\n") };
}

const CELL_WORD: Record<string, string> = { pass: "pass", fail: "fail", unavailable: "unavailable" };

function compatCommand(args: string, chatId: number, deps: CommandDeps): CommandResult {
  if (!adminOk(deps, chatId)) return { text: CS_ADMIN_ONLY };
  if (!deps.graph) return { text: GRAPH_UNAVAILABLE };
  const words = args.split(/\s+/).filter(Boolean);
  const check = words.at(-1) === "check";
  if (check) words.pop();
  const [api, envWord, ...extra] = words;
  if (!api || extra.length || !NAME_RE.test(api) || (envWord !== undefined && !isEnv(envWord))) return { text: COMPAT_USAGE };
  const env = envWord as Environment | undefined;
  const graph = deps.graph();
  const prov = graph.providerOf(api);
  if (!prov) return { text: `No accepted provider for the API ${api}.` };
  if (check) {
    if (!deps.compat) return { text: "Compatibility checks are unavailable here (no verifier is wired)." };
    return later(deps.compat.check(api, env, byOf(chatId)), "compatibility check");
  }
  const consumers = graph.consumersOf(api);
  if (!consumers.length) return { text: `${api} (${prov.project}) has no consumers.` };
  const envs: readonly Environment[] = env ? [env] : ENVIRONMENTS;
  const cells = deps.ledger.cellsForApi(api, env);
  const lines = consumers.map((consumer) => {
    const row = envs.map((e) => {
      const latest = cells.filter((x) => x.consumer === consumer && x.env === e).sort((x, y) => y.at - x.at)[0];
      return `${num(e)} ${latest ? `${CELL_WORD[latest.result] ?? latest.result} ${num(latest.consumerSha.slice(0, 7))}` : "not checked"}`;
    });
    return `${consumer}: ${row.join(" · ")}`;
  });
  return { text: [`${api} (${prov.project}) — ${num(consumers.length)} consumers`, ...lines].join("\n") };
}
