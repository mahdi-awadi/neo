// A signed-in operator can issue a command while the rest of the console is still downloading.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startSoloDemo } from "../tools/console-demo/demo";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const exe = chromium.executablePath();
const check = test.skipIf(!existsSync(exe));
let browser: Browser;
beforeAll(async () => { if (existsSync(exe)) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

async function duringBoot(lang: "en" | "ar", run: (page: Page, finish: () => Promise<void>) => Promise<void>) {
  const demo = startSoloDemo(0, lang);
  const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
  const release = Promise.withResolvers<void>();
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  try {
    await page.route(/\/app\.js\?v=/, async route => {
      await release.promise;
      await route.continue().catch(() => {});
    });
    await page.goto(demo.loginUrl, { waitUntil: "commit" });
    await page.locator("#msg").waitFor();
    await page.waitForFunction(() => !!(document.querySelector("#ff") as HTMLFormElement)?.onsubmit);
    await run(page, async () => {
      release.resolve();
      await page.locator("#pins .pinr").first().waitFor({ state: "attached" });
    });
    expect(errors).toEqual([]);
    expect(demo.workerStarts()).toBe(0);
  } finally {
    release.resolve();
    await page.close();
    await demo.stop();
  }
}

check("one CSRF-protected command across an in-flight transition and a double submit", async () => {
  const answer = Promise.withResolvers<void>();
  try {
    await duringBoot("en", async (page, finish) => {
      const input = page.locator("#msg");
      const send = page.locator("#ff button[type=submit]");
      expect(await input.getAttribute("placeholder")).toBe(en.feed.compose);
      expect(await send.textContent()).toBe(en.feed.send);
      const requests: { csrf?: string; body: unknown }[] = [];
      await page.route("**/msg", async route => {
        requests.push({ csrf: route.request().headers()["x-neo-csrf"], body: route.request().postDataJSON() });
        await answer.promise;
        await route.fulfill({ json: { ok: true } }).catch(() => {});
      });
      await input.fill(" /list ");
      const sent = page.waitForRequest("**/msg");
      await input.press("Enter");
      await sent;
      await input.press("Enter");
      await finish();
      expect(await send.isDisabled()).toBe(true);
      await page.locator("#ff").evaluate(form => (form as HTMLFormElement).requestSubmit());
      await input.fill("next draft");
      answer.resolve();
      await page.locator("#feed .me", { hasText: "/list" }).waitFor();
      expect(await input.inputValue()).toBe("next draft");
      const csrf = await page.locator('meta[name=neo-csrf]').getAttribute("content") ?? "";
      expect(csrf).toBeTruthy();
      expect(requests).toEqual([{ body: { text: "/list" }, csrf }]);
      expect(await send.isEnabled()).toBe(true);
    });
  } finally { answer.resolve(); }
}, 40_000);

check("a real command handled before EventSource connects keeps its reply", async () => {
  await duringBoot("en", async (page, finish) => {
    const input = page.locator("#msg");
    const response = page.waitForResponse("**/msg");
    await input.fill("/help");
    await input.press("Enter");
    expect((await response).status()).toBe(200);
    await finish();
    await page.locator("#feed .out", { hasText: "/list" }).first().waitFor();
    expect(await page.locator("#feed .me", { hasText: "/help" }).count()).toBe(1);
    expect(await input.inputValue()).toBe("");
  });
}, 40_000);

check("Arabic refusal preserves the draft and a successful retry appears in the feed once", async () => {
  await duringBoot("ar", async (page, finish) => {
    const input = page.locator("#msg");
    const send = page.locator("#ff button[type=submit]");
    expect(await input.getAttribute("placeholder")).toBe(ar.feed.compose);
    expect(await send.textContent()).toBe(ar.feed.send);
    let posts = 0;
    await page.route("**/msg", route => ++posts === 1
      ? route.fulfill({ status: 403, json: { error: "csrf" } })
      : route.fulfill({ json: { ok: true } }));
    await input.fill("/list");
    await send.click();
    await page.locator("#ffnote").waitFor();
    expect(await page.locator("#ffnote").textContent()).toBe(ar.feed.attNotSent);
    expect(await input.inputValue()).toBe("/list");
    await send.click();
    await page.waitForFunction(() => !(document.querySelector("#msg") as HTMLTextAreaElement).value);
    await finish();
    expect(await page.locator("#feed .me", { hasText: "/list" }).count()).toBe(1);
    expect(posts).toBe(2);
  });
}, 40_000);

check("a file chosen before the full console loads cannot be silently dropped", async () => {
  await duringBoot("en", async (page, finish) => {
    const input = page.locator("#msg");
    const requests: unknown[] = [];
    await page.route("**/upload", route => route.fulfill({ json: { token: "staged" } }));
    await page.route("**/msg", route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await input.fill("with file");
    await page.locator("#file").setInputFiles({ name: "check.txt", mimeType: "text/plain", buffer: Buffer.from("ok") });
    await input.press("Enter");
    expect(await page.locator("#ff button[type=submit]").isDisabled()).toBe(true);
    await finish();
    await page.locator("#ffatts .att.ok").waitFor();
    expect(requests).toEqual([]);
    await input.press("Enter");
    await page.locator("#feed .me", { hasText: "check.txt" }).waitFor();
    expect(requests).toEqual([{ text: "with file", attachments: ["staged"] }]);
  });
}, 40_000);
