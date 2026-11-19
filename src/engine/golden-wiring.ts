/**
 * What the daemon gives the replay runner for golden runs (ADR-0114 T12): the grader's deps (the base policy frozen by
 * its hash, `realGradeDeps`), the fence (the project's auto-memory folder) and a named candidate harness
 * (`applyCandidate`). Kept apart from `golden-loop.ts`, which loop-gate imports: this file reaches efficiency-boot and
 * through it the command layer, which the history code must never reach (tests/history-firewall.test.ts).
 */
import type { NeoConfig } from "../config";
import type { DispatchDeps } from "./dispatch";
import { applyCandidate, harnessCfgHash } from "./efficiency-boot";
import type { ReplayCfg } from "./efficiency-cfg";
import { realGradeDeps } from "./golden-grade";
import type { Ledger } from "./ledger";
import type { GoldenRunnerDeps, ReplayRunnerDeps } from "./replay-runner";
import type { VerifyCfg, VerifyMode } from "./verify-cfg";
import { freezeHash } from "./verify-hub";

/** What the daemon reads for the runner's golden path and its candidates. */
export interface GoldenWiringDeps {
  cfg: () => NeoConfig;
  replay: () => ReplayCfg;
  ledger: Pick<Ledger, "policyByHash">;
  verify: { cfg(): VerifyCfg; modeFor(project: string): VerifyMode };
  /** The auto-memory folder of a project folder (denied to the worker); undefined = none. */
  memoryDir: (folder: string) => string | undefined;
  /** The operator path's dispatch deps built over a (patched) config. */
  dispatchDepsFor: (cfg: NeoConfig) => DispatchDeps;
  /** The running build's head. */
  harnessSha: () => string;
}

/** The runner's `golden` and `forCandidate` (T10 refuses golden and candidate runs without them). */
export function goldenRunnerWiring(d: GoldenWiringDeps): { golden: GoldenRunnerDeps; forCandidate: NonNullable<ReplayRunnerDeps["forCandidate"]> } {
  return {
    golden: {
      verifyMode: (project) => d.verify.modeFor(project),
      fence: (e) => {
        const m = d.memoryDir(e.folder);
        return m ? [m] : [];
      },
      gradeDeps: (e) => {
        const f = freezeHash({ ledger: d.ledger }, e.folder, e.policyHash);
        const replay = d.replay();
        return realGradeDeps({ policy: f.kind === "frozen" ? f.policy : undefined, verify: d.verify.cfg(), golden: replay.golden, replayRoot: replay.worktreeRoot });
      },
    },
    forCandidate: (name) => {
      const patched = applyCandidate(d.cfg() as unknown as Record<string, unknown>, name);
      // A refusal is `{ error }` alone; a patched config is the whole config.
      if (Object.keys(patched).length === 1 && typeof patched.error === "string") return { error: patched.error };
      const cfg = patched as unknown as NeoConfig;
      const cfgHash = harnessCfgHash(patched);
      return { dispatchDeps: () => d.dispatchDepsFor(cfg), harness: () => ({ sha: d.harnessSha(), cfgHash }) };
    },
  };
}
