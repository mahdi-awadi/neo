import { parseAcceptance } from "./acceptance";
import { parseCatalog } from "./catalog";
import { DEFAULT_CATALOG_CFG } from "./changeset-cfg";
import { workspaceSha256, type WorkspaceFiles } from "./main-workspace-file-access";
import { CHECKS_PATH, parseChecksFile } from "./verify-policy";
import type { PortfolioTask } from "./workspace-portfolio-types";
import { fieldsFor, WizardConflict, wizardCriteria, type WizardState } from "./workspace-wizard-store";
import { WIZARD_PROFILES, type WizardAnswers, type WizardArtifact, type WizardField, type WizardFlow, type WIZARD_RUNNERS } from "./workspace-wizard-types";

export const WIZARD_GENERATOR = 1;
const checkArgv: Record<typeof WIZARD_RUNNERS[number], string[]> = {
  bun: ["bun", "test"], npm: ["npm", "test"], pnpm: ["pnpm", "test"], pytest: ["pytest"], go: ["go", "test", "./..."], cargo: ["cargo", "test"],
};

const steps: Record<WizardFlow, string[]> = {
  new: ["Model the primary workflow and its data using a synthetic fixture",
    "Implement the scoped vertical slice and document local configuration",
    "Test the main workflow, denied access, and recovery from an interrupted operation"],
  import: ["Inventory the existing behavior and pin its baseline revision",
    "Add missing maintenance documentation and fill the agreed coverage gaps",
    "Run the existing checks and document any mismatches against the baseline"],
  feature: ["Write the scoped user journey and its regression test",
    "Implement the feature and preserve the behavior of excluded use cases",
    "Exercise the primary and error paths with synthetic data"],
  bug: ["Reproduce the observed behavior with a regression test that fails on the base revision",
    "Make the minimal correction for the documented expected behavior",
    "Show the same regression passing on the corrected revision and run related checks"],
  api: ["Capture the request and response contract in a local mock",
    "Implement minimum scope, time bounds, error handling, and safe retries",
    "Prove contract and failure behavior with mock responses"],
  security: ["Validate impact and reproduce the affected behavior in the authorized fixture",
    "Apply the scoped remediation and exercise denied and permitted paths",
    "Record regression evidence and review recovery with the operator"],
  migration: ["Document the source and target and capture preflight evidence on a fixture",
    "Rehearse the transition and restore a disposable fixture from backup",
    "Validate consistency and recovery against the acceptance criteria"],
  release: ["Pin the candidate and inventory checks tied to that revision",
    "Rehearse the readiness checks and recovery locally",
    "Record evidence and any unresolved gates for a separate operator decision"],
};
const labels: Partial<Record<WizardField, string>> = { qa: "Quality assurance", ux: "User experience", runner: "Test runner",
  observed: "Actual behavior", expected: "Expected behavior", release: "Release candidate or boundary" };
const multiline = (value: string) => value.replace(/[\\`*_{}\[\]<>#~|!]/g, match => "\\" + match)
  .replace(/specs\//gi, "specs&#47;").split("\n").map(line => "> " + line).join("\n");
const sentence = (value?: string) => value?.split("\n")[0]?.slice(0, 150);
const markdown = (title: string, lines: string[]) => ["# " + title, "", ...lines, ""].join("\n");

export function wizardDefaults(row: WizardState) {
  const defaults = { ...row.evidence.defaults };
  const flow = row.summary.flow;
  const suggest = (field: WizardField, value: string) => { if (!defaults[field]) defaults[field] = { source: "suggestion", value }; };
  suggest("title", row.summary.project);
  const target = sentence(row.answers.scope ?? row.answers.idea ?? row.answers.requirements);
  const focus = target ? ` for ${target}` : "";
  suggest("implementation", steps[flow][1]! + focus + ".");
  suggest("qa", steps[flow][2]! + ".");
  if (flow === "new" || flow === "import") {
    const stack = sentence(row.answers.architecture ?? defaults.architecture?.value);
    if (flow === "new") {
      const known = Object.keys(checkArgv).find(name => stack?.toLowerCase().split(/[^a-z]+/).includes(name));
      if (known) suggest("runner", known);
    }
    const runner = row.answers.runner ?? defaults.runner?.value;
    if (flow === "new" && row.answers.idea) suggest("requirements", `Deliver the smallest usable workflow for: ${sentence(row.answers.idea)}.`);
    suggest("phases", `1. Establish a local baseline${stack ? " with " + stack : ""}.\n2. Implement the scoped workflow${focus}.\n3. Run regressions and rehearse recovery.`);
    suggest("operations", `Record the working revision, health and recovery instructions${runner ? " alongside results from " + runner : ""}. Use synthetic data for smoke checks.`);
    suggest("rollback", "Rehearse restoring a disposable fixture and returning to the last reviewed local checkpoint. Record the observed result.");
    if (flow === "new") suggest("release", "Review the local candidate and exact test evidence. Ask the operator separately about publication and deployment.");
  }
  return defaults;
}

export function effectiveWizardAnswers(row: WizardState) {
  const defaults = wizardDefaults(row);
  return Object.fromEntries(fieldsFor(row.summary.flow).flatMap(field => {
    const value = row.answers[field] ?? defaults[field]?.value;
    return value ? [[field, value]] : [];
  })) as WizardAnswers;
}

export function wizardTask(row: WizardState) {
  const answer = effectiveWizardAnswers(row);
  const criteria = wizardCriteria(answer.acceptance);
  const acceptance = parseAcceptance(criteria.map(text => ({ kind: "required-human", text })), { origin: "operator", allowed: () => false });
  if (!acceptance.ok || !criteria.length || !answer.owner || !answer.title) throw new WizardConflict("incomplete", ["owner", "title", "acceptance"]);
  const task: PortfolioTask = {
    id: row.summary.id, epicId: "wizard-epic-" + row.summary.flow, workKind: WIZARD_PROFILES[row.summary.flow],
    title: answer.title, owner: answer.owner, criteria, priority: "normal", dependsOn: [],
  };
  return { task, acceptance: acceptance.items };
}

export function renderWizard(row: WizardState, files?: WorkspaceFiles, hasCustomCatalog = false) {
  const flow = row.summary.flow;
  const project = row.summary.project;
  const folder = `docs/neo/${row.summary.id}`;
  const planPath = `plans/neo-${row.summary.id}.md`;
  const answers = effectiveWizardAnswers(row);
  const missing = fieldsFor(flow).filter(field => !answers[field]);
  if (missing.length) throw new WizardConflict("incomplete", missing);
  if (flow === "release" && !row.evidence.facts.some(fact => fact.topic === "revision" && fact.source === "repository" &&
      fact.status === "observed" && fact.values.includes(answers.release!))) throw new WizardConflict("invalid", ["release"]);
  const { task } = wizardTask(row);
  const heading = multiline(task.title).slice(2);
  const sections = (fields: WizardField[]) => fields.flatMap(field => answers[field] ? [
    "## " + (labels[field] ?? field[0]!.toUpperCase() + field.slice(1)), "", multiline(answers[field]), "",
  ] : []);
  const artifacts: WizardArtifact[] = [];
  function create(kind: WizardArtifact["kind"], path: string, content: string, action: "create" | "proposal" = "create") {
    artifacts.push({ kind, path, action, content, sha256: workspaceSha256(content) });
  }
  function protectedArtifact(kind: WizardArtifact["kind"], path: string, sidecar: string, content: string) {
    const existing = files?.mutationSnapshot(path);
    if (existing) {
      artifacts.push({ kind, path, action: "keep", sha256: existing.sha256 });
      create(kind, folder + "/" + sidecar, content, "proposal");
    } else create(kind, path, content);
  }

  if (flow === "new" || flow === "import") {
    create("prd", folder + "/prd.md", markdown(heading, sections(["idea", "requirements", "market", "scope", "ux", "security", "data"])));
    const engine = { bun: "Bun", npm: "Node.js", pnpm: "Node.js", pytest: "Python", go: "Go", cargo: "Rust" };
    const runner = answers.runner as keyof typeof checkArgv;
    create("diagram", folder + "/architecture.mmd", [
      "flowchart LR", `  U[Local user] --> A["${project} (${engine[runner]})"]`, "  A --> S[Scoped project data]",
      "  A --> T[Local test fixtures]", "  T --> R[Operator evidence review]", "",
    ].join("\n"));
    const component = {
      apiVersion: "backstage.io/v1alpha1", kind: "Component", metadata: { name: project },
      spec: { type: "other", lifecycle: "experimental", owner: task.owner },
    };
    const catalog = JSON.stringify(component, null, 2) + "\n"; // JSON is a YAML subset.
    if (!parseCatalog(catalog, project, DEFAULT_CATALOG_CFG).ok) throw new WizardConflict("unsafe");
    if (hasCustomCatalog) create("catalog", folder + "/neo.proposal.yaml", catalog, "proposal");
    else protectedArtifact("catalog", DEFAULT_CATALOG_CFG.file, "neo.proposal.yaml", catalog);
    const checks = JSON.stringify({ version: 1, checks: [{ name: "test", run: checkArgv[runner] }] }, null, 2) + "\n";
    if ("error" in parseChecksFile(checks)) throw new WizardConflict("unsafe");
    protectedArtifact("checks", CHECKS_PATH, "checks.proposal.json", checks);
    const compose = JSON.stringify({ name: project + "-dev", services: { [project]: {
      image: "${NEO_DEV_IMAGE:?Set NEO_DEV_IMAGE to a locally built development image}",
      pull_policy: "never", profiles: ["dev"], network_mode: "none",
    } } }, null, 2) + "\n";
    create("manifest", folder + "/compose.dev.yaml", compose);
  }
  if (flow === "new" || flow === "import" || flow === "api" || flow === "security") {
    create("adr", folder + "/adr.md", markdown("Proposed decision for " + heading, [
      "Status: proposed. Confirm assumptions against the first local rehearsal.", "",
      ...sections(["architecture", "data", "contract", "security", "finding", "impact", "integrations", "infrastructure", "failures"]),
      "## Alternatives and tradeoffs", "",
      "Start with one scoped component or change boundary. This reduces coordination and credential exposure.",
      "A separate service can isolate ownership and scaling. It adds a network contract, operating cost and independent recovery requirements.",
      "Use the current boundary unless the evidence and operator review justify the extra dependency.", "",
      ...sections(["rollback"]),
    ]));
  }
  if (["new", "import", "security", "migration", "release"].includes(flow)) {
    create("runbook", folder + "/runbook.md", markdown("Operate and recover " + heading, [
      "Use a development checkout and synthetic data for rehearsal.", "", ...sections(["preflight", "validation", "release", "operations", "qa", "rollback"]),
      "## Evidence handoff", "",
      "Record the tested revision, check output, failed checks and the observed restore outcome.",
      "Keep external changes behind their existing approval gates.",
    ]));
  }
  create("backlog", folder + "/backlog.md", markdown("Backlog for " + heading, [
    ...sections(["phases"]), "## Baseline", "", "- " + steps[flow][0], "",
    "## Implementation", "", "- " + steps[flow][1], "", "## Review", "", "- " + steps[flow][2], "",
    ...sections(["implementation", "qa", "acceptance"]),
  ]));
  create("plan", planPath, markdown(heading, [
    "Accountable owner", multiline(task.owner), "", ...sections(fieldsFor(flow).filter(f => !["title", "owner", "acceptance"].includes(f))),
    "## Implementation steps", "", ...steps[flow].map(step => "- [ ] " + step), "",
    "## Required human acceptance", "", ...task.criteria.map(criterion => multiline(criterion)), "",
    "## Recorded observations", "",
    ...(row.incident ? [`- Service monitor incident #${row.incident.id}, episode \`${row.incident.episode}\`.`] : []),
    ...row.evidence.facts.map(fact =>
      `- ${fact.topic} (${fact.source}): ${fact.status}${fact.values.length ? " — " + fact.values.join(", ") : ""}`), "",
    "## Related artifacts", "", ...artifacts.map(artifact => `- [${artifact.kind}](../${artifact.path})${artifact.action === "keep" ? " (existing)" : artifact.action === "proposal" ? " (proposal)" : ""}`), "",
    "## Exclusions", "", "Work is scoped to the reviewed local checkout and the stated requirements.",
    "Publication, deployment, service access, credential changes and financial actions require separate authorization.",
  ]));
  return artifacts;
}
