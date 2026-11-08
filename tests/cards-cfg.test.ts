// The `cards` block of config.json (ADR-0102, spec §12) and the daily prune of the action journal and the card posts.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_CARDS_CFG, loadConfig, readCardsCfg } from "../src/config";
import { openLedger } from "../src/engine/ledger";
import { pruneCards } from "../src/engine/card-rows";

const DAY = 86_400_000;

describe("readCardsCfg", () => {
  test("the defaults; a bad field keeps its default", () => {
    expect(DEFAULT_CARDS_CFG).toEqual({ journalKeepDays: 90, postsKeepDays: 7, postsPerSubject: 5 });
    expect(readCardsCfg(undefined)).toEqual(DEFAULT_CARDS_CFG);
    expect(readCardsCfg("x")).toEqual(DEFAULT_CARDS_CFG);
    expect(readCardsCfg({ journalKeepDays: 30, postsKeepDays: 2, postsPerSubject: 3 })).toEqual({ journalKeepDays: 30, postsKeepDays: 2, postsPerSubject: 3 });
    expect(readCardsCfg({ journalKeepDays: -1, postsKeepDays: "7", postsPerSubject: 2.5 })).toEqual(DEFAULT_CARDS_CFG);
    expect(readCardsCfg({ journalKeepDays: 10, postsKeepDays: 0, postsPerSubject: NaN })).toEqual({ ...DEFAULT_CARDS_CFG, journalKeepDays: 10 });
  });

  test("loadConfig fills `cards` from config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-cards-cfg-"));
    expect(loadConfig(dir).cards).toEqual(DEFAULT_CARDS_CFG);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ cards: { postsPerSubject: 2 } }));
    expect(loadConfig(dir).cards).toEqual({ ...DEFAULT_CARDS_CFG, postsPerSubject: 2 });
  });
});

describe("pruneCards", () => {
  test("the journal and the posts are pruned once a day by their keep days", () => {
    const ledger = openLedger(":memory:");
    const now = 200 * DAY;
    const old = now - 100 * DAY;
    const fresh = now - 1 * DAY;
    ledger.recordCardAction({ subject: "att:1", action: "snooze", outcome: "applied", code: "done", via: "web", at: old });
    ledger.recordCardAction({ subject: "att:1", action: "snooze", outcome: "applied", code: "done", via: "web", at: fresh });
    ledger.recordCardPosts({ chatId: 1, messageId: 1, kind: "attention_list", rows: [{ subject: "att:1", actions: ["snooze"] }], at: now - 8 * DAY });
    ledger.recordCardPosts({ chatId: 1, messageId: 2, kind: "attention_list", rows: [{ subject: "att:1", actions: ["snooze"] }], at: fresh });

    expect(pruneCards(ledger, DEFAULT_CARDS_CFG, now)).toEqual({ journal: 1, posts: 1 });
    expect(ledger.lastAppliedCardAction("att:1")?.at).toBe(fresh);
    expect(ledger.cardPostsFor("att:1", 10).map((p) => p.messageId)).toEqual([2]);

    // The second call in the same day does nothing, even with new old rows.
    ledger.recordCardAction({ subject: "att:2", action: "snooze", outcome: "applied", code: "done", via: "web", at: old });
    expect(pruneCards(ledger, DEFAULT_CARDS_CFG, now + 3_600_000)).toBeUndefined();
    expect(ledger.lastAppliedCardAction("att:2")).toBeDefined();
    // A day later it runs again.
    expect(pruneCards(ledger, DEFAULT_CARDS_CFG, now + DAY + 1)).toEqual({ journal: 1, posts: 0 });
  });
});
