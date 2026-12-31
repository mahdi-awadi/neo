// Neo engine — entry point. Loads config, opens the ledger, owns the shared live-session
// registry + budget meter + idle watchdog + admin store, and starts the operator frontends:
// the Telegram bot and the web console (both drive the same source:"neo" SDK pipeline).
import { configureNativeHandoffs } from "./engine/native-lock";
import { bootReason, noteShutdown } from "./engine/boot-reason";
import { bootLaunchAdmission } from "./engine/launch-admission";
import { configureSoloWorkers, soloDeniedKeys } from "./engine/solo-worker";
import { createWorkerSdkSelection } from "./engine/sdk-choice";
import { restoreInteractiveReserve } from "./engine/interactive-reserve";
import { configureClaudeAuth } from "./engine/claude-auth";
import { inboxSecretOf } from "./engine/bearer";
import { createToolNotices, DEFAULT_TOOL_CONTROL_CFG } from "./engine/tool-control";
import { createWaitLoopGuard } from "./engine/wait-loop-guard";
import { DEFAULT_LIVENESS_THRESHOLDS } from "./engine/liveness";
import { createHungHolderGuard } from "./engine/hung-holder";
import { clearToolCards, postToolNotices, sweepToolCards } from "./frontends/telegram-tool-cards";
import { DEFAULT_LANES_CFG } from "./engine/lanes";
import { readFileSync } from "node:fs";
import { ensureDaemonData } from "./engine/daemon-data";
import { createHash } from "node:crypto";
import { availableParallelism, homedir, loadavg } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { DEFAULT_TOOLS_CFG, openCatalogue, relayKeyNames } from "./engine/tools-catalogue";
import { createToolUsageReader } from "./engine/tool-usage-reader";
import { fsSkillSource } from "./engine/tool-skills";
import { loadConfig, loadedDotEnvKeys, DEFAULT_CARDS_CFG, DEFAULT_TRACE, recordConfigRefusals } from "./config";
import { createMessageRoutes } from "./engine/message-routes";
import { alwaysStripped, reportableEngineKeys, type EnvScrubOptions } from "./engine/worker-env";
import { DEFAULT_ENGINE_TIMEOUTS, setEngineTimeouts, setUpdateTimeouts } from "./engine/limits";
import { DEFAULT_RUN_COMMAND_CFG, runCommand, setRunCommandCfg, setRunCommandScrub } from "./engine/run-command";
import { configureWorkerNetwork } from "./engine/worker-network";
import { configureCodexOwnWork } from "./engine/codex-own-work";
import { runOrder, setDefaultEnvScrub } from "./engine/session-runner";
import { contextPolicyWarnings, contextWindows } from "./engine/context-policy";
import { measureContext } from "./engine/context-meter";
import { DEFAULT_ATTENTION_CFG, readMeterFindings, runEngineProducer, usageAlertLines, type EngineProducerDeps } from "./engine/producers/engine";
import { paceView } from "./engine/dashboard";
import { USAGE_DEFAULTS } from "./engine/usage-cfg";
import { paceLine } from "./engine/commands";
import { bootFacts, DEFAULT_RESTART_CFG, gatedText, runningBuild, type RestartDeps } from "./engine/producers/restart";
import { createRestartScan } from "./engine/producers/restart-scan";
import { reconcileAll } from "./engine/attention";
import { skillifyTick } from "./engine/producers/skillify";
import { realSkillDrafter, skillProposalTick } from "./engine/skill-proposals";
import { draftFolder, skillGateTick } from "./engine/skill-gate";
import { ruleProbationTick } from "./engine/rule-probation";
import { realTraceReviewer, traceReviewTick } from "./engine/trace-review";
import { configureOperatorProfile, fileProfileReader, operatorProfileTick, readProfileFacts } from "./engine/operator-profile";
import { CORRECTIONS_DEFAULTS, LEARN_DEFAULTS } from "./engine/learn-cfg";
import { createTargetList } from "./engine/memory-targets";
import { repoTargets, runScan } from "./engine/producers/scan";
import type { RepoTarget } from "./engine/history/repo-feed";
import { DEFAULT_OBSERVABILITY_CFG } from "./engine/diagnose-cfg";
import { attentionActions, attentionDepsFrom, runDigest, type AttentionAction } from "./engine/attention-actions";
import { createProjectNotes, DEFAULT_NOTES_CFG, noteNowText, notesWiring } from "./engine/project-notes";
import { createConsultRunner } from "./engine/consult";
import { PLAYWRIGHT_MCP, SUB_CHAT, raiseOperatorDecision } from "./engine/dispatch";
import { dispatchDepsFrom } from "./engine/pipeline";
import { DEFAULT_GITHUB_CFG } from "./engine/producers/github";
import { createGitRead } from "./engine/git-read";
import { bootChangesets, hubContractsOf, scanCatalogDeps } from "./engine/changeset-boot";
import { compatLoopSeam } from "./engine/compat-loop";
import { DEFAULT_CATALOG_CFG } from "./engine/changeset-cfg";
import { createDeployCompat } from "./engine/changeset-runner";
import { DEFAULT_CONTRACTS_CFG, DEFAULT_VERIFY_CFG } from "./engine/verify-cfg";
import { restartNeededSince } from "./engine/updater";
import type { BootRow } from "./engine/ledger";
import { openLedger, LEDGER_PATH } from "./engine/ledger";
import { openAdminStore } from "./engine/admin";
import { createRegistry } from "./engine/registry";
import { DEFAULT_GOVERNOR_CFG, setBisectGuard, setHeldOutRoots, setSkillInstallGuard } from "./engine/governor";
import { DEFAULT_INSTRUCTION_FILES_CFG } from "./engine/instruction-files";
import { createVerifyHub, ledgerPolicyStore } from "./engine/verify-hub";
import { reviewChange } from "./engine/review";
import { runTester } from "./engine/tester";
import { runResearchJudge } from "./engine/research-check";
import { runRenderLook } from "./engine/render-check";
import { realAppDeps, startApp } from "./engine/app-under-test";
import { gitWrite, sweepVerifyRoots } from "./engine/lane-worktree";
import type { Meter } from "./engine/budget";
import { createDaemonUsageMeter } from "./engine/usage-reader";
import { createDashboardJournal } from "./engine/dashboard-journal";
import { createWorkspaceJournal } from "./engine/workspace-journal";
import { workspaceSources } from "./engine/workspace";
import { canDelegatePortfolio, PORTFOLIO_ROADMAP_PREFIX } from "./engine/workspace-portfolio";
import { portfolioFacts, recordPortfolioFollowups } from "./engine/workspace-portfolio-view";
import { DEFAULT_BRIEF_CFG } from "./engine/daily-brief";
import { openTrustStore } from "./engine/trust";
import { finopsDashboard } from "./engine/finops-dashboard";
import { openPlanner } from "./engine/planner";
import { plannerContext } from "./engine/planner-scope";
import { openInbox } from "./engine/inbox";
import { openSupportAccess } from "./engine/support-access";
import { supportRecoveryFor } from "./engine/support-recovery";
import { createSessionStore } from "./engine/web-session";
import { sweepIdle } from "./engine/idle";
import { createLifecycle, drainAndPersist, hasReloadWork, reloadDue, RELOAD_WAIT_MAX_MS_DEFAULT, shutdownFailsafeMs, stopFrontends } from "./engine/reload";
import { flushDispatcherInbox, liveCompanyLink, recoverInterruptedDispatches } from "./engine/dispatch-report";
import { nextRetry } from "./engine/todo-retry";
import { setDeployFacts, setNeoNotesDir } from "./engine/context-policy";
import { createApiCooldown, type ApiCooldown } from "./engine/api-retry";
import { createApiWaits } from "./engine/api-wait";
import { createTodoSummarizer } from "./engine/todo-summary";
import { DEFAULT_TODO_SUMMARY_CFG } from "./engine/todo-summary-cfg";
import { pinnedModel, profileDeps } from "./engine/worker-profile";
import { sweepStuck } from "./engine/watchdog";
import { retiredMemoryAlert } from "./engine/learn-cfg";
import { pruneProposals, type TidyCard } from "./engine/proposals";
import { memoryViewDepsOf, projectDeps, projectSummaries } from "./engine/project-view";
import { requireWithoutVerify } from "./engine/trailers";
import { memoryTidySchedule, memoryTidyTap, effectiveLoops, isScriptOnly, startScheduledLoop, resolveLoopCfg, resolveSecretaryLoop, resolveProposerLoop, prLoopFor, goldenLoopFor, type LoopDef, type ProposerDeps } from "./engine/loops";
import { configureLoopBuiltins } from "./engine/loop-gate";
import { registerEngineHandler, type EngineDecisionDeps } from "./engine/engine-decisions";
import { depsHandler } from "./engine/deps-loop";
import { ghPrComment, livePrReviewSeam, prReviewHandler, PR_REVIEW_KIND } from "./engine/pr-review";
import { firewallAllowed } from "./engine/pr-links";
import { sendNotice, type NoticeDeps } from "./engine/pr-notice";
import { bootPrReconcile, causeOfThread, noticePost, submitRoundVia } from "./engine/pr-wiring";
import type { PrWiring } from "./engine/attention-actions";
import type { PrLink } from "./engine/pr-types";
import { DEFAULT_PR_CFG, type PrCfg } from "./engine/pr-cfg";
import { branchCheckedOut, remoteFor as remoteForRepo } from "./engine/lane-worktree";
import { createIncidentTick } from "./engine/incident-tick";
import { tickScheduler, folderBusy } from "./engine/scheduler";
import { effectiveObserve } from "./engine/loop-fire";
import { createDiskGuardStep } from "./engine/disk-guard-runtime";
import { CRON_RESOLUTION_MS, MIN_TICK_FLOOR_MS, heartbeatMs, nextTickDelayMs, runHeartbeatTick, type HeartbeatLoop } from "./engine/heartbeat";
import { configureFaults, createFaultReporter, faults, installSafetyNet } from "./engine/fault";
import { createHealthMonitor, startHealthTimer } from "./engine/health";
import { describeHostLoad } from "./engine/host-load";
import { startTelegram, createEscalationPoster, sendOperatorLine, projectTagPrefix, createOperatorApi, createPlanPoster, createPlanEditor, createDecisionPoster, attentionKeyboard, createTidyCardPoster } from "./frontends/telegram";
import { startWeb, type WebAppDeps } from "./frontends/web";
import { createOperatorBus } from "./engine/operator-bus";
import { createEscalationDesk, patientApproval, type EscalationDesk } from "./engine/escalation";
import { createCardActions, currentAttentionStamp } from "./engine/card-actions";
import { digestPostRows, pruneCards } from "./engine/card-rows";
import { createCardInbox, draftReplyLine, inboxSayLine } from "./engine/card-inbox";
import { makeLoopReply } from "./engine/loop-mirror";
import { quietHolder } from "./engine/quiet-hours";
import { goldenReportOf, raceSummary } from "./engine/golden-report";
import { createTodoQueue } from "./engine/todo-queue";
import { recoveryHold } from "./engine/todo-recovery";
import { approvedPlanPaths, bestOfNQueueDeps } from "./engine/best-of-n-boot";
import { createLaunchProbes } from "./engine/launch-probes";
import { composeMainWorkspace } from "./engine/main-workspace-compose";
import { makeExecutorPathReader } from "./engine/main-check-executor";
import { createTrace } from "./engine/trace";
import { DEFAULT_PLANS_CFG, planDepsFrom, recoverPlanExecutions } from "./engine/plans";
import type { ParallelCfg } from "./engine/parallel-cfg";
import { createEngineUpdater, registryBusy } from "./engine/update-engine";
import { DEFAULT_CUSTOMER_SESSIONS_CFG } from "./engine/customer-session";
import { HISTORY_DEFAULTS } from "./engine/history/defaults";
import { servicesOf, startTaskHistory, type HistoryRuntime } from "./engine/history/runtime";
import { BACKUP_DEFAULTS } from "./engine/backup/cfg";
import { createBackupSchedule } from "./engine/backup/schedule";
import { bootArchive, bootReplay, bootSpend, createDailyPrune, harnessCfgHash, taskFactsOf, type EfficiencyWiring } from "./engine/efficiency-boot";
import { CONTEXT_DEFAULTS, readTranscriptsCfg, type TranscriptsCfg } from "./engine/efficiency-cfg";
import type { ContextCfg, ReplayCfg } from "./engine/efficiency-cfg";
import { HERMES_HARNESS, readReplayCfg } from "./engine/efficiency-cfg";
import { createReplayRunner, type ReplayRunner } from "./engine/replay-runner";
import type { GoldenGateDeps, PaceSignal } from "./engine/golden-loop";
import { goldenRunnerWiring } from "./engine/golden-wiring";
import { CLAUDE_CODE_HARNESS } from "./engine/claude-code-harness";
import { sweepSealedClones } from "./engine/sealed-clone";
import { autoMemoryDir } from "./engine/memory-dir";
import { repoOf } from "./engine/plan-execute";
import { heldByReserve } from "./engine/budget";
import { auditOf, bootDeploy, bootPolicy, bootRegistry, frontendDepsOf } from "./engine/deploy-boot";
import { DEFAULT_DEPLOY_CFG } from "./engine/deploy-cfg";
import { policyRuleAdder } from "./engine/commands";

// Resolve the bot's @username (needed by the web Login Widget). An explicit BOT_USERNAME (cfg)
// wins so login never depends on a network call; otherwise ask getMe (read-only, no polling).
async function resolveBotUsername(token: string, configured: string): Promise<string> {
  if (configured) return configured;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const j = (await r.json()) as { result?: { username?: string } };
    if (j.result?.username) return j.result.username;
  } catch {
    // fall through to the warning below
  }
  console.log("  WARN: bot username unresolved (set BOT_USERNAME in .env) — web login will not work");
  return "";
}

async function main(): Promise<void> {
  // ADR-0010: an error nobody caught is reported and the engine keeps running. Installed first, so
  // nothing that starts below can take the process down; until configureFaults it logs to stderr.
  installSafetyNet(process);
  const cfg = loadConfig();
  const neoFolder = process.cwd();
  /** The `pr` config, read live; absent = the defaults (every PR switch off, ADR-0097). */
  const prCfg = (): PrCfg => cfg.pr ?? DEFAULT_PR_CFG;
  for (const w of contextPolicyWarnings(cfg.contextPolicy)) console.log(`  WARN: ${w}`);
  ensureDaemonData(process.cwd());
  const busyTimeoutMs = cfg.sqliteBusyTimeoutMs;
  const ledger = openLedger(LEDGER_PATH, { routeKeep: cfg.routeKeep, eventsKeep: cfg.eventsKeep, decisionsKeep: cfg.decisionsKeep, toolActionsKeep: cfg.toolActionsKeep, busyTimeoutMs });
  configureNativeHandoffs(ledger);
  createWorkerSdkSelection(cfg, ledger); // restore the operator's last selected SDK before wiring workers
  restoreInteractiveReserve(cfg, ledger);
  configureClaudeAuth(cfg.claudeAuth);
  configureSoloWorkers({ cfg, limits: () => usage.rateLimits(), noteRateLimit: info => usage.noteRateLimit(info) });
  // A dispatch the previous daemon started but never finished (reload or crash) is reported to the
  // company with where it stopped. Runs FIRST — before any frontend or the scheduler can start a
  // new dispatch that would look unfinished. Queued in the dispatcher inbox, NOT delivered now: the
  // company is not woken at boot; the operator's next message to it carries them (ADR-0007).
  const bootAt = Date.now();
  // A todo run among them is kept and re-run by the queue (todo.recover below, ADR-0027): its report
  // says so instead of asking the company to resume it — or the same work would run twice.
  const todoNote = (orderId: string): string | undefined => {
    const t = ledger.todoByOrder(orderId);
    if (t?.status !== "running") return undefined;
    if (recoveryHold(ledger, t, cfg.todoAutoReclaim)) return `[todo] #${t.id} is held for review. Do not dispatch it again.`;
    return nextRetry(t.attempts, cfg.todoRetryBackoffMs, bootAt)
      ? `[todo] #${t.id} is kept and re-runs by itself after a backoff (it continues from what is done) — do NOT dispatch it again.`
      : `[todo] #${t.id} has no retries left. Check it before retrying.`;
  };
  const interrupted = recoverInterruptedDispatches(ledger, { now: bootAt, windowMs: cfg.dispatchRecoverWindowMs, todoNote });
  console.log(`  dispatch  -> ${interrupted} interrupted dispatch(es) queued for the company; no wall-clock limit, digest every ${cfg.dispatchProgressMs / 60_000}m`);
  const admin = openAdminStore("data/admin.db", { busyTimeoutMs });
  const registry = createRegistry();
  // W8 (ADR-0109, ADR-0120 amendment 4): probed and composed only when some project has `parallelSlots` > 1
  // (restart-gated). Today no project has, so no probe runs and nothing is attached.
  const w8PathFacts=(parallel:ParallelCfg)=>makeExecutorPathReader({workerWritableRoots:[cfg.companyFolder,...(parallel.ownedRoot?[parallel.ownedRoot]:[])],
    trustedUids:new Set([0,process.getuid?.()??0]),trustedGids:new Set([0,process.getgid?.()??0])});
  const launchAdmission=bootLaunchAdmission({ledger,registry,cfg,now:Date.now,w8:{
    probes:(parallel)=>createLaunchProbes({cfg:parallel,slots:(project)=>cfg.parallelSlots?.[project]??1,now:Date.now,pathFacts:w8PathFacts(parallel),
      // The daemon composes no sealed main-workspace runtime producer (dispatch refuses a prepared workspace
      // without one: `main_workspace_runtime`), so the sealed profile is unavailable and no worktree is placed.
      sealedProfile:()=>false,
      acceptedPolicy:(folder)=>ledgerPolicyStore(ledger).accepted(folder)!==undefined}),
    compose:(parallel)=>composeMainWorkspace({ledger,cfg:parallel,verifyCfg:()=>cfg.verify??DEFAULT_VERIFY_CFG,now:Date.now,pathFacts:w8PathFacts(parallel),
      attention:(w,reason)=>{ledger.recordEvent("main_workspace_attention",{data:{root:w.rootTodoId,todo:w.currentTodoId,generation:w.generation,reason}});}}),
  }});
  const admission=launchAdmission.admission;
  // The project registry (W5, ADR-0095): hosts and environments from the config alone. Every dropped entry is one
  // `registry_problem` item. With `neoEnv` on, workers get the engine host's own environment (read from `cfg.localEnv`).
  const projectRegistry = bootRegistry({ cfg, ledger, now: Date.now });
  const portfolioEnabled = Boolean(cfg.telegramToken) && process.env.NEO_WORKSPACE === "1";
  const portfolioProjectDeps = projectDeps({ ledger, registry, cfg, neoFolder, deployTargets: p => projectRegistry.targets(p) });
  const portfolioSnapshot = (now: number) => {
    const list = projectSummaries(portfolioProjectDeps, now, Number.MAX_SAFE_INTEGER);
    const { selected, total, work, ambiguous } = workspaceSources({ ledger, registry: projectRegistry, sessions: registry, list, now });
    return portfolioFacts(ledger, selected.map(x => x.p), work, now, {
      partial: total > selected.length || ambiguous.size > 0,
      canDelegate: scope => canDelegatePortfolio(scope, cfg.workRoot),
    });
  };
  if (cfg.neoEnv?.enabled === true) cfg.localEnv = projectRegistry.localEnv();
  // The cause seam (ADR-0015): ONE trace per daemon, shared by Telegram, the web console, the todo
  // queue (through the frontends' dispatch deps), scheduled loops and ingress — so every surface
  // files its lines in the same threads.
  const trace = createTrace({ ledger, registry, companyFolder: cfg.companyFolder, settleDecisions: () => cfg.decisionSettle?.enabled ?? true, settleCfg: () => cfg.decisionSettle });
  // The per-project todo queues (ADR-0008). A todo still "running" was cut short with the dispatch
  // above: keep it as `retry` with its stop point, or fail it once its retries are used up (ADR-0027). Queued todos stay queued; the
  // heartbeat tick releases them in order once the operator channel registers its launcher.
  // Neo's handoff notes live outside every project repo (ADR-0029).
  setNeoNotesDir(cfg.handoffNotesDir);
  // A done todo made from a project note resolves the note (ADR-0043); `notes` is built below and only
  // read when a todo ends.
  const todoSummaryCfg = cfg.todoSummary ?? DEFAULT_TODO_SUMMARY_CFG;
  /** The meter and the API cooldown, set once they exist (they are built after the queue). */
  const summaryGate: { meter?: Meter; cooldown?: ApiCooldown } = {};
  // Held API waits (ADR-0060): one registry for dispatch and the queue, so `todo retry` ends a limit wait now.
  const apiWaits = createApiWaits({ ledger });
  /** The P0 pace signal, set once the spend journal exists (it is built after the queue). */
  const paceGate: { signal?: PaceSignal } = {};
  /** The hung-holder guard (ADR-0167), built with the other guards: the queue reads its CPU clock. */
  const hung: { guard?: ReturnType<typeof createHungHolderGuard> } = {};
  const todo = createTodoQueue({
    holder: {
      thresholds: cfg.liveness ?? DEFAULT_LIVENESS_THRESHOLDS, longTurnAlertMs: cfg.longTurnAlertMs, queueHungHolderMs: cfg.queueHungHolderMs ?? 0,
      cpuIdleSince: (sessionId) => hung.guard?.cpuIdleSince(sessionId),
    },
    toolControl: { cfg: cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG, reply: (text, project) => alertOperator(`ℹ️ ${project}: ${text}`) },
    queueTiming: cfg.todoTiming,
    ledger, registry, mainWorkspace:admission, onFailure: () => cfg.todoOnFailure, retryBackoffMs: () => cfg.todoRetryBackoffMs, waitAlertMs: () => cfg.todoWaitAlertMs, apiWaits, goalMode: () => cfg.goalMode,
    // A short human summary for each new todo (ADR-0059): AI proposes, the engine accepts or keeps its own.
    // Claude only (a Codex own-work setup has no Claude model to ask); it waits while the reserve is held or the
    // API is throttled; the runner books its cost under the `summary` label (both built below, read when a todo is made).
    summarize: createTodoSummarizer({
      cfg: todoSummaryCfg, model: pinnedModel(cfg.models, todoSummaryCfg.model) ?? todoSummaryCfg.model,
      provider: () => cfg.providers.ownWork,
      mayRun: () => !summaryGate.meter?.shouldThrottleBackground() && !summaryGate.cooldown?.activeAt(Date.now()),
    }),
    lanes: () => cfg.lanes ?? DEFAULT_LANES_CFG,
    pr: prCfg,
    onDone: (t) => void notes.onTodoEnd(t, Date.now()).catch((e) => faults.report("notes.onTodoEnd", e, { todo: t.id })),
    // Best of N (plan v2 Q.4, ADR-0120 amendments 3-4): `bestOfN.enabled` off at boot = no seam (today's path). On, the
    // queue still forks only a prepared W8 worktree; the risk rules also read the approved plan's paths, and the
    // changed-lines tie-break reads W8's private numstat only when W8 is composed.
    ...bestOfNQueueDeps({ cfg: () => cfg, pace: () => paceGate.signal, now: Date.now,
      planPaths: (t) => approvedPlanPaths(ledger, t, (cfg.plans ?? DEFAULT_PLANS_CFG).maxBytes),
      ...(launchAdmission.composed ? { changedLines: launchAdmission.composed.changedLines } : {}) }),
  });
  const cutTodos = todo.recover({ now: bootAt, autoReclaim: cfg.todoAutoReclaim });
  await launchAdmission.recover();
  await launchAdmission.recoverWorkspaces();
  // A todo parked on a decision that already closed is never left waiting (ADR-0054).
  faults.guard("boot.releaseOrphans", () => todo.releaseOrphans());
  const engineProducerDeps: EngineProducerDeps = {
    ledger,
    registry,
    cfg: { ...(cfg.attention ?? DEFAULT_ATTENTION_CFG), approvalRemindMs: (cfg.governor ?? DEFAULT_GOVERNOR_CFG).approvalRemindMs, companyFolder: cfg.companyFolder },
    instructionItemHours: cfg.governor?.instructionFiles?.check.itemHours,
    instructionMaxFileBytes: cfg.governor?.instructionFiles?.check.maxFileBytes,
  };
  /** One engine-producer pass: the same context measure the gates and the console use, over the
   *  session-specific SDK-reported windows (ADR-0013, ADR-0108). */
  /** The pace of each window with a known share (ADR-0113): the alerts and the digest line read it. */
  const currentPaces = () => paceView({ ledger, limits: usage.rateLimits(), cfg: cfg.usage ?? USAGE_DEFAULTS, now: Date.now() });
  const attentionEngineTick = (): void => {
    const run = runEngineProducer(
      {
        ...engineProducerDeps,
        measure: (s) => measureContext(s.order.folder, s.sdkSessionId, { windowTokensByModel: contextWindows(ledger, cfg.contextPolicy.windowTokensByModel, s.sdkSessionId), facts: (id) => spend.book.sessionFacts(id) }),
        // ADR-0067: Neo's own items — the task history's service states (newest pass) and the backup state.
        neoFolder,
        // A configured store that failed to open has no report. Keep its existing alerts.
        ...(historyCfg.enabled ? { history: { cfg: historyCfg, services: () => servicesOf(historyRuntime.latest()) } } : {}),
        backups: () => backups.state(),
        // W7 §9.6: memory health over the repo feed's newest target list (kept by the scan tick below).
        ...(cfg.autoMemory ? { memory: { cfg: cfg.autoMemory, targets: targetList.get } } : {}),
        // ADR-0113: the usage alerts (off unless usage.alerts.enabled).
        usage: { cfg: () => cfg.usage ?? USAGE_DEFAULTS, pace: currentPaces, findings: () => readMeterFindings(ledger) },
      },
      Date.now(),
    );
    // One line per usage item that just opened (the item itself stays in the attention list).
    for (const line of usageAlertLines(ledger, run.opened)) alertOperator(line);
  };
  // The running build (spec §8.4): recorded once at boot, so the restart producer and /gated can say
  // what is built but not running. The Neo repo is the daemon's working folder.
  const configHashNow = (): string | undefined => {
    try {
      return createHash("sha256").update(readFileSync(join(neoFolder, "config.json"))).digest("hex");
    } catch {
      return undefined; // no config.json: nothing to compare
    }
  };
  // The previous daemon life's start, read before this boot is recorded (ADR-0054, below).
  const prevBoot = faults.guard("boot.previous", () => ledger.lastBoot());
  const thisBoot = faults.guard("boot.record", () => {
    const facts = bootFacts(neoFolder);
    if (!facts) return undefined;
    let sdkVersion: string | undefined;
    try {
      sdkVersion = (JSON.parse(readFileSync(join(neoFolder, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"), "utf8")) as { version?: string }).version;
    } catch {
      // not installed here: the boot record just has no SDK version
    }
    const boot: BootRow = { at: Date.now(), ...facts, ...(sdkVersion ? { sdkVersion } : {}), ...(configHashNow() ? { configHash: configHashNow() } : {}) };
    ledger.recordBoot(boot);
    return boot;
  });
  // Why the previous run stopped (plan v2 R.5): a graceful stop left its cause; none = an unclean stop.
  const lastStop = bootReason(ledger, !prevBoot);
  console.log(`  last stop -> ${lastStop.previous}${lastStop.stoppedAt ? ` at ${new Date(lastStop.stoppedAt).toISOString()}` : ""}`);
  // Every order ends (ADR-0054): one silent through the whole previous daemon life was cut off. Its own
  // guard: a failure here never costs the boot record.
  if (prevBoot) {
    faults.guard("boot.interruptedOrders", () => {
      const n = ledger.endInterruptedOrders(prevBoot.at);
      if (n) ledger.recordEvent("orders_interrupted", { data: { count: n, since: prevBoot.at } });
    });
  }
  const restartDeps = (): RestartDeps => ({
    folder: neoFolder,
    boot: thisBoot,
    branchPrefixes: (cfg.restart ?? DEFAULT_RESTART_CFG).branchPrefixes,
    // Finished work that does not run is one loud item (ADR-0054).
    integrationBranch: (cfg.restart ?? DEFAULT_RESTART_CFG).integrationBranch,
    maxUndeployedDays: (cfg.restart ?? DEFAULT_RESTART_CFG).maxUndeployedDays,
    updates: thisBoot ? restartNeededSince(ledger, thisBoot.at) : [],
    configHash: configHashNow(),
  });
  const gated = (): string => gatedText(restartDeps());
  // The build label under the console logo (ADR-0056): this boot's commit and the package version read
  // now, at the same moment, so it names what runs even after a later checkout or pull.
  const build = faults.guard("boot.build", () => {
    let pkgVersion: string | undefined;
    try {
      pkgVersion = (JSON.parse(readFileSync(join(neoFolder, "package.json"), "utf8")) as { version?: string }).version;
    } catch {
      // no readable package.json: the label shows the commit only
    }
    return runningBuild(thisBoot, pkgVersion);
  });
  // The daily attention digest (AC5.5): a high item → the Decisions group, else the operator's DM.
  const sendDigest = async (text: string, priority: "result" | "progress", buttons: Array<{ id: number; actions: AttentionAction[] }>): Promise<{ chatId: number; messageId: number } | void> => {
    const target = priority === "result" ? (cfg.decisionsChatId ?? admin.adminId()) : admin.adminId();
    if (!operatorApi || target === undefined) return;
    const hours = (cfg.attention ?? DEFAULT_ATTENTION_CFG).snoozeHours;
    const m = await operatorApi.sendMessage(target, text, buttons.length ? { reply_markup: attentionKeyboard(buttons.map((b) => ({ ...b, stamp: currentAttentionStamp(ledger, b.id, Date.now()) })), hours) } : {});
    // The digest's rows follow the answer like a /attention reply's do (ADR-0102 §6.2).
    if (buttons.length) faults.guard("digest.cardPosts", () => ledger.recordCardPosts({ chatId: target, messageId: m.message_id, kind: "digest", rows: digestPostRows(buttons), at: Date.now() }), { target });
    return { chatId: target, messageId: m.message_id };
  };
  // The tools catalogue (ADR-0044): its cards and the API relay behind `tool_api`. A load error is
  // recorded and the daemon goes on without the relay — it never crashes on a bad card.
  const relayKeys = new Set<string>();
  const toolsCfg = cfg.tools ?? DEFAULT_TOOLS_CFG;
  let toolUsage: ReturnType<typeof createToolUsageReader> | undefined;
  const toolsDir = isAbsolute(toolsCfg.catalogueDir) ? toolsCfg.catalogueDir : join(neoFolder, toolsCfg.catalogueDir);
  // Every card file's relay key stays in the engine whatever its status — also a card that fails to
  // load, so a broken card never leaks its key to a worker (ADR-0050 §7).
  faults.guard("tools.relayKeys", () => { for (const k of relayKeyNames(toolsDir)) relayKeys.add(k); }, {});
  const tools = faults.guard("tools.catalogue", () => {
    const catalogue = openCatalogue({
      dir: toolsDir,
      cfg: toolsCfg, skills: fsSkillSource(), ledger,
      // Ranking learns from what worked (ADR-0044 Phase 3): done orders that used a card, last 30 days.
      usage: (cards) => {
        toolUsage = createToolUsageReader({ path: LEDGER_PATH, busyTimeoutMs, ledger, cards, cfg: toolsCfg });
        return toolUsage;
      },
    });
    const { cards, errors } = catalogue;
    for (const c of cards) if (c.relay?.envKey) relayKeys.add(c.relay.envKey);
    if (errors.length) {
      ledger.recordEvent("tools_catalogue_errors", { data: { count: errors.length, first: errors.slice(0, 5) } });
      console.error(`[tools] ${errors.length} card error(s); relay off: ${errors[0]}`);
      return undefined;
    }
    return catalogue;
  }, {});
  // A task the operator keeps giving a project, with no tool that fits, becomes one attention item, once a
  // day (ADR-0044 skillify). No catalogue (a card error): no suggestions.
  const skillify = tools
    ? skillifyTick({ ledger, catalogue: tools, cfg: toolsCfg, keepResolvedMs: (cfg.attention ?? DEFAULT_ATTENTION_CFG).keepResolvedDays * 86_400_000 })
    : undefined;
  // Skill drafts from verified wins (plan v2 L.1, ADR-0119): off unless `learn.skills.propose`. One pass at a time; it
  // waits while background work is throttled. The drafter runs on the judge path with zero tools, booked as `judge`.
  const learnSkills = (() => {
    let running = false;
    const skillsCfg = () => (cfg.learn ?? LEARN_DEFAULTS).skills;
    const draft = realSkillDrafter(
      () => profileDeps(cfg, "judge", { spend: { labels: { source: "judge", workClass: "background" } } }),
      () => pinnedModel(cfg.models, skillsCfg().model) ?? skillsCfg().model,
    );
    return (): void => {
      if (running || !skillsCfg().propose || summaryGate.meter?.shouldThrottleBackground()) return;
      running = true;
      void skillProposalTick({ ledger, cfg: skillsCfg, now: () => Date.now(), draft })
        .catch((e) => faults.report("learn.skills", e))
        .finally(() => { running = false; });
    };
  })();
  // The operator model (plan v2 L.4): off unless `learn.operatorModel.file`; then the company session and the dispatch
  // preamble get the block on a fresh start of own work. The file is Neo's own (under the engine folder).
  const operatorModelCfg = () => (cfg.learn ?? LEARN_DEFAULTS).operatorModel;
  configureOperatorProfile(fileProfileReader(operatorModelCfg, process.cwd()));
  // Scrub the worker env (ADR-0050 §7): relay keys never reach a worker; the engine's own file keys
  // are listed by name in `report` mode (the default) and removed only in `strip` mode.
  {
    const wcfg = (cfg.tools ?? DEFAULT_TOOLS_CFG).workerEnv;
    const scrub: EnvScrubOptions = { engineKeys: new Set(loadedDotEnvKeys()), relayKeys: alwaysStripped({ relayKeys, deploy: cfg.deploy, observability: cfg.observability, incidents: cfg.incidents }), inherit: new Set(wcfg.inherit), mode: wcfg.engineSecrets };
    if (cfg.solo?.enabled) {
      scrub.relayKeys = new Set([...scrub.relayKeys, ...soloDeniedKeys(cfg.claudeAuth?.apiKeyEnv)]);
    }
    setDefaultEnvScrub(scrub);
    setRunCommandScrub(scrub);
    setRunCommandCfg(cfg.runCommand ?? DEFAULT_RUN_COMMAND_CFG);
    configureWorkerNetwork(cfg.workerNetwork);
    configureCodexOwnWork(cfg.codexOwnWork);
    setEngineTimeouts(cfg.engineTimeouts ?? DEFAULT_ENGINE_TIMEOUTS);
    if (cfg.updates.timeouts) setUpdateTimeouts(cfg.updates.timeouts);
    const names = scrub.mode === "report" ? reportableEngineKeys(scrub) : [];
    if (names.length) ledger.recordEvent("worker_env_report", { data: { names } });
  }
  // The repo scan (spec §7): git + GitHub for every tracked repo, every github.scanEveryMs, one at a
  // time, in the background — a tick only starts it (single-flight).
  let scanning = false;
  let lastScanAt = 0;
  const attentionScanTick = (): void => {
    const gh = cfg.github ?? DEFAULT_GITHUB_CFG;
    if (scanning || Date.now() - lastScanAt < gh.scanEveryMs) return;
    scanning = true;
    lastScanAt = Date.now();
    const scan = runScan({
      ledger, registry, read: createGitRead({ timeoutMs: gh.callTimeoutMs }), workRoot: cfg.workRoot, neoFolder,
      attention: cfg.attention ?? DEFAULT_ATTENTION_CFG, projects: cfg.projects ?? {}, now: () => Date.now(),
      probeTimeoutMs: gh.callTimeoutMs,
      // PR links and the merge notice (ADR-0097): the customer-lineage check is the history firewall.
      pr: prCfg, notice: prNotice, allowed: (ids) => firewallAllowed(ledger, ids),
      // W5 T22: per-environment probes from the registry; the undeployed notice only with deploys on (today's scan otherwise).
      deployTargets: (p) => projectRegistry.targets(p),
      undeployedNoticeHours: () => ((cfg.deploy ?? DEFAULT_DEPLOY_CFG).enabled ? (cfg.deploy ?? DEFAULT_DEPLOY_CFG).undeployedNoticeHours : 0),
      // W6 T12/T22: the catalogue sync inside the scan; a no-op while `catalog.enabled` is false.
      catalog: scanCatalogDeps(cfg),
    }).finally(() => void (scanning = false));
    faults.contain("attention.scan", scan);
  };
  console.log(`  boot      -> ${thisBoot ? `${thisBoot.headSha.slice(0, 7)} on ${thisBoot.branch}` : "not recorded (git unreadable)"} (/gated)`);
  console.log(`  updates   -> ${cfg.updates.enabled ? `every ${cfg.updates.everyMs / 3_600_000}h` : "OFF"} · hold breaking: ${cfg.updates.holdBreaking ? "on" : "off"} (/updates)`);
  console.log(`  todo      -> ${cutTodos} cut-short todo(s) kept to retry (or failed) with their stop point; on failure: ${cfg.todoOnFailure}`);
  // The operator-channel broadcast bus: Telegram + the web console each register a sink, so one
  // operator conversation mirrors across both surfaces (engine/operator-bus.ts).
  const bus = createOperatorBus();
  // Per-project trust. `knownFolders` (every folder the ledger has an order for) is read once, by
  // the trust schema migration, so the new-projects default never trusts an existing project.
  const trust = openTrustStore("data/trust.db", {
    trustNewProjects: cfg.trustNewProjects,
    knownFolders: () => ledger.folders(),
    busyTimeoutMs,
  });
  const inbox = openInbox("data/inbox.db", { busyTimeoutMs, supportEnabled: cfg.support?.enabled }); // customer messages — plain data, shown in the web
  // Measured subscription usage from Claude Code's own transcripts (for /usage) and the live rate-limit windows.
  const usage = createDaemonUsageMeter({
    solo: cfg.solo?.enabled,
    projectsDir: join(homedir(), ".claude", "projects"),
    claudeJsonPath: join(homedir(), ".claude.json"),
  });
  // The spend journal (W4, ADR-0090): the sink every run books through, the journal meter (background work is held by
  // what the journal says, so a restart loses nothing), and the limit windows seeded from the persisted samples.
  const spend = bootSpend({ ledger, usage, cfg: () => cfg, now: Date.now });
  const meter = spend.meter;
  summaryGate.meter = meter;
  paceGate.signal = spend.paceSignal;
  // The transcript archive (W4 §6.4): its task facts come from bounded reads; the config is read live.
  const transcriptsCfg = (): TranscriptsCfg => cfg.transcripts ?? readTranscriptsCfg(undefined, process.cwd()).cfg;
  const archive = bootArchive({
    ledger, transcripts: transcriptsCfg, now: Date.now,
    facts: (c) => taskFactsOf({ ledger, transcripts: transcriptsCfg, verifyMode: (project) => verifyHub.modeFor(project) })(c),
    alert: (line) => alertOperator(line),
  });
  const dailyPrune = createDailyPrune({ now: Date.now, archive, ledger, spend: () => cfg.spend });
  // Post an ALERT-priority engine line (watchdog stalls, loop-failure) straight to the operator over
  // the raw Bot API — these fire from the daemon tick, outside the pipeline/sink. Routes to the
  // unmuted Decisions chat when configured (so a stall/crash is never lost in the muted DM), else
  // the admin DM. A dropped line never throws (best-effort, must not crash the daemon).
  // Every engine-side Bot API call goes through the same flood gate as the bot (installFloodGate).
  const operatorApi = cfg.telegramToken ? createOperatorApi(cfg.telegramToken) : undefined;
  const alertOperator = (text: string): void => {
    const target = cfg.decisionsChatId ?? admin.adminId();
    if (!operatorApi || target === undefined) return;
    // A failed alert is logged (the API logs a refused call; this logs a network error) — never a
    // fault of its own, because the fault reporter alerts through here.
    operatorApi.sendMessage(target, text).catch((e) => console.error(`[alert] not delivered: ${e instanceof Error ? e.message : String(e)}`));
  };
  // Quiet hours (plan v2 T.2): a scheduled loop's line and a note told "now" are background results: inside the
  // window they wait for the next digest (the web console still gets the mirror). Alerts never pass through here.
  const quietHold = quietHolder({ cfg: () => cfg.quietHours, store: ledger });
  // A config.json that still sets `memory.*` (ADR-0100): ignored, and named once per boot.
  {
    const retired = retiredMemoryAlert(cfg.retiredMemoryKeys ?? []);
    if (retired) {
      alertOperator(`⚠️ ${retired}`);
      ledger.recordEvent("memory_retired_config", { data: { keys: cfg.retiredMemoryKeys } });
    }
  }
  // A config value the loader refused (an unusable W4 knob, for one): one event per refusal, per boot.
  recordConfigRefusals(cfg, ledger);
  // Trailer mode `require` with verification `off` acts as `ask` (W7 spec §8.5): one warning per project at boot.
  if (cfg.history && cfg.verify) {
    for (const project of requireWithoutVerify(cfg.history.trailers, cfg.verify)) {
      ledger.recordEvent("config_warning", { data: { key: "history.trailers", project } });
    }
  }
  // The disk guard's heartbeat step (ADR-0068); off with NEO_DISK_GUARD=0 or config diskGuard.enabled.
  const diskGuardStep = cfg.diskGuard?.enabled ? createDiskGuardStep({ kitDir: cfg.diskGuard.kitDir, ledger, alert: alertOperator }) : undefined;
  // The task history (ADR-0067): off → no store and no worker tool; a history.db that cannot be opened is
  // moved aside (when corrupt) with one alert, and the engine runs on with history "not available". The Qdrant
  // URL and the keys come from the env the loader filled (`loadConfig`), named in the config, never logged.
  const historyCfg = cfg.history ?? HISTORY_DEFAULTS;
  // The repo feed's targets (W7 §5.1) and the newest list of them, which `/memory` and `/correct` read (they are sync).
  const historyRead = createGitRead({ timeoutMs: historyCfg.repos.gitTimeoutMs, batchBytes: historyCfg.provenance.batchBytes });
  const loadTargets = (): Promise<RepoTarget[]> =>
    repoTargets({ ledger, read: historyRead, workRoot: cfg.workRoot, neoFolder, repos: historyCfg.repos, env: process.env });
  // Filled here at boot and refreshed on the engine tick (below), so `/memory` and the memory health do not wait on
  // the history pass (which is off with history); that pass also sets it when it lists the targets.
  const targetList = createTargetList<RepoTarget>({ load: loadTargets, everyMs: (cfg.github ?? DEFAULT_GITHUB_CFG).scanEveryMs, now: Date.now });
  faults.contain("memory.targets", () => targetList.refresh());
  const health = createHealthMonitor({
    cfg: () => cfg.health,
    rssBytes: () => process.memoryUsage.rss(),
    dbPing: () => ledger.ping(),
    context: describeHostLoad(),
    report: (text) => {
      console.error(`[health] ${text}`);
      alertOperator(text);
    },
  });
  const historyRuntime: HistoryRuntime = startTaskHistory({
    cfg: historyCfg,
    constrained: () => health.constrained() || loadavg()[0]! > availableParallelism(),
    ledger,
    workRoot: cfg.workRoot,
    read: historyRead,
    targets: targetList.discover,
    excludeBranchPrefix: (cfg.customerSessions ?? DEFAULT_CUSTOMER_SESSIONS_CFG).branchPrefix,
    prodTelemetry: () => (cfg.observability ?? DEFAULT_OBSERVABILITY_CFG).prodTelemetry,
    env: process.env,
    events: (kind, data) => ledger.recordEvent(kind, { data }),
    alert: alertOperator,
    report: (component, err) => faults.report(component, err),
  });
  const history = historyRuntime.history;
  // Verified done (WCCA W1, ADR-0085): one hub for the operator surfaces (the ingress path never gets it). The
  // held-out suite is fenced from every worker, and verification worktrees a crash left behind go at boot.
  // W6 (ADR-0103): the contract gates read the accepted graph, `git show` and the live commits; without `contracts` a sided check is "unavailable".
  const csGit = createGitRead({ timeoutMs: (cfg.github ?? DEFAULT_GITHUB_CFG).callTimeoutMs });
  const contractsCfg = () => cfg.verify?.contracts ?? DEFAULT_CONTRACTS_CFG;
  const verifyHub = createVerifyHub({
    ledger, cfg: () => cfg, run: runCommand, review: reviewChange, runOrder, meter, neoFolder, now: Date.now,
    contracts: hubContractsOf({ ledger, registry: projectRegistry, git: csGit, contracts: contractsCfg }),
    // ADR-0115 1.8: the tester (inert unless `verify.tester.enabled` and a todo has a required-tester item).
    runTester, playwright: PLAYWRIGHT_MCP, startApp: (spec, wt, o) => startApp(spec, wt, realAppDeps, o),
    // ADR-0121: the research kind's judge (only a research order, which needs `kinds.enabled`, reaches it).
    researchJudge: runResearchJudge, renderLook: runRenderLook,
  });
  faults.guard("verify.heldOutRoots", () => setHeldOutRoots(verifyHub.heldOutRoots()));
  // Skill and plugin installs ask the operator on every run (plan v2 S.4); the lists live in governor.instructionFiles.
  faults.guard("governor.skillInstalls", () => setSkillInstallGuard(cfg.governor?.instructionFiles ?? DEFAULT_INSTRUCTION_FILES_CFG));
  faults.guard("verify.bootSweep", () => sweepVerifyRoots([verifyHub.cfg().worktreeRoot, verifyHub.heldOutRoots()[1]!], gitWrite));
  // The prod rule set (W5, ADR-0095): built-ins off unless `policy.prodRules` or `neoEnv`; the floor, operator rows and
  // `policy.prodReach` (plan v2 S.2) always apply. Recompiled by each `/rules` change.
  const policyBoot = bootPolicy({ cfg, ledger, registry: projectRegistry, dataDir: join(process.cwd(), "data"), now: Date.now });
  policyBoot.recompile();
  // Hosts, deploy cards and the runner (W5): built only with `deploy.enabled` and a remote host; otherwise nothing runs.
  const deployBoot = bootDeploy({
    cfg, ledger, registry: projectRegistry, hub: verifyHub, now: Date.now,
    // W6 T15: the compatibility step of a proposal; inert unless `catalog.enabled` and `verify.contracts.matrix.onProposal`.
    compat: createDeployCompat({ ledger, registry: projectRegistry, git: csGit, hub: verifyHub, catalogEnabled: () => (cfg.catalog ?? DEFAULT_CATALOG_CFG).enabled, contracts: contractsCfg }),
    knownHostsDir: join(process.cwd(), "data", "deploy", "known-hosts"),
    ...(operatorApi ? { cardApi: operatorApi } : {}),
    chatId: () => cfg.decisionsChatId ?? admin.adminId(),
    isAdminId: (id) => admin.isAdmin(id),
    run: runCommand,
    prodTelemetry: () => (cfg.observability ?? DEFAULT_OBSERVABILITY_CFG).prodTelemetry,
  });
  const deployFront = frontendDepsOf({ deploy: deployBoot, rulesChanged: policyBoot.recompile, audit: auditOf({ cfg, ledger, registry: projectRegistry, neoFolder }), registry: projectRegistry });
  // A start-by that passed while the engine was down expires; it never starts (review focus 2).
  if (deployBoot) faults.contain("deploy.bootReconcile", deployBoot.reconcileAtBoot());
  console.log(`  deploy    -> ${deployBoot ? `on: ${projectRegistry.hosts().filter((h) => h.ssh).length} remote host(s), heartbeat every ${(cfg.deploy ?? DEFAULT_DEPLOY_CFG).heartbeat.everyMs / 1000}s` : "OFF"}; prod rules: ${cfg.policy?.prodRules ?? "off"}`);
  console.log(`  history   -> ${!historyCfg.enabled ? "OFF" : historyRuntime.available ? `${historyCfg.dbPath} (search + worker tools)` : "NOT available (history.db could not be opened; see the alert)"}`);
  // Snapshot backups (ADR-0067 Decision 8): each listed SQLite file on its own cron, in a child process (the
  // event loop never waits on the copy), plus the weekly restore drill. One alert per failure streak; the
  // attention producer reads `backups.state()` for the `backup_failed` item.
  const backupCfg = cfg.backup ?? BACKUP_DEFAULTS;
  const backups = createBackupSchedule({
    cfg: backupCfg,
    baseDir: process.cwd(),
    bun: process.execPath,
    events: (kind, data) => ledger.recordEvent(kind, { data }),
    alert: alertOperator,
  });
  console.log(`  backup    -> ${backups.jobs.length ? `${backupCfg.dir} (${backupCfg.databases.map((d) => `${d.path} @ ${d.cron}`).join(", ")}; drill @ ${backupCfg.drillCron})` : "OFF (no database listed)"}`);

  // Project notes (ADR-0043): one project tells another. A request or a high finding is told to the
  // operator at once (through the flood gate, like the digest); the rest wait for the digest.
  // Questions (ADR-0050): a read-only consult run answers them; notes from main and late answers reach
  // a worker of the folder at its next step (notesWiring: steered into a live turn, never into an idle
  // session — the pipeline and dispatch prepend them to its next follow-up or resume).
  // One consult runner (ADR-0050): project notes and the no-progress diagnosis (W1 §6.7) share it.
  const consultRunner = createConsultRunner({ runOrder, cfg, catalogue: tools, ledger, history });
  const notes = createProjectNotes({
    ledger,
    cfg: cfg.notes ?? DEFAULT_NOTES_CFG,
    workRoot: cfg.workRoot,
    companyFolder: cfg.companyFolder,
    trace,
    notifyNow: (row) => {
      if (quietHold(noteNowText(row), row.project, "result")) return;
      faults.contain("notes.notifyNow", () => void sendDigest(noteNowText(row), "result", [{ id: row.id, actions: attentionActions(row) }]).catch((e) => faults.report("notes.notifyNow", e, { id: row.id })));
    },
    consult: consultRunner,
    catalogue: tools,
    meter,
    ...notesWiring({
      registry,
      notes: () => notes,
      get worker() { return cfg.providers.ownWork; },
      lastSessionFor: (folder) => ledger.lastSessionRow(folder, SUB_CHAT),
      occupancyPct: (folder, sid) => {
        const sig = measureContext(folder, sid, { windowTokensByModel: contextWindows(ledger, cfg.contextPolicy.windowTokensByModel, sid), facts: (id) => spend.book.sessionFacts(id) });
        return sig.turns > 0 ? Math.round(sig.occupancy * 100) : undefined; // nothing measured → never forked
      },
    }),
  });
  // Questions a reload cut off get their "no answer: reload" now; held answers past the hold expire.
  faults.guard("notes.sweepQuestions", () => notes.sweepQuestions(Date.now()));
  // Graceful reload: SIGTERM (supervisor) or /reload (operator) → stop accepting new work,
  // ask running workers to wrap up (commit green work + WIP note), wait a bounded drain window,
  // persist every open session's resume id, then exit 0 so the supervisor restarts us.
  const lifecycle = createLifecycle();
  // One shared API-throttle gate for the whole engine: any worker that gets rate-limited/overloaded
  // arms it, and NEW background work (dispatches, loop fires) waits it out instead of earning
  // another 429. The operator's own interactive messages are never held — that's the headroom.
  const cooldown = createApiCooldown({ cooldownMs: cfg.apiCooldownMs });
  summaryGate.cooldown = cooldown;
  // Frontend stop hooks, run FIRST on shutdown. Telegram long polling only confirms an update on
  // the *next* getUpdates (grammy does it in bot.stop()), so exiting straight after the /reload
  // handler left that update unconfirmed — Telegram redelivered it on boot and the daemon reloaded
  // again, forever. Stopping the poller up front also means the offset is already committed if
  // systemd SIGKILLs us mid-drain, and messages sent during the drain simply wait for the restart.
  const restartScan = createRestartScan(restartDeps, drafts => {
    if (lifecycle.draining()) return;
    reconcileAll(ledger, "restart", drafts, Date.now(), { keepResolvedMs: (cfg.attention ?? DEFAULT_ATTENTION_CFG).keepResolvedDays * 86_400_000 });
  });
  // The console, /list and Neo handoffs share the completed background observation (ADR-0054).
  const deployGap = restartScan.gap;
  const buildCheck = restartScan.check;
  setDeployFacts({ neoFolder, gap: deployGap });
  const stopHooks: Array<() => Promise<unknown>> = [async () => usage.reader.close(), async () => restartScan.close()];
  if (toolUsage) stopHooks.push(async () => toolUsage?.close());
  const planner = portfolioEnabled && process.env.NEO_WORKSPACE_PLANNER === "1"
    ? faults.guard("planner.open", () => openPlanner("data/planner.db", {
      busyTimeoutMs,
      followupsEnabled: process.env.NEO_WORKSPACE_PLANNER_FOLLOWUPS === "1",
      currencies: process.env.NEO_WORKSPACE_PLANNER_CURRENCIES?.split(",").map(code => code.trim()),
      reportDays: process.env.NEO_WORKSPACE_PLANNER_REPORT_DAYS === undefined ? undefined : Number(process.env.NEO_WORKSPACE_PLANNER_REPORT_DAYS),
    })) : undefined;
  // Set once the operator Bot API and the notice store exist (below); a no-op before that.
  let clearCards: () => Promise<void> = async () => {};
  let drainStarted = false;
  const shutdown = (why: string): void => {
    if (drainStarted) return;
    drainStarted = true;
    noteShutdown(ledger, why, Date.now());
    lifecycle.beginDrain(); // refuse new orders/dispatches immediately, before we stop polling
    // Own our shutdown deadline instead of leaning on a systemd stop timeout: force-exit after the
    // config-derived failsafe if any bounded phase overruns. Lets the unit use TimeoutStopSec=infinity
    // (defer to the engine) so systemd never SIGKILLs mid-drain — the cause of leaked workers.
    setTimeout(() => process.exit(1), shutdownFailsafeMs(cfg.drainWindowMs, (cfg.engineTimeouts ?? DEFAULT_ENGINE_TIMEOUTS).stopFrontendsMs)).unref();
    console.log(`[reload] ${why}: draining running sessions (≤${cfg.drainWindowMs / 1000}s), saving open sessions…`);
    void stopFrontends(stopHooks, { timeoutMs: (cfg.engineTimeouts ?? DEFAULT_ENGINE_TIMEOUTS).stopFrontendsMs })
      .then(() => drainAndPersist({ registry, ledger, lifecycle, drainMs: cfg.drainWindowMs }))
      .then((r) => console.log(`[reload] drained ${r.drained.length} · interrupted ${r.interrupted.length} · persisted ${r.persisted} — exiting for restart`))
      .catch((e) => console.log(`[reload] drain error: ${e instanceof Error ? e.message : e}`))
      // Tool-call cards: the next boot cannot act on them, so they leave the chat now (bounded wait).
      .then(() => Promise.race([clearCards().catch(() => {}), new Promise((r) => setTimeout(r, (cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG).cardSweepMs))]))
      .finally(() => {
        faults.guard("history.close", () => historyRuntime.close());
        process.exit(0);
      });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  const requestReload = (): void => shutdown("/reload");
  /** Count uncovered turns, queued inputs and background tasks alongside running todos. */
  const busyWork = (): string[] => {
    const todos = ledger.listTodos({ statuses: ["running"] });
    const covered = new Set(todos.map((t) => t.folder));
    const inTurn = registry
      .list()
      .filter((s) => s.status === "running" && !covered.has(s.order.folder) && hasReloadWork(registry.getControl(s.id)))
      .map((s) => s.name);
    return [...todos.map((t) => `${t.project} #${t.id}`), ...inTurn];
  };
  /** /reload (3 Dec 2026): wait for running work instead of cutting it; the queue starts nothing new meanwhile.
   *  The heartbeat step "reloadPending" reloads once nothing runs, or after reloadWaitMaxMs. */
  const requestReloadWhenIdle = (): string[] => {
    const busy = busyWork();
    if (busy.length === 0) {
      requestReload();
      return [];
    }
    lifecycle.setReloadPending(Date.now());
    console.log(`[reload] waiting for running work: ${busy.join(", ")}`);
    return busy;
  };

  const toolNotices = createToolNotices();
  const toolCfg = cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG;
  // ADR-0166: a shell loop that only polls is stopped when the task it waits on has ended, or after a maximum time.
  const waitLoopGuard = createWaitLoopGuard({
    registry, ledger, cfg: toolCfg,
    reply: (text, project) => alertOperator(`ℹ️ ${project}: ${text}`),
  });
  // ADR-0167: a command that gives no output and uses no CPU, with a todo queued behind it, is stopped.
  hung.guard = createHungHolderGuard({
    registry, ledger, cfg: toolCfg,
    queueHungHolderMs: cfg.queueHungHolderMs ?? 0,
    wedgedAfterMs: (cfg.liveness ?? DEFAULT_LIVENESS_THRESHOLDS).wedgedAfterMs,
    todoWaiting: (session) => todo.holdsWaiting(session),
    exempt: (session) => session.currentRun?.todoId !== undefined && todo.isReverifying?.(session.currentRun.todoId) === true,
    reply: (text, project) => alertOperator(`ℹ️ ${project}: ${text}`),
  });
  // A card leaves the chat when its call ends — by itself, by Stop or by Background, from any surface
  // (ADR-0058 amendment). An in-memory check; Telegram is called only for a card to remove.
  // One card job at a time: the heartbeat's post+sweep and the sweep timer never overlap.
  let cardsBusy = false;
  const oneCardJob = async (job: () => Promise<void>): Promise<void> => {
    if (cardsBusy) return;
    cardsBusy = true;
    try {
      await job();
    } finally {
      cardsBusy = false;
    }
  };
  if (operatorApi) {
    const api = operatorApi;
    setInterval(() => void oneCardJob(() => sweepToolCards({ notices: toolNotices, registry, api, cfg: toolCfg, now: Date.now })).catch((e: unknown) => faults.report("toolNotices.sweep", e)), toolCfg.cardSweepMs).unref();
    clearCards = () => clearToolCards({ notices: toolNotices, api });
  }
  const postNotices = async (): Promise<void> => {
    const target = admin.adminId();
    if (!operatorApi || target === undefined) return;
    const api = operatorApi;
    await oneCardJob(() =>
      postToolNotices({ notices: toolNotices, registry, api, target, cfg: toolCfg, now: Date.now, report: (e, session) => faults.report("toolNotices.send", e, { session }) }),
    );
  };
  // The one plan poster (ADR-0019): every plan a run writes — from Telegram, the web console, a
  // dispatch or a loop — reaches the operator as the same card, in the Decisions chat (else the DM).
  const postPlan = operatorApi ? createPlanPoster(operatorApi, () => cfg.decisionsChatId ?? admin.adminId()) : undefined;
  // ...and the one editor that redraws a card when its plan changes state (ADR-0036).
  const editPlan = operatorApi ? createPlanEditor(operatorApi) : undefined;
  // The one decision poster (ADR-0049), for the web console's sessions: the same card and keyboard Telegram's
  // sessions post, in the Decisions chat (else the DM). Its routes are ledger-backed, so a reply to the card
  // finds the project even though Telegram keeps its own cache.
  const postDecision = operatorApi
    ? createDecisionPoster(operatorApi, {
        target: () => cfg.decisionsChatId ?? admin.adminId(),
        showRefs: () => (cfg.trace ?? DEFAULT_TRACE).showRefs,
        registry,
        routes: createMessageRoutes({ ledger, cacheCap: cfg.messageRoutesCacheCap }),
      })
    : undefined;

  // The engine-wide fault reporter (ADR-0010): log with the stack, an `engine_fault` event, a
  // deduplicated + capped operator alert, and a note queued for the company to investigate.
  configureFaults(
    createFaultReporter(
      {
        log: (line) => console.error(line),
        record: (data) => ledger.recordEvent("engine_fault", { folder: typeof data.folder === "string" ? data.folder : undefined, orderId: typeof data.orderId === "string" ? data.orderId : undefined, data }),
        alert: alertOperator,
        toCompany: (text) => ledger.queueDispatcherReport("neo-engine", text),
      },
      cfg.faults,
    ),
  );
  faults.contain("plans.reconcileRecovery", () => recoverPlanExecutions(
    planDepsFrom({ ledger, editPlan, trace, verifyCfg: cfg.verify }, cfg.plans),
  ));

  // The toolchain updater (ADR-0009): a deterministic engine job, not a loop. It never restarts the
  // daemon — an SDK bump lands on master behind green tests and waits for the operator's restart.
  // Plugin/MCP changes wait until no session is running (they replace files a session may read).
  const updater = createEngineUpdater({
    cfg: () => cfg,
    ledger,
    busy: () => registryBusy(registry),
    report: (text) => {
      console.log(`[updates] ${text}`);
      alertOperator(text); // job outcome → the Decisions channel (or the DM if unset)
    },
    repo: process.cwd(),
  });
  const runScheduledUpdate = (): void => {
    if (!updater.due(Date.now())) return;
    faults.contain("updates.scheduled", () => updater.run({ trigger: "schedule" }).catch((e) => {
      const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
      console.error(`[updates] scheduled run failed: ${msg}`);
      alertOperator(`⚠️ toolchain update run failed: ${e instanceof Error ? e.message : msg}`);
    }));
  };

  console.log("Neo engine");
  console.log(`  providers -> own:${cfg.providers.ownWork}  customer:${cfg.providers.customerWork}`);
  console.log("  usage     -> measured from ~/.claude transcripts (/usage); throttling opt-in via caps later");
  console.log(`  ledger    -> ${LEDGER_PATH} (${ledger.listRecent().length} prior orders)`);
  console.log(`  admin     -> ${admin.adminId() ?? "unclaimed (first Telegram message becomes admin)"}`);

  // Loop scheduler — fire due cron/interval loops through the governed runProjectLoop. AI-free:
  // it only evaluates triggers + guards (busy folder / budget throttle) and starts the worker.
  // Scheduled-loop worker output streams to the operator's channel tagged with the loop's project
  // (same #project style as dispatch); if there's no admin/token yet, it falls back to daemon stdout.
  // Loops that emit no worker text send nothing (silent success) — see startScheduledLoop.
  // Scheduled-loop output → Telegram (or stdout before an admin claims), AND mirrored to the web
  // console via the bus so a web-only operator also sees loop activity (loop-mirror.ts).
  const loopReply = makeLoopReply({
    toTelegram: operatorApi
      ? (chatId, text, project) => {
          if (quietHold(text, project, "result")) return;
          faults.contain("loop.reply", () => sendOperatorLine(operatorApi, chatId, text, project, { toolSteps: cfg.telegramToolSteps }), { project });
        }
      : undefined,
    toStdout: (text, project) => console.log(`[loop] ${projectTagPrefix(project)}${text}`),
    bus,
  });

  // The daemon's single derived heartbeat drives BOTH the idle/stuck sweep and the loop scheduler
  // tick — no fixed "poll every N seconds" knob (heartbeat.ts). It's re-derived every tick (via a
  // self-rescheduling setTimeout, not setInterval) from the loops enabled *right now*, so toggling
  // on a fast interval loop from the web console speeds the tick up with no daemon restart.
  // Resolve a loop's sentinel folder + trigger from cfg BEFORE the scheduler/heartbeat read them —
  // The secretary loop's folder + cadence (cfg.secretaryCron) come from
  // config, not the static def. No ledger here → NO queue interpolation / reminder stamping (that
  // happens once, at fire time, in the secretary branch of `start` below). A no-op for every other loop.
  // The proposer loops (W7 `memory-tidy`) get the company folder, the cron and the token guard the same way.
  // The golden replay loop (ADR-0114 T12) takes its cron from `replay.golden.cron`.
  const resolveLoop = (l: LoopDef): LoopDef => goldenLoopFor(prLoopFor(resolveProposerLoop(resolveSecretaryLoop(resolveLoopCfg(l, cfg), cfg), cfg), cfg.pr), cfg.replay);
  const currentHeartbeatLoops = (): HeartbeatLoop[] =>
    effectiveLoops(ledger).map((l) => ({
      enabled: ledger.isEnabled(l.name) ?? l.enabledByDefault ?? false, // same resolution as tickScheduler
      trigger: resolveLoop(l).trigger, // secretaryCron-aware so the derived heartbeat samples the real cadence
    }));
  // The built-in loop gates (open-decisions, incident-*) read these; set once the todo queue
  // and the trace exist (W2 §4.3).
  // The bisect guard (W2 §3.7, opt-in): off unless `bisect.guard`; a refusal is recorded as an event.
  if (cfg.bisect?.guard) {
    setBisectGuard({
      enabled: true,
      oracleMaxBytes: cfg.bisect.oracleMaxBytes,
      onRefuse: (finding, cwd) => ledger.recordEvent("bisect_refused", { folder: cwd, data: { finding } }),
    });
  }
  // PR wiring (ADR-0097). One GitHub-read seam; the merge notice goes to the Decisions chat (else the DM), through
  // the raw Bot API like the other engine lines; engine decisions are raised through the one decision poster.
  const prRead = createGitRead({ timeoutMs: (cfg.github ?? DEFAULT_GITHUB_CFG).callTimeoutMs });
  const prNoticeDeps: NoticeDeps = {
    ledger, cfg: prCfg, now: Date.now,
    post: noticePost({ decisionsChatId: () => cfg.decisionsChatId, adminId: () => admin.adminId(), ...(operatorApi ? { send: (chat, text) => operatorApi.sendMessage(chat, text) } : {}) }),
  };
  const prNotice = (link: PrLink): Promise<boolean> => sendNotice(prNoticeDeps, link);
  const engineDecisions: EngineDecisionDeps = {
    ledger,
    raise: (p) => raiseOperatorDecision({ ledger, registry, trace, ...(postDecision ? { postDecision } : {}) }, p),
    get chatId() { return cfg.decisionsChatId ?? admin.adminId() ?? -1; },
    ...(operatorApi ? { say: (chat: number, text: string) => operatorApi.sendMessage(chat, text) } : {}),
    now: Date.now,
  };
  // Change-sets (W6, ADR-0103): off unless `catalog.enabled` / `changesets.enabled`; the runner registers its own two decision handlers.
  const changesetBoot = bootChangesets({
    cfg, ledger, registry: projectRegistry, hub: verifyHub, todo, ...(deployBoot ? { deploy: deployBoot.runner } : {}),
    decisions: engineDecisions, now: Date.now, git: csGit, contracts: contractsCfg,
    say: (text, cause, priority) => {
      const chat = admin.adminId();
      if (chat !== undefined) faults.guard("changeset.say", () => trace.outbound({ chatId: chat, text, ...(cause ? { cause } : {}), priority: priority === "result" ? "result" : "progress" }));
      loopReply(chat ?? 0, text);
    },
  });
  deployFront.changeset = changesetBoot.front;
  if (changesetBoot.runner) console.log("  changesets-> on: the change-set runner ticks on the heartbeat");
  // The `golden-replay` gate (ADR-0114 T12). The replay runner and the candidate wiring are built further down (after the
  // dispatch deps exist), so the gate reads them through this holder; until then the gate says it is unavailable.
  const goldenLate: { runner?: ReplayRunner; wiring?: ReturnType<typeof goldenRunnerWiring> } = {};
  // The weekly trace review (plan v2 L.6): the review run is on the judge path with zero tools, booked as `judge`.
  const learnTraceReview = (() => {
    let running = false;
    const traceCfg = () => (cfg.learn ?? LEARN_DEFAULTS).traceReview;
    const review = realTraceReviewer(
      () => profileDeps(cfg, "judge", { spend: { labels: { source: "judge", workClass: "background" } } }),
      () => pinnedModel(cfg.models, traceCfg().model) ?? traceCfg().model,
      () => cfg.companyFolder,
    );
    return (): void => {
      if (running || !traceCfg().enabled) return;
      running = true;
      void traceReviewTick({ cfg: traceCfg, ledger, read: ledger, now: Date.now, pace: spend.paceSignal, review })
        .then((line) => { if (/filed|refused|failed/.test(line)) console.log(`[learn] trace review: ${line}`); })
        .catch((e) => faults.report("learn.traceReview", e))
        .finally(() => { running = false; });
    };
  })();
  const goldenGate: GoldenGateDeps = {
    replay: () => cfg.replay ?? readReplayCfg(undefined),
    ledger,
    runner: () => goldenLate.runner,
    harness: (candidate) => {
      if (candidate === undefined) return { sha: thisBoot?.headSha ?? "unknown", cfgHash: harnessCfgHash(cfg as unknown as Record<string, unknown>) };
      // The plain Claude Code baseline (ADR-0116) is keyed by the same harness the runner records.
      if (candidate === CLAUDE_CODE_HARNESS) return goldenLate.wiring?.claudeCode.harness() ?? { error: "the claude-code harness is not available" };
      // The Hermes race harness (ADR-0123), the same way.
      if (candidate === HERMES_HARNESS) return goldenLate.wiring?.hermes.harness() ?? { error: "the hermes harness is not available" };
      const c = goldenLate.wiring?.forCandidate(candidate) ?? { error: "candidate harnesses are not available" };
      return "error" in c ? c : c.harness();
    },
    // P0's PaceSignal (ADR-0113): `paceSource: "pace"` asks it; `"guard"` uses the fallback below.
    pace: spend.paceSignal,
    guardHeld: () => heldByReserve("background", meter) || cooldown.activeAt(Date.now()),
    now: Date.now,
  };
  // PR links, rounds and dependency updates (ADR-0097): the gates' seams. Both loops are observed and off by default.
  configureLoopBuiltins({
    cfg: () => cfg, ledger, now: Date.now, todo, trace,
    read: prRead, pr: prCfg,
    // The `compat-matrix` gate (W6 T20): the same pieces as `/compat <api> check`. Inert unless the loop is loaded.
    compat: compatLoopSeam({ ledger, registry: projectRegistry, git: csGit, hub: verifyHub, contracts: contractsCfg }),
    // The `memory-tidy` gate reads the newest repo-feed targets (W7 §9.7).
    memory: { targets: targetList.get },
    golden: goldenGate,
    prExtras: {
      submitRound: submitRoundVia(todo), notice: prNotice, engine: engineDecisions, cause: causeOfThread(ledger),
      run: runCommand, checkedOut: branchCheckedOut, remoteFor: remoteForRepo,
    },
    // Plan v2 Q.3: the reviewer on the linked PRs of `review.prProjects` (empty = none); the loop is off and observed.
    prReview: livePrReviewSeam({ cfg: () => cfg, ledger, now: Date.now, meter, engine: engineDecisions, review: reviewChange, runOrder }),
  });
  // Only the operator's Post tap on a PR review card posts (one `gh pr comment`); nothing else reaches this handler.
  registerEngineHandler(PR_REVIEW_KIND, prReviewHandler({ ledger, post: ghPrComment(runCommand, () => prCfg().reactions.callTimeoutMs) }));
  registerEngineHandler("deps", depsHandler({ ledger, cfg: prCfg, todo: () => todo, now: Date.now, depsBranch: (project) => cfg.projects?.[project]?.depsBranch }));
  // The proposal store (W7): `propose_memory_edit` writes it, the item's Apply and Reject read it. Auto-memory config
  // absent = no proposer wiring (the loop stays inert).
  // Rule proposals (W7 `corrections-review`): the corrections config, the verify config's worktree root and check
  // timeout for the check at HEAD; no governor rule store yet (W5.4), so `policy_rule` is refused.
  const proposalDeps = cfg.autoMemory
    ? {
        ledger, cfg: cfg.autoMemory, root: neoFolder, now: Date.now, targets: targetList.get,
        // The memory_tidy card goes to the operator with the proposal's tidy.diff as a file (spec §9.7).
        ...(operatorApi ? { announce: (c: TidyCard) => {
          const row = ledger.attentionById(c.id);
          if (!row) return;
          const post = createTidyCardPoster(operatorApi, () => cfg.decisionsChatId ?? admin.adminId(), (cfg.attention ?? DEFAULT_ATTENTION_CFG).snoozeHours);
          void post({ ...c, actions: attentionActions(row) });
        } } : {}),
        // `policy_rule` proposals write one operator rule into the W5 rule store; a refusal keeps the item open.
        ...(cfg.corrections ? { rules: {
          cfg: cfg.corrections, policyRules: true,
          addPolicyRule: policyRuleAdder({ ledger, workRoot: cfg.workRoot, now: Date.now, changed: policyBoot.recompile }),
          ...(history ? { remember: (text: string, project: string) => history.remember({ text, project, by: "operator", session: "proposal" }) } : {}),
        } } : {}),
      }
    : undefined;
  const proposerDeps: ProposerDeps | undefined = proposalDeps ? { proposals: proposalDeps, ...(history ? { history } : {}) } : undefined;
  // The `tidy` tap fires the loop now, in the background (a tap never waits for a worker run); the request it wrote
  // picks the project. A fault is reported, never thrown at the tap.
  // Single-flight (review #9): a second request while a fire runs starts nothing; its request stays written.
  const memoryTidyFire = memoryTidyTap(ledger, async (): Promise<void> => {
    const def = effectiveLoops(ledger).find((l) => l.name === "memory-tidy");
    if (!def) return;
    try {
      await startScheduledLoop(resolveLoop(def), {
        chatId: admin.adminId() ?? -1, reply: loopReply, shouldStop: () => meter.shouldThrottleBackground() || cooldown.activeAt(Date.now()),
        cfg, store: ledger, trace, alert: alertOperator, spendBook: spend.book, archive, ...(proposerDeps ? { proposer: proposerDeps } : {}),
      });
    } catch (e) {
      faults.report("loop.memoryTidy", e, { loop: def.name });
    }
  });
  // One memory seam for `/memory` (Telegram) and the console Memory panel.
  const memoryView = memoryViewDepsOf(targetList.get, basename(neoFolder), (p) => (historyRuntime.available ? historyRuntime.history?.indexedMemory?.(p) : undefined));
  const prWiring: PrWiring = {
    ...(proposalDeps ? { proposals: proposalDeps, memoryTidy: memoryTidyFire } : {}),
    deps: { ledger, cfg: prCfg, todo: () => todo, now: Date.now, depsBranch: (project) => cfg.projects?.[project]?.depsBranch },
    links: () => ({ ledger, read: prRead, cfg: prCfg, now: Date.now, notice: prNotice, allowed: (ids) => firewallAllowed(ledger, ids), rootThread: (p) => trace.root({ origin: "loop", ...p }).threadId }),
    engine: engineDecisions,
  };
  // The incident tick (W2 §3.15): the tick reads `incidents.enabled` itself, so off = a no-op step.
  const incidentTick = createIncidentTick({ ledger, cfg: () => cfg, run: runCommand, neoFolder, workRoot: cfg.workRoot, now: Date.now, notes });
  // Plan v2 S.3: a loop's unknown-tool second opinion raises its card through the escalation desk, which is built
  // further down; until then (and with no admin chat) there is no card and the deny stands.
  let loopDesk: EscalationDesk | undefined;
  const loopAskApproval = (reason: string, signal?: AbortSignal, ctx?: { project?: string; folder?: string }): Promise<"allow" | "deny"> => {
    const d = loopDesk;
    const chatId = cfg.decisionsChatId ?? admin.adminId();
    if (!d || chatId === undefined) return Promise.resolve("deny");
    return patientApproval((s) => d.ask({ chatId, reason, ...(ctx ?? {}) }, s), reason, {
      patience: cfg.governor ?? DEFAULT_GOVERNOR_CFG, say: (text) => alertOperator(text), ...(signal ? { signal } : {}),
    });
  };
  const tidyDue = memoryTidySchedule(ledger);
  const loopBusySince = new Map<string, number>(); // loop → first busy skip of the current streak
  const tickLoops = (): void => {
    tickScheduler({
      // built-in ∪ custom, re-read each tick (no restart for new loops) — folder-resolved
      // (resolveLoop) BEFORE scheduling so the busy-guard below checks a company-folder loop's REAL
      // folder, not its unresolved "company" sentinel. def.name is untouched by resolution, so lastRun/enabled bookkeeping and
      // the `start` callback both still key off the loop's real identity.
      loops: effectiveLoops(ledger).map(resolveLoop),
      store: ledger, // Ledger implements LoopStateStore
      // Company-folder aware: the always-on default project is registered IDLE forever, so a
      // plain presence check would starve any loop scheduled against the company folder — see
      // scheduler.ts's folderBusy for the full reasoning.
      isFolderBusy: (folder) => folderBusy(registry, folder),
      // Busy = a session in the folder is MID-TURN; a session sitting between turns does not block.
      // A read-only (observe) fire cannot conflict with a live session, so it never waits for one.
      conflictsWithSession: (d) => !effectiveObserve(d, ledger),
      busySince: loopBusySince,
      dueOverride: tidyDue,
      onStarved: (def, ms) => {
        ledger.recordEvent("loop_starved", { folder: def.folder, data: { loop: def.name, busyForMs: ms } });
        alertOperator(`⚠️ loop "${def.name}" has been skipped for ${Math.round(ms / 60_000)} min: a session in ${def.folder} stays mid-turn`);
      },
      // Skip this tick when the budget meter OR a fresh API throttle says stop.
      throttled: () => meter.shouldThrottleBackground() || cooldown.activeAt(Date.now()),
      now: Date.now(),
      // Return the promise (NOT `void ...`) so tickScheduler can catch a rejecting loop run;
      // discarding it here is exactly what let a crashing loop take down the daemon (2026-07-24).
      start: (def) => {
        // The secretary digest routes to the unmuted Decisions channel (falls back to the DM when
        // unset). A quiet queue means a quiet secretary: its `open-decisions` gate runs in the fire
        // controller (preFire). The scheduled fire renders the admitted evidence snapshot.
        if (def.secretary) {
          return startScheduledLoop(def, {
            chatId: cfg.decisionsChatId ?? admin.adminId() ?? -1, // digest → the Decisions channel
            reply: loopReply,
            shouldStop: () => meter.shouldThrottleBackground() || cooldown.activeAt(Date.now()),
            cfg,
            store: ledger,
            trace,
            alert: alertOperator,
            spendBook: spend.book,
            archive,
          });
        }
        return startScheduledLoop(def, {
          chatId: admin.adminId() ?? -1, // resolved at fire time — the TOFU admin may claim later
          reply: loopReply,
          shouldStop: () => meter.shouldThrottleBackground() || cooldown.activeAt(Date.now()),
          cfg,
          store: ledger, // feeds the LEARNED cache-TTL resume gate (Ledger satisfies LoopStore)
          trace,
          plans: postPlan ? planDepsFrom({ cfg, ledger, postPlan, editPlan, trace, todo }, cfg.plans) : undefined,
          alert: alertOperator,
          spendBook: spend.book,
          archive,
          ...(proposerDeps ? { proposer: proposerDeps } : {}),
          // W2 T30 (decision 4): a loop the operator switched on (loops.askOperator + the loop's askOperator)
          // may ask through the one decision poster; without both switches the loop gets no `neo` server.
          ...(postDecision ? { postDecision } : {}),
          askApproval: loopAskApproval,
        });
      },
      // A script-only loop opens no folder, so the busy-folder and throttle checks do not apply to it.
      opensFolder: (d) => !isScriptOnly(d),
      // A loop crashing (e.g. its folder was deleted → Bun.spawn ENOENT) must never crash the
      // engine — log it and alert the operator, but keep the daemon and other loops alive.
      onError: (def, err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[loop] "${def.name}" failed: ${msg}`);
        alertOperator(`⚠️ loop "${def.name}" failed and was skipped: ${msg}`); // ALERT → Decisions
      },
    });
  };
  const scheduleHeartbeat = (): void => {
    // Align the timer to the NEXT tick boundary, not "now + hb" — the tick body below (sweeps +
    // tickScheduler) takes real time, and re-arming from "after the body ran" would drift the chain
    // by body-duration + timer lag each cycle. A drifted tick can sample the wrong minute and
    // silently skip a `30 3 * * *` cron's one matching minute for the day (heartbeat.ts
    // nextTickDelayMs).
    // Deriving the tick reads the ledger; if that read fails the chain must still re-arm, at cron's
    // own resolution (ADR-0010) — a broken heartbeat would silently stop every sweep and loop.
    const hb = faults.guard("heartbeat.derive", () => heartbeatMs(currentHeartbeatLoops())) ?? CRON_RESOLUTION_MS;
    const delay = nextTickDelayMs(Date.now(), hb);
    setTimeout(() => {
      faults.contain("heartbeat.tick", () => runHeartbeatTick(
        [
          ["idle", () => sweepIdle(registry, ledger, { idleMs: cfg.idleCloseMs, now: Date.now() })],
          // Retry dispatch results a busy moment turned away (company reopening/closing) — into a LIVE
          // company only; an idle one gets them with the operator's next message (ADR-0007).
          ["dispatcherInbox", () => flushDispatcherInbox(ledger, liveCompanyLink(registry, lifecycle), Date.now())],
          // Release todo queues a hold, a resume or the restart left waiting (ADR-0008). Completions
          // release their own project at once; this tick is the backstop.
          ["mainFinalization", () => launchAdmission.recover()],
          ["todo", () => todo.pump()],
          // A waiting /reload goes once nothing runs, or at its maximum wait (3 Dec 2026).
          ["reloadPending", () => {
            const since = lifecycle.reloadPendingSince();
            if (since !== undefined && reloadDue({ since, busy: busyWork().length, now: Date.now(), maxWaitMs: cfg.reloadWaitMaxMs ?? RELOAD_WAIT_MAX_MS_DEFAULT })) requestReload();
          }],
          // The action journal and the posted-card records are kept for their configured days; the prune runs once a day.
          ["cardsPrune", () => void pruneCards(ledger, cfg.cards ?? DEFAULT_CARDS_CFG, Date.now())],
          // A tool call running past toolControl.noticeAfterMs gets ONE Telegram notice with Stop /
          // Background buttons (ADR-0058) — the operator never has to /kill a session for one command.
          ["toolNotices", postNotices],
          // A polling-only shell loop on a finished task, or past its time limit, is stopped (ADR-0166).
          ["waitLoops", () => waitLoopGuard.sweep()],
          // Not awaited: a session whose stop is slow to answer must not delay the next pass for the others.
          ["hungHolder", () => void hung.guard?.sweep().catch((e: unknown) => faults.report("hungHolder.sweep", e))],
          // The daily toolchain check (and the retry of items a busy session deferred).
          ["updates", runScheduledUpdate],
          [
            "watchdog",
            () =>
              sweepStuck(registry, {
                now: Date.now(),
                stuckAfterMs: cfg.stuckAfterMs,
                longTurnAlertMs: cfg.longTurnAlertMs,
                alertRepeatMs: cfg.alertRepeatMs,
                alert: (_s, text) => {
                  console.log(`[watchdog] ${text}`);
                  alertOperator(text); // ALERT → the Decisions channel (or the DM if unset)
                },
                // The evidence goes to the log BEFORE the alert, so a wrong alert (or a missing one) can be
                // diagnosed from the ledger alone — ages, label, turn state, stdin-wait suspicion.
                record: (kind, data) => {
                  console.log(`[watchdog] ${kind} ${JSON.stringify(data)}`);
                  ledger.recordEvent(kind, { folder: typeof data.folder === "string" ? data.folder : undefined, data });
                },
              }),
          ],
          // What the engine itself sees needs the operator (ADR-0018): stuck approvals, paused queues,
          // failed/waiting threads, stale decisions, an impossible ctx%. Ledger + registry only.
          ["attention.engine", attentionEngineTick],
          ["attention.scan", attentionScanTick],
          ["memory.targets", () => targetList.refresh()],
          ["workspace.portfolioFollowup", () => {
            if (!portfolioEnabled || !ledger.hasMetaWithPrefix(PORTFOLIO_ROADMAP_PREFIX)) return;
            const now = Date.now();
            ledger.transaction(() => recordPortfolioFollowups(ledger, portfolioSnapshot(now).facts, now));
          }],
          ["workspace.plannerFollowup", () => {
            if (!planner || lifecycle.draining()) return;
            const now = Date.now();
            if (!planner.hasDueFollowups(now)) return;
            const list = projectSummaries(portfolioProjectDeps, now, Number.MAX_SAFE_INTEGER);
            const sources = workspaceSources({ ledger, registry: projectRegistry, sessions: registry, list, now,
              includePortfolio: true, workRoot: cfg.workRoot });
            planner.tick(plannerContext(sources, cfg.workRoot, now));
          }],
          ["attention.digest", () => runDigest({ ledger, trace, digestAt: (cfg.attention ?? DEFAULT_ATTENTION_CFG).digestAt, maxLines: (cfg.attention ?? DEFAULT_ATTENTION_CFG).listLines, consoleUrl: cfg.publicUrl || undefined, send: sendDigest, heldLines: cfg.quietHours?.digestLines,
            ...(portfolioEnabled ? { portfolio: { weeklyDay: (cfg.brief ?? DEFAULT_BRIEF_CFG).weeklyDay,
              send: process.env.NEO_WORKSPACE_PORTFOLIO_DIGEST === "1", snapshot: portfolioSnapshot } } : {}),
            paceLine: () => { const p = currentPaces().find((x) => x.type === "seven_day"); return p ? paceLine(p) : undefined; },
            // The pace line comes from P0 (paceLine above); the brief's own pace seam stays unset so it never shows twice.
            // The daily brief (plan v2 T.3): one message.
            ...(cfg.brief?.enabled ? { brief: { cfg: cfg.brief, notes, race: () => {
              const cohort = cfg.replay?.golden?.cohort;
              const report = cohort ? goldenReportOf(ledger, cohort) : undefined;
              return report ? raceSummary(report) : undefined;
            } } } : {}) }, Date.now())],
          // What is built but not running (spec §8.4): git + the boot record + the updater.
          ["notes.prune", () => notes.prune(Date.now())],
          // Proposal folders older than autoMemory.tidy.keepDays go (an open item's folder stays).
          ["proposals.prune", () => { if (proposalDeps) pruneProposals(proposalDeps); }],
          ["notes.sweepQuestions", () => notes.sweepQuestions(Date.now())],
          ["attention.restart", () => restartScan.tick()],
          ["tools.usage", () => tools && toolUsage?.warm(hb)],
          ["attention.skillify", () => skillify?.(Date.now())],
          ["learn.skills", () => learnSkills()],
          // The weekly trace review (plan v2 L.6): off unless `learn.traceReview.enabled`; only on pace; one at a time.
          ["learn.traceReview", () => learnTraceReview()],
          // The operator model's check against facts (plan v2 L.4): at most once in checkEveryDays.
          ["learn.operatorModel", () => void operatorProfileTick({
            cfg: operatorModelCfg, root: process.cwd(), now: Date.now, ledger,
            facts: () => readProfileFacts({ ledger, cfg: operatorModelCfg(), root: process.cwd(), home: homedir() }),
          })],
          // Corrections become checks (plan v2 L.3): an applied rule stays only when the golden set does not get worse.
          ["learn.ruleProbation", () => ruleProbationTick({
            cfg: () => cfg.corrections ?? CORRECTIONS_DEFAULTS, golden: goldenGate, ledger, now: Date.now,
          })],
          // The golden gate for skill drafts (plan v2 L.2): off unless `learn.skills.gate`; one batch or one verdict a pass.
          ["learn.skillGate", () => {
            if ((cfg.learn ?? LEARN_DEFAULTS).skills.gate === "off") return;
            const line = skillGateTick({ cfg: () => (cfg.learn ?? LEARN_DEFAULTS).skills, golden: goldenGate, ledger, now: Date.now });
            if (/^(batch|skill) /.test(line)) console.log(`[learn] ${line}`);
          }],
          // The task history (ADR-0067): one indexer pass (it starts its own follow-ups while a backlog
          // drains), and the change-feed prune, which runs also while history is off.
          ["history", () => historyRuntime.tick()],
          ["history.feedPrune", () => historyRuntime.feedPrune()],
          // Snapshot backups (ADR-0067 Decision 8): starts a due child and returns at once; the child's
          // promise is held by the fault boundary, so a tick never waits on a copy.
          ["backup", () => backups.tick()],
          // ADR-0068: Tier A under disk pressure and in its daily hour, and alerts before the disk is full —
          // in plain code, so it never waits for a free loop session (the loop skips a busy folder).
          ["disk.guard", () => diskGuardStep?.()],
          // Incidents (W2): derive, correlate and ticket; before the scheduler so the gates see fresh rows.
          ["incidents", () => incidentTick()],
          // W4: once per local day, the transcript archives and the spend rows past their keepDays go.
          ["efficiency.prune", () => void dailyPrune()],
          // W5: the host heartbeat and the deploy runner, only when built (before the scheduler, after the rest).
          ...(deployBoot?.steps ?? []),
          // W6: the change-set runner, after the W5 steps (a leg's proposal reads the deploy runner's state).
          ...changesetBoot.steps,
          ["scheduler", () => cfg.loopSchedulerEnabled && tickLoops()],
        ],
        scheduleHeartbeat, // re-derive next tick's interval from the loops enabled right now — always re-armed
        faults,
        {
          draining: lifecycle.draining,
          measured: steps => {
            const totalMs = steps.reduce((sum, [, ms]) => sum + ms, 0);
            if (totalMs >= MIN_TICK_FLOOR_MS) {
              // Only static step names and time spent on the main thread. Exclude network waits.
              console.warn(`[heartbeat] synchronous work ${totalMs}ms ${JSON.stringify(Object.fromEntries(steps))}`);
            }
          },
        },
      ));
    }, delay);
  };
  // Prime the header without awaiting Git or waiting for the first minute boundary.
  faults.contain("boot.restartScan", () => restartScan.tick());
  if (tools) faults.contain("boot.toolUsage", () => toolUsage?.warm());
  scheduleHeartbeat();
  // Same computed value for both lines below — the tick is one shared clock, not two independent
  // ones, and this heartbeat derives from enabled loops' triggers regardless of loopSchedulerEnabled
  // (that flag only gates whether the tick's body actually fires tickScheduler; idle/stuck still
  // ride the same derived clock either way).
  const initialHeartbeatMs = heartbeatMs(currentHeartbeatLoops());
  console.log(
    `  idle      -> close normal projects after ${cfg.idleCloseMs / 3_600_000}h quiet, sweep every derived heartbeat tick (${initialHeartbeatMs / 1000}s now, company exempt)`,
  );
  console.log(
    cfg.loopSchedulerEnabled
      ? `  loops     -> scheduler on, tick derived from enabled triggers — ${initialHeartbeatMs / 1000}s now (${effectiveLoops(ledger).length} loops)`
      : "  loops     -> scheduler OFF (NEO_LOOP_SCHEDULER=0)",
  );

  // Replay (W4 §10): rows a dead process left `running` are cut, leftover worktrees go, and `/replay run|stop` get a runner
  // that goes through dispatch with the stripped deps. The deps are the operator path's, built the way a surface builds them.
  const replayCfg = (): ReplayCfg => cfg.replay ?? readReplayCfg(undefined);
  const cutReplays = bootReplay({ ledger, now: Date.now, worktreeRoot: replayCfg().worktreeRoot, sweep: (roots) => sweepVerifyRoots(roots, gitWrite) });
  if (cutReplays) console.log(`  replay    -> ${cutReplays} run(s) cut by the restart marked unavailable`);
  // Golden runs (ADR-0114 T10/T12): sealed clones and grade checkouts a dead process left behind go (no run is live at boot).
  faults.guard("replay.goldenSweep", () => {
    sweepSealedClones(join(replayCfg().worktreeRoot, "golden"), new Set());
    sweepSealedClones(join(replayCfg().worktreeRoot, "golden-grade"), new Set());
  });
  const contextCfg = (): ContextCfg => cfg.context ?? CONTEXT_DEFAULTS;
  const replayDispatchDeps = (c: typeof cfg) => dispatchDepsFrom({
    cfg: c, ledger, registry, meter, usage, trust, trace, admission, lifecycle, cooldown, apiWaits, verify: verifyHub, consult: consultRunner, history,
    archive, spendBook: spend.book, contextCfg, reply: () => {}, askApproval: async () => "deny",
  });
  // The golden path's grader, fence and named candidates (`replay.candidates.<name>` through `applyCandidate`).
  const goldenWiring = goldenRunnerWiring({
    cfg: () => cfg, replay: replayCfg, ledger,
    verify: { cfg: () => verifyHub.cfg(), modeFor: (project) => verifyHub.modeFor(project) },
    memoryDir: (folder) => autoMemoryDir(folder, { env: process.env, home: homedir(), gitCommonRoot: (f) => repoOf(f).main }),
    dispatchDepsFor: replayDispatchDeps,
    harnessSha: () => thisBoot?.headSha ?? "unknown",
    home: homedir(),
    // Skill trials (plan v2 L.2, ADR-0119): the draft's folder from its `skill_proposed` event.
    skillTrial: { folderOf: (project, slug) => draftFolder(ledger, project, slug), dir: () => (cfg.learn ?? LEARN_DEFAULTS).skills.dir },
  });
  const replayRunner = createReplayRunner({
    ledger,
    dispatchDeps: () => replayDispatchDeps(cfg),
    cfg: replayCfg,
    harness: () => ({ sha: thisBoot?.headSha ?? "unknown", cfgHash: harnessCfgHash(cfg as unknown as Record<string, unknown>) }),
    now: Date.now,
    heldByReserve: () => heldByReserve("background", meter) || cooldown.activeAt(Date.now()),
    holdPollMs: () => heartbeatMs(currentHeartbeatLoops()),
    announce: (line) => alertOperator(line),
    report: (component, e) => faults.report(component, e),
    golden: goldenWiring.golden,
    forCandidate: goldenWiring.forCandidate,
    claudeCode: goldenWiring.claudeCode,
    hermes: goldenWiring.hermes,
  });
  goldenLate.runner = replayRunner;
  goldenLate.wiring = goldenWiring;
  const efficiency: EfficiencyWiring = {
    archive, spendBook: spend.book, contextCfg, replay: replayRunner,
    ...(spend.since !== undefined ? { spendSince: spend.since } : {}),
  };
  const gatewaySendUrl = cfg.gatewaySendUrl;
  // The escalation desk (ADR-0102): the one home of every waiting approval, for Telegram and the console.
  // The card is posted to the Decisions chat; the console sees it through the bus (`card` lines).
  let webBound = false;
  const desk = createEscalationDesk({
    ledger,
    ...(operatorApi ? { post: createEscalationPoster(operatorApi, () => cfg.decisionsChatId ?? admin.adminId()) } : {}),
    consoleLive: () => webBound,
    announce: (change) => bus.mirror("engine", { kind: "card", change }),
  });
  loopDesk = desk;
  // The one action path (ADR-0102): both surfaces apply card presses through it, and each registers its resumer.
  const cards = createCardActions({
    ledger, registry, desk, bus, trace,
    answers: { worker: cfg.providers.ownWork, todo, ...(prWiring.engine ? { engine: prWiring.engine } : {}) },
    plans: () => planDepsFrom({ cfg, ledger, postPlan, editPlan, trace, todo, registry }, cfg.plans),
    attention: () => attentionDepsFrom({ ledger, registry, todo, trace, cfg, pr: prWiring, ...(deployFront.attention ? { deploy: deployFront.attention } : {}) }),
    tools: () => ({ registry, ledger, cfg: cfg.toolControl ?? DEFAULT_TOOL_CONTROL_CFG }),
    // Customer inbox drafting and Send: behind the seam of card-inbox.ts (the history firewall keeps the inbox off card-actions' imports).
    inbox: createCardInbox({
      inbox,
      briefDeps: (actor) => ({
        cfg, ledger, registry, meter, usage, trust, trace, mainWorkspaceAdmission: admission,
        reply: (_cid, text, project) =>
          draftReplyLine({ bus, ...(operatorApi ? { sendToChat: (chatId, line, proj) => faults.contain("inbox.draftReply", () => sendOperatorLine(operatorApi, chatId, line, proj, { toolSteps: cfg.telegramToolSteps }), { project: proj }) } : {}) }, actor, text, project),
        askApproval: async () => "deny",
        todo, lifecycle, cooldown,
      }),
      ...(gatewaySendUrl && cfg.agentIngressSecret ? { gateway: { url: gatewaySendUrl, secret: cfg.agentIngressSecret } } : {}),
      patience: cfg.governor ?? DEFAULT_GOVERNOR_CFG,
      say: (text) => inboxSayLine({ bus, alert: alertOperator }, text),
      operatorChat: () => cfg.decisionsChatId ?? admin.adminId(),
    }),
  });
  if (cfg.telegramToken) {
    const botUsername = await resolveBotUsername(cfg.telegramToken, cfg.botUsername);
    const bot = startTelegram(cfg, ledger, admin, registry, meter, trust, usage, inbox, gatewaySendUrl, { desk, cards, lifecycle, requestReload, requestReloadWhenIdle, cooldown, apiWaits, todo, admission, updates: updater, gated, deployGap, trace, postPlan, editPlan, neoFolder, notes, tools, toolNotices, history, memory: memoryView, verify: verifyHub, consult: consultRunner, deployFront, ...(deployBoot ? { deploy: { runner: deployBoot.runner, ...(deployBoot.cards ? { cards: deployBoot.cards } : {}) }, deployTools: deployBoot.tools } : {}), pr: prWiring, efficiency }, bus);
    // bot.stop() confirms the last handled update's offset with Telegram — without it a /reload
    // update is redelivered after the restart and reloads again (an endless restart loop).
    stopHooks.push(() => bot.stop());
    console.log("  telegram  -> started. /open · /list · /use · /recent · /usage · /kill · /help");

    // Web console shares the same engine + admin; auth is Telegram-login (TOFU admin).
    const sessions = createSessionStore({
      secret: createHash("sha256").update(`${cfg.telegramToken}:web-session`).digest("hex"),
    });
    const supportAccess = inbox.support && cfg.support?.staff ? openSupportAccess("data/support-access.db", busyTimeoutMs) : undefined;
    const supportRecovery = inbox.support ? supportRecoveryFor(ledger, LEDGER_PATH, cfg.support?.recoveryPolicies) : undefined;
    const webDeps: WebAppDeps = { planner, supportAccess, supportRecovery, desk, cards, engine: { cfg, ledger, registry, meter, trust, lifecycle, cooldown, apiWaits, todo, trace, admission, ...(postDecision ? { postDecision } : {}), postPlan, editPlan, notes, tools, history, verify: verifyHub, consult: consultRunner, ...(deployBoot ? { deploy: deployBoot.tools } : {}), ...changesetBoot.front.pipeline, archive, spendBook: spend.book, contextCfg }, requestReload, requestReloadWhenIdle, updates: updater, gated, deployGap, buildCheck, ...(build ? { build } : {}), usage, botToken: cfg.telegramToken, botUsername, sessions, admin, ingressSecret: cfg.agentIngressSecret, inboxSecret: inboxSecretOf(cfg), inbox, gatewaySendUrl, bus, neoFolder, deployFront, ...(deployBoot ? { deploy: { runner: deployBoot.runner, hosts: deployBoot.heartbeat } } : {}), ...(changesetBoot.web ? { changesets: changesetBoot.web } : {}), pr: prWiring, memory: memoryView, efficiency };
    if (planner) {
      const manifest = process.env.NEO_FINOPS_MONITOR_MANIFEST;
      const monitor = manifest ? { manifest, ledgerPath: resolve(LEDGER_PATH) } : undefined;
      webDeps.plannerDashboard = input => finopsDashboard(input, monitor);
    }
    const journal = createDashboardJournal({
      path: LEDGER_PATH, busyTimeoutMs, days: cfg.spend?.viewDays, windowGuard: cfg.spend?.windowGuard,
      since: spend.since, pace: cfg.usage?.pace,
    });
    webDeps.readSpend = journal.read;
    stopHooks.push(async () => journal.close());
    const workspaceReader = process.env.NEO_WORKSPACE === "1" ? createWorkspaceJournal({
      path:LEDGER_PATH, busyTimeoutMs, cfg, registry, neoFolder,
      companion:process.env.NEO_COMPANION === "1", workspaceConfig:process.env.NEO_WORKSPACE_CONFIG,
    }) : undefined;
    if (workspaceReader) {
      webDeps.readWorkspace = workspaceReader.read;
      stopHooks.push(async () => workspaceReader.close());
    }
    const publicHint = cfg.publicUrl ? ` · ${cfg.publicUrl}` : "";
    const webAt = `http://${cfg.webHost}:${cfg.webPort}`;
    // A failed bind (e.g. the WEB_HOST bridge IP missing until Docker is up) must not take the daemon
    // down: report it, keep Telegram running, and retry until the address exists.
    let webFailed = false;
    const web = startWeb(webDeps, cfg.webPort, cfg.webHost, {
      retryMs: cfg.webBindRetryMs,
      onFail: (e) => {
        if (!webFailed) console.log(`  web       -> ${webAt} NOT bound yet; retrying every ${cfg.webBindRetryMs / 1000}s`);
        webFailed = true;
        faults.report("web.bind", e, { webHost: cfg.webHost, webPort: cfg.webPort });
      },
      onBound: () => {
        webBound = true;
        faults.contain("web.journal", journal.warm);
        if (workspaceReader) faults.contain("web.workspace", workspaceReader.warm);
        console.log(`  web       -> ${webAt} (sign in as @${botUsername})${publicHint}${webFailed ? " — bound after retry" : ""}`);
      },
    });
    stopHooks.push(async () => { try { await web.stop(); } finally { planner?.close(); supportAccess?.close(); } });
  } else {
    console.log("  telegram  -> NOT configured (set TELEGRAM_TOKEN in .env). Web console disabled (needs the bot for login).");
  }
  // Both surfaces have registered their sinks: an escalation left open by the last life is closed now (its card
  // is edited), once. Contained (ADR-0010).
  faults.contain("escalation.closeOrphans", () => {
    const n = desk.closeOrphans(bootAt);
    if (n > 0) console.log(`  escalations -> ${n} left open by the last life, closed`);
  });

  // Boot reconcile (ADR-0097 spec 5.7), after the operator channel set the todo launcher: a PR round the last life
  // queued but never submitted is left to the gate's next fire (it rebuilds the brief), and a claimed, unsent merge
  // notice is sent again. Contained; the next link sync finishes whatever this leaves (idempotent).
  faults.contain(
    "pr.bootReconcile",
    bootPrReconcile({ notice: prNoticeDeps }).then((r) => {
      if (r.resent) console.log(`  pr        -> boot: ${r.resent} notice(s) re-sent`);
    }),
  );

  console.log(`  company   -> default project registered at ${cfg.companyFolder} (always-on, idle)`);
  console.log(`  sessions  -> restored ${launchAdmission.restored.length} open session(s) from the last shutdown (idle, resumable)`);

  // The self-health check (ADR-0010): event-loop lag, memory, ledger reachability — reported once on
  // a change, never every minute.
  startHealthTimer(health, cfg.health.everyMs);
  console.log(`  health    -> ${cfg.health.everyMs > 0 ? `every ${cfg.health.everyMs / 1000}s (lag ${cfg.health.lagWarnMs}ms ×${cfg.health.lagSustainSamples}, 1 alert/${Math.round(cfg.health.lagAlertCooldownMs / 60_000)}m · rss ${cfg.health.rssWarnMb}MB · ledger)` : "OFF"}; faults -> log + engine_fault + alert + company`);
}

// Startup is the one place an error is an UNRECOVERABLE STATE (ADR-0010): the ledger cannot open or
// the web port cannot bind. Running on half-started would be worse — log it and exit 1 so the
// supervisor restarts us. After startup, every failure is contained and reported instead.
main().catch((e) => {
  console.error(`[startup] Neo could not start: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
});
