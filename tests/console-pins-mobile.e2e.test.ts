// ADR-0071 end to end, in a real browser at a phone's size: a pin's Open lands on the item, where it can be
// answered by typing; a plan pin shows the plan, rendered, with a Download link, before Approve or Drop.
// Runs the real console (tools/console-demo) on 127.0.0.1 with Chromium from the local Playwright cache;
// skipped when that browser is not installed. NEO_SHOTS_DIR=<dir> also saves the screenshots.
import { browserTests } from "./browser-process";
import { expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
const SHOTS = process.env.NEO_SHOTS_DIR;
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

let demo: ConsoleDemo;
let browser: Browser;

beforeAll(async () => {
  if (run) browser = await chromium.launch({ executablePath: exe });
});
afterAll(async () => {
  await browser?.close();
});
// Each test gets its own console and ledger: an answered or dropped item never leaks into the next one.
beforeEach(() => {
  if (run) demo = startConsoleDemo(0);
});
afterEach(() => demo?.stop());

async function phone(lang: "en" | "ar" = "en"): Promise<Page> {
  const page = await browser.newPage({ ...PHONE, locale: lang });
  await page.goto(demo.loginUrl);
  if (lang === "ar") {
    // Exercise the real switch and wait for the translated document, so a
    // pending English render cannot satisfy the pin selector below.
    await page.locator("#lang").click();
    await page.locator('html[lang="ar"]').waitFor({ timeout: 10_000 });
  }
  await page.locator("#pins .pinr").first().waitFor();
  return page;
}
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
const row = (page: Page, text: string) => page.locator("#pins .pinr", { hasText: text });

check(
  "Open on the stale reminder lands on the question; the operator types an answer and the pin goes",
  async () => {
    const page = await phone();
    await shot(page, "pins-strip-390");
    await row(page, "Should I write a plan").locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    await sheet.waitFor({ state: "visible" });
    // The full question, never cut, and the decision it is about.
    await expect(sheet.locator("h2", { hasText: "Should I write a plan to cut the memory each Neo worker uses for browser tools?" }).count()).resolves.toBe(1);
    const box = sheet.locator("textarea#itans");
    await box.tap();
    await box.fill("Yes — write the plan, keep the shared browser under 1 GB.");
    await expect(box.evaluate((el) => el === document.activeElement)).resolves.toBe(true);
    // Nothing covers the box: it is inside the viewport and it is the element at its own centre.
    const b = (await box.boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(844);
    await expect(page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLElement | null)?.id, [b.x + b.width / 2, b.y + b.height / 2])).resolves.toBe("itans");
    await shot(page, "pins-answer-typed-390");
    await sheet.locator("form.ireply button[type=submit]").tap();
    await page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    expect(demo.ledger.decisionById(demo.ids.hidden)).toMatchObject({ status: "answered", answer: "Yes — write the plan, keep the shared browser under 1 GB." });
    await page.waitForFunction(() => ![...document.querySelectorAll("#pins .pinr")].some((r) => r.textContent?.includes("Should I write a plan")));
    await page.close();
  },
  60_000,
);

check(
  "a decision with options is answered with one tap",
  async () => {
    const page = await phone();
    await row(page, "Which payment provider").locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    await sheet.locator("button", { hasText: "ZainCash" }).tap();
    await page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    expect(demo.ledger.decisionById(demo.ids.options)).toMatchObject({ status: "answered", answer: "ZainCash" });
    await page.close();
  },
  60_000,
);

check(
  "Review on a plan pin shows the plan rendered and readable, a Download link, and Approve & build / Drop",
  async () => {
    const page = await phone();
    const review = row(page, "Plan waiting for your approval").locator(".pinact");
    await expect(review.textContent()).resolves.toBe("Review");
    await review.click();
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc h3.mh").first().waitFor();
    await expect(sheet.locator(".plandoc").textContent()).resolves.toContain("one shared browser per host");
    // Raw HTML in the file is text, never markup.
    await expect(sheet.locator(".plandoc script").count()).resolves.toBe(0);
    // Readable on a phone: no sideways scroll of the sheet (a table or code block scrolls on its own).
    await expect(sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).resolves.toBe(true);
    const dl = sheet.locator("a.mdl[download]");
    await expect(dl.getAttribute("href")).resolves.toContain("/md-file?path=");
    await shot(page, "plan-review-390");
    // Download is the same file, through the same endpoint and checks.
    const got = await dl.evaluate((a) => fetch((a as HTMLAnchorElement).href).then(async (r) => ({ status: r.status, disposition: r.headers.get("content-disposition"), text: await r.text() })));
    expect(got.status).toBe(200);
    expect(got.disposition).toContain("attachment");
    expect(got.text).toContain("# Plan: cut the memory");
    // A long plan: the action bar sticks to the bottom of the sheet, in view without scrolling to the end.
    const approve = sheet.locator(".acts.stick button", { hasText: "Approve & build" });
    await expect(approve.count()).resolves.toBe(1);
    expect(await approve.isEnabled()).toBe(true);
    await expect(sheet.evaluate((el) => el.scrollHeight > el.clientHeight * 2)).resolves.toBe(true);
    const ab = (await approve.boundingBox())!;
    expect(ab.y).toBeGreaterThan(0);
    expect(ab.y + ab.height).toBeLessThanOrEqual(844);
    await sheet.locator(".plandoc").evaluate((el) => el.scrollIntoView({ block: "end" }));
    await shot(page, "plan-review-actions-390");
    page.once("dialog", (d) => void d.accept());
    await sheet.locator(".acts.stick button", { hasText: "Drop" }).tap();
    await page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    expect(demo.ledger.planById(demo.ids.planId)!.status).toBe("abandoned");
    await page.close();
  },
  60_000,
);

check(
  "Arabic (RTL): the opened item reads right-to-left, its labels are Arabic, and numbers stay left-to-right",
  async () => {
    const page = await phone("ar");
    await expect(page.evaluate(() => document.documentElement.dir)).resolves.toBe("rtl");
    const review = row(page, "Plan waiting for your approval").locator(".pinact");
    await expect(review.textContent()).resolves.toBe("مراجعة");
    await review.click();
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc h3.mh").first().waitFor();
    await expect(sheet.locator("a.mdl[download]").textContent()).resolves.toBe("تنزيل ملف .md");
    // The version is an LTR run inside the Arabic line.
    await expect(sheet.locator("bdi[dir=ltr], [dir=ltr]", { hasText: "v1" }).count()).resolves.toBeGreaterThan(0);
    await shot(page, "plan-review-ar-390");
    await page.close();
  },
  60_000,
);

check("a plan cannot start work while its preview is pending or unavailable", async () => {
  const page = await phone();
  const gate = Promise.withResolvers<void>();
  try {
    await page.route("**/md-file?*view=html", async route => {
      await gate.promise;
      await route.fulfill({ status: 404, body: "plan missing" });
    });
    await row(page, "Plan waiting for your approval").locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    const approve = sheet.locator(".acts.stick button", { hasText: "Approve & build" });
    await approve.waitFor();
    expect(await approve.isDisabled()).toBe(true);
    gate.resolve();
    await sheet.locator(".plandoc", { hasText: "plan missing" }).waitFor();
    expect(await approve.isDisabled()).toBe(true);
    expect(await sheet.locator("a.mdl").isVisible()).toBe(false);
    expect(await sheet.locator(".acts.stick button", { hasText: "Drop" }).isEnabled()).toBe(true);
  } finally { gate.resolve(); await page.close(); }
}, 60_000);

check("a large plan offers download before enabling approval", async () => {
  const page = await phone();
  try {
    await page.route("**/md-file?*view=html", route => route.fulfill({
      status: 413, headers: { "x-neo-md-download": "available" }, body: "download required",
    }));
    await row(page, "Plan waiting for your approval").locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    const approve = sheet.locator(".acts.stick button", { hasText: "Approve & build" });
    await sheet.locator(".plandoc", { hasText: "download required" }).waitFor();
    expect(await approve.isDisabled()).toBe(true);
    const failOnce = /\/md-file\?path=[^&]+$/;
    await page.route(failOnce, route => route.fulfill({ status: 404 }), { times: 1 });
    await sheet.locator("a.mdl").click();
    await sheet.locator(".plandoc", { hasNotText: "download required" }).waitFor();
    expect(await approve.isDisabled()).toBe(true);
    const download = page.waitForEvent("download");
    await sheet.locator("a.mdl").click();
    expect(await (await download).failure()).toBeNull();
    expect(await approve.isEnabled()).toBe(true);
  } finally { await page.close(); }
}, 60_000);
