// A scoped ten-project ledger and a real operator session. No provider, data files or remote assets.
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { createWebApp, type WebAppDeps } from "../src/frontends/web";
import { loadConfig } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { openAdminStore } from "../src/engine/admin";
import { createRegistry } from "../src/engine/registry";
import { createMeter } from "../src/engine/budget";
import { openTrustStore } from "../src/engine/trust";
import { createSessionStore } from "../src/engine/web-session";
import { fakeStart } from "./helpers/fake-start";
import type { CatalogEntry } from "../src/engine/catalog";

export const revision = (project: string) => createHash("sha256").update(project).digest("hex").slice(0, 40);

export function workspaceFixture(lang: "en" | "ar" = "en", enabled = true, companion = false, onDisk = false) {
  const root = mkdtempSync(join(tmpdir(), "neo-workspace-"));
  const folder = (name: string) => join(root, name);
  const path = onDisk ? folder("ledger.db") : ":memory:";
  const ledger = openLedger(path);
  const now = Date.now();
  const projects = ["shop-api", "shop-web", "shop-android", "shop-ios", "market-api", "market-web", "atlas", "calendar", "directory", "reports"];
  const api = "checkout";
  const issue = "shop-api";
  for (const [i, project] of projects.entries()) {
    const dir = folder(project);
    mkdirSync(dir);
    const sha = revision(project);
    ledger.recordOrder({ id: project, folder: dir, source: "neo", task: "private raw task", chatId: 1, createdAt: now - 120_000 });
    const entry: CatalogEntry = {
      v: 1, name: project, system: i < 4 ? "storefront" : i < 6 ? "market" : "studio", lifecycle: "production",
      type: project.endsWith("api") ? "service" : i === 2 || i === 3 ? "app" : "website",
      provides: !i ? [{ name: api, contract: "checkout.yaml", type: "openapi", lifecycle: "production" }] : [],
      consumes: i > 0 && i < 4 ? [api] : [], dependsOn: [],
    };
    ledger.saveCatalogVersion({ project, folder: dir, hash: sha, entry, seenAt: now - 90_000, sourceSha: sha, branch: "main" });
    ledger.acceptCatalog(project, sha, "operator", now - 80_000);
    const tests = ["Access policy", "Checkout totals", "Currency rounding", "Payment retries", "Legacy price field"];
    const failed = project === issue || i === 3;
    const id = ledger.recordVerification({
      folder: dir, project, orderId: project, headSha: sha, trigger: "settle", workKind: "feature",
      required: ["checks"], result: failed ? "fail" : "pass", reason: "private raw reason", findings: [], policyHash: "policy",
      startedAt: now - 50_000, endedAt: now - 30_000, envId: "trial",
      evidence: [...tests.map((name, index) => ({ kind: "check" as const, name, source: "engine" as const,
        ok: index !== 4 || !failed, durationMs: 35 + index * 24, excerpt: "private raw trace", cmd: ["internal-runner"] })),
        { private: true, kind: "heldout", name: "private raw evidence", ok: true, source: "engine" }],
    });
    ledger.recordOutcome(project, "done", "private raw result", now - 25_000);
    ledger.setOrderEnd(project, { verdict: failed ? "failed" : "ready", headSha: sha, verificationId: id });
    if (i > 0 && i < 4) ledger.cellPut({ api, consumer: project, consumerSha: sha, provider: issue, providerSha: revision(issue),
      policyHash: "policy", contractHash: "test", env: "dev", result: failed ? "fail" : "pass", at: now - 40_000 });
    if (i === 1 || i === 4) ledger.addTodo({ project, folder: dir, brief: "private raw task", workClass: "background", createdBy: "operator" });
  }
  const id = ledger.openDecision({
    project: issue, folder: folder(issue), orderId: issue, kind: "decision",
    question: lang === "ar" ? "كيف ندعم الإصدارات القديمة من التطبيق؟" : "How should we support older app versions?",
    options: lang === "ar" ? ["الإبقاء على الحقلين", "تأجيل التغيير"] : ["Keep both fields", "Defer the change"],
  }, now - 5_400_000);
  const cfg = { ...loadConfig(root), consoleLang: lang, workRoot: root, companyFolder: folder(issue), solo: { enabled: true } };
  const admin = openAdminStore(":memory:");
  admin.claimAdmin(555);
  const sessions = createSessionStore({ secret: randomBytes(32).toString("hex"), ttlSec: 3600 });
  const token = sessions.issue(555, Math.floor(now / 1000));
  // Answering the synthetic decision resumes its project through the normal web pipeline.
  let starts = 0;
  const start = fakeStart(() => { starts++; });
  const deps: WebAppDeps = {
    engine: { cfg, ledger, start, registry: createRegistry(), meter: createMeter({ windowBudgetUsd: 10, reservePct: 0.2 }), trust: openTrustStore(":memory:") },
    botToken: "fixture", botUsername: "fixture", sessions, admin, neoFolder: folder(issue),
    workspaceEnabled: enabled, companionEnabled: companion,
  };
  const app = createWebApp(deps);
  const request = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.fetch(new Request("https://console.invalid" + path, { headers: { cookie: "neo_session=" + token, ...headers }, method }));
  return { request, token, path, workerStarts: () => starts, deps, app, ledger, id, now, folder, stop: () => rmSync(root, { recursive: true, force: true }) };
}
