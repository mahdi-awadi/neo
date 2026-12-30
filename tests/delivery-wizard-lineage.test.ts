import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { DEFAULT_PLANS_CFG, onRunEndPlans } from "../src/engine/plans";
import { createTodoQueue } from "../src/engine/todo-queue";
import { portfolioScope, readPortfolio } from "../src/engine/workspace-portfolio";
import type { WizardDraft } from "../src/engine/workspace-wizard-types";
import { browserTests } from "./browser-process";
import { DELIVERY_CRITERIA, fixtureGit, observeBroken, repair, seed } from "./fixtures/delivery/fixture";
import { workspaceFixture } from "./workspace-fixture";

const { check } = browserTests(import.meta.path, existsSync(chromium.executablePath()));

check("fixture repair binds the actual approved wizard plan and refuses unrelated or changed files", async () => {
  const f = workspaceFixture("en", true, false, true);
  try {
    const { ledger } = f;
    const project = "parcel-quote";
    const folder = f.folder(project);
    const root = f.deps.engine.cfg.workRoot!;
    const fixture = seed({ root, project, folder, ledger });
    const broken = await observeBroken(fixture);
    const post = (path: string, body: Record<string, unknown>) => f.app.fetch(new Request("https://console.invalid" + path, {
      method: "POST",
      headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token), "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body),
    }));
    async function wizard(body: Record<string, unknown>) {
      const response = await post("/api/workspace/wizard", { environment: "dev", ...body });
      expect(response.status).toBe(200);
      return response.json() as Promise<WizardDraft>;
    }
    const scope = portfolioScope(project, folder)!;
    const started = await wizard({ kind: "start", flow: "bug", project, stamp: scope.stamp });
    const saved = await wizard({ kind: "save", id: started.id, revision: started.revision, step: 2, answers: {
      title: "Handle partial boxes", owner: "Operator", observed: broken.page, expected: "2 boxes",
      reproduction: "Request a quote for five units.", evidence: "Loopback quote API and browser on the base revision.",
      implementation: "Correct the quote calculation.", qa: "Run the existing suite and verify on loopback.",
      acceptance: DELIVERY_CRITERIA[0],
    } });
    const review = await wizard({ kind: "preview", id: saved.id, revision: saved.revision });
    const { plan } = await wizard({ kind: "prepare", id: review.id, revision: review.revision, hash: review.preview!.hash });
    const registry = f.deps.engine.registry;
    const q = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: f.deps.engine.start } });
    q.setLauncher(() => ({ deps: { ...f.deps.engine, workRoot: root, reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
    f.deps.engine.todo = q;
    const planFile = review.preview!.artifacts.find(a => a.kind === "plan")!;
    await onRunEndPlans({ ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: 1, messageId: 2 }) },
      { project, folder, orderId: "wizard-review", chatId: 1 }, { paths: [planFile.path] });
    const busy = registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: f.now }, f.now);
    expect((await post("/api/card-action", { kind: "plan", id: plan!.id, version: 1, stamp: "awaiting", action: "approve" })).ok).toBe(true);
    registry.remove(busy.id);
    const todo = ledger.listTodos({ folder })[0]!;
    expect(todo.status).toBe("queued");
    expect(ledger.planById(plan!.id)).toMatchObject({ status: "executing", todoId: todo.id });
    const task = readPortfolio(ledger, scope).roadmap.tasks.find(t => t.id === review.id)!;
    const identity = { task, planId: plan!.id, todoId: todo.id, orderId: "wizard-repair" };
    await expect(repair(fixture, { ...identity, planId: plan!.id + 1 }, broken)).rejects.toThrow("stale");
    const planPath = join(folder, planFile.path);
    const approvedContents = readFileSync(planPath);
    writeFileSync(planPath, "Changed approval");
    await expect(repair(fixture, identity, broken)).rejects.toThrow("stale");
    writeFileSync(planPath, approvedContents);
    const unrelated = join(folder, " " + planFile.path);
    mkdirSync(dirname(unrelated), { recursive: true });
    writeFileSync(unrelated, "outside the wizard review");
    await expect(repair(fixture, identity, broken)).rejects.toThrow("stale");
    expect(ledger.orderById(identity.orderId)).toBeUndefined();
    expect(existsSync(join(folder, "tests/quote.test.ts"))).toBe(false);
    rmSync(unrelated);
    const repaired = await repair(fixture, identity, broken);
    expect(repaired.dev.passed).toBe(true);
    expect(fixtureGit(folder, "show", "HEAD:" + planFile.path)).toBe(approvedContents.toString().trim());
  } finally { f.stop(); }
}, 45_000);
