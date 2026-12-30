import { browserTests } from "./browser-process";
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { startConsoleDemo } from "../tools/console-demo/demo";

const { check } = browserTests(import.meta.path, existsSync(chromium.executablePath()));

check("installed console previews a share once and uploads only on confirmation", async () => {
  const browser = await chromium.launch({ executablePath: chromium.executablePath() });
  const demo = startConsoleDemo();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(10000);
    let uploads = 0, sends = 0;
    await page.route("**/upload", route => {
      uploads++;
      return route.fulfill({ json: { token: "demo" } });
    });
    await page.route("**/msg", route => { sends++; return route.abort(); });
    await page.goto(demo.loginUrl);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const share = async () => {
      await page.evaluate(() => {
        const form = document.createElement("form");
        form.method = "POST";
        form.action = "/share";
        form.enctype = "multipart/form-data";
        const text = document.createElement("input");
        text.name = "text";
        text.value = "<b>hello</b>";
        const file = document.createElement("input");
        file.type = "file";
        file.name = "files";
        const transfer = new DataTransfer();
        transfer.items.add(new File(["example"], "sample.txt", { type: "text/plain" }));
        file.files = transfer.files;
        form.append(text, file);
        document.body.append(form);
        form.submit();
      });
      await page.locator("#share-review").waitFor();
    };
    await share();
    expect(await page.locator("#share-preview").textContent()).toContain("<b>hello</b>");
    expect(await page.locator("#share-preview b").count()).toBe(0);
    await page.locator("#share-dismiss").click();
    expect(await page.locator("#msg").inputValue()).toBe("");
    await share();
    expect(uploads).toBe(0);
    await page.locator("#msg").evaluate((el: HTMLTextAreaElement) => { el.value = "draft"; });
    await page.locator("#share-add").click();
    await page.locator("#ffatts .att.ok").waitFor();
    expect(await page.locator("#msg").inputValue()).toBe("draft\n<b>hello</b>");
    expect(uploads).toBe(1);
    expect(sends).toBe(0);
    expect(await page.evaluate(() => caches.has("neo-share-v1"))).toBe(false);
  } finally {
    demo.stop();
    await browser.close();
  }
}, 60_000);

check("a signed-out share stays local through login and opens once in Arabic", async () => {
  const browser = await chromium.launch({ executablePath: chromium.executablePath() });
  const demo = startConsoleDemo();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const origin = new URL(demo.loginUrl).origin;
    page.setDefaultTimeout(15_000);
    const writes: string[] = [];
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (req.method() === "POST") writes.push(url.pathname);
      return route.continue();
    });
    await page.goto(demo.loginUrl);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    await page.context().clearCookies();
    await page.context().addCookies([{ name: "neo_lang", value: "ar", url: origin }]);
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.action = "/share";
      form.method = "POST";
      form.enctype = "multipart/form-data";
      const field = document.createElement("input");
      field.name = "text";
      field.value = "private share";
      form.append(field);
      document.body.append(form);
      form.submit();
    });
    await page.waitForURL(origin + "/?share=1");
    expect(await page.locator("body").textContent()).not.toContain("private share");
    expect(await page.evaluate(() => caches.has("neo-share-v1"))).toBe(true);
    await page.goto(demo.loginUrl);
    await page.locator("#share-review").waitFor();
    expect(await page.locator("html").getAttribute("dir")).toBe("rtl");
    expect(await page.locator("#share-title").textContent()).toMatch(/[ء-ي]/);
    expect(await page.locator("#share-preview").textContent()).toBe("private share");
    await page.keyboard.press("Escape");
    await page.locator("#share-review").waitFor({ state: "hidden" });
    expect(await page.evaluate(() => caches.has("neo-share-v1"))).toBe(false);
    expect(writes).toEqual([]);
  } finally {
    demo.stop();
    await browser.close();
  }
}, 60_000);
