// A disposable, offline restore. The encryption key never leaves this call. These fixture limits
// describe a frozen queue and do not select a production backup policy or a key-management system.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKUP_DEFAULTS } from "../../src/engine/backup/cfg";
import { runDrill } from "../../src/engine/backup/drill";
import { manifestName } from "../../src/engine/backup/rotate";
import { takeSnapshot } from "../../src/engine/backup/run";
import { createBackupSchedule } from "../../src/engine/backup/schedule";
import { openLedger } from "../../src/engine/ledger";
import { findSecret } from "../../src/engine/secret-patterns";
import { subscriptionLogin } from "../../src/engine/solo-worker";

interface Limits { lostTasks: number; recoveryMs: number; maxDepth: number; maxWaitMs: number }

export async function recoveryDrill(root: string, limits: Limits) {
  const { keepRecent, keepDaily, keepWeekly } = BACKUP_DEFAULTS;
  const keep = { keepRecent, keepDaily, keepWeekly };
  const source = join(root, "fixture.db"), dir = join(root, "snapshots");
  const opts = { source, dir, name: "fixture", compress: true, minFreeGb: 1, keep };
  const ledger = openLedger(source);
  let now = new Date(2026, 9, 30, 3, 40).getTime();
  for (let i = 1; i <= 3; i++) ledger.addTodo({
    project: "shop", folder: "/fixture/shop", brief: "private fixture " + i, workClass: "background", createdBy: "operator",
  }, now - i * 30_000);
  const before = ledger.listTodos({ statuses: ["queued"] });
  const alerts: Array<{ code: string; owner: string }> = [];
  const alert = (code: string) => alerts.push({ code, owner: "operator" });
  const disk = await takeSnapshot(opts, { freeBytes: () => 0 });
  const down = await takeSnapshot({ ...opts, source: join(root, "offline.db") });
  if (!disk.ok) alert(disk.code);
  if (!down.ok) alert(down.code);
  if (!subscriptionLogin("codex", "")) alert("provider_unavailable");
  const leak = findSecret("password=" + randomBytes(12).toString("hex"));
  if (leak) alert(leak);
  const oldestMs = Math.max(...before.map(t => now - t.createdAt));
  if (before.length > limits.maxDepth) alert("queue_depth");
  if (oldestMs > limits.maxWaitMs) alert("queue_delay");

  // Freeze intake. Authenticate the manifest and ciphertext together, then restore into an empty folder.
  const snap = await takeSnapshot({ ...opts, minFreeGb: 0 });
  if (!snap.ok) throw new Error(snap.code);
  const manifestFile = manifestName(opts.name, snap.manifest.at);
  const manifest = readFileSync(join(dir, manifestFile));
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(manifest);
  const encrypted = Buffer.concat([cipher.update(readFileSync(join(dir, snap.file))), cipher.final()]);
  const tag = cipher.getAuthTag();
  const open = (body: Buffer) => {
    const decrypt = createDecipheriv("aes-256-gcm", key, iv);
    decrypt.setAAD(manifest);
    decrypt.setAuthTag(tag);
    return Buffer.concat([decrypt.update(body), decrypt.final()]);
  };
  let tamperRejected = false;
  const bad = Buffer.from(encrypted);
  bad[0] = bad[0]! ^ 1;
  try { open(bad); } catch { tamperRejected = true; }

  const start = performance.now();
  const restore = join(root, "restored");
  mkdirSync(restore, { mode: 0o700 });
  const payload = open(encrypted);
  key.fill(0);
  writeFileSync(join(restore, snap.file), payload, { mode: 0o600 });
  writeFileSync(join(restore, manifestFile), manifest, { mode: 0o600 });
  const drill = await runDrill({ dir: restore, names: [opts.name] });
  if (!drill.ok) throw new Error(drill.code);
  const restored = join(root, "restored.db");
  writeFileSync(restored, Bun.gunzipSync(payload), { mode: 0o600 });
  const after = openLedger(restored, { readonly: true }).listTodos({ statuses: ["queued"] });
  const recoveryMs = Math.ceil(performance.now() - start);
  const tasks = {
    before: before.length, restored: after.length, exactMatch: JSON.stringify(before) === JSON.stringify(after),
    lost: before.filter(t => !after.some(r => t.id === r.id)).length,
  };
  // Reconstruct the scheduler after the same slot has already run. Never launch a child.
  let schedulerStarts = 0;
  const schedule = () => createBackupSchedule({
    cfg: { ...BACKUP_DEFAULTS, dir: restore, databases: [{ path: restored, cron: "41 3 * * *" }] },
    baseDir: root, bun: process.execPath, now: () => now, events() {}, alert() {},
    async spawn() {
      schedulerStarts++;
      return { code: 0, stdout: JSON.stringify(snap), stderr: "", timedOut: false };
    },
  });
  const original = schedule();
  now += 60_000;
  await original.tick();
  await schedule().tick();
  return {
    scope: "frozen synthetic ledger", hostCost: "unknown", limits, keep, tasks, oldestMs, alerts,
    snapshotMs: snap.manifest.ms, compressedBytes: snap.manifest.bytes, recoveryMs, schedulerStarts,
    tablesChecked: Object.keys(drill.checked[0]!.counts).length, authenticated: true, tamperRejected,
  };
}
