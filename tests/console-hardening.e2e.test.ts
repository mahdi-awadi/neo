// Review fixes seen in a real browser (local Chromium, the console demo): a deploy row's Answer offers a way on, an
// approval never moves the operator off their tab, and an approval's line breaks stay. Skipped without the browser.
import { test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";

const exe = chromium.executablePath();
const run = existsSync(exe);
let demo: ConsoleDemo;
let browser: Browser;

beforeAll(async () => {
  if (run) browser = await chromium.launch({ executablePath: exe });
});
afterAll(async () => {
  await browser?.close();
});
beforeEach(() => {
  if (run) demo = startConsoleDemo(0);
});
afterEach(() => demo?.stop());

async function open(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1420, height: 800 } });
  await page.goto(demo.loginUrl);
  await page.locator("#pins .pinr").first().waitFor();
  return page;
}

test.skipIf(!run)("a deploy row's Answer opens a sheet that links to the project's deploy card", async () => {
  demo.ledger.openDecision({ kind: "decision", question: "Deploy #7: neo to prod, 3 commits", folder: "/tmp/neo-demo", project: "neo" }, Date.now() - 60_000);
  const page = await open();
  await page.locator("#pins .pinr", { hasText: "Deploy #7" }).locator(".pinact").click();
  const link = page.locator("#tdsheet button", { hasText: "Open the project's deploy card" });
  await link.waitFor();
  await link.click();
  await page.waitForFunction(() => document.getElementById("vprojects")!.classList.contains("on") && !(document.getElementById("tdsheet") as HTMLDialogElement).open);
  await page.close();
}, 60_000);

test.skipIf(!run)("an approval from any session leaves the operator on their tab, and its line breaks stay", async () => {
  const page = await open();
  await page.locator('.tab[data-v="threads"]').click();
  await page.waitForFunction(() => document.getElementById("vthreads")!.classList.contains("on"));
  await demo.escalate("file write outside the project folder: /tmp/a\nsecond line");
  await page.locator(".escc").waitFor({ state: "attached" });
  expect(await page.evaluate(() => document.getElementById("vthreads")!.classList.contains("on"))).toBe(true);
  expect(await page.evaluate(() => document.getElementById("vactivity")!.classList.contains("on"))).toBe(false);
  expect(await page.locator(".escc").first().evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre-wrap");
  await page.close();
}, 60_000);

test.skipIf(!run)("file events link only UUID download paths and display names as text", async () => {
  const page = await browser.newPage();
  const valid = "/file?token=" + crypto.randomUUID();
  await page.route("**/stream", route => route.fulfill({
    contentType: "text/event-stream",
    body: "retry: 60000\n\n" + [valid, "https://example.invalid/file", valid + "&other=1", "/file?token=bad"]
      .map((url, i) => "data: " + JSON.stringify({ type: "file", name: "<b>report</b>" + i, url }) + "\n\n").join(""),
  }));
  await page.goto(demo.loginUrl);
  const rows = page.locator("#feed .row", { hasText: "<b>report</b>" });
  await rows.nth(3).waitFor();
  expect(await rows.locator("b").count()).toBe(0);
  expect(await rows.locator("a").count()).toBe(1);
  expect(await rows.first().locator("a").getAttribute("href")).toBe(valid);
  expect(await rows.first().locator("time[datetime]").count()).toBe(1);
  await page.close();
}, 60_000);

test.skipIf(!run)("thread search accepts only highlight markers and valid thread IDs", async () => {
  const page = await open();
  await page.route("**/api/search?**", route => route.fulfill({ json: { rows: [
    { threadId: 7, project: "<b>neo</b>", snippet: "&lt;tag&gt; <mark>found</mark> &amp; &amp;lt;", at: Date.now() },
    { threadId: "unknown", snippet: "<b>unformatted</b>", at: Date.now() },
  ] } }));
  await page.locator('.tab[data-v="threads"]').click();
  await page.locator("#tq").fill("found");
  const hits = page.locator("#thits .thit");
  await hits.nth(1).waitFor();
  expect(await hits.locator("mark").textContent()).toBe("found");
  expect(await hits.first().getAttribute("data-id")).toBe("7");
  expect(await hits.first().textContent()).toContain("<tag> found & &lt;");
  expect(await hits.locator("b").count()).toBe(0);
  expect(await hits.nth(1).textContent()).toContain("<b>unformatted</b>");
  expect(await hits.nth(1).getAttribute("data-act")).toBeNull();
  await page.close();
}, 60_000);
