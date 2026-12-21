import { browserTests } from "./browser-process";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { workspaceFixture } from "./workspace-fixture";
import { noteTodoWait } from "../src/engine/todo-wait";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";
import consoleEn from "../src/frontends/web/locales/en/console.json";
import consoleAr from "../src/frontends/web/locales/ar/console.json";

const out = process.env.NEO_SHOTS_DIR;
const exe = chromium.executablePath();
const axe = join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js");
let browser: Browser;
const { check, run } = browserTests(import.meta.path, existsSync(exe) && existsSync(axe));
beforeAll(async () => { if (run) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

test("workspace language keys match", () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(ar).sort());
  expect(Object.keys(en.ops).sort()).toEqual(Object.keys(ar.ops).sort());
  expect(Object.keys(en.activity).sort()).toEqual(Object.keys(ar.activity).sort());
  for (const section of ["hold","kind","state","operation","worker","list","empty","outcome"] as const) {
    expect(Object.keys(en.activity[section]).sort()).toEqual(Object.keys(ar.activity[section]).sort());
  }
});

for (const lang of ["en", "ar"] as const) {
  check("workspace starts one read and shows progress before the application finishes downloading " + lang, async () => {
    const f = workspaceFixture(lang);
    const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:r => f.app.fetch(r)});
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({locale:lang,viewport:{width:360,height:800},serviceWorkers:"block"});
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      let reads = 0;
      page.on("request", r => { if (r.url().includes("/api/workspace?environment=dev")) reads++; });
      await page.route("**/workspace/app.js", async route => { await gate; await route.continue(); });
      const [style] = await Promise.all([
        page.waitForResponse("**/workspace/style.css"),
        page.waitForRequest("**/workspace/app.js"),
        page.goto(url + "/workspace", {waitUntil:"commit"}),
      ]);
      await style.finished();
      await page.waitForFunction(() => !!document.body);
      const loading = page.locator("#workspace-loading");
      expect(await loading.isVisible()).toBe(true);
      expect(await loading.innerText()).toContain((lang === "ar" ? ar : en).loading);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.waitForFunction(() => performance.getEntriesByType("resource")
        .some(entry => entry.name.includes("/api/workspace?environment=dev")));
      expect(reads).toBe(1);
      if (out) await page.screenshot({path:join(out, "loading-" + lang + ".png"), animations:"disabled"});
      release();
      await page.locator("h1").waitFor();
      expect(await loading.count()).toBe(0);
      expect(await page.locator("main").count()).toBe(1);
      expect(reads).toBe(1);
      expect(f.workerStarts()).toBe(0);
    } finally { release(); await context.close(); server.stop(true); f.stop(); }
  },60_000);
}

for (const lang of ["en", "ar"] as const) for (const phone of [false, true]) {
  const label = lang + "-" + (phone ? "phone" : "desktop");
  check("workspace ten projects to a failed check and a stale action " + label, async () => {
    const fixture = workspaceFixture(lang, true, true);
    expect(fixture.deps.engine.start).toBeFunction();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: r => fixture.app.fetch(r) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({
      locale: lang, serviceWorkers: "block", reducedMotion: "reduce",
      viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 940 }, isMobile: phone, hasTouch: phone,
    });
    context.setDefaultTimeout(7000);
    let outbound = 0;
    const errors: string[] = [];
    const posts: number[] = [];
    const capture = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (out) await page.screenshot({ path: join(out, "workspace-" + label + "-" + name + ".png"), animations: "disabled" });
    };
    try {
      if (out) mkdirSync(out, { recursive: true });
      await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
      let baseline = false;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        if (!baseline) outbound++;
        return route.abort();
      });
      const [page, stale] = await Promise.all([context.newPage(), context.newPage()]);
      for (const p of [page, stale]) {
        p.on("pageerror", e => errors.push(e.message));
        p.on("response", r => { if (r.url().endsWith("/api/card-action")) posts.push(r.status()); });
      }
      const start = performance.now();
      await page.goto(url + "/workspace");
      const selected = page.locator('[data-project="shop-api"]');
      if (phone) await page.locator("#show-projects").click();
      await selected.waitFor();
      const loadMs = Math.round(performance.now() - start);
      expect(await page.locator("[data-project]").count()).toBe(10);
      expect(await page.locator("html").getAttribute("dir")).toBe(lang === "ar" ? "rtl" : "ltr");
      if (phone) await capture(page, "projects");
      await page.locator('[data-project="shop-web"]').press("Enter");
      await page.locator("h1:focus").filter({ hasText: "shop-web" }).waitFor();
      if (phone) await page.locator("#show-projects").click();
      const task = performance.now();
      await selected.focus();
      await page.keyboard.press("Enter");
      await page.locator("[data-check=fail]").getByText("Legacy price field", { exact: true }).waitFor();
      const failedCheckMs = Math.round(performance.now() - task);
      expect(await page.locator("[data-check=fail]").count()).toBe(1);
      expect(await page.locator('[data-client="shop-ios"]').count()).toBe(1);
      await capture(page, "project");
      await page.evaluate(readFileSync(axe, "utf8"));
      const violations = await page.evaluate("axe.run({runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))");
      expect(violations).toEqual([]);
      await stale.goto(url + "/workspace");
      await stale.locator("[data-option='1']").waitFor();
      await page.locator("[data-option='0']").click();
      await page.locator('[data-notice="saved"]').waitFor();
      await stale.locator("[data-option='1']").click();
      await stale.locator('[data-notice="stale"]').waitFor();
      expect(posts).toEqual([200, 409]);
      expect(fixture.workerStarts()).toBe(1);
      expect(fixture.ledger.decisionById(fixture.id)?.status).toBe("answered");
      await capture(stale, "stale");
      await page.locator("#pair").click();
      await page.locator("#pair-code").waitFor();
      await page.locator("#revoke").click();
      await page.locator('[data-notice="revoked"]').waitFor();
      expect(await page.locator("#pair-code").count()).toBe(0);
      const bytes = await page.evaluate(async () => (await (await fetch("/workspace/app.js")).arrayBuffer()).byteLength);
      expect(errors).toEqual([]);
      expect(outbound).toBe(0);
      baseline = true;
      const oldStart = performance.now();
      await page.goto(url);
      await page.locator('.tab[data-v="projects"]').click();
      await page.locator('#pjrows [data-project="shop-api"]').waitFor();
      const consoleProjectsMs = Math.round(performance.now() - oldStart);
      const consoleBytes = await page.evaluate(async () => (await (await fetch("/app.js")).arrayBuffer()).byteLength);
      if (out) writeFileSync(join(out, "workspace-" + label + ".json"), JSON.stringify({
        lang, phone, loadMs, failedCheckMs, consoleProjectsMs, bytes, consoleBytes, violations, posts, outbound,
      }, null, 2));
    } finally {
      await context.close();
      server.stop(true);
      fixture.stop();
    }
  }, 60_000);
}

for (const lang of ["en", "ar"] as const) {
  check("workspace activity prioritizes running work and keeps the selected project during updates " + lang, async () => {
    const f = workspaceFixture(lang);
    const reg = f.deps.engine.registry;
    const project = "atlas", folder = f.folder(project);
    for (const name of [project,"shop-web","shop-api","market-api"]) mkdirSync(join(f.folder(name),".git"));
    const job = f.ledger.addTodo({ project, folder, workClass: "interactive", createdBy: "operator",
      workKind: "bug", brief: "private raw task" }, f.now - 540_000);
    f.ledger.updateTodo(job.id, { status: "running", startedAt: f.now - 90_000 });
    let working = true;
    for (const name of [project, "calendar", "market-web"]) {
      const session = reg.add({ source:"neo", id:"fixture-" + name, folder:f.folder(name),
        chatId:1, task:"private work", createdAt:f.now - 90_000 }, f.now - 90_000);
      reg.noteActivity(session.id, "Bash: private", f.now - (name === project ? 1000 : 20_000));
      if (name === project) reg.noteOutput(session.id, f.now - 1000);
      reg.attachControl(session.id, { active: () => name === project ? working : name === "calendar",
        followUp() {}, queued: () => 0, interrupt: async () => {},
        tools: { provider:name === "calendar" ? "codex" : "claude", liveTasks: () => name === "market-web" ? 1 : 0,
          running:() => name === project && working ? [{tool:"Bash", toolUseId:"private", summary:"private", since:f.now-33_000}] : [],
          stop:async () => ({ok:false}), background:async () => ({ok:false}) } });
      if (name === project) f.ledger.recordOrder(session.order);
    }
    const waiting = f.ledger.listTodos({folder:f.folder("shop-web"), statuses:["queued"]})[0]!;
    noteTodoWait(f.ledger, waiting.id, "host_capacity", "private reason", f.now - 1000);
    const server = Bun.serve({hostname:"127.0.0.1", port:0, fetch:r => f.app.fetch(r)});
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({locale:lang, viewport:{ width:390, height:844 }, isMobile:true,
      hasTouch:true, reducedMotion:"reduce", serviceWorkers:"block"});
    const errors: string[] = [];
    try {
      await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      page.on("pageerror", e => errors.push(e.message));
      await page.goto(url + "/workspace");
      const activity = page.locator("[data-activity-project]");
      await page.locator("h1").waitFor();
      expect(await page.locator("[data-operation=command]").count()).toBe(1);
      expect(await page.locator(".revision,.stats,.results").count()).toBe(0);
      expect(await page.locator("[data-compose-project]").getAttribute("href")).toBe("/#task=atlas");
      expect(await page.locator("[data-run-status=done]").count()).toBe(1);
      expect(await activity.count()).toBe(3);
      expect(await activity.first().getAttribute("data-activity-project")).toBe(project);
      expect(await activity.first().innerText()).toContain("#" + job.id);
      expect(await page.locator("[data-filter=active]").getAttribute("aria-pressed")).toBe("true");
      expect(await page.locator("[data-filter=queued]").getAttribute("data-count")).toBe("2");
      expect(await activity.last().evaluate(el => el.getBoundingClientRect().bottom < innerHeight)).toBe(true);
      const capture = async (label: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (out) await page.screenshot({path:join(out, "activity-" + label + "-" + lang + ".png"), animations:"disabled"});
      };
      await capture("phone");
      await page.evaluate(readFileSync(axe, "utf8"));
      const inspect = "axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))";
      expect(await page.evaluate<unknown[]>(inspect)).toEqual([]);
      await page.setViewportSize({width:1440,height:940});
      await capture("desktop");
      expect(await page.evaluate<unknown[]>(inspect)).toEqual([]);
      await page.setViewportSize({width:768,height:1024});
      await capture("tablet");
      // Latin names in an Arabic list should start by the project icon just like their subtitles.
      expect(await activity.first().locator(".row-label").evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el.querySelector("bdi")!);
        const edge = document.dir === "rtl" ? "right" : "left";
        return Math.abs(el.getBoundingClientRect()[edge] - range.getBoundingClientRect()[edge]);
      })).toBeLessThan(2);
      const targets = page.locator(".logo a,.logo button,.search input,.project,.shortcuts a,[data-filter]");
      expect(await targets.evaluateAll(nodes => nodes.filter(el => {
        const box = el.getBoundingClientRect();
        return box.width < 44 || box.height < 44;
      }).map(el => el.tagName + "." + el.className))).toEqual([]);
      await page.setViewportSize({width:320,height:680});
      await capture("narrow");
      expect(await page.locator(".shortcuts").evaluate(el => el.clientHeight <= 50)).toBe(true);
      // The order of live workers can change while a keyboard user is about to open a task.
      await page.locator("[data-compose-project]").focus();
      reg.noteActivity("fixture-calendar", "Read", Date.now());
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.locator('[data-activity-project="calendar"]:nth-child(2)').waitFor();
      expect(await page.locator("h1").innerText()).toBe(project);
      expect(await page.locator(":focus").getAttribute("href")).toBe("/#task=atlas");
      await page.locator('[data-activity-project="atlas"]').press("Enter");
      await page.locator("h1:focus").filter({hasText:project}).waitFor();
      const labels = lang === "en" ? en : ar;
      const body = await page.locator("main").innerText();
      for (const text of [labels.noTests, labels.noGraph, labels.noRevision, "private"]) expect(body).not.toContain(text);
      expect(await page.locator("a[data-console]").getAttribute("href")).toBe("/#project=atlas");
      await page.locator("[data-filter=needs]").click();
      await capture("attention");
      await page.locator('[data-activity-project="shop-api"]').click();
      await page.locator("[data-option='0']").waitFor();
      await page.locator("[data-filter=queued]").click();
      await capture("waiting");
      const row = page.locator('[data-activity-project="shop-web"]');
      expect(await row.innerText()).toContain(labels.activity.hold.capacity);
      await row.click();
      await page.locator("h1:focus").filter({hasText:"shop-web"}).waitFor();
      working = false;
      f.ledger.updateTodo(job.id, {status:"done", endedAt:Date.now()});
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.locator('[data-filter=active][data-count="2"]').waitFor();
      expect(await page.locator("h1").innerText()).toBe("shop-web");
      expect(await page.locator("[data-filter=queued]").getAttribute("aria-pressed")).toBe("true");
      await capture("queue");
      await page.locator("a[data-console]").click();
      await page.waitForURL(url + "/#project=shop-web");
      expect(f.workerStarts()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); server.stop(true); f.stop(); }
  }, 60_000);
}

check("workspace refreshes only on visible screens and protects actions after an interrupted refresh", async () => {
  const f = workspaceFixture("en", true, true);
  const server = Bun.serve({hostname:"127.0.0.1", port:0, fetch:r => f.app.fetch(r)});
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({viewport:{width:390,height:844},serviceWorkers:"block"});
  try {
    await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    await page.clock.install({time:new Date(f.now)});
    let reads = 0, status = 200;
    await page.route("**/api/workspace?environment=dev", route => {
      reads++;
      return status === 200 ? route.continue() : route.fulfill({ status });
    });
    const visibility = (value: boolean) => page.evaluate(hidden => {
      Object.defineProperty(document,"hidden",{configurable:true,value:hidden});
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);
    await page.goto(url + "/workspace");
    const action = page.locator("[data-option]").first();
    await action.waitFor();
    expect(reads).toBe(1);
    await visibility(true);
    await page.clock.fastForward(45_000);
    expect(reads).toBe(1);
    status = 503;
    await visibility(false);
    await page.getByText(en.activity.stale).waitFor();
    expect(reads).toBe(2);
    expect(await action.isDisabled()).toBe(true);
    expect(await page.locator("#pair").isDisabled()).toBe(true);
    expect(await page.locator("#operations").isDisabled()).toBe(true);
    expect(await page.locator("h1").innerText()).toBe("shop-api");
    status = 200;
    await page.clock.fastForward(15_000);
    await page.locator("#pair:enabled").waitFor();
    expect(await action.isEnabled()).toBe(true);
    expect(reads).toBe(3);
    await page.locator("#pair").click();
    await page.locator("#pair-code").waitFor();
    await page.clock.fastForward(15_000);
    expect(reads).toBe(3);
    await visibility(true);
    await page.locator("#pair-code").waitFor({state:"detached"});
    status = 401;
    await visibility(false);
    await page.getByText(en.unavailable).waitFor();
    expect(await page.locator("[data-option],#operations,#pair,[data-project],h1").count()).toBe(0);
    expect(f.workerStarts()).toBe(0);
  } finally { await context.close(); server.stop(true); f.stop(); }
},60_000);

for (const lang of ["en", "ar"] as const) {
  check("workspace scopes History to the selected project without running a global search " + lang, async () => {
    const f = workspaceFixture(lang);
    const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:r => f.app.fetch(r)});
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({locale:lang,viewport:{width:390,height:844},serviceWorkers:"block"});
    try {
      await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const queries: string[][] = [];
      await page.route("**/api/history?*", route => {
        const params = new URL(route.request().url()).searchParams;
        queries.push([params.get("project") ?? "", params.get("q") ?? ""]);
        return route.fulfill({ json:{ ok:true, hits:[], mode:{ exact:true, words:true } } });
      });
      await page.goto(url + "/workspace");
      await page.locator('[data-activity-project="shop-api"]').click();
      await page.getByRole("link",{name:(lang === "en" ? en : ar).activity.history,exact:true}).click();
      await page.locator("#hq").waitFor();
      expect(await page.locator("#hproj").inputValue()).toBe("shop-api");
      expect(await page.locator("#hproj").isVisible()).toBe(true);
      expect(await page.locator("#hq").inputValue()).toBe("");
      expect(queries).toEqual([]);
      await page.locator("#hq").fill("checkout");
      await Promise.all([page.waitForRequest("**/api/history?*"),page.locator("#hq").press("Enter")]);
      expect(queries).toEqual([["shop-api","checkout"]]);
      expect(f.workerStarts()).toBe(0);
    } finally { await context.close(); server.stop(true); f.stop(); }
  },60_000);

  check("workspace opens a blank task for one exact project without sending or replacing a draft " + lang, async () => {
    const f = workspaceFixture(lang);
    for (const project of ["shop-api", "shop-web"]) mkdirSync(join(f.folder(project), ".git"));
    const server = Bun.serve({hostname:"127.0.0.1", port:0, fetch:r => f.app.fetch(r)});
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({locale:lang,viewport:lang === "ar" ? {width:360,height:800} : {width:1280,height:850},
      serviceWorkers:"block", reducedMotion:"reduce"});
    try {
      await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const errors:string[] = [];
      let submissions = 0;
      page.on("pageerror", e => errors.push(e.message));
      await page.route("**/*", route => {
        const path = new URL(route.request().url());
        if (path.origin !== url) return route.abort();
        if (["/api/open","/msg"].includes(path.pathname) && route.request().method() === "POST") {
          submissions++;
          return route.abort();
        }
        return route.continue();
      });
      await page.goto(url + "/workspace");
      await page.locator("h1").waitFor();
      const draft = page.locator("[data-compose-project]");
      expect(await draft.count()).toBe(1);
      expect(await draft.getAttribute("href")).toBe("/#task=shop-api");
      await page.locator("[data-filter=queued]").click();
      await page.locator('[data-activity-project="market-api"]').click();
      expect(await draft.count()).toBe(0);
      await page.locator('[data-activity-project="shop-web"]').click();
      const stateStarted = Promise.withResolvers<void>(), allowState = Promise.withResolvers<void>();
      await page.route("**/api/state?*", async route => {
        stateStarted.resolve();
        await allowState.promise;
        await route.continue();
      }, { times:1 });
      const repo = page.locator("#repo"), task = page.locator("#task");
      try {
        await draft.click();
        await stateStarted.promise;
        await page.locator("#task:focus").waitFor();
        expect(await repo.isDisabled()).toBe(true);
        expect(await page.locator("#open-project").isDisabled()).toBe(true);
        expect(await task.inputValue()).toBe("");
        await task.fill("draft while loading");
        await task.press("Control+Enter");
        expect(submissions).toBe(0);
      } finally { allowState.resolve(); }
      await page.locator("#repo:enabled").waitFor();
      expect(await repo.inputValue()).toBe(f.folder("shop-web"));
      expect(await task.inputValue()).toBe("draft while loading");
      const labels = (lang === "en" ? consoleEn : consoleAr).newProject;
      expect(await page.locator("#open-project").innerText()).toBe(labels.sendTask);
      await task.fill("");
      if (out) await page.screenshot({path:join(out, "draft-" + lang + ".png")});
      expect(await page.locator("#side").evaluate(el => el instanceof HTMLElement && !el.inert)).toBe(true);
      await task.fill("unfinished local draft");
      await page.evaluate(() => { location.hash = "task=shop-api"; });
      await page.locator(".toast.bad").waitFor();
      expect(await repo.inputValue()).toBe(f.folder("shop-web"));
      expect(await task.inputValue()).toBe("unfinished local draft");
      await task.fill("");
      // Same number of repositories, different checkout. Re-read before
      // selecting a name and refuse a missing destination.
      const readState = page.waitForResponse(r => r.url().includes("/api/state?"));
      await page.route("**/api/state?*", async route => {
        const response = await route.fetch();
        const state = await response.json();
        state.repos = [f.folder("shop-web"),f.folder("reports")];
        await route.fulfill({ json:state });
      });
      await page.evaluate(() => { location.hash="task=reports"; });
      await readState;
      await page.waitForFunction(() => (document.getElementById("repo") as HTMLSelectElement).value.endsWith("/reports"));
      await page.evaluate(() => { location.hash="task=missing"; });
      await page.locator(".toast.bad").filter({hasText:labels.notFound}).waitFor();
      expect(await repo.inputValue()).toBe("");
      expect(await task.inputValue()).toBe("");
      expect(submissions).toBe(0);
      expect(f.workerStarts()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); server.stop(true); f.stop(); }
  },60_000);
}

for (const lang of ["en","ar"] as const) {
  check("idle overview includes recent projects and opens the pending form in Console " + lang, async () => {
    const f = workspaceFixture(lang);
    const labels = lang === "en" ? en : ar;
    f.ledger.resolveDecision(f.id, "resolved");
    for (const [i, name] of ["shop-api","shop-ios","calendar"].entries()) {
      const id = "again-" + name;
      f.ledger.recordOrder({id, folder:f.folder(name), source:"neo", task:"fixture", chatId:1, createdAt:f.now-9000+i*1000});
      f.ledger.recordOutcome(id, "done", "finished", f.now-8000+i*1000);
    }
    const key = f.ledger.openDecision({ project:"atlas", folder:f.folder("atlas"), orderId:"atlas", kind:"decision",
      question:"A private choice", spec:{questions:[{question:"Private topic",header:"Account",options:["Alpha","Bravo"],multiSelect:true}]} },
      f.now-5400000);
    const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:r => f.app.fetch(r)});
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({locale:lang,viewport:{width:360,height:800},serviceWorkers:"block", reducedMotion:"reduce"});
    try {
      await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
      const page = await context.newPage();
      const errors:string[] = [];
      let writes = 0;
      page.on("pageerror", e => errors.push(e.message));
      page.setDefaultTimeout(7500);
      await page.route("**/*",route => {
        if (new URL(route.request().url()).origin !== url) return route.abort();
        if (route.request().method() === "POST") { writes++; return route.abort(); }
        return route.continue();
      });
      await page.goto(url + "/workspace");
      await page.locator("[data-filter=active][data-count='0']").waitFor();
      const recent = page.locator(".recent-projects [data-activity-project]");
      expect(await page.locator("h1").innerText()).toBe("atlas");
      expect(await page.locator("[data-activity-project=atlas] small").innerText()).toContain(labels.waiting);
      expect(await recent.count()).toBe(2);
      expect(await recent.first().getAttribute("data-activity-project")).toBe("calendar");
      expect(await page.locator("[data-activity-project=atlas]").count()).toBe(1);
      expect(await page.locator("body").innerText()).not.toContain("Private topic");
      expect(await page.locator("body").innerText()).not.toContain("A private choice");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await recent.first().click();
      await page.locator("h1:focus").filter({hasText:"calendar"}).waitFor();
      await page.locator(".back").click();
      await page.locator("[data-filter=needs]").click();
      expect(await recent.count()).toBe(0);
      await page.locator("[data-filter=needs]").click();
      expect(await recent.count()).toBe(2);
      await page.locator("[data-activity-project=atlas]").click();
      const link = page.locator("[data-review-project]");
      expect(await link.getAttribute("href")).toBe("/#project-review=atlas");
      await link.click();
      await page.locator("#pjatth:focus").waitFor();
      expect(await page.locator("#pjatth").evaluate(el=>el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
      expect(await page.locator("#pjneeds").innerText()).toContain("A private choice");
      expect(f.ledger.decisionById(key)?.status).toBe("open");
      expect(f.workerStarts()).toBe(0);
      expect(writes).toBe(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); server.stop(true); f.stop(); }
  }, 50_000);
}

check("workspace offers useful recent work when idle, quick search and a way back from empty filters", async () => {
  const f = workspaceFixture("en");
  const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch:r => f.app.fetch(r)});
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({viewport:{width:360,height:800},serviceWorkers:"block"});
  try {
    await context.addCookies([{ name:"neo_session", value:f.token, url, httpOnly:true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    let empty = false;
    await page.route("**/api/workspace?environment=dev",async route => {
      const response = await route.fetch();
      const data = await response.json();
      const projects = empty ? [] : data.projects.map((p:any) => ({
        ...p, health:"unknown", needs:0, queued:0, decisions:[], verification:p.name === "reports" ? p.verification : undefined,
        lastOrderAt:p.name === "reports" ? data.at - 5000 : data.at - 4_000_000,
        passed:0, failed:0, tests:[], revision:p.name === "reports" ? p.revision : undefined, impacts:[], clients:[], recent:[],
        activity:{state:"idle",active:false,needsInput:false,running:0,background:0,total:0,tasks:[]},
      }));
      await route.fulfill({ json:{...data,projects,total:projects.length} });
    });
    await page.goto(url + "/workspace");
    const rows = page.locator("[data-activity-project]");
    await page.getByText(en.activity.list.recent,{exact:true}).waitFor();
    expect(await rows.first().getAttribute("data-activity-project")).toBe("reports");
    expect(await page.locator('[data-verification="pass"]').count()).toBe(1);
    expect(await page.locator(".stats,.results").count()).toBe(0);
    expect(await rows.count()).toBe(4);
    await page.locator(".expand-list").click();
    expect(await rows.count()).toBe(10);
    await page.locator("[data-filter=active]").click();
    expect(await rows.count()).toBe(0);
    expect(await page.locator(".all-clear").innerText()).toContain(en.activity.empty.active);
    await page.locator("[data-reset-filter]").click();
    expect(await rows.count()).toBe(4);
    await page.locator("#show-projects").click();
    const search = page.getByRole("searchbox");
    await search.fill("studio");
    expect(await page.locator("[data-project]").count()).toBe(4);
    await search.fill("atlas");
    await search.press("Enter");
    await page.locator("h1:focus").filter({hasText:"atlas"}).waitFor();
    expect(await page.locator(".revision,.stats,.results").count()).toBe(0);
    empty = true;
    await page.locator(".list-head .refresh").click();
    await page.getByText(en.activity.noProjects).waitFor();
    expect(await page.locator("[data-option], .detail, [data-activity-project]").count()).toBe(0);
    empty = false;
    await page.getByRole("button",{name:en.refresh}).click();
    await rows.first().waitFor();
    expect(f.workerStarts()).toBe(0);
  } finally { await context.close(); server.stop(true); f.stop(); }
},60_000);

for (const lang of ["en","ar"] as const) {
  check("operator creates and withdraws a dev descriptor without provider traffic " + lang, async () => {
    const f = workspaceFixture(lang, true, true);
    f.deps.workspaceConnections = true;
    f.deps.serviceDirectory = f.folder("private-connections");
    const server = Bun.serve({ hostname:"127.0.0.1",port:0,fetch:req=>f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ locale:lang, viewport:lang === "en" ? {width:1440,height:940} : {width:390,height:844} });
    try {
      await context.addCookies([{name:"neo_session",value:f.token,url,httpOnly:true}]);
      let outbound = 0;
      await context.route("**/*", route => {
        if (new URL(route.request().url()).origin === url) return route.continue();
        outbound++;return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(url+"/workspace");
      await page.locator("#operations").click();
      const modal = page.locator("dialog[open]");
      await modal.locator("[data-add-connection]").click();
      const values = {name:"checks",provider:"github",account:"sandbox",endpoint:"https://api.example.com",
        credentialRef:"SHOP_CHECKS",version:"1",scope:"checks:read",action:"status",path:"/checks",schemaHash:"a".repeat(64)};
      for (const [field,value] of Object.entries(values)) await modal.locator('[name="'+field+'"]').fill(value);
      await modal.locator('button[type="submit"]').click();
      await modal.locator('[data-connection="checks"]').waitFor();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      expect(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      if (out) await page.screenshot({path:join(out,"operations-"+lang+".png")});
      await modal.locator("[data-revoke]").click();
      await modal.locator("[data-confirm-revoke]").click();
      await modal.locator('[data-connection="checks"]').waitFor({state:"hidden"});
      await page.keyboard.press("Escape");
      await page.locator("#operations:focus").waitFor();
      // A past pilot decision cannot override a later failed rollout.
      f.deps.trialSummary = f.folder("snapshot.json");
      const arm = (activeMedian: number | null) => ({ verified:1, activeMedian, elapsedMedian:10 });
      writeFileSync(f.deps.trialSummary, JSON.stringify({v:1, at:f.now, pairs:2, decision:"proceed",
        release:"revert", savings:null, byProvider: {
          subscription:{pairs:1,jointPasses:1,timedJointPasses:1,direct:arm(8),neo:arm(6),activeReduction:.25},
          codex:{pairs:1,jointPasses:1,timedJointPasses:0,direct:arm(null),neo:arm(null),activeReduction:null},
        }}), {mode:0o600});
      await page.locator("#operations").click();
      await modal.locator('[data-rollout="revert"][role="alert"]').waitFor();
      const labels = (lang === "en" ? en : ar).ops;
      const timed = await modal.locator('[data-trial-provider="subscription"]').innerText();
      expect(timed).toContain(labels.timed);
      expect(timed).toContain(labels.active);
      const untimed = await modal.locator('[data-trial-provider="codex"]').innerText();
      expect(untimed).toContain(labels.untimed);
      expect(untimed).not.toContain(labels.active);
      expect(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      expect(await modal.innerText()).not.toMatch(/\/ (30|٣٠)/);
      await page.keyboard.press("Escape");
      await page.clock.install();
      const at = Date.now();
      writeFileSync(f.deps.trialSummary,JSON.stringify({v:1,at,pairs:0,decision:"proceed",release:"expand",
        releaseUntil:at+60_000,operatingIncluded:true,savings:0.000001,byProvider:null}));
      await page.locator("#operations").click();
      await modal.locator('[data-rollout="expand"]').waitFor({timeout:5000});
      const saved = await page.evaluate(locale => new Intl.NumberFormat(locale,
        {style:"currency",currency:"USD",maximumFractionDigits:6}).format(.000001),lang);
      expect(await modal.innerText()).toContain(saved);
      await page.clock.fastForward(61_000);
      await modal.locator("[data-rollout]").waitFor({state:"hidden",timeout:3000});
      expect(await modal.innerText()).toContain(labels.waiting);
      expect(await modal.innerText()).not.toContain(saved);
      expect(outbound).toBe(0);
    } finally { await context.close();server.stop(true);f.stop(); }
  }, 60_000);
}

for (const delay of ["tab hidden", "environment change"]) {
  check("workspace protects pairing during a delayed " + delay, async () => {
    const f = workspaceFixture("en", true, true);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ serviceWorkers: "block" });
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      await page.goto(url + "/workspace");
      const pair = page.locator("#pair");
      await pair.waitFor();
      const hide = delay === "tab hidden";
      await page.route(hide ? "**/api/companion/code" : "**/api/workspace?environment=prod", async route => {
        const response = await route.fetch();
        ready.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      if (hide) {
        await pair.click();
        await ready.promise;
        await page.evaluate(() => {
          for (const hidden of [true, false]) {
            Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });
        release.resolve();
        await page.locator("#pair:enabled").waitFor();
        expect(await page.locator("#pair-code").count()).toBe(0);
        await pair.click();
        await page.locator("#pair-code").waitFor();
      } else {
        await page.locator(".toolbar select").selectOption("prod");
        await ready.promise;
        expect(await pair.isDisabled()).toBe(true);
        expect(await page.locator("#operations").isDisabled()).toBe(true);
        expect(await page.locator("[data-option]").first().isDisabled()).toBe(true);
        release.resolve();
        await page.locator("#pair:enabled").waitFor();
        expect(await page.locator(".toolbar select").inputValue()).toBe("prod");
      }
    } finally { release.resolve(); await context.close(); server.stop(true); f.stop(); }
  }, 60000);
}

check("workspace rejects mismatched environment evidence and retries the requested target", async () => {
  const f = workspaceFixture("en", true, true);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
  const url = "http://127.0.0.1:" + server.port;
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
    const page = await context.newPage();
    await page.goto(url + "/workspace");
    const selector = page.locator(".toolbar select");
    await page.route("**/api/workspace?environment=staging", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), environment: "dev" } });
    }, { times: 1 });
    await selector.selectOption("staging");
    await page.getByText(en.unavailable).waitFor();
    expect(await page.locator("[data-option], #pair, #operations").count()).toBe(0);
    const retry = page.getByRole("button", { name: en.refresh });
    expect(await retry.count()).toBe(1);
    await retry.click();
    await selector.waitFor();
    expect(await selector.inputValue()).toBe("staging");
  } finally { await context.close(); server.stop(true); f.stop(); }
}, 60000);

for (const lang of ["en", "ar"] as const) {
  check("workspace shows release evidence without mixing builds or rollout stages " + lang, async () => {
    const f = workspaceFixture(lang);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => f.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({ locale: lang, viewport: { width: 390, height: 844 } });
    try {
      await context.addCookies([{ name: "neo_session", value: f.token, url, httpOnly: true }]);
      const page = await context.newPage();
      await page.route("**/api/workspace?environment=dev", async route => {
        const response = await route.fetch();
        const data = await response.json();
        for (const project of data.projects) {
          const base = { source: "import", binding: "mapped", observedAt: f.now, revision: project.revision, count: 1 };
          project.services = [
            { ...base, service: "meta", state: "manual", graph: "v23.0", subscriptionActive: false, renewAt: data.at },
            { ...base, service: "meta", state: "manual", graph: "v23.0", subscriptionActive: true, renewAt: data.at + 1 },
            { ...base, service: "meta", state: "manual", source: "webhook", graph: "v23.0", renewAt: data.at - 1 },
            { ...base, service: "firebase", state: "failed", buildNumber: "42",
              crashlytics: { issues: 2, fatal: 3, nonfatal: 4, anr: 0 } },
            { ...base, service: "apple", state: "failed", appleStage: "expired", buildNumber: "18.5", appleAppMatched: true },
            { ...base, service: "apple", state: "rejected", appleStage: "betaReview" },
            { ...base, service: "play", state: "halted", versionCode: "41", track: "beta", rolloutFraction: 0 },
          ];
        }
        await route.fulfill({ json: data });
      });
      await page.goto(url + "/workspace");
      const labels = lang === "en" ? en : ar;
      const rows = page.locator(".secondary .check").filter({ hasText: "apple" });
      expect(await rows.first().innerText()).toContain("18.5");
      expect(await rows.first().innerText()).toContain(labels.appleStage.expired);
      expect(await rows.first().innerText()).toContain(labels.appleAppMatched);
      expect(await rows.last().innerText()).not.toContain(labels.appleAppMatched);
      expect(await rows.last().innerText()).toContain(labels.appleStage.betaReview);
      expect(await rows.last().innerText()).not.toContain("18.5");
      const play = await page.locator(".secondary .check").filter({ hasText: "play" }).first().innerText();
      expect(play).toContain("41");
      expect(play).toContain(labels.rolloutFraction);
      const meta = page.locator(".secondary .check").filter({ hasText: "meta" });
      expect(await meta.first().innerText()).toContain(labels.subscriptionInactive);
      expect(await meta.first().innerText()).toContain(labels.graphReviewDue);
      expect(await meta.nth(1).innerText()).toContain(labels.subscriptionActive);
      expect(await meta.nth(1).innerText()).toContain(labels.graphRenewal);
      expect(await meta.last().innerText()).not.toContain(labels.subscriptionActive);
      expect(await meta.last().innerText()).not.toContain(labels.subscriptionInactive);
      const crashes = await page.locator(".secondary .check").filter({ hasText: "firebase" }).first().innerText();
      for (const [label, value] of [[labels.crashIssues, 2], [labels.crashFatal, 3], [labels.crashNonfatal, 4], [labels.crashAnr, 0]])
        expect(crashes).toContain(label + " " + value);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await context.close(); server.stop(true); f.stop(); }
  }, 60000);
}
