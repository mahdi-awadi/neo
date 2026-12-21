// N06–07. Use two real tabs, the normal web endpoints and a fresh in-memory ledger per case.
import { browserTests } from "./browser-process";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import type { WorkerSdkState } from "../src/engine/sdk-choice";
import { startConsoleDemo, startSoloDemo } from "../tools/console-demo/demo";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
const shots = process.env.NEO_SHOTS_DIR;
let browser: Browser;
beforeAll(async () => {
  if (run) browser = await chromium.launch({ executablePath: exe });
});
afterAll(async () => { await browser?.close(); });

const sizes = {
  desktop: { viewport: { width: 1440, height: 850 } },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
};

for (const lang of ["en", "ar"] as const) for (const [size, viewport] of Object.entries(sizes)) {
  check(`ten projects, one answer across a double tap and a stale tab (${lang} ${size})`, async () => {
    const demo = startSoloDemo(0, lang);
    const origin = new URL(demo.loginUrl).origin;
    const context = await browser.newContext({ ...viewport, locale: lang, reducedMotion: "reduce", serviceWorkers: "block" });
    context.setDefaultTimeout(8_000);
    const calls = { browserOutbound: 0, serverOutbound: 0, cardPosts: 0 };
    // This test has no server-side request dependency. Refuse and count any attempted fetch.
    const offline = (): never => {
      calls.serverOutbound++;
      throw new Error("offline demo");
    };
    const outbound = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => offline(), { preconnect: offline }));
    const afterClaim = Promise.withResolvers<void>();
    const project = (page: Page, name: string) => page.locator(`#pjrows [data-project="${name}"]`);
    const snapshot = () => demo.ids.projects.map(({ name, folder, decisionId }) => ({
      name,
      decision: decisionId ? demo.ledger.decisionById(decisionId) : undefined,
      todos: demo.ledger.listTodos({ folder }),
      paused: demo.ledger.todoPaused(folder),
      alerts: demo.ledger.allOpenAttention(Date.now()).filter((a) => a.project === name),
      lastOrder: demo.ledger.lastOrderAt(folder),
    }));
    const before = snapshot();
    const transitions: string[] = [];
    const stop = demo.ledger.onDecisionClosed((change) => transitions.push(change.id));
    const errors: string[] = [];
    const capture = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: join(shots, `solo-${lang}-${size}-${name}.png`), animations: "disabled" });
    };
    try {
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          calls.browserOutbound++;
          return route.abort();
        }
        if (url.pathname === "/api/card-action") calls.cardPosts++;
        return route.continue();
      });
      await context.addCookies([{ name: "neo_lang", value: lang, url: origin }]);
      const [current, stale] = await Promise.all([context.newPage(), context.newPage()]);
      let sdkChoices: string[] = [];
      const projects = async (page: Page) => {
        await page.locator('.tab[data-v="projects"]').click();
        await project(page, "P10").waitFor();
        expect(await page.locator("#pjrows [data-project]").count()).toBe(10);
      };
      const [first, second] = before;
      const id = first!.decision!.id;
      expect(second!.decision!.id).not.toBe(id);
      expect(before[2]!.paused?.reason).toBeTruthy();
      expect(before[3]!.todos.some((t) => t.status === "failed")).toBe(true);
      for (const page of [current, stale]) {
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(page === current ? demo.loginUrl : origin);
        const state = await page.evaluate(async () => (await fetch("/api/state")).json()) as { sdk: WorkerSdkState };
        sdkChoices = state.sdk.choices.map(c => c.provider).sort();
        expect(sdkChoices).toEqual(["codex", "subscription"]);
        expect(state.sdk.claudeBilling).toBe("subscription");
        await page.locator("#pins .pinr").first().waitFor({ state: "attached" });
        expect(await page.locator("#pins .pinr").count()).toBe(4);
        expect(await page.locator("#pins .pinr", { hasText: "P01" }).count()).toBe(1);
        expect(await page.evaluate(() => document.documentElement.dir)).toBe(lang === "ar" ? "rtl" : "ltr");
        if (await page.locator("#pinh").getAttribute("aria-expanded") === "true") await page.locator("#pinh").click();
        await projects(page);
        expect(await page.locator("#pjrows [data-act=project-next]").count()).toBe(4);
        for (const [i, line] of before.slice(0, 4).entries()) {
          const row = project(page, line.name);
          expect(await row.locator("[data-owner=operator]").isVisible()).toBe(true);
          expect(await row.locator("[data-age]").textContent()).toMatch(/\d/);
          const blocker = i < 2 ? "#42" : i === 2 ? line.paused!.reason : line.todos.find((t) => t.status === "failed")!.summary!;
          expect(await row.textContent()).toContain(blocker);
        }
        if (page === current) await capture(page, "projects");
        await project(page, "P01").locator("[data-act=project-next]").click();
        await page.locator("#tdsheet h2").first().waitFor();
      }
      await capture(current, "answer");
      // Hold a conflicting press just outside the server, as if a stale tab had a slow connection.
      const held = Promise.withResolvers<void>();
      await stale.route("**/api/card-action", async (route) => {
        held.resolve();
        await afterClaim.promise;
        await route.fallback();
      });
      const isAction = (r: { url(): string }) => r.url().endsWith("/api/card-action");
      // Start the response timer only when the delayed request can leave the
      // browser. The time we deliberately hold the loser is outside that interval.
      await Promise.all([held.promise,
        stale.getByRole("button", { name: first!.decision!.options![1]!, exact: true }).click()]);

      const winning = current.waitForResponse(isAction);
      const chosen = first!.decision!.options![0]!;
      await current.getByRole("button", { name: chosen, exact: true }).evaluate((el) => {
        (el as HTMLButtonElement).click();
        (el as HTMLButtonElement).click();
      });
      const won = await winning;
      expect(won.status()).toBe(200);
      expect(await won.json()).toMatchObject({ ok: true, outcome: "applied" });
      const losing = stale.waitForResponse(isAction);
      afterClaim.resolve();
      const lost = await losing;
      expect(lost.status()).toBe(409);
      expect(await lost.json()).toMatchObject({ ok: false, outcome: "already" });
      await current.locator("#tdsheet").waitFor({ state: "hidden" });
      await current.reload();
      await projects(current);
      expect(await project(current, "P01").locator("[data-act=project-next]").count()).toBe(0);
      expect(await project(current, "P02").locator("[data-act=project-next]").count()).toBe(1);
      expect(await current.locator("#pins .pinr").count()).toBe(3);
      await capture(current, "refreshed");
      await current.locator('.tab[data-v="usage"]').click();
      const usage = current.locator("[data-usage-observed]");
      await usage.waitFor();
      expect(await usage.locator('[data-provider="codex"][data-source="direct"][data-status="unsupported"]').count()).toBe(1);
      await usage.scrollIntoViewIfNeeded();
      await capture(current, "usage");
      const after = snapshot();
      expect(after.slice(1)).toEqual(before.slice(1));
      expect(after[0]).toEqual({ ...first!, decision: after[0]!.decision });
      expect(after[0]!.decision).toMatchObject({ id, status: "answered", answer: chosen, answeredVia: "web" });
      expect(transitions).toEqual([id]);
      expect(calls).toEqual({ cardPosts: 2, browserOutbound: 0, serverOutbound: 0 });
      expect(demo.workerStarts()).toBe(0);
      expect(errors).toEqual([]);
      if (shots) {
        const rows = (view: typeof before) => view.map((row) => ({
          project: row.name, decision: row.decision?.id, status: row.decision?.status, answer: row.decision?.answer,
          paused: row.paused?.reason, todos: row.todos.map((t) => [t.id, t.status]), alerts: row.alerts.map((a) => a.id),
        }));
        const evidence = { lang, size, sdkChoices, before: rows(before), after: rows(after), transitions, calls, workerStarts: demo.workerStarts(), responses: [won.status(), lost.status()] };
        writeFileSync(join(shots, `solo-${lang}-${size}.json`), JSON.stringify(evidence, null, 2));
      }
    } finally {
      afterClaim.resolve();
      stop();
      outbound.mockRestore();
      await context.close();
      await demo.stop();
    }
  }, 60_000);
}

test("manual CLI selects ten localized projects, stays on loopback and removes throwaway directories", async () => {
  const { serveDemo } = await import("../tools/console-demo/serve");
  for (const lang of ["ar", "en"] as const) {
    const demo = serveDemo(["--solo", lang]);
    const folder = "projects" in demo.ids ? demo.ids.projects[0]!.folder : "";
    try {
      expect(new URL(demo.loginUrl).hostname).toBe("127.0.0.1");
      expect("projects" in demo.ids && demo.ids.projects.length).toBe(10);
      expect(existsSync(folder)).toBe(true);
    } finally { await demo.stop(); }
    expect(existsSync(folder)).toBe(false);
  }
  for (const invalid of [["nan"], ["--solo", "unknown"], ["--solo", "en", "-1"]]) {
    expect(() => serveDemo(invalid)).toThrow(/Usage/);
  }
});

check("Usage defaults to English and saves the interactive reserve across languages", async () => {
  const demo = startConsoleDemo();
  const page = await browser.newPage({ ...sizes.phone, locale: "ar", serviceWorkers: "block" });
  page.setDefaultTimeout(8_000);
  try {
    await page.goto(demo.loginUrl);
    const usage = page.locator('.tab[data-v="usage"]');
    await usage.click();
    const input = page.locator("#reserve-percent");
    await input.waitFor();
    expect(await page.locator('label[for="reserve-percent"]').textContent()).toBe("Interactive reserve");
    expect(await input.inputValue()).toBe("20");
    await input.fill("100");
    expect(await input.evaluate((el: HTMLInputElement) => el.checkValidity())).toBe(false);
    await input.fill("35");
    const saved = page.waitForResponse(r => r.url().endsWith("/api/usage/reserve"));
    await page.locator("#reserve-save").click();
    expect((await saved).ok()).toBe(true);
    await page.evaluate(() => { document.cookie = "neo_lang=ar; path=/"; });
    await page.reload();
    await usage.click();
    await input.waitFor();
    expect(await page.locator("html").getAttribute("lang")).toBe("ar");
    expect(await input.inputValue()).toBe("35");
  } finally {
    await page.close();
    demo.stop();
  }
}, 30_000);
