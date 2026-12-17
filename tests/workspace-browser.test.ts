import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { workspaceFixture } from "./workspace-fixture";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";

const out = process.env.NEO_SHOTS_DIR;
const exe = chromium.executablePath();
const axe = join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js");
let browser: Browser;
const available = existsSync(exe) && existsSync(axe);
beforeAll(async () => { if (available) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

test("workspace language keys match", () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(ar).sort());
});

for (const lang of ["en", "ar"] as const) for (const phone of [false, true]) {
  const label = lang + "-" + (phone ? "phone" : "desktop");
  test.skipIf(!available)("workspace ten projects to a failed check and a stale action " + label, async () => {
    const fixture = workspaceFixture(lang, true, true);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: r => fixture.app.fetch(r) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({
      locale: lang, serviceWorkers: "block", reducedMotion: "reduce",
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 940 }, isMobile: phone, hasTouch: phone,
    });
    context.setDefaultTimeout(7000);
    let outbound = 0;
    const errors: string[] = [];
    const posts: number[] = [];
    const capture = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (out) await page.screenshot({ path: join(out, "workspace-" + label + "-" + name + ".png"), animations: "disabled" });
    };
    try {
      if (out) mkdirSync(out, { recursive: true });
      await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
      let baseline = false;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        if (!baseline) outbound++;
        return route.abort();
      });
      const [page, stale] = await Promise.all([context.newPage(), context.newPage()]);
      for (const p of [page, stale]) {
        p.on("pageerror", e => errors.push(e.message));
        p.on("response", r => { if (r.url().endsWith("/api/card-action")) posts.push(r.status()); });
      }
      const start = performance.now();
      await page.goto(url + "/workspace");
      const selected = page.locator('[data-project="shop-api"]');
      if (phone) await page.locator("#show-projects").click();
      await selected.waitFor();
      const loadMs = Math.round(performance.now() - start);
      expect(await page.locator("[data-project]").count()).toBe(10);
      expect(await page.locator("html").getAttribute("dir")).toBe(lang === "ar" ? "rtl" : "ltr");
      if (phone) await capture(page, "projects");
      await page.locator('[data-project="shop-web"]').press("Enter");
      await page.locator("h1:focus").filter({ hasText: "shop-web" }).waitFor();
      if (phone) await page.locator("#show-projects").click();
      const task = performance.now();
      await selected.focus();
      await page.keyboard.press("Enter");
      await page.locator("[data-check=fail]").getByText("Legacy price field", { exact: true }).waitFor();
      const failedCheckMs = Math.round(performance.now() - task);
      expect(await page.locator("[data-check=fail]").count()).toBe(1);
      expect(await page.locator('[data-client="shop-ios"]').count()).toBe(1);
      await capture(page, "project");
      await page.evaluate(readFileSync(axe, "utf8"));
      const violations = await page.evaluate("axe.run({runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))");
      expect(violations).toEqual([]);
      await stale.goto(url + "/workspace");
      await stale.locator("[data-option='1']").waitFor();
      await page.locator("[data-option='0']").click();
      await page.locator('[data-notice="saved"]').waitFor();
      await stale.locator("[data-option='1']").click();
      await stale.locator('[data-notice="stale"]').waitFor();
      expect(posts).toEqual([200, 409]);
      expect(fixture.ledger.decisionById(fixture.id)?.status).toBe("answered");
      await capture(stale, "stale");
      await page.locator("#pair").click();
      await page.locator("#pair-code").waitFor();
      await page.locator("#revoke").click();
      await page.locator('[data-notice="revoked"]').waitFor();
      expect(await page.locator("#pair-code").count()).toBe(0);
      const bytes = await page.evaluate(async () => (await (await fetch("/workspace/app.js")).arrayBuffer()).byteLength);
      expect(errors).toEqual([]);
      expect(outbound).toBe(0);
      baseline = true;
      const oldStart = performance.now();
      await page.goto(url);
      await page.locator('.tab[data-v="projects"]').click();
      await page.locator('#pjrows [data-project="shop-api"]').waitFor();
      const consoleProjectsMs = Math.round(performance.now() - oldStart);
      const consoleBytes = await page.evaluate(async () => (await (await fetch("/app.js")).arrayBuffer()).byteLength);
      if (out) writeFileSync(join(out, "workspace-" + label + ".json"), JSON.stringify({
        lang, phone, loadMs, failedCheckMs, consoleProjectsMs, bytes, consoleBytes, violations, posts, outbound,
      }, null, 2));
    } finally {
      await context.close();
      server.stop(true);
      fixture.stop();
    }
  }, 60_000);
}
