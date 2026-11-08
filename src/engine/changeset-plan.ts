// W6 change-set planner (ADR-0103, spec 5.2, 5.3, 8). Pure: every file-system or ledger fact comes in through
// PlanCtx, so the whole validation chain is testable and fails closed. The caller never gives an order: `legOrder`
// derives it from the roles. A refusal lists every problem it found; nothing here writes a row.
import { createHash } from "node:crypto";
import type { AcceptanceItem } from "./acceptance";
import type { ApiEntry } from "./catalog";
import type { ChangesetsCfg } from "./changeset-cfg";
import { FINAL_CHANGESET_STATES, type ChangesetKind, type ChangesetPlan, type ChangesetState, type LegRole,
  type PlannedLeg } from "./changeset-types";
import { canonicalJson } from "./deploy-manifest";
import { ENVIRONMENTS, type Environment } from "./deploy-types";
import { isOrderSize, type OrderSize } from "./order-size";
import type { WorkKind } from "./verdict";

export interface CreateRequest {
  title: string; kind: ChangesetKind; apis: string[]; envs?: Environment[];
  legs: Array<{ project: string; role: LegRole; task: string; size?: OrderSize; workKind?: WorkKind; touches?: string[];
    acceptance?: unknown }>;
}
export interface ContractCheckShape { side?: "provider" | "consumer"; apis?: string[] }
/** The slice of the project graph (spec 3.2) the planner reads. */
export interface PlanGraph {
  entry(project: string): { hash: string; entry: { provides: ApiEntry[] } } | undefined;
  projects(): readonly string[];
  providerOf(api: string): { project: string; api: ApiEntry } | undefined;
  consumersOf(api: string): readonly string[];
}
export interface PlanCtx {
  graph: PlanGraph; registry: { targets(project: string): readonly { env: Environment }[] }; cfg: ChangesetsCfg;
  /** `repo`: realpath of the git common directory. */
  resolve(project: string): { folder: string; repo: string } | undefined;
  policy(folder: string): { hash: string; contract: ContractCheckShape[] } | undefined;
  realPath(folder: string, rel: string): string | undefined;
  openOn(apis: string[]): Array<{ id: number; kind: ChangesetKind; state: ChangesetState; planHash: string; provider: string }>;
  acceptance(project: string, raw: unknown): { ok: true; items: AcceptanceItem[] } | { ok: false; problems: string[] };
}
export type PlanResult =
  | { ok: true; plan: ChangesetPlan; hash: string; existing?: number; supersedes: number[] }
  | { ok: false; problems: string[] };

const PROVIDER_SIDE: readonly LegRole[] = ["provider", "expand", "contract"];
const KINDS: readonly WorkKind[] = ["feature", "bug", "chore", "ui", "migration", "contract"];
const GLOB_RE = /[*?[\]{}]/;

/** `provider` and `expand` are step 1; consumers step 2, after the step 1 leg; `contract` step 3, after every consumer. */
export function legOrder(roles: Array<{ key: string; role: LegRole }>): Map<string, { seq: 1 | 2 | 3; after: string[] }> {
  const first = roles.filter((r) => r.role === "provider" || r.role === "expand").map((r) => r.key).sort();
  const consumers = roles.filter((r) => r.role === "consumer").map((r) => r.key).sort();
  const out = new Map<string, { seq: 1 | 2 | 3; after: string[] }>();
  for (const r of roles) {
    if (r.role === "provider" || r.role === "expand") out.set(r.key, { seq: 1, after: [] });
    else if (r.role === "consumer") out.set(r.key, { seq: 2, after: first });
    else out.set(r.key, { seq: 3, after: consumers });
  }
  return out;
}

function upstream(key: string, legs: readonly Pick<PlannedLeg, "key" | "after">[]): Set<string> {
  const by = new Map(legs.map((l) => [l.key, l.after]));
  const seen = new Set<string>(); const stack = [...(by.get(key) ?? [])];
  while (stack.length) { const k = stack.pop() as string; if (seen.has(k)) continue; seen.add(k); stack.push(...(by.get(k) ?? [])); }
  return seen;
}
/** Two different legs, neither upstream of the other. */
export function unordered(a: string, b: string, plan: { legs: readonly Pick<PlannedLeg, "key" | "after">[] }): boolean {
  if (a === b) return false;
  return !upstream(a, plan.legs).has(b) && !upstream(b, plan.legs).has(a);
}

const legKey = (role: LegRole, project: string): string => (role === "consumer" ? `consumer:${project}` : role);
const covers = (c: ContractCheckShape, api: string): boolean => !c.apis || c.apis.length === 0 || c.apis.includes(api);
const unsafeRel = (p: string): boolean => p.startsWith("/") || p.includes("\0") || p.split(/[\\/]/).includes("..");

export function planChangeset(r: CreateRequest, c: PlanCtx): PlanResult {
  const problems: string[] = [];
  const bad = (m: string): void => { if (!problems.includes(m)) problems.push(m); };
  if (!c.cfg.enabled) return { ok: false, problems: ["change-sets are switched off"] };

  // 2. shape
  if (r.legs.length < 2) bad("a change-set needs at least 2 legs");
  if (r.legs.length > c.cfg.maxLegs) bad(`a change-set has at most ${c.cfg.maxLegs} legs`);
  if (!r.title.trim()) bad("the change-set needs a title");
  if (r.apis.length === 0) bad("name at least one API");
  for (const l of r.legs) if (l.task.length === 0 || l.task.length > c.cfg.legBriefMaxChars)
    bad(`the task of the ${l.role} leg for ${l.project} must be 1 to ${c.cfg.legBriefMaxChars} characters`);

  // 3. APIs
  const apis = [...new Set(r.apis)].sort();
  const known = [...new Set(c.graph.projects().flatMap((p) => c.graph.entry(p)?.entry.provides.map((a) => a.name) ?? []))].sort();
  const unknown = apis.filter((a) => !c.graph.providerOf(a));
  if (unknown.length) bad(`unknown or ambiguous API ${unknown.join(", ")}; known APIs: ${known.join(", ") || "none"}`);
  const providers = new Set(apis.map((a) => c.graph.providerOf(a)?.project).filter((p): p is string => !!p));
  if (providers.size > 1) bad(`the APIs have different providers (${[...providers].sort().join(", ")}); use one change-set per provider`);
  const provider = providers.size === 1 ? [...providers][0] : "";

  // 4. roles
  const count = (role: LegRole): number => r.legs.filter((l) => l.role === role).length;
  const providerFirstMsg = "a breaking change needs an expand leg first (serve the old and the new contract together), then the consumers, then the contract leg";
  if (r.kind === "additive") {
    if (count("provider") !== 1) bad("an additive change-set needs exactly one provider leg");
    if (count("expand") || count("contract")) bad("an additive change-set has no expand or contract leg");
  } else {
    if (count("provider")) bad(providerFirstMsg);
    if (count("expand") !== 1) bad(count("expand") === 0 ? providerFirstMsg : "a breaking change-set needs exactly one expand leg");
    if (count("contract") !== 1) bad("a breaking change-set needs exactly one contract leg");
  }
  if (count("consumer") < 1) bad("a change-set needs at least one consumer leg");
  for (const l of r.legs) if (PROVIDER_SIDE.includes(l.role) && provider && l.project !== provider)
    bad(`the ${l.role} leg must be in ${provider}, the project that provides the API`);

  // 5. consumers
  const seenConsumers = new Set<string>();
  const consumesOf = (p: string): string[] => apis.filter((a) => c.graph.consumersOf(a).includes(p));
  for (const l of r.legs.filter((x) => x.role === "consumer")) {
    if (seenConsumers.has(l.project)) bad(`${l.project} has more than one consumer leg`);
    seenConsumers.add(l.project);
    if (apis.length && !unknown.length && consumesOf(l.project).length === 0) bad(`${l.project} does not consume ${apis.join(", ")}`);
  }
  if (r.kind === "breaking" && !unknown.length) {
    for (const a of apis) for (const p of c.graph.consumersOf(a))
      if (!seenConsumers.has(p)) bad(`add a consumer leg for ${p}: it consumes ${a}`);
  }

  // 6. projects
  const resolved = new Map<string, { folder: string; repo: string; policy: { hash: string; contract: ContractCheckShape[] } }>();
  for (const l of r.legs) {
    if (resolved.has(l.project)) continue;
    const res = c.resolve(l.project);
    if (!res) { bad(`${l.project} is not a git repository under the work root`); continue; }
    const pol = c.policy(res.folder);
    if (!pol) { bad(`${l.project} has no accepted verification policy (see docs/changesets.md)`); continue; }
    resolved.set(l.project, { ...res, policy: pol });
  }
  for (const l of r.legs) {
    const res = resolved.get(l.project); if (!res) continue;
    const side = PROVIDER_SIDE.includes(l.role) ? "provider" : "consumer";
    const need = side === "provider" ? apis : consumesOf(l.project);
    const checks = res.policy.contract.filter((x) => x.side === side);
    for (const a of need) if (!checks.some((x) => covers(x, a)))
      bad(`${l.project} has no ${side}-side contract check for ${a}; add one to .neo/checks.json (see docs/changesets.md)`);
  }

  // 10 + 11. sizes, kinds, acceptance; the order comes from the roles only
  const planned: PlannedLeg[] = [];
  const order = legOrder(r.legs.map((l) => ({ key: legKey(l.role, l.project), role: l.role })));
  for (const l of r.legs) {
    const wk = l.workKind ?? (PROVIDER_SIDE.includes(l.role) ? "contract" : "feature");
    if (!KINDS.includes(wk)) { bad(`the work kind "${wk}" cannot change code; a leg must be able to change code`); continue; }
    if (l.size !== undefined && !isOrderSize(l.size)) { bad(`unknown size "${String(l.size)}"`); continue; }
    let items: AcceptanceItem[] = [];
    if (l.acceptance !== undefined) {
      const a = c.acceptance(l.project, l.acceptance);
      if (a.ok) items = a.items; else for (const p of a.problems) bad(`acceptance for ${l.project}: ${p}`);
    }
    const touches = [...new Set(l.touches ?? [])].sort();
    for (const t of touches) if (unsafeRel(t)) bad(`${l.project}: touches path "${t}" must be relative and stay inside the repository`);
    const key = legKey(l.role, l.project); const o = order.get(key);
    if (!o) continue;
    planned.push({ key, seq: o.seq, project: l.project, folder: resolved.get(l.project)?.folder ?? "", role: l.role, after: o.after,
      task: l.task, size: l.size ?? c.cfg.defaultSize, workKind: wk, touches, acceptance: items });
  }
  planned.sort((a, b) => a.seq - b.seq || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // 7. impossible splits (spec 8)
  const shell = { legs: planned };
  for (let i = 0; i < planned.length; i++) for (let j = i + 1; j < planned.length; j++) {
    const a = planned[i], b = planned[j];
    if (!unordered(a.key, b.key, shell)) continue;
    const ra = resolved.get(a.project), rb = resolved.get(b.project);
    if (ra && rb && ra.repo === rb.repo)
      bad(`${a.project} and ${b.project} are in one repository (one working tree): they cannot be separate legs. Make them one leg.`);
    for (const f of sharedFiles(a, b, c)) bad(`${a.project} and ${b.project} both change ${f}: they cannot run side by side. Make them one leg.`);
  }

  // 8. environments
  let envs: Environment[];
  if (r.envs !== undefined) {
    if (r.envs.length === 0 || new Set(r.envs).size !== r.envs.length || r.envs.some((e) => !ENVIRONMENTS.includes(e)))
      bad("target environments must be unique and each one of dev, staging, prod");
    envs = ENVIRONMENTS.filter((e) => r.envs?.includes(e));
  } else {
    const have = provider ? c.registry.targets(provider).map((t) => t.env) : [];
    envs = have.length ? ENVIRONMENTS.filter((e) => have.includes(e)) : ["prod"];
  }

  // catalogue and policy hashes
  const catalog: Record<string, string> = {}; const policies: Record<string, string> = {};
  for (const p of [...new Set([...(provider ? [provider] : []), ...planned.map((l) => l.project)])].sort()) {
    const e = c.graph.entry(p);
    if (!e) bad(`${p} has no accepted catalogue entry`); else catalog[p] = e.hash;
    const pol = resolved.get(p)?.policy; if (pol) policies[p] = pol.hash;
  }

  // 9 + 12. concurrency, the open proposal
  const open = apis.length ? c.openOn(apis).filter((o) => !FINAL_CHANGESET_STATES.includes(o.state)) : [];
  for (const o of open.filter((x) => x.state !== "proposed" && (x.kind === "breaking" || r.kind === "breaking")))
    bad(`change-set cs-${o.id} is already open on these APIs (${o.state}); wait for it to finish`);

  if (problems.length) return { ok: false, problems };
  const plan: ChangesetPlan = { v: 1, title: r.title.trim(), kind: r.kind, provider, apis, envs, legs: planned, catalog, policies };
  const hash = createHash("sha256").update(canonicalJson(plan)).digest("hex");
  const proposed = open.filter((o) => o.state === "proposed");
  const same = proposed.find((o) => o.planHash === hash);
  return { ok: true, plan, hash, ...(same ? { existing: same.id } : {}),
    supersedes: same ? [] : proposed.filter((o) => o.provider === provider).map((o) => o.id).sort((x, y) => x - y) };
}

/** Real files two unordered legs both touch: equal real paths, or a glob matching the other leg's literal path (as text). */
function sharedFiles(a: PlannedLeg, b: PlannedLeg, c: PlanCtx): string[] {
  const found = new Set<string>();
  const lit = (l: PlannedLeg): Array<{ rel: string; real?: string }> =>
    l.touches.filter((t) => !GLOB_RE.test(t) && !unsafeRel(t)).map((rel) => ({ rel, real: c.realPath(l.folder, rel) }));
  const la = lit(a), lb = lit(b);
  for (const x of la) for (const y of lb) if (x.real !== undefined && x.real === y.real) found.add(x.real);
  const globs = (l: PlannedLeg): string[] => l.touches.filter((t) => GLOB_RE.test(t) && !unsafeRel(t));
  for (const [g, others] of [[globs(a), lb], [globs(b), la]] as const)
    for (const pat of g) { const glob = new Bun.Glob(pat); for (const o of others) if (glob.match(o.rel)) found.add(o.rel); }
  return [...found].sort();
}
