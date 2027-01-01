import { browserTests, launchTestBrowser } from "./browser-process";
import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createWebApp } from "../src/frontends/web";
import { openPlanner } from "../src/engine/planner";
import { workspaceFixture } from "./workspace-fixture";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
let browser: Browser;
beforeAll(async () => { if (run) browser = await launchTestBrowser(); });
afterAll(async () => { await browser?.close(); });

for (const lang of ["en","ar"] as const) {
  check("operator planner in " + lang, async () => {
    let context: BrowserContext | undefined;
    const f = workspaceFixture(lang);
    const planner = openPlanner(":memory:");
    const app = createWebApp({...f.deps,planner});
    const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:req => app.fetch(req)});
    try {
      const url = "http://127.0.0.1:" + server.port;
      context = await browser.newContext({locale:lang,viewport:lang==="ar"?{width:390,height:844}:{width:1400,height:950}});
      await context.addCookies([{name:"neo_session",value:f.token,url,httpOnly:true}]);
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      await page.goto(url + "/workspace");
      await page.locator("#planner-open").click();
      const dialog = page.getByRole("dialog");
      await dialog.locator('[name="title"]').fill("Hosting");
      await dialog.locator('[name="due"]').fill("2020-01-02");
      await dialog.locator('[name="kind"]').selectOption("payable");
      await dialog.locator('[name="amount"]').fill("23.10");
      await dialog.locator('button[type="submit"]').click();
      await dialog.getByText("Hosting",{exact:true}).waitFor();
      expect(planner.list().totals.USD?.payable).toBe(2310);
      expect(await dialog.locator("[data-overdue]").count()).toBe(1);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(readFileSync(join(import.meta.dir,"../apps/web/node_modules/axe-core/axe.min.js"), "utf8"));
      expect(await page.evaluate<string[]>("axe.run('.planner',{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>v.id))")).toEqual([]);
      await page.keyboard.press("Escape");
      await page.reload();
      await page.locator('#planner-open [data-due="1"]').waitFor();
      await page.locator("#planner-open").click();
      await dialog.locator("[data-complete]").click();
      await dialog.getByText("Hosting",{exact:true}).waitFor({state:"detached"});
      expect(planner.list().items).toHaveLength(0);
    } finally {
      try { await context?.close(); }
      finally { server.stop(true); planner.close(); f.stop(); }
    }
  }, 60000);
}
