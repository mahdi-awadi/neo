// Synthetic shop only. Nothing reads operator settings, resolves a host or runs a command.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogEntry } from "../../src/engine/catalog";
import type { RegistryCfg } from "../../src/engine/deploy-cfg";
import { ENVIRONMENTS } from "../../src/engine/deploy-types";
import type { AcceptedCatalog } from "../../src/engine/project-graph";
import { createProjectRegistry } from "../../src/engine/project-registry";
import type { Product } from "../../tools/rehearsal/product";

export function writeProof(name: string, result: unknown) {
  const dir = process.env.NEO_REHEARSAL_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(result, null, 2) + "\n");
}

export function shopFixture(problem?: "cycle" | "ambiguous" | "missing" | "sharedIdentity" | "sharedData" | "unmapped") {
  const workRoot = "/fixture";
  const config: RegistryCfg = { hosts: {}, projects: {} };
  const entries: AcceptedCatalog[] = [];
  const product: Product = { name: "shop", repositories: [] };
  for (const env of ENVIRONMENTS) {
    config.hosts[env] = {
      env, local: env === "dev", addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
      // Inert shape required by the registry. These names and placeholders are never opened.
      ssh: { address: `${env}.invalid`, port: 22, user: "fixture", key: `/fixture/.ssh/${env}`, hostKey: "ssh-ed25519 AAAA" },
    };
  }
  const repo = (project: string, type: CatalogEntry["type"], consumes: string[]) => {
    const provides: CatalogEntry["provides"] = project !== "shop" ? [] : ["shop-api", "receipts"].map(name => ({
      name, type: "openapi", lifecycle: "production", contract: `${name}.yaml`,
    }));
    const entry: CatalogEntry = { v: 1, name: project, system: product.name, type, lifecycle: "production", consumes, provides, dependsOn: [] };
    entries.push({ project, acceptedAt: 1, folder: join(workRoot, project), hash: `hash-${project}`, entry });
    config.projects[project] = { environments: Object.fromEntries(ENVIRONMENTS.map(env => [env, {
      host: env, owner: "external", domains: [], imageTag: "{sha}", identity: "label", deployedVersionPath: "version", prodConfigGlobs: [],
    }])) };
    product.repositories.push({
      project, resources: [`${project}-store`], test: [project === "shop" ? "contract-diff.sh" : "contract-uses.sh"],
      dependencies: Object.fromEntries(consumes.map(api => [api, "1"])),
      targets: Object.fromEntries(ENVIRONMENTS.map(env => [env, { identity: `${project}-${env}`, data: `${project}-${env}-db` }])),
    });
  };
  repo("shop", "service", []);
  repo("shop-web", "website", ["shop-api", "receipts"]);
  repo("shop-android", "app", ["shop-api"]);
  repo("shop-ios", "app", ["shop-api"]);
  const targets = product.repositories[0]!.targets;
  if (problem === "cycle") entries[0]!.entry.dependsOn = [{ kind: "component", name: "shop-ios" }];
  if (problem === "ambiguous") entries[1]!.folder = entries[0]!.folder;
  if (problem === "missing") delete config.projects.shop!.environments!.prod;
  if (problem === "sharedIdentity") targets.prod!.identity = targets.dev!.identity;
  if (problem === "sharedData") targets.prod!.data = targets.staging!.data;
  if (problem === "unmapped") product.repositories.pop();
  const registry = createProjectRegistry(config, {
    workRoot, isSecretPath: path => path.startsWith("/fixture/.ssh/"), catalogs: () => entries, projectExists: () => false,
  });
  return { registry, product };
}
