import { expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { attachTaskDelivery } from "../src/engine/delivery-status";
import { openLedger } from "../src/engine/ledger";
import { operatorCriteria } from "../src/engine/acceptance";
import { createRegistry } from "../src/engine/registry";
import { createTodoQueue } from "../src/engine/todo-queue";
import { assignVerdict } from "../src/engine/verdict";
import { bindPortfolioTodo, portfolioScope, savePortfolio } from "../src/engine/workspace-portfolio";
import { exactPortfolioProof, portfolioView } from "../src/engine/workspace-portfolio-view";
import { browserTests } from "./browser-process";
import { DELIVERY_CRITERIA, fixtureGit, independentlyProbe, observeBroken, observeCandidate, repair, seed } from "./fixtures/delivery/fixture";

const { check } = browserTests(import.meta.path, existsSync(chromium.executablePath()));

check("delivery verifies a reproduced app defect, a local repair, and a fresh checkout of the exact candidate", async () => {
  const root = mkdtempSync(join(tmpdir(), "neo-delivery-test-"));
  const file = join(root, "ledger.sqlite");
  let ledger = openLedger(file);
  const project = "parcel-quote";
  const folder = join(root, project);
  try {
    const fixture = seed({ root, project, folder, ledger });
    const broken = await observeBroken(fixture);
    expect(broken).toMatchObject({ head: fixture.base, status: 200, boxes: 1, page: "1 box", passed: false });
    expect(broken.captureSha256).toMatch(/^[a-f0-9]{64}$/);

    const scope = portfolioScope(project, folder)!;
    const task = { id: "partial-box", epicId: "quotes", title: "Calculate boxes for partial loads",
      workKind: "bug" as const, owner: "Delivery", priority: "normal" as const, dependsOn: [], criteria: [...DELIVERY_CRITERIA] };
    const at = Date.now();
    savePortfolio(ledger, scope, { revision: 0, stamp: scope.stamp, roadmap: {
      stage: "build", milestones: [{ id: "parcel", title: "Parcel quoting" }],
      epics: [{ id: "quotes", milestoneId: "parcel", title: "Box quotes" }], tasks: [task],
    } }, at);
    const todo = ledger.addTodo({ project, folder, brief: task.title, createdBy: "company", workClass: "background",
      workKind: "bug", size: "standard", acceptance: operatorCriteria(task.criteria) }, at);
    bindPortfolioTodo(ledger, { ...scope, revision: 1, taskId: task.id }, todo, at);
    const orderId = "fixture-order";
    const identity = { task, todoId: todo.id, orderId };
    await expect(repair(fixture, { ...identity, task: { ...task, id: "another-task" } }, broken)).rejects.toThrow("stale");
    await expect(repair(fixture, identity, { ...broken })).rejects.toThrow("stale");
    ledger.updateTodo(todo.id, { status: "done" });
    await expect(repair(fixture, identity, broken)).rejects.toThrow("stale");
    ledger.updateTodo(todo.id, { status: "queued" });
    ledger.recordOrder({ id: orderId, source: "neo", folder, task: todo.brief, chatId: 1, createdAt: at });
    ledger.updateTodo(todo.id, { status: "running", orderId });
    const crossedOrderId = "different-attempt";
    await expect(repair(fixture, { ...identity, orderId: crossedOrderId }, broken)).rejects.toThrow("stale");
    await expect(repair(fixture, identity, broken)).rejects.toThrow("stale");
    expect(ledger.orderById(crossedOrderId)).toBeUndefined();
    expect(ledger.todoById(todo.id)).toMatchObject({ status: "running", orderId, acceptance: todo.acceptance });
    expect(fixtureGit(folder, "status", "--porcelain")).toBe("");
    ledger.setOrderStart(orderId, { todoId: todo.id, workKind: "bug", baseSha: fixture.base,
      policyHash: fixture.policyHash, verifyMode: "enforce" });
    const candidate = await repair(fixture, identity, broken);
    expect(candidate.red.exit).toBe(1);
    expect(candidate.red.classification).toBe("assertion_failure");
    expect(candidate.dev).toMatchObject({ head: candidate.head, status: 200, boxes: 2, page: "2 boxes", passed: true });
    expect(candidate.head).not.toBe(fixture.base);
    await expect(observeCandidate(fixture, fixture.base)).rejects.toThrow("Expected the clean candidate");
    expect(await observeCandidate(fixture, candidate.head)).toMatchObject({
      head: candidate.head, status: 200, boxes: 2, page: "2 boxes", passed: true,
    });

    const first = await independentlyProbe(fixture, candidate, { trigger: "settle" });
    const verification = ledger.verificationById(first.verificationId)!;
    expect(verification).toMatchObject({ result: "pass", headSha: candidate.head, baseSha: candidate.base,
      policyHash: candidate.policyHash, acceptanceDigest: candidate.acceptanceDigest });
    expect(verification.required).toEqual(expect.arrayContaining(["checks", "review", "reproduction", "tester"]));
    expect(verification.evidence).toContainEqual(expect.objectContaining({ kind: "reproduction", name: "base-1", note: "assertion_failure", ok: true }));
    expect(verification.evidence).toContainEqual(expect.objectContaining({ kind: "reproduction", name: "head-1", note: "pass", ok: true }));
    expect(first.captures).toHaveLength(2);
    for (const capture of first.captures) expect(verification.evidence).toContainEqual(
      expect.objectContaining({ kind: "capture", name: capture.name, sha256: capture.sha256 }));
    expect(first.checks).toHaveLength(1);
    const verdict = assignVerdict({ end: { kind: "settled" }, claim: ledger.latestClaim(orderId), last: verification, headNow: candidate.head })!;
    ledger.recordOutcome(orderId, "done", verdict.reason, Date.now());
    ledger.setOrderEnd(orderId, { verdict: verdict.verdict, headSha: candidate.head, verificationId: verification.id });
    ledger.updateTodo(todo.id, { status: "awaiting-acceptance" });
    const queue = createTodoQueue({ ledger, registry: createRegistry(), onFailure: () => "continue" });
    expect(await queue.acceptTodo(todo.id, Date.now())).toContain("accepted");
    expect(ledger.todoById(todo.id)?.passes.a1).toMatchObject({ by: "operator", verificationId: first.verificationId });
    const projection = () => exactPortfolioProof(ledger, scope, ledger.todoById(todo.id)!, task, ledger.acceptedPolicy(folder));
    expect(projection()).toMatchObject({ verified: true, checkedRevision: candidate.head });
    const display = portfolioView(ledger, [{name: project, folder, health: "unknown", needs: 0}], [], Date.now());
    attachTaskDelivery(ledger, display.rows[0]!, {project, folder, environment: "dev"}, Date.now(), []);
    expect(display.rows[0]!.items[0]!.delivery).toMatchObject({local: "verified", release: "unknown", behavior: "unknown"});

    ledger = openLedger(file);
    expect(projection()).toMatchObject({ verified: true, checkedRevision: candidate.head });
    const replay = await independentlyProbe({ ...fixture, ledger }, candidate);
    expect(replay.verificationId).not.toBe(first.verificationId);
    expect(replay.checks).toEqual(first.checks);
    expect(replay.captures).toEqual(first.captures);
    ledger.setOrderEnd(orderId, { verdict: "ready", verificationId: replay.verificationId, headSha: candidate.head });
    expect(projection()).toMatchObject({ verified: false });
    const missing = await independentlyProbe({ ...fixture, ledger }, candidate, { omitCapture: "ar" });
    expect(ledger.verificationById(missing.verificationId)).toMatchObject({
      result: "blocked", reason: expect.stringContaining("tester could not check"),
    });

    // Commit a misleading policy at another head. Its substitute command never runs and never certifies it.
    const policyFile = join(folder, ".neo/checks.json");
    const policy = readFileSync(policyFile);
    writeFileSync(policyFile, JSON.stringify({ version: 1, checks: [{ name: "quote-tests", run: ["bun", "--version"] }] }));
    const revised = () => {
      fixtureGit(folder, "add", "--all");
      fixtureGit(folder, "commit", "-qm", "Exercise a rejected candidate");
      const head = fixtureGit(folder, "rev-parse", "HEAD");
      ledger.recordEvent("claim_recorded", { orderId, folder, data: { ...ledger.latestClaim(orderId), ref: { commit: head } } });
      return { ...candidate, head };
    };
    const tampered = revised();
    await expect(independentlyProbe({ ...fixture, ledger }, candidate)).rejects.toThrow("Candidate does not match");
    const rejected = await independentlyProbe({ ...fixture, ledger }, tampered);
    expect(ledger.verificationById(rejected.verificationId)).toMatchObject({
      result: "fail", findings: expect.arrayContaining([expect.objectContaining({ rule: "policy_changed" })]),
      evidence: expect.arrayContaining([expect.objectContaining({ kind: "check", cmd: ["bun", "--no-env-file", "test", "./tests"] })]),
    });
    writeFileSync(policyFile, policy);
    writeFileSync(join(folder, "quote.ts"), "export const quote = (units: number) => Math.floor(units / 4);\n");
    const regression = await independentlyProbe({ ...fixture, ledger }, revised());
    expect(ledger.verificationById(regression.verificationId)).toMatchObject({
      result: "fail", evidence: expect.arrayContaining([expect.objectContaining({ name: "quote-tests", ok: false, exit: 1 })]),
    });
    expect(fixtureGit(folder, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 100_000);
