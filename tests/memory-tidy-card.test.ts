// WCCA W7 spec §9.7 follow-ups: the memory_tidy card carries tidy.diff as a file (Telegram), and the proposal
// folders are pruned after `autoMemory.tidy.keepDays` (never one an open item still points at).
import { test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../src/engine/ledger";
import { AUTO_MEMORY_DEFAULTS } from "../src/engine/learn-cfg";
import { proposalRoot, pruneProposals, raiseTidyProposal, readSnapshot, type ProposalDeps } from "../src/engine/proposals";
import { nodeNoteFs } from "../src/engine/memory-dir";
import { createTidyCardPoster } from "../src/frontends/telegram";

const T0 = Date.UTC(2026, 10, 7, 12, 0, 0);
const DAY = 86_400_000;
const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

const note = (name: string, type: string, body: string) => `---\nname: ${name}\ndescription: ${name} desc\ntype: ${type}\n---\n${body}\n`;

function rig(over: Partial<ProposalDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "mem-tidy-card-"));
  roots.push(root);
  const dir = join(root, "memory");
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = { "a.md": note("a", "project", "alpha ".repeat(40)), "b.md": note("b", "project", "beta ".repeat(40)) };
  files["MEMORY.md"] = "- [a.md](a.md) - a\n- [b.md](b.md) - b\n";
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  const ledger = openLedger(":memory:");
  const cfg = { ...AUTO_MEMORY_DEFAULTS, tidy: { ...AUTO_MEMORY_DEFAULTS.tidy, proposalDir: join(root, "proposals"), keepDays: 10 } };
  const now = { at: T0 };
  const deps: ProposalDeps = { ledger, cfg, root, now: () => now.at, targets: () => [{ project: "gold", folder: "/home/gold", memoryDir: dir }], ...over };
  return { ledger, deps, dir, root, now };
}
const GOOD = { project: "gold", index: "- [a.md](a.md) - a\n", remove: ["b.md"], rewrite: [], why: "b is a duplicate" };

test("raising a tidy proposal announces the card with the diff path of its folder", () => {
  const seen: Array<{ id: number; project: string; diffPath: string; title: string }> = [];
  const r = rig({ announce: (c) => seen.push(c) });
  const out = raiseTidyProposal(r.deps, GOOD, readSnapshot(r.dir, nodeNoteFs, "gold"));
  expect(out.ok).toBe(true);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.id).toBe(out.id!);
  expect(seen[0]!.diffPath).toBe(join(proposalRoot(r.deps), out.dir!, "tidy.diff"));
  expect(existsSync(seen[0]!.diffPath)).toBe(true);
});

test("an announce that throws never undoes the proposal", () => {
  const r = rig({ announce: () => { throw new Error("telegram down"); } });
  expect(raiseTidyProposal(r.deps, GOOD, readSnapshot(r.dir, nodeNoteFs, "gold")).ok).toBe(true);
});

test("a refused proposal announces nothing", () => {
  const seen: unknown[] = [];
  const r = rig({ announce: (c) => seen.push(c) });
  expect(raiseTidyProposal(r.deps, { ...GOOD, remove: ["nope.md"] }, readSnapshot(r.dir, nodeNoteFs, "gold")).ok).toBe(false);
  expect(seen).toHaveLength(0);
});

test("the Telegram poster sends the diff as a document with the caption and the item's buttons, and returns the message", async () => {
  const sent: Array<{ chat: number; caption?: string; kb: unknown }> = [];
  const api = { sendDocument: async (chat: number, _f: unknown, o: { caption?: string; reply_markup?: unknown }) => { sent.push({ chat, caption: o.caption, kb: o.reply_markup }); return { message_id: 7 }; } };
  const post = createTidyCardPoster(api as never, () => 42, 24);
  const m = await post({ id: 3, project: "gold", title: "T".repeat(2000), diffPath: "/tmp/x/tidy.diff", actions: ["apply", "reject", "snooze"] });
  expect(m).toEqual({ chatId: 42, messageId: 7 });
  expect(sent[0]!.chat).toBe(42);
  expect(sent[0]!.caption!.length).toBeLessThanOrEqual(1024);
  expect(sent[0]!.kb).toBeDefined();
});

test("the Telegram poster with no target or a failing send returns undefined, never throws", async () => {
  const api = { sendDocument: async () => { throw new Error("429"); } };
  expect(await createTidyCardPoster(api as never, () => undefined, 24)({ id: 1, project: "g", title: "t", diffPath: "/x", actions: ["apply"] })).toBeUndefined();
  expect(await createTidyCardPoster(api as never, () => 1, 24)({ id: 1, project: "g", title: "t", diffPath: "/x", actions: ["apply"] })).toBeUndefined();
});

test("pruneProposals removes proposal folders older than keepDays, keeps newer ones, other names, and an open item's folder", () => {
  const r = rig();
  const root = proposalRoot(r.deps);
  const open = raiseTidyProposal(r.deps, GOOD, readSnapshot(r.dir, nodeNoteFs, "gold")); // T0, open item
  const mk = (name: string) => { mkdirSync(join(root, name, "before"), { recursive: true }); writeFileSync(join(root, name, "tidy.diff"), "x"); };
  mk("memory-gold-20260101T000000Z"); // 10+ days old, no item
  mk("memory-gold-20261105T000000Z"); // 2 days old
  mkdirSync(join(root, "keepme"), { recursive: true }); // not a proposal name
  r.now.at = T0 + 30 * DAY; // the open item's own folder is now old too
  const removed = pruneProposals(r.deps);
  expect(removed).toEqual(["memory-gold-20260101T000000Z", "memory-gold-20261105T000000Z"].sort());
  expect(existsSync(join(root, open.dir!))).toBe(true); // open item: kept
  expect(existsSync(join(root, "keepme"))).toBe(true);
});

test("pruneProposals with no proposal folder is a quiet no-op", () => {
  expect(pruneProposals(rig().deps)).toEqual([]);
});
