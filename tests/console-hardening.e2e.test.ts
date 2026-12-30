// Review fixes seen in a real browser (local Chromium, the console demo): a deploy row's Answer offers a way on, an
// approval never moves the operator off their tab, and an approval's line breaks stay. Skipped without the browser.
import { browserTests } from "./browser-process";
import { expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { startConsoleDemo, type ConsoleDemo } from "../tools/console-demo/demo";

const exe = chromium.executablePath();
const { check, run } = browserTests(import.meta.path, existsSync(exe));
let demo: ConsoleDemo;
let browser: Browser;

beforeAll(async () => {
  if (run) browser = await chromium.launch({ executablePath: exe });
});
afterAll(async () => {
  await browser?.close();
});
beforeEach(() => {
  if (run) demo = startConsoleDemo(0);
});
afterEach(() => demo?.stop());

async function open(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1420, height: 800 } });
  await page.goto(demo.loginUrl);
  await page.locator("#pins .pinr").first().waitFor();
  return page;
}

check("a deploy row's Answer opens a sheet that links to the project's deploy card", async () => {
  demo.ledger.openDecision({ kind: "decision", question: "Deploy #7: neo to prod, 3 commits", folder: "/tmp/neo-demo", project: "neo" }, Date.now() - 60_000);
  const page = await open();
  await page.locator("#pins .pinr", { hasText: "Deploy #7" }).locator(".pinact").click();
  const link = page.locator("#tdsheet button", { hasText: "Open the project's deploy card" });
  await link.waitFor();
  await link.click();
  await page.waitForFunction(() => document.getElementById("vprojects")!.classList.contains("on") && !(document.getElementById("tdsheet") as HTMLDialogElement).open);
  await page.close();
}, 60_000);

check("an approval from any session leaves the operator on their tab, and its line breaks stay", async () => {
  const page = await open();
  await page.locator('.tab[data-v="threads"]').click();
  await page.waitForFunction(() => document.getElementById("vthreads")!.classList.contains("on"));
  await demo.escalate("file write outside the project folder: /tmp/a\nsecond line");
  await page.locator(".escc").waitFor({ state: "attached" });
  expect(await page.evaluate(() => document.getElementById("vthreads")!.classList.contains("on"))).toBe(true);
  expect(await page.evaluate(() => document.getElementById("vactivity")!.classList.contains("on"))).toBe(false);
  expect(await page.locator(".escc").first().evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("pre-wrap");
  await page.close();
}, 60_000);

check("an older approval stays actionable and cannot reopen when delayed history arrives", async () => {
  const page = await open();
  const release = Promise.withResolvers<void>();
  try {
    const { id, verdict } = await demo.escalate("pending before the newest replies");
    const card = page.locator(`#feed .escc[data-subject="dec:${id}"]`);
    await card.locator("button").first().waitFor();
    const total = 16;
    await page.evaluate(async count => {
      const csrf = document.querySelector<HTMLMetaElement>('meta[name="neo-csrf"]')!.content;
      for (let i = 0; i < count; i++) {
        const res = await fetch("/msg", { method: "POST", headers: { "content-type": "application/json", "x-neo-csrf": csrf },
          body: JSON.stringify({ text: "/help" }) });
        if (!res.ok) throw new Error("seed command failed");
      }
    }, total);
    const earlier = Promise.withResolvers<number>();
    await page.route("**/api/feed?before=*", async route => {
      const response = await route.fetch();
      earlier.resolve((await response.text()).match(/^id: /gm)?.length ?? 0);
      await release.promise;
      await route.fulfill({ response });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.locator("button").first().waitFor();
    const delayed = await earlier.promise;
    expect(delayed).toBeGreaterThan(0);
    const replies = page.locator("#feed .out", { hasText: "/list" });
    expect(await replies.count()).toBe(total - delayed);
    // Both surfaces are local fixtures. Change the card while the old response is in flight.
    await expect(demo.answerOnTelegram({ kind: "escalation", id, verdict: "deny" })).resolves.toMatchObject({ ok: true });
    expect(await verdict).toBe("deny");
    await card.locator("button").first().waitFor({ state: "detached" });
    await page.locator("#msg").fill("/help");
    await page.locator("#msg").press("Enter");
    await replies.nth(total - delayed).waitFor();
    release.resolve();
    await replies.nth(total).waitFor({ state: "attached" });
    expect(await replies.count()).toBe(total + 1);
    expect(await card.count()).toBe(1);
    expect(await card.locator("button").count()).toBe(0);
    expect(await page.locator("#feed .me", { hasText: "/help" }).count()).toBe(1);
    expect(demo.workerStarts()).toBe(0);
  } finally { release.resolve(); await page.close(); }
}, 60_000);

check("file events link only UUID download paths and display names as text", async () => {
  const page = await browser.newPage();
  const valid = "/file?token=" + crypto.randomUUID();
  await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
    contentType: "text/event-stream",
    body: "retry: 60000\n\n" + [valid, "https://example.invalid/file", valid + "&other=1", "/file?token=bad"]
      .map((url, i) => "data: " + JSON.stringify({ type: "file", name: "<b>report</b>" + i, url }) + "\n\n").join(""),
  }));
  await page.goto(demo.loginUrl);
  const rows = page.locator("#feed .row", { hasText: "<b>report</b>" });
  await rows.nth(3).waitFor();
  expect(await rows.locator("b").count()).toBe(0);
  expect(await rows.locator("a").count()).toBe(1);
  expect(await rows.first().locator("a").getAttribute("href")).toBe(valid);
  expect(await rows.first().locator("time[datetime]").count()).toBe(1);
  await page.close();
}, 60_000);

check("thread search accepts only highlight markers and valid thread IDs", async () => {
  const page = await open();
  await page.route("**/api/search?**", route => route.fulfill({ json: { rows: [
    { threadId: 7, project: "<b>neo</b>", snippet: "&lt;tag&gt; <mark>found</mark> &amp; &amp;lt;", at: Date.now() },
    { threadId: "unknown", snippet: "<b>unformatted</b>", at: Date.now() },
  ] } }));
  await page.locator('.tab[data-v="threads"]').click();
  await page.locator("#tq").fill("found");
  const hits = page.locator("#thits .thit");
  await hits.nth(1).waitFor();
  expect(await hits.locator("mark").textContent()).toBe("found");
  expect(await hits.first().getAttribute("data-id")).toBe("7");
  expect(await hits.first().textContent()).toContain("<tag> found & &lt;");
  expect(await hits.locator("b").count()).toBe(0);
  expect(await hits.nth(1).textContent()).toContain("<b>unformatted</b>");
  expect(await hits.nth(1).getAttribute("data-act")).toBeNull();
  await page.close();
}, 60_000);

for (const source of ["project", "change-set"] as const) {
  check(`a late ${source} response cannot replace a newly opened project`, async () => {
    const page = await open();
    try {
      await page.locator('.tab[data-v="projects"]').click();
      const project = page.locator("#pjrows .pjopen").first();
      await project.waitFor();
      // Hold the first detail request until the real project pane has rendered.
      const release = await page.evaluateHandle((source) => {
        const original = window.fetch;
        const pending = Promise.withResolvers<Response>();
        const prefix = source === "project" ? "/api/projects/" : "/api/changesets/";
        window.fetch = new Proxy(original, {
          apply(target, receiver, args) {
            if (!String(args[0]).startsWith(prefix)) return Reflect.apply(target, receiver, args);
            window.fetch = original;
            return pending.promise;
          },
        });
        if (source === "project") document.querySelector<HTMLElement>("#pjrows .pjopen")!.click();
        else {
          const button = document.createElement("button");
          Object.assign(button.dataset, { act: "cs-open", id: "7" });
          document.getElementById("cspanel")!.append(button);
          button.click();
        }
        return () => source === "project" ? pending.reject(new Error("offline")) : pending.resolve(Response.json({ ok: false }));
      }, source);
      await project.click();
      const title = page.locator("#pjbody .ttitle");
      await title.waitFor();
      const name = await title.innerText();
      await release.evaluate((finish) => finish());
      expect(await title.allTextContents()).toEqual([name]);
    } finally {
      await page.close();
    }
  }, 60_000);
}

check("hiding a pin still refreshes the strip without reopening a previous project", async () => {
  const page = await open();
  try {
    const listed = await page.evaluate(async () => {
      const { rows } = await (await fetch("/api/projects")).json();
      return rows.find((row: { name: string }) => row.name === "neo")?.folder;
    });
    expect(listed).toBe(demo.ledger.planById(demo.ids.planId)!.folder);
    await page.locator('.tab[data-v="projects"]').click();
    await page.locator('#pjrows [data-project="neo"] .pjopen').click();
    const held = Promise.withResolvers<void>();
    await page.route("**/api/pin", async (route) => {
      await held.promise;
      await route.fulfill({ json: { ok: true } });
    });
    const posting = page.waitForRequest("**/api/pin");
    await page.locator("#pjneeds .pinx").first().click();
    await posting;
    await page.locator('#pjrows [data-project="eticket-v3"] .pjopen').click();
    const title = page.locator("#pjbody .ttitle");
    await title.filter({ hasText: "eticket-v3" }).waitFor();
    const refreshed = page.waitForRequest("**/api/needs-you?**");
    held.resolve();
    await refreshed;
    expect(await title.allTextContents()).toEqual(["eticket-v3"]);
  } finally {
    await page.close();
  }
}, 60_000);

check("inbox refresh keeps local edits and never applies a new stamp to the old draft", async () => {
  const page = await browser.newPage();
  const values = { from:"a@example.invalid", subject:"<b>Subject</b>", text:"<i>Message</i>", channel:"email", geminiEmail:true };
  const draft = { ...values, id:crypto.randomUUID(), status:"drafted", stamp:"1", draft:"<b>First draft</b>" };
  const fresh = { ...values, id:crypto.randomUUID(), status:"new", stamp:"0" };
  let subject = "first";
  const actions: any[] = [];
  await page.route("**/api/inbox?*", route => route.fulfill({ json:{items:[{...fresh,id:subject,subject,status:"replied"},fresh,draft]} }));
  await page.route("**/api/card-action", route => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({json:{ok:true,code:"drafting"}});
  });
  const refresh = async (label:string) => {
    subject = label;
    await page.locator('.tab[data-v="inbox"]').click();
    await page.locator("#vinbox .isubj").filter({hasText:label}).first().waitFor();
  };
  try {
    await page.goto(demo.loginUrl);
    await refresh("start");
    const box = page.locator("#draft-" + draft.id);
    const notes = page.locator("#notes-" + draft.id);
    const instructions = page.locator("#instr-" + fresh.id);
    expect(await box.inputValue()).toBe(draft.draft);
    expect(await page.locator("#vinbox .isubj b, #vinbox .ibody i").count()).toBe(0);
    expect(await page.locator("#vinbox").textContent()).toContain("Gemini");
    expect(await box.getAttribute("data-compose")).toBe("text");
    for (const field of [notes,instructions]) {
      expect(await field.getAttribute("data-compose")).toBe("send");
      expect(await field.getAttribute("rows")).toBe("1");
      expect(await field.getAttribute("dir")).toBe("auto");
    }
    await box.fill("my edit");
    await notes.fill("my revision");
    await instructions.fill("my instructions");
    await refresh("second");
    expect(await box.inputValue()).toBe("my edit");
    expect(await notes.inputValue()).toBe("my revision");
    expect(await instructions.inputValue()).toBe("my instructions");
    draft.stamp = "2";
    draft.draft = "new version";
    await refresh("third");
    expect(await box.inputValue()).toBe("new version");
    expect(await notes.inputValue()).toBe("");
    expect(await page.locator("#ir-" + draft.id).getAttribute("data-stamp")).toBe("2");
    expect(await page.locator("#ir-" + draft.id + " [role=status]").textContent()).toContain("my edit");
    await box.press("Enter");
    expect(actions).toHaveLength(0);
    await notes.fill("use current version");
    const posted = page.waitForRequest("**/api/card-action");
    await notes.press("Enter");
    expect((await posted).postDataJSON()).toMatchObject({kind:"inbox",id:draft.id,action:"draft",stamp:"2",text:"use current version"});
  } finally {await page.close();}
},60000);

check("formatted messages keep prose and links without creating console controls", async () => {
  const page = await browser.newPage();
  const text = '<p><strong>Readable prose</strong> حجز <bdi dir="ltr" class="n">1,250</bdi> <a href="https://example.invalid/" target="_blank">reference</a>' +
    '<span id="foreign" style="color:red" class="pinact" data-act="other">detail</span><button>control</button><a href="#history=other">local</a></p>' +
    '<ul><li class="task"><input type="checkbox" checked>task</li></ul>' +
    '<pre class="code" data-lang="ts"><code>const item = 1;</code></pre>';
  await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
    contentType: "text/event-stream",
    body: "retry: 60000\n\ndata: " + JSON.stringify({ type: "message", text }) + "\n\n",
  }));
  await page.goto(demo.loginUrl);
  const row = page.locator("#feed .tx", { hasText: "Readable prose" }).first();
  await row.locator("strong").waitFor();
  expect(await row.locator("p button, #foreign, [style], .pinact, [data-act]").count()).toBe(0);
  expect(await row.locator("a[href]").getAttribute("href")).toBe("https://example.invalid/");
  expect(await row.locator("a[href]").getAttribute("rel")).toBe("noopener noreferrer");
  expect(await row.locator("bdi.n[dir=ltr]").count()).toBe(1);
  expect(await row.locator("li.task input:checked:disabled").count()).toBe(1);
  expect(await row.locator("pre.code").getAttribute("data-lang")).toBe("ts");
  await page.close();
}, 60_000);

for (const fail of [false, true]) {
  check(`copy works while syntax highlighting is ${fail ? "unavailable" : "loading"}`, async () => {
    const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
    const release = Promise.withResolvers<void>();
    const errors: string[] = [];
    const syntax = /\/console-code\.js\?v=[0-9a-f]{16}$/;
    let requests = 0;
    try {
      page.setDefaultTimeout(10_000);
      page.on("pageerror", e => errors.push(e.message));
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { value: {
          writeText: async (text: string) => { document.body.dataset.copied = text; },
        } });
      });
      const value = 'const item = "<safe>";';
      const text = '<pre class="code" data-lang="ts"><code>const item = "&lt;safe&gt;";</code></pre>' +
        '<pre class="code" data-lang="js"><code>const prior = 1;</code></pre>';
      await page.route(/\/stream(?:\?.*)?$/, route => route.fulfill({
        contentType: "text/event-stream",
        body: "retry: 60000\n\ndata: " + JSON.stringify({ type: "message", text }) + "\n\n",
      }));
      await page.route(syntax, async route => {
        requests++;
        await release.promise;
        if (fail) await route.abort().catch(() => {});
        else await route.continue().catch(() => {});
      });
      const requested = page.waitForRequest(syntax);
      await page.goto(demo.loginUrl, { waitUntil: "domcontentloaded" });
      await requested;
      const block = page.locator("#feed .cbw").first();
      expect(await block.locator("code").textContent()).toBe(value);
      expect(await block.locator(".hljs").count()).toBe(0);
      await block.locator("button.copy").click();
      await page.waitForFunction(t => document.body.dataset.copied === t, value);
      const other = page.locator("#feed pre.code code").nth(1);
      await other.evaluate(node => { node.textContent = "changed"; });
      const failed = fail ? page.waitForEvent("requestfailed", req => syntax.test(req.url())) : undefined;
      release.resolve();
      if (failed) {
        await failed;
        expect(await block.locator(".hljs").count()).toBe(0);
      } else {
        await block.locator("code.hljs .hljs-keyword").waitFor();
      }
      expect(requests).toBe(1);
      expect(await block.locator("code").textContent()).toBe(value);
      expect(await block.locator("safe").count()).toBe(0);
      expect(await other.textContent()).toBe("changed");
      expect(errors).toEqual([]);
    } finally { release.resolve(); await page.close(); }
  }, 60_000);
}

check("a pending dashboard and font download never block typing and submitting a command", async () => {
  const page = await browser.newPage();
  const release = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<string>();
  try {
    await page.route(/\/api\/state\?|fonts\.googleapis\.com/, async route => { await release.promise; await route.abort().catch(() => {}); });
    await page.route("**/msg", async route => {
      submitted.resolve(route.request().postDataJSON().text);
      await route.fulfill({ json: {ok: true} });
    });
    await page.goto(demo.loginUrl, { waitUntil: "commit" });
    await page.locator("#msg").click({ timeout: 5000 });
    await page.locator("#msg").fill("/list");
    await page.locator("#ff button[type=submit]").click({ timeout: 2000 });
    expect(await Promise.race([submitted.promise, Bun.sleep(1000)])).toBe("/list");
  } finally { release.resolve(); await page.close(); }
});
