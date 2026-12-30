import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { DEFAULT_CATALOG_CFG } from "./changeset-cfg";
import { listRepos } from "./dashboard";
import { readMonitorEpisode, type MonitorEpisode } from "./incident-monitor";
import { bindMonitorIntake, validateMonitorIntake, wizardMonitorOptions } from "./incident-monitor-intake";
import type { Ledger } from "./ledger";
import type { ProjectRegistry } from "./project-registry";
import { createEngineWorkspaceFiles, workspaceSha256, type WorkspaceFiles } from "./main-workspace-file-access";
import { planActions, planState, registerPlan, reviewHash as planReviewHash } from "./plans";
import { bindPortfolioPlan, portfolioRoadmap, readPortfolio, type PortfolioScope } from "./workspace-portfolio";
import type { workspaceSources } from "./workspace";
import { inspectWizard, WIZARD_FILE_BYTES, wizardHead } from "./workspace-wizard-evidence";
import { effectiveWizardAnswers, renderWizard, WIZARD_GENERATOR, wizardDefaults, wizardTask } from "./workspace-wizard-artifacts";
import {
  fieldsFor, normalizeWizardAnswers, readWizard, readWizardIndex, storeWizardPlan, WizardConflict, wizardDigest, wizardHistoryIsPartial,
  writeWizard, type WizardInput, type WizardState,
} from "./workspace-wizard-store";
import {
  initializeWizardDirectory, reserveWizardDirectory, wizardDirectoryExists, wizardReservedDirectoryMatches, wizardRoot, wizardScope, type WizardRoot,
} from "./workspace-wizard-scope";
import { wizardPlanAdmission } from "./workspace-wizard-admission";
import type { WizardArtifact, WizardDraft, WizardFlow, WizardIndex } from "./workspace-wizard-types";

export interface WizardDeps {
  ledger: Ledger;
  registry: ProjectRegistry;
  workRoot: string | undefined;
  catalogPath?: string;
  now(): number;
  sources(): ReturnType<typeof workspaceSources>;
  access(): 200 | 401 | 403;
  reservedProject?(name: string): boolean;
  incidentVerification?(project: string): boolean;
}

const targetLimit = 200;

export function applyWizard(deps: WizardDeps, input: WizardInput): WizardDraft | WizardIndex {
  const { ledger } = deps;
  const root = wizardRoot(deps.workRoot);
  if (!root) throw new WizardConflict("unavailable");
  const sources = deps.sources();
  const catalogPath = deps.catalogPath ?? DEFAULT_CATALOG_CFG.file;
  const catalog = ledger.acceptedCatalogs();
  const todoFolders = ledger.projectListFacts().todos.map(todo => todo.folder);
  const knownFolders = new Map<string, Set<string>>();
  for (const folder of todoFolders) {
    const name = basename(folder);
    const all = knownFolders.get(name) ?? new Set<string>();
    all.add(folder);
    knownFolders.set(name, all);
  }
  for (const entry of catalog) {
    const all = knownFolders.get(entry.project) ?? new Set<string>();
    all.add(entry.folder);
    knownFolders.set(entry.project, all);
  }

  function scoped(project: string) {
    const scope = wizardScope(root!, project);
    if (!scope || sources.ambiguous.has(project) ||
      sources.byName.has(project) && sources.byName.get(project) !== scope.folder ||
      [...(knownFolders.get(project) ?? [])].some(folder => folder !== scope.folder) ||
      deps.registry.targets(project).some(target => target.folder !== scope.folder) ||
      ledger.listPlans(project, 200).some(plan => plan.folder !== scope.folder)) return;
    return scope;
  }
  function absent(project: string, root: WizardRoot) {
    return !sources.byName.has(project) && !sources.ambiguous.has(project) && !knownFolders.has(project) &&
      !deps.reservedProject?.(project) && !deps.registry.targets(project).length && !ledger.listPlans(project, 1).length &&
      !wizardDirectoryExists(root, project);
  }
  function inspect(project: string, flow: WizardFlow, scope?: PortfolioScope, ignore?: ReadonlySet<string>) {
    const health = scope && sources.selected.find(({ p }) => p.name === project && p.folder === scope.folder)?.p.health;
    return guardedFiles(() => inspectWizard(ledger, deps.registry, project, flow, scope, health, ignore));
  }

  function currentScope(row: WizardState) {
    const expected = row.scope ?? row.intent?.initialized;
    if (row.root !== root!.folder || row.rootIdentity !== root!.identity) throw new WizardConflict("scope");
    const scope = expected && scoped(row.summary.project);
    if (expected && scope?.stamp !== expected.stamp) throw new WizardConflict("scope");
    if (!expected && (row.intent?.ownedDirectory ?
      !wizardReservedDirectoryMatches(root!, row.summary.project, row.intent.ownedDirectory) :
      !absent(row.summary.project, root!))) throw new WizardConflict("scope");
    return scope;
  }

  function detail(row: WizardState): WizardDraft {
    const answers = effectiveWizardAnswers(row);
    const draft: WizardDraft = {
      ...(row.incident && { incident: row.incident }),
      ...row.summary, step: row.step, answers: row.answers, defaults: wizardDefaults(row), facts: row.evidence.facts,
      missing: fieldsFor(row.summary.flow).filter(field => !answers[field]), ...(row.preview ? { preview: row.preview } : {}),
    };
    if (row.summary.planId) {
      const plan = ledger.planById(row.summary.planId);
      const state = plan ? planState(plan) : "stale";
      const actions = plan ? planActions(plan) : [];
      const reviewable = !!plan && actions.includes("approve");
      const admissible = reviewable ? wizardPlanAdmission(ledger, plan, root!.folder) : undefined;
      const todo = plan && ledger.todoForPlan(plan.id);
      draft.plan = {
        id: row.summary.planId, version: plan?.version ?? 0, ...(plan ? { stamp: planState(plan) } : {}),
        state: (reviewable && !admissible && !isPaused(ledger, row.scope!)) ||
          (state === "building" && todo?.status === "cancelled") ? "stale" : state,
        taskId: row.summary.id, ...(todo ? { todoId: todo.id } : {}),
        canApprove: reviewable && !!admissible, canDrop: actions.includes("drop") && todo?.status !== "running",
      };
    }
    return draft;
  }
  function replace(row: WizardState, changes: Partial<WizardState>, event: string) {
    const next = { ...row, ...changes, summary: { ...row.summary, ...changes.summary,
      revision: row.summary.revision + 1, updatedAt: deps.now() } };
    writeWizard(ledger, next, row.summary.revision, event);
    return next;
  }
  function create(project: string, flow: WizardFlow, scope?: PortfolioScope, prior?: WizardState, incident?: MonitorEpisode) {
    const row: WizardState = {
      summary: { id: randomUUID(), project, flow, title: prior?.summary.title ?? project, revision: 0, updatedAt: deps.now() },
      root: root!.folder, rootIdentity: root!.identity, scope, step: prior?.step ?? 0, answers: prior?.answers ?? {},
      evidence: inspect(project, flow, scope),
      ...(incident && { incident: { id: incident.id, episode: incident.episode } }),
    };
    writeWizard(ledger, row, undefined, prior ? "wizard_revised" : "wizard_started");
    if (incident) bindMonitorIntake(ledger, incident, { wizardId: row.summary.id }, deps.now());
    return detail(row);
  }
  if (input.kind === "list") {
    const candidates = listRepos(root.folder).flatMap(folder => {
      const scope = scoped(basename(folder));
      return scope ? [{ project: scope.project, stamp: scope.stamp }] : [];
    });
    const drafts = readWizardIndex(ledger).flatMap(({ binding: _binding, ...summary }) => {
      const row = readWizard(ledger, summary.id);
      if (!row) return [];
      try { currentScope(row); return [summary]; }
      catch (error) { if (error instanceof WizardConflict) return []; throw error; }
    });
    const targets = candidates.slice(0, targetLimit);
    const incidents = wizardMonitorOptions(ledger).filter(incident => {
      if (!targets.some(candidate => candidate.project === incident.project && candidate.stamp === incident.stamp) ||
          !deps.incidentVerification?.(incident.project)) return false;
      const scope = scoped(incident.project);
      return scope && !isPaused(ledger, scope);
    });
    return { targets, drafts, partial: candidates.length > targetLimit || wizardHistoryIsPartial(ledger),
      ...(incidents.length > 0 && { incidents }) };
  }
  if (input.kind === "start") return ledger.transaction(() => {
    if (input.flow === "new") {
      const existing = readWizardIndex(ledger).find(s => s.project === input.project && s.flow === "new");
      if (existing) {
        const row = readWizard(ledger, existing.id);
        if (!row || row.summary.planId) throw new WizardConflict("exists");
        currentScope(row);
        return detail(row);
      }
      if (!absent(input.project, root)) throw new WizardConflict("exists");
      return create(input.project, input.flow);
    }
    const scope = scoped(input.project);
    if (!("stamp" in input) || !scope || scope.stamp !== input.stamp) throw new WizardConflict("scope");
    if ("incident" in input) {
      if (deps.access() !== 200 || !deps.incidentVerification?.(scope.project) || isPaused(ledger, scope))
        throw new WizardConflict("unavailable");
      const prior = readMonitorEpisode(ledger, input.incident.id);
      const episode = validateMonitorIntake(ledger, input.incident, scope, {
        wizardId: prior?.wizardId, planId: prior?.planId, todoId: prior?.todoId,
      });
      if (!episode) throw new WizardConflict("stale");
      if (episode.wizardId) {
        const draft = readWizard(ledger, episode.wizardId);
        if (!draft || draft.incident?.episode !== episode.episode || draft.incident.id !== episode.id ||
            draft.scope?.stamp !== scope.stamp) throw new WizardConflict("stale");
        return detail(draft);
      }
      return create(input.project, input.flow, scope, undefined, episode);
    }
    return create(input.project, input.flow, scope);
  });

  const row = readWizard(ledger, input.id);
  if (!row) throw new WizardConflict("scope");
  const scope = currentScope(row);
  if (input.kind === "open") return detail(row);
  if (input.revision !== row.summary.revision) throw new WizardConflict("stale");
  if (input.kind === "revise") return ledger.transaction(() => {
    if (!scope || !row.summary.planId || row.incident) throw new WizardConflict("stale");
    const plan = ledger.planById(row.summary.planId);
    if (!plan || !["done", "abandoned"].includes(plan.status)) throw new WizardConflict("stale");
    const active = readWizardIndex(ledger).some(s => s.project === row.summary.project &&
      s.flow === row.summary.flow && s.title === row.summary.title && !s.planId);
    if (active) throw new WizardConflict("exists");
    return create(row.summary.project, row.summary.flow, scope, row);
  });
  if (row.summary.planId || row.intent && input.kind !== "prepare") throw new WizardConflict("stale");
  if (input.kind === "save") return ledger.transaction(() => {
    const answers = normalizeWizardAnswers(row.summary.flow, input.answers, input.step);
    return detail(replace(row, { answers, step: input.step, summary: { ...row.summary, title: answers.title ?? row.summary.project },
      preview: undefined, portfolioRevision: undefined }, "wizard_saved"));
  });
  if (input.kind === "rescan") return ledger.transaction(() => detail(replace(row, {
    evidence: inspect(row.summary.project, row.summary.flow, scope), preview: undefined, portfolioRevision: undefined,
  }, "wizard_rescanned")));
  if (input.kind === "preview") return ledger.transaction(() => {
    if (row.incident) requireIncident(row, scope);
    const evidence = inspect(row.summary.project, row.summary.flow, scope);
    if (evidence.fingerprint !== row.evidence.fingerprint) throw new WizardConflict("stale");
    const portfolioRevision = scope ? readPortfolio(ledger, scope).revision : 0;
    const artifacts = guardedFiles(() => renderWizard(row, scope && createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES),
      catalogPath !== DEFAULT_CATALOG_CFG.file));
    if (scope) checkOutputs(createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES), artifacts, false);
    const hash = reviewHash(row, row.summary.revision + 1, portfolioRevision, catalogPath, artifacts);
    return detail(replace(row, { portfolioRevision, preview: { hash, createsProject: !scope, artifacts } }, "wizard_previewed"));
  });

  if (input.kind !== "prepare" || !row.preview || input.hash !== row.preview.hash || row.portfolioRevision === undefined ||
      input.hash !== reviewHash(row, row.summary.revision, row.portfolioRevision, catalogPath, row.preview.artifacts))
    throw new WizardConflict("stale");
  return prepare(row, root);

  function prepare(initial: WizardState, root: WizardRoot) {
    let row = initial;
    const preview = row.preview!;
    const project = row.summary.project;
    const check = () => {
      if (deps.access() !== 200) throw new WizardConflict("unavailable");
      const current = readWizard(ledger, row.summary.id);
      if (!current || current.summary.revision !== row.summary.revision || current.summary.planId ||
          current.preview?.hash !== preview.hash || wizardDigest(current.intent) !== wizardDigest(row.intent)) throw new WizardConflict("stale");
      if (wizardRoot(root.folder)?.identity !== root.identity) throw new WizardConflict("scope");
      if (row.incident) requireIncident(row, currentScope(row));
    };
    // Persist intent and each identity before crossing its next filesystem boundary.
    const checkpoint = (change: Partial<NonNullable<WizardState["intent"]>>, event: string) => {
      row = { ...row, intent: { hash: preview.hash, ...row.intent, ...change } };
      writeWizard(ledger, row, row.summary.revision, event);
    };

    let bound = currentScope(row);
    const { task } = wizardTask(row);
    const milestone = { id: "wizard-implementation", title: "Wizard implementation" };
    const epic = { id: task.epicId, milestoneId: milestone.id, title: "Wizard " + row.summary.flow };
    const preflight = (scope: PortfolioScope) => {
      const duplicate = readWizardIndex(ledger).some(other => other.planId && other.project === project &&
        other.flow === row.summary.flow && other.title === row.summary.title && other.binding?.scope.stamp === scope.stamp &&
        ["draft", "sent", "approved", "executing"].includes(ledger.planById(other.planId)?.status ?? ""));
      if (duplicate) throw new WizardConflict("exists");
      const saved = readPortfolio(ledger, scope);
      if (saved.revision !== row.portfolioRevision || isPaused(ledger, scope)) throw new WizardConflict("stale");
      if (saved.roadmap.tasks.some(item => item.id === task.id)) throw new WizardConflict("exists");
      const m = saved.roadmap.milestones.find(item => item.id === milestone.id);
      const e = saved.roadmap.epics.find(item => item.id === epic.id);
      if (e && e.milestoneId !== milestone.id) throw new WizardConflict("stale");
      if (!portfolioRoadmap.safeParse({ ...saved.roadmap, tasks: [...saved.roadmap.tasks, task],
        milestones: m ? saved.roadmap.milestones : [...saved.roadmap.milestones, milestone],
        epics: e ? saved.roadmap.epics : [...saved.roadmap.epics, epic],
      }).success) throw new WizardConflict("capacity");
    };

    ledger.transaction(() => {
      check();
      if (bound) {
        preflight(bound);
        const files = createEngineWorkspaceFiles(bound.folder, WIZARD_FILE_BYTES);
        const completed = checkOutputs(files, preview.artifacts, !!row.intent);
        if (!preview.createsProject && inspect(project, row.summary.flow, bound, completed).fingerprint !== row.evidence.fingerprint)
          throw new WizardConflict("stale");
      } else if (!row.intent?.ownedDirectory && !absent(project, root)) throw new WizardConflict("exists");
      if (!row.intent) checkpoint({}, "wizard_prepare_intent");
    });
    if (!bound && !row.intent?.ownedDirectory) ledger.transaction(() => {
      check();
      if (!absent(project, root)) throw new WizardConflict("exists");
      const ownedDirectory = guardedFiles(() => reserveWizardDirectory(root, project));
      checkpoint({ ownedDirectory }, "wizard_directory_reserved");
    });
    if (!bound) ledger.transaction(() => {
      check();
      const initialized = guardedFiles(() => initializeWizardDirectory(root, project, row.intent!.ownedDirectory!));
      checkpoint({ initialized }, "wizard_directory_initialized");
      bound = initialized;
    });
    const scope = bound!;
    return ledger.transaction(() => {
      check();
      if (currentScope(row)?.stamp !== scope.stamp) throw new WizardConflict("scope");
      preflight(scope);
      const files = guardedFiles(() => createEngineWorkspaceFiles(scope.folder, WIZARD_FILE_BYTES));
      const completed = checkOutputs(files, preview.artifacts, true);
      const head = wizardHead(files);
      if (head.status === "unknown" || (head.status === "missing" && !head.refHash) ||
          (preview.createsProject && head.status !== "missing")) throw new WizardConflict("unsafe");
      const plan = preview.artifacts.find(artifact => artifact.kind === "plan")!;
      if (!plan.content) throw new WizardConflict("unsafe");
      const orphan = ledger.planByPath(scope.folder, plan.path);
      if (orphan && (!completed.has(plan.path) || orphan.status !== "draft" || orphan.version !== 0 ||
          orphan.sha256 !== planReviewHash(plan.content) || orphan.project !== project || orphan.sentAt !== undefined ||
          orphan.orderId !== undefined || orphan.todoId !== undefined || orphan.decisionId !== undefined || orphan.heldAt !== undefined))
        throw new WizardConflict("exists");
      if (!preview.createsProject && inspect(project, row.summary.flow, scope, completed).fingerprint !== row.evidence.fingerprint)
        throw new WizardConflict("stale");
      for (const artifact of preview.artifacts) {
        if (artifact.action === "keep" || completed.has(artifact.path)) continue;
        const result = guardedFiles(() => files.edit(artifact.path, null, artifact.content!));
        if (result.warning || result.sha256 !== artifact.sha256) throw new WizardConflict("unsafe");
      }
      if (currentScope(row)?.stamp !== scope.stamp) throw new WizardConflict("scope");
      const written = checkOutputs(files, preview.artifacts, true);
      if (written.size !== preview.artifacts.filter(a => a.action !== "keep").length) throw new WizardConflict("unsafe");
      if (!preview.createsProject && inspect(project, row.summary.flow, scope, written).fingerprint !== row.evidence.fingerprint)
        throw new WizardConflict("stale");
      if (wizardDigest(wizardHead(files)) !== wizardDigest(head)) throw new WizardConflict("stale");
      const { plan: registered, isNewVersion } = registerPlan(ledger, {
        project, folder: scope.folder, path: plan.path, content: plan.content, gate: "approval",
      });
      if ((!isNewVersion && !orphan) || registered.status !== "draft" || registered.version !== 0 || !registered.stepsTotal)
        throw new WizardConflict("stale");
      bindPortfolioPlan(ledger, scope, { stamp: scope.stamp, revision: row.portfolioRevision!,
        plan: { id: registered.id, version: registered.version, sha256: registered.sha256 }, task, epic, milestone,
      }, deps.now());
      const episode = row.incident && requireIncident(row, scope);
      storeWizardPlan(ledger, { id: row.summary.id, planId: registered.id, root: root.folder, rootIdentity: root.identity,
        scope, path: registered.path, sha256: registered.sha256, version: registered.version, review: preview.hash,
        head: wizardDigest(head), incident: row.incident,
      }, deps.now());
      if (episode) bindMonitorIntake(ledger, episode, { planId: registered.id }, deps.now());
      return detail(replace(row, { scope, intent: undefined, summary: { ...row.summary, planId: registered.id } }, "wizard_prepared"));
    });
  }

  function requireIncident(row: WizardState, scope: PortfolioScope | undefined) {
    if (!row.incident || !scope || !deps.incidentVerification?.(scope.project)) throw new WizardConflict("stale");
    const { task } = wizardTask(row);
    const saved = readMonitorEpisode(ledger, row.incident.id);
    if (saved?.episode === row.incident.episode && saved.contract &&
        !task.criteria.some(text => workspaceSha256(text) === saved.contract)) throw new WizardConflict("invalid", ["acceptance"]);
    const episode = validateMonitorIntake(ledger, row.incident, scope, { wizardId: row.summary.id, criteria: task.criteria });
    if (!episode) throw new WizardConflict("stale");
    return episode;
  }
}

function reviewHash(row: WizardState, revision: number, portfolioRevision: number, catalogPath: string, artifacts: WizardArtifact[]) {
  return wizardDigest([WIZARD_GENERATOR, row.summary.id, revision, row.root, row.rootIdentity, row.scope,
    row.evidence.fingerprint, portfolioRevision, catalogPath, artifacts, ...(row.incident ? [row.incident] : [])]);
}

function isPaused(ledger: Ledger, scope: PortfolioScope) {
  const stage = readPortfolio(ledger, scope).roadmap.stage;
  return stage === "paused" || stage === "retired" || !!ledger.todoPaused(scope.folder);
}

function checkOutputs(files: WorkspaceFiles, artifacts: WizardArtifact[], allowExact: boolean) {
  const completed = new Set<string>();
  for (const artifact of artifacts) {
    const found = guardedFiles(() => files.mutationSnapshot(artifact.path));
    if (artifact.action === "keep") {
      if (!found || found.sha256 !== artifact.sha256) throw new WizardConflict("stale");
    } else if (found) {
      if (!allowExact || found.sha256 !== artifact.sha256) throw new WizardConflict("stale");
      completed.add(artifact.path);
    }
  }
  return completed;
}

function guardedFiles<T>(read: () => T): T {
  try { return read(); }
  catch (error) { if (error instanceof WizardConflict) throw error; throw new WizardConflict("unsafe"); }
}
