// Fixed local commands only. Neither ticket data nor pilot records can select an executable.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const bun = [process.execPath, "--no-env-file"];
export const parked = ["N18", "N19", "N20", "N21", "N22"];

export function bunPassed(output: string, files: number) {
  const lines = output.split("\n").map(line => line.trim());
  const summaries = lines.filter(line => /^Ran \d+ tests? across /.test(line));
  if (summaries.length !== 1) return false;
  const ran = /^Ran ([1-9]\d*) tests? across (\d+) files?\./.exec(summaries[0]);
  return !!ran && Number(ran[2]) === files && lines.includes(ran[1] + " pass")
    && lines.includes("0 fail") && !lines.some(line => /^[1-9]\d* (skip|todo|fail|error)/.test(line));
}

type Check = {
  ids: string[];
  name: string;
  cmd: string[];
  mobile?: boolean;
  stdoutOnly?: boolean;
  accept: (output: string) => boolean;
};

function suite(ids: string, name: string, tests: string): Check {
  const paths = tests.split(" ").map(file => "./tests/" + file + ".test.ts");
  return { ids: ids.split(" "), name, cmd: [...bun, "test", "--timeout", "120000", ...paths],
    accept: output => bunPassed(output, paths.length) };
}

function workerPassed(output: string) {
  const expected = ["claude", "codex"].flatMap(provider => [
    { provider, case: "success", validated: true },
    { provider, case: "cancel", validated: true },
    { provider, refused: ["foreign_project", "api", "write", "old_epoch"] },
  ]);
  return output.trim() === expected.map(row => JSON.stringify(row)).join("\n");
}

function mobilePassed(output: string) {
  const screens = /Tests:\s+([1-9]\d*) passed, (\d+) total/.exec(output);
  return !!screens && screens[1] === screens[2] && /\bpass [1-9]\d*/.test(output)
    && /\bskipped 0\b/.test(output) && /\btodo 0\b/.test(output);
}

function scenariosPassed(output: string) {
  const expected = ["approve", "lostAck", "lostRefresh", "revoked", "race", "stale", "offline", "changedDiff", "readOnly"];
  const scenarios = Array.from(output.matchAll(/^(\w+) OK /gm), match => match[1]);
  return scenarios.length === expected.length && expected.every(name => scenarios.includes(name));
}

export const checks: Check[] = [
  suite("N01 N02 N03", "baseline and policy", "solo-acceptance fixed-limits governor-instruction-files governor-worker-rules session-runner-tool-output policy-prod-reach brief-ceilings standing-rules"),
  suite("N04 N05", "billing", "solo solo-worker direct-meter spend-view-direct budget-solo"),
  suite("N06 N07", "offline inbox", "console-solo.e2e"),
  suite("N08 N09 N10 N11 N12", "queue and handoff", "queue-timing queue-liveness queue-recovery verify-hub native-handoff portfolio-benchmark"),
  suite("N13 N14 N15 N16", "synthetic timing comparisons", "solo-pilot-trial solo-pilot"),
  suite("N17 N23", "retained runtime", "ledger worker-protocol worker-lab"),
  { ids: [], name: "isolated SDK replays", stdoutOnly: true, cmd: ["bash", "tools/worker-lab/check.sh"],
    accept: workerPassed },
  suite("N24 N25", "repository rehearsal", "project-graph product-rehearsal changeset-harness.e2e"),
  suite("N26 N27", "promotion and goals", "promotion-rehearsal workspace-goals"),
  suite("N28", "workspace browser", "workspace-browser"),
  suite("N29 N30", "sources and corrections", "source-record-cli correction-trial correction-trial-cli"),
  suite("N31", "connection storage", "connections-store connections-cli"),
  { ids: ["N32"], name: "isolated MCP", cmd: ["bash", "tools/connections/check-stdio.sh"], accept: output => bunPassed(output, 1) },
  suite("N33", "typed clients", "connections-client connections"),
  suite("N34 N35 N36 N37 N38 N39", "service fixtures", "service-evidence service-evidence-store service-evidence-signals service-evidence-cli service-evidence-workspace"),
  suite("N40 N41", "phone approvals", "companion"),
  { ids: [], name: "mobile screens and types", mobile: true, cmd: ["npm", "run", "verify"],
    accept: mobilePassed },
  { ids: [], name: "mobile integration", mobile: true, cmd: [...bun, "checks/integration.ts"],
    accept: scenariosPassed },
  suite("N42", "operations", "ops-drill vault operations-rehearsal workspace-operations"),
  { ids: [], name: "ten-project restore", stdoutOnly: true, cmd: ["bash", "tools/ops/check-container.sh"],
    accept: output => {
      const r = JSON.parse(output);
      return r.result === "passed" && r.projects === 10 && r.recoveredExactly === true
        && r.recovery?.archiveMatched === true && r.recovery.decisionMatched === true && r.recovery.laterWritesExcluded === true;
    } },
  suite("N43 N44", "release and cost rehearsal", "build-evidence promotion-rehearsal solo-pilot-trial"),
];

export function selectChecks(args: string[]) {
  if (!args.length) return checks;
  const index = checks.findIndex(check => check.ids.includes(args[1]));
  if (args.length !== 2 || !["--from", "--through"].includes(args[0]) || index < 0) {
    throw new Error("Use --from or --through with an active ticket such as N28.");
  }
  if (args[0] === "--from") return checks.slice(index);
  let end = index + 1;
  while (end < checks.length && !checks[end].ids.length) end++;
  return checks.slice(0, end);
}

if (import.meta.main) {
  const selected = selectChecks(process.argv.slice(2));
  let passed = 0;
  for (const check of selected) {
    const home = mkdtempSync(join(tmpdir(), "neo-accept-"));
    const label = [...check.ids, check.name].join(" ");
    console.log("RUN", label);
    let reason = "could not start";
    try {
      const result = Bun.spawnSync(check.cmd, {
        cwd: check.mobile ? join(root, "apps/mobile") : root,
        env: {
          PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", NO_COLOR: "1",
          PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache/ms-playwright"),
          EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1", npm_config_offline: "true",
          ...(check.ids.includes("N25") ? { NEO_CHANGESET_HARNESS: "1" } : {}),
        },
        stdout: "pipe", stderr: "pipe", timeout: 600_000,
      });
      reason = result.success ? "incomplete evidence" : "exit " + result.exitCode;
      const stdout = result.stdout.toString().trim();
      const output = check.stdoutOnly
        ? stdout : stdout + "\n" + result.stderr.toString().trim();
      if (!result.success || !check.accept(output)) throw new Error();
      passed++;
      console.log("PASS", label);
    } catch {
      const cwd = check.mobile ? "cd apps/mobile && " : "";
      const optIn = check.ids.includes("N25") ? "NEO_CHANGESET_HARNESS=1 " : "";
      console.error("FAIL", label, reason, "·", cwd + optIn + check.cmd.join(" "));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  console.log(selected === checks ? "Full run" : "Partial run", passed + "/" + selected.length, "local checks passed. Go migration parked. No live pilot, billing or release verification.");
  if (passed !== selected.length) process.exitCode = 1;
}
