// The original engine plan and the Solo ticket backlog have different acceptance criteria.
// Reuse the isolated process runner, without giving either plan control of the command line.
import { runChecks, suite, type Check } from "./solo/check";

export const phases = [
  suite("P0", "configuration and test runner", "smoke daemon-data mvp-acceptance solo-acceptance"),
  suite("P1", "storage ownership and recovery", "sqlite migration-ownership history-daemon-wiring history-cfg run-command"),
  suite("P1", "durable orders, replies and change evidence", "ledger-retention ledger-workspace-consumers run-heads message-routes git-read commit-finish size-measure size-guard"),
  suite("P1", "orders and governed execution", "orders provider-router governor budget session-runner ledger pipeline telegram-commands daemon-launch-admission"),
  suite("P1", "Codex boundaries", "codex-workspace codex-session-conflict codex-mcp-bridge worker-network worker-profile"),
  suite("P2", "follow-ups, resume and headroom", "registry idle sdk-resume session-runner-spend budget-ledger budget-pace pipeline-spend usage usage-reader"),
  suite("P2", "dispatch completion and graceful reload", "reload reload-when-idle session-runner-bg-settle dispatch-report dispatch-evidence dispatch-reload-after-finish handoff-failure-loop handoff-unchanged-note dispatch-commit-finish"),
  suite("P2", "context and skill selection", "context-meter context-policy transcript-reader session-runner-context codebase-memory dispatch-telemetry skill-set tools-usage"),
  suite("P2", "queue and command delivery", "todo-queue todo-lanes todo-wait-recheck project-message trace-pipeline worker-transition resume-cache queue-timing command-timing"),
  suite("P2", "worker capacity and handoffs", "queue-main-workspace todo-sizes handoff-next"),
  suite("P2", "worker activity and input", "worker-stdin tool-control tool-calls tool-calls-runner session-runner-tool-output session-status liveness liveness-wiring watchdog consult"),
  suite("P3", "operator authentication and console", "admin telegram-auth web-session web-channel web dashboard-journal console-history console-rich-feed"),
  suite("P3", "history and input", "history-work history-search history-indexer history-provenance code-refs console-page console-timing console-compose console-attachments console-paste format feed-line telegram-format"),
  suite("P3", "early command entry", "console-start.e2e"),
  suite("P3", "console browser", "console-hardening.e2e console-panels.e2e console-pins-mobile.e2e"),
  suite("Loops", "triggers, goals and scheduling", "goal trigger loop-runner project-loop scheduler loops loop-context-gate heartbeat disk-guard disk-guard-runtime fault-injection memory-health-items memory-dir attention history-attention instruction-snapshot-safety producer-engine background-reader producer-restart backup-schedule backup-run backup-rotate"),
  suite("Loops", "authoring and persistence", "create-loop-tool loop-validate loop-defs loop-state"),
  suite("P3b", "isolated email drafting", "gemini-email inbox-actions card-actions-kinds history-firewall"),
  suite("P4", "dashboard and planner", "dashboard project-dashboard project-view needs-you workspace workspace-journal planner workspace-operations"),
  suite("P4", "desktop and phone browser", "workspace-browser planner-browser"),
];

export function phaseResults(results: ReadonlyMap<Check, boolean>) {
  const report: Record<string, "passed" | "failed" | "incomplete"> = {};
  for (const group of phases) {
    const id = group.ids[0]!;
    const outcome = results.get(group);
    if (outcome === false) report[id] = "failed";
    else if (outcome === undefined && report[id] !== "failed") report[id] = "incomplete";
    else report[id] ??= "passed";
  }
  return report;
}

if (import.meta.main) {
  if (process.argv.length > 2) throw new Error("The MVP check runs all phases and takes no arguments.");
  const results = runChecks(phases);
  const passed = [...results.values()].filter(Boolean).length;
  console.log(JSON.stringify({ localOnly: true, phases: phaseResults(results) }));
  console.log(passed + "/" + phases.length, "local groups passed. Live integrations and deployment excluded.");
  if (passed !== phases.length) process.exitCode = 1;
}
