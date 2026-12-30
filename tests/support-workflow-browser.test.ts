import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";
import { browserTests } from "./browser-process";
import { report, supportFixture } from "./fixtures/support/workflow";

const executable = chromium.executablePath();
const { check } = browserTests(import.meta.path, existsSync(executable));

test("support catalogues share the same localized keys", () => {
  function keys(value: Record<string, unknown>, prefix = ""): string[] {
    return Object.entries(value).flatMap(([key, item]) =>
      item && typeof item === "object" ? keys(item as Record<string, unknown>, prefix + key + ".") : [prefix + key]).sort();
  }
  expect(keys(en.support)).toEqual(keys(ar.support));
});

for (const lang of ["en", "ar"] as const) {
  check("support Inbox ranks cases, protects stale edits and approves a reviewed draft " + lang, async () => {
    const f = supportFixture(lang);
    const labels = (lang === "en" ? en : ar).support;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: req => f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const browser = await chromium.launch({ executablePath: executable });
    try {
      const assign = async (messageId: string, priority: string, kind: string) => {
        const { caseId } = await (await f.ingest(messageId)).json();
        const path = "/api/support/cases/" + caseId;
        expect((await f.post(path, { action: "assign", revision: 1, project: f.project, customerId: randomUUID() })).status).toBe(200);
        expect((await f.post(path, { action: "triage", revision: 2, triage: { ...report, priority, kind } })).status).toBe(200);
        return { caseId, path };
      };
      const low = await assign("synthetic-low", "low", "feature");
      const best = await assign("synthetic-high", "high", "question");
      await f.ingest("synthetic-unassigned");
      const context = await browser.newContext({ locale: lang, serviceWorkers: "block", reducedMotion: "reduce",
        viewport: lang === "en" ? { width: 1440, height: 980 } : { width: 390, height: 844 },
        isMobile: lang === "ar", hasTouch: lang === "ar" });
      await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(url);
      await page.locator('.tab[data-v="inbox"]').click();
      const support = page.locator("#support-cases");
      const screenshot = async (name: string) => {
        if (!process.env.NEO_SHOTS_DIR) return;
        mkdirSync(process.env.NEO_SHOTS_DIR, { recursive: true });
        await page.screenshot({ path: join(process.env.NEO_SHOTS_DIR, "support-" + lang + "-" + name + ".png") });
      };
      await support.getByRole("heading", { name: labels.ranked }).waitFor();
      expect(await support.locator("[data-case]").count()).toBe(3);
      expect(await support.locator("[data-case]").first().getAttribute("data-case")).toBe(best.caseId);
      expect(await page.locator("html").getAttribute("dir")).toBe(lang === "ar" ? "rtl" : "ltr");
      await screenshot("queue");
      await support.locator("[data-case]").first().press("Enter");
      const answer = support.getByLabel(labels.field.answer, { exact: true });
      const reply = lang === "en" ? "Open Settings and select Help." : "افتح الإعدادات واختر المساعدة.";
      await answer.fill(reply);
      expect((await f.post(best.path, { action: "triage", revision: 3, triage: report })).status).toBe(200);
      await support.getByRole("button", { name: labels.acceptAnswer, exact: true }).click();
      await support.getByRole("status").getByText(labels.stale).waitFor();
      expect(await answer.inputValue()).toBe(reply);
      await screenshot("stale");
      await support.getByRole("button", { name: labels.reload }).click();
      await answer.fill(reply);
      await support.getByRole("button", { name: labels.acceptAnswer }).click();
      await support.getByText(labels.accepted).waitFor();
      expect(await support.getByLabel(labels.field.reply, { exact: true }).inputValue()).toBe(reply);
      await support.getByRole("button", { name: labels.stage }).click();
      await support.getByRole("button", { name: labels.approve }).click();
      await support.getByText(labels.approved).waitFor();
      await screenshot("approved");
      await support.getByRole("button", { name: labels.audit, exact: true }).click();
      await support.getByRole("heading", { name: labels.audit, exact: true }).waitFor();
      await support.getByText(labels.pendingApprovals).waitFor();
      await screenshot("audit");
      await support.getByRole("button", { name: labels.queue, exact: true }).click();
      await support.locator('[data-case="' + low.caseId + '"]').click();
      await support.getByText(labels.triage, { exact: true }).click();
      const target = support.getByLabel(labels.field.recoveryTarget, { exact: true });
      expect(await target.isVisible()).toBe(false);
      await support.getByLabel(labels.field.kind, { exact: true }).selectOption("incident");
      await target.selectOption("prod");
      await support.getByRole("button", { name: labels.confirmTriage, exact: true }).click();
      await support.locator("dd").filter({ hasText: labels.value.prod }).waitFor();
      expect(await (await f.get(low.path)).json()).toMatchObject({ case: { triage: { kind: "incident", environment: "prod" } } });
      await screenshot("incident-target");
      expect(await support.evaluate(box => box.scrollWidth <= box.clientWidth + 3)).toBe(true);
      expect(errors).toEqual([]);
      expect(f.workerStarts()).toBe(0);
    } finally { await browser.close(); server.stop(true); f.stop(); }
  }, 50_000);
}
