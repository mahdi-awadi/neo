// A signed-in operator can issue a command while the rest of the console is still downloading.
import { browserTests } from "./browser-process";
import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startSoloDemo } from "../tools/console-demo/demo";
import en from "../src/frontends/web/locales/en/console.json";
import ar from "../src/frontends/web/locales/ar/console.json";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
let browser: Browser;
beforeAll(async () => { if (run) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

async function duringBoot(lang: "en" | "ar", run: (page: Page, finish: () => Promise<void>) => Promise<void>, delayStyle = false) {
  const demo = startSoloDemo(0, lang);
  const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
  const release = Promise.withResolvers<void>();
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  try {
    if (delayStyle) await page.setViewportSize({ width: 390, height: 844 });
    await page.route(delayStyle ? /\/(?:app\.js|console\.css)\?v=/ : /\/app\.js\?v=/, async route => {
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

for (const lang of ["en", "ar"] as const) {
  check(`a cold usage scan leaves input ready and shows live limits without zero totals (${lang})`, async () => {
    await duringBoot(lang, async (page, finish) => {
      await page.route("**/api/state?*", async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.usage = {
          turnCount: null, perWindow: null, weeklyResetAt: null, contextOccupancy: null,
          computedAt: Date.now(), rateLimits: [{ rateLimitType: "five_hour", utilization: 0.41 }],
        };
        await route.fulfill({ response, json: body });
      });
      await finish();
      const labels = (lang === "ar" ? ar : en).usage;
      await page.waitForFunction(label => document.querySelector("#usage-details")?.textContent?.includes(label), labels.readingTranscripts);
      const details = await page.locator("#usage-details").textContent();
      expect(details).toContain(labels.fiveHour);
      expect(details).not.toContain(labels.transcripts);
      await page.locator("#msg").fill("/help");
      await page.locator("#ff button[type=submit]").click({ trial: true });
    });
  });
}

check("the phone can send before the parser reaches the other views, then keep the next draft", async () => {
  const demo = startSoloDemo(0, "ar");
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block", reducedMotion: "reduce" });
  const rest = Promise.withResolvers<void>();
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.name));
  page.setDefaultTimeout(10_000);
  let posts = 0;
  try {
    await page.goto(demo.loginUrl, { waitUntil: "commit" });
    await page.locator("#pins .pinr").first().waitFor({ state: "attached" });
    const home = new URL("/", demo.loginUrl).href;
    await page.route(home, async route => {
      const response = await route.fetch();
      const mark = '<div class="view" id="vthreads">';
      const body = (await response.text()).replace(mark, '<script id="blocked-view" src="/delayed.js"></script>' + mark);
      await route.fulfill({ response, body });
    });
    await page.route("**/delayed.js", async route => {
      await rest.promise;
      await route.fulfill({ body: "", contentType: "application/javascript" }).catch(() => {});
    });
    page.on("request", r => { if (r.method() === "POST" && new URL(r.url()).pathname === "/msg") posts++; });
    await page.goto(home, { waitUntil: "commit" });
    await page.locator("#blocked-view").waitFor({ state: "attached" });
    expect(await page.locator("#vthreads").count()).toBe(0);
    expect(await page.locator("#ff").evaluate(form => typeof (form as HTMLFormElement).onsubmit)).toBe("function");
    const input = page.locator("#msg");
    await input.fill("/help");
    const sent = page.waitForResponse("**/msg");
    await page.locator("#ff button[type=submit]").click();
    expect((await sent).status()).toBe(200);
    await input.fill("مسودة");
    rest.resolve();
    await page.locator("#pins .pinr").first().waitFor({ state: "attached" });
    expect(await input.inputValue()).toBe("مسودة");
    expect(posts).toBe(1);
    expect(demo.workerStarts()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    rest.resolve();
    await page.close();
    await demo.stop();
  }
});

check("Arabic mobile input works with both the stylesheet and main module still downloading", async () => {
  await duringBoot("ar", async (page, finish) => {
    const input = page.locator("#msg");
    const submit = page.locator("#ff button[type=submit]");
    const box = await submit.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    expect(await input.getAttribute("placeholder")).toBe(ar.feed.compose);
    await input.fill("/help");
    const sent = page.waitForResponse("**/msg");
    await submit.click();
    expect((await sent).status()).toBe(200);
    await input.fill("مسودة");
    await finish();
    await page.waitForFunction(() => {
      const style = document.querySelector<HTMLLinkElement>("#console-style");
      return style?.media === "all" && !!style.sheet;
    });
    expect(await input.inputValue()).toBe("مسودة");
    expect(await page.locator("#msg").evaluate(el => getComputedStyle(el).fontSize)).toBe("16px");
  }, true);
});

check("the full stylesheet activates on both first visit and a cached return", async () => {
  const demo = startSoloDemo(0, "en");
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  try {
    for (const url of [demo.loginUrl, new URL("/", demo.loginUrl).href]) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => {
        const link = document.querySelector<HTMLLinkElement>("#console-style");
        return link?.media === "all" && !!link.sheet?.cssRules.length;
      });
      const downloads = await page.evaluate(() => {
        const css = document.querySelector<HTMLLinkElement>("#console-style")!.href;
        return performance.getEntriesByName(css, "resource")
          .filter(e => (e as PerformanceResourceTiming).transferSize > 0).length;
      });
      expect(downloads).toBe(url === demo.loginUrl ? 1 : 0);
      await page.locator("#ff button[type=submit]").click({ trial: true });
    }
    expect(demo.workerStarts()).toBe(0);
  } finally {
    await page.close();
    await demo.stop();
  }
}, 40_000);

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

for (const delayed of [false, true]) {
  check(`a full replay keeps the new command before its reply (delayed receipt: ${delayed})`, async () => {
    const receipt = Promise.withResolvers<void>();
    try {
      await duringBoot(delayed ? "ar" : "en", async (page, finish) => {
        const event = (id: number, text: string) => `id: ${id}\ndata: ${JSON.stringify({ type: "message", text })}\n\n`;
        const older = Array.from({ length: 499 }, (_, i) => event(i + 1, `older-${i}`)).join("");
        await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
          contentType: "text/event-stream", body: "retry: 60000\n\n" + older + event(501, "latest-reply"),
        }));
        let sends = 0;
        await page.route("**/msg", async route => {
          sends++;
          await receipt.promise;
          await route.fulfill({ json: { ok: true }, headers: { "x-neo-feed-id": "500" } });
        });
        const input = page.locator("#msg");
        const posted = page.waitForRequest("**/msg");
        await input.fill("latest-command");
        await input.press("Enter");
        await posted;
        if (!delayed) {
          receipt.resolve();
          await page.waitForFunction(() => (document.querySelector("#msg") as HTMLTextAreaElement).value === "");
        }
        await finish();
        await page.locator("#feed .out", { hasText: "latest-reply" }).waitFor();
        receipt.resolve();
        await page.waitForFunction(() => (document.querySelector("#msg") as HTMLTextAreaElement).value === "");
        const rows = page.locator("#feed .row");
        expect(await rows.count()).toBe(500);
        expect(await rows.nth(497).textContent()).toContain("older-498");
        expect(await rows.nth(498).textContent()).toContain("latest-command");
        expect(await rows.last().textContent()).toContain("latest-reply");
        expect(await page.locator("#feed .me").count()).toBe(1);
        expect(sends).toBe(1);
      });
    } finally { receipt.resolve(); }
  }, 40_000);
}

check("new commands and replies continue while the earlier feed is held", async () => {
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  try {
    await duringBoot("en", async (page, finish) => {
      const row = (id: number, text: string) => ({ id, e: { type: "message", text } });
      await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
        contentType: "text/event-stream",
        body: "retry: 60000\n\nid: 12\nevent: recent\ndata: " + JSON.stringify({
          before: 12, rows: [row(12, "first-reply")],
        }) + "\n\nid: 13\ndata: " + JSON.stringify(row(13, "live-reply").e) + "\n\n",
      }));
      await page.route("**/api/feed?before=12", async route => {
        requested.resolve();
        await release.promise;
        await route.fulfill({ contentType: "text/event-stream",
          body: "id: 11\ndata: " + JSON.stringify(row(11, "prior-message").e) + "\n\nevent: end\ndata: {}\n\n" });
      });
      let sends = 0;
      await page.route("**/msg", route => {
        sends++;
        return route.fulfill({ json: { ok: true }, headers: { "x-neo-feed-id": "14" } });
      });
      await finish();
      const rows = page.locator("#feed .row");
      await rows.filter({ hasText: "live-reply" }).waitFor();
      expect(await rows.first().textContent()).toContain("first-reply");
      await requested.promise;
      await page.locator("#msg").fill("new-command");
      await page.locator("#msg").press("Enter");
      await rows.filter({ hasText: "new-command" }).waitFor();
      expect(await rows.count()).toBe(3);
      release.resolve();
      await rows.filter({ hasText: "prior-message" }).waitFor();
      expect(await rows.count()).toBe(4);
      for (const [i, text] of ["prior-message", "first-reply", "live-reply", "new-command"].entries()) {
        expect(await rows.nth(i).textContent()).toContain(text);
      }
      expect(sends).toBe(1);
    });
  } finally { release.resolve(); }
}, 40_000);

check("a truncated history response warns once without replacing live rows or the draft", async () => {
  await duringBoot("ar", async (page, finish) => {
    let attempts = 0;
    await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
      contentType: "text/event-stream",
      body: "retry: 60000\n\nid: 22\nevent: recent\ndata: " + JSON.stringify({
        before: 22, rows: [{ id: 22, e: { type: "message", text: "live-message" } }],
      }) + "\n\n",
    }));
    await page.route("**/api/feed?before=22", route => {
      attempts++;
      return route.fulfill({ contentType: "text/event-stream",
        body: "retry: 1\n\nid: 21\ndata: " + JSON.stringify({ type: "message", text: "earlier-message" }) + "\n\n" });
    });
    await page.locator("#msg").fill("draft");
    await finish();
    await page.locator(".toast.bad", { hasText: ar.feed.earlierFailed }).waitFor();
    await page.locator("#feed .out", { hasText: "earlier-message" }).waitFor();
    expect(await page.locator("#feed .out").count()).toBe(2);
    expect(await page.locator("#feed .out").last().textContent()).toContain("live-message");
    expect(await page.locator("#msg").inputValue()).toBe("draft");
    expect(attempts).toBe(1);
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

for (const outcome of ["success", "failure"] as const) {
  check(`a delayed thread send ${outcome} leaves the next thread and its equal draft alone`, async () => {
    const answer = Promise.withResolvers<void>();
    try {
      await duringBoot("en", async (page, finish) => {
        await finish();
        const rows = [1, 2].map(id => ({ id, title: "Test thread " + id, state: "open", updatedAt: Date.now() }));
        await page.route("**/api/threads**", route => {
          const id = Number(new URL(route.request().url()).pathname.split("/").pop());
          return route.fulfill({ json: id
            ? { thread: rows[id - 1], messages: [], decisions: [], todos: [], plans: [], toolActions: 0 }
            : { rows } });
        });
        await page.route("**/msg", async route => {
          await answer.promise;
          await route.fulfill(outcome === "success" ? { json: { ok: true } }
            : { status: 409, json: { error: "failed" } }).catch(() => {});
        });
        await page.locator("button.tab[data-v=threads]").click();
        const select = async (id: number) => {
          await page.locator(`#trows [data-id="${id}"]`).click();
          await page.getByText("Test thread " + id, { exact: true }).and(page.locator("#tbody .ttitle")).waitFor();
        };
        await select(1);
        const box = page.locator("#tmsg");
        const send = page.locator("#tform button[type=submit]");
        const discarded: string[] = [];
        await page.route("**/upload/discard", route => {
          discarded.push(route.request().postDataJSON().token);
          return route.fulfill({ json: { ok: true } });
        });
        if (outcome === "success") {
          await page.route("**/upload", route => route.fulfill({ json: { token: "held-first" } }));
          await page.locator("#tfile").setInputFiles({ name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("ok") });
          await page.locator("#tformatts .att").first().waitFor();
        }
        await box.fill("same draft");
        const request = page.waitForRequest("**/msg");
        await send.click();
        expect((await request).postDataJSON()).toEqual({ text: "same draft", threadId: 1,
          ...(outcome === "success" ? { attachments: ["held-first"] } : {}) });
        await select(2);
        const freshDraft = await box.inputValue();
        const available = await send.isEnabled();
        await box.fill("same draft");
        const response = page.waitForResponse("**/msg");
        answer.resolve();
        await (await response).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect(await page.locator("#tmsgs .tmsg").count()).toBe(0);
        expect(await box.inputValue()).toBe("same draft");
        expect(await page.locator("#tformnote").isVisible()).toBe(false);
        expect(discarded).toEqual([]);
        expect(freshDraft).toBe("");
        expect(available).toBe(true);
        await select(1);
        expect(await box.inputValue()).toBe(outcome === "success" ? "" : "same draft");
        expect(await page.locator("#tformnote").isVisible()).toBe(outcome === "failure");
        await select(2);
        expect(await box.inputValue()).toBe("same draft");
      });
    } finally { answer.resolve(); }
  });
}

check("editing the main draft back to the same words during a send keeps the new draft", async () => {
  const answer = Promise.withResolvers<void>();
  try {
    await duringBoot("en", async (page, finish) => {
      await finish();
      await page.route("**/msg", async route => {
        await answer.promise;
        await route.fulfill({ json: { ok: true } }).catch(() => {});
      });
      const box = page.locator("#msg");
      await box.fill("again");
      const request = page.waitForRequest("**/msg");
      await page.locator("#ff button[type=submit]").click();
      await request;
      await box.fill("");
      await box.fill("again");
      answer.resolve();
      await page.locator("#ff button[type=submit]:enabled").waitFor();
      expect(await box.inputValue()).toBe("again");
    });
  } finally { answer.resolve(); }
});
