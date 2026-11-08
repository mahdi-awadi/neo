// WCCA W5 T29 (ADR-0095, ADR-0096): the daemon's boot wiring for hosts, deploys and the prod rule set, kept out of daemon.ts so
// it can be tested with fakes. Everything is off by default: with `deploy.enabled` false, `policy.prodRules` "off" and `neoEnv`
// off nothing is built, no step runs, no policy is set and no host is contacted. Fail closed: a missing fact, a thrown error
// or an unusable config is a refusal, and a failure here reports once and never stops the boot.
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { NeoConfig } from "../config";
import { isSecretName } from "../../tools/security/guard";
import { raise as raiseAttention } from "./attention";
import type { AuditCheck } from "./audit";
import { runAudit } from "./audit";
import type { DeployTapDeps } from "./attention-actions";
import type { CommandDeps } from "./commands";
import { DEFAULT_DEPLOY_CFG, DEFAULT_POLICY_CFG, registryCfgOf, type DeployCfg } from "./deploy-cfg";
import { createDeployRunner, FREEZE_META, type DeployCards, type DeployRunnerWithIdle } from "./deploy-runner";
import { createDeployCards, type CardApi, type TelegramDeployCards } from "./deploy-taps";
import type { DeployToolDeps } from "./deploy-tools";
import type { DeployTarget } from "./deploy-types";
import { faults } from "./fault";
import { git, isAncestor } from "./git-read";
import { setPolicy } from "./governor";
import { createHostHeartbeat, HOST_ATTENTION_PROJECT, reconcileKinds, type HostHeartbeat } from "./host-heartbeat";
import { sshTransport, writeKnownHosts, type HostTransport } from "./host-transport";
import type { AttentionDraft, Ledger } from "./ledger";
import { resolveImage as ociResolve, type OciDeps } from "./oci-client";
import { BUILTIN_DEFAULT_EFFECT, BUILTIN_RULES, compilePolicy, emergencyPolicy, type CompiledPolicy, type PolicyMatcher, type PolicyRow } from "./policy";
import { fetchDeployedSha, probeHealth } from "./producers/probe";
import { createProjectRegistry, type ProjectRegistry } from "./project-registry";
import { runCommand } from "./run-command";
import { realPolicyGit, resolvePolicy } from "./verify-policy";
import type { VerifyHub } from "./verify-hub";

/** The slice of the loaded config the deploy wiring reads. Each field is read when used, so a live config change counts. */
export type DeployBootConfig = Pick<NeoConfig, "workRoot" | "hosts" | "projects" | "deploy" | "policy" | "neoEnv" | "verify"> & Partial<Pick<NeoConfig, "observability" | "tools">>;

const deployCfg = (c: DeployBootConfig): DeployCfg => c.deploy ?? DEFAULT_DEPLOY_CFG;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The registry's `isSecretPath` (spec 4.2 rule 2): a file directly in a `.ssh` folder, or a name the secret guard protects. */
export const isDeployKeyPath = (p: string): boolean => basename(dirname(p)) === ".ssh" || isSecretName(p);

/** What the Telegram and console surfaces receive from the daemon for W5, in one bag so a surface cannot forget one. */
export interface DeployFrontendDeps {
  /** `/deploy` and `/hosts`. Absent = those commands say deploys are unavailable. */
  commands?: CommandDeps["deploy"];
  /** `/rules` changed: the daemon recompiles the policy. */
  rulesChanged?: () => void;
  /** `/audit`. */
  audit?: () => AuditCheck[];
  /** The Adopt and Acknowledge attention taps. */
  attention?: DeployTapDeps;
  /** The registry's targets per project (the project page's Environments). */
  targets?: (project: string) => readonly DeployTarget[];
}

// ---- the registry and its problems -----------------------------------------------------------------------------------

/** Builds the project registry from the loaded config. Always built (an empty config gives an empty registry). */
export function bootRegistry(d: { cfg: DeployBootConfig; ledger: Ledger; now: () => number; log?: (line: string) => void }): ProjectRegistry {
  const registry = createProjectRegistry(registryCfgOf(d.cfg), { workRoot: d.cfg.workRoot, isSecretPath: isDeployKeyPath });
  reportRegistryProblems(d.ledger, registry, d.now(), d.log);
  return registry;
}

/** One `registry_problem` item per dropped entry; an item whose problem is gone resolves. Contained: never stops the boot. */
export function reportRegistryProblems(ledger: Ledger, registry: ProjectRegistry, now: number, log: (line: string) => void = (l) => console.warn(l)): number {
  const problems = registry.problems();
  try {
    const keys = new Set<string>();
    problems.forEach((text, i) => {
      const key = `registry:${i + 1}`;
      keys.add(key);
      log(`  registry  -> ${text}`);
      raiseAttention(ledger, {
        project: HOST_ATTENTION_PROJECT, folder: "", source: "deploy", kind: "registry_problem", key,
        title: "Deploy config entry dropped", detail: text, severity: "normal", facts: { text },
      }, now);
    });
    for (const row of ledger.attentionRows(HOST_ATTENTION_PROJECT, "deploy")) {
      if (row.kind === "registry_problem" && row.resolvedAt === undefined && !keys.has(row.key)) ledger.updateAttention(row.id, { resolvedAt: now });
    }
  } catch (e) {
    faults.report("deploy.registryProblems", e);
  }
  return problems.length;
}

// ---- the prod rule set ------------------------------------------------------------------------------------------------

/**
 * `ensureBuiltinRules`, then `setPolicy(compilePolicy(...))`. With `policy.prodRules` "off" and `neoEnv` off no policy is set (today's
 * verdicts). `recompile` is the closure `/rules` calls after each change. A compile that throws retries with the built-in rows only
 * (event `policy_compile_failed`, item `policy_unavailable`); if that throws too, `enforce` installs `emergencyPolicy` and `observe`
 * keeps none. A later good compile resolves the item. Observe-mode hits become `policy_match` events (the governor limits them to one per rule, folder and fingerprint
 * per `policy.observeEventEveryMs`).
 */
function resolvePolicyUnavailable(ledger: Ledger, now: number): void {
  try {
    for (const row of ledger.attentionRows(HOST_ATTENTION_PROJECT, "deploy")) {
      if (row.kind === "policy_unavailable" && row.resolvedAt === undefined) ledger.updateAttention(row.id, { resolvedAt: now });
    }
  } catch (e) {
    faults.report("deploy.policyResolve", e);
  }
}

export function bootPolicy(d: { cfg: DeployBootConfig; ledger: Ledger; registry: ProjectRegistry; dataDir: string; now: () => number }): { recompile(): void } {
  const failedStages = new Set<string>(); // one event per failing stage until a compile succeeds
  const recompile = (): void => {
    try {
      const policy = d.cfg.policy ?? DEFAULT_POLICY_CFG;
      const neoEnv = d.cfg.neoEnv?.enabled === true;
      if (policy.prodRules === "off" && !neoEnv) {
        setPolicy(undefined);
        return;
      }
      d.ledger.ensureBuiltinRules(
        BUILTIN_RULES.map((name) => ({ ruleKey: name, matcher: { kind: "builtin", name }, effect: BUILTIN_DEFAULT_EFFECT[name] })),
        d.now(),
      );
      const remote = d.registry.hosts().find((h) => h.ssh);
      const compileWith = (builtinOnly: boolean): CompiledPolicy => {
        const rows: PolicyRow[] = d.ledger.policyRows().filter((r) => !builtinOnly || r.origin === "builtin").map((r) => ({
          key: r.ruleKey, origin: r.origin, matcher: r.matcher as PolicyMatcher, effect: r.effect, ...(r.project ? { project: r.project } : {}),
        }));
        return compilePolicy({
          registry: d.registry, rows, cfg: policy, neoEnv,
          engineOnlyPaths: [join(d.dataDir, "deploy")], deployUser: remote?.ssh?.user ?? "neo-deploy", workRoot: d.cfg.workRoot,
        });
      };
      let compiled: CompiledPolicy | undefined;
      let stage: string | undefined;
      let failure: unknown;
      try {
        compiled = compileWith(false);
      } catch (e) {
        failure = e;
        stage = "operator_rows"; // the operator rows are the likely bad input: retry with the built-ins only
        try {
          compiled = compileWith(true);
        } catch (e2) {
          stage = "builtin_rows";
          failure = e2;
        }
      }
      if (stage !== undefined) {
        faults.report("deploy.policy", failure);
        const first = !failedStages.has(stage);
        failedStages.add(stage);
        if (first) d.ledger.recordEvent("policy_compile_failed", { data: { stage, error: errText(failure).slice(0, 200) } });
        // Enforce with nothing compiled must still refuse remote reach; observe never changes a verdict, so it keeps no policy.
        compiled ??= policy.prodRules === "enforce"
          ? emergencyPolicy({ engineOnlyPaths: [join(d.dataDir, "deploy")] })
          : undefined;
        raiseAttention(d.ledger, {
          project: HOST_ATTENTION_PROJECT, folder: "", source: "deploy", kind: "policy_unavailable", key: "policy:compile",
          title: "Prod rules could not be fully loaded", severity: "high", facts: { stage },
          detail: stage === "operator_rows"
            ? "The operator rules could not be compiled. Only the built-in rules are in force. Remove the bad rule with /rules rm."
            : "No prod rules could be compiled. " + (compiled ? "A deny-remote-reach emergency policy is in force." : "Observe mode keeps no policy."),
        }, d.now());
      } else {
        failedStages.clear();
        resolvePolicyUnavailable(d.ledger, d.now());
      }
      setPolicy(
        compiled,
        (hit, tool, folder) => d.ledger.recordEvent("policy_match", { folder, data: { rule: hit.rule, effect: hit.effect, tool, fingerprint: hit.fingerprint } }),
        { observeEveryMs: policy.observeEventEveryMs },
      );
    } catch (e) {
      faults.report("deploy.policy", e);
    }
  };
  return { recompile };
}

// ---- the audit --------------------------------------------------------------------------------------------------------

/** `/audit`: `runAudit` over the engine's own paths and config, read when the command runs. */
export function auditOf(d: { cfg: DeployBootConfig; ledger: Ledger; registry: ProjectRegistry; neoFolder: string; home?: string; uid?: number }): () => AuditCheck[] {
  return () => {
    const home = d.home ?? homedir();
    const ep = d.registry.endpoints();
    const frozenRaw = d.ledger.getMeta(FREEZE_META)?.value;
    const frozen = frozenRaw && typeof frozenRaw === "object" ? (frozenRaw as { on?: unknown }).on === true : frozenRaw === true;
    const projects = Object.keys(d.cfg.projects ?? {});
    const targets = projects.flatMap((p) => d.registry.targets(p));
    return runAudit({
      uid: d.uid ?? process.getuid?.() ?? -1,
      hosts: d.registry.hosts(),
      localEnv: d.registry.localEnv(),
      sshIdentitiesFile: join(home, ".claude", "security", "ssh-identities.json"),
      hostJsonFile: join(home, ".claude", "security", "host.json"),
      neoDotenv: join(d.neoFolder, ".env"),
      engineSecrets: d.cfg.tools?.workerEnv.engineSecrets ?? "report",
      ownsProdTarget: targets.some((t) => t.env === "prod" && t.owner === "neo"),
      prodRules: (d.cfg.policy ?? DEFAULT_POLICY_CFG).prodRules,
      frozen,
      audit: deployCfg(d.cfg).audit,
      projectFolders: [...new Set(targets.map((t) => t.folder))],
      endpoints: { names: [...ep.names.keys()], suffixes: ep.suffixes.map((s) => s.suffix) },
    });
  };
}

// ---- hosts, deploys, cards ----------------------------------------------------------------------------------------

export interface DeployBootDeps {
  cfg: DeployBootConfig;
  ledger: Ledger;
  registry: ProjectRegistry;
  hub: Pick<VerifyHub, "verifyRevision" | "freeze">;
  now: () => number;
  /** Where `known-hosts` files are written (under the engine-only deploy folder). */
  knownHostsDir: string;
  /** Telegram's card API; absent = no card is posted (the console lists the rows). */
  cardApi?: CardApi;
  chatId: () => number | undefined;
  /** True when this Telegram or console id is the admin. */
  isAdminId: (id: number) => boolean;
  /** Injected for tests; defaults are the real ssh transport, the OCI client and `fetch`. */
  run?: typeof runCommand;
  transport?: HostTransport;
  resolveImage?: (repo: string, tag: string, platform: string) => ReturnType<typeof ociResolve>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  engineUid?: number;
  timer?: (fn: () => void, ms: number) => () => void;
  prodTelemetry?: () => "never" | "redacted";
  log?: (line: string) => void;
}

export interface DeployBoot {
  runner: DeployRunnerWithIdle;
  heartbeat: HostHeartbeat;
  cards?: TelegramDeployCards;
  tools: DeployToolDeps;
  /** Heartbeat steps, in order: `hosts` (throttled to `deploy.heartbeat.everyMs`) and `deploys`. */
  steps: Array<[string, () => unknown]>;
  /** Run once after the ledger opens (review focus 2: a start-by that passed expires, never starts). Contained. */
  reconcileAtBoot(): Promise<void>;
}

const gitFor = {
  revParse(folder: string, ref: string): string | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(ref)) return undefined; // never read as an option
    return git(folder, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() || undefined;
  },
  isAncestor: (folder: string, a: string, b: string): boolean => /^[0-9a-f]{7,64}$/i.test(a) && /^[0-9a-f]{7,64}$/i.test(b) && isAncestor(folder, a, b),
  changedFiles(folder: string, a: string, b: string): string[] | undefined {
    if (!/^[0-9a-f]{7,64}$/i.test(a) || !/^[0-9a-f]{7,64}$/i.test(b)) return undefined;
    const out = git(folder, ["diff", "--name-only", "-z", a, b], undefined, 16 * 1024 * 1024);
    return out === undefined ? undefined : out.split("\0").filter(Boolean);
  },
  recent(folder: string, branch: string, limit: number): string[] | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(branch)) return undefined;
    const out = git(folder, ["rev-list", `--max-count=${Math.max(1, Math.floor(limit))}`, `refs/heads/${branch}`]);
    return out === undefined ? undefined : out.split("\n").map((l) => l.trim()).filter(Boolean);
  },
};

/**
 * Builds the transport, heartbeat, runner and cards when `deploy.enabled` is true and the registry has a remote host; otherwise
 * undefined and nothing runs. The known-hosts files are written here. A failure while building reports once and leaves deploys off.
 */
export function bootDeploy(d: DeployBootDeps): DeployBoot | undefined {
  const cfg = (): DeployCfg => deployCfg(d.cfg);
  if (!cfg().enabled) return undefined;
  const remote = d.registry.hosts().filter((h) => h.ssh);
  if (remote.length === 0) return undefined;
  try {
    writeKnownHosts(d.knownHostsDir, d.registry.hosts());
    const transport: HostTransport = d.transport ?? sshTransport({
      run: d.run ?? runCommand,
      cfg: cfg().ssh, knownHostsDir: d.knownHostsDir, engineUid: d.engineUid ?? process.getuid?.() ?? -1,
      record: (e) => { try { d.ledger.recordEvent("host_call", { data: { ...e } }); } catch { /* the trail is best effort */ } },
    });
    const env = d.env ?? process.env;
    const ociDeps = (): OciDeps => ({
      fetch: d.fetch ?? fetch, cfg: cfg().oci,
      credentials: (registry) => {
        const a = cfg().imageAuth[registry];
        const username = a ? env[a.usernameEnv] : undefined;
        const token = a ? env[a.tokenEnv] : undefined;
        return username && token ? { username, token } : undefined;
      },
    });
    const resolveImage = d.resolveImage ?? ((repo: string, tag: string, platform: string) => ociResolve(repo, tag, platform, ociDeps()));
    const raise = (draft: AttentionDraft): void => {
      try { raiseAttention(d.ledger, draft, d.now()); } catch (e) { faults.report("deploy.raise", e); }
    };
    const heartbeat = createHostHeartbeat({
      registry: d.registry, transport, ledger: d.ledger, cfg, now: d.now,
      issuedLogOps: (host, since) => {
        const ops = new Set<string>();
        for (const e of d.ledger.eventsInWindow({ kinds: ["host_call"], since, until: d.now() + 1, limit: 5000 })) {
          const x = e.data as { host?: unknown; verb?: unknown; opId?: unknown } | undefined;
          if (x?.host === host && x.verb === "logs" && typeof x.opId === "string") ops.add(x.opId);
        }
        return ops;
      },
      liveBelief: (project, envName) => {
        const v = d.ledger.getMeta(`deploy-live:${project}:${envName}`)?.value as { digests?: unknown } | undefined;
        if (!v || typeof v.digests !== "object" || v.digests === null) return undefined;
        const out: Record<string, string> = {};
        for (const [k, x] of Object.entries(v.digests)) if (typeof x === "string") out[k] = x;
        return out;
      },
      activeDeploy: (project, envName) => d.ledger.activeDeploy(project, envName as never) !== undefined,
      raise,
      reconcile: (scope, drafts) => reconcileKinds(d.ledger, scope, drafts, d.now()),
    });
    const cards: TelegramDeployCards | undefined = d.cardApi
      ? createDeployCards({ api: d.cardApi, chatId: d.chatId, ledger: d.ledger, now: d.now })
      : undefined;
    const noCards: DeployCards = { post: async () => undefined, edit: async () => {} };
    const timeoutMs = cfg().oci.timeoutMs;
    const runner = createDeployRunner({
      ledger: d.ledger, registry: d.registry, transport, resolveImage, hub: d.hub, git: gitFor, cards: cards ?? noCards, cfg,
      policyHash: (folder) => {
        const head = gitFor.revParse(folder, "HEAD");
        if (!head || !d.cfg.verify) return undefined;
        const r = resolvePolicy(folder, head, realPolicyGit, d.cfg.verify);
        return r.kind === "ok" ? r.hash : undefined;
      },
      // No claim-to-file mapping exists in the ledger yet: every migration file is "unknown", which counts as forward-only.
      claimsFor: () => [],
      migrationGlobs: () => ["**/migrations/**", "**/migrate/**", "**/*.sql"],
      isAdmin: (a) => {
        const m = /^(?:chat:)?(\d{1,15})$/.exec(a.by);
        return m !== null && d.isAdminId(Number(m[1]));
      },
      projects: () => Object.keys(d.cfg.projects ?? {}).filter((p) => d.registry.targets(p).length > 0),
      now: d.now, raise,
      probePublic: async (url) => ({ ok: (await probeHealth({ url, timeoutMs, now: d.now(), ...(d.fetch ? { fetch: d.fetch as never } : {}) })).ok }),
      fetchVersion: (t) => (t.deployedVersionUrl
        ? fetchDeployedSha({ url: t.deployedVersionUrl, ...(t.deployedVersionPath ? { path: t.deployedVersionPath } : {}), timeoutMs, ...(d.fetch ? { fetch: d.fetch as never } : {}) })
        : Promise.resolve(undefined)),
      timer: d.timer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); }),
    });
    let lastBeat = 0;
    const steps: Array<[string, () => unknown]> = [
      ["hosts", () => {
        const now = d.now();
        if (lastBeat !== 0 && now - lastBeat < cfg().heartbeat.everyMs) return;
        lastBeat = now;
        return heartbeat.tick();
      }],
      ["deploys", () => runner.tick()],
    ];
    return {
      runner, heartbeat, ...(cards ? { cards } : {}), steps,
      tools: {
        runner, registry: d.registry, transport, cfg, now: d.now,
        ...(d.prodTelemetry ? { prodTelemetry: d.prodTelemetry } : {}),
      },
      async reconcileAtBoot() {
        try { await runner.reconcileAtBoot(); } catch (e) { faults.report("deploy.reconcileAtBoot", e); }
      },
    };
  } catch (e) {
    faults.report("deploy.boot", e);
    (d.log ?? console.warn)(`  deploy    -> NOT started: ${errText(e)}`);
    return undefined;
  }
}

/** What the surfaces get: commands, the `/rules` hook, `/audit`, the attention taps and the registry's targets. */
export function frontendDepsOf(d: { deploy?: DeployBoot; rulesChanged: () => void; audit: () => AuditCheck[]; registry: ProjectRegistry }): DeployFrontendDeps {
  return {
    ...(d.deploy ? { commands: { runner: d.deploy.runner, heartbeat: d.deploy.heartbeat }, attention: { adopt: (p, e, by) => d.deploy!.runner.adopt(p, e as never, by), acknowledge: (h, by) => d.deploy!.heartbeat.acknowledge(h, by) } } : {}),
    rulesChanged: d.rulesChanged,
    audit: d.audit,
    targets: (project) => d.registry.targets(project),
  };
}
