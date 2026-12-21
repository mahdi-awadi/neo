// Evidence for the build label's "latest" status (ADR-0056 amendment): a phone screenshot of the console header
// per locale and per freshness state, with console errors and failed requests counted. The demo console is the
// real web app over an in-memory ledger; nothing reaches Telegram or a worker.
//   bun --no-env-file tools/console-demo/capture-build.ts <before|after> <outDir> [scenario,...]
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startConsoleDemo, type DemoOptions } from "./demo";

const BUILD = { version: "0.1.0", sha: "b710b32", branch: "dev" };
const GAP = { running: "b710b32", branch: "dev", integration: "dev", commits: 3, days: 0, high: false, adrs: [] as string[] };
const NOW = Date.now();
// Scenario name → what the last git check found. "unknown" = not checked, or git unreadable: no claim is made.
const SCENARIOS: Record<string, DemoOptions> = {
  current: { build: BUILD, buildCheck: () => ({ current: true, checkedAt: NOW - 60_000 }) },
  behind: { build: BUILD, buildCheck: () => ({ gap: GAP, checkedAt: NOW - 60_000 }), deployGap: () => GAP },
  unknown: { build: BUILD },
};

const [phase, outDir, only] = process.argv.slice(2);
if ((phase !== "before" && phase !== "after") || !outDir) throw new Error("usage: capture-build.ts <before|after> <outDir> [scenario,...]");
mkdirSync(outDir, { recursive: true });
const exe = chromium.executablePath();
if (!existsSync(exe)) throw new Error("Chromium is not installed for playwright-core");
const names = (only ? only.split(",") : Object.keys(SCENARIOS)).filter((n) => SCENARIOS[n]);
const log = join(outDir, "captures.json");
const captures: unknown[] = existsSync(log) ? JSON.parse(readFileSync(log, "utf8")).captures : [];
const browser = await chromium.launch({ executablePath: exe });
for (const name of names) {
  const demo = startConsoleDemo(0, SCENARIOS[name]);
  for (const [lang, layout] of [["en", "desktop"], ["ar", "desktop"], ["en", "phone"], ["ar", "phone"]] as const) {
    const phone = layout === "phone";
    const ctx = await browser.newContext(phone
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: lang }
      : { viewport: { width: 1280, height: 800 }, locale: lang });
    const page = await ctx.newPage();
    let consoleErrors = 0;
    let failedRequests = 0;
    page.on("console", (m) => { if (m.type() === "error") consoleErrors++; });
    page.on("requestfailed", () => failedRequests++);
    page.on("response", (r) => { if (r.status() >= 400) failedRequests++; });
    await page.goto(demo.loginUrl);
    if (lang === "ar") { await page.evaluate(() => (document.cookie = "neo_lang=ar; path=/")); await page.reload(); }
    await page.locator("#ver:not([hidden])").waitFor({ state: "attached" });
    await page.waitForTimeout(2200); // the splash fades out after about 1.2 s
    if (phone) { await page.locator("#menu").click(); await page.waitForTimeout(500); } // the label sits in the menu drawer
    const dir = await page.evaluate(() => document.documentElement.dir || "ltr");
    const file = `${phase}-${name}-${layout}-${lang}.png`;
    await page.screenshot({ path: join(outDir, file) });
    captures.push({ screen: `build-label-${name}-${layout}`, phase, locale: lang, dir, file, consoleErrors, failedRequests, label: (await page.locator("#ver").innerText()).trim() });
    await ctx.close();
  }
  demo.stop();
}
await browser.close();
// A re-run replaces the entry of the same file instead of repeating it.
const byFile = new Map((captures as Array<{ file: string }>).map((c) => [c.file, c]));
writeFileSync(log, JSON.stringify({ captures: [...byFile.values()] }, null, 1));
console.log(`wrote ${captures.length} captures to ${log}`);
