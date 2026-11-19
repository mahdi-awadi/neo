/**
 * What the daemon gives the replay runner for golden runs (ADR-0114 T12): the grader's deps (the base policy frozen by
 * its hash, `realGradeDeps`), the fence (the project's auto-memory folder) and a named candidate harness
 * (`applyCandidate`). Kept apart from `golden-loop.ts`, which loop-gate imports: this file reaches efficiency-boot and
 * through it the command layer, which the history code must never reach (tests/history-firewall.test.ts).
 */
import type { NeoConfig } from "../config";
import { CLAUDE_CODE_HARNESS, claudeCodeHarness, cliVersion, runClaudeCode, type ModelFor } from "./claude-code-harness";
import { sandboxMissing } from "./customer-session";
import type { DispatchDeps } from "./dispatch";
import { applyCandidate, harnessCfgHash } from "./efficiency-boot";
import type { ReplayCfg } from "./efficiency-cfg";
import { realGradeDeps } from "./golden-grade";
import type { Ledger } from "./ledger";
import { sdkProvider } from "./model-resolver";
import { ORDER_SIZES } from "./order-size";
import type { BaselineHarness, GoldenRunnerDeps, ReplayRunnerDeps } from "./replay-runner";
import type { VerifyCfg, VerifyMode } from "./verify-cfg";
import { freezeHash } from "./verify-hub";
import { profileDeps } from "./worker-profile";
import { parseSkillTrial, placeTrialSkill, readDraft, trialCfgHash } from "./skill-gate";

/** What the daemon reads for the runner's golden path and its candidates. */
export interface GoldenWiringDeps {
  cfg: () => NeoConfig;
  replay: () => ReplayCfg;
  ledger: Pick<Ledger, "policyByHash"> & Partial<Pick<Ledger, "bookSpend">>;
  verify: { cfg(): VerifyCfg; modeFor(project: string): VerifyMode };
  /** The auto-memory folder of a project folder (denied to the worker); undefined = none. */
  memoryDir: (folder: string) => string | undefined;
  /** The operator path's dispatch deps built over a (patched) config. */
  dispatchDepsFor: (cfg: NeoConfig) => DispatchDeps;
  /** The running build's head. */
  harnessSha: () => string;
  /** The operator's home (the baseline's deny list is relative to it). */
  home: string;
  /** Skill trials (ADR-0119): the folder of a draft's project and the drafts' folder. Absent = no skill trial. */
  skillTrial?: { folderOf(project: string, slug: string): string | undefined; dir(): string };
  /** Test seams of the claude-code baseline: the CLI version and the OS sandbox check. */
  claudeCodeSeams?: { version?: (cli: string) => string | undefined; sandboxMissing?: () => string | undefined };
}

/** The runner's `golden` and `forCandidate` (T10 refuses golden and candidate runs without them). */
export function goldenRunnerWiring(d: GoldenWiringDeps): { golden: GoldenRunnerDeps; forCandidate: NonNullable<ReplayRunnerDeps["forCandidate"]>; claudeCode: BaselineHarness; claudeCodeModel: ModelFor } {
  // The model and effort a Neo dispatch of this size gets (the same `profileDeps` the dispatch uses), Claude only.
  const claudeCodeModel: ModelFor = (size) => {
    const p = profileDeps(d.cfg(), "dispatch", { orderSize: size });
    if (sdkProvider(p.provider) !== "subscription") return { error: `Neo's worker SDK for a ${size} order is ${p.provider}, not Claude` };
    if (!p.model) return { error: `no model is configured for a ${size} order` };
    return { model: p.model, ...(p.effort ? { effort: p.effort } : {}) };
  };
  const seams = d.claudeCodeSeams ?? {};
  const missing = (): string | undefined => (seams.sandboxMissing ?? sandboxMissing)();
  const claudeCode: BaselineHarness = {
    harness: () => {
      const cfg = d.replay().claudeCode;
      const why = missing();
      if (why) return { error: `the OS sandbox is not available: ${why}` };
      const version = cliVersion(cfg.cli, seams.version ? (argv) => seams.version!(argv[0]!) : undefined);
      if (!version) return { error: `the CLI ${cfg.cli} gave no version` };
      const models = Object.fromEntries(ORDER_SIZES.map((s) => [s, claudeCodeModel(s)]));
      const bad = Object.values(models).find((m) => "error" in m);
      if (bad && "error" in bad) return { error: `no Claude model: ${bad.error}` };
      return claudeCodeHarness(version, cfg, models);
    },
    run: (e, clone, run) => runClaudeCode(e, clone, run, {
      cfg: d.replay().claudeCode, model: claudeCodeModel, home: d.home, now: Date.now,
      // The held-out overlay store is never the run's to read.
      denyAlso: () => [d.verify.cfg().heldOut.root],
      ...(d.ledger.bookSpend ? { book: (s) => void d.ledger.bookSpend!(s) } : {}),
      sandboxMissing: missing,
    }),
  };
  return {
    claudeCode,
    claudeCodeModel,
    golden: {
      verifyMode: (project) => d.verify.modeFor(project),
      // The held-out overlay store is fenced for Neo's own run too, as for the baseline: a fair race (19 Nov).
      fence: (e) => {
        const m = d.memoryDir(e.folder);
        return [...(m ? [m] : []), d.verify.cfg().heldOut.root];
      },
      gradeDeps: (e) => {
        const f = freezeHash({ ledger: d.ledger }, e.folder, e.policyHash);
        const replay = d.replay();
        return realGradeDeps({ policy: f.kind === "frozen" ? f.policy : undefined, verify: d.verify.cfg(), golden: replay.golden, replayRoot: replay.worktreeRoot });
      },
    },
    forCandidate: (name) => {
      if (name === CLAUDE_CODE_HARNESS) return { error: `${CLAUDE_CODE_HARNESS} is the reserved name of the plain Claude Code baseline, not a config candidate` };
      const trial = parseSkillTrial(name);
      if (trial) {
        if (!d.skillTrial) return { error: "skill trials are not available" };
        const folder = d.skillTrial.folderOf(trial.project, trial.slug);
        const text = folder ? readDraft(folder, d.skillTrial.dir(), trial.slug) : undefined;
        if (text === undefined) return { error: `no draft ${trial.slug} for ${trial.project}` };
        const cfg = d.cfg();
        const cfgHash = trialCfgHash(harnessCfgHash(cfg as unknown as Record<string, unknown>), trial.slug, text);
        return { dispatchDeps: () => d.dispatchDepsFor(cfg), harness: () => ({ sha: d.harnessSha(), cfgHash }), prepareClone: (clone) => placeTrialSkill(clone, trial.slug, text) };
      }
      const patched = applyCandidate(d.cfg() as unknown as Record<string, unknown>, name);
      // A refusal is `{ error }` alone; a patched config is the whole config.
      if (Object.keys(patched).length === 1 && typeof patched.error === "string") return { error: patched.error };
      const cfg = patched as unknown as NeoConfig;
      const cfgHash = harnessCfgHash(patched);
      return { dispatchDeps: () => d.dispatchDepsFor(cfg), harness: () => ({ sha: d.harnessSha(), cfgHash }) };
    },
  };
}
