import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { startConsoleDemo } from "../tools/console-demo/demo";

test.skipIf(!existsSync(chromium.executablePath()))("installed console previews a share once and uploads only on confirmation", async () => {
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
