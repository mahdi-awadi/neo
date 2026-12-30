// WCCA W6 T22 (ADR-0103): the daemon's boot wiring for the catalogue, the contract gates and change-sets, kept out of daemon.ts
// so it can be tested with fakes. Everything is off by default: with `catalog.enabled` and `changesets.enabled` false no runner
// is built, no heartbeat step runs, no handler is registered and the surfaces get nothing, so the daemon behaves as it did before W6.
// Fail closed: a missing fact, a thrown error or an unusable config is a refusal, and a failure here reports once and never stops
// the boot.
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import type { NeoConfig } from "../config";
import { governorAllows, parseAcceptance } from "./acceptance";
import { DEFAULT_CATALOG_CFG, DEFAULT_CHANGESETS_CFG, type CatalogCfg, type ChangesetsCfg } from "./changeset-cfg";
import type { PlanCtx } from "./changeset-plan";
import { contractAt, contractText, createChangesetRunner, liveShaOf, type ChangesetRunnerWithIdle, type LegQueue, type LiveEnv } from "./changeset-runner";
import type { CommandDeps } from "./commands";
import type { ChangesetsWeb } from "../frontends/web-changesets";
import type { ContractCtxDeps } from "./contracts";
import type { DeployRunner } from "./deploy-runner";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import type { EngineDecisionDeps } from "./engine-decisions";
import { faults } from "./fault";
import { git, isAncestor as gitIsAncestor, type GitRead } from "./git-read";
import { nodeHandoffIo, type HandoffIo } from "./handoff";
import { ltrIsolate } from "./bidi";
import type { Cause, Ledger } from "./ledger";
import { createLiveGit, type LiveDeps } from "./live-facts";
import type { PipelineDeps } from "./pipeline";
import type { ProjectRegistry } from "./project-registry";
import type { TodoQueue } from "./todo-queue";
import type { ContractsCfg } from "./verify-cfg";
import type { ResolvedPolicy } from "./verify-policy";
import type { VerifyHub } from "./verify-hub";

/** The slice of the loaded config the change-set wiring reads. Each field is read when used, so a live config change counts. */
export type ChangesetBootConfig = Pick<NeoConfig, "workRoot"> & Partial<Pick<NeoConfig, "catalog" | "changesets">>;

const catalogCfg = (c: ChangesetBootConfig): CatalogCfg => c.catalog ?? DEFAULT_CATALOG_CFG;
const changesetsCfg = (c: ChangesetBootConfig): ChangesetsCfg => c.changesets ?? DEFAULT_CHANGESETS_CFG;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const SHA_RE = /^[0-9a-f]{40,64}$/;
const REL_RE = /^(?![-/])(?!.*(?:^|\/)\.\.(?:\/|$))[\w@+=,.%/ -]{1,300}$/;

/** What the Telegram and console surfaces receive from the daemon for W6, in one bag so a surface cannot forget one. Every field is
 *  optional: absent = the command or the pipeline hook says it is unavailable (today's behaviour). */
export interface ChangesetFrontendDeps {
  /** `/changeset`, `/catalog`, `/blast`, `/compat` (spec §10.2). */
  commands: Pick<CommandDeps, "changesets" | "graph" | "compat">;
  /** The `change_set` tool and the `what_changed` dependencies section (spec §9.1, §4.6). */
  pipeline: Pick<PipelineDeps, "changesets" | "whatChangedGraph">;
}

// ---- the folder rule ------------------------------------------------------------------------------------------------------

/** A project exists when it is a plain name of a folder under the work root (the registry's own default rule). */
export function workRootProjectExists(workRoot: string): (name: string) => boolean {
  return (name) => {
    try { return !isAbsolute(name) && !name.includes("..") && existsSync(join(workRoot, name)); } catch { return false; }
  };
}

/** `ScanDeps.catalog` (W6 T12): the `catalog` config read live and the folder rule. The sync itself is a no-op while `enabled` is false. */
export function scanCatalogDeps(cfg: ChangesetBootConfig): { cfg: () => CatalogCfg; projectExists: (name: string) => boolean } {
  return { cfg: () => catalogCfg(cfg), projectExists: workRootProjectExists(cfg.workRoot) };
}

// ---- contracts (the verify hub's `contracts` dep) ----------------------------------------------------------------------

export interface ContractWiringDeps {
  ledger: Ledger;
  registry: Pick<ProjectRegistry, "graph" | "target" | "targets">;
  git: GitRead;
  contracts: () => ContractsCfg;
  /** Injected for tests; the defaults are the bounded `git show` and `git merge-base`. */
  show?: ContractCtxDeps["show"];
  isAncestor?: (folder: string, ancestor: string, of: string) => boolean;
}

/** `git show <sha>:<path>`, bounded to `maxBytes`; undefined for anything that is not a commit and a plain relative path. */
function showAt(maxBytes: number): ContractCtxDeps["show"] {
  return (folder, sha, path) => {
    if (!SHA_RE.test(sha) || !REL_RE.test(path)) return undefined;
    return git(folder, ["show", `${sha}:${path}`], undefined, maxBytes + 1);
  };
}

/**
 * The verify hub's `contracts` dep (spec §7.3): the graph's accepted entry and provider, `git show`, the live commit of a project
 * and the sanctioned-removal lookup of §7.4. Built per verification, so the graph and the config are read when used.
 */
export function contractDepsOf(d: ContractWiringDeps): () => ContractCtxDeps {
  const env: LiveEnv = { ledger: d.ledger, registry: d.registry, git: d.git };
  const isAnc = d.isAncestor ?? ((f, a, b) => /^[0-9a-f]{7,64}$/i.test(a) && /^[0-9a-f]{7,64}$/i.test(b) && gitIsAncestor(f, a, b));
  return () => {
    const graph = d.registry.graph();
    const cfg = d.contracts();
    const show = d.show ?? showAt(cfg.maxFileBytes);
    const providerOf: ContractCtxDeps["providerOf"] = (api) => {
      const p = graph.providerOf(api);
      const folder = p ? graph.entry(p.project)?.folder : undefined;
      return p && folder ? { project: p.project, folder, type: p.api.type, path: p.api.contract } : undefined;
    };
    const liveSha: ContractCtxDeps["liveSha"] = async (project, e) => {
      try {
        const folder = graph.entry(project)?.folder;
        if (!folder) return undefined;
        const r = await liveShaOf(env, project, folder, e, "provider");
        return r === "na" || r === "unknown" ? undefined : r.sha;
      } catch (err) {
        faults.report("changeset.liveSha", err, { project });
        return undefined;
      }
    };
    /** §7.4: a `contract` leg in the deployed range whose gate covered `env`; its commit is the baseline. Fail closed: no cell for the
     *  environment, a cell that is not a pass or a confirmation, or a commit outside the range is no sanction. */
    const sanctioned: ContractCtxDeps["baseline"]["sanctioned"] = async (i) => {
      try {
        for (const cs of d.ledger.changesetsInStates(["running", "needs_operator", "done"]).reverse()) {
          if (cs.provider !== i.provider || !cs.apis.includes(i.api) || !cs.envs.includes(i.env)) continue;
          for (const leg of d.ledger.legsOf(cs.id).reverse()) {
            if (leg.role !== "contract" || !leg.headSha || !leg.gate) continue;
            const cells = leg.gate.cells.filter((c) => c.env === i.env);
            const covered = cells.length > 0 && cells.every((c) =>
              c.result === "pass" || c.result === "not_applicable" || leg.gate!.confirmed.some((x) => x.consumer === c.consumer && x.env === i.env));
            if (!covered) continue;
            const inRange = isAnc(leg.folder, leg.headSha, i.rangeHead) && !(i.liveSha !== undefined && isAnc(leg.folder, leg.headSha, i.liveSha));
            if (inRange) return leg.headSha;
          }
        }
      } catch (err) {
        faults.report("changeset.sanctioned", err, { provider: i.provider });
      }
      return undefined;
    };
    return {
      entry: (project) => graph.entry(project)?.entry,
      providerOf, show, liveSha, maxFileBytes: cfg.maxFileBytes,
      baseline: { liveSha, show, maxFileBytes: cfg.maxFileBytes, providerOf, sanctioned },
    };
  };
}

/** The verify hub's optional `contracts` (verify-hub.ts T13). Production must pass it, else sided checks are "unavailable: not wired". */
export function hubContractsOf(d: ContractWiringDeps & { registry: Pick<ProjectRegistry, "graph" | "target" | "targets" | "primaryEnv"> }):
  { deps: () => ContractCtxDeps; primaryEnv: (project: string) => Environment | undefined } {
  return { deps: contractDepsOf(d), primaryEnv: (project) => d.registry.primaryEnv(project) };
}

// ---- the planner's reads --------------------------------------------------------------------------------------------------

export interface PlanWiringDeps {
  workRoot: string;
  ledger: Pick<Ledger, "acceptedPolicy">;
  /** The accepted policy's programs for a folder (`hub.acceptancePrograms`). */
  acceptancePrograms: (folder: string) => string[] | undefined;
  /** Injected for tests. */
  gitCommonDir?: (folder: string) => string | undefined;
}

/** `ChangesetRunnerDeps.plan`: resolve, policy, realPath and acceptance, read when a plan is made. */
export function planDepsOf(d: PlanWiringDeps): () => Pick<PlanCtx, "resolve" | "policy" | "realPath" | "acceptance"> {
  const exists = workRootProjectExists(d.workRoot);
  const commonDir = d.gitCommonDir ?? ((folder: string) => git(folder, ["rev-parse", "--git-common-dir"])?.trim() || undefined);
  const resolve: PlanCtx["resolve"] = (project) => {
    if (!exists(project)) return undefined;
    const folder = join(d.workRoot, project);
    try {
      const common = commonDir(folder);
      return common ? { folder, repo: realpathSync(resolvePath(folder, common)) } : undefined;
    } catch {
      return undefined;
    }
  };
  return () => ({
    resolve,
    policy: (folder) => {
      const stored = d.ledger.acceptedPolicy(folder);
      if (!stored) return undefined;
      const groups = (stored.body as ResolvedPolicy | undefined)?.groups;
      return {
        hash: stored.hash,
        contract: (groups?.contract ?? []).map((c) => ({ ...(c.side ? { side: c.side } : {}), ...(c.apis ? { apis: c.apis } : {}) })),
      };
    },
    realPath: (folder, rel) => {
      try { return realpathSync(join(folder, rel)); } catch { return undefined; }
    },
    // The same parser as a worker's `acceptance`, so the stored AcceptanceItem shape (ids and all) is accepted again.
    acceptance: (project, raw) => {
      const folder = resolve(project)?.folder;
      return parseAcceptance(raw, { ...(folder ? { programs: d.acceptancePrograms(folder) } : {}), allowed: folder ? governorAllows(folder) : () => false });
    },
  });
}

// ---- /compat <api> check ---------------------------------------------------------------------------------------------

export interface CompatCheckDeps extends LiveEnv {
  hub: Pick<VerifyHub, "verifyCell">;
  contracts: () => ContractsCfg;
}

/**
 * `/compat <api> [env] check`: the live x live cells (the provider's live contract against each consumer's live commit) that have no
 * cached row, run through `hub.verifyCell`, at most `matrix.maxCellsPerRun` new runs. The cell cache is the hub's: a cached cell costs
 * nothing and does not count. A fact that is not known is named and skipped, never guessed.
 */
export function compatChecker(d: CompatCheckDeps): NonNullable<CommandDeps["compat"]> {
  return {
    async check(api, env, by) {
      const graph = d.registry.graph();
      const prov = graph.providerOf(api);
      const pfolder = prov ? graph.entry(prov.project)?.folder : undefined;
      if (!prov || !pfolder) return { text: `No accepted provider for the API ${api}.` };
      const cfg = d.contracts();
      if (!cfg.matrix.enabled) return { text: "The compatibility matrix is off (verify.contracts.matrix.enabled is false); no cell was run." };
      const max = cfg.matrix.maxCellsPerRun;
      const envs: readonly Environment[] = env ? [env] : ENVIRONMENTS;
      const tally: Record<string, number> = {};
      const notes: string[] = [];
      let ran = 0;
      let left = 0;
      for (const e of envs) {
        const pl = await liveShaOf(d, prov.project, pfolder, e, "provider");
        if (pl === "na") continue;
        if (pl === "unknown") { notes.push(`${prov.project} in ${e}: the live version is unknown`); continue; }
        const text = await contractAt(d.git, pfolder, pl.sha, prov.api.contract, cfg.maxFileBytes);
        if (text === undefined) { notes.push(`${prov.project} in ${e}: the contract file is not readable at ${ltrIsolate(pl.sha.slice(0, 7))}`); continue; }
        const contract = contractText(api, prov.api.type, prov.project, pl.sha, prov.api.contract, text);
        for (const consumer of graph.consumersOf(api)) {
          const folder = graph.entry(consumer)?.folder;
          if (!folder) continue;
          const cl = await liveShaOf(d, consumer, folder, e);
          if (cl === "na") continue;
          if (cl === "unknown") { notes.push(`${consumer} in ${e}: the live version is unknown`); continue; }
          if (ran >= max) { left++; continue; }
          const r = await d.hub.verifyCell({ consumer, folder, sha: cl.sha, api, env: e, contract });
          if (!r.cached) ran++;
          const word = r.cached ? `${r.result} (cached)` : r.result;
          tally[word] = (tally[word] ?? 0) + 1;
        }
      }
      try { d.ledger.recordEvent("compat_check", { data: { api, env: env ?? "all", by, ran, left } }); } catch { /* the trail is best effort */ }
      const parts = Object.entries(tally).map(([k, n]) => `${ltrIsolate(n)} ${k}`);
      return {
        text: [
          `${api}: ${parts.length ? parts.join(", ") : "no live x live cell to check"}.`,
          ...(left > 0 ? [`${ltrIsolate(left)} more cell(s) are left for the next run (limit ${ltrIsolate(max)} per run).`] : []),
          ...notes.slice(0, 10),
        ].join("\n"),
      };
    },
  };
}

// ---- the runner ----------------------------------------------------------------------------------------------------------

export interface ChangesetBootDeps {
  cfg: ChangesetBootConfig;
  ledger: Ledger;
  registry: ProjectRegistry;
  hub: Pick<VerifyHub, "verifyCell" | "acceptancePrograms">;
  /** The todo queue: a leg is submitted with the operator channel's own launcher (the deps and chat a typed order runs with). */
  todo: Pick<TodoQueue, "submit" | "retry" | "cancel" | "launcher">;
  /** The W5 deploy runner when built: a ready leg only gets a proposal (a card). */
  deploy?: Pick<DeployRunner, "propose">;
  decisions: EngineDecisionDeps;
  say: (text: string, cause?: Cause, priority?: "normal" | "result") => void;
  now: () => number;
  git: GitRead;
  contracts: () => ContractsCfg;
  liveGit?: LiveDeps["git"];
  handoff?: HandoffIo;
  /** Injected for tests. */
  plan?: ReturnType<typeof planDepsOf>;
  log?: (line: string) => void;
}

export interface ChangesetBoot {
  runner?: ChangesetRunnerWithIdle;
  /** Heartbeat steps, in order: `changesets` (after the W5 steps). Empty while change-sets are off. */
  steps: Array<[string, () => unknown]>;
  front: ChangesetFrontendDeps;
  /** `WebAppDeps.changesets` (T19): the runner, the graph and the compat checker. Absent while the runner is not built. */
  web?: ChangesetsWeb;
}

/** The leg queue over the todo queue. No operator launcher yet, or a customer chat: nothing is queued and the runner is told. */
export function legQueueOf(todo: ChangesetBootDeps["todo"]): LegQueue {
  return {
    async submit(p) {
      const launcher = todo.launcher();
      if (!launcher) throw new Error("no todo launcher yet (the operator channel is not ready)");
      return todo.submit(
        {
          project: p.project, brief: p.brief, workClass: p.workClass, ...(p.cause ? { cause: p.cause } : {}), engineSize: p.engineSize,
          workKind: p.workKind, acceptance: p.acceptance, changesetLegId: p.changesetLegId,
        },
        launcher.deps, launcher.replyChat,
      );
    },
    retry: (id) => todo.retry(id, { by: "operator" }),
    cancel: (id) => todo.cancel(id, { by: "changeset" }),
  };
}

/**
 * Builds the surfaces' W6 hooks and, with `changesets.enabled` (which needs `catalog.enabled`), the change-set runner and its
 * heartbeat step. The runner registers its own `changeset` and `changeset-leg` decision handlers. A failure while building reports
 * once and leaves change-sets off.
 */
export function bootChangesets(d: ChangesetBootDeps): ChangesetBoot {
  const off: ChangesetBoot = { steps: [], front: { commands: {}, pipeline: {} } };
  const log = d.log ?? console.warn;
  const catalogOn = catalogCfg(d.cfg).enabled;
  const csOn = changesetsCfg(d.cfg).enabled;
  if (csOn && !catalogOn) {
    log("  changesets-> NOT started: changesets.enabled needs catalog.enabled");
  }
  if (!catalogOn) return off;
  try {
    const env: LiveEnv = { ledger: d.ledger, registry: d.registry, git: d.git };
    const front: ChangesetFrontendDeps = {
      commands: { graph: () => d.registry.graph(), compat: compatChecker({ ...env, hub: d.hub as Pick<VerifyHub, "verifyCell">, contracts: d.contracts }) },
      pipeline: { whatChangedGraph: { graph: () => d.registry.graph(), depth: () => catalogCfg(d.cfg).whatChangedDepth } },
    };
    if (!csOn) return { steps: [], front };
    const live: LiveDeps = {
      ledger: d.ledger,
      git: d.liveGit ?? createLiveGit({ timeoutMs: 15_000 }),
      mergeShaOf: (orderId) => d.ledger.prLinks({ state: "merged" }).find((l) => l.orderId === orderId)?.mergeSha,
      confirmation: () => undefined, // the runner reads the confirmations from the leg rows
    };
    const runner = createChangesetRunner({
      ledger: d.ledger, registry: d.registry, queue: legQueueOf(d.todo), hub: d.hub, ...(d.deploy ? { deploy: d.deploy } : {}),
      live, git: d.git, handoff: d.handoff ?? nodeHandoffIo, decisions: d.decisions, say: d.say,
      cfg: () => changesetsCfg(d.cfg), contracts: d.contracts, now: d.now,
      plan: d.plan ?? planDepsOf({ workRoot: d.cfg.workRoot, ledger: d.ledger, acceptancePrograms: (f) => d.hub.acceptancePrograms(f) }),
    });
    front.commands = { ...front.commands, changesets: runner };
    front.pipeline = {
      ...front.pipeline,
      changesets: { runner, cfg: () => changesetsCfg(d.cfg), stateOf: (id) => d.ledger.changesetById(id)?.state },
    };
    return { runner, steps: [["changesets", () => runner.tick()]], front, web: { runner, graph: front.commands.graph!, compat: front.commands.compat! } };
  } catch (e) {
    faults.report("changeset.boot", e);
    log(`  changesets-> NOT started: ${errText(e)}`);
    return off;
  }
}
