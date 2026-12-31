import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWebApp } from "../src/frontends/web";
import { openLedger } from "../src/engine/ledger";
import { readMdFilesCfg } from "../src/engine/md-file";
import type { WizardDraft, WizardIndex } from "../src/engine/workspace-wizard-types";
import { workspaceFixture } from "./workspace-fixture";

function wizard(disk = false) {
  const f = workspaceFixture("en", true, false, disk);
  const post = (body: Record<string, unknown>, app = f.app) => app.fetch(new Request("https://console.invalid/api/workspace/wizard", {
    method: "POST",
    headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
      "x-neo-csrf": f.deps.sessions.csrf(f.token), "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ environment: "dev", ...body }),
  }));
  async function draft(body: Record<string, unknown>, app = f.app) {
    const response = await post(body, app);
    expect(response.status).toBe(200);
    return response.json() as Promise<WizardDraft>;
  }
  async function index() {
    const response = await post({ kind: "list" });
    expect(response.status).toBe(200);
    return response.json() as Promise<WizardIndex>;
  }
  return { ...f, draft, index, post };
}

test("new project draft survives a file-ledger restart and enforces revision and request bounds", async () => {
  const f = wizard(true);
  try {
    expect((await f.index()).targets).toEqual([]);
    const project = "green-notes";
    const started = await f.draft({ kind: "start", flow: "new", project });
    const saved = await f.draft({ kind: "save", id: started.id, revision: started.revision, step: 1,
      answers: { idea: "Organize field notes by trip" } });
    const reopened = openLedger(f.path);
    const app = createWebApp({ ...f.deps, engine: { ...f.deps.engine, ledger: reopened } });
    expect(await f.draft({ kind: "open", id: saved.id }, app)).toEqual(saved);
    expect((await f.post({ kind: "preview", id: saved.id, revision: saved.revision }, app)).status).toBe(400);
    expect((await f.post({ kind: "save", id: saved.id, revision: started.revision, step: 0, answers: {} }, app)).status).toBe(409);
    expect((await f.post({ kind: "list", environment: "production" })).status).toBe(400);
    expect((await f.post({ kind: "list", folder: f.folder(project) })).status).toBe(400);
    expect((await f.post({ kind: "list", extra: "x".repeat(33_000) })).status).toBe(413);
    expect(existsSync(f.folder(project))).toBe(false);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("import inspects bounded repository facts, keeps overrides and rejects replacement checkouts", async () => {
  const f = wizard();
  try {
    const project = "local-tool";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"), { recursive: true });
    writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(folder, ".env"), "SECRET=NEVER_SURFACE_THIS_CANARY");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { react: "canary", "untrusted-name": "canary" },
      scripts: { test: "NEVER_SURFACE_THIS_CANARY" } }));
    const target = (await f.index()).targets.find(t => t.project === project)!;
    expect(target.stamp).toMatch(/^[a-f0-9]{64}$/);
    const started = await f.draft({ kind: "start", flow: "import", ...target });
    expect(JSON.stringify(started)).not.toContain("canary");
    expect(JSON.stringify(started.facts)).toContain("React");
    const saved = await f.draft({ kind: "save", id: started.id, revision: started.revision, step: 1,
      answers: { architecture: "Custom native frontend" } });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { next: "canary" } }));
    const scanned = await f.draft({ kind: "rescan", id: saved.id, revision: saved.revision });
    expect(scanned.answers).toEqual(saved.answers);
    expect(JSON.stringify(scanned.facts)).toContain("Next.js");
    renameSync(folder, folder + "-old");
    mkdirSync(join(folder, ".git"), { recursive: true });
    expect((await f.post({ kind: "open", id: saved.id })).status).toBe(409);
    expect((await f.index()).drafts.map(d => d.id)).not.toContain(saved.id);
  } finally { f.stop(); }
});

const newAnswers = {
  title: "Green Notes", owner: "Operator", idea: "Organize notes by trip", requirements: "Keep private notes",
  market: "Individual field researchers", scope: "Offline note taking", architecture: "Bun service",
  data: "Local notes", security: "Local operator only", ux: "Keyboard and small screens", infrastructure: "Local container",
  integrations: "None", runner: "bun", acceptance: "A private note can be recovered after restart.",
};

test("prepare publishes exact reviewed artifacts once, preserving existing catalogue and refusing unsafe parents", async () => {
  const f = wizard();
  try {
    const project = "green-notes";
    const folder = f.folder(project);
    const started = await f.draft({ kind: "start", flow: "new", project });
    const saved = await f.draft({ kind: "save", id: started.id, revision: started.revision, step: 5, answers: newAnswers });
    const reviewed = await f.draft({ kind: "preview", id: saved.id, revision: saved.revision });
    expect(reviewed.preview?.createsProject).toBe(true);
    expect(reviewed.preview?.artifacts.map(a => a.kind).sort()).toEqual(
      ["adr", "backlog", "catalog", "checks", "diagram", "manifest", "plan", "prd", "runbook"]);
    expect(existsSync(folder)).toBe(false);
    const prepare = { kind: "prepare", id: reviewed.id, revision: reviewed.revision, hash: reviewed.preview!.hash };
    const prepared = await f.draft(prepare);
    expect(prepared.preview).toEqual(reviewed.preview);
    for (const artifact of reviewed.preview!.artifacts) {
      expect(readFileSync(join(folder, artifact.path), "utf8")).toBe(artifact.content!);
    }
    expect(prepared.plan).toMatchObject({ version: 0, state: "draft", canApprove: true, canDrop: true });
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    expect((await f.post(prepare)).status).toBe(409);
    const [target] = (await f.index()).targets.filter(t => t.project === project);
    const bug = await f.draft({ kind: "start", flow: "bug", ...target });
    const bugReady = await f.draft({ kind: "save", id: bug.id, revision: bug.revision, step: 2, answers: {
      title: "Repair export", owner: "Operator", observed: "Export drops the last row", expected: "All rows export",
      evidence: "Two sample rows produce one CSV row", reproduction: "Export a note with two rows",
      acceptance: "Both rows are present in the CSV.",
    } });
    const bugReview = await f.draft({ kind: "preview", id: bug.id, revision: bugReady.revision });
    symlinkSync(f.folder("shop-api"), join(folder, "docs", "neo", bug.id));
    expect((await f.post({ kind: "prepare", id: bug.id, revision: bugReview.revision, hash: bugReview.preview!.hash })).status).toBe(409);
    expect(f.ledger.listPlans(project, 20)).toHaveLength(1);
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("the real versioned card queues one approved wizard task and rechecks it on launch", async () => {
  const { createTodoQueue } = await import("../src/engine/todo-queue");
  const { readPortfolio, portfolioScope } = await import("../src/engine/workspace-portfolio");
  const { DEFAULT_PLANS_CFG, onRunEndPlans } = await import("../src/engine/plans");
  const f = wizard(true);
  try {
    const project = "queued-notes";
    const folder = f.folder(project);
    const registry = f.deps.engine.registry;
    const queue = (ledger: typeof f.ledger) => {
      const q = createTodoQueue({ ledger, registry, onFailure: () => "continue",
        dispatchOpts: { start: f.deps.engine.start, now: () => f.now } });
      q.setLauncher(() => ({ deps: { ...f.deps.engine, ledger, workRoot: f.deps.engine.cfg.workRoot,
        reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
      return q;
    };
    f.deps.engine.todo = queue(f.ledger);
    const open = await f.draft({ kind: "start", flow: "new", project });
    const saved = await f.draft({ kind: "save", id: open.id, revision: open.revision, step: 5, answers: newAnswers });
    const review = await f.draft({ kind: "preview", id: open.id, revision: saved.revision });
    const { plan } = await f.draft({ kind: "prepare", id: open.id, revision: review.revision, hash: review.preview!.hash });
    const card = (version = 1, stamp = "awaiting") => f.app.fetch(new Request("https://console.invalid/api/card-action", {
      method: "POST", headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token) },
      body: JSON.stringify({ kind: "plan", id: plan!.id, version, stamp, action: "approve" }),
    }));
    const planFile = review.preview!.artifacts.find(a => a.kind === "plan")!;
    let failedVersion: number | undefined;
    await onRunEndPlans({ ledger: f.ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async delivery => {
      failedVersion = delivery.version;
      return undefined;
    } }, { project, folder, orderId: "fixture-delivery", chatId: 1 }, { paths: [planFile.path] });
    expect(failedVersion).toBe(1);
    const stillPrepared = await f.draft({ kind: "open", id: open.id });
    expect(stillPrepared.plan).toMatchObject({ version: 0, state: "draft", canApprove: true });
    expect(stillPrepared.preview?.hash).toBe(review.preview!.hash);
    expect(readFileSync(join(folder, planFile.path), "utf8")).toBe(planFile.content!);
    await onRunEndPlans({ ledger: f.ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: 1, messageId: 2 }) },
      { project, folder, orderId: "fixture-delivery", chatId: 1 }, { paths: [planFile.path] });
    expect((await f.draft({ kind: "open", id: open.id })).plan).toMatchObject({ version: 1, state: "awaiting", canApprove: true });
    const sent = f.ledger.planById(plan!.id)!;
    f.deps.engine.cfg.mdFiles = readMdFilesCfg(undefined, f.deps.engine.cfg.workRoot);
    const planUrl = `/md-file?path=${encodeURIComponent(join(folder, planFile.path))}&plan=${sent.id}&version=${sent.version}`;
    const detail = await f.request(`/api/item?ref=dec:${sent.decisionId}`);
    expect(await detail.json()).toMatchObject({ type: "plan", plan: { id: sent.id, exactPreview: true } });
    expect((await f.request(planUrl + "&view=html")).status).toBe(200);
    expect(await (await f.request(planUrl)).text()).toBe(planFile.content!);
    expect((await card(0, "draft")).ok).toBe(false);
    const verify = f.deps.sessions.verify;
    let approvalStream!: ReadableStreamDefaultController<Uint8Array>;
    const expiredApproval = f.app.fetch(new Request("https://console.invalid/api/card-action", {
      method: "POST", headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token) },
      body: new ReadableStream<Uint8Array>({ start(controller) { approvalStream = controller; } }),
    }));
    f.deps.sessions.verify = () => undefined;
    approvalStream.enqueue(new TextEncoder().encode(JSON.stringify({
      kind: "plan", id: plan!.id, version: 1, stamp: "awaiting", action: "approve",
    })));
    approvalStream.close();
    try { expect((await expiredApproval).status).toBe(401); }
    finally { f.deps.sessions.verify = verify; }
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    const head = join(folder, ".git", "HEAD");
    const unborn = readFileSync(head, "utf8");
    writeFileSync(head, "not a valid Git ref");
    expect((await card()).ok).toBe(false);
    writeFileSync(head, unborn);
    const prd = review.preview!.artifacts.find(a => a.kind === "prd")!;
    writeFileSync(join(folder, prd.path), "Operator edit");
    expect((await card()).ok).toBe(false);
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    writeFileSync(join(folder, prd.path), prd.content!);
    const updatePlan = f.ledger.upsertPlan;
    f.ledger.upsertPlan = row => {
      if (row.todoId !== undefined) throw new Error("synthetic commit failure");
      return updatePlan(row);
    };
    try { expect((await card()).ok).toBe(false); }
    finally { f.ledger.upsertPlan = updatePlan; }
    expect(f.ledger.planById(plan!.id)?.status).toBe("sent");
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    const otherFolder = f.folder("another/" + project);
    const collide = () => registry.add({ id: "ambiguous", source: "neo", folder: otherFolder, task: "existing",
      chatId: 1, createdAt: f.now }, f.now);
    const beforeApproval = collide();
    expect((await f.index()).targets.some(target => target.project === project)).toBe(false);
    expect((await card()).ok).toBe(false);
    expect(f.ledger.listTodos({ folder })).toHaveLength(0);
    registry.remove(beforeApproval.id);
    const busy = registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: f.now }, f.now);
    const race = await Promise.all([card(), card()]);
    expect(race.some(r => r.ok)).toBe(true);
    const todos = f.ledger.listTodos({ folder });
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ status: "queued", planId: plan!.id, lane: "main", size: "big", execution: "exclusive",
      workClass: "interactive", createdBy: "operator", workKind: "feature",
      acceptance: [{ id: "a1", text: newAnswers.acceptance, kind: "required-human", origin: "operator" }] });
    const portfolio = readPortfolio(f.ledger, portfolioScope(project, folder)!);
    expect(portfolio.links).toEqual([{ taskId: open.id, plan: { id: plan!.id, version: 0, sha256: f.ledger.planById(plan!.id)!.sha256 } }]);
    expect(f.ledger.planById(plan!.id)?.todoId).toBe(todos[0]!.id);
    const visible = await (await f.request("/api/workspace")).json() as { projects: { name: string }[] };
    expect(visible.projects.some(p => p.name === project)).toBe(true);
    const parent = todos[0]!;
    f.ledger.updateTodo(parent.id, { status: "done", endedAt: f.now });
    const child = f.ledger.continueTodo(parent.id, {
      project, folder, brief: parent.brief, workClass: parent.workClass, createdBy: parent.createdBy,
      execution: parent.execution, workKind: parent.workKind, acceptance: parent.acceptance,
    }, f.now);
    expect(child.planId).toBe(plan!.id);
    expect(f.ledger.planById(plan!.id)?.todoId).toBe(child.id);
    registry.remove(busy.id);
    const reopened = openLedger(f.path);
    const restarted = queue(reopened);
    const beforeLaunch = collide();
    await restarted._launchForTest(child.id, restarted.launcher()!);
    expect(reopened.todoById(child.id)?.status).toBe("cancelled");
    expect(f.workerStarts()).toBe(0);
    registry.remove(beforeLaunch.id);
    // Rehearse a separate recovered launch from the same queued row.
    reopened.updateTodo(child.id, { status: "queued" });
    renameSync(folder, folder + "-old");
    mkdirSync(join(folder, ".git"), { recursive: true });
    await restarted._launchForTest(child.id, restarted.launcher()!);
    expect(reopened.todoById(child.id)?.status).toBe("cancelled");
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("import reconciles the exact orphan after an interrupted registration and safely drops stale work", async () => {
  const { parseCatalog } = await import("../src/engine/catalog");
  const { DEFAULT_CATALOG_CFG } = await import("../src/engine/changeset-cfg");
  const { parseChecksFile } = await import("../src/engine/verify-policy");
  const { applyPlanAction, DEFAULT_PLANS_CFG, notePlanWritten, registerPlan } = await import("../src/engine/plans");
  const f = wizard(true);
  try {
    const project = "imported";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"), { recursive: true });
    mkdirSync(join(folder, ".neo"));
    writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(folder, "neo.yaml"), "existing catalogue");
    writeFileSync(join(folder, ".neo/checks.json"), "existing policy");
    writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { react: "canary" } }));
    writeFileSync(join(folder, "bun.lock"), "");
    const target = (await f.index()).targets.find(t => t.project === project)!;
    const started = await f.draft({ kind: "start", flow: "import", ...target });
    const saved = await f.draft({ kind: "save", id: started.id, revision: started.revision, step: 4, answers: {
      title: "Maintain imported app", idea: "Organize sample notes", owner: "Operator", scope: "Local notes",
      infrastructure: "Local fixture", integrations: "None", security: "Operator-only access",
      acceptance: "The imported project retains its existing policy.",
    } });
    const review = await f.draft({ kind: "preview", id: saved.id, revision: saved.revision });
    const artifacts = review.preview!.artifacts;
    const catalog = artifacts.find(a => a.kind === "catalog" && a.action === "proposal")!;
    const checks = artifacts.find(a => a.kind === "checks" && a.action === "proposal")!;
    expect(parseCatalog(catalog.content!, project, DEFAULT_CATALOG_CFG).ok).toBe(true);
    expect(parseChecksFile(checks.content!)).toMatchObject({ version: 1, checks: [{ name: "test", run: ["bun", "test"] }] });
    writeFileSync(join(folder, "package.json"), "{}");
    const prepare = { kind: "prepare", id: review.id, revision: review.revision, hash: review.preview!.hash };
    expect((await f.post(prepare)).status).toBe(409);
    expect(existsSync(join(folder, catalog.path))).toBe(false);
    writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { react: "canary" } }));
    const register = f.ledger.upsertPlan;
    f.ledger.upsertPlan = () => { throw new Error("synthetic crash before registry write"); };
    expect((await f.post(prepare)).status).toBe(503);
    expect(f.ledger.listPlans(project)).toHaveLength(0);
    expect(readFileSync(join(folder, catalog.path), "utf8")).toBe(catalog.content!);
    f.ledger.upsertPlan = register;
    const planFile = artifacts.find(a => a.kind === "plan")!;
    const plans = { ledger: f.ledger, cfg: DEFAULT_PLANS_CFG };
    const planRun = { project, folder, orderId: "fixture", chatId: 1 };
    expect(notePlanWritten(plans, planRun, planFile.path)).toBeUndefined();
    const orphan = registerPlan(f.ledger, { project, folder, path: planFile.path, content: planFile.content! }).plan;
    expect((await applyPlanAction(plans, orphan.id, "approve", 0, { by: { via: "web" } })).ok).toBe(false);
    const reopened = openLedger(f.path);
    const app = createWebApp({ ...f.deps, engine: { ...f.deps.engine, ledger: reopened } });
    const prepared = await f.draft(prepare, app);
    expect(prepared.preview).toEqual(review.preview);
    expect(prepared.plan?.id).toBe(orphan.id);
    expect(readFileSync(join(folder, "neo.yaml"), "utf8")).toBe("existing catalogue");
    expect(readFileSync(join(folder, ".neo/checks.json"), "utf8")).toBe("existing policy");
    writeFileSync(join(folder, planFile.path), "Operator revision");
    const stale = await f.draft({ kind: "open", id: review.id }, app);
    expect(stale.plan).toMatchObject({ state: "stale", stamp: "draft", canApprove: false, canDrop: true });
    const drop = await app.fetch(new Request("https://console.invalid/api/card-action", {
      method: "POST", headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token) },
      body: JSON.stringify({ kind: "plan", id: stale.plan!.id, version: stale.plan!.version, stamp: stale.plan!.stamp, action: "drop" }),
    }));
    expect(drop.ok).toBe(true);
    expect(readFileSync(join(folder, planFile.path), "utf8")).toBe("Operator revision");
    const revision = await f.draft({ kind: "revise", id: stale.id, revision: stale.revision }, app);
    expect(revision.id).not.toBe(stale.id);
    expect(revision.answers).toEqual(stale.answers);
    expect(revision.plan).toBeUndefined();
  } finally { f.stop(); }
});

test("six smaller wizards produce task-specific steps and release pins the exact observed candidate", async () => {
  const { planSteps } = await import("../src/engine/plan-execute");
  const f = wizard();
  try {
    const project = "workflow-fixture";
    const folder = f.folder(project);
    mkdirSync(join(folder, ".git"), { recursive: true });
    const sha = "a".repeat(40);
    writeFileSync(join(folder, ".git", "HEAD"), sha + "\n");
    const target = (await f.index()).targets.find(t => t.project === project)!;
    const workflows = [
      ["feature", { requirements: "Allow note filtering", scope: "Local application", ux: "Keyboard search" }, "regression test"],
      ["bug", { observed: "Drops rows", expected: "Keep both rows", evidence: "Two sample rows", reproduction: "Export two rows" }, "fails on the base revision"],
      ["api", { contract: "Accept sample IDs", security: "Read-only", failures: "Bound retries", rollback: "Disable adapter" }, "local mock"],
      ["security", { finding: "Incorrect role mapping", evidence: "Fixture access record", impact: "Wrong account view",
        reproduction: "Use a synthetic role fixture", rollback: "Restore prior mapping" }, "denied and permitted paths"],
      ["migration", { source: "Local data revision one", target: "Local data revision two", preflight: "Capture sample counts",
        validation: "Compare sample records", rollback: "Restore fixture" }, "restore a disposable fixture"],
      ["release", { evidence: "Candidate review pending", preflight: "Local smoke test", operations: "Review health checks",
        rollback: "Restore local checkpoint" }, "Pin the candidate"],
    ] as const;
    for (const [flow, fields, taskText] of workflows) {
      const draft = await f.draft({ kind: "start", flow, ...target });
      if (flow === "release") expect(draft.defaults.release).toEqual({ value: sha, source: "repository" });
      const answers = { title: "Local " + flow, owner: "Operator", acceptance: "The fixture satisfies its stated requirement.", ...fields };
      const saved = await f.draft({ kind: "save", id: draft.id, revision: draft.revision, step: 0, answers });
      const preview = await f.draft({ kind: "preview", id: draft.id, revision: saved.revision });
      const plan = preview.preview!.artifacts.find(a => a.kind === "plan")!.content!;
      expect(plan).toContain(answers.acceptance);
      expect(plan).toContain(taskText);
      expect(planSteps(plan)).toHaveLength(3);
      if (flow === "release") {
        expect(plan).toContain(sha);
        writeFileSync(join(folder, ".git", "HEAD"), "b".repeat(40) + "\n");
        const response = await f.post({ kind: "prepare", id: draft.id, revision: preview.revision, hash: preview.preview!.hash });
        expect(response.status).toBe(409);
      }
    }
    expect(f.workerStarts()).toBe(0);
  } finally { f.stop(); }
});

test("expired or revoked console access during body read cannot reserve a project", async () => {
  const f = wizard();
  const verify = f.deps.sessions.verify;
  const isAdmin = f.deps.admin.isAdmin;
  try {
    for (const status of [401, 403]) {
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const request = f.app.fetch(new Request("https://console.invalid/api/workspace/wizard", {
        method: "POST", headers: { cookie: "neo_session=" + f.token, "content-type": "application/json",
          "x-neo-csrf": f.deps.sessions.csrf(f.token) },
        body: new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }));
      if (status === 401) f.deps.sessions.verify = () => undefined;
      else f.deps.admin.isAdmin = () => false;
      stream.enqueue(new TextEncoder().encode(JSON.stringify({ kind: "start", environment: "dev", flow: "new", project: "blocked" })));
      stream.close();
      expect((await request).status).toBe(status);
      f.deps.sessions.verify = verify;
      f.deps.admin.isAdmin = isAdmin;
    }
    expect((await f.index()).drafts).toEqual([]);
  } finally { f.stop(); }
});

test("a full resume index archives a closed draft, retaining its receipt and prepared project", async () => {
  const { randomUUID } = await import("node:crypto");
  const { readWizard, WIZARD_CAPACITY, writeWizard } = await import("../src/engine/workspace-wizard-store");
  const f = wizard();
  try {
    const started = await f.draft({ kind: "start", flow: "new", project: "archived-notes" });
    const saved = await f.draft({ kind: "save", id: started.id, revision: started.revision, step: 5, answers: newAnswers });
    const review = await f.draft({ kind: "preview", id: saved.id, revision: saved.revision });
    const prepared = await f.draft({ kind: "prepare", id: review.id, revision: review.revision, hash: review.preview!.hash });
    const plan = f.ledger.planById(prepared.plan!.id)!;
    f.ledger.upsertPlan({ ...plan, status: "abandoned" });
    const template = readWizard(f.ledger, started.id)!;
    f.ledger.transaction(() => {
      for (let i = 1; i < WIZARD_CAPACITY; i++) {
        const project = "synthetic-" + i;
        writeWizard(f.ledger, { ...template, summary: { id: randomUUID(), project, title: project, flow: "new",
          revision: 0, updatedAt: f.now }, scope: undefined, preview: undefined, portfolioRevision: undefined,
        }, undefined, "wizard_started");
      }
    });
    const future = await f.draft({ kind: "start", flow: "new", project: "future-notes" });
    const index = await f.index();
    expect(index).toMatchObject({ partial: true });
    expect(index.drafts).toHaveLength(WIZARD_CAPACITY);
    expect(index.drafts.some(draft => draft.id === future.id)).toBe(true);
    expect(index.drafts.some(draft => draft.id === started.id)).toBe(false);
    expect((await f.draft({ kind: "open", id: started.id })).plan?.state).toBe("dropped");
    const visible = await (await f.request("/api/workspace")).json() as { projects: { name: string }[] };
    expect(visible.projects.some(p => p.name === "archived-notes")).toBe(true);
    expect((await f.post({ kind: "start", flow: "new", project: "one-too-many" })).status).toBe(409);
  } finally { f.stop(); }
});
