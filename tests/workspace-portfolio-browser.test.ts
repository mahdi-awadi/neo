import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import type { PortfolioCommand, PortfolioRow, PortfolioView } from "../src/engine/workspace-portfolio-types";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";
import { browserTests } from "./browser-process";
import { workspaceFixture } from "./workspace-fixture";

const shots = process.env.NEO_SHOTS_DIR;
const exe = chromium.executablePath();
const axe = join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js");
let browser: Browser;
const { check, run } = browserTests(import.meta.path, existsSync(exe) && existsSync(axe));
beforeAll(async () => { if (run) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

check("portfolio is a progressively disclosed part of the Workspace read", async () => {
  const fixture = workspaceFixture("en");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => fixture.app.fetch(req) });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(4500);
    const calls: string[] = [];
    await page.route("**/*", async route => {
      const request = route.request();
      const requestUrl = new URL(request.url());
      if (requestUrl.origin !== url) return route.abort();
      if (requestUrl.pathname.startsWith("/api/")) calls.push(request.method() + " " + requestUrl.pathname);
      if (requestUrl.pathname !== "/api/workspace") return route.continue();
      const response = await route.fetch();
      const payload = await response.json();
      await route.fulfill({ json: { ...payload, portfolio: { rows: [], daily: { rows: [], since: payload.at, at: payload.at }, weekly: { rows: [], since: payload.at, at: payload.at }, partial: false } } });
    });
    await page.goto(url + "/workspace");
    const toggle = page.locator("#portfolio-toggle");
    await toggle.waitFor();
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    expect(await page.locator("#portfolio-content").isVisible()).toBe(false);
    await toggle.press("Enter");
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator("#portfolio-content").isVisible()).toBe(true);
    await toggle.press("Space");
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    expect(calls).toEqual(["GET /api/workspace"]);
    expect(fixture.workerStarts()).toBe(0);
  } finally { await context.close(); server.stop(true); fixture.stop(); }
});

test("portfolio catalogues translate every shared code and field", () => {
  const keys = (value: Record<string, unknown>, prefix = ""): string[] =>
    Object.entries(value).flatMap(([key, item]) =>
      typeof item === "object" && item !== null ? keys(item as Record<string, unknown>, prefix + key + ".") : [prefix + key]).sort();
  expect(keys(en.portfolio)).toEqual(keys(ar.portfolio));
});

function syntheticPortfolio(lang: "en" | "ar"): PortfolioView {
  const english = lang === "en";
  const project = "shop-api";
  const at = Date.UTC(2026, 11, 30, 8);
  const title = english ? "Reliable checkout" : "إتمام الشراء بموثوقية";
  const row: PortfolioRow = {
    project, stamp: "synthetic-checkout", revision: 1,
    roadmap: {
      stage: "qa",
      milestones: [{ id: "m1", title, release: "2027.1", due: "2027-01-03" }],
      epics: [{ id: "e1", milestoneId: "m1", title: english ? "Payment handoff" : "تسليم عمليات الدفع" }],
      tasks: [
        { id: "setup", epicId: "e1", title: english ? "Check payment retries" : "تحقّق من إعادة محاولة الدفع",
          owner: english ? "Platform" : "فريق المنصّة", priority: "high", workKind: "bug", due: "2026-12-29",
          blocker: english ? "Waiting for a fixture update" : "بانتظار تحديث بيانات الاختبار", dependsOn: [],
          criteria: [english ? "The retry preserves the order ID" : "تحافظ إعادة المحاولة على معرّف الطلب"] },
        { id: "ready", epicId: "e1", title: english ? "Add a receipt check" : "أضف فحص الإيصال",
          owner: english ? "Checkout" : "فريق إتمام الشراء", priority: "normal", workKind: "contract",
          dependsOn: [], criteria: [english ? "Receipts retain the currency code" : "تحتفظ الإيصالات برمز العملة"] },
        { id: "verified", epicId: "e1", title: english ? "Lock the order schema" : "ثبّت مخطّط الطلب",
          owner: english ? "Checkout" : "فريق إتمام الشراء", priority: "normal", workKind: "contract", dependsOn: [],
          criteria: [english ? "Schema snapshots match" : "تتطابق لقطات المخطّط"] },
      ],
    },
    items: [
      { taskId: "setup", state: "blocked", action: "unblock", owner: "assignee", reason: "blocker",
        due: "2026-12-29", risk: "overdue", canDelegate: false, followUpAt: at - 600_000 },
      { taskId: "ready", state: "ready", action: "delegate", owner: "specialist", due: "2027-01-03", risk: "soon", canDelegate: true },
      { taskId: "verified", state: "verified", action: "none", owner: "none", risk: "none", canDelegate: false,
        planId: 7, planState: "done", todoId: 8, verificationId: 4, checkedRevision: "a".repeat(40),
        delivery: { local: "verified", pull: "merged", pullNumber: 17, feedback: "recorded", ci: "incomplete",
          mergeSha: "b".repeat(40), mergeProof: "verified", release: "recorded", releaseSha: "b".repeat(40),
          digests: ["sha256:" + "f".repeat(64)], health: "observed", behavior: "unknown", next: "ci" } },
    ],
    next: { taskId: "setup", action: "unblock", owner: "assignee", reason: "blocker", due: "2026-12-29", risk: "overdue" },
  };
  return {
    rows: [row, { project: "shop-web", stamp: "synthetic-web", revision: 0,
      roadmap: { stage: "unplanned", milestones: [], epics: [], tasks: [] }, items: [],
      next: { action: "plan", owner: "operator", risk: "none" } }],
    daily: { at, since: at - 86_400_000, rows: [{ project, verified: 1, failed: 0, unverified: 0, blocked: 1, atRisk: 2 }] },
    weekly: { at, since: at - 604_800_000, rows: [{ project, verified: 2, failed: 1, unverified: 0, blocked: 1, atRisk: 2 }] },
    partial: true,
  };
}

for (const lang of ["en", "ar"] as const) {
  check("portfolio renders and reviews work with keyboard, clear status and no outbound actions " + lang, async () => {
    const fixture = workspaceFixture(lang);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => fixture.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({
      locale: lang, timezoneId: "America/Los_Angeles", serviceWorkers: "block", reducedMotion: "reduce",
      viewport: lang === "en" ? { width: 1440, height: 1000 } : { width: 390, height: 844 },
      isMobile: lang === "ar", hasTouch: lang === "ar",
    });
    try {
      await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
      const page = await context.newPage();
      const portfolio = syntheticPortfolio(lang);
      const labels = (lang === "en" ? en : ar).portfolio;
      const errors: string[] = [];
      const calls: string[] = [];
      let outbound = 0;
      page.on("pageerror", error => errors.push(error.message));
      page.setDefaultTimeout(7500);
      await page.clock.install();
      await page.route("**/*", async route => {
        const request = route.request();
        const target = new URL(request.url());
        if (target.origin !== url) { outbound++; return route.abort(); }
        if (target.pathname.startsWith("/api/")) calls.push(request.method() + " " + target.pathname);
        if (target.pathname !== "/api/workspace") return route.continue();
        const response = await route.fetch();
        await route.fulfill({ json: { ...await response.json(), portfolio } });
      });
      await page.goto(url + "/workspace");
      const toggle = page.locator("#portfolio-toggle");
      await toggle.press("Enter");
      const panel = page.locator("#portfolio-content");
      expect(await panel.getByRole("heading", { name: labels.daily }).isVisible()).toBe(true);
      expect(await panel.getByRole("heading", { name: labels.weekly }).isVisible()).toBe(true);
      expect(await panel.locator("[data-portfolio-project]").first().getAttribute("data-portfolio-project")).toBe("shop-api");
      expect(await page.locator("html").getAttribute("dir")).toBe(lang === "ar" ? "rtl" : "ltr");
      const date = await page.locator('time[datetime="2027-01-03"]').first().innerText();
      expect(date).toBe(await page.evaluate(locale => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" })
        .format(new Date("2027-01-03T00:00:00Z")), lang));
      await page.locator('[data-portfolio-project="shop-web"]').press("Enter");
      await page.locator("#portfolio-project-title:focus").filter({ hasText: "shop-web" }).waitFor();
      await page.locator('[data-portfolio-project="shop-api"]').press("Enter");
      await page.locator("#portfolio-project-title:focus").filter({ hasText: "shop-api" }).waitFor();
      expect(await panel.locator(".portfolio-next").innerText()).toContain(labels.reason.blocker);
      const verified = panel.locator('[data-portfolio-task="verified"]');
      await verified.locator("summary").press("Space");
      await verified.getByText("a".repeat(40), { exact: true }).waitFor();
      const delivery = verified.getByRole("region", {name: labels.delivery.label});
      expect(await delivery.getByText(labels.delivery.local, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.ci, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.release, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.behavior, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.state.unknown, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.state.incomplete, {exact: true}).count()).toBe(1);
      expect(await delivery.getByText(labels.delivery.check.ci, {exact: true}).count()).toBe(1);
      expect(await verified.getByRole("button", { name: labels.editTask }).count()).toBe(0);
      expect(await verified.getByRole("link", { name: labels.reviewConsole }).getAttribute("href")).toBe("/#project-review=shop-api");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await toggle.evaluate(element => element.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: join(shots, "portfolio-" + lang + ".png"), animations: "disabled" });
        await delivery.screenshot({path: join(shots, "delivery-" + lang + ".png"), animations: "disabled"});
        if (lang === "ar") {
          await page.locator("#portfolio-project-title").evaluate(element => element.scrollIntoView({ block: "start" }));
          await page.screenshot({ path: join(shots, "portfolio-project-ar.png"), animations: "disabled" });
        }
      }
      const review = panel.locator(".portfolio-ready").getByRole("button", { name: labels.review });
      await review.press("Enter");
      const modal = page.getByRole("dialog");
      await modal.getByText(portfolio.rows[0]!.roadmap.tasks[1]!.criteria[0]!, { exact: true }).waitFor();
      expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.evaluate(readFileSync(axe, "utf8"));
      const violations = await page.evaluate("axe.run({runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))");
      expect(violations).toEqual([]);
      if (shots) await page.screenshot({ path: join(shots, "portfolio-review-" + lang + ".png"), animations: "disabled" });
      await page.clock.fastForward(16_000);
      expect(calls).toEqual(["GET /api/workspace"]);
      await page.keyboard.press("Escape");
      await panel.locator(".portfolio-ready button:focus").waitFor();
      await modal.waitFor({ state: "hidden" });
      await panel.getByRole("button", { name: labels.addTask }).click();
      await modal.getByLabel(labels.kindLabel).selectOption("investigate");
      await modal.getByLabel(labels.specialistLabel).selectOption("review");
      expect(await modal.getByLabel(labels.specialistLabel).locator("option:checked").innerText()).toBe(labels.specialist.review);
      await modal.getByLabel(labels.kindLabel).selectOption("bug");
      expect(await modal.getByLabel(labels.specialistLabel).inputValue()).toBe("");
      await modal.getByLabel(labels.requestedSize).selectOption("big");
      expect(await modal.getByLabel(labels.requestedSize).locator("option:checked").innerText()).toBe(labels.size.big);
      for (let index = 0; index < 7; index++) await modal.getByRole("button", { name: labels.addCriterion }).click();
      await modal.evaluate(element => {
        element.scrollTop = 0;
        const body = element.querySelector<HTMLElement>(".portfolio-dialog-body");
        if (body) body.scrollTop = 0;
      });
      for (const label of [labels.cancel, labels.save]) {
        const button = modal.getByRole("button", { name: label, exact: true });
        expect(await button.evaluate(element => {
          const box = element.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= innerHeight &&
            element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        })).toBe(true);
      }
      if (shots) await page.screenshot({ path: join(shots, "portfolio-long-edit-" + lang + ".png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      expect(errors).toEqual([]);
      expect(outbound).toBe(0);
      expect(fixture.workerStarts()).toBe(0);
    } finally { await context.close(); server.stop(true); fixture.stop(); }
  }, 50_000);
}

check("portfolio saves typed edits and refreshes conflicts between tabs without resubmitting", async () => {
  const fixture = workspaceFixture("en");
  const portfolio = syntheticPortfolio("en");
  const commands: PortfolioCommand[] = [];
  const statuses: number[] = [];
  const labels = en.portfolio;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const target = new URL(request.url);
    if (target.pathname !== "/api/workspace/portfolio") {
      const response = await fixture.app.fetch(request);
      if (target.pathname === "/api/workspace" && target.searchParams.get("environment") === "dev" && response.ok)
        return Response.json({ ...await response.json(), portfolio });
      return response;
    }
    expect(request.method).toBe("POST");
    expect(request.headers.get("x-neo-csrf")).toBeTruthy();
    const command = await request.json() as PortfolioCommand;
    commands.push(command);
    const row = portfolio.rows.find(row => row.project === command.project);
    if (!row || command.revision !== row.revision || command.stamp !== row.stamp) {
      statuses.push(409);
      return Response.json({}, { status: 409 });
    }
    row.revision++;
    if (command.kind === "save") row.roadmap = command.roadmap;
    if (command.kind === "delegate") {
      const item = row.items.find(item => item.taskId === command.taskId)!;
      Object.assign(item, { state: "queued", action: "monitor", owner: "engine", canDelegate: false, todoId: 99 });
    }
    const ids = new Set(row.items.map(item => item.taskId));
    row.items = row.items.filter(item => row.roadmap.tasks.some(task => task.id === item.taskId));
    for (const task of row.roadmap.tasks.filter(task => !ids.has(task.id))) {
      row.items.push({ taskId: task.id, state: "blocked", reason: "dependency", action: "unblock",
        owner: "assignee", canDelegate: false, risk: "none" });
    }
    statuses.push(200);
    return Response.json({ revision: row.revision });
  } });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ viewport: { width: 1380, height: 940 }, serviceWorkers: "block" });
  try {
    await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
    await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
    for (const tab of [page, other]) tab.setDefaultTimeout(7500);
    await Promise.all([page.goto(url + "/workspace"), other.goto(url + "/workspace")]);
    for (const tab of [page, other]) await tab.locator("#portfolio-toggle").click();
    const form = page.getByRole("dialog");
    const outdated = other.getByRole("dialog");
    const section = page.locator("#portfolio-content");
    const addTask = section.getByRole("button", { name: labels.addTask });
    await other.bringToFront();
    await other.getByRole("button", { name: labels.editStage }).click();
    await outdated.getByLabel(labels.stageLabel).selectOption("release");
    await page.bringToFront();
    await addTask.click();
    await form.getByLabel(labels.taskTitle).fill("Validate settlement");
    await form.getByLabel(labels.owner).fill("Finance engineering");
    await form.getByLabel(labels.kindLabel).selectOption("feature");
    await form.getByLabel(labels.specialistLabel).selectOption("database");
    await form.getByLabel(labels.requestedSize).selectOption("big");
    await form.getByLabel(labels.priorityLabel).selectOption("high");
    await form.getByLabel(labels.deadline).fill("2027-01-02");
    await form.getByLabel(labels.criterion + " 1", { exact: true }).fill("Close the reconciliation run");
    await form.getByRole("button", { name: labels.addCriterion }).click();
    await form.getByLabel(labels.criterion + " 2", { exact: true }).fill("Keep the ledger balanced");
    await form.getByLabel("Check payment retries").check();
    if (shots) await page.screenshot({ path: join(shots, "portfolio-edit-en.png"), animations: "disabled" });
    await form.getByRole("button", { name: labels.save }).click();
    await page.locator('[data-portfolio-feedback="saved"]').waitFor();
    await form.waitFor({ state: "hidden" });
    expect(commands[0]?.kind).toBe("save");
    if (commands[0]?.kind !== "save") throw Error("synthetic save expected");
    const added = commands[0].roadmap.tasks.at(-1)!;
    expect(added).toMatchObject({
      epicId: "e1", title: "Validate settlement", owner: "Finance engineering", priority: "high", workKind: "feature",
      specialist: "database", requestedSize: "big", due: "2027-01-02", dependsOn: ["setup"],
      criteria: ["Close the reconciliation run", "Keep the ledger balanced"],
    });
    expect(added.id).toMatch(/^[a-z0-9-]{36}$/);

    await other.bringToFront();
    await outdated.getByRole("button", { name: labels.save }).click();
    await outdated.locator('[data-portfolio-modal-feedback="conflict"]').waitFor();
    expect(await outdated.getByRole("button", { name: labels.save }).isDisabled()).toBe(true);
    await other.keyboard.press("Escape");
    await other.getByText(added.title, { exact: true }).waitFor();
    await page.bringToFront();

    const addedCard = section.locator('[data-portfolio-task="' + added.id + '"]');
    await addedCard.getByRole("button", { name: labels.editTask }).click();
    await form.getByLabel(labels.taskTitle).fill("Validate settlement report");
    await form.getByRole("button", { name: labels.save }).click();
    await addedCard.getByText("Validate settlement report", { exact: true }).waitFor();
    await section.locator(".portfolio-ready button").click();
    expect(commands.length).toBe(3);
    await form.getByRole("button", { name: labels.confirmDelegate }).click();
    await section.locator('[data-portfolio-feedback="delegated"]').waitFor();
    expect(commands[3]).toEqual({
      project: "shop-api", environment: "dev", stamp: "synthetic-checkout", revision: 3, kind: "delegate", taskId: "ready",
    });
    expect(statuses).toEqual([200, 409, 200, 200]);
    expect(await section.locator(".portfolio-ready").count()).toBe(0);

    await section.locator('[data-portfolio-project="shop-web"]').click();
    await section.getByRole("button", { name: labels.addMilestone }).click();
    await form.getByLabel(labels.milestoneTitle).fill("Storefront validation");
    await form.getByLabel(labels.releaseTarget).fill("2027.2");
    await form.getByLabel(labels.deadline).fill("2027-01-12");
    await form.getByRole("button", { name: labels.save }).click();
    await section.getByRole("heading", { name: "Storefront validation" }).waitFor();
    await section.getByRole("button", { name: labels.addEpic }).click();
    await form.getByLabel(labels.epicTitle).fill("Receipts");
    await form.getByRole("button", { name: labels.save }).click();
    await section.getByRole("heading", { name: "Receipts", exact: true }).waitFor();
    await section.getByRole("button", { name: labels.editMilestone }).click();
    await form.getByText(labels.removeHeld).waitFor();
    expect(await form.getByRole("button", { name: labels.remove, exact: true }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await section.getByRole("button", { name: labels.editEpic }).click();
    await form.getByRole("button", { name: labels.remove, exact: true }).click();
    await form.getByText(labels.removeConfirm).waitFor();
    await form.getByRole("button", { name: labels.remove, exact: true }).click();
    await section.getByRole("heading", { name: "Receipts", exact: true }).waitFor({ state: "hidden" });
    expect(fixture.workerStarts()).toBe(0);
    await page.locator(".toolbar select").selectOption("prod");
    await page.locator("#portfolio-toggle").waitFor({ state: "hidden" });
    await page.locator(".toolbar select").selectOption("dev");
    await page.locator('#portfolio-toggle[aria-expanded="false"]').waitFor();
  } finally { await context.close(); server.stop(true); fixture.stop(); }
}, 60_000);

check("portfolio browser saves to a disposable ledger and rejects a stale edit on the real Workspace route", async () => {
  const fixture = workspaceFixture("en", true, false, true);
  mkdirSync(join(fixture.folder("shop-api"), ".git"));
  mkdirSync(join(fixture.folder("shop-web"), ".git"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => fixture.app.fetch(req) });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ viewport: { width: 1380, height: 940 }, serviceWorkers: "block" });
  const posts: number[] = [];
  const labels = en.portfolio;
  try {
    await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
    await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
    for (const tab of [page, other]) {
      tab.setDefaultTimeout(7500);
      tab.on("response", response => {
        if (response.url() === url + "/api/workspace/portfolio") posts.push(response.status());
      });
      await tab.goto(url + "/workspace");
      await tab.locator("#portfolio-toggle").click();
      await tab.locator('[data-portfolio-project="shop-api"]').click();
    }
    const form = page.getByRole("dialog");
    const outdated = other.getByRole("dialog");
    await other.getByRole("button", { name: labels.editStage }).click();
    await outdated.getByLabel(labels.stageLabel).selectOption("retired");
    await page.bringToFront();
    await page.getByRole("button", { name: labels.editStage }).click();
    await form.getByLabel(labels.stageLabel).selectOption("build");
    await form.getByRole("button", { name: labels.save }).click();
    const detail = page.locator(".portfolio-detail");
    await detail.getByText(labels.stage.build, { exact: true }).waitFor();
    await page.locator('[data-portfolio-feedback="saved"]').waitFor();

    await other.bringToFront();
    await outdated.getByRole("button", { name: labels.save }).click();
    await outdated.locator('[data-portfolio-modal-feedback="conflict"]').waitFor();
    expect(await outdated.getByRole("button", { name: labels.save }).isDisabled()).toBe(true);
    await other.keyboard.press("Escape");
    await other.locator(".portfolio-detail").getByText(labels.stage.build, { exact: true }).waitFor();

    await page.bringToFront();
    await detail.getByRole("button", { name: labels.addMilestone }).click();
    await form.getByLabel(labels.milestoneTitle).fill("Browser release target");
    await form.getByLabel(labels.releaseTarget).fill("2027.1");
    await form.getByLabel(labels.deadline).fill("2027-01-15");
    await form.getByRole("button", { name: labels.save }).click();
    await detail.getByRole("heading", { name: "Browser release target" }).waitFor();

    await page.reload();
    await page.locator("#portfolio-toggle").click();
    await page.locator('[data-portfolio-project="shop-api"]').click();
    await detail.getByRole("heading", { name: "Browser release target" }).waitFor();
    const response = await fixture.request("/api/workspace?environment=dev");
    expect(response.ok).toBe(true);
    const view = await response.json() as { portfolio: PortfolioView };
    expect(view.portfolio.rows.find(row => row.project === "shop-api")).toMatchObject({
      revision: 2, roadmap: { stage: "build", milestones: [{ title: "Browser release target", due: "2027-01-15", release: "2027.1" }] },
    });
    expect(view.portfolio.rows.find(row => row.project === "shop-web")).toMatchObject({ revision: 0 });
    expect(posts).toEqual([200, 409, 200]);
    expect(fixture.workerStarts()).toBe(0);
  } finally { await context.close(); server.stop(true); fixture.stop(); }
}, 60_000);

check("portfolio keeps an overview edit on its original project through reranking and exclusion", async () => {
  const fixture = workspaceFixture("en");
  const portfolio = syntheticPortfolio("en");
  const posts: PortfolioCommand[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/workspace/portfolio") {
      const command = await request.json() as PortfolioCommand;
      posts.push(command);
      const row = portfolio.rows.find(row => row.project === command.project)!;
      if (command.kind === "save") row.roadmap = command.roadmap;
      row.revision++;
      if (posts.length === 1) portfolio.rows.reverse();
      else portfolio.rows = portfolio.rows.filter(candidate => candidate !== row);
      return Response.json({ revision: row.revision });
    }
    const response = await fixture.app.fetch(request);
    if (path === "/api/workspace") return Response.json({ ...await response.json(), portfolio });
    return response;
  } });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  try {
    await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(url + "/workspace");
    await page.locator("#portfolio-toggle").click();
    const modal = page.getByRole("dialog");
    for (const stage of ["build", "release"]) {
      await page.getByRole("button", { name: en.portfolio.editStage }).click();
      expect(await modal.locator(".portfolio-dialog-head small").innerText()).toContain("shop-api");
      await modal.getByLabel(en.portfolio.stageLabel).selectOption(stage);
      await modal.getByRole("button", { name: en.portfolio.save }).click();
      await modal.waitFor({ state: "hidden" });
    }
    expect(posts.map(post => post.project)).toEqual(["shop-api", "shop-api"]);
    await page.locator("[data-portfolio-unavailable]").waitFor();
    expect(await page.locator("#portfolio-project-title").count()).toBe(0);
    await page.locator('[data-portfolio-project="shop-web"]').click();
    expect(await page.locator("#portfolio-project-title").innerText()).toBe("shop-web");
  } finally { await context.close(); server.stop(true); fixture.stop(); }
}, 30_000);
