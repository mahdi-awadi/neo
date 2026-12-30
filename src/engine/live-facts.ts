// W6 live facts (ADR-0103, spec 3.7, 5.7): what runs where. Picks one source of "live" per (leg, environment), asks
// whether the shown commit contains the leg's commit, and holds the shared live-version reader the incident tick and
// `what_changed` also use. Fail closed: a missing fact, a git error or a throw is `unknown`, never `live`.
import type { Ledger } from "./ledger";
import type { ProjectRegistry } from "./project-registry";
import type { ComponentType } from "./catalog";
import type { Environment } from "./deploy-types";
import type { LiveFact, LiveSource } from "./changeset-types";
import { readLive } from "./deploy-runner";
import { createGitRead, git, gitRun, hasCommit, type GitRunWithStatus } from "./git-read";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ENVS: readonly Environment[] = ["dev", "staging", "prod"];

/** A project's version in an environment, from W5's facts: the environment's version probe, else the legacy env-less
 *  probe when the project has no per-environment probe rows (a dev deploy never marks a prod leg live). Without `env`,
 *  the legacy key only. A probe with an error or no sha is not a fact. */
export function deployedVersion(ledger: Pick<Ledger, "getMeta">, project: string, env?: Environment): { sha: string; at: number } | undefined {
  let v: unknown;
  if (env === undefined) v = ledger.getMeta(`deploy:${project}`)?.value;
  else {
    v = ledger.getMeta(`deploy:${project}:${env}`)?.value;
    if (v === undefined && !ENVS.some((e) => ledger.getMeta(`deploy:${project}:${e}`))) v = ledger.getMeta(`deploy:${project}`)?.value;
  }
  if (!isRec(v) || v.error || typeof v.sha !== "string" || !v.sha) return undefined;
  return { sha: v.sha, at: typeof v.at === "number" ? v.at : 0 };
}

/** The engine's own record of the live images. An adopted version has no known commit, so it shows nothing. */
export function liveBelief(ledger: Pick<Ledger, "getMeta">, project: string, env: Environment): { sha: string; at: number } | undefined {
  const b = readLive(ledger, project, env);
  return b && b.sha ? { sha: b.sha, at: b.at } : undefined;
}

/** The one source of "live" for (project, env), in the order of spec 5.7. */
export function liveSourceFor(project: string, env: Environment, i: {
  registry: Pick<ProjectRegistry, "target" | "targets">; type?: ComponentType; hasRemote: boolean; legacyProbe: boolean;
}): LiveSource {
  if (i.type === "library") return "release";
  if (i.type === "app") return "confirm";
  const t = i.registry.target(project, env);
  if (t) return t.owner === "neo" ? "belief" : t.deployedVersionUrl ? "probe" : "confirm";
  if (i.registry.targets(project).length > 0) return "none";
  if (i.legacyProbe) return "probe";
  return i.hasRemote ? "remote" : "confirm";
}

export interface LiveDeps {
  ledger: Pick<Ledger, "getMeta">;
  git: {
    isAncestor(folder: string, a: string, b: string): boolean | undefined; // undefined: git could not say
    hasObject(folder: string, sha: string): boolean; // must resolve to a local commit
    fetch(folder: string): Promise<boolean>;
    remoteTip(folder: string, branch: string): string | undefined;
    releaseTags(folder: string): Promise<Array<{ tag: string; sha: string }> | undefined>;
  };
  mergeShaOf(orderId: string): string | undefined; // W3: the merged PR linked to the leg's order
  confirmation(legId: number, env: Environment): { by: string; ref: string; at: number } | undefined;
}

/** The real git behind LiveDeps.git (git-read helpers; `fetch` never merges, ADR-0081). */
export function createLiveGit(o: { timeoutMs: number; remote?: string } = { timeoutMs: 15_000 }, run: GitRunWithStatus = gitRun): LiveDeps["git"] {
  const read = createGitRead({ timeoutMs: o.timeoutMs });
  const remote = o.remote ?? "origin";
  return {
    isAncestor(f, a, b) {
      // Git resolves both commits in this read. Only exit 1 is a definite
      // negative. Missing objects, a timeout and a killed process are unknown.
      const { status } = run(f, ["merge-base", "--is-ancestor", "--", a, b]);
      return status === 0 ? true : status === 1 ? false : undefined;
    },
    hasObject: (f, s) => hasCommit(f, s),
    fetch: async (f) => (await read.git(f, ["fetch", "--no-tags", remote])).ok,
    remoteTip: (f, branch) =>
      git(f, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}^{commit}`])?.trim() || undefined,
    releaseTags: async (f) => {
      const r = await read.git(f, ["ls-remote", "--tags", remote]);
      if (!r.ok) return undefined;
      const tags = new Map<string, string>();
      for (const line of r.out.split("\n")) {
        const m = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
        if (m) { if (m[3] || !tags.has(m[2]!)) tags.set(m[2]!, m[1]!); } // the peeled line names the commit
      }
      return [...tags].map(([tag, sha]) => ({ tag, sha }));
    },
  };
}

/** Is the leg's commit `head` contained in the shown commit `shown`? By ancestry, or by the merge commit of the merged PR
 *  W3 linked to the leg's order (a squash merge). An unknown shown commit is fetched once, then asked again.
 *  undefined: git could not say. */
async function contains(folder: string, head: string, shown: string, orderId: string | undefined, d: LiveDeps, once: { fetched: boolean }): Promise<boolean | undefined> {
  if (!d.git.hasObject(folder, shown)) {
    if (!once.fetched) { once.fetched = true; await d.git.fetch(folder); }
    if (!d.git.hasObject(folder, shown)) return undefined;
  }
  // The full ID names the same commit just verified in this folder. Never
  // infer containment from a prefix, a moving ref or a previous observation.
  if (head === shown && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(shown)) return true;
  let unsure = false;
  const heads = [head];
  const merge = orderId ? d.mergeShaOf(orderId) : undefined;
  if (merge) heads.push(merge);
  for (const h of heads) {
    const r = d.git.isAncestor(folder, h, shown);
    if (r === true) return true;
    if (r === undefined) unsure = true;
  }
  return unsure ? undefined : false;
}

/** Is the leg live in `env`? Never throws: any failure is `unknown`. */
export async function legLive(i: {
  legId: number; project: string; folder: string; head: string; orderId?: string; env: Environment; source: LiveSource; base?: string;
}, d: LiveDeps): Promise<LiveFact> {
  const out = (state: LiveFact["state"], extra: Partial<LiveFact> = {}): LiveFact => ({ env: i.env, source: i.source, state, ...extra });
  const once = { fetched: false };
  const shows = async (v: { sha: string; at?: number } | undefined): Promise<LiveFact> => {
    if (!v) return out("unknown");
    const c = await contains(i.folder, i.head, v.sha, i.orderId, d, once);
    const shown = { sha: v.sha, ...(v.at !== undefined ? { at: v.at } : {}) };
    return out(c === true ? "live" : c === false ? "not_live" : "unknown", shown);
  };
  try {
    switch (i.source) {
      case "none": return out("not_applicable");
      case "belief": return await shows(liveBelief(d.ledger, i.project, i.env) ?? deployedVersion(d.ledger, i.project, i.env));
      case "probe": return await shows(deployedVersion(d.ledger, i.project, i.env));
      case "remote": {
        const tip = i.base ? d.git.remoteTip(i.folder, i.base) : undefined;
        return await shows(tip ? { sha: tip } : undefined);
      }
      case "release": {
        const tags = await d.git.releaseTags(i.folder);
        if (!tags) return out("unknown");
        let unsure = false;
        for (const t of tags) {
          const c = await contains(i.folder, i.head, t.sha, i.orderId, d, once);
          if (c === true) return out("live", { sha: t.sha, ref: t.tag });
          if (c === undefined) unsure = true;
        }
        return out(unsure ? "unknown" : "not_live");
      }
      case "confirm": {
        const c = d.confirmation(i.legId, i.env);
        return c ? out("live", { by: c.by, ref: c.ref, at: c.at }) : out("not_live");
      }
    }
  } catch {
    return out("unknown");
  }
}
