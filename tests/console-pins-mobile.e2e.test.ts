// ADR-0071 end to end, in a real browser at a phone's size: a pin's Open lands on the item, where it can be
// answered by typing; a plan pin shows the plan, rendered, with a Download link, before Approve or Drop.
// Runs the real console (tools/console-demo) on 127.0.0.1 with Chromium from the local Playwright cache;
// skipped when that browser is not installed. NEO_SHOTS_DIR=<dir> also saves the screenshots.
import { browserTests } from "./browser-process";
import { switchToArabic } from "./helpers/console-language";
import { expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
  if (lang === "ar") await switchToArabic(page);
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
  "Review on a plan pin shows the plan rendered and readable, a Download link, and Approve & build / Cancel plan",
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
    const cancel = sheet.getByRole("button", { name: "Cancel plan" });
    expect(await sheet.getByRole("button", { name: "Dismiss candidate" }).count()).toBe(0);
    page.once("dialog", (d) => void d.dismiss());
    await cancel.tap();
    expect(await sheet.isVisible()).toBe(true);
    expect(demo.ledger.planById(demo.ids.planId)!.status).toBe("sent");
    const submitted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/card-action");
    page.once("dialog", (d) => void d.accept());
    await cancel.tap();
    expect((await submitted).postDataJSON()).toMatchObject({
      kind: "plan", id: demo.ids.planId, action: "drop", version: 1, stamp: "awaiting",
    });
    await page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    expect(demo.ledger.planById(demo.ids.planId)!.status).toBe("abandoned");
    await page.close();
  },
  60_000,
);

const waitingRow = (page: Page, id: string) => page.locator("#vtodos .rrow", { has: page.locator(`[data-ref="dec:${id}"]`) });
/** The operator's state: the plan was taken off the strip, so the Queue is the only place left to decide it. */
async function queueWithPlanHidden(page: Page): Promise<void> {
  await row(page, "Plan waiting for your approval").locator(".pinx").tap();
  await row(page, "Plan waiting for your approval").waitFor({ state: "detached" });
  await page.locator(".tab[data-v=todos]").tap();
  await waitingRow(page, demo.ids.card).waitFor();
}

check(
  "a plan hidden from the strip is reviewed and dropped from the Queue's waiting card, and its row goes at once",
  async () => {
    const page = await phone();
    await queueWithPlanHidden(page);
    const plan = waitingRow(page, demo.ids.card);
    const review = plan.locator(".pinact");
    await expect(review.allTextContents()).resolves.toEqual(["Review"]);
    const both = page.locator("#vtodos .rrow", { has: page.locator("[data-act=dismiss-waiting]") }).first();
    await expect(both.locator(".pinact").count()).resolves.toBe(2);
    // Both buttons sit side by side, inside the phone's width, and the text keeps a readable column.
    const [open, dismiss] = await Promise.all([both.locator("[data-act=project-next]").boundingBox(), both.locator("[data-act=dismiss-waiting]").boundingBox()]);
    expect(open!.y).toBe(dismiss!.y);
    expect(Math.max(open!.x + open!.width, dismiss!.x + dismiss!.width)).toBeLessThanOrEqual(390);
    expect((await both.locator(".tw").boundingBox())!.width).toBeGreaterThanOrEqual(200);
    // A long question is cut with an ellipsis: no row or card is wider than the screen.
    await expect(page.locator("#vtodos .card").first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).resolves.toBe(true);
    await plan.scrollIntoViewIfNeeded();
    await shot(page, "queue-waiting-390");
    await review.tap();
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc h3.mh").first().waitFor();
    page.once("dialog", (d) => void d.accept());
    await sheet.locator(".acts.stick button", { hasText: "Cancel plan" }).tap();
    await page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    // Well under the 15s poll: the action itself redraws the Queue.
    await plan.waitFor({ state: "detached", timeout: 4_000 });
    expect(demo.ledger.planById(demo.ids.planId)!.status).toBe("abandoned");
    await page.close();
  },
  60_000,
);

check(
  "Arabic (RTL): a waiting row's button is Arabic and its id stays left-to-right",
  async () => {
    const page = await phone("ar");
    // The strip's text is the ledger's own question, so the same row lookup works in Arabic.
    await queueWithPlanHidden(page);
    const plan = waitingRow(page, demo.ids.card);
    await expect(plan.locator(".pinact").allTextContents()).resolves.toEqual(["مراجعة"]);
    await expect(plan.locator(".tm [dir=ltr]", { hasText: `#${demo.ids.card.slice(0, 8)}` }).count()).resolves.toBe(1);
    await plan.scrollIntoViewIfNeeded();
    await shot(page, "queue-waiting-ar-390");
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
    expect(await sheet.locator(".acts.stick button", { hasText: "Cancel plan" }).isEnabled()).toBe(true);
  } finally { gate.resolve(); await page.close(); }
}, 60_000);

check("a plan cannot enable approval from a preview of changed bytes", async () => {
  const page = await phone();
  try {
    const plan = demo.ledger.planById(demo.ids.planId)!;
    writeFileSync(join(plan.folder, plan.path), "# A draft for different work\n");
    const preview = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/md-file" && url.searchParams.get("view") === "html";
    });
    await row(page, "Plan waiting for your approval").locator(".pinact").click();
    expect((await preview).status()).toBe(409);
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc", { hasText: "Review the current version" }).waitFor();
    expect(await sheet.getByRole("button", { name: "Approve & build" }).isDisabled()).toBe(true);
    expect(await sheet.getByRole("button", { name: "Cancel plan" }).isEnabled()).toBe(true);
    expect(await sheet.locator("a.mdl").isVisible()).toBe(false);
  } finally { await page.close(); }
}, 60_000);

check("an old plan can request a new review, then adopt the candidate without queuing a build", async () => {
  const plan = demo.ledger.planById(demo.ids.planId)!;
  demo.ledger.upsertPlan({ ...plan, version: plan.version + 1, source: undefined, exactSha256: undefined });
  const page = await phone();
  try {
    await row(page, "Plan waiting for your approval").locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc h3.mh").first().waitFor();
    expect(await sheet.getByRole("button", { name: "Approve & build" }).isDisabled()).toBe(true);
    await sheet.getByRole("button", { name: "Request new review" }).click();
    const adopt = sheet.getByRole("button", { name: "Adopt version" });
    await adopt.waitFor();
    expect(demo.ledger.planById(plan.id)?.source).toBe("external");
    expect(demo.ledger.todoForPlan(plan.id)).toBeUndefined();
    page.once("dialog", dialog => void dialog.accept());
    await adopt.click();
    await sheet.getByRole("button", { name: "Approve & build" }).and(sheet.locator("button:enabled")).waitFor();
    expect(demo.ledger.planById(plan.id)?.source).toBe("adopted");
    expect(demo.ledger.todoForPlan(plan.id)).toBeUndefined();
  } finally { await page.close(); }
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
    const downloadRequest = (url: URL) => url.pathname === "/md-file" && !url.searchParams.has("view");
    await page.route(downloadRequest, route => route.fulfill({ status: 404 }), { times: 1 });
    await sheet.locator("a.mdl").click();
    await sheet.locator(".plandoc", { hasNotText: "download required" }).waitFor();
    expect(await approve.isDisabled()).toBe(true);
    const download = page.waitForEvent("download");
    await sheet.locator("a.mdl").click();
    expect(await (await download).failure()).toBeNull();
    expect(await approve.isEnabled()).toBe(true);
  } finally { await page.close(); }
}, 60_000);
