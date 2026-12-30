import { test, expect } from "bun:test";
import { recoveryVerdict, recoveryBenchmark } from "../tools/ops/drill";
import { recoverPortfolio } from "../tools/ops/portfolio-recovery";

test.each([1, 3, 10] as const)("restores and drains an interrupted %i-project Git portfolio", async projects => {
  const report = await recoverPortfolio(projects);
  const heldEffects = projects > 1 ? 1 : 0;
  expect(report).toMatchObject({
    projects, archiveMatched: true, restoredExactly: true, projectIsolation: true,
    before: { done: 1, waiting: 1, running: projects, queued: projects },
    after: { done: 2 * projects + 2 - heldEffects, failed: heldEffects },
    attempts: { before: projects + 2, after: 2 * projects + 1 - heldEffects, restarted: projects - heldEffects, heldEffects },
    peakWorkers: projects,
  });
  expect(Object.keys(report.timings).sort()).toEqual(["drainMs", "recoverMs", "restoreMs"]);
  expect(Object.values(report.timings).every(ms => Number.isFinite(ms) && ms > 0)).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(/sensitive|P01|\.db|\.key|[a-f0-9]{40}/i);
}, 60_000);
test("a fresh, encrypted restore has the same ten queues and aggregate observations", async () => {
  const report = await recoveryBenchmark({tasks:20, rounds:3, maxRestoreMs:30_000});
  expect(report.result).toBe("passed");
  expect(report.queued).toBe(20);
  expect(report.recoveredExactly).toBe(true);
  expect(report.recovery).toEqual({ archiveMatched:true, decisionMatched:true, laterWritesExcluded:true,
    states:{ queued:19, retry:1, running:1, waiting:1, "awaiting-acceptance":1, done:1, failed:1, cancelled:1 } });
  expect(report.alerts).toEqual(["depth","wait"]);
  expect(JSON.stringify(report)).not.toMatch(/private|sensitive|P01|\.db|\.key/);
  expect(report.measurements.aggregate.samples).toBe(3);
  expect(report.measurements.original.samples).toBe(3);
});
test("time and integrity failures independently stop recovery", () => {
  expect(recoveryVerdict(true, 30001, 30000)).toBe("slow");
  expect(recoveryVerdict(false, 100, 30000)).toBe("mismatch");
  expect(recoveryVerdict(true,NaN,30_000)).toBe("slow");
});

test("offline operations pin a local socket and reject remote Docker overrides", () => {
  for (const env of [{ DOCKER_CONTEXT:"remote" }, { DOCKER_HOST:"ssh://remote" }, { DOCKER_HOST:"unix://remote" }]) {
    const result = Bun.spawnSync(["bash","-c",'source tools/ops/local-docker.sh && echo selected'], {
      env:{PATH:process.env.PATH, ...env},
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout.length).toBe(0);
  }
  for (const script of ["tools/worker-lab/check.sh","tools/console-demo/check-container.sh"]) {
    const denied = Bun.spawnSync(["bash","-c",`
      docker() { exit 97; }
      timeout() { exit 97; }
      export -f docker timeout
      bash "$1" /bin/true
    `,"check",script], {env:{PATH:process.env.PATH,DOCKER_CONTEXT:"remote"}});
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr.toString()).toContain("DOCKER_CONTEXT");
  }
  const result = Bun.spawnSync(["bash","-c",`
    docker() { echo "$@"; }
    source tools/ops/local-docker.sh && run_local_image --rm test
  `], {env:{PATH:process.env.PATH,DOCKER_HOST:"unix:///tmp/test.sock"}});
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe("--host=unix:///tmp/test.sock run --pull=never --network none --rm test");
});
