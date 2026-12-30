import { browserTests } from "./browser-process";
import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createWebApp } from "../src/frontends/web";
import { finopsDashboard } from "../src/engine/finops-dashboard";
import { openPlanner } from "../src/engine/planner";
import { workspaceFixture } from "./workspace-fixture";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
let browser: Browser;
beforeAll(async () => { if (run) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

for (const lang of ["en", "ar"] as const) {
  check("private FinOps Planner " + lang, async () => {
    let context: BrowserContext | undefined;
    const t = (lang === "en" ? en : ar).planner;
    const f = workspaceFixture(lang);
    const project = "shop-web";
    const init = Bun.spawnSync(["git", "init", "-q", f.folder(project)]);
    expect(init.exitCode).toBe(0);
    const planner = openPlanner(":memory:", { followupsEnabled: true, currencies: ["USD", "JPY", "BHD"] });
    const app = createWebApp({ ...f.deps, planner, plannerDashboard: finopsDashboard });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => app.fetch(req) });
    try {
      const url = "http://127.0.0.1:" + server.port;
      context = await browser.newContext({ locale: lang, viewport: lang === "ar" ? { width: 390, height: 844 } : { width: 1360, height: 940 } });
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      const outbound: string[] = [];
      await page.route("**/*", route => {
        if (route.request().url().startsWith(url + "/")) return route.continue();
        outbound.push(route.request().url());
        return route.abort();
      });
      page.setDefaultTimeout(10000);
      await page.goto(url + "/workspace");
      await page.locator("#planner-open").focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      const tab = (label: string) => dialog.getByRole("navigation").getByRole("button", { name: label, exact: true });
      const selectProject = () => dialog.getByLabel(t.scopePicker).selectOption({ label: project });
      const expectNoOverflow = async () => {
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      };
      expect(await dialog.evaluate(el => getComputedStyle(el).direction)).toBe(lang === "ar" ? "rtl" : "ltr");
      await tab(t.tabs.followups).click();
      await selectProject();
      await dialog.locator('[name="kind"]').selectOption("server-renewal");
      await dialog.locator('[name="title"]').fill("synthetic-renewal");
      await dialog.getByRole("button", { name: t.addFollowup, exact: true }).click();
      await dialog.getByRole("heading", { name: "synthetic-renewal" }).waitFor();
      await dialog.locator("summary").filter({ hasText: t.reschedule }).click();
      await dialog.getByRole("button", { name: t.saveDate, exact: true }).click();

      await tab(t.tabs.financial).click();
      await dialog.locator('[name="currency"]').selectOption("BHD");
      await dialog.locator('[name="amount"]').fill(lang === "ar" ? "٢٣٫١٢٥" : "23.125");
      await dialog.locator('[name="sourceId"]').fill("fixture-invoice-private");
      await dialog.locator('[name="sourceLine"]').fill("line-1");
      await dialog.locator('[name="resource"]').fill("fixture-resource");
      await dialog.getByRole("button", { name: t.recordDraft, exact: true }).click();
      await dialog.locator("summary").filter({ hasText: t.pending }).click();
      await dialog.getByText("fixture-invoice-private", { exact: true }).waitFor();
      await dialog.getByRole("button", { name: t.confirm, exact: true }).click();
      await dialog.locator("summary").filter({ hasText: t.confirmed }).waitFor();
      await expectNoOverflow();

      await tab(t.tabs.active).click();
      const minute = (at: number) => new Date(at).toISOString().slice(0, 16);
      await dialog.locator('[name="sourceId"]').fill("fixture-time");
      await dialog.locator('[name="start"]').fill(minute(f.now - 3600_000));
      await dialog.locator('[name="end"]').fill(minute(f.now - 1800_000));
      await dialog.getByRole("button", { name: t.recordTime, exact: true }).click();
      await dialog.getByText("fixture-time", { exact: true }).waitFor();

      await tab(t.tabs.dashboard).click();
      await dialog.getByRole("heading", { name: new RegExp(project) }).waitFor();
      const row = dialog.locator("article").filter({ hasText: project });
      const numberingSystem = lang === "ar" ? "arab" : undefined;
      const money = new Intl.NumberFormat(lang, { style: "currency", currency: "BHD", numberingSystem }).format(23.125);
      expect(await row.locator("strong bdi").textContent()).toBe(money);
      expect(await row.getByText(t.activeTime, { exact: true }).locator("+ dd").textContent()).toContain(new Intl.NumberFormat(lang, { numberingSystem }).format(30));
      await expectNoOverflow();
      await page.evaluate(readFileSync(join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js"), "utf8"));
      expect(await page.evaluate<string[]>("axe.run('.planner',{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>v.id))")).toEqual([]);
      if (process.env.NEO_SHOTS_DIR) await page.screenshot({ path: join(process.env.NEO_SHOTS_DIR, "14-finops-" + lang + ".png") });
      await page.keyboard.press("Escape");
      expect(await dialog.isVisible()).toBe(false);
      const workspace = await page.request.get(url + "/api/workspace");
      expect(await workspace.text()).not.toContain("fixture-invoice-private");
      expect(outbound).toEqual([]);
    } finally {
      try { await context?.close(); }
      finally { server.stop(true); planner.close(); f.stop(); }
    }
  }, 60000);
}
