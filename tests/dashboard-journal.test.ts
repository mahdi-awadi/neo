import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openLedger } from "../src/engine/ledger";
import { createRegistry } from "../src/engine/registry";
import { createSpendBook } from "../src/engine/spend-book";
import { USAGE_DEFAULTS } from "../src/engine/usage-cfg";
import { dashboardSnapshot } from "../src/engine/dashboard";
import { createDashboardJournal } from "../src/engine/dashboard-journal";

test("the console journal agrees with the direct view, including writes between reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-journal-"));
  const path = join(dir, "ledger.db");
  const now = 1_800_000_000_000;
  const ledger = openLedger(path);
  const registry = createRegistry();
  const book = createSpendBook({ ledger, now: () => now, limits: () => [] });
  const usageCfg = { ...USAGE_DEFAULTS, pace: { windows: ["five_hour"], maxSampleAgeMs: 456_789 } };
  const reader = createDashboardJournal({ path, since: 27, windowGuard: "observe", days: 3, pace: usageCfg.pace });
  const direct = () => dashboardSnapshot({
    ledger, registry, chatId: 1, now, spendBook: book, spendSince: 27, spendViewDays: 3,
    usageCfg, windowGuard: "observe",
  }).spend;
  try {
    const warm = reader.warm();
    const first = reader.read(now, []);
    await warm;
    expect(await first).toEqual(direct());
    expect(await reader.read(now, [])).toEqual(direct());
    const spent = { input: 20, output: 4, cacheRead: 99, cacheCreation: 2, write1h: 0, write5m: 2, costUsd: 0.1, byModel: {} };
    ledger.recordEvent("dispatch_start", { orderId: "a", at: now - 10, data: { carrier: "brief" } });
    ledger.bookSpend({
      at: now - 2, provider: "claude", sdkSessionId: "s1", runKey: "r", seq: 1, rule: "turn",
      source: "dispatch", workClass: "interactive", streamed: false, apiCalls: 1, subagentCalls: 0,
      spent, booked: spent, orderId: "a", firstCall: { input: 20, cacheRead: 99, cacheWrite: 2 },
    });
    const result = await reader.read(now, []);
    expect(result).toEqual(direct());
    expect(result?.cache?.freshByCarrier?.[0]?.carrier).toBe("brief");
    const [current, later] = await Promise.all([reader.read(now, []), reader.read(now + 4 * 86_400_000, [])]);
    expect(current).toEqual(result);
    expect(later?.cache).toBeUndefined();
  } finally { reader.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a missing or old journal is never created or migrated by a console read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-journal-ro-"));
  const path = join(dir, "ledger.db");
  const reader = createDashboardJournal({ path });
  try {
    await expect(reader.warm()).rejects.toThrow("Background read failed");
    await expect(reader.read(500, [])).rejects.toThrow("Background read failed");
    expect(existsSync(path)).toBe(false);
    const db = new Database(path, { create: true });
    try {
      db.exec("PRAGMA user_version=1");
      await expect(reader.read(501, [])).rejects.toThrow("Background read failed");
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    } finally { db.close(); }
    reader.close();
    await expect(reader.read(502, [])).rejects.toThrow();
  } finally { reader.close(); rmSync(dir, { recursive: true, force: true }); }
});
