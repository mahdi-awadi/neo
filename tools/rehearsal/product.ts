// An offline planning contract over the operator's registry and accepted catalogue (ADRs 0095, 0103).
// No actor gets a credential or deploy capability. Test commands are descriptive and never executed here.
import { createHash } from "node:crypto";
import { canonicalJson } from "../../src/engine/deploy-manifest";
import { ENVIRONMENTS, type Environment } from "../../src/engine/deploy-types";
import type { ProjectRegistry } from "../../src/engine/project-registry";

export interface Product {
  name: string;
  repositories: Array<{
    project: string;
    dependencies: Record<string, string>;
    test: string[];
    resources: string[];
    targets: Partial<Record<Environment, { identity: string; data: string }>>;
  }>;
}

export function productReview(registry: ProjectRegistry, product: Product): string {
  const targets = product.repositories.flatMap(r => registry.targets(r.project));
  const hosts = targets.map(t => registry.host(t.host));
  return createHash("sha256").update(canonicalJson({ product, targets, hosts, catalogue: registry.graph().stamp() })).digest("hex");
}

/** Require a complete mapping. Neither a missing consumer nor a shared identity may narrow the review. */
function mapped(registry: ProjectRegistry, product: Product) {
  const graph = registry.graph();
  if (!product.name.trim() || graph.problems().length || registry.problems().length) return;
  const byProject = new Map(product.repositories.map(r => [r.project, r]));
  if (!byProject.size || byProject.size !== product.repositories.length) return;
  if (graph.projects().some(p => graph.entry(p)?.entry.system === product.name && !byProject.has(p))) return;
  const seen = new Set<string>();
  function claim(kind: string, value: string) {
    if (!value?.trim() || value !== value.trim()) return false;
    const id = kind + "/" + value.toLowerCase();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }
  for (const repo of byProject.values()) {
    const accepted = graph.entry(repo.project);
    if (!accepted || accepted.entry.system !== product.name || !claim("folder", accepted.folder)) return;
    if (!repo.test[0]?.trim() || !repo.resources.every(r => claim("resource", r))) return;
    if (Object.keys(repo.dependencies).length !== accepted.entry.consumes.length ||
      accepted.entry.consumes.some(a => !Object.hasOwn(repo.dependencies, a) || !repo.dependencies[a]?.trim())) return;
    for (const env of ENVIRONMENTS) {
      const target = registry.target(repo.project, env);
      const scope = repo.targets[env];
      if (!target || target.folder !== accepted.folder || registry.host(target.host)?.env !== env) return;
      if (!scope || !claim("identity", scope.identity) || !claim("data", scope.data)) return;
    }
  }
  return byProject;
}

export function productImpact(registry: ProjectRegistry, product: Product, api: string, version: string) {
  const repos = mapped(registry, product);
  const graph = registry.graph();
  const provider = graph.providerOf(api);
  if (!repos || !provider || !repos.has(provider.project) || !version.trim()) return;
  const clients = graph.consumersOf(api);
  if (clients.some(project => !repos.has(project))) return;
  const consumers = clients.map(project => ({ project, from: repos.get(project)!.dependencies[api]! }));
  return { provider: provider.project, api, version, consumers };
}

export function productTarget(registry: ProjectRegistry, product: Product, project: string, actor: string,
  env: Environment = "dev", reviewed?: string) {
  const target = registry.target(project, env);
  const scope = mapped(registry, product)?.get(project)?.targets[env];
  if (!target || !scope || scope.identity !== actor) return;
  if (env !== "dev" && reviewed !== productReview(registry, product)) return;
  return { project, env, host: target.host, identity: scope.identity, data: scope.data };
}
