import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { MIGRATIONS, migrate } from "../src/engine/ledger-migrations";
import { openLedger } from "../src/engine/ledger";
import { applyPlanAction, DEFAULT_PLANS_CFG, exactPlanApproval, exactPlanHash, headSha, notePlanWritten, onRunEndPlans, planActions, planReviewedDigest, planState, recoverPlanExecutions, reviewHash,
  type EditPlanCard, type PlanRun, type PostPlan } from "../src/engine/plans";
import type { TodoQueue } from "../src/engine/todo-queue";
import { createPlanWatch } from "../src/engine/plan-watch";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const path = "docs/superpowers/plans/insurance.md";
const content = "# Insurance development\n- [ ] Add wallet settings\n";
const operator = { by: { via: "web" as const } };

test("a revised plan cannot reuse the first in-flight Telegram review version", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-plan-first-upload-"));
  const file = join(folder, path);
  const ledger = openLedger(":memory:");
  const upload = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const sent: Array<{ version: number; bytes: string }> = [];
  const postPlan: PostPlan = async (card, _path, _caption, bytes) => {
    const messageId = sent.push({ version: card.version, bytes });
    if (messageId === 1) {
      entered.resolve();
      await upload.promise;
    }
    return { chatId: 1, messageId };
  };
  const deps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan };
  const run = { project: "synthetic", folder, chatId: 1, forceApproval: true };
  const watch = createPlanWatch(deps, () => run);
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    watch.written(path, content, null);
    await entered.promise;
    const revision = content + "\n- [ ] Verify ledger audit\n";
    writeFileSync(file, revision);
    watch.written(path, revision, content);
    upload.resolve();
    await watch.settled();
    await onRunEndPlans(deps, run, { paths: [path] });
    expect(sent).toEqual([{ version: 1, bytes: content }, { version: 2, bytes: revision }]);
    const current = ledger.planByPath(folder, path)!;
    expect(planReviewedDigest(ledger, current)).toBe(exactPlanHash(revision));
    expect((await applyPlanAction(deps, current.id, "approve", sent[0]!.version, operator)).text).toContain("newest is v2");
  } finally {
    upload.resolve();
    await watch.settled();
    ledger.close?.();
    rmSync(folder, { recursive: true, force: true });
  }
});

for (const delivered of [true, false]) {
  test(`adoption uses only the explicitly ${delivered ? "delivered" : "reviewed web"} candidate version`, async () => {
    const folder = mkdtempSync(join(tmpdir(), "neo-plan-adoption-card-"));
    const file = join(folder, path);
    const ledger = openLedger(":memory:");
    const attachments = new Map<number, string>();
    const edits: Array<{ messageId: number; actions: string[] }> = [];
    let allowPost = true;
    const postPlan: PostPlan = async (_card, _path, _caption, bytes) => {
      if (!allowPost) return undefined;
      const messageId = attachments.size + 1;
      attachments.set(messageId, bytes);
      return { chatId: 1, messageId };
    };
    const editPlan: EditPlanCard = async ({ messageId }, card) => {
      edits.push({ messageId, actions: card.actions });
      return true;
    };
    const deps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan, editPlan };
    const run = { project: "synthetic", folder, chatId: 1 };
    try {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, content);
      await onRunEndPlans(deps, run, { paths: [path] });
      expect(attachments.get(1)).toBe(content);
      allowPost = delivered;
      const revision = content + "\n- [ ] Verify ledger audit\n";
      writeFileSync(file, revision);
      await onRunEndPlans(deps, run, { paths: [path] });
      const candidate = ledger.planByPath(folder, path)!;
      expect(planState(candidate)).toBe("candidate");
      expect(planReviewedDigest(ledger, candidate)).toBe(delivered ? exactPlanHash(revision) : undefined);
      edits.length = 0;
      expect((await applyPlanAction(deps, candidate.id, "adopt", candidate.version, operator)).ok).toBe(true);
      const adopted = ledger.planById(candidate.id)!;
      expect(planReviewedDigest(ledger, adopted)).toBe(exactPlanHash(revision));
      if (delivered) {
        expect(attachments.get(2)).toBe(revision);
        expect(adopted.cardMessageId).toBe(2);
        expect(ledger.decisionById(adopted.decisionId!)?.decisionMessageId).toBe(2);
        expect(edits).toEqual([{ messageId: 2, actions: ["approve", "changes", "drop"] }]);
      } else {
        expect(adopted.cardMessageId).toBeUndefined();
        expect(adopted.decisionId).toBeUndefined();
        expect(attachments.get(1)).toBe(content);
        expect(edits).toEqual([]);
      }
    } finally {
      ledger.close?.();
      rmSync(folder, { recursive: true, force: true });
    }
  });
}

test("verified writes survive restart while external edits and concurrent writes remain candidates", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-plan-provenance-"));
  const file = join(folder, path);
  const external = join(folder, "plans/external.md");
  const raced = join(folder, "plans/raced.md");
  const ledgerPath = join(folder, "ledger.sqlite");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "Base");
  const run = { project: "synthetic", folder, chatId: 1, orderId: "order", startSha: headSha(folder) };
  let ledger = openLedger(ledgerPath);
  const deps = () => ({ ledger, cfg: DEFAULT_PLANS_CFG });
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    mkdirSync(join(external, ".."), { recursive: true });
    writeFileSync(external, content);
    const watch = createPlanWatch(deps(), () => run);
    watch.onToolUse("write", "Write", { file_path: file, content });
    writeFileSync(file, content);
    watch.onToolResult("write", false);
    watch.onToolUse("race", "Write", { file_path: raced, content });
    writeFileSync(raced, content + "Concurrent external edit\n");
    watch.onToolResult("race", false);
    await watch.settled();
    await onRunEndPlans(deps(), run, { paths: watch.paths() });
    expect(ledger.planByPath(folder, path)?.source).toBe("neo");
    for (const candidate of ["plans/external.md", "plans/raced.md"]) {
      const row = ledger.planByPath(folder, candidate)!;
      expect(planState(row)).toBe("candidate");
      expect(planActions(row)).toEqual(["adopt", "dismiss"]);
      expect(row.decisionId).toBeUndefined();
      expect((await applyPlanAction(deps(), row.id, "approve", row.version, operator)).ok).toBe(false);
    }
    const original = readFileSync(external);
    const first = ledger.planByPath(folder, "plans/external.md")!;
    expect((await applyPlanAction(deps(), first.id, "dismiss", first.version, operator)).ok).toBe(true);
    expect(readFileSync(external)).toEqual(original);

    ledger.close?.();
    ledger = openLedger(ledgerPath);
    await onRunEndPlans(deps(), run);
    expect(planState(ledger.planById(first.id)!)).toBe("dismissed");
    const neo = ledger.planByPath(folder, path)!;
    expect(neo.source).toBe("neo");
    writeFileSync(file, content.replace("[ ]", "[x]"));
    await onRunEndPlans(deps(), run, { paths: [path] });
    const updated = ledger.planById(neo.id)!;
    expect(planState(updated)).toBe("candidate");
    expect((await applyPlanAction(deps(), neo.id, "adopt", neo.version, operator)).ok).toBe(false);
    expect((await applyPlanAction(deps(), neo.id, "adopt", updated.version, operator)).ok).toBe(true);
    const adopted = ledger.planById(neo.id)!;
    expect(adopted.source).toBe("adopted");
    expect(adopted.todoId).toBeUndefined();
    writeFileSync(file, content);
    expect((await applyPlanAction(deps(), neo.id, "approve", adopted.version, operator)).ok).toBe(false);
    await onRunEndPlans(deps(), run);
    const revised = ledger.planById(neo.id)!;
    expect(planState(revised)).toBe("candidate");
    expect((await applyPlanAction(deps(), revised.id, "adopt", revised.version, operator)).ok).toBe(true);
    const approved = ledger.planById(neo.id)!;
    const submits: Array<Parameters<TodoQueue["submit"]>[0]> = [];
    const todo = {
      launcher: () => ({ deps: {}, replyChat: 1 }),
      submit: async (request: Parameters<TodoQueue["submit"]>[0]) => {
        submits.push(request);
        const todo = ledger.addTodo({ project: run.project, folder, brief: request.brief, workClass: "interactive",
          createdBy: "operator", planId: request.planId });
        ledger.upsertPlan({ ...approved, status: "executing", todoId: todo.id });
        request.onMainAccepted?.(todo.id);
        return "Queued";
      },
    } as unknown as TodoQueue;
    expect((await applyPlanAction({ ...deps(), todo }, approved.id, "approve", undefined, operator)).ok).toBe(false);
    expect((await applyPlanAction({ ...deps(), todo }, approved.id, "approve", approved.version, operator)).ok).toBe(true);
    expect(submits).toHaveLength(1);
    expect(submits[0]?.planApproval).toEqual({ planId: approved.id, project: run.project, folder, path,
      sha256: approved.exactSha256!, version: approved.version });
  } finally {
    ledger.close?.();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("plan adoption, dismissal and cancellation have distinct English and Arabic labels", () => {
  for (const lang of [en, ar]) {
    const labels = lang.threads.planAction;
    expect(new Set([labels.adopt, labels.dismiss, labels.drop]).size).toBe(3);
    expect(lang.item.plan.confirmDismiss).toBeTruthy();
    expect(lang.item.plan.confirmAdopt).toBeTruthy();
  }
});

test("cancelling a Neo plan archives a verified copy and retains the original", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-plan-cancel-"));
  const file = join(folder, path);
  const ledger = openLedger(":memory:");
  const deps = { ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: 1, messageId: 3 }) };
  const run = { project: "synthetic", folder, chatId: 1, forceApproval: true };
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    const watch = createPlanWatch(deps, () => run);
    writeFileSync(file, content);
    watch.written(path, content, null);
    await watch.settled();
    const row = ledger.planByPath(folder, path)!;
    const cancelled = await applyPlanAction(deps, row.id, "drop", row.version, operator);
    expect(cancelled.text).toContain("archived");
    expect(readFileSync(join(folder, "docs/superpowers/archive/insurance.md"), "utf8")).toBe(content);
    expect(readFileSync(file, "utf8")).toBe(content);
  } finally {
    ledger.close?.();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("migration preserves a legacy approval and cancellation keeps its unverified file", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-plan-legacy-"));
  const file = join(folder, path);
  const ledgerPath = join(folder, "ledger.sqlite");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  const db = new Database(ledgerPath);
  migrate(db, { path: ledgerPath, migrations: MIGRATIONS.filter(m => m.version < 40) });
  db.run("INSERT INTO plans (project, folder, path, title, sha256, status, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 'approved', 1, 1, 2)",
    ["synthetic", folder, path, "Legacy", reviewHash(content)]);
  db.close();
  const ledger = openLedger(ledgerPath);
  try {
    const deps = { ledger, cfg: DEFAULT_PLANS_CFG };
    const run = { project: "synthetic", folder, chatId: 1 };
    await onRunEndPlans(deps, run, { paths: [path] });
    const approved = ledger.planByPath(folder, path)!;
    expect(approved).toMatchObject({ status: "approved", version: 2 });
    expect(approved.source).toBeUndefined();
    expect((await applyPlanAction(deps, approved.id, "drop", 2, operator)).ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(content);
  } finally {
    ledger.close?.();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("legacy unapproved cards require candidate review and a separate exact approval", async () => {
  const folder = mkdtempSync(join(tmpdir(), "neo-plan-renew-review-"));
  const file = join(folder, path);
  const ledger = openLedger(":memory:");
  const submissions: unknown[] = [];
  const deps = { ledger, cfg: DEFAULT_PLANS_CFG, todo: {
    launcher: () => ({ deps: {}, replyChat: 1 }),
    submit: async (approval: unknown) => { submissions.push(approval); return "queued"; },
  } as unknown as TodoQueue };
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    for (const action of ["approve", "execute", "anyway", "after"] as const) {
      const legacy = ledger.upsertPlan({ project: "synthetic", folder, path, title: "Legacy",
        sha256: reviewHash(content), status: "sent", gate: "approval", stepsDone: 0, stepsTotal: 1,
        version: 2, sentSha256: reviewHash(content) });
      expect((await applyPlanAction(deps, legacy.id, action, legacy.version, operator)).ok).toBe(false);
    }
    expect(submissions).toEqual([]);
    await onRunEndPlans(deps, { project: "synthetic", folder, chatId: 1 }, { paths: [path] });
    const candidate = ledger.planByPath(folder, path)!;
    expect(candidate).toMatchObject({ source: "external", version: 3, status: "draft" });
    expect((await applyPlanAction(deps, candidate.id, "adopt", candidate.version, operator)).ok).toBe(true);
    expect(submissions).toEqual([]);
    expect(ledger.planById(candidate.id)).toMatchObject({ source: "adopted", version: 4, status: "sent" });
  } finally {
    ledger.close?.();
    rmSync(folder, { recursive: true, force: true });
  }
});

const correctivePlan = "docs/superpowers/plans/corrective.md";
const correctiveSpec = "docs/superpowers/specs/corrective.md";
const correctiveDocuments = [
  [correctivePlan, "# Corrective implementation\n\n[Spec](../specs/corrective.md)\n\n- [ ] Correct the startup label\n- [ ] Check the result\n"],
  [correctiveSpec, "# Corrective design\n\nCorrect the startup label.\n"],
] as const;
const parkedDocuments = [
  ["docs/superpowers/plans/parked.md", "# Parked implementation\n\n[Spec](../specs/parked.md)\n\n- [ ] Prepare the access rules\n"],
  ["docs/superpowers/specs/parked.md", "# Parked design\n\nPrepare the access rules.\n"],
] as const;

function executedPlanFixture() {
  const root = mkdtempSync(join(tmpdir(), "neo-executed-plans-"));
  const folder = join(root, "project");
  mkdirSync(folder);
  const db = join(root, "ledger.sqlite");
  let ledger = openLedger(db);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
  const commit = (title: string) => {
    git("add", "--all");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", title);
    return git("rev-parse", "HEAD");
  };
  const write = (relative: string, bytes: string) => {
    const file = join(folder, relative);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, bytes);
  };
  git("init", "-q");
  write("src/start.ts", 'export const label = "old";\n');
  commit("Baseline");
  const posts: Array<{ path: string; version: number; actions: string[]; bytes: string; messageId: number }> = [];
  const postPlan: PostPlan = async (card, absolutePath, _caption, bytes) => {
    const messageId = posts.length + 1;
    posts.push({ path: relative(folder, absolutePath), version: card.version, actions: card.actions, bytes, messageId });
    return { chatId: 1, messageId };
  };
  const edits: Array<{ messageId: number; actions: string[] }> = [];
  const editPlan: EditPlanCard = async ({ messageId }, card) => {
    edits.push({ messageId, actions: card.actions });
    return true;
  };
  const submissions: unknown[] = [];
  const todo = {
    launcher: () => ({ deps: {}, replyChat: 1 }),
    submit: async (request: unknown) => { submissions.push(request); return "Queued"; },
  } as unknown as TodoQueue;
  const deps = () => ({ ledger, cfg: DEFAULT_PLANS_CFG, postPlan, editPlan, todo });
  const begin = (orderId: string): PlanRun & { orderId: string; startSha: string; todoId: number } => {
    const project = "synthetic";
    const startSha = git("rev-parse", "HEAD");
    const task = ledger.addTodo({ project, folder, brief: orderId, workClass: "interactive",
      createdBy: "operator", workKind: "bug" });
    ledger.recordOrder({ id: orderId, folder, source: "neo", task: orderId, chatId: 1, createdAt: 1 });
    ledger.setOrderStart(orderId, { todoId: task.id, verifyMode: "observe", workKind: "bug", baseSha: startSha });
    ledger.updateTodo(task.id, { orderId, status: "running", startedAt: 2 });
    return { project, folder, startSha, orderId, chatId: 1, todoId: task.id };
  };
  const verifiedWrite = async (run: PlanRun, relative: string, bytes: string, previous: string | null = null) => {
    write(relative, bytes);
    const result = notePlanWritten(deps(), run, relative, {
      writtenContent: bytes, previousContent: previous, stream: false, mayHold: false,
    });
    expect(result).toBeDefined();
    await result?.sent;
  };
  const ownCommit = (run: ReturnType<typeof begin>, title: string) => {
    const sha = commit(title);
    ledger.recordRunCommits([{ folder, orderId: run.orderId, todoId: run.todoId, sha,
      committedAt: 3, at: 4 }]);
    return sha;
  };
  const finish = (run: ReturnType<typeof begin>) => {
    ledger.recordOutcome(run.orderId, "done", "Worker finished", 5);
    ledger.setOrderEnd(run.orderId, { headSha: git("rev-parse", "HEAD") });
    ledger.updateTodo(run.todoId, { status: "done", endedAt: 5 });
  };
  const settle = (run: ReturnType<typeof begin>, head: string, verdict: "ready" | "blocked") => {
    const checking = verdict === "ready";
    const verificationId = checking
      ? ledger.recordVerification({ orderId: run.orderId, todoId: run.todoId, folder, project: run.project,
        workKind: "bug", trigger: "observe", headSha: head, baseSha: run.startSha, envId: "fixture",
        required: ["checks", "review"], result: "pass", reason: "all checks passed", evidence: [], findings: [],
        startedAt: 6, endedAt: 7 })
      : undefined;
    const reason = checking ? "all checks passed" : "frozen checks remain blocked";
    ledger.setOrderEnd(run.orderId, { headSha: head, verdict, verdictReason: reason, verificationId,
      claim: { status: verdict, summary: reason, ran: [], changed: [], ref: { commit: head }, risks: [], assumptions: [] } });
  };
  const rediscover = (run: PlanRun, documents: readonly (readonly [string, string])[]) =>
    onRunEndPlans(deps(), run, { paths: documents.map(([relative]) => relative) });
  const row = (relative: string) => ledger.planByPath(folder, relative)!;
  return {
    folder, deps, begin, write, verifiedWrite, ownCommit, finish, settle, rediscover, row, posts, edits, submissions,
    reopen() { ledger.close?.(); ledger = openLedger(db); },
    close() { ledger.close?.(); rmSync(root, { force: true, recursive: true }); },
  };
}

for (const [verdict, expected] of [["ready", "done"], ["blocked", "verification-blocked"]] as const) {
  test(`an executed spec and plan retain their ${expected} outcome after restart without a new build`, async () => {
    const f = executedPlanFixture();
    try {
      const parked = f.begin("design-only");
      for (const [relative, bytes] of parkedDocuments) await f.verifiedWrite(parked, relative, bytes);
      const parkedHead = f.ownCommit(parked, "Parked design and implementation proposal");
      f.finish(parked);
      f.settle(parked, parkedHead, "blocked");
      await f.rediscover(parked, parkedDocuments);
      const before = parkedDocuments.map(([relative]) => f.row(relative));
      for (const row of before) expect(planActions(row)).toContain("approve");

      const correction = f.begin("corrective-build");
      for (const [relative, bytes] of correctiveDocuments) await f.verifiedWrite(correction, relative, bytes);
      f.ownCommit(correction, "Describe the correction");
      f.write("src/start.ts", 'export const label = "corrected";\n');
      const head = f.ownCommit(correction, "Implement the correction");
      await f.rediscover(correction, correctiveDocuments);
      const cards = correctiveDocuments.map(([relative]) => f.row(relative));
      f.finish(correction);
      for (const card of cards) {
        expect(exactPlanApproval(f.deps(), card, card.version)).toBeDefined();
        expect((await applyPlanAction(f.deps(), card.id, "approve", card.version, operator)).ok).toBe(false);
      }
      expect(f.submissions).toEqual([]);
      f.settle(correction, head, verdict);

      f.reopen();
      await recoverPlanExecutions(f.deps());
      await recoverPlanExecutions(f.deps());
      await f.rediscover(correction, correctiveDocuments);
      expect(parkedDocuments.map(([relative]) => f.row(relative))).toEqual(before);
      for (const [index, [relative, bytes]] of correctiveDocuments.entries()) {
        const row = f.row(relative);
        const prior = cards[index]!;
        expect(planState(row)).toBe(expected);
        expect(planActions(row)).toEqual([]);
        expect(row).toMatchObject({ id: prior.id, version: prior.version, exactSha256: exactPlanHash(bytes) });
        if (prior.decisionId) expect(f.deps().ledger.decisionById(prior.decisionId)?.status).not.toBe("open");
        expect(exactPlanApproval(f.deps(), row, row.version)).toBeUndefined();
        for (const action of ["approve", "execute", "anyway", "after"] as const) {
          expect((await applyPlanAction(f.deps(), row.id, action, prior.version, operator)).ok).toBe(false);
        }
        expect(readFileSync(join(f.folder, relative), "utf8")).toBe(bytes);
        const deliveries = f.posts.filter(post => post.path === relative);
        expect(deliveries).toHaveLength(prior.cardMessageId === undefined ? 0 : 1);
        if (prior.cardMessageId !== undefined) {
          expect(deliveries[0]).toMatchObject({ version: prior.version, messageId: prior.cardMessageId, bytes });
          expect(planReviewedDigest(f.deps().ledger, prior)).toBe(exactPlanHash(bytes));
          if (deliveries[0]!.actions.includes("approve")) {
            expect(f.edits.findLast(edit => edit.messageId === prior.cardMessageId)?.actions).toEqual([]);
          }
        }
      }
      expect(f.submissions).toEqual([]);
      expect(f.deps().ledger.listTodos({ folder: f.folder })).toHaveLength(2);
    } finally {
      f.close();
    }
  });
}

test("a completed plan-only observe run without a verdict can still approve its exact plan", async () => {
  const f = executedPlanFixture();
  try {
    const [path, bytes] = parkedDocuments[0];
    const review = f.begin("design-only-no-observation");
    await f.verifiedWrite(review, path, bytes);
    f.ownCommit(review, "Write the design-only review");
    f.finish(review);
    f.reopen();
    await recoverPlanExecutions(f.deps());
    await f.rediscover(review, [parkedDocuments[0]]);
    const card = f.row(path);
    expect(planState(card)).toBe("awaiting");
    expect(exactPlanApproval(f.deps(), card, card.version)).toBeDefined();
    await applyPlanAction(f.deps(), card.id, "approve", card.version, operator);
    expect(f.submissions).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("an explicitly new review authored after the implementation keeps its approval", async () => {
  const f = executedPlanFixture();
  try {
    const task = f.begin("implementation-then-follow-up");
    f.write("src/start.ts", 'export const label = "corrected";\n');
    f.ownCommit(task, "Implement the authorized correction");
    for (const [path, bytes] of correctiveDocuments) await f.verifiedWrite(task, path, bytes);
    const head = f.ownCommit(task, "Describe a follow-up that has not been built");
    f.finish(task);
    f.settle(task, head, "ready");
    await f.rediscover(task, correctiveDocuments);
    const card = f.row(correctivePlan);
    expect(planState(card)).toBe("awaiting");
    expect(exactPlanApproval(f.deps(), card, card.version)).toBeDefined();
    await applyPlanAction(f.deps(), card.id, "approve", card.version, operator);
    expect(f.submissions).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("a legacy card with unknown exact bytes cannot offer a second build for its blocked owner", async () => {
  const f = executedPlanFixture();
  try {
    const correction = f.begin("legacy-build");
    for (const [relative, bytes] of correctiveDocuments) f.write(relative, bytes);
    f.ownCommit(correction, "Describe the legacy correction");
    f.write("src/start.ts", 'export const label = "corrected";\n');
    const head = f.ownCommit(correction, "Implement the legacy correction");
    f.finish(correction);
    f.settle(correction, head, "blocked");
    const { ledger } = f.deps();
    const legacy = correctiveDocuments.map(([relative, bytes], index) => {
      const cardMessageId = 11 + index;
      const decisionId = ledger.openDecision({ kind: "decision", project: correction.project, folder: f.folder,
        orderId: correction.orderId, chatId: 1, question: "Approve & build the legacy correction?",
        options: ["Approve & build", "Changes", "Cancel plan"] });
      ledger.setDecisionMessage(decisionId, 1, cardMessageId);
      return ledger.upsertPlan({
        project: correction.project, folder: f.folder, path: relative, title: "Legacy correction",
        orderId: correction.orderId, status: "sent", gate: "approval", version: 1, sha256: reviewHash(bytes),
        stepsTotal: relative === correctivePlan ? 2 : 0, stepsDone: 0, decisionId,
        sentSha256: reviewHash(bytes), cardChatId: 1, cardMessageId,
      });
    });

    f.reopen();
    await recoverPlanExecutions(f.deps());
    for (const card of legacy) {
      const row = f.row(card.path);
      expect(planState(row)).toBe("reconciliation-blocked");
      expect(planActions(row)).toEqual([]);
      expect(row).toMatchObject({ id: card.id, version: 1, sha256: card.sha256, orderId: correction.orderId,
        cardChatId: card.cardChatId, cardMessageId: card.cardMessageId });
      expect(row.exactSha256).toBeUndefined();
      expect(planReviewedDigest(f.deps().ledger, row)).toBeUndefined();
      expect(f.deps().ledger.decisionById(card.decisionId!)?.status).not.toBe("open");
      expect(f.edits.findLast(edit => edit.messageId === card.cardMessageId)?.actions).toEqual([]);
      expect((await applyPlanAction(f.deps(), row.id, "approve", card.version, operator)).ok).toBe(false);
    }
    expect(f.posts).toEqual([]);
    expect(f.submissions).toEqual([]);
    const [path, bytes] = correctiveDocuments[0];
    const prior = f.row(path);
    const revised = bytes.replace("[ ]", "[x]");
    f.write(path, revised);
    await f.rediscover(correction, [[path, revised]]);
    const candidate = f.row(path);
    expect(planState(candidate)).toBe("candidate");
    expect(candidate.version).toBeGreaterThan(prior.version);
    expect(candidate.exactSha256).toBe(exactPlanHash(revised));
    expect(planReviewedDigest(f.deps().ledger, prior)).toBeUndefined();
    expect(f.deps().ledger.getMeta(`plan-history:${prior.id}:${prior.version}:${prior.sha256}`)?.value).toEqual(prior);
  } finally {
    f.close();
  }
});

test("a verified checkbox-only revision of an executed plan needs fresh review", async () => {
  const f = executedPlanFixture();
  try {
    const [relative, bytes] = correctiveDocuments[0];
    const correction = f.begin("older-build");
    for (const [document, content] of correctiveDocuments) await f.verifiedWrite(correction, document, content);
    f.ownCommit(correction, "Describe the correction");
    f.write("src/start.ts", 'export const label = "corrected";\n');
    const head = f.ownCommit(correction, "Implement the correction");
    await f.rediscover(correction, correctiveDocuments);
    f.finish(correction);
    f.settle(correction, head, "ready");
    await f.rediscover(correction, correctiveDocuments);
    const historical = f.row(relative);
    expect(planState(historical)).toBe("done");

    const revision = bytes.replace("[ ]", "[x]");
    const reviewing = f.begin("new-review");
    await f.verifiedWrite(reviewing, relative, revision, bytes);
    const reviewHead = f.ownCommit(reviewing, "Revise the plan");
    f.finish(reviewing);
    f.settle(reviewing, reviewHead, "blocked");
    await f.rediscover(reviewing, [[relative, revision]]);
    const current = f.row(relative);
    expect(current.version).toBeGreaterThan(historical.version);
    expect(current.orderId).toBe(reviewing.orderId);
    expect(planState(current)).toBe("awaiting");
    expect(planActions(current)).toContain("approve");
    expect(exactPlanApproval(f.deps(), current, current.version)?.sha256).toBe(exactPlanHash(revision));
    expect((await applyPlanAction(f.deps(), current.id, "approve", historical.version, operator)).ok).toBe(false);
    expect(f.submissions).toEqual([]);
  } finally {
    f.close();
  }
});

test("one landed implementation cannot settle two independent design units with the same author", async () => {
  const f = executedPlanFixture();
  try {
    const correction = f.begin("ambiguous-build");
    const documents = [...correctiveDocuments, ...parkedDocuments];
    for (const [relative, bytes] of documents) await f.verifiedWrite(correction, relative, bytes);
    f.ownCommit(correction, "Describe two units");
    f.write("src/start.ts", 'export const label = "corrected";\n');
    const head = f.ownCommit(correction, "Implement one unit");
    await f.rediscover(correction, documents);
    f.finish(correction);
    f.settle(correction, head, "ready");

    await recoverPlanExecutions(f.deps());
    for (const [relative] of documents) {
      const current = f.row(relative);
      expect(planState(current)).toBe("reconciliation");
      expect(planActions(current)).toEqual([]);
      expect((await applyPlanAction(f.deps(), current.id, "approve", current.version, operator)).ok).toBe(false);
    }
    expect(f.submissions).toEqual([]);
  } finally {
    f.close();
  }
});
