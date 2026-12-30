import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { acceptanceDigest, operatorCriteria } from "../src/engine/acceptance";
import { attachTaskDelivery } from "../src/engine/delivery-status";
import { openLedger, type Ledger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createTodoQueue } from "../src/engine/todo-queue";
import { assignVerdict } from "../src/engine/verdict";
import { bindPortfolioTodo, portfolioScope, savePortfolio } from "../src/engine/workspace-portfolio";
import type { PortfolioTask } from "../src/engine/workspace-portfolio-types";
import { exactPortfolioProof, portfolioView } from "../src/engine/workspace-portfolio-view";
import { browserTests } from "./browser-process";
import { DELIVERY_CRITERIA, fixtureGit, independentlyProbe, observeBroken, repair, seed } from "./fixtures/delivery/fixture";
import { writeProof } from "./helpers/shop-rehearsal";

const scale = process.env.NEO_PORTFOLIO_SCALE === "1";
const { check } = browserTests(import.meta.path, scale || existsSync(chromium.executablePath()));
const task: PortfolioTask = {
  id: "partial-box", epicId: "quotes", title: "Calculate boxes for partial loads",
  workKind: "bug", owner: "Delivery", priority: "normal", dependsOn: [], criteria: [...DELIVERY_CRITERIA],
};
const folderId = (index: number) => "parcel-quote-" + String(index + 1).padStart(2, "0");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function admit(root: string, project: string, ledger: Ledger) {
  const folder = join(root, project);
  const fixture = seed({ root, project, folder, ledger });
  const broken = await observeBroken(fixture);
  expect(broken).toMatchObject({ head: fixture.base, status: 200, boxes: 1, passed: false });
  const scope = portfolioScope(project, folder)!;
  const at = Date.now();
  savePortfolio(ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: {
    stage: "build", milestones: [{ id: "parcel", title: "Parcel quoting" }],
    epics: [{ id: "quotes", milestoneId: "parcel", title: "Box quotes" }], tasks: [task],
  } }, at);
  const todo = ledger.addTodo({ project, folder, brief: task.title, createdBy: "company", workClass: "background",
    workKind: "bug", size: "standard", acceptance: operatorCriteria(task.criteria) }, at);
  bindPortfolioTodo(ledger, { ...scope, revision: 1, taskId: task.id }, todo, at);
  return { fixture, broken, scope, todoId: todo.id, orderId: project + "-repair" };
}

type Admitted = Awaited<ReturnType<typeof admit>>;

async function settle(ledger: Ledger, admitted: Admitted) {
  const { fixture, scope, broken, todoId, orderId } = admitted;
  const candidate = await repair(fixture, { task, todoId, orderId }, broken);
  expect(candidate.red).toMatchObject({ classification: "assertion_failure", exit: 1 });
  expect(candidate.dev).toMatchObject({ head: candidate.head, status: 200, boxes: 2, passed: true });
  expect(candidate.head).not.toBe(candidate.base);
  const independent = await independentlyProbe(fixture, candidate, { trigger: "settle" });
  const verification = ledger.verificationById(independent.verificationId)!;
  expect(verification).toMatchObject({
    project: scope.project, folder: scope.folder, orderId, todoId,
    result: "pass", trigger: "settle", baseSha: candidate.base, headSha: candidate.head,
    acceptanceDigest: candidate.acceptanceDigest, policyHash: candidate.policyHash,
  });
  expect(verification.required).toEqual(expect.arrayContaining(["checks", "review", "reproduction", "tester"]));
  expect(verification.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "reproduction", name: "base-1", note: "assertion_failure", ok: true }),
    expect.objectContaining({ kind: "reproduction", name: "head-1", note: "pass", ok: true }),
    expect.objectContaining({ kind: "check", name: "quote-tests", source: "engine", ok: true, exit: 0 }),
    expect.objectContaining({ kind: "review", source: "engine", ok: true }),
  ]));
  expect(independent.checks.map(check => check.name)).toEqual(["quote-tests"]);
  expect(independent.captures.map(capture => capture.name.split(":").at(-1)).sort()).toEqual(["ar", "en"]);
  for (const capture of independent.captures) expect(verification.evidence).toContainEqual(
    expect.objectContaining({ kind: "capture", name: capture.name, sha256: capture.sha256, ok: true }));

  const verdict = assignVerdict({ end: { kind: "settled" }, claim: ledger.latestClaim(orderId), last: verification,
    headNow: fixtureGit(scope.folder, "rev-parse", "HEAD") })!;
  expect(verdict.verdict).toBe("ready");
  ledger.recordOutcome(orderId, "done", verdict.reason, Date.now());
  ledger.setOrderEnd(orderId, { verdict: verdict.verdict, headSha: candidate.head, verificationId: verification.id });
  ledger.updateTodo(todoId, { status: "awaiting-acceptance" });
  return { ...admitted, candidate, verificationId: verification.id, checks: independent.checks, captures: independent.captures };
}

type Settled = Awaited<ReturnType<typeof settle>>;

function workspace(ledger: Ledger, projects: Admitted[]) {
  const now = Date.now() + 1;
  const display = portfolioView(ledger, projects.map(({ scope }) => ({
    name: scope.project, folder: scope.folder, health: "unknown", needs: 0,
  })), [], now);
  expect(display.partial).toBe(false);
  for (const { scope } of projects) {
    const row = display.rows.find(row => row.project === scope.project)!;
    attachTaskDelivery(ledger, row, { ...scope, environment: "dev" }, now, []);
  }
  return display;
}

function exact(ledger: Ledger, { scope, todoId }: Admitted) {
  return exactPortfolioProof(ledger, scope, ledger.todoById(todoId)!, task, ledger.acceptedPolicy(scope.folder));
}

function checkWaiting(ledger: Ledger, waiting: Settled, projects: Admitted[]) {
  expect(exact(ledger, waiting)).toMatchObject({ verified: false });
  const row = workspace(ledger, projects).rows.find(row => row.project === waiting.scope.project)!;
  expect(row.items).toMatchObject([{ taskId: task.id, todoId: waiting.todoId, state: "waiting", reason: "acceptance",
    delivery: { local: "unknown", release: "unknown", behavior: "unknown" } }]);
}

async function accept(ledger: Ledger, queue: ReturnType<typeof createTodoQueue>, settled: Settled) {
  const at = Date.now();
  expect(await queue.acceptTodo(settled.todoId, at)).toContain("accepted");
  expect(ledger.todoById(settled.todoId)?.passes.a1).toEqual({ by: "operator", at, verificationId: settled.verificationId });
  return { ...settled, acceptedAt: at };
}

type Accepted = Awaited<ReturnType<typeof accept>>;

function reconcile(ledger: Ledger, accepted: Accepted[], expectedProjects: string[]) {
  const display = workspace(ledger, accepted);
  expect(display.rows.map(row => row.project).sort()).toEqual(expectedProjects);
  expect(ledger.listTodos({ limit: 11 }).map(todo => todo.id).sort((a, b) => a - b))
    .toEqual(accepted.map(entry => entry.todoId).sort((a, b) => a - b));
  for (const report of [display.daily, display.weekly]) {
    expect(report.rows.map(row => row.project).sort()).toEqual(expectedProjects);
    for (const totals of report.rows) expect(totals).toMatchObject({ verified: 1, failed: 0, unverified: 0, blocked: 0 });
  }
  const attempts = ledger.listEvents({ kind: "bug_flow", limit: 11 });
  const operatorEvents = ledger.listEvents({ kind: "acceptance_accepted", limit: 11 });
  expect(attempts.map(entry => entry.orderId).sort()).toEqual(accepted.map(entry => entry.orderId).sort());
  expect(operatorEvents).toHaveLength(expectedProjects.length);
  const receipts = accepted.map(({ scope, fixture, broken, todoId, orderId, verificationId, candidate, checks, captures, acceptedAt }) => {
    const { project, folder } = scope;
    const todo = ledger.todoById(todoId)!;
    expect(todo).toMatchObject({ project, folder, orderId, status: "done", brief: task.title });
    expect(todo.passes.a1).toEqual({ by: "operator", at: acceptedAt, verificationId });
    expect(operatorEvents).toContainEqual(expect.objectContaining({ orderId, folder, data: { project, id: todoId, verificationId } }));
    expect(ledger.orderById(orderId)).toMatchObject({ id: orderId, source: "neo", folder, task: task.title });
    expect(ledger.orderFacts(orderId)).toMatchObject({
      todoId, verificationId, verdict: "ready", verifyMode: "enforce",
      baseSha: fixture.base, headSha: candidate.head, policyHash: fixture.policyHash,
    });
    const verification = ledger.verificationById(verificationId)!;
    expect(verification).toMatchObject({
      orderId, todoId, project, folder, result: "pass", baseSha: fixture.base, headSha: candidate.head,
      acceptanceDigest: candidate.acceptanceDigest, policyHash: fixture.policyHash,
    });
    for (const capture of captures) {
      const stored = verification.evidence.find(e => e.kind === "capture" && e.name === capture.name)!;
      expect(dirname(stored.ref!)).toBe(join(fixture.cfg.evidenceDir, orderId));
      expect(sha256(readFileSync(stored.ref!))).toBe(capture.sha256);
    }
    expect(acceptanceDigest(todo.acceptance)).toBe(candidate.acceptanceDigest);
    expect(ledger.acceptedPolicy(folder)?.hash).toBe(fixture.policyHash);
    expect(fixtureGit(folder, "rev-parse", "HEAD")).toBe(candidate.head);
    expect(fixtureGit(folder, "status", "--porcelain")).toBe("");
    expect(fixtureGit(folder, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(sha256(readFileSync(join(fixture.root, "repaired-dev-" + project + ".png")))).toBe(candidate.dev.captureSha256);
    expect(exact(ledger, { scope, fixture, broken, todoId, orderId }))
      .toMatchObject({ verified: true, verificationId, checkedRevision: candidate.head });
    const row = display.rows.find(row => row.project === project)!;
    expect(row.stamp).toBe(scope.stamp);
    expect(row.roadmap.tasks).toEqual([task]);
    expect(row.items).toMatchObject([{ taskId: task.id, todoId, verificationId, checkedRevision: candidate.head,
      state: "verified", delivery: { local: "verified", release: "unknown", behavior: "unknown" } }]);

    return {
      project, folderIdentity: scope.stamp, taskId: task.id, todoId, orderId, verificationId, base: fixture.base, candidate: candidate.head,
      acceptanceDigest: candidate.acceptanceDigest, policyHash: fixture.policyHash,
      operatorPass: { by: "operator", at: acceptedAt, verificationId }, verdict: "ready", verification: "pass",
      local: "verified", release: "unknown", behavior: "unknown",
      red: { classification: candidate.red.classification, exit: candidate.red.exit, sha256: candidate.red.sha256 },
      checks, captures, brokenCapture: broken.captureSha256, devCapture: candidate.dev.captureSha256,
    };
  });

  for (const identity of ["project", "folderIdentity", "todoId", "orderId", "verificationId", "base", "candidate"] as const) {
    expect(new Set(receipts.map(receipt => receipt[identity])).size).toBe(expectedProjects.length);
  }
  expect(new Set(accepted.map(({ scope }) => scope.folder)).size).toBe(expectedProjects.length);
  return { receipts, attempts: attempts.length, operatorAcceptances: operatorEvents.length };
}

const rollback = new Error("Discard the incomplete or crossed fixture proof");

function rejectScopedProof(ledger: Ledger, accepted: Accepted[], target: Accepted, mutate: () => void) {
  expect(() => ledger.transaction(() => {
    mutate();
    expect(exact(ledger, target)?.verified).not.toBe(true);
    const display = workspace(ledger, accepted);
    for (const project of accepted) {
      const row = display.rows.find(row => row.project === project.scope.project)!;
      expect(row.items).toHaveLength(1);
      const item = row.items[0]!;
      if (project === target) {
        expect(item).toMatchObject({ state: "unverified", delivery: { local: "unknown", release: "unknown", behavior: "unknown" } });
      } else {
        expect(item).toMatchObject({ state: "verified", verificationId: project.verificationId, checkedRevision: project.candidate.head,
          delivery: { local: "verified", release: "unknown", behavior: "unknown" } });
        expect(exact(ledger, project)).toMatchObject({ verified: true, verificationId: project.verificationId,
          checkedRevision: project.candidate.head });
        expect(ledger.orderFacts(project.orderId).verdict).toBe("ready");
        expect(ledger.todoById(project.todoId)?.passes.a1?.verificationId).toBe(project.verificationId);
      }
    }
    expect(display.daily.rows.filter(row => row.verified === 1)).toHaveLength(accepted.length - 1);
    throw rollback;
  })).toThrow(rollback);
}

function proofControls(ledger: Ledger, accepted: Accepted[]) {
  const target = accepted[0]!;
  const peer = accepted[1];
  if (!peer) {
    rejectScopedProof(ledger, accepted, target, () => ledger.updateTodo(target.todoId, { passes: {} }));
    rejectScopedProof(ledger, accepted, target, () => {
      // Model a replacement pass inside the rollback transaction. Keep only the human pass stale.
      const replacementId = ledger.recordVerification(ledger.verificationById(target.verificationId)!);
      const passes = ledger.todoById(target.todoId)!.passes;
      for (const pass of Object.values(passes)) {
        if (pass.by === "engine") pass.verificationId = replacementId;
      }
      ledger.updateTodo(target.todoId, { passes });
      ledger.setOrderEnd(target.orderId, { verificationId: replacementId });
    });
    return ["missing-operator-pass", "prior-pass-for-replaced-verification"];
  }
  rejectScopedProof(ledger, accepted, target, () => ledger.updateTodo(target.todoId, { orderId: peer.orderId }));
  rejectScopedProof(ledger, accepted, target, () => ledger.setOrderEnd(target.orderId, { verificationId: peer.verificationId }));
  return ["peer-order", "peer-verification"];
}

check(scale
  ? "the shared Workspace ledger reconciles 1, 3 and 10 cumulative synthetic deliveries across reopen"
  : "the shared Workspace ledger requires the current operator pass after reopen", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-pd-"));
  const file = join(root, "ledger.sqlite");
  let ledger: Ledger | undefined;
  try {
    writeFileSync(file, "", { mode: 0o600 });
    ledger = openLedger(file);
    const accepted: Accepted[] = [];
    const cohorts = [];
    let priorReceipts: ReturnType<typeof reconcile>["receipts"] = [];
    const started = performance.now();
    for (const size of scale ? [1, 3, 10] : [1]) {
      const start = performance.now();
      const previous = accepted.length;
      const expectedProjects = Array.from({ length: size }, (_, index) => folderId(index));
      const added: Admitted[] = [];
      for (const project of expectedProjects.slice(previous)) added.push(await admit(root, project, ledger));
      const queuedIds = ledger.listTodos({ statuses: ["queued"], limit: 11 }).map(todo => todo.id);
      expect(queuedIds.sort((a, b) => a - b)).toEqual(added.map(entry => entry.todoId));

      const queue = createTodoQueue({ ledger, registry: createRegistry(), onFailure: () => "continue" });
      const first = await settle(ledger, added[0]!);
      const projects = [...accepted, ...added];
      checkWaiting(ledger, first, projects);
      for (const project of added.slice(1)) {
        const settled = await settle(ledger, project);
        accepted.push(await accept(ledger, queue, settled));
        checkWaiting(ledger, first, projects);
        expect(exact(ledger, settled)).toMatchObject({ verified: true, verificationId: settled.verificationId });
      }
      accepted.splice(previous, 0, await accept(ledger, queue, first));

      ledger.close!();
      ledger = undefined;
      ledger = openLedger(file, { noMigrate: true });
      const negativeControls = proofControls(ledger, accepted);
      const { receipts, attempts, operatorAcceptances } = reconcile(ledger, accepted, expectedProjects);
      expect(receipts.slice(0, previous)).toEqual(priorReceipts);
      priorReceipts = receipts;
      cohorts.push({
        size, newlyAdded: added.length, attemptedNew: attempts - previous, verifiedNew: receipts.length - previous,
        attemptedTotal: attempts, verifiedTotal: receipts.length,
        operatorAcceptancesNew: operatorAcceptances - previous, operatorAcceptancesTotal: operatorAcceptances,
        negativeControls, exactIdentitiesAfterReopen: true, waitedWhilePeerAccepted: added.length > 1,
        elapsedMs: Math.round(performance.now() - start), cumulativeElapsedMs: Math.round(performance.now() - started),
        projects: receipts,
      });
    }
    writeProof("portfolio-delivery", {
      mode: "synthetic", scenario: scale ? "scale" : "focused",
      realTokens: null, realDollars: null, humanActiveMs: null, cohorts,
    });
  } finally {
    ledger?.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}, 110_000);
