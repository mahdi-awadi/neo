import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { MIGRATIONS, migrate } from "../src/engine/ledger-migrations";
import { openLedger } from "../src/engine/ledger";
import { applyPlanAction, DEFAULT_PLANS_CFG, exactPlanHash, headSha, onRunEndPlans, planActions, planReviewedDigest, planState, reviewHash,
  type EditPlanCard, type PostPlan } from "../src/engine/plans";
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
