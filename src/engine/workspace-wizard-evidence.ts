import { createEngineWorkspaceFiles, workspaceSha256, type WorkspaceFiles } from "./main-workspace-file-access";
import type { Ledger } from "./ledger";
import type { ProjectRegistry } from "./project-registry";
import type { ProjectHealth } from "./project-view";
import { findSecret } from "./secret-patterns";
import { DEFAULT_CATALOG_CFG } from "./changeset-cfg";
import { CHECKS_PATH } from "./verify-policy";
import type { PortfolioScope } from "./workspace-portfolio";
import type { WizardFact, WizardFlow } from "./workspace-wizard-types";
import { readWizard, readWizardIndex, wizardDigest, type WizardEvidence } from "./workspace-wizard-store";

export const WIZARD_FILE_BYTES = 65_536;
const maxManifestBytes = 32_768;
const docMarkers = ["README.md", "docs/PRD.md", "docs/architecture.md", "docs/runbook.md"] as const;
const jsonObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const id = (value: string) => /^[\w.-]{1,100}$/.test(value) && !findSecret(value);
const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const sha = (value?: string) => value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : undefined;

function optional<T>(reader: () => T): { status: "observed"; data: T } | { status: "missing" | "unknown" } {
  try { return { status: "observed", data: reader() }; }
  catch (error) { return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown" }; }
}

/** Read no git config, object data, scripts, remotes, hooks, worktree pointers or commit messages. */
export function wizardHead(files: WorkspaceFiles) {
  const head = optional(() => decode(files.gitMetadata("HEAD", 1024)).trim());
  if (head.status !== "observed") return { status: "unknown" } as const;
  const detached = sha(head.data);
  if (detached) return { status: "observed", revision: detached } as const;
  const ref = /^ref: (refs\/heads\/[A-Za-z0-9._/-]{1,250})$/.exec(head.data)?.[1];
  if (!ref || ref.includes("..") || ref.endsWith(".") ||
      ref.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock")))
    return { status: "unknown" } as const;
  const loose = optional(() => decode(files.gitMetadata(ref, 1024)).trim());
  if (loose.status !== "missing") {
    const revision = loose.status === "observed" ? sha(loose.data) : undefined;
    return { status: revision ? "observed" : "unknown", revision, refHash: workspaceSha256(ref) } as const;
  }
  const packed = optional(() => decode(files.gitMetadata("packed-refs", WIZARD_FILE_BYTES)));
  const line = packed.status === "observed" && packed.data.split("\n").find(line => line.endsWith(" " + ref));
  const revision = line ? sha(line.split(" ", 1)[0]) : undefined;
  return { status: revision ? "observed" : packed.status === "unknown" || line ? "unknown" : "missing", revision, refHash: workspaceSha256(ref) } as const;
}

export function inspectWizard(
  ledger: Ledger, registry: ProjectRegistry, project: string, flow: WizardFlow, scope?: PortfolioScope, health?: ProjectHealth, ignoreWrites: ReadonlySet<string> = new Set(),
): WizardEvidence {
  const defaults: WizardEvidence["defaults"] = {};
  const facts: WizardFact[] = [];
  if (!scope) return { facts, defaults, fingerprint: wizardDigest([project, flow]) };

  const files = createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES);
  const manifest = optional(() => {
    const bytes = files.readBytes("package.json", maxManifestBytes);
    const parsed = jsonObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!parsed) throw new Error("Invalid manifest");
    const dependencies = [parsed.dependencies, parsed.devDependencies].flatMap(group => Object.keys(jsonObject(group) ?? {}));
    return { dependencies: new Set(dependencies), hash: workspaceSha256(bytes) };
  });
  const generated = readWizardIndex(ledger).find(row => row.binding?.scope.stamp === scope.stamp && row.planId &&
    (row.flow === "new" || row.flow === "import"));
  const archived = generated && readWizard(ledger, generated.id);
  const knownDocs = [...docMarkers, ...archived?.preview?.artifacts.filter(a => ["prd", "adr", "runbook", "diagram"].includes(a.kind))
    .map(a => a.path) ?? []];
  const inventoryFiles = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "pyproject.toml", "go.mod", "Cargo.toml",
    ".gitlab-ci.yml", ...knownDocs, CHECKS_PATH, DEFAULT_CATALOG_CFG.file, "compose.yaml", "compose.yml", "docker-compose.yml"];
  const inventory = new Map(inventoryFiles.map(path => [path, ignoreWrites.has(path) ? "missing" : optional(() => files.fileMetadata(path)).status]));
  const present = (path: string) => inventory.get(path) === "observed";
  const ci = optional(() => files.hasDirectory(".github/workflows"));
  const ciValues = [ci.status === "observed" && ci.data ? "GitHub Actions workflow directory" : "",
    present(".gitlab-ci.yml") ? "GitLab CI configuration" : ""].filter(Boolean);
  const stack: string[] = [];
  const runner = present("bun.lock") || present("bun.lockb") ? "bun" : present("pnpm-lock.yaml") ? "pnpm" :
    present("package-lock.json") ? "npm" : present("pyproject.toml") ? "pytest" : present("go.mod") ? "go" : present("Cargo.toml") ? "cargo" : undefined;
  if (manifest.status === "observed") {
    stack.push("JavaScript project");
    for (const [key, name] of [["react", "React"], ["next", "Next.js"], ["vue", "Vue"], ["svelte", "Svelte"], ["express", "Express"], ["hono", "Hono"]] as const) {
      if (manifest.data.dependencies.has(key)) stack.push(name);
    }
  }
  if (present("pyproject.toml")) stack.push("Python");
  if (present("go.mod")) stack.push("Go");
  if (present("Cargo.toml")) stack.push("Rust");

  const graph = registry.graph();
  const accepted = graph.entry(project);
  const valid = accepted?.folder === scope.folder && !graph.problems().some(problem =>
    problem.kind === "cycle" ? problem.path.includes(project) :
    problem.kind === "conflict" ? problem.projects.includes(project) : problem.project === project);
  const dependencies = valid ? [...new Set([
    ...graph.dependencies(project, 1).filter(name => graph.entry(name) && id(name)),
    ...accepted.entry.consumes.filter(name => graph.providerOf(name) && id(name)),
    ...accepted.entry.provides.map(api => api.name).filter(name => graph.providerOf(name)?.project === project && id(name)),
  ])].sort().slice(0, 32) : [];
  const component = valid ? accepted.entry.type : undefined;
  const environments = registry.targets(project).filter(target => target.folder === scope.folder).map(target => target.env).sort();
  const current = wizardHead(files);
  const last = ledger.workspaceFacts([{ name: project, folder: scope.folder }], 0, 0)[0]?.latest;
  const verification = current.revision && last?.headSha === current.revision && last.verificationId ?
    ledger.verificationById(last.verificationId) : undefined;
  const exact = verification && verification.folder === scope.folder && verification.project === project &&
    verification.headSha === current.revision && verification.orderId === last?.id ? verification : undefined;

  const add = (topic: WizardFact["topic"], source: WizardFact["source"], values: string[], empty: WizardFact["status"] = "missing") =>
    facts.push({ topic, source, status: values.length ? "observed" : empty, values });
  add("revision", "repository", current.revision ? [current.revision] : [], current.status === "missing" ? "missing" : "unknown");
  if (exact) add("revision", "ledger", [`Verification #${exact.id}`, exact.result]);
  add("architecture", "repository", stack, "unknown");
  if (component) add("architecture", "catalog", ["Component: " + component]);
  add("environments", "registry", environments);
  add("health", "ledger", health && health !== "unknown" ? [health] : [], "unknown");
  if (manifest.status === "observed") add("dependencies", "repository", [`${manifest.data.dependencies.size} declared package dependencies`]);
  add("dependencies", "catalog", dependencies, valid ? "missing" : "unknown");
  add("ci", "repository", ciValues, ci.status === "unknown" || inventory.get(".gitlab-ci.yml") === "unknown" ? "unknown" : "missing");
  const docs = knownDocs.filter(present);
  const missingDocs = docMarkers.filter(path => inventory.get(path) === "missing");
  const unknownDocs = knownDocs.filter(path => inventory.get(path) === "unknown");
  if (docs.length) add("documents", "repository", docs);
  if (missingDocs.length) facts.push({ topic: "documents", source: "repository", status: "missing", values: missingDocs });
  if (unknownDocs.length) facts.push({ topic: "documents", source: "repository", status: "unknown", values: unknownDocs });
  add("checks", "repository", present(CHECKS_PATH) ? [CHECKS_PATH] : [], inventory.get(CHECKS_PATH));
  add("catalog", "repository", present(DEFAULT_CATALOG_CFG.file) ? [DEFAULT_CATALOG_CFG.file] : [], inventory.get(DEFAULT_CATALOG_CFG.file));
  if (flow === "import") {
    if (stack.length) defaults.architecture = { source: "repository", value: stack.join(", ") };
    else if (component) defaults.architecture = { source: "catalog", value: "Accepted component type: " + component };
    const owner = valid && accepted.entry.owner;
    if (owner && owner.length <= 80 && /^[\p{L}\p{N} ._-]+$/u.test(owner) && !findSecret(owner))
      defaults.owner = { source: "catalog", value: owner };
    if (runner) defaults.runner = { source: "repository", value: runner };
    if (dependencies.length) defaults.integrations = { source: "catalog", value: `Accepted connections: ${dependencies.slice(0, 6).join(", ")}` };
    const compose = ["compose.yaml", "compose.yml", "docker-compose.yml"].filter(present);
    if (environments.length || compose.length) defaults.infrastructure = { source: environments.length ? "registry" : "repository",
      value: [...environments.map(label => "Registered " + label), ...compose].join(", ") };
  }
  if (flow === "release" && current.revision) defaults.release = { source: "repository", value: current.revision };
  return { facts, defaults, fingerprint: wizardDigest([scope.stamp, facts, current, [...inventory],
    manifest.status === "observed" ? manifest.data.hash : manifest.status, valid ? accepted.hash : null]) };
}
