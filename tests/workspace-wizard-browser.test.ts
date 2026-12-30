import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { type WizardCommand, type WizardDraft, WIZARD_FLOWS } from "../src/engine/workspace-wizard-types";
import en from "../apps/web/en.json";
import ar from "../apps/web/ar.json";
import { browserTests } from "./browser-process";
import { workspaceFixture } from "./workspace-fixture";

const shots = process.env.NEO_SHOTS_DIR;
const exe = chromium.executablePath();
const axe = join(import.meta.dir, "../apps/web/node_modules/axe-core/axe.min.js");
let browser: Browser;
const { check, run } = browserTests(import.meta.path, existsSync(exe) && existsSync(axe));
beforeAll(async () => { if (run) browser = await chromium.launch({ executablePath: exe }); });
afterAll(async () => { await browser?.close(); });

test("wizard catalogues cover all flows and have matching translation keys", () => {
  const keys = (value: object, prefix = ""): string[] => Object.entries(value)
    .flatMap(([key, item]) => typeof item === "object" ? keys(item, prefix + key + ".") : [prefix + key]).sort();
  expect(keys(en.wizard)).toEqual(keys(ar.wizard));
  expect(Object.keys(en.wizard.flow).sort()).toEqual([...WIZARD_FLOWS].sort());
});

for (const locale of ["en", "ar"] as const) {
  check("wizard resumes and reviews local files in " + locale, async () => {
    const labels = (locale === "en" ? en : ar).wizard;
    const fixture = workspaceFixture(locale);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => fixture.app.fetch(req) });
    const url = "http://127.0.0.1:" + server.port;
    const context = await browser.newContext({
      locale, viewport: locale === "ar" ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
      isMobile: locale === "ar", hasTouch: locale === "ar", serviceWorkers: "block", reducedMotion: "reduce",
    });
    try {
      await context.addCookies([{ name: "neo_session", value: fixture.token, url, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      const errors: string[] = [];
      const commands: WizardCommand[] = [];
      const approvals: unknown[] = [];
      let outbound = 0;
      let makesStale = false;
      let needsIdea = true;
      let denyAccess = false;
      let draft: WizardDraft | undefined;
      const title = locale === "en" ? "A neighborhood market" : "سوق للحي";
      const candidate = "ab".repeat(20);
      const other = locale === "en" ? "Team Atlas" : "فريق أطلس";
      const data = "# Product outline\n\n<script>fixture()</script>\n\n" + title;
      const preview = { hash: "a".repeat(64), createsProject: true, artifacts: [
        { kind: "prd" as const, path: "docs/neo/example/PRD.md", action: "create" as const, content: data },
        { kind: "checks" as const, path: ".neo/checks.json", action: "keep" as const },
        { kind: "catalog" as const, path: "docs/neo/example/neo.yaml", action: "proposal" as const, content: "name: example\n" },
      ] };
      let changedDraft: WizardDraft = {
        id: "changed-draft", project: "shop-api", flow: "feature", revision: 6,
        title: "Changed after review", updatedAt: fixture.now, step: 1, answers: {}, defaults: {}, facts: [], missing: [],
        preview: { ...preview, createsProject: false }, planId: 12,
        plan: { id: 12, version: 3, state: "stale", stamp: "awaiting", taskId: "changed-task", canApprove: false, canDrop: true },
      };
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.install();
      await page.route("**/*", async route => {
        const req = route.request();
        const target = new URL(req.url());
        if (target.origin !== url) { outbound++; return route.abort(); }
        if (target.pathname === "/api/workspace") {
          const response = await route.fetch();
          const payload = await response.json();
          return route.fulfill({ json: { ...payload, projects: [], total: 0, portfolio: undefined } });
        }
        if (target.pathname === "/api/card-action") {
          const action = req.postDataJSON();
          approvals.push(action);
          if (action.id === changedDraft.plan?.id) {
            changedDraft = { ...changedDraft, plan: { ...changedDraft.plan!, canApprove: false, canDrop: false, stamp: "dropped", state: "dropped" } };
          } else if (draft?.plan) draft = { ...draft, plan: { ...draft.plan, canApprove: false, state: "building", todoId: 17 } };
          return route.fulfill({ json: { ok: true, outcome: "applied" } });
        }
        if (target.pathname !== "/api/workspace/wizard") return route.continue();
        const input = req.postDataJSON() as WizardCommand;
        commands.push(input);
        expect(req.method()).toBe("POST");
        expect(target.search).toBe("");
        expect(input.environment).toBe("dev");
        expect(req.headers()["x-neo-csrf"]).toBeTruthy();
        if (denyAccess) return route.fulfill({ status: 401, body: "private authentication response" });
        if (input.kind === "list") return route.fulfill({ json: {
          drafts: draft ? [draft, changedDraft] : [], targets: [{ project: "shop-api", stamp: "exact-fixture" }], partial: false,
        } });
        if (input.kind === "open" && input.id === changedDraft.id) return route.fulfill({ json: changedDraft });
        if (input.kind === "start") {
          draft = { id: "fixture-draft", project: input.project, flow: input.flow, revision: 1, title: input.project,
            updatedAt: fixture.now, step: 0, answers: input.flow === "release" ? { release: "Old release description" } : {}, defaults: input.flow === "import" ? {
              title: { value: "Shop", source: "catalog" }, architecture: { value: "Bun", source: "repository" },
            } : {}, facts: input.flow === "import" ? [{ topic: "architecture", status: "observed", source: "repository", values: ["Bun"] }] : [],
            missing: [] };
        } else if (!draft) throw new Error("Missing synthetic draft");
        else if (input.kind === "save") {
          if (makesStale) {
            makesStale = false;
            draft = { ...draft, revision: draft.revision + 1, answers: { ...draft.answers, title: "Latest from another tab", owner: other } };
            return route.fulfill({ status: 409, json: { error: "stale" } });
          }
          expect(input.revision).toBe(draft.revision);
          draft = { ...draft, step: input.step, revision: draft.revision + 1, answers: input.answers,
            title: input.answers.title ?? draft.project, preview: undefined };
        } else if (input.kind === "rescan") {
          expect(input.revision).toBe(draft.revision);
          draft = draft.flow === "release" ? {
            ...draft, revision: draft.revision + 1,
            facts: [{ topic: "revision", status: "observed", source: "repository", values: [candidate] }],
            defaults: { release: { source: "repository", value: candidate } },
          } : { ...draft, revision: draft.revision + 1, facts: [{ topic: "architecture", status: "observed", source: "repository", values: ["Bun", "TypeScript"] }] };
        } else if (input.kind === "preview") {
          if (needsIdea) {
            needsIdea = false;
            return route.fulfill({ status: 400, json: { error: "incomplete", fields: ["idea"] } });
          }
          draft = { ...draft, revision: draft.revision + 1, preview };
        } else if (input.kind === "prepare") {
          expect(input.hash).toBe(preview.hash);
          expect(input.revision).toBe(draft.revision);
          draft = { ...draft, revision: draft.revision + 1, planId: 11,
            plan: { id: 11, version: 0, state: "draft", taskId: "fixture-task", canApprove: true, canDrop: true } };
        }
        await route.fulfill({ json: draft });
      });
      const shot = async (name: string) => {
        if (!shots) return;
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: join(shots, name + "-" + locale + ".png"), animations: "disabled" });
      };

      await page.goto(url + "/workspace");
      const entry = page.getByRole("button", { name: labels.launch });
      await entry.waitFor();
      expect(commands).toEqual([]);
      await entry.press("Enter");
      const dialog = page.getByRole("dialog");
      const picker = dialog.getByRole("group", { name: labels.chooseWorkflow });
      await picker.getByRole("button", { name: labels.flow.new.name, exact: false }).waitFor();
      expect(await page.locator("html").getAttribute("dir")).toBe(locale === "ar" ? "rtl" : "ltr");
      for (const flow of WIZARD_FLOWS) expect(await picker.getByRole("button", { name: labels.flow[flow].name, exact: false }).count()).toBe(1);
      await page.clock.fastForward(31_000);
      expect(commands.map(command => command.kind)).toEqual(["list"]);
      await shot("wizard-picker");
      await dialog.getByLabel(labels.projectName).fill("market-kit");
      await dialog.getByRole("button", { name: labels.start }).click();
      await dialog.getByLabel(labels.field.title.label).fill(title);
      await page.keyboard.press("Escape");
      await dialog.getByRole("heading", { name: labels.confirmClose }).waitFor();
      await page.keyboard.press("Escape");
      expect(await dialog.getByLabel(labels.field.title.label).inputValue()).toBe(title);
      makesStale = true;
      await dialog.getByRole("button", { name: labels.saveClose }).click();
      await dialog.getByRole("alert").getByText(labels.error.stale).waitFor();
      expect(await dialog.getByLabel(labels.field.title.label).inputValue()).toBe(title);
      await dialog.getByRole("button", { name: labels.reopen }).click();
      await dialog.getByLabel(labels.field.owner.label).waitFor();
      expect(await dialog.getByLabel(labels.field.owner.label).inputValue()).toBe(other);
      await dialog.getByText("Latest from another tab", { exact: true }).waitFor();
      expect(await dialog.getByLabel(labels.field.title.label).inputValue()).toBe(title);
      await dialog.getByRole("button", { name: labels.saveClose }).click();
      await dialog.waitFor({ state: "hidden" });
      await page.reload();
      await entry.click();
      await dialog.getByRole("button", { name: title, exact: false }).click();
      expect(await dialog.getByLabel(labels.field.title.label).inputValue()).toBe(title);
      await shot("wizard-intake");
      for (let i = 0; i < 5; i++) await dialog.getByRole("button", { name: labels.next }).click();
      await dialog.getByLabel(labels.field.release.label).fill(title);
      await dialog.getByRole("button", { name: labels.preview }).click();
      await dialog.getByRole("alert").getByText(labels.error.incomplete).waitFor();
      const idea = dialog.getByLabel(labels.field.idea.label);
      expect(await idea.getAttribute("aria-invalid")).toBe("true");
      await idea.fill(title);
      for (let i = 0; i < 5; i++) await dialog.getByRole("button", { name: labels.next }).click();
      await dialog.getByRole("button", { name: labels.preview }).click();
      await dialog.getByText("docs/neo/example/PRD.md", { exact: true }).click();
      expect(await dialog.locator("pre code").first().textContent()).toBe(data);
      expect(await dialog.locator("pre script").count()).toBe(0);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(readFileSync(axe, "utf8"));
      const violations = await page.evaluate("axe.run({runOnly: {type: 'tag', values: ['wcag2a','wcag2aa','wcag21aa']}}).then(r=>r.violations.map(v=>[v.id,v.nodes.map(n=>n.target)]))");
      expect(violations).toEqual([]);
      await shot("wizard-artifacts");
      await dialog.getByRole("button", { name: labels.prepare }).click();
      expect(approvals).toEqual([]);
      await dialog.getByRole("button", { name: labels.drop, exact: true }).click();
      await dialog.getByRole("button", { name: labels.confirmDrop }).waitFor();
      await page.keyboard.press("Escape");
      expect(approvals).toEqual([]);
      await dialog.getByRole("button", { name: labels.approve }).click();
      expect(approvals).toEqual([]);
      await dialog.getByRole("button", { name: labels.confirmApprove }).click();
      await dialog.getByText((locale === "en" ? en : ar).portfolio.planState.building, { exact: true }).waitFor();
      expect(approvals).toEqual([{ kind: "plan", id: 11, version: 0, stamp: "draft", action: "approve" }]);
      await shot("wizard-prepared");
      await dialog.getByRole("button", { name: labels.close, exact: true }).click();
      await entry.click();
      await dialog.getByRole("button", { name: changedDraft.title, exact: false }).click();
      await dialog.getByText((locale === "en" ? en : ar).portfolio.planState.stale, { exact: true }).waitFor();
      expect(await dialog.getByRole("button", { name: labels.approve, exact: true }).count()).toBe(0);
      await dialog.getByRole("button", { name: labels.drop, exact: true }).click();
      await dialog.getByRole("button", { name: labels.confirmDrop }).click();
      await dialog.getByText((locale === "en" ? en : ar).portfolio.planState.dropped, { exact: true }).waitFor();
      expect(approvals.at(-1)).toEqual({ kind: "plan", id: 12, version: 3, stamp: "awaiting", action: "drop" });
      await dialog.getByRole("button", { name: labels.draftList, exact: true }).click();
      await picker.getByRole("button", { name: labels.flow.import.name, exact: false }).click();
      await dialog.getByLabel(labels.checkout).selectOption("shop-api");
      await dialog.getByRole("button", { name: labels.start }).click();
      await dialog.getByText(labels.prefilled, { exact: true }).click();
      expect(await dialog.getByLabel(labels.field.title.label).inputValue()).toBe("Shop");
      await dialog.getByLabel(labels.field.owner.label).fill(other);
      const rescanned = page.waitForResponse(response => response.url().endsWith("/api/workspace/wizard")
        && response.request().postDataJSON().kind === "rescan");
      await dialog.getByRole("button", { name: labels.rescan }).click();
      await rescanned;
      expect(commands.slice(-2).map(command => command.kind)).toEqual(["save", "rescan"]);
      expect(draft?.answers).toEqual({ owner: other });
      expect(commands.findLast(command => command.kind === "start")).toEqual({
        kind: "start", flow: "import", environment: "dev", project: "shop-api", stamp: "exact-fixture",
      });
      if (locale === "en") {
        for (const flow of WIZARD_FLOWS.filter(flow => flow !== "new" && flow !== "import" && flow !== "release")) {
          await dialog.getByRole("button", { name: labels.draftList, exact: true }).click();
          await picker.getByRole("button", { name: labels.flow[flow].name, exact: false }).click();
          await dialog.getByLabel(labels.checkout).selectOption("shop-api");
          await dialog.getByRole("button", { name: labels.start }).click();
          await dialog.getByLabel(labels.field.title.label).waitFor();
          expect(commands.at(-1)).toEqual({ kind: "start", flow, environment: "dev", project: "shop-api", stamp: "exact-fixture" });
        }
      }
      await dialog.getByRole("button", { name: labels.draftList, exact: true }).click();
      await picker.getByRole("button", { name: labels.flow.release.name, exact: false }).click();
      await dialog.getByLabel(labels.checkout).selectOption("shop-api");
      await dialog.getByRole("button", { name: labels.start }).click();
      const release = dialog.getByRole("region", { name: labels.releaseCandidate });
      await release.getByText(labels.releaseMissing).waitFor();
      expect(await dialog.getByLabel(labels.field.release.label).count()).toBe(0);
      for (let i = 0; i < 2; i++) await dialog.getByRole("button", { name: labels.next }).click();
      expect(await dialog.getByRole("button", { name: labels.preview }).isDisabled()).toBe(true);
      await dialog.getByRole("button", { name: labels.rescan }).click();
      await dialog.getByRole("button", { name: labels.preview }).waitFor();
      await dialog.getByRole("button", { name: labels.back, exact: true }).click();
      await dialog.getByRole("button", { name: labels.back, exact: true }).click();
      await release.getByText(candidate, { exact: true }).waitFor();
      expect(draft?.answers.release).toBeUndefined();
      await shot("wizard-release");
      denyAccess = true;
      await dialog.getByRole("button", { name: labels.rescan }).click();
      await dialog.getByRole("alert").getByText(labels.error.access).waitFor();
      expect(await dialog.getByLabel(labels.field.owner.label).count()).toBe(0);
      expect(errors).toEqual([]);
      expect(outbound).toBe(0);
      expect(fixture.workerStarts()).toBe(0);
    } finally { await context.close(); server.stop(true); fixture.stop(); }
  }, 50_000);
}
