// ADR-0115 P1b T10 (S8.5): the planted-defect proof. The fixture app's AR page shows the phone number with no LTR
// isolate (item a2). The app really starts on loopback; the tester is SCRIPTED (a fake model run that calls the real
// tester tools); the engine grades its answer. The verification must fail naming a2 only; a1 and a3 pass.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { AcceptanceItem } from "../src/engine/acceptance";
import { realAppDeps, startApp } from "../src/engine/app-under-test";
import type { RunCommandResult } from "../src/engine/run-command";
import type { RunDeps, RunHandlers, RunResult } from "../src/engine/session-runner";
import { runTester, type TesterInput } from "../src/engine/tester";
import { clearVerifyCache, createVerifySlots, realVerifyGit, verify, type VerifyDeps } from "../src/engine/verify";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import { makeProducers } from "../src/engine/verify-producers";
import { realPolicyGit, resolvePolicy } from "../src/engine/verify-policy";
import type { Order } from "../src/types";

const SERVER = resolve(import.meta.dir, "fixtures/tester-app/server.ts");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);
const sh = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
afterEach(() => clearVerifyCache());

const items: AcceptanceItem[] = [
  { id: "a1", text: "The page title reads Items in English", kind: "required-tester", surface: "ui", visible: true },
  { id: "a2", text: "On the Arabic page the phone number reads left to right (+964 770 123 4567)", kind: "required-tester", surface: "ui", visible: true },
  { id: "a3", text: "GET /api/item returns 200", kind: "required-tester", surface: "api" },
];

/** The scripted tester: it looks at the real app over HTTP (standing in for the browser), saves screenshots where
 *  Playwright would, uses the real app_request tool, and answers through the real tester_report tool. */
function scriptedTester(i: TesterInput) {
  let tools: SdkMcpToolDefinition<any>[] = [];
  const call = (name: string, args: unknown) => tools.find((t) => t.name === name)!.handler(args as never, {});
  const run = (async (_o: Order, _h: RunHandlers, _d: RunDeps) => {
    const shot = (id: string, loc: string) => { const f = `${id}-${loc}.png`; writeFileSync(join(i.captureDir, f), PNG); return f; };
    const en = await (await fetch(`${i.url}/en/`)).text();
    const ar = await (await fetch(`${i.url}/ar/`)).text();
    const titleOk = /<title>Items<\/title>/.test(en);
    const phoneIsolated = /dir="ltr"[^>]*>\+964 770 123 4567/.test(ar);
    await call("app_request", { method: "GET", path: "/api/item" });
    await call("tester_report", { items: [
      { id: "a1", result: titleOk ? "pass" : "fail", note: "title checked", locales: [
        { locale: "en", result: "pass", captures: [shot("a1", "en")], dir: "ltr" }, { locale: "ar", result: "pass", captures: [shot("a1", "ar")], dir: "rtl" }] },
      { id: "a2", result: phoneIsolated ? "pass" : "fail", note: "the phone number is not an LTR isolate; it reads mirrored", locales: [
        { locale: "en", result: "pass", captures: [shot("a2", "en")], dir: "ltr" }, { locale: "ar", result: phoneIsolated ? "pass" : "fail", captures: [shot("a2", "ar")], dir: "rtl" }] },
      { id: "a3", result: "pass", note: "200", requests: [1] },
    ] });
    return { ok: true, sessionId: "s", summary: "", costUsd: 0 } as RunResult;
  }) as never;
  return { run, neoServer: (t: SdkMcpToolDefinition<any>[]) => { tools = t; return {}; } };
}

test("S8.5 planted defect: the fixture app with a mirrored AR phone number and a scripted tester answer → result fail naming a2 only; a1 and a3 pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-planted-")) + "/proj";
  mkdirSync(join(dir, ".neo"), { recursive: true });
  sh(dir, "init", "-q", "-b", "dev"); sh(dir, "config", "user.email", "t@t"); sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, ".neo/checks.json"), JSON.stringify({
    version: 1, checks: [{ name: "unit", run: ["true"] }], ui: { locales: ["en", "ar"] },
    app: { start: [process.execPath, SERVER, "--port", "{port}"], url: "http://127.0.0.1:{port}", ready: { path: "/health", timeoutMs: 15_000 }, localeUrl: "/{locale}/" },
  }));
  writeFileSync(join(dir, "a.txt"), "a\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "init");
  const base = sh(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "page.ts"), "export const page = 1;\n");
  sh(dir, "add", "-A"); sh(dir, "commit", "-qm", "change");

  const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, worktreeRoot: mkdtempSync(join(tmpdir(), "neo-planted-wt-")), tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
  const store = mkdtempSync(join(tmpdir(), "neo-planted-store-"));
  let stored = 0;
  const git = realVerifyGit(cfg);
  const run: VerifyDeps["run"] = async () => ({ exit: 0, stdout: "", stderr: "", timedOut: false, truncated: false, durationMs: 1 }) as RunCommandResult;
  const p = resolvePolicy(dir, base, realPolicyGit, cfg);
  if (p.kind !== "ok") throw new Error(JSON.stringify(p));
  const neoCfg = { workers: {}, workerEnv: {}, verify: cfg } as never;
  const deps: VerifyDeps = {
    cfg, run, git, policyAtHead: (f, sha) => resolvePolicy(f, sha, realPolicyGit, cfg),
    producers: {
      ...makeProducers({
        git,
        evidenceStore: { putBytes: (orderId, bytes) => { const f = join(store, `${orderId}-${++stored}.png`); writeFileSync(f, bytes); return { ref: f, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }; }, put: () => ({ error: "unused" }) },
        startApp: (spec, wt, o) => startApp(spec, wt, realAppDeps, o),
        tester: (i) => { const s = scriptedTester(i); return runTester(i, { run: s.run, cfg: neoCfg, workClass: "background", playwright: { command: "playwright-mcp", args: [] }, neoServer: s.neoServer }); },
      }),
      captures: async () => ({ evidence: [] }),
    },
    record: () => 1, slot: createVerifySlots(1), now: Date.now,
  };
  const v = await verify({
    orderId: "ord-planted", project: "proj", folder: dir, repoFolder: dir, workKind: "ui", size: "quick", brief: "the items page",
    baseSha: base, frozen: { kind: "frozen", hash: p.hash, policy: p.policy }, acceptance: items, trigger: "settle",
    claim: { status: "ready", summary: "done", ran: [], changed: [], ref: null, risks: [], assumptions: [] },
  }, deps);
  expect(v.result).toBe("fail");
  expect(v.reason).toContain("a2");
  expect(v.reason).not.toContain("a1");
  const t = Object.fromEntries(v.evidence.filter((e) => e.kind === "tester").map((e) => [e.name, e.ok]));
  expect(t).toEqual({ a1: true, a2: false, a3: true });
  expect(v.acceptancePasses?.sort()).toEqual(["a1", "a3"]);
}, 30_000);
