import { expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { manifestHash } from "../src/engine/deploy-manifest";
import type { DeployManifest } from "../src/engine/deploy-types";
import { revision, workspaceFixture } from "./workspace-fixture";
import type { ChangesetPlan } from "../src/engine/changeset-types";
import type { WorkspaceView } from "../src/engine/workspace";

test("workspace pages and assets require the feature flag and a current admin session", async () => {
  for (const enabled of [false, true]) {
    const f = workspaceFixture("en", enabled);
    try {
      expect((await (await f.request("/")).text()).includes('href="/workspace"')).toBe(enabled);
      if (enabled) expect(await (await f.request("/", { cookie: "neo_session=" + f.token + "; neo_lang=ar" })).text()).toContain(">مساحة العمل</a>");
      for (const path of ["/workspace", "/workspace/app.js", "/workspace/style.css", "/api/workspace"]) {
        expect((await f.request(path, { cookie: "" })).status).toBe(401);
        const stranger = f.deps.sessions.issue(991, Math.floor(f.now / 1000));
        expect((await f.request(path, { cookie: "neo_session=" + stranger })).status).toBe(403);
        const res = await f.request(path);
        expect(res.status).toBe(enabled ? 200 : 404);
        if (enabled) expect(res.headers.get("cache-control")).toContain("no-store");
      }
      expect((await f.request("/api/workspace", {}, "POST")).status).toBe(403);
      if (enabled) {
        expect((await f.request("/api/workspace", { "sec-fetch-site": "same-site" })).status).toBe(403);
        const page = await f.request("/workspace");
        expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(await page.text()).toContain(f.deps.sessions.csrf(f.token));
        const secondToken = f.deps.sessions.issue(555, Math.floor(f.now / 1000) - 1);
        const second = await (await f.request("/workspace", { cookie: "neo_session=" + secondToken + "; neo_lang=ar" })).text();
        expect(second).toContain('lang="ar" dir="rtl"');
        expect(second).toContain(f.deps.sessions.csrf(secondToken));
        expect(second).not.toContain(f.deps.sessions.csrf(f.token));
      }
    } finally { f.stop(); }
  }
});

test("latest exact revision, accepted API consumers and safe decision options are linked without private content", async () => {
  const f = workspaceFixture();
  try {
    const res = await f.request("/api/workspace");
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain("private raw");
    expect(raw).not.toContain("internal-runner");
    expect(raw).not.toContain(f.folder("shop-api"));
    const result = JSON.parse(raw);
    expect(result).toMatchObject({ version: 1, companion: false });
    expect(result.projects).toHaveLength(10);
    const api = result.projects.find((p: { name: string }) => p.name === "shop-api");
    expect(api).toMatchObject({ product: "storefront", passed: 4, failed: 1, revision: revision("shop-api"), clients: ["shop-android", "shop-ios", "shop-web"] });
    expect(api.decisions[0]).toMatchObject({ id: f.id, options: ["Keep both fields", "Defer the change"] });
    expect(api.impacts).toContainEqual(expect.objectContaining({ client: "shop-ios", api: "checkout", result: "fail" }));
    expect(api.tests).toContainEqual(expect.objectContaining({ name: "Legacy price field", ok: false }));
  } finally { f.stop(); }
});

test("the project page reads revision, decisions and recent changes for the visible projects together", async () => {
  const f = workspaceFixture();
  try {
    let fanout = 0;
    for (const key of ["lastOrderAt", "ordersInWindow", "orderFacts", "openDecisionsFor", "legsOfProject"] as const) {
      const read = f.ledger[key];
      Object.assign(f.ledger, { [key]: (...args: unknown[]) => { fanout++; return Reflect.apply(read, f.ledger, args); } });
    }
    const snapshot = async () => (await (await f.request("/api/workspace")).json()) as WorkspaceView;
    const view = await snapshot();
    expect(view.projects).toHaveLength(10);
    expect(view.projects.find(r => r.name === "shop-api")).toMatchObject({ passed: 4, failed: 1 });
    expect(fanout).toBe(0);
    const add = (name: string, id: string, source: "neo" | "customer", at: number) => {
      f.ledger.recordOrder({ id, source, folder: f.folder(name), task: "private raw task", chatId: 7, createdAt: at });
      f.ledger.recordOutcome(id, "done", "private raw result");
      f.ledger.setOrderEnd(id, { headSha: revision(id) });
    };
    add("shop-api", "tie", "neo", f.now - 120_000);
    add("shop-web", "customer", "customer", f.now);
    const next = await snapshot();
    for (const name of ["shop-api", "shop-web"]) {
      const item = next.projects.find(p => p.name === name);
      expect(item?.revision).toBeUndefined();
      expect(item?.tests).toEqual([]);
    }
    add("shop-api", "later", "neo", f.now);
    expect((await snapshot()).projects.find(p => p.name === "shop-api")?.revision).toBe(revision("later"));
  } finally { f.stop(); }
});

test("per-project decision and change limits are applied before additional visibility filters", async () => {
  const f = workspaceFixture();
  try {
    for (const project of ["shop-api", "shop-web"]) {
      for (let i = 0; i < 22; i++) f.ledger.openDecision({
        kind: "decision", project, folder: f.folder(project), orderId: project,
        question: "Choice " + i, options: ["a", "b"], ...(i === 0 ? { tainted: true } : {}),
      }, f.now + i);
      const plan: ChangesetPlan = { v: 1, title: "Work", kind: "additive", provider: project, apis: ["api"], envs: ["dev"],
        legs: [], catalog: {}, policies: {} };
      for (let i = 0; i < 6; i++) {
        f.ledger.insertChangeset({ ...plan, plan, planHash: project + "-" + i, proposedBy: "company" },
          [{ key: "a", seq: 1, project, folder: i === 4 ? f.folder("other") : f.folder(project), role: "provider", after: [] }], f.now + i);
      }
    }
    const view = await (await f.request("/api/workspace")).json() as WorkspaceView;
    for (const name of ["shop-api", "shop-web"]) {
      const row = view.projects.find(p => p.name === name)!;
      expect(row.decisions).toHaveLength(20);
      expect(row.decisions.some(d => d.question === "Choice 0")).toBe(false);
      expect(row.decisions.at(-1)?.question).toBe(name === "shop-api" ? "Choice 19" : "Choice 20");
      expect(row.changes.map(x => x.id)).toEqual(f.ledger.legsOfProject(name, 5).filter(l => l.folder === f.folder(name)).map(l => l.changesetId));
      expect(row.changes).toHaveLength(4);
    }
  } finally { f.stop(); }
});

test("never borrow evidence from another order, revision, project, private card or old contract", async () => {
  const f = workspaceFixture();
  try {
    f.ledger.setOrderEnd("shop-api", { verdict: "failed", headSha: revision("new"), verificationId: 2 });
    f.ledger.openDecision({ project: "shop-api", folder: f.folder("shop-api"), question: "private customer", kind: "decision", tainted: true });
    f.ledger.openDecision({ project: "shop-api", folder: f.folder("shop-api"), question: "password=shouldNeverAppear", kind: "decision" });
    const raw = await (await f.request("/api/workspace")).text();
    expect(raw).not.toMatch(/private customer|shouldNeverAppear/);
    const api = JSON.parse(raw).projects.find((p: { name: string }) => p.name === "shop-api");
    expect(api).toMatchObject({ revision: revision("new"), tests: [], failed: 0, passed: 0 });
    expect(api.impacts.map((i: { result: string }) => i.result)).toEqual(["unknown", "unknown", "unknown"]);
  } finally { f.stop(); }
});

test("deploy proof is tied to the manifest, pinned images, exact passing verification and selected environment", async () => {
  const f = workspaceFixture();
  try {
    const project = "shop-web";
    const sha = revision(project);
    const images = { web: "private.example/web@sha256:" + "a".repeat(64) };
    const manifest: DeployManifest = {
      v: 1, kind: "deploy", project, env: "dev", host: "internal-dev", services: ["web"], images,
      sha, migrations: [], compat: "none", backup: false, autoRollback: true, evidence: { verificationId: 2, policyHash: "policy" },
      verify: { windows: 2, windowMs: 300000, sampleMs: 30000 }, prodConfigChanged: [], firstNeoDeploy: false, reason: "fixture",
    };
    const inserted = f.ledger.insertProposal({
      manifest, manifestHash: manifestHash(manifest), project, folder: f.folder(project), env: "dev", host: manifest.host,
      kind: "deploy", proposalKey: "fixture", sha, digests: images, migrationCompat: "none", breakGlass: false,
      proposedBy: "operator", policyHash: "policy", evidenceId: 2,
    }, f.now);
    if (!("row" in inserted)) throw Error("expected new proposal");
    const read = async (env = "dev") => {
      const raw = await (await f.request("/api/workspace?environment=" + env)).text();
      expect(raw).not.toMatch(/private.example|internal-dev/);
      return JSON.parse(raw).projects.find((p: { name: string }) => p.name === project).deploy;
    };
    expect(await read()).toMatchObject({ pinned: true, verificationId: 2, sameRevision: true });
    expect(await read("staging")).toBeUndefined();
    f.ledger.transitionDeploy(inserted.row.id, ["checking"], "proposed", { evidenceId: 1, digests: { web: "mutable" } }, f.now + 1);
    expect(await read()).toEqual(expect.objectContaining({ pinned: false }));
    expect((await read()).verificationId).toBeUndefined();
    f.ledger.transitionDeploy(inserted.row.id, ["proposed"], "approved", { manifestHash: "changed" }, f.now + 2);
    expect(await read()).toBeUndefined();
  } finally { f.stop(); }
});

test("equally named checkouts cannot share service reports, decisions or companion eligibility", async () => {
  const f = workspaceFixture();
  try {
    f.ledger.recordOrder({ id: "other", folder: f.folder("other/shop-api"), source: "neo", task: "private", chatId: 1, createdAt: f.now });
    const { projects, graph } = await (await f.request("/api/workspace")).json();
    expect(projects.map((p: { name: string }) => p.name)).not.toContain("shop-api");
    expect(graph).toBe("invalid");
  } finally { f.stop(); }
});

test("static scripts and styles transfer fewer bytes with gzip, without compressing private pages", async () => {
  const f = workspaceFixture("en", true);
  try {
    const headers = { "accept-encoding": "br;q=0, gzip, deflate" };
    for (const path of ["/workspace/app.js", "/app.js", "/workspace/style.css", "/console.css"]) {
      const plain = await (await f.request(path)).bytes();
      const res = await f.request(path, headers);
      expect(res.headers.get("content-type")).toContain(path.endsWith(".css") ? "text/css" : "text/javascript");
      if (path.startsWith("/workspace/")) expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(res.headers.get("content-encoding")).toBe("gzip");
      const encoded = await res.bytes();
      expect(encoded.length).toBeLessThan(plain.length / 2);
      expect(Buffer.from(Bun.gunzipSync(encoded)).equals(Buffer.from(plain))).toBe(true);
      expect((await f.request(path, { "accept-encoding": "br;q=0, gzip;q=0" })).headers.has("content-encoding")).toBe(false);
      if (path.endsWith(".js")) {
        const brotli = await f.request(path, { "accept-encoding": "br, gzip;q=0" });
        expect(brotli.headers.get("content-encoding")).toBe("br");
        expect(brotliDecompressSync(await brotli.bytes()).equals(Buffer.from(plain))).toBe(true);
        if (path.startsWith("/workspace/")) expect(brotli.headers.get("cache-control")).toBe("private, no-store");
      }
      expect((await f.request(path, { ...headers, cookie:"" })).status).toBe(401);
    }
    for (const path of ["/workspace", "/", "/api/workspace"]) expect((await f.request(path, headers)).headers.has("content-encoding")).toBe(false);
  } finally { f.stop(); }
});
