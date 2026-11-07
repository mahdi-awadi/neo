// W7 T18 / P.7 (text half): the provenance line and the ⚠ lines in the worker text and in Telegram's /find.
import { expect, test } from "bun:test";
import type { HistoryHit } from "../src/engine/history";
import { findReply } from "../src/engine/history/operator";
import type { Provenance } from "../src/engine/history/provenance";
import { DATA_LINE, formatSearchReply, hitText } from "../src/engine/history/tool-text";

const AT = Date.UTC(2026, 10, 6);
const prov = (p: Partial<Provenance> = {}): Provenance => ({ origin: "ledger", indexedAt: AT, stale: [], ...p });
const hit = (kind: HistoryHit["kind"], p: Partial<Provenance>, o: Partial<HistoryHit> = {}): HistoryHit => ({
  ref: "x:1", kind, project: "neo", at: AT, title: "T", snippet: "body", commits: [], archived: false, via: ["words"], provenance: prov(p), ...o,
});
const lines = (h: HistoryHit): string[] => hitText(h, 1).split("\n");

test("an ADR hit: status, read-at and changed-in on one line; superseded and mentioned warn on their own lines", () => {
  const h = hit("adr", { origin: "repo", readAt: "0396c63aaaa", changedIn: "5542848bbbb", adr: { number: "0067", status: "accepted", supersededBy: ["0089"], mentionedBy: ["0090"] } });
  const l = lines(h);
  expect(l[1]).toBe("   adr accepted · read at 0396c63 (changed in 5542848)");
  expect(l[2]).toBe("   ⚠ superseded by ADR-0089");
  expect(l[3]).toBe("   ⚠ ADR-0090 says it supersedes this");
  expect(l[4]).toBe("   > body");
});

test("a commit hit: link, todo, and the no-branch warning", () => {
  const h = hit("commit", { origin: "repo", link: { via: "both", agree: true, todo: 1192 }, unreachable: true });
  expect(lines(h).slice(1, 3)).toEqual(["   commit · linked by trailer + run · todo #1192", "   ⚠ this commit is on no branch now"]);
  expect(lines(hit("commit", { origin: "repo", link: { via: "both", agree: false } }))[1]).toContain("(they disagree)");
});

test("memory, remembered and ledger hits", () => {
  expect(lines(hit("memory", { origin: "memory", noteType: "feedback" }))[1]).toBe("   memory feedback note");
  expect(lines(hit("memory", { origin: "memory" }))[1]).toBe("   memory note");
  expect(lines(hit("remembered", { origin: "remembered" }))[1]).toBe("   indexed 2026-11-06");
  // A live ledger row shows no provenance line: the head line's date is its source.
  expect(lines(hit("todo", {}))).toHaveLength(2);
});

test("stale references: moved, gone, changed; one line each", () => {
  const h = hit("plan", {
    stale: [
      { path: "src/engine/plans.ts", from: 815, to: 822, state: "moved", nowFrom: 840, nowTo: 847, head: "abc" },
      { path: "src/x.ts", state: "gone", head: "abc" },
      { path: "src/y.ts", from: 3, to: 3, state: "changed", head: "abc" },
      { path: "a.ts", from: 1, to: 2, state: "moved", nowPath: "b.ts", nowFrom: 1, nowTo: 2, head: "abc" },
    ],
  });
  expect(lines(h).slice(1, 5)).toEqual([
    "   ⚠ stale: src/engine/plans.ts:815-822 moved to src/engine/plans.ts:840-847 since this was written",
    "   ⚠ stale: src/x.ts was deleted",
    "   ⚠ stale: src/y.ts:3 changed since this was written",
    "   ⚠ stale: a.ts:1-2 moved to b.ts:1-2 since this was written",
  ]);
});

test("the data line stays last; a hit without provenance renders as before", () => {
  const r = formatSearchReply({ ok: true, mode: { meaning: "on" }, hits: [hit("adr", { origin: "repo", adr: { status: "accepted", supersededBy: [], mentionedBy: [] } })] });
  expect(r.content[0]!.text.endsWith(DATA_LINE)).toBe(true);
  const bare = { ...hit("todo", {}) } as Partial<HistoryHit>;
  delete bare.provenance;
  expect(hitText(bare as HistoryHit, 1).split("\n").length).toBe(2);
});

test("Telegram /find isolates shas, lines and dates in the provenance lines and stays in the limit", () => {
  const h = hit("adr", {
    origin: "repo", readAt: "0396c63", adr: { status: "accepted", supersededBy: ["0089"], mentionedBy: [] },
    stale: [{ path: "src/x.ts", from: 3, to: 9, state: "changed", head: "a" }],
  });
  const r = findReply({ ok: true, mode: { meaning: "on" }, hits: [h] }, { query: "q", limit: 5 });
  expect(r).toContain("read at ⁦0396c63⁩");
  expect(r).toContain("⚠ superseded by ⁦ADR-0089⁩");
  expect(r).toContain("src/x.ts⁦:3-9⁩ changed");
  expect(r.length).toBeLessThanOrEqual(4096);
  expect(findReply({ ok: true, mode: { meaning: "on" }, hits: [hit("remembered", { origin: "remembered" })] }, { query: "q", limit: 5 })).toContain("indexed ⁦2026-11-06⁩");
});
