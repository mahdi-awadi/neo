import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebApp } from "../src/frontends/web";
import { openLedger } from "../src/engine/ledger";
import { readMonitorEpisode } from "../src/engine/incident-monitor";
import { DEFAULT_PLANS_CFG, onRunEndPlans } from "../src/engine/plans";
import { createTodoQueue } from "../src/engine/todo-queue";
import { DEFAULT_VERIFY_CFG, type VerifyMode } from "../src/engine/verify-cfg";
import { createVerifyHub } from "../src/engine/verify-hub";
import { wizardTodoAdmission } from "../src/engine/workspace-wizard-admission";
import type { WizardDraft, WizardIndex } from "../src/engine/workspace-wizard-types";
import { monitorQuote, type QuoteObservation } from "./fixtures/operations/monitor";
import { workspaceFixture } from "./workspace-fixture";

test("only the current authenticated development bug card queues one bound incident todo", async () => {
  const realTime = Date.now;
  let now = realTime();
  Date.now = () => now;
  const f = workspaceFixture();
  const temp = mkdtempSync(join(tmpdir(), "neo-monitor-wizard-"));
  const operator = join(temp, "operator");
  const workRoot = join(temp, "work");
  const project = "quote";
  const folder = join(workRoot, project);
  mkdirSync(operator, { mode: 0o700 });
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Monitor Fixture", "-c", "user.email=fixture@example.invalid",
      "-C", folder, ...args], { cwd: temp });
    if (!result.success) throw Error("quote fixture Git failed");
    return result.stdout.toString().trim();
  };
  git("init", "-q");
  git("commit", "-qm", "seed", "--allow-empty");
  const head = git("rev-parse", "HEAD");
  const ledgerPath = join(operator, "ledger.sqlite");
  writeFileSync(ledgerPath, "", { mode: 0o600 });
  const ledger = openLedger(ledgerPath);
  const contract = "The quote page and API return two boxes.";
  const observed: QuoteObservation = { head, status: 200, boxes: 1, page: "1 box", at: now - 1_000, captureSha256: "e".repeat(64) };
  try {
    const fixture = monitorQuote({ operator, ledgerPath, workRoot, project, folder, contract, observed });
    const pass = async () => {
      const current = fixture.open();
      try { await current.tick(); }
      finally { current.close(); }
    };
    await pass();
    now += 60_001;
    fixture.sample({ ...observed, at: now - 1_000 });
    await pass();
    const [row] = ledger.listIncidents({ limit: 3 });
    const pinned = readMonitorEpisode(ledger, row!.id)!;
    const registry = f.deps.engine.registry;
    const queue = createTodoQueue({ ledger, registry, onFailure: () => "continue", dispatchOpts: { start: f.deps.engine.start, now: () => now } });
    let mode: VerifyMode = "observe";
    const config = { ...f.deps.engine.cfg, workRoot };
    const forbidden = async () => { throw Error("The queued test must not start any verification or worker"); };
    const verify = createVerifyHub({ ledger, neoFolder: operator, now: () => now, run: forbidden, review: forbidden, runOrder: forbidden,
      cfg: () => ({ ...config, verify: { ...DEFAULT_VERIFY_CFG, mode, bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: true } } }),
    });
    const engine = { ...f.deps.engine, cfg: config, ledger, todo: queue, verify };
    queue.setLauncher(() => ({ deps: { ...engine, workRoot,
      reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
    const app = createWebApp({ ...f.deps, engine });
    const post = (body: object, path = "/api/workspace/wizard", authorized = true) => app.fetch(new Request("https://console.invalid" + path, {
      method: "POST",
      headers: { ...(authorized && { cookie: "neo_session=" + f.token }), "content-type": "application/json",
        "x-neo-csrf": f.deps.sessions.csrf(f.token), "sec-fetch-site": "same-origin" },
      body: JSON.stringify(path === "/api/workspace/wizard" ? { environment: "dev", ...body } : body),
    }));
    async function draft(body: object) {
      const response = await post(body);
      if (!response.ok) throw Error("Wizard refused fixture: " + response.status + " " + await response.text());
      return response.json() as Promise<WizardDraft>;
    }
    const incident = { id: pinned.id, episode: pinned.episode };
    const start = { kind: "start", flow: "bug", project, stamp: fixture.checkout, incident };
    expect((await post(start, "/api/workspace/wizard", false)).status).toBe(401);
    expect((await post(start)).ok).toBe(false);
    mode = "enforce";
    expect((await post({ ...start, flow: "feature" })).status).toBe(400);
    expect((await post({ ...start, incident: { ...incident, episode: "a".repeat(64) } })).status).toBe(409);
    expect((await (await post({ kind: "list" })).json() as WizardIndex).incidents).toEqual([
      expect.objectContaining({ ...incident, project, stamp: fixture.checkout }),
    ]);
    const launcher = queue.launcher()!;
    await expect(queue.submit({ project: folder, incidentId: pinned.id, brief: "unbound", workClass: "interactive" },
      launcher.deps, launcher.replyChat)).rejects.toThrow();
    const [started, duplicate] = await Promise.all([draft(start), draft(start)]);
    expect(started.incident).toEqual(incident);
    expect(started.id).toBe(duplicate.id);
    const answers = { title: "Repair quote", owner: "Operator", observed: "One box returned", expected: "Two boxes returned",
      evidence: "The behavior pin shows that the assertion failed", reproduction: "Request the quote for five units" };
    const wrong = await draft({ kind: "save", id: started.id, revision: started.revision, step: 2,
      answers: { ...answers, acceptance: "A different assertion." } });
    expect((await post({ kind: "preview", id: started.id, revision: wrong.revision })).status).toBe(400);
    const saved = await draft({ kind: "save", id: started.id, revision: wrong.revision, step: 2, answers: { ...answers, acceptance: contract } });
    const review = await draft({ kind: "preview", id: started.id, revision: saved.revision });
    ledger.setTodoPaused(folder, "fixture", now);
    const prepare = { kind: "prepare", id: started.id, revision: review.revision, hash: review.preview!.hash };
    expect((await post(prepare)).status).toBe(409);
    ledger.setTodoPaused(folder, null, now);
    const { plan } = await draft(prepare);
    expect(readMonitorEpisode(ledger, pinned.id)).toMatchObject({ wizardId: started.id, planId: plan!.id });
    const planFile = review.preview!.artifacts.find(item => item.kind === "plan")!;
    expect(planFile.content).toContain(pinned.episode);
    await onRunEndPlans({ ledger, cfg: DEFAULT_PLANS_CFG, postPlan: async () => ({ chatId: 1, messageId: 2 }) },
      { project, folder, orderId: "fixture-delivery", chatId: 1 }, { paths: [planFile.path] });
    const approve = (version: number) => post({ kind: "plan", id: plan!.id, version, stamp: "awaiting", action: "approve" }, "/api/card-action");
    expect((await approve(0)).ok).toBe(false);
    mode = "observe";
    expect((await approve(1)).ok).toBe(false);
    mode = "enforce";
    const busy = registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: now }, now);
    const approvals = await Promise.all([approve(1), approve(1)]);
    expect(approvals.filter(response => response.ok)).toHaveLength(1);
    const [todo] = ledger.todosForIncident(pinned.id);
    expect(ledger.todosForIncident(pinned.id)).toHaveLength(1);
    expect(todo).toMatchObject({ status: "queued", workKind: "bug", incidentId: pinned.id, planId: plan!.id,
      acceptance: [{ text: contract, kind: "required-human", origin: "operator" }] });
    expect(wizardTodoAdmission(ledger, todo!, workRoot)).toBe("current");
    fixture.revoke();
    expect(wizardTodoAdmission(ledger, todo!, workRoot)).toBe("stale");
    const reopened = openLedger(ledgerPath);
    try { expect(wizardTodoAdmission(reopened, todo!, workRoot)).toBe("stale"); }
    finally { reopened.close?.(); }
    registry.remove(busy.id);
    expect(f.workerStarts()).toBe(0);
  } finally {
    ledger.close?.();
    rmSync(temp, { recursive: true, force: true });
    f.stop();
    Date.now = realTime;
  }
});
