import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { chromium, type Page } from "playwright-core";
import { launchTestBrowser } from "../../browser-process";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { NeoConfig } from "../../../src/config";
import { acceptanceDigest, mergeProposal, operatorCriteria, type AcceptanceItem } from "../../../src/engine/acceptance";
import { realAppDeps, startApp } from "../../../src/engine/app-under-test";
import type { Ledger, TodoRow } from "../../../src/engine/ledger";
import { classifierFor, classifyRun } from "../../../src/engine/reproduce";
import { reviewChange, reviewToolDef, type Deficiency } from "../../../src/engine/review";
import { runCommand, runCommandBaseEnv } from "../../../src/engine/run-command";
import type { RunResult } from "../../../src/engine/session-runner";
import { runTester } from "../../../src/engine/tester";
import type { Claim } from "../../../src/engine/verdict";
import { realVerifyGit, type VerifyInput } from "../../../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../../../src/engine/verify-cfg";
import { createVerifyHub } from "../../../src/engine/verify-hub";
import { readPortfolio, storedPortfolioAssignment } from "../../../src/engine/workspace-portfolio";
import { portfolioAdmission } from "../../../src/engine/workspace-portfolio-view";
import { wizardPlanAdmission, wizardTodoAdmission } from "../../../src/engine/workspace-wizard-admission";
import { readWizard, storedWizardPlan } from "../../../src/engine/workspace-wizard-store";
import type { PortfolioTask } from "../../../src/engine/workspace-portfolio-types";

const API = "/api/quote?units=5";
export const DELIVERY_CRITERIA = [
  "A quote for five units returns two boxes in the API and displays two boxes on the quote page.",
] as const;
const TEST = "tests/quote.test.ts";
const SERVICE = "quote.ts";
const command = ["bun", "--no-env-file", "test"];
const app = {
  start: ["bun", "--no-env-file", "run", "server.ts", "{port}"], url: "http://127.0.0.1:{port}",
  ready: { path: "/health", timeoutMs: 5_000 }, localeUrl: "/{locale}/",
};
const reproduce = {
  run: [...command, "{files}"], failExit: [1], assertionPatterns: ["Expected: 2[\\s\\S]*Received: 1"],
};

type Inputs = { root: string; project: string; folder: string; ledger: Ledger };
type Fixture = Inputs & { base: string; policyHash: string; cfg: VerifyCfg };
type RepairIdentity = { task: Pick<PortfolioTask, "id" | "workKind" | "criteria">; todoId: number; orderId: string; planId?: number };
type Observation = { head: string; status: number; boxes: number; page: string; passed: boolean; at: number; captureSha256: string };
const brokenObservations = new WeakMap<Observation, { project: string; folder: string; path: string; size: number }>();
type Candidate = {
  todoId: number; orderId: string; base: string; head: string; acceptanceDigest: string; policyHash: string;
  red: { classification: string; exit: number | null; command: string[]; sha256: string; at: number }; dev: Observation;
};
type ProbeOptions = { trigger?: "settle" | "reverify"; omitCapture?: string };

const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const config = (f: Fixture): NeoConfig => ({ workers: {}, workerEnv: {}, verify: f.cfg }) as NeoConfig;
const helperDone = (sessionId: string): RunResult => ({ ok: true, sessionId, summary: "", costUsd: 0 });
const forbiddenRun = async (): Promise<RunResult> => { throw new Error("The fixture cannot start a real SDK run"); };
const template = (file: string) => readFileSync(join(import.meta.dir, "app", file));
const expectedPage = (locale: string) => locale === "ar" ? "2 صندوقان" : "2 boxes";

export function fixtureGit(folder: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-C", folder, ...args], {
    env: { ...runCommandBaseEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  if (!result.success) throw new Error(result.stderr.toString());
  const output = result.stdout.toString();
  return args.includes("-z") ? output : output.trim();
}
const git = fixtureGit;

export function seed(input: Inputs): Fixture {
  const path = relative(input.root, input.folder);
  if (!path || path.startsWith("..") || path !== input.project) throw new Error("The fixture folder must be a named child of its isolated root");
  mkdirSync(input.folder); // refuse to replace any existing project
  mkdirSync(join(input.folder, ".neo"));
  mkdirSync(join(input.folder, "tests"));
  git(input.folder, "init", "-qb", "dev");
  git(input.folder, "config", "user.email", "fixture@localhost");
  git(input.folder, "config", "user.name", "Delivery fixture");
  writeFileSync(join(input.folder, "package.json"), JSON.stringify({ name: input.project, private: true, type: "module" }));
  writeFileSync(join(input.folder, ".neo/checks.json"), JSON.stringify({
    version: 1, checks: [{ name: "quote-tests", run: [...command, "./tests"] }],
    paths: { tests: ["tests/**"], docs: ["docs/**", "plans/**"] }, ui: { locales: ["en", "ar"] },
    reproduce, app,
  }));
  writeFileSync(join(input.folder, "server.ts"), template("server.ts.txt"));
  writeFileSync(join(input.folder, SERVICE), "export const quote = (units: number) => Math.floor(units / 4);\n");
  writeFileSync(join(input.folder, "tests/full-box.test.ts"), template("full-box.ts.txt"));
  git(input.folder, "add", "--all");
  git(input.folder, "commit", "-qm", "Seed parcel quote app with a partial-box defect");
  const cfg: VerifyCfg = {
    ...DEFAULT_VERIFY_CFG, mode: "enforce", evidenceDir: join(input.root, "evidence"), worktreeRoot: join(input.root, "worktrees"),
    heldOut: { root: join(input.root, "heldout") }, securitySignals: { ...DEFAULT_VERIFY_CFG.securitySignals, enabled: false },
    bug: { ...DEFAULT_VERIFY_CFG.bug, enabled: true },
    tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true, kinds: ["bug"], appStartTimeoutMs: 5_000 },
    acceptance: { ...DEFAULT_VERIFY_CFG.acceptance, workerItems: true, minSize: "standard" },
  };
  const fixture = { ...input, cfg, base: git(input.folder, "rev-parse", "HEAD"), policyHash: "" };
  const hub = hubFor(fixture);
  const draft = hub.freeze(fixture.folder, fixture.base, fixture.project);
  if (draft.kind !== "none" || draft.why !== "unaccepted" || !draft.resolvedHash) throw new Error(JSON.stringify(draft));
  fixture.policyHash = draft.resolvedHash;
  fixture.ledger.acceptPolicy(fixture.folder, fixture.policyHash, "operator", Date.now());
  frozenFor(fixture);
  return fixture;
}

function frozenFor(f: Fixture) {
  const frozen = hubFor(f).freezeHash(f.folder, f.policyHash, f.project);
  if (frozen.kind !== "frozen" || !frozen.policy.app || !frozen.policy.reproduce) throw new Error("Fixture policy was not frozen");
  return frozen;
}

async function withApp<T>(folder: string, run: (url: string) => Promise<T>): Promise<T> {
  const started = await startApp(app, folder, realAppDeps);
  if (!started.ok) throw new Error(started.reason + " " + started.log);
  try { return await run(started.url); }
  finally { await started.stop(); }
}

async function readApi(url: string, units = 5) {
  const response = await fetch(url + "/api/quote?units=" + units, { signal: AbortSignal.timeout(4_000), redirect: "error" });
  const result = await response.json() as { boxes?: number };
  if (typeof result.boxes !== "number") throw new Error("The quote response is missing a numeric box count");
  return { status: response.status, boxes: result.boxes };
}

async function usingBrowser<T>(url: string, run: (page: Page) => Promise<T>): Promise<T> {
  const browser = await launchTestBrowser({ timeout: 10_000 });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    return await run(await context.newPage());
  } finally { await browser.close(); }
}

async function readPage(page: Page, url: string, locale: string, capture?: string) {
  const quote = page.locator("#quote");
  page.setDefaultTimeout(4_000);
  await page.goto(url + "/" + locale + "/");
  await page.locator("#quote:not(:text-is('Loading'))").waitFor();
  const text = await quote.innerText();
  const dir = await page.locator("html").getAttribute("dir");
  const pixels = capture === undefined ? undefined : await quote.screenshot({ path: capture, animations: "disabled" });
  return { text, dir, ...(pixels ? { sha256: hash(pixels) } : {}) };
}

async function observe(f: Fixture, head: string, label: string): Promise<Observation> {
  return withApp(f.folder, async url => {
    const api = await readApi(url);
    const page = await usingBrowser(url, tab => readPage(tab, url, "en", join(f.root, label + ".png")));
    return { head, ...api, page: page.text, at: Date.now(), captureSha256: page.sha256!,
      passed: api.status === 200 && api.boxes === 2 && page.text === expectedPage("en") };
  });
}

export async function observeBroken(f: Fixture): Promise<Observation> {
  const clean = () => git(f.folder, "rev-parse", "HEAD") === f.base && !git(f.folder, "status", "--porcelain");
  if (!clean()) throw new Error("Expected the clean seeded base");
  const name = "broken-" + crypto.randomUUID();
  const observed = await observe(f, f.base, name);
  if (!clean() || observed.passed || observed.status !== 200 || observed.boxes !== 1 || observed.page !== "1 box") {
    throw new Error("The original bug was not reproduced in the clean seeded app");
  }
  const path = join(f.root, name + ".png");
  brokenObservations.set(observed, { project: f.project, folder: f.folder, path, size: statSync(path).size });
  return Object.freeze(observed);
}

/** A fresh API and browser observation of the exact clean candidate for the operations fixture. */
export async function observeCandidate(f: Fixture, head: string): Promise<Observation> {
  const clean = () => /^[a-f0-9]{40}$/.test(head) && git(f.folder, "rev-parse", "HEAD") === head &&
    !git(f.folder, "status", "--porcelain");
  if (!clean()) throw new Error("Expected the clean candidate revision");
  const observation = await observe(f, head, `candidate-${crypto.randomUUID()}`);
  if (!clean()) throw new Error("Candidate changed during observation");
  return observation;
}

/** Package a committed fixture tree and observe that exact archive in an isolated directory. */
export function packageCandidate(f: Fixture, head: string) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("Expected an exact fixture revision");
  const out = Bun.spawnSync(["git", "-C", f.folder, "archive", "--format=tar", head], {
    env: { ...runCommandBaseEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (!out.success || !out.stdout.length) throw new Error("Could not package the exact fixture revision");
  const archive = out.stdout;
  return {
    imageDigest: "sha256:" + hash(archive),
    async observe() {
      const folder = mkdtempSync(join(f.root, "artifact-"));
      try {
        const unpacked = Bun.spawnSync(["tar", "-xf", "-", "-C", folder], {
          stdin: archive, stdout: "pipe", stderr: "pipe", timeout: 10_000, env: runCommandBaseEnv(),
        });
        if (!unpacked.success) throw new Error("Could not unpack the fixture package");
        return await observe({ ...f, folder }, head, "artifact-" + crypto.randomUUID());
      } finally { rmSync(folder, { recursive: true, force: true }); }
    },
  };
}

function hubFor(f: Fixture, options: ProbeOptions = {}) {
  return createVerifyHub({
    ledger: f.ledger, cfg: () => config(f), neoFolder: f.root, now: Date.now,
    run: runCommand, runOrder: forbiddenRun,
    startApp: (spec, cwd, runOpts) => startApp(spec, cwd, realAppDeps, runOpts),
    playwright: { command: "playwright", args: [] },
    runTester: (input, deps) => {
      let tools: SdkMcpToolDefinition<any>[];
      return runTester(input, {
        ...deps,
        neoServer: supplied => { tools = supplied; return {}; },
        run: async () => {
          const call = (name: string, args: unknown) => tools.find(tool => tool.name === name)!.handler(args as never, {});
          const response = await call("app_request", { method: "GET", path: API });
          const block = response.content[0];
          const text = block?.type === "text" ? block.text : "";
          const [header, data = "null"] = text.split("\n", 2);
          const apiOk = header === "request 1: GET " + API + " → 200" && JSON.parse(data)?.boxes === 2;
          const locales = await usingBrowser(input.url, async page => {
            const result = [];
            for (const locale of input.locales) {
              const file = "quote-" + locale + ".png";
              const shown = await readPage(page, input.url, locale, options.omitCapture === locale ? undefined : join(input.captureDir, file));
              const dirOk = shown.dir === (locale === "ar" ? "rtl" : "ltr");
              result.push({ locale, dir: shown.dir, result: dirOk && shown.text === expectedPage(locale) ? "pass" : "fail", captures: [file] });
            }
            return result;
          });
          const result = await call("tester_report", { items: input.items.map(item => item.surface === "api"
            ? { id: item.id, result: apiOk ? "pass" : "fail", requests: [1], note: text }
            : { id: item.id, result: locales.every(locale => locale.result === "pass") ? "pass" : "fail",
              locales, note: "Read the quote in each locale" }) });
          if (result.isError) throw new Error("Fixture tester report rejected");
          return helperDone("delivery-tester");
        },
      });
    },
    review: (input, deps) => {
      let tool: ReturnType<typeof reviewToolDef>;
      return reviewChange(input, {
        ...deps, server: onReview => { tool = reviewToolDef(onReview); return {}; },
        run: async () => {
          const deficiencies: Deficiency[] = [];
          if (input.findings.some(finding => finding.rule === "policy_changed")) {
            deficiencies.push({ severity: "blocker", text: "The candidate changes the accepted check policy." });
          }
          if (!input.diff.includes("+++ b/quote.ts") || !input.diff.includes("+++ b/" + TEST) ||
              !input.evidence.some(e => e.kind === "reproduction" && e.name === "reproduced" && e.ok)) {
            deficiencies.push({ severity: "major", text: "The service fix or its independently reproduced regression is missing." });
          }
          await withApp(input.worktree, async url => {
            for (const [units, expected] of [[0, 0], [1, 1], [4, 1], [5, 2], [8, 2], [9, 3]]) {
              const result = await readApi(url, units);
              if (result.status !== 200 || result.boxes !== expected) {
                deficiencies.push({ severity: "blocker", text: `The observed quote for ${units} units was ${result.boxes}, expected ${expected}.` });
              }
            }
          });
          await tool.handler({ deficiencies }, {});
          return helperDone("delivery-review");
        },
      });
    },
  });
}

function admittedRepairTask(f: Fixture, todo: TodoRow, planId: number | undefined) {
  if (planId === undefined) {
    const assignment = storedPortfolioAssignment(f.ledger, todo.id);
    if (!assignment || assignment.project !== f.project || assignment.folder !== f.folder ||
        f.ledger.todoPaused(f.folder) || portfolioAdmission(f.ledger, todo, f.root, Date.now()) !== "current") return;
    return {
      task: readPortfolio(f.ledger, assignment).roadmap.tasks.find(item => item.id === assignment.taskId),
      files: new Set<string>(),
    };
  }
  const plan = f.ledger.planById(planId);
  const receipt = storedWizardPlan(f.ledger, planId);
  if (!plan || !receipt || wizardTodoAdmission(f.ledger, todo, f.root) !== "current") return;
  const admitted = wizardPlanAdmission(f.ledger, plan, f.root);
  const preview = readWizard(f.ledger, receipt.id)?.preview;
  if (!admitted || !preview) return;
  return { task: admitted.task, files: new Set(preview.artifacts.filter(a => a.action !== "keep").map(a => a.path)) };
}

function currentObservation(f: Fixture, broken: Observation) {
  const receipt = brokenObservations.get(broken);
  if (!receipt || receipt.folder !== f.folder || receipt.project !== f.project || broken.head !== f.base) return false;
  try {
    return statSync(receipt.path).size === receipt.size && hash(readFileSync(receipt.path)) === broken.captureSha256;
  } catch { return false; }
}

export async function repair(f: Fixture, identity: RepairIdentity, broken: Observation): Promise<Candidate> {
  const { task, orderId, todoId, planId } = identity;
  const additional: AcceptanceItem[] = [
    { id: "", origin: "worker", kind: "required-tester", surface: "ui", visible: true,
      text: "The quote page displays two boxes for five units in both locales." },
    { id: "", origin: "worker", kind: "required-tester", surface: "api", text: "GET /api/quote?units=5 reports two boxes." },
  ];
  const frozen = frozenFor(f);
  const proposed = f.ledger.transaction(() => {
    const stale = () => new Error("Fixture repair identity or observed base is stale");
    const todo = f.ledger.todoById(todoId);
    if (!todo || todo.project !== f.project || todo.folder !== f.folder || todo.planId !== planId ||
        todo.workKind !== "bug" || task.workKind !== "bug" || Object.keys(todo.passes).length > 0 ||
        !task.criteria.includes(DELIVERY_CRITERIA[0]) || !currentObservation(f, broken) ||
        f.ledger.acceptedPolicy(f.folder)?.hash !== f.policyHash || git(f.folder, "rev-parse", "HEAD") !== f.base) throw stale();
    const admitted = admittedRepairTask(f, todo, planId);
    if (!admitted?.task || admitted.task.id !== task.id || admitted.task.workKind !== task.workKind ||
        JSON.stringify(admitted.task.criteria) !== JSON.stringify(task.criteria) ||
        acceptanceDigest(todo.acceptance) !== acceptanceDigest(operatorCriteria(admitted.task.criteria))) throw stale();
    const changed = [
      ...git(f.folder, "diff", "--name-only", "-z", "HEAD", "--").split("\0"),
      ...git(f.folder, "ls-files", "--others", "--exclude-standard", "-z").split("\0"),
    ];
    if (changed.some(path => path && !admitted.files.has(path))) throw stale();
    const linkedOrder = f.ledger.orderById(orderId);
    if (linkedOrder) {
      const facts = f.ledger.orderFacts(orderId);
      if (todo.status !== "running" || todo.orderId !== orderId || linkedOrder.folder !== f.folder ||
          linkedOrder.source !== "neo" || facts.todoId !== todoId || facts.workKind !== "bug" ||
          facts.baseSha !== f.base || facts.policyHash !== f.policyHash || facts.verifyMode !== "enforce" ||
          f.ledger.getOutcome(orderId)) throw stale();
    } else if (todo.status !== "queued" || todo.orderId !== undefined) throw stale();
    const items = mergeProposal(todo.acceptance, additional, { codeEdited: false, maxItems: 10, now: Date.now() });
    if (!items.ok) throw new Error(items.problems.join("; "));
    if (!linkedOrder) {
      f.ledger.recordOrder({ id: orderId, source: "neo", folder: f.folder, task: todo.brief, chatId: 1, createdAt: Date.now() });
      f.ledger.setOrderStart(orderId, { todoId, workKind: "bug", baseSha: f.base, policyHash: f.policyHash, verifyMode: "enforce" });
    }
    f.ledger.updateTodo(todoId, { status: "running", orderId, acceptance: items.items });
    return items;
  });

  const runner = [...command, "./" + TEST];
  writeFileSync(join(f.folder, TEST), template("quote-test.ts.txt"));
  const red = await runCommand(runner, { cwd: f.folder, timeoutMs: 5_000 });
  const output = red.stdout + red.stderr;
  const classification = classifyRun({ exit: red.exit, timedOut: red.timedOut, output }, classifierFor(frozen.policy.reproduce!, f.cfg.bug));
  if (classification !== "assertion_failure") throw new Error("The regression did not fail as an assertion: " + output);
  const redReceipt = { classification, exit: red.exit, command: runner, sha256: hash(output), at: Date.now() };
  const hub = hubFor(f);
  hub.recordCause({
    orderId, todoId, project: f.project, folder: f.folder, kind: "suspected", file: SERVICE, line: 1, headSha: f.base,
    body: {
      status: "suspected", file: SERVICE, line: 1, condition: "The requested units leave a partial box",
      firstWrongState: "The quote calculates fewer boxes than needed", whyUpstream: "Both the API and page display the quote calculation",
      observations: [{ kind: "repro", ref: API, excerpt: `HTTP ${broken.status} returned ${broken.boxes} box and browser read "${broken.page}"` },
        { kind: "test", ref: TEST, excerpt: "Expected 2, received 1 from the quote calculation" }],
      distinguishingExperiment: "Add the new regression to the base and verify it after fixing the upstream calculation.",
      rejected: ["A display-only bug would leave the API response correct."],
    },
  });
  f.ledger.recordEvent("bug_flow", { orderId, folder: f.folder, data: { project: f.project } });
  writeFileSync(join(f.folder, SERVICE), "export const quote = (units: number) => Math.ceil(units / 4);\n");
  git(f.folder, "add", "--all"); // a caller's approved wizard artifacts belong to this same candidate
  git(f.folder, "commit", "-qm", "Include partial boxes in the parcel quote");
  const head = git(f.folder, "rev-parse", "HEAD");
  const dev = await observe(f, head, "repaired-dev-" + f.project);
  if (!dev.passed) throw new Error("The restarted development app still exhibits the defect");
  const claim: Claim = { status: "ready", summary: task.id, ran: [], changed: [SERVICE, TEST], ref: { commit: head }, risks: [], assumptions: [] };
  hub.recordClaim(orderId, f.folder, claim, Date.now());
  return { todoId, orderId, base: f.base, head, policyHash: f.policyHash, acceptanceDigest: acceptanceDigest(proposed.items), red: redReceipt, dev };
}

export async function independentlyProbe(f: Fixture, candidate: Candidate, options: ProbeOptions = {}) {
  const todo = f.ledger.todoById(candidate.todoId);
  const claim = f.ledger.latestClaim(candidate.orderId);
  const checkedHead = await realVerifyGit(f.cfg).head(f.folder);
  if (!todo || todo.orderId !== candidate.orderId || todo.project !== f.project || todo.folder !== f.folder ||
      candidate.base !== f.base || candidate.policyHash !== f.policyHash || candidate.acceptanceDigest !== acceptanceDigest(todo.acceptance) ||
      checkedHead !== candidate.head || claim?.ref?.commit !== candidate.head) throw new Error("Candidate does not match the recorded repair");
  const input: VerifyInput = {
    orderId: candidate.orderId, todoId: todo.id, project: f.project, folder: f.folder, repoFolder: f.folder,
    workKind: todo.workKind, size: todo.size, brief: todo.brief, bug: true, tester: true,
    doneContract: { required: true, agreed: todo.acceptance.filter(i => i.kind === "required-human" && i.phase !== "late").length },
    claim, baseSha: candidate.base, endHead: candidate.head, frozen: frozenFor(f), acceptance: todo.acceptance,
    trigger: options.trigger ?? "reverify",
  };
  const v = await hubFor(f, options).verify(input);
  if (v.id === undefined) throw new Error("Independent verification did not persist its evidence");
  const checks = v.evidence.filter(e => e.kind === "check").map(e => {
    // Bun may run files in a different order and adds elapsed time to each result.
    const assertions = e.excerpt?.split("\n").flatMap(line => {
      const match = /^\((pass|fail)\) (.*?)\s*(?:\[.*?\])?$/.exec(line.trim());
      return match ? [[match[1], match[2]]] : [];
    }).sort();
    return { name: e.name, sha256: hash(JSON.stringify([e.cmd, e.exit, e.ok, assertions])) };
  });
  const captures = v.evidence.filter(e => e.kind === "capture" && e.ref).map(e => ({
    name: e.name, sha256: hash(readFileSync(e.ref!)),
  }));
  return {
    result: v.result, verificationId: v.id, base: candidate.base, head: v.headSha,
    policyHash: v.policyHash, acceptanceDigest: v.acceptanceDigest, startedAt: v.startedAt, endedAt: v.endedAt, checks, captures,
  };
}
