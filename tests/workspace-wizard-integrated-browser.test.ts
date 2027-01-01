import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import en from "../apps/web/en.json";
import { createTodoQueue } from "../src/engine/todo-queue";
import type { WizardDraft } from "../src/engine/workspace-wizard-types";
import { browserTests, launchTestBrowser } from "./browser-process";
import { workspaceFixture } from "./workspace-fixture";

const executablePath = chromium.executablePath();
const { run, check } = browserTests(import.meta.path, existsSync(executablePath));
let browser: Browser;
beforeAll(async () => { if (run) browser = await launchTestBrowser(); });
afterAll(async () => { await browser?.close(); });

check("Workspace reviews, prepares and approves one real local wizard plan in the browser", async () => {
  const fixture = workspaceFixture();
  const project = "browser-new-notes";
  const title = "Browser Field Notes";
  const folder = fixture.folder(project);
  const registry = fixture.deps.engine.registry;
  const queue = createTodoQueue({ ledger: fixture.ledger, registry, onFailure: () => "continue",
    dispatchOpts: { start: fixture.deps.engine.start, now: () => fixture.now } });
  queue.setLauncher(() => ({ deps: { ...fixture.deps.engine, workRoot: fixture.deps.engine.cfg.workRoot,
    reply: () => {}, askApproval: async () => "deny" }, replyChat: 1 }));
  fixture.deps.engine.todo = queue;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => fixture.app.fetch(req) });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 1000 } });
  try {
    const headers = { cookie: "neo_session=" + fixture.token, "content-type": "application/json",
      "x-neo-csrf": fixture.deps.sessions.csrf(fixture.token) };
    async function wizard(input: object) {
      const response = await fixture.app.fetch(new Request(url + "/api/workspace/wizard", {
        method: "POST", headers, body: JSON.stringify({ environment: "dev", ...input }),
      }));
      expect(response.status).toBe(200);
      return response.json() as Promise<WizardDraft>;
    }
    const draft = await wizard({ kind: "start", flow: "new", project });
    const acceptance = "A stored field note is readable after restart.";
    await wizard({ kind: "save", id: draft.id, revision: draft.revision, step: 5, answers: {
      title, idea: "Organize sample field notes", owner: "Operator", market: "Field researchers", scope: "Offline note taking",
      architecture: "Bun service", data: "Local notes", security: "Operator only", ux: "Keyboard",
      infrastructure: "Local containers", integrations: "None", acceptance,
    } });
    await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    const calls: string[] = [];
    await page.route("**/*", route => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin !== url) return route.abort();
      if (target.pathname === "/api/card-action") calls.push(request.postDataJSON().action);
      return route.continue();
    });

    await page.goto(url + "/workspace");
    const labels = en.wizard;
    await page.getByRole("button", { name: labels.launch }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: title, exact: false }).click();
    const reviewed = page.waitForResponse(r => r.url().endsWith("/api/workspace/wizard") && r.request().postDataJSON().kind === "preview");
    await dialog.getByRole("button", { name: labels.preview }).click();
    const preview = await (await reviewed).json() as WizardDraft;
    const planFile = preview.preview!.artifacts.find(a => a.kind === "plan")!;
    const file = dialog.locator(".wizard-artifact").filter({ hasText: planFile.path });
    await file.locator("summary").click();
    expect(await file.locator("pre").textContent()).toBe(planFile.content!);
    expect(existsSync(folder)).toBe(false);
    expect(fixture.ledger.listTodos({ folder })).toHaveLength(0);
    const shots = process.env.NEO_SHOTS_DIR;
    if (shots) await page.screenshot({ path: join(shots, "integrated-review.en.png") });

    await dialog.getByRole("button", { name: labels.prepare }).click();
    await dialog.getByRole("button", { name: labels.approve }).waitFor();
    expect(readFileSync(join(folder, planFile.path), "utf8")).toBe(planFile.content!);
    expect(calls).toEqual([]);
    const busy = registry.add({ id: "busy", source: "neo", folder, task: "existing", chatId: 1, createdAt: fixture.now }, fixture.now);
    await dialog.getByRole("button", { name: labels.approve }).click();
    await dialog.getByRole("button", { name: labels.confirmApprove }).click();
    await dialog.locator(".wizard-plan").getByText(labels.todo, { exact: true }).waitFor();
    expect(calls).toEqual(["approve"]);
    expect(fixture.ledger.listTodos({ folder })).toEqual([expect.objectContaining({
      project, status: "queued", workKind: "feature", lane: "main", execution: "exclusive",
      acceptance: [{ id: "a1", kind: "required-human", origin: "operator", text: acceptance }],
    })]);
    expect(fixture.workerStarts()).toBe(0);
    if (shots) await page.screenshot({ path: join(shots, "integrated-approved.en.png") });
    registry.remove(busy.id);
  } finally { await context.close(); server.stop(true); fixture.stop(); }
});
