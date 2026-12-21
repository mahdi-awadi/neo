// The Pinned and Running now panels on a phone, in a real browser: each collapses to one thin row that keeps its count,
// remembers its state across reloads and auto-updates, and neither can push the message box off screen, also with the
// on-screen keyboard open. Runs the real console (tools/console-demo) with Chromium from the local Playwright cache;
// skipped when that browser is not installed.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";
import { runCommand } from "../src/engine/run-command";

const exe = chromium.executablePath();
const run = existsSync(exe);
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
/** The visible height with the on-screen keyboard open: the console follows the visual viewport. */
const KEYBOARD = { width: 390, height: 500 };
const LANDSCAPE = { width: 844, height: 390 };
/** Longer than the console's 15 s poll: one auto-update always comes inside it. */
const POLL_WAIT = 20_000;

// The panels' two real polling checks pass alone but can hang after the engine suite's long-lived
// fake workers and browser fixtures. Keep every browser assertion in a clean Bun process.
if (process.env.NEO_PANELS_BROWSER_CHILD !== "1") {
  test.skipIf(!run)("console panels in an isolated browser process", async () => {
    const result = await runCommand([process.execPath, "--no-env-file", "test", "--timeout", "30000", import.meta.path], {
      cwd: process.cwd(), env: {
        NEO_PANELS_BROWSER_CHILD: "1",
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      },
      timeoutMs: 90_000, maxOutputChars: 20_000,
    });
    if (result.exit !== 0 || result.timedOut) {
      throw new Error(`Isolated console panels failed (${result.exit}, timed out: ${result.timedOut}):\n${result.spawnError ?? ""}\n${result.stdout}\n${result.stderr}`);
    }
    expect(result.exit).toBe(0);
    // A child without access to the browser cache reports its tests as
    // skipped and still exits successfully.
    expect(result.stderr + result.stdout).toMatch(/^\s*[1-9]\d* pass$/m);
    expect(result.stderr + result.stdout).not.toMatch(/^\s*[1-9]\d* skip$/m);
  }, 100_000);
} else {

let demo: ConsoleDemo;
let browser: Browser;
// One console for the whole file: these tests change only each browser context's local storage, never the ledger.
beforeAll(async () => {
  if (!run) return;
  browser = await chromium.launch({ executablePath: exe });
  demo = startConsoleDemo(0);
});
afterAll(async () => {
  demo?.stop();
  await browser?.close();
});

const calls = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    session: `s${i}`, toolUseId: `t${i}`, name: "eticket-v3", project: "eticket-v3", tool: "Bash", provider: "claude",
    summary: `bun test --timeout 30000 tests/run-${i}.test.ts`, since: Date.now() - (i + 1) * 20_000,
  }));

/** A phone page whose /api/state reports 7 running commands (the demo itself runs none), or `window.__running` of them.
 *  Patched inside the page, so the console's own polling runs unchanged. */
async function phone(lang: "en" | "ar" = "en"): Promise<Page> {
  const page = await (await browser.newContext({ ...PHONE, locale: lang })).newPage();
  await page.addInitScript((list) => {
    const w = window as unknown as { __running: number };
    w.__running = list.length;
    const real = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (!String(input).includes("/api/state") || !res.ok) return res;
      const body = await res.json();
      return new Response(JSON.stringify({ ...body, running: list.slice(0, w.__running) }), { status: res.status, headers: res.headers });
    }) as typeof window.fetch;
  }, calls(7));
  await page.goto(demo.loginUrl);
  if (lang === "ar") {
    await page.evaluate(() => (document.cookie = "neo_lang=ar; path=/"));
    await page.reload();
  }
  await page.locator("#pins .pinr").first().waitFor();
  await page.locator("#runstrip .runrow").first().waitFor();
  // The splash covers the app until it fades.
  await page.waitForFunction(() => {
    const s = document.getElementById("splash");
    return !s || s.hidden || s.classList.contains("out");
  });
  return page;
}
const box = (page: Page, sel: string) => page.locator(sel).first().evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height };
});
/** The message box and its Send button are inside the visible area, and the feed keeps a row. */
async function composeOnScreen(page: Page, height: number): Promise<void> {
  await page.waitForTimeout(150); // --app-h is written on the next animation frame
  const c = await box(page, "#ff");
  expect(c.bottom).toBeLessThanOrEqual(height + 1);
  expect(c.top).toBeGreaterThanOrEqual(0);
  expect(await page.locator("#ff textarea").first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
  })).toBe(true);
}

test.skipIf(!run)("expanded by default, as before: both panels show their rows, their counts and aria-expanded", async () => {
  const page = await phone();
  await expect(page.locator("#pinh").getAttribute("aria-expanded")).resolves.toBe("true");
  await expect(page.locator("#runh").getAttribute("aria-expanded")).resolves.toBe("true");
  await expect(page.locator("#runh .n").textContent()).resolves.toBe("7");
  await expect(page.locator("#runl .runrow").count()).resolves.toBe(7);
  await page.context().close();
});

test.skipIf(!run)("each panel collapses to one thin row that keeps its count; a tap on it brings the rows back", async () => {
  const page = await phone();
  const pins = await page.locator("#pinh .n").textContent();
  const feedOpen = (await box(page, ".scrollbox")).height;
  for (const [head, list] of [["#pinh", "#pinl"], ["#runh", "#runl"]] as const) {
    await page.locator(head).tap();
    await expect(page.locator(head).getAttribute("aria-expanded")).resolves.toBe("false");
    await expect(page.locator(list).isVisible()).resolves.toBe(false);
    await expect(page.evaluate((h) => document.activeElement?.id === h, head.slice(1))).resolves.toBe(true);
  }
  for (const panel of ["#pins", "#runstrip"]) {
    const h = (await box(page, panel)).height;
    expect(h).toBeGreaterThanOrEqual(44); // still a comfortable tap target
    expect(h).toBeLessThanOrEqual(50); // one thin row
  }
  await expect(page.locator("#pinh .n").textContent()).resolves.toBe(pins);
  await expect(page.locator("#runh .n").textContent()).resolves.toBe("7");
  expect((await box(page, ".scrollbox")).height).toBeGreaterThan(feedOpen + 150);
  await page.locator("#runh").tap();
  await expect(page.locator("#runh").getAttribute("aria-expanded")).resolves.toBe("true");
  await expect(page.locator("#runl").isVisible()).resolves.toBe(true);
  await page.context().close();
});

test.skipIf(!run)("each panel keeps its own state across a reload and the console's auto-updates; the count stays live", async () => {
  const page = await phone();
  await page.locator("#runh").tap();
  await page.reload();
  await page.locator("#runh").waitFor();
  await page.locator("#pinh").waitFor();
  await expect(page.locator("#runh").getAttribute("aria-expanded")).resolves.toBe("false");
  await expect(page.locator("#pinh").getAttribute("aria-expanded")).resolves.toBe("true");
  // An auto-update rebuilds the panel: still shut, with the new number.
  await page.evaluate(() => ((window as unknown as { __running: number }).__running = 3));
  await page.waitForFunction(() => document.querySelector("#runh .n")?.textContent === "3", undefined, { timeout: POLL_WAIT });
  await expect(page.locator("#runh").getAttribute("aria-expanded")).resolves.toBe("false");
  await expect(page.locator("#runl").isVisible()).resolves.toBe(false);
  await page.context().close();
}, POLL_WAIT + 10_000); // The test deadline must include the real 15-second console poll.

test.skipIf(!run)("an auto-update keeps the place in a scrolled list", async () => {
  const page = await phone();
  await page.locator("#runl").evaluate((el) => (el.scrollTop = 60));
  await page.waitForRequest("**/api/state*", { timeout: POLL_WAIT });
  await page.waitForTimeout(300);
  expect(await page.locator("#runl").evaluate((el) => el.scrollTop)).toBeGreaterThan(30);
  await page.context().close();
}, POLL_WAIT + 10_000);

test.skipIf(!run)("both expanded, the message box stays on screen and the lists scroll inside: phone, keyboard open, landscape", async () => {
  const page = await phone();
  await composeOnScreen(page, PHONE.viewport.height);
  expect(await page.locator("#runl").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect((await box(page, ".scrollbox")).height).toBeGreaterThan(150); // room to read
  await page.setViewportSize(KEYBOARD);
  await composeOnScreen(page, KEYBOARD.height);
  await page.setViewportSize(LANDSCAPE);
  await composeOnScreen(page, LANDSCAPE.height);
  await page.context().close();
});

test.skipIf(!run)("Arabic: right to left, the labels from the Arabic catalogue, the count left-to-right", async () => {
  const page = await phone("ar");
  await expect(page.evaluate(() => document.documentElement.dir)).resolves.toBe("rtl");
  await expect(page.locator("#runh").textContent()).resolves.toContain("قيد التشغيل الآن");
  await expect(page.locator("#runh").getAttribute("title")).resolves.toMatch(/[؀-ۿ]/);
  await expect(page.locator("#runh .n bdi").getAttribute("dir")).resolves.toBe("ltr");
  await composeOnScreen(page, PHONE.viewport.height);
  await page.locator("#runh").tap();
  await expect(page.locator("#runh").getAttribute("aria-expanded")).resolves.toBe("false");
  await page.context().close();
});
}
