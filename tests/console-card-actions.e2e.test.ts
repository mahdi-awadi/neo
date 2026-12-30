// ADR-0102 end to end, in a real browser: the console's card buttons run the one engine action path. Runs the real
// console (tools/console-demo) on 127.0.0.1 with Chromium from the local Playwright cache — a desk, the card
// actions and a fake Telegram surface that records the card edits — and is skipped when that browser is missing.
// NEO_SHOTS_DIR=<dir> also saves the screenshots.
import { browserTests } from "./browser-process";
import { switchToArabic } from "./helpers/console-language";
import { expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
const SHOTS = process.env.NEO_SHOTS_DIR;
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1420, height: 700 } };
const REASON = "risky shell command: gh run rerun 28413377 --repo acme/neo-web --failed";

let demo: ConsoleDemo;
let browser: Browser;

beforeAll(async () => {
  if (run) browser = await chromium.launch({ executablePath: exe });
});
afterAll(async () => {
  await browser?.close();
});
// Each test gets its own console and ledger: an answered approval never leaks into the next one.
beforeEach(() => {
  if (run) demo = startConsoleDemo(0);
});
afterEach(() => demo?.stop());

type Size = typeof PHONE | typeof DESKTOP;

async function open(lang: "en" | "ar", size: Size, blankCsrf = false): Promise<Page> {
  const page = await browser.newPage({ ...size, locale: lang });
  await page.goto(demo.loginUrl);
  if (blankCsrf) {
    // A tab that holds no token (the console may be served from a cache, so the page is not rewritten): the page's
    // script reads an empty CSRF meta, as a tab left open across an upgrade or a new login would send.
    await page.addInitScript(() => {
      const get = Element.prototype.getAttribute;
      Element.prototype.getAttribute = function (this: Element, n: string) {
        return this instanceof HTMLMetaElement && this.name === "neo-csrf" && n === "content" ? "" : get.call(this, n);
      };
    });
  }
  if (lang === "ar") await switchToArabic(page);
  else if (blankCsrf) await page.reload();
  await page.locator("#pins .pinr").first().waitFor();
  return page;
}
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
/** Raise an approval and open its sheet from the pins strip. */
async function openApproval(page: Page, id: string) {
  const row = page.locator(`#pins .pinr`, { hasText: "gh run rerun" }).first();
  await row.waitFor();
  await row.locator(".pinact").click();
  const sheet = page.locator("#tdsheet");
  await sheet.locator(`[data-subject="dec:${id}"]`).waitFor();
  return sheet;
}
const closed = (page: Page) => page.waitForFunction(() => !(document.getElementById("tdsheet") as HTMLDialogElement).open);

check(
  "EN: the approval sheet shows the sentence, the command as a code block, Allow and Deny; Allow releases the waiting call and the fake Telegram card says 'on the console'",
  async () => {
    const { id, verdict } = await demo.escalate(REASON);
    expect(demo.telegram.posted.map((p) => p.id)).toEqual([id]);
    const page = await open("en", DESKTOP);
    const sheet = await openApproval(page, id);
    await expect(sheet.locator("h2").first().textContent()).resolves.toBe("Approval");
    await expect(sheet.locator(".escr pre, .escr code").count()).resolves.toBeGreaterThan(0);
    await expect(sheet.locator(".escr").textContent()).resolves.toContain("gh run rerun 28413377");
    await expect(sheet.locator(".acts button", { hasText: "Allow" }).count()).resolves.toBe(1);
    await expect(sheet.locator(".acts button", { hasText: "Deny" }).count()).resolves.toBe(1);
    await shot(page, "approval-sheet-en");
    await sheet.locator(".acts button", { hasText: "Allow" }).click();
    await expect(verdict).resolves.toBe("allow");
    await page.waitForFunction(() => document.querySelectorAll('#tdsheet [data-subject^="dec:"] .acts').length === 0 || !(document.getElementById("tdsheet") as HTMLDialogElement).open);
    expect(demo.ledger.decisionById(id)).toMatchObject({ status: "answered", answer: "allow", answeredVia: "web" });
    expect(demo.telegram.edits.at(-1)).toMatchObject({ subject: `dec:${id}` });
    expect(demo.telegram.edits.at(-1)!.line).toMatch(/^✅ Allowed — on the console · \d\d:\d\d UTC$/);
    await page.close();
  },
  60_000,
);

for (const [name, size, shotName] of [["desktop", DESKTOP, "approval-sheet-ar"], ["390 px", PHONE, "approval-sheet-ar-390"]] as const) {
  check(
    `AR (${name}): the sheet runs right to left; the command, the age and the ids are LTR; Deny denies the call`,
    async () => {
      const { id, verdict } = await demo.escalate(REASON);
      const page = await open("ar", size);
      await expect(page.evaluate(() => document.documentElement.dir)).resolves.toBe("rtl");
      const sheet = await openApproval(page, id);
      await expect(sheet.locator(".acts button").first().textContent()).resolves.toBe("سماح");
      // Direction of the sheet is RTL; every number-bearing element is an LTR run.
      await expect(sheet.locator('[data-subject^="dec:"]').evaluate((el) => getComputedStyle(el).direction)).resolves.toBe("rtl");
      const dirs = await sheet.locator(".escr pre, .escr code, .rfo bdi, .rfo [dir=ltr]").evaluateAll((els) => els.map((el) => ({ text: el.textContent ?? "", dir: getComputedStyle(el).direction, isolate: getComputedStyle(el).unicodeBidi })));
      expect(dirs.length).toBeGreaterThan(0);
      for (const d of dirs) expect(d.dir).toBe("ltr");
      const cmd = await sheet.locator(".escr").evaluate((el) => [...el.querySelectorAll("pre, code")].map((c) => getComputedStyle(c).direction));
      expect(cmd.length).toBeGreaterThan(0);
      expect(cmd.every((d) => d === "ltr")).toBe(true);
      // The age line ("… · 0 s") has no digit outside an LTR run.
      const loose = await sheet.locator(".rfo").evaluateAll((els) =>
        els.filter((el) => /\d/.test(el.textContent ?? "") && ![...el.querySelectorAll("*")].some((c) => /\d/.test(c.textContent ?? "") && getComputedStyle(c).direction === "ltr") && getComputedStyle(el).direction !== "ltr").map((el) => el.textContent),
      );
      expect(loose).toEqual([]);
      await shot(page, shotName);
      if (size === PHONE) {
        // The Allow/Deny bar is inside the viewport on a phone, in the sticky bar.
        const b = (await sheet.locator(".acts.stick").boundingBox())!;
        expect(b.y).toBeGreaterThan(0);
        expect(b.y + b.height).toBeLessThanOrEqual(844);
        await expect(sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).resolves.toBe(true);
      }
      await sheet.locator(".acts button.no").click();
      await expect(verdict).resolves.toBe("deny");
      expect(demo.ledger.decisionById(id)).toMatchObject({ status: "answered", answer: "deny", answeredVia: "web" });
      await page.close();
    },
    60_000,
  );
}

check(
  "an answer on Telegram while the sheet is open turns it into the who line with no page load; its buttons are gone; a direct card action then returns already",
  async () => {
    const { id, verdict } = await demo.escalate(REASON);
    const page = await open("en", DESKTOP);
    const sheet = await openApproval(page, id);
    await page.evaluate(() => ((window as unknown as { __kept: number }).__kept = 1)); // survives only without a page load
    await expect(demo.answerOnTelegram({ kind: "escalation", id, verdict: "allow" })).resolves.toMatchObject({ ok: true, outcome: "applied" });
    await expect(verdict).resolves.toBe("allow");
    await sheet.locator(".who").waitFor();
    await expect(sheet.locator(".who").textContent()).resolves.toMatch(/Allowed — on Telegram/);
    await expect(sheet.locator('[data-subject^="dec:"] .acts button').count()).resolves.toBe(0);
    await expect(page.evaluate(() => (window as unknown as { __kept?: number }).__kept)).resolves.toBe(1);
    await shot(page, "approval-answered-on-telegram-en");
    // A direct action on the same approval, from the page's own session: the engine says it is already answered.
    const res = await page.evaluate(async (i) => {
      const csrf = document.querySelector('meta[name="neo-csrf"]')!.getAttribute("content")!;
      const r = await fetch("/api/card-action", { method: "POST", headers: { "content-type": "application/json", "x-neo-csrf": csrf }, body: JSON.stringify({ kind: "escalation", id: i, verdict: "deny" }) });
      return { status: r.status, body: await r.json() };
    }, id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, outcome: "already" });
    expect(demo.ledger.decisionById(id)).toMatchObject({ answer: "allow", answeredVia: "telegram" });
    await page.close();
  },
  60_000,
);

check(
  "first answer wins from two surfaces: a console click and a Telegram tap together settle the call once",
  async () => {
    const { id, verdict } = await demo.escalate(REASON);
    const page = await open("en", DESKTOP);
    const sheet = await openApproval(page, id);
    // Wait for the browser to actually send the POST. Starting a locator lookup
    // concurrently with the tap lets Telegram remove the button before the click.
    const pending = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/api/card-action");
    const click = sheet.locator(".acts button", { hasText: "Deny" }).evaluate((b) => (b as HTMLButtonElement).click());
    const request = await pending;
    const tap = demo.answerOnTelegram({ kind: "escalation", id, verdict: "allow" });
    const [, tg, web] = await Promise.all([click, tap, request.response()]);
    expect(web?.status()).toBe(tg.outcome === "applied" ? 409 : 200);
    const row = demo.ledger.decisionById(id)!;
    expect(row.status).toBe("answered");
    // The row holds one winner and the call got exactly that verdict.
    await expect(verdict).resolves.toBe(row.answer as "allow" | "deny");
    expect(tg.outcome).toBe(row.answeredVia === "telegram" ? "applied" : "already");
    await page.close();
  },
  60_000,
);

check(
  "a stale tab with no CSRF token says the session changed and offers to open the page again",
  async () => {
    const { id, verdict } = await demo.escalate(REASON);
    const page = await open("en", DESKTOP, true);
    const sheet = await openApproval(page, id);
    await sheet.locator(".acts button", { hasText: "Allow" }).click();
    await page.getByText("Your console session changed", { exact: false }).first().waitFor();
    await expect(page.getByText("Open the page again").count()).resolves.toBeGreaterThan(0);
    await shot(page, "approval-stale-session-en");
    // Nothing was answered: the call still waits.
    expect(demo.ledger.decisionById(id)!.status).toBe("open");
    expect(demo.desk.isLive(id)).toBe(true);
    demo.desk.answer(id, "deny", { via: "engine" });
    await expect(verdict).resolves.toBe("deny");
    await page.close();
  },
  60_000,
);

check(
  "at 390 px the Allow/Deny bar sticks to the bottom of a long approval sheet and nothing overlaps it",
  async () => {
    const long = `${REASON} ${"--field x=y ".repeat(120)}`;
    const { id } = await demo.escalate(long);
    const page = await open("en", PHONE);
    const sheet = await openApproval(page, id);
    const bar = sheet.locator(".acts.stick");
    const b = (await bar.boundingBox())!;
    expect(b.y).toBeGreaterThan(0);
    expect(b.y + b.height).toBeLessThanOrEqual(844);
    const allow = (await sheet.locator(".acts button", { hasText: "Allow" }).boundingBox())!;
    await expect(page.evaluate(([x, y]) => (document.elementFromPoint(x!, y!) as HTMLElement | null)?.textContent, [allow.x + allow.width / 2, allow.y + allow.height / 2])).resolves.toBe("Allow");
    await expect(sheet.evaluate((el) => el.scrollHeight > el.clientHeight)).resolves.toBe(true);
    await shot(page, "approval-sticky-bar-390");
    await page.close();
  },
  60_000,
);

check(
  "the plan sheet's Changes with a text answers the plan's review decision",
  async () => {
    const page = await open("en", DESKTOP);
    await page.locator("#pins .pinr", { hasText: "Plan waiting for your approval" }).locator(".pinact").click();
    const sheet = page.locator("#tdsheet");
    await sheet.locator(".plandoc h3.mh").first().waitFor();
    await sheet.locator(".acts button", { hasText: "Changes" }).click();
    const box = sheet.locator("form.pchanges textarea");
    await box.fill("Cap the shared browser at 1 GB and say so in step 3.");
    await sheet.locator("form.pchanges button[type=submit]").click();
    await page.waitForFunction(() => !document.querySelector("#tdsheet form.pchanges"));
    expect(demo.ledger.decisionById(demo.ids.card)).toMatchObject({ status: "answered", answer: "Cap the shared browser at 1 GB and say so in step 3.", answeredVia: "web" });
    await page.close();
  },
  60_000,
);
