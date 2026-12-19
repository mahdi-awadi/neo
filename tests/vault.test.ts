import { expect, test } from "bun:test";
import { writeFileSync, readFileSync, mkdtempSync, readdirSync, rmSync, statSync, chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openLedger } from "../src/engine/ledger";
import { recordQueuePhase } from "../src/engine/queue-timing";
import { vault, queueHealth, queueTimings } from "../tools/ops/vault";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "neo-vault-"));
  const path = (name: string) => join(root, name);
  const source = path("fixture.db"), key = path("key"), bundle = path("bundle"), copy = path("restored.db");
  const ledger = openLedger(source);
  const task = ledger.addTodo({ project: "P01", folder: "/fixture", brief: "sensitive marker", createdBy: "operator", workClass: "interactive" }, 10);
  return { root, path, key, source, ledger, task, bundle, copy, scope: "solo.dev", stop: () => rmSync(root, { recursive: true, force: true }) };
}

test("an authenticated dev snapshot restores on a second process with a private key and never overwrites", async () => {
  const f = setup();
  try {
    const { key, source, bundle, copy, scope } = f;
    await vault(["keygen",key]);
    const report = await vault(["seal",scope,key,source,bundle]);
    expect(report).toMatchObject({ ok: true, verified: true });
    for (const file of [bundle,key]) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(bundle).includes("sensitive marker")).toBe(false);
    expect(JSON.stringify(report)).not.toContain(f.root);
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir,"../tools/ops/vault.ts"), "restore",scope,key,bundle,copy], { timeout: 15000 });
    expect(proc.exitCode).toBe(0);
    expect(openLedger(copy, { readonly: true }).todoById(f.task.id)?.brief).toBe("sensitive marker");
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    for (const bad of [["keygen",key],["seal",scope,key,source,bundle],["restore",scope,key,bundle,source],["restore",scope,key,bundle,copy]]) {
      await expect(vault(bad)).rejects.toThrow();
    }
  } finally { f.stop(); }
}, 30000);

test("detects wrong scope, tampering, bad keys, unsafe destinations and stale SQLite sidecars", async () => {
  const f = setup();
  try {
    const { key, source, bundle, copy, scope, path } = f;
    await vault(["keygen",key]);
    await vault(["keygen",path("other")]);
    await vault(["seal",scope,key,source,bundle]);
    const restore = (k = key, s = scope) => vault(["restore",s,k,bundle,copy]);
    await expect(restore(key,"solo.prod")).rejects.toThrow();
    await expect(restore(path("other"))).rejects.toThrow();
    symlinkSync(key,path("alias"));
    await expect(restore(path("alias"))).rejects.toThrow();
    chmodSync(key,0o644);
    await expect(restore()).rejects.toThrow();
    chmodSync(key,0o600);
    writeFileSync(copy+"-wal","stale");
    await expect(restore()).rejects.toThrow();
    rmSync(copy+"-wal");
    const bytes = readFileSync(bundle);
    writeFileSync(bundle, bytes.subarray(0, -1));
    await expect(restore()).rejects.toThrow();
    expect(readdirSync(f.root)).not.toContain("restored.db");
    for (const at of [0,8,22,bytes.length-1]) {
      const altered = Buffer.from(bytes);
      altered[at] ^= 1;
      writeFileSync(bundle,altered);
      await expect(restore()).rejects.toThrow();
    }
    expect(readdirSync(f.root).some(p => p.startsWith(".neo-") || p.startsWith("restored"))).toBe(false);
  } finally { f.stop(); }
});

test("queue health reports only counts and ages, with bounded thresholds and a clear owner", () => {
  const f = setup();
  try {
    const summary = queueHealth(f.source, { now: 1000, maxQueued: 0, maxAgeMs: 900 });
    expect(summary).toMatchObject({ owner: "operator", queued: 1, oldestMs: 990, alerts: ["depth","wait"] });
    expect(JSON.stringify(summary)).not.toMatch(/sensitive|P01|fixture/);
    expect(() => queueHealth(f.source, { now: 1000, maxQueued: NaN, maxAgeMs: 1 })).toThrow();
  } finally { f.stop(); }
});

test("unrelated SQLite files are refused and archive storage sees no plaintext staging files", async () => {
  const f = setup();
  try {
    const { Database } = await import("bun:sqlite");
    const { watch, mkdirSync } = await import("node:fs");
    const other = f.path("other.db");
    const db = new Database(other, { create:true });
    db.run("CREATE TABLE unrelated (v TEXT)");
    db.close();
    await vault(["keygen", f.key]);
    await expect(vault(["seal",f.scope,f.key,other,f.bundle])).rejects.toThrow();
    const dir = f.path("sync");
    mkdirSync(dir, { mode: 0o700 });
    const observed = new Set<string>();
    const watcher = watch(dir, { recursive:true }, (_event, file) => { if (file) observed.add(file.toString()); });
    try {
      await vault(["seal",f.scope,f.key,f.source,join(dir,"out")]);
      expect([...observed].some(path => /snapshot|restored/.test(path))).toBe(false);
    } finally { watcher.close(); }
  } finally { f.stop(); }
});

test("global depth and oldest age require no todo body fetch, sort or sample truncation", async () => {
  const { queueReport } = await import("../src/engine/queue-health");
  const f = setup();
  try {
    f.ledger.addTodo({ project:"P02", folder:"/fixture/P02", brief:"private", createdBy:"operator", workClass:"interactive" }, 1);
    const safe = new Proxy(f.ledger, {get(target,key) {
      if (key === "listTodos") throw Error("materialized task text");
      return Reflect.get(target,key);
    }});
    expect(queueReport(safe, {now:100, maxQueued:1, maxAgeMs:99})).toEqual({
      owner:"operator", queued:2, oldestMs:99, alerts:["depth"],
    });
    expect(queueReport(openLedger(":memory:"),{now:101,maxQueued:0,maxAgeMs:0})).toEqual({
      owner:"operator", queued:0, oldestMs:0, alerts:[],
    });
  } finally {f.stop();}
});

test("timing reports only aggregates for retained, consistent queue checkpoints", () => {
  const f = setup();
  try {
    expect(queueTimings(f.source)).toMatchObject({ missing: 1, total: 0, verified: 0, verifiedMs: null });
    const add = () => f.ledger.addTodo({ project: "P01", folder: "/fixture", brief: "secret", createdBy: "operator", workClass: "interactive" }, 10).id;
    const good = f.task.id;
    recordQueuePhase(f.ledger, good, "queued", 10);
    recordQueuePhase(f.ledger, good, ["eligible", "claimed", "started"], 20);
    recordQueuePhase(f.ledger, good, "held", 35);
    recordQueuePhase(f.ledger, good, "resumed", 45);
    recordQueuePhase(f.ledger, good, "verifying", 50);
    recordQueuePhase(f.ledger, good, "verified", 80);
    f.ledger.updateTodo(good, { status: "done", endedAt: 80 });
    recordQueuePhase(f.ledger, add(), "queued", 10);
    const bad = add();
    const snapshot = f.ledger.getMeta("queue-timing:v1:" + good)!.value as object;
    f.ledger.setMeta("queue-timing:v1:" + bad, { ...snapshot, todoId: bad, engineMs: 999 }, 80);
    f.ledger.updateTodo(bad, { status: "done" });
    const stale = add();
    f.ledger.setMeta("queue-timing:v1:" + stale, { ...snapshot, todoId: stale }, 80);
    const report = queueTimings(f.source);
    expect(report).toEqual({ missing: 0, invalid: 2, total: 2, unstarted: 1, started: 1, verified: 1,
      p50Ms: 70, p95Ms: 70, p99Ms: 70,
      verifiedMs: { engineMs: 10, providerMs: 20, operatorMs: 10, retryMs: 0, verifyMs: 30 } });
    expect(JSON.stringify(report)).not.toMatch(/secret|sensitive|P01|fixture/);
    symlinkSync(f.source, f.path("alias"));
    expect(() => queueTimings(f.path("alias"))).toThrow();
  } finally { f.stop(); }
});

test("the optional ledger disk limit alerts on low space without exposing the path", () => {
  const f = setup();
  try {
    const limits = { now: 1000, maxQueued: 1, maxAgeMs: 1000 };
    const normal = queueHealth(f.source, { ...limits, minFreeMiB: 0 });
    expect(normal.alerts).toEqual([]);
    expect(normal).toHaveProperty("freeMiB", expect.any(Number));
    const low = queueHealth(f.source, { ...limits, maxQueued: 0, minFreeMiB: Number.MAX_SAFE_INTEGER });
    expect(low.alerts).toEqual(["depth", "disk"]);
    expect(JSON.stringify(low)).not.toContain(f.root);
    expect(() => queueHealth(f.source, { ...limits, minFreeMiB: -1 })).toThrow();
    expect(queueHealth(f.source, limits)).not.toHaveProperty("freeMiB");
  } finally { f.stop(); }
});

test("an independently saved digest distinguishes two valid archives of the same ledger and scope", async () => {
  const f = setup();
  try {
    const { key, source, bundle, copy, scope } = f;
    await vault(["keygen", key]);
    const first = await vault(["seal", scope, key, source, bundle]);
    const digest = new Bun.CryptoHasher("sha256").update(readFileSync(bundle)).digest("hex");
    expect(first).toMatchObject({ archiveSha256: digest });
    const newer = f.path("second");
    f.ledger.addTodo({ project:"P02", folder:"/fixture", brief:"later", createdBy:"operator", workClass:"interactive" });
    await vault(["seal", scope, key, source, newer]);
    const files = readdirSync(f.root).sort();
    const verifyCli = (path: string) => Bun.spawnSync([process.execPath, "--no-env-file",
      join(import.meta.dir, "../tools/ops/vault.ts"), "verify", scope, key, path, digest], { timeout: 15000 });
    const good = verifyCli(bundle);
    expect(good.exitCode).toBe(0);
    expect(JSON.parse(good.stdout.toString())).toMatchObject({ published:false, archiveSha256:digest });
    const wrongArchive = verifyCli(newer);
    expect(wrongArchive.exitCode).toBe(2);
    expect(wrongArchive.stdout.length).toBe(0);
    expect(wrongArchive.stderr.toString()).not.toContain(f.root);
    const verified = await vault(["verify", scope, key, bundle, digest]);
    expect(verified).toMatchObject({ verified: true, archiveSha256: digest, published: false });
    expect(JSON.stringify(verified)).not.toContain(f.root);
    for (const bad of [newer, bundle]) {
      const wrong = bad === newer ? digest : "bad";
      await expect(vault(["verify", scope, key, bad, wrong])).rejects.toThrow();
      await expect(vault(["restore", scope, key, bad, copy, wrong])).rejects.toThrow();
    }
    expect(readdirSync(f.root).sort()).toEqual(files);
    expect(await vault(["restore", scope, key, bundle, copy, digest])).toMatchObject({ archiveSha256: digest, published: true });
    expect(openLedger(copy, { readonly:true }).queueCounts().queued).toBe(1);
  } finally { f.stop(); }
}, 30000);

test("a current schema number cannot hide a missing ledger table or column", async () => {
  const { Database } = await import("bun:sqlite");
  for (const sql of ["DROP TABLE meta", "ALTER TABLE orders RENAME COLUMN task TO missing_task"]) {
    const f = setup();
    try {
      await vault(["keygen", f.key]);
      const db = new Database(f.source);
      try { db.exec(sql); } finally { db.close(); }
      await expect(vault(["seal", f.scope, f.key, f.source, f.bundle])).rejects.toThrow();
      expect(readdirSync(f.root)).not.toContain("bundle");
    } finally { f.stop(); }
  }
}, 30000);

test("activity distinguishes quiet work, manual pauses and decisions without exposing task details", async () => {
  const f = setup();
  try {
    const { queueActivity } = await import("../tools/ops/vault");
    const l = f.ledger;
    l.updateTodo(f.task.id, { status: "running", startedAt: 100, orderId: "private-run" });
    l.recordEvent("worker_context_window", { orderId: "private-run", at: 400 });
    l.recordEvent("worker_context_window", { orderId: "other", at: 980 });
    l.setTodoPaused("/paused", "paused by request", 200);
    l.setTodoPaused("/other", "private-reason", 300);
    l.openDecision({ kind: "decision", question: "private-choice" }, 350);
    const report = queueActivity(f.source, 1000);
    expect(report).toEqual({ queued: 0, running: 1, waiting: 0, awaitingAcceptance: 0,
      oldestRunMs: 900, longestEventGapMs: 600, paused: 2, manualPauses: 1,
      pausedWithBacklog: 0, openDecisions: 1, oldestDecisionMs: 650 });
    expect(JSON.stringify(report)).not.toMatch(/sensitive|private|fixture|P01/);
    const next = l.addTodo({ project: "P01", folder: "/paused", brief: "secret", createdBy: "operator", workClass: "interactive" }, 500);
    l.updateTodo(next.id, {status:"retry"});
    expect(queueActivity(f.source, 1000)).toMatchObject({queued:1, pausedWithBacklog:1});
    l.updateTodo(f.task.id, {status:"done", endedAt:1010});
    expect(queueActivity(f.source, 1020)).toMatchObject({running:0, oldestRunMs:null, longestEventGapMs:null});
    expect(() => queueActivity(f.source, NaN)).toThrow();
    symlinkSync(f.source, f.path("alias"));
    expect(() => queueActivity(f.path("alias"), 1000)).toThrow();
  } finally { f.stop(); }
});

test("activity CLI reports elapsed time from start when no order event exists", () => {
  const f = setup();
  try {
    f.ledger.updateTodo(f.task.id, {status:"running",startedAt:Date.now()-2000});
    const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir,"../tools/ops/vault.ts"), "activity", f.source]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString());
    expect(report.oldestRunMs).toBeGreaterThanOrEqual(2000);
    expect(report.longestEventGapMs).toBe(report.oldestRunMs);
    expect(report.oldestDecisionMs).toBeNull();
    expect(result.stdout.toString()).not.toContain("sensitive marker");
  } finally { f.stop(); }
});
