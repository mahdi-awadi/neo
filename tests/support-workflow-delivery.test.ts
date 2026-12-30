import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { operatorCriteria } from "../src/engine/acceptance";
import { portfolioDeliveryBrief } from "../src/engine/delivery-profile";
import { createTodoQueue } from "../src/engine/todo-queue";
import { assignVerdict } from "../src/engine/verdict";
import { bindPortfolioTodo, portfolioScope, savePortfolio } from "../src/engine/workspace-portfolio";
import { exactPortfolioProof } from "../src/engine/workspace-portfolio-view";
import { DELIVERY_CRITERIA, independentlyProbe, observeBroken, repair, seed } from "./fixtures/delivery/fixture";
import { browserTests } from "./browser-process";
import { report, supportFixture } from "./fixtures/support/workflow";

const { check } = browserTests(import.meta.path, existsSync(chromium.executablePath()));

check("support accepts only the case-linked exact independently verified regression and current operator passes", async () => {
  let observationAt = 0;
  let recoveryMode: "synthetic" | "observed" = "synthetic";
  const f = supportFixture("en", { supportRecovery: () => ({
    mode: recoveryMode, environment: "dev", deployment: 1, observation: "a".repeat(64),
    observedAt: observationAt, episode: "b".repeat(64), manifest: "c".repeat(64),
  }) });
  const project = "parcel-support";
  const folder = f.folder(project);
  const { ledger } = f;
  try {
    const fixture = seed({ root: f.folder(""), project, folder, ledger });
    const broken = await observeBroken(fixture);
    expect(broken).toMatchObject({ head: fixture.base, boxes: 1, passed: false });
    const { id, caseId } = await (await f.ingest()).json();
    const path = "/api/support/cases/" + caseId;
    const command = (body: object) => f.post(path, body);
    const show = async () => (await f.get(path)).json();
    expect((await command({ action: "assign", revision: 1, project, customerId: randomUUID() })).status).toBe(200);
    expect((await command({ action: "triage", revision: 2, triage: { ...report, kind: "bug", priority: "normal", owner: "Delivery",
      impact: "Synthetic box quote undercounts", expected: "Two boxes", observed: "One box",
      steps: "Quote five units", fixture: "Synthetic parcel fixture", nextAction: "Verify the synthetic regression" } })).status).toBe(200);
    expect((await command({ action: "link", revision: 3, taskId: "unrelated" })).status).toBe(409);
    const scope = portfolioScope(project, folder)!;
    const task = { id: "partial-box", epicId: "quote", title: "Calculate boxes for partial loads",
      workKind: "bug" as const, owner: "Delivery", priority: "normal" as const, dependsOn: [], criteria: [...DELIVERY_CRITERIA] };
    const at = Date.now();
    savePortfolio(ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: {
      stage: "build", milestones: [{ id: "parcel", title: "Parcel quoting" }],
      epics: [{ id: "quote", milestoneId: "parcel", title: "Box quotes" }], tasks: [task],
    } }, at);
    expect((await command({ action: "link", revision: 3, taskId: task.id })).status).toBe(200);
    async function linkIncident(environment: "dev" | "prod") {
      const followup = await (await f.ingest("synthetic-incident-" + environment)).json();
      const path = "/api/support/cases/" + followup.caseId;
      expect((await f.post(path, { action: "assign", revision: 1, project, customerId: randomUUID() })).status).toBe(200);
      expect((await f.post(path, { action: "triage", revision: 2, triage: {
        ...report, kind: "incident", priority: task.priority, owner: task.owner, environment,
      } })).status).toBe(200);
      expect((await f.post(path, { action: "link", revision: 3, taskId: task.id })).status).toBe(200);
      return path;
    }
    const prodIncident = await linkIncident("prod");
    const devIncident = await linkIncident("dev");
    expect((await command({ action: "accept", revision: 4, evidenceDigest: "a".repeat(64) })).status).toBe(409);

    const todo = ledger.addTodo({ project, folder, brief: portfolioDeliveryBrief(task), createdBy: "company", workClass: "background",
      workKind: "bug", incidentId: 123, size: "standard", acceptance: operatorCriteria(task.criteria) }, Date.now());
    bindPortfolioTodo(ledger, { ...scope, revision: 1, taskId: task.id, delivery: true }, todo, Date.now());
    ledger.updateTodo(todo.id, { status: "done" });
    expect((await show()).outcome.state).toBe("pending");
    ledger.updateTodo(todo.id, { status: "queued" });
    const orderId = "support-fixture-order";
    const candidate = await repair(fixture, { task, todoId: todo.id, orderId }, broken);
    expect(candidate.red.classification).toBe("assertion_failure");
    expect(candidate.dev).toMatchObject({ head: candidate.head, boxes: 2, passed: true });
    const first = await independentlyProbe(fixture, candidate, { trigger: "settle" });
    const proof = ledger.verificationById(first.verificationId)!;
    const verdict = assignVerdict({ end: { kind: "settled" }, claim: ledger.latestClaim(orderId), last: proof, headNow: candidate.head })!;
    expect(verdict.verdict).toBe("ready");
    ledger.recordOutcome(orderId, "done", verdict.reason, Date.now());
    ledger.setOrderEnd(orderId, { verdict: verdict.verdict, headSha: candidate.head, verificationId: proof.id });
    ledger.updateTodo(todo.id, { status: "awaiting-acceptance" });
    expect((await show()).outcome.state).toBe("pending");

    const queue = createTodoQueue({ ledger, registry: f.deps.engine.registry, onFailure: () => "continue" });
    expect(await queue.acceptTodo(todo.id, Date.now())).toContain("accepted");
    const updated = ledger.todoById(todo.id)!;
    const fake = ledger.recordVerification({ ...proof, evidence: proof.evidence.filter(e => !/^base-/.test(e.name)) });
    ledger.updateTodo(todo.id, { passes: Object.fromEntries(Object.entries(updated.passes).map(([key, pass]) =>
      [key, { ...pass, verificationId: fake }])) });
    ledger.setOrderEnd(orderId, { verdict: "ready", verificationId: fake, headSha: candidate.head });
    expect(exactPortfolioProof(ledger, scope, ledger.todoById(todo.id)!, task, ledger.acceptedPolicy(folder))?.verified).toBe(true);
    expect((await show()).outcome.state).toBe("pending");
    ledger.updateTodo(todo.id, { passes: updated.passes });
    ledger.setOrderEnd(orderId, { verdict: "ready", verificationId: proof.id, headSha: candidate.head });
    const verified = await show();
    expect(verified.outcome).toMatchObject({ state: "verified-dev", head: candidate.head, base: fixture.base,
      verification: proof.id });
    const simulated = await (await f.get(devIncident)).json();
    expect(simulated.outcome).toMatchObject({ state: "reproduced-dev", reproduced: true, verification: proof.id });
    expect((await f.post(devIncident, { action: "accept", revision: 4, evidenceDigest: simulated.outcome.digest })).status).toBe(409);
    recoveryMode = "observed";
    observationAt = Date.now();
    const wrongTarget = await (await f.get(prodIncident)).json();
    expect(wrongTarget.outcome).toMatchObject({ state: "reproduced-dev", reproduced: true, verification: proof.id });
    expect((await f.post(prodIncident, { action: "accept", revision: 4, evidenceDigest: wrongTarget.outcome.digest })).status).toBe(409);
    const matchingTarget = await (await f.get(devIncident)).json();
    expect(matchingTarget.outcome).toMatchObject({ state: "observed-recovery", verification: proof.id, recovery: { environment: "dev" } });
    expect((await f.post(devIncident, { action: "accept", revision: 4, evidenceDigest: matchingTarget.outcome.digest })).status).toBe(200);
    expect((await command({ action: "accept", revision: 4, evidenceDigest: verified.outcome.digest })).status).toBe(200);
    expect((await command({ action: "stage", revision: 5, requestId: id, body: "The behavior has been checked in development." })).status).toBe(200);
    const staged = await show();
    const source = staged.sources.items[0];
    const approval = { action: "approve", revision: 6, requestId: id, version: source.reply.version,
      digest: source.reply.digest, acceptanceDigest: staged.case.acceptance.digest };
    expect((await command(approval)).status).toBe(200);

    ledger.setOrderEnd(orderId, { verdict: "ready", verificationId: fake, headSha: candidate.head });
    const superseded = await show();
    expect(superseded.outcome.state).toBe("pending");
    expect(superseded.case.acceptance).toBeNull();
    expect(superseded.sources.items[0].reply.approval).toBeUndefined();
    expect(ledger.orderById(orderId)?.task).not.toContain("PRIVATE_CUSTOMER_INSTRUCTIONS");
    expect(JSON.stringify(ledger.listEvents({ limit: 500 }))).not.toContain("PRIVATE_CUSTOMER_INSTRUCTIONS");
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
}, 100_000);
