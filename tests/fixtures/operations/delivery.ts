/** The integrated local rehearsal. All identities and files belong to caller-allocated fixtures. */
import { join } from "node:path";
import { createWebApp } from "../../../src/frontends/web";
import { readMonitorEpisode } from "../../../src/engine/incident-monitor";
import { openLedger } from "../../../src/engine/ledger";
import { reportOperations, type OperationsReceipts } from "../../../src/engine/operations-evidence";
import { DEFAULT_PLANS_CFG, onRunEndPlans } from "../../../src/engine/plans";
import { createTodoQueue } from "../../../src/engine/todo-queue";
import { assignVerdict } from "../../../src/engine/verdict";
import { createVerifyHub } from "../../../src/engine/verify-hub";
import { wizardTask } from "../../../src/engine/workspace-wizard-artifacts";
import { readWizard } from "../../../src/engine/workspace-wizard-store";
import type { WizardDraft } from "../../../src/engine/workspace-wizard-types";
import { reportOperatorOperations } from "../../../tools/ops/operations-evidence";
import { workspaceFixture } from "../../workspace-fixture";
import { DELIVERY_CRITERIA, independentlyProbe, observeBroken, packageCandidate, repair, seed } from "../delivery/fixture";
import { monitorQuote } from "./monitor";
import { prepareRecovery } from "./recovery";

type Inputs = { workRoot: string; operator: string; ledgerPath: string; project: string };

export async function runOperationsDelivery({ workRoot, operator, ledgerPath, project }: Inputs) {
  const clock = Date.now;
  let offset = 0;
  Date.now = () => clock() + offset;
  const ledger = openLedger(ledgerPath);
  const web = workspaceFixture();
  const folder = join(workRoot, project);
  try {
    const fixture = seed({ root: workRoot, project, folder, ledger });
    const first = await observeBroken(fixture);
    const contract = DELIVERY_CRITERIA[0];
    const monitor = monitorQuote({ operator, ledgerPath, workRoot, project, folder, contract, observed: first });
    async function tick() {
      const session = monitor.open();
      try { await session.tick(); }
      finally { session.close(); }
    }
    await tick();
    offset += 60_001;
    const broken = await observeBroken(fixture);
    monitor.sample(broken);
    await tick();
    const [row] = ledger.listIncidents({ limit: 2 });
    const incident = row && readMonitorEpisode(ledger, row.id);
    if (!incident || incident.failureAt !== broken.at || incident.baseSha !== fixture.base)
      throw new Error("The measured behavior did not confirm an incident");
    const incidentId = incident.id;
    const registry = web.deps.engine.registry;
    const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: web.deps.engine.start, now: Date.now } });
    const cfg = { ...web.deps.engine.cfg, workRoot, verify: fixture.cfg };
    const forbidden = async () => { throw new Error("The rehearsal does not launch SDK workers"); };
    const verify = createVerifyHub({ ledger, neoFolder: operator, now: Date.now, cfg: () => cfg,
      run: forbidden, review: forbidden, runOrder: forbidden });
    const engine = { ...web.deps.engine, cfg, ledger, todo: queue, verify };
    queue.setLauncher(() => ({ deps: { ...engine, workRoot, reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
    const app = createWebApp({ ...web.deps, engine });
    const post = (path: string, body: object) => app.fetch(new Request("https://console.invalid" + path, {
      method: "POST",
      headers: { cookie: "neo_session=" + web.token, "content-type": "application/json",
        "x-neo-csrf": web.deps.sessions.csrf(web.token), "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body),
    }));
    async function wizard(body: object) {
      const response = await post("/api/workspace/wizard", { environment: "dev", ...body });
      if (!response.ok) throw new Error("Wizard refused fixture: " + response.status + " " + await response.text());
      return response.json() as Promise<WizardDraft>;
    }
    const start = await wizard({ kind: "start", flow: "bug", project, stamp: monitor.checkout,
      incident: { id: incident.id, episode: incident.episode } });
    const save = await wizard({ kind: "save", id: start.id, revision: start.revision, step: 2, answers: {
      title: "Calculate boxes for partial loads", owner: "Operator", observed: "Five units return one box",
      expected: "Five units return two boxes", evidence: "Two independent captures show the bug",
      reproduction: "Request a quote for five units and inspect the API and rendered page", acceptance: contract,
    } });
    const preview = await wizard({ kind: "preview", id: save.id, revision: save.revision });
    const prepared = await wizard({ kind: "prepare", id: preview.id, revision: preview.revision, hash: preview.preview!.hash });
    const planFile = preview.preview?.artifacts.find(item => item.kind === "plan");
    if (!prepared.plan || !planFile) throw new Error("The incident wizard did not prepare a reviewed plan");
    await onRunEndPlans({ ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: 1, messageId: 2 }) },
      { project, folder, orderId: "fixture-delivery", chatId: 1 }, { paths: [planFile.path] });
    // Keep the approved todo in the normal queue until the controlled fixture picks it up.
    registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: Date.now() }, Date.now());
    const approved = await post("/api/card-action", { kind: "plan", id: prepared.plan.id,
      version: 1, stamp: "awaiting", action: "approve" });
    if (!approved.ok) throw new Error("Fixture approval was refused: " + await approved.text());
    const [todo] = ledger.todosForIncident(incident.id);
    const episode = readMonitorEpisode(ledger, incident.id);
    if (!todo || episode?.todoId !== todo.id || episode.wizardId !== start.id || episode.planId !== prepared.plan.id)
      throw new Error("The approved task was not bound to the measured incident");
    const { task } = wizardTask(readWizard(ledger, start.id)!);
    const orderId = "operations-fixture-order";
    const previous = packageCandidate(fixture, fixture.base);
    const candidate = await repair(fixture, { task, orderId, todoId: todo.id, planId: episode.planId }, broken);
    const independent = await independentlyProbe(fixture, candidate, { trigger: "settle" });
    const proof = ledger.verificationById(independent.verificationId)!;
    const verdict = assignVerdict({ end: { kind: "settled" }, claim: ledger.latestClaim(orderId), last: proof, headNow: candidate.head });
    if (verdict?.verdict !== "ready") throw new Error("The independently verified fixture repair is not ready");
    ledger.recordOutcome(orderId, "done", verdict.reason, Date.now());
    ledger.setOrderEnd(orderId, { verdict: verdict.verdict, headSha: candidate.head, verificationId: proof.id });
    ledger.updateTodo(todo.id, { status: "awaiting-acceptance" });
    if (!(await queue.acceptTodo(todo.id, Date.now())).includes("accepted")) throw new Error("Operator acceptance was refused");
    const operatorPass = ledger.todoById(todo.id)?.passes.a1;
    if (operatorPass?.by !== "operator" || operatorPass.verificationId !== proof.id)
      throw new Error("The operator pass was not bound to the exact fixture verification");
    const artifact = packageCandidate(fixture, candidate.head);
    function report(source: OperationsReceipts) {
      const session = monitor.open(true);
      try { return reportOperations(ledger, { episode: id => readMonitorEpisode(ledger, id), behavior: session.behavior }, incidentId, source); }
      finally { session.close(); }
    }
    const recovery = await prepareRecovery({ operator, ledger, episode, verificationId: proof.id,
      imageDigest: artifact.imageDigest, previousImageDigest: previous.imageDigest });
    const ready = report(recovery.source);
    const before = report({ ...recovery.source, profile: { ...recovery.source.profile, host: "another-host" } });
    const production = report({ ...recovery.source, profile: { ...recovery.source.profile, environment: "prod" } });
    const unconfirmed = report({ ...recovery.source, receipt: kind => kind === "confirmation" ? undefined : recovery.source.receipt(kind) });
    const early = await artifact.observe();
    const superseded = report({ ...recovery.source, receipt: kind => {
      if (kind === "migration") ledger.setOrderEnd(orderId, { verdict: "failed", verificationId: proof.id, headSha: candidate.head });
      return recovery.source.receipt(kind);
    } });
    ledger.setOrderEnd(orderId, { verdict: "ready", verificationId: proof.id, headSha: candidate.head });
    const simulated = recovery.simulateRollout();
    offset += Math.max(0, simulated.endedAt - Date.now() + 1);
    const beforeObservation = report(recovery.source);
    // A successful pre-rollout capture cannot vouch for the simulated rollout.
    monitor.repin(early, artifact.imageDigest);
    await tick();
    const oldObservation = report(recovery.source);
    offset += 60_001;
    const observed = await artifact.observe();
    monitor.sample(observed);
    await tick();
    const reader = monitor.open(true);
    let behavior;
    try { behavior = reader.behavior(incident.id); }
    finally { reader.close(); }
    const recovered = report(recovery.source);
    const policy = recovery.writeOperatorPolicy({ ledgerPath, monitorPath: monitor.manifestPath, workRoot });
    const isolatedCLI = reportOperatorOperations([policy, String(incident.id)]);
    monitor.revoke();
    const revoked = report(recovery.source);
    return { before, ready, beforeObservation, oldObservation, recovered, revoked, production, unconfirmed, superseded, isolatedCLI, behavior,
      base: fixture.base, candidate: candidate.head, imageDigest: artifact.imageDigest,
      identities: { incidentId: incident.id, episode: incident.episode, wizardId: start.id, planId: episode.planId,
        todoId: todo.id, orderId, verificationId: proof.id, acceptanceDigest: candidate.acceptanceDigest,
        policyHash: candidate.policyHash, deploymentId: recovery.deployment },
      captures: { first: first.captureSha256, broken: broken.captureSha256, recovered: observed.captureSha256 },
      independent: { checks: independent.checks, captures: independent.captures },
      operatorPass: { by: operatorPass.by, verificationId: operatorPass.verificationId },
      steps: { todos: ledger.todosForIncident(incident.id).length, workerStarts: web.workerStarts(),
        red: candidate.red.classification, verified: independent.result } };
  } finally {
    ledger.close?.();
    web.stop();
    Date.now = clock;
  }
}
