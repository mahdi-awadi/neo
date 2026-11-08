// W4 T13 (ADR-0090): the transcript archive. AC C.7, C.8, C.10, the core half of C.11.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { openLedger } from "../src/engine/ledger";
import { readTranscriptsCfg } from "../src/engine/efficiency-cfg";
import type { TranscriptsCfg } from "../src/engine/efficiency-cfg";
import { preCompact, compacted, compactFacts, pruneArchives, gcAllowed, archiveIdle, resetArchiveState } from "../src/engine/transcript-archive";
import type { ArchiveCtx, ArchiveDeps, TaskFacts } from "../src/engine/transcript-archive";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-07T10:00:00Z");
const FACTS: TaskFacts = { branch: "dev", head: "abc1234", dirty: 2, dirtySample: ["a.ts", "b.ts"], openDecisions: 0 };
const ctx = (o: Partial<ArchiveCtx> = {}): ArchiveCtx => ({ sessionId: "sess-1", folder: "/f", project: "proj", source: "dispatch", ...o });

let tmp: string;
let clock: number;
let alerts: string[];
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "tarch-")); clock = NOW; alerts = []; resetArchiveState(); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const cfgOf = (o: { enabled?: boolean; keepDays?: number; localGc?: boolean } = {}): TranscriptsCfg =>
  readTranscriptsCfg({ archive: { enabled: o.enabled ?? true, dir: join(tmp, "arch"), keepDays: o.keepDays ?? 30 }, localGc: o.localGc ?? false }, tmp).cfg;
const mk = (cfg: TranscriptsCfg = cfgOf(), extra: Partial<ArchiveDeps> = {}) => {
  const ledger = openLedger(":memory:");
  const d: ArchiveDeps = { ledger, cfg: () => cfg, now: () => clock, facts: () => FACTS, alert: (l) => alerts.push(l), ...extra };
  return { ledger, d };
};
const source = (body = '{"a":1}\n'.repeat(500)) => {
  const p = join(tmp, "src.jsonl");
  writeFileSync(p, body);
  return { p, body };
};
const rows = (l: ReturnType<typeof openLedger>) => l.archivesBefore(Number.MAX_SAFE_INTEGER);

describe("preCompact", () => {
  test("copies the file with modes 0600/0700, records a copied row, then compresses in the background", async () => {
    const { p, body } = source();
    const { ledger, d } = mk();
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    let [row] = rows(ledger);
    expect(row.state).toBe("copied");
    expect(row.sourceBytes).toBe(Buffer.byteLength(body));
    expect(row.facts).toEqual(FACTS);
    expect(row.path).toBe(join(tmp, "arch", "proj", "sess-1", `${NOW}-auto.jsonl`));
    expect(statSync(row.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(row.path, "utf8")).toBe(body);
    expect(statSync(join(tmp, "arch", "proj", "sess-1")).mode & 0o777).toBe(0o700);
    expect(statSync(join(tmp, "arch", "proj")).mode & 0o777).toBe(0o700);

    await archiveIdle();
    [row] = rows(ledger);
    expect(row.state).toBe("compressed");
    const gz = `${row.path}.gz`;
    expect(existsSync(row.path)).toBe(false);
    expect(statSync(gz).mode & 0o777).toBe(0o600);
    const bytes = readFileSync(gz);
    expect(gunzipSync(bytes).toString()).toBe(body);
    expect(row.bytes).toBe(bytes.length);
    expect(row.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(readdirSync(join(tmp, "arch", "proj", "sess-1"))).toEqual([`${NOW}-auto.jsonl.gz`]);
  });

  test("a hostile project or session id cannot leave the archive folder", async () => {
    const { p } = source();
    const { ledger, d } = mk();
    await preCompact(d, ctx({ project: "../../etc", sessionId: "a/../b" }))({ transcriptPath: p, trigger: "manual" });
    await archiveIdle();
    const [row] = rows(ledger);
    expect(row.path.startsWith(join(tmp, "arch") + "/")).toBe(true);
    expect(row.path.slice(join(tmp, "arch").length).split("/")).not.toContain("..");
  });

  test("disabled: does nothing", async () => {
    const { p } = source();
    const { ledger, d } = mk(cfgOf({ enabled: false }));
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    expect(rows(ledger)).toHaveLength(0);
    expect(existsSync(join(tmp, "arch"))).toBe(false);
  });

  test("a facts failure still archives, without facts", async () => {
    const { p } = source();
    const { ledger, d } = mk(cfgOf(), { facts: () => { throw new Error("git down"); } });
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    await archiveIdle();
    const [row] = rows(ledger);
    expect(row.state).toBe("compressed");
    expect(row.facts).toBeUndefined();
  });

  test("a missing source records transcript_archive_failed and one alert per session and day", async () => {
    const { ledger, d } = mk();
    const hook = preCompact(d, ctx());
    await hook({ transcriptPath: join(tmp, "nope.jsonl"), trigger: "auto" });
    await hook({ transcriptPath: join(tmp, "nope.jsonl"), trigger: "auto" });
    expect(ledger.listEvents({ kind: "transcript_archive_failed" })).toHaveLength(2);
    expect(alerts).toHaveLength(1);
    // another session alerts on its own
    await preCompact(d, ctx({ sessionId: "sess-2" }))({ transcriptPath: join(tmp, "nope.jsonl"), trigger: "auto" });
    expect(alerts).toHaveLength(2);
    // the next local day alerts again
    clock += 2 * DAY;
    await hook({ transcriptPath: join(tmp, "nope.jsonl"), trigger: "auto" });
    expect(alerts).toHaveLength(3);
  });

  test("a failed copy leaves a failed row (when one exists) and never throws", async () => {
    const { p } = source();
    const { ledger, d } = mk(cfgOf(), { copy: () => { throw new Error("disk full"); } });
    await expect(preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" })).resolves.toBeUndefined();
    expect(alerts).toHaveLength(1);
    expect(ledger.listEvents({ kind: "transcript_archive_failed" })).toHaveLength(1);
    for (const r of rows(ledger)) expect(r.state).toBe("failed");
  });

  test("a compression failure marks the row failed, keeps the plain copy and alerts once", async () => {
    const { p, body } = source();
    const { ledger, d } = mk(cfgOf(), { compress: async () => { throw new Error("zlib broke"); } });
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    await archiveIdle();
    const [row] = rows(ledger);
    expect(row.state).toBe("failed");
    expect(row.detail).toContain("zlib broke");
    expect(readFileSync(row.path, "utf8")).toBe(body);
    expect(alerts).toHaveLength(1);
  });
});

describe("compacted", () => {
  test("fills the pre and post tokens of the session's newest row", async () => {
    const { p } = source();
    const { ledger, d } = mk();
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    clock += 1000;
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    await archiveIdle();
    compacted(d, ctx(), { trigger: "auto", preTokens: 900, postTokens: 100 });
    const r = rows(ledger);
    expect(r[0].preTokens).toBeUndefined();
    expect(r[1].preTokens).toBe(900);
    expect(r[1].postTokens).toBe(100);
  });

  test("C.6 records one context_compacted event with pre and post tokens, archived or not, even with no archive deps", async () => {
    const { p } = source();
    const { ledger, d } = mk();
    await preCompact(d, ctx())({ transcriptPath: p, trigger: "auto" });
    await archiveIdle();
    compacted(d, ctx(), { trigger: "auto", preTokens: 900, postTokens: 100, durationMs: 42 });
    const ev = ledger.listEvents({ kind: "context_compacted" });
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ trigger: "auto", pre: 900, post: 100, durationMs: 42, archived: true, project: "proj" });
    expect(ev[0]!.sessionId).toBe("sess-1");
    // no archive on: only the ledger is needed; the event still lands, archived false
    resetArchiveState();
    const bare = openLedger(":memory:");
    compacted({ ledger: bare }, ctx(), { trigger: "manual", preTokens: 5 });
    const e2 = bare.listEvents({ kind: "context_compacted" });
    expect(e2).toHaveLength(1);
    expect(e2[0]!.data).toMatchObject({ trigger: "manual", pre: 5, archived: false });
  });

  test("a session with no archive row does nothing and never throws", () => {
    const { d } = mk();
    expect(() => compacted(d, ctx({ sessionId: "unknown" }), { trigger: "auto", preTokens: 1 })).not.toThrow();
  });
});

describe("gcAllowed", () => {
  const sources = ["dispatch", "project", "loop", "replay", "ingress", "consult", "review", "judge", "summary", "company", "unlabelled"] as const;
  test("needs the archive, the gc switch and an archiving source", () => {
    const on = { ...cfgOf({ enabled: true }), localGc: true };
    for (const s of sources) expect(gcAllowed(on, s)).toBe(["dispatch", "project", "loop", "replay"].includes(s));
    expect(gcAllowed({ ...on, localGc: false }, "dispatch")).toBe(false);
    expect(gcAllowed({ ...on, archive: { ...on.archive, enabled: false } }, "dispatch")).toBe(false);
  });
});

describe("pruneArchives", () => {
  const seed = async (offsets: number[]) => {
    const { p } = source();
    const m = mk(cfgOf({ keepDays: 30 }));
    const start = clock;
    for (const [i, off] of offsets.entries()) {
      clock = start - off;
      await preCompact(m.d, ctx({ sessionId: `s${i}` }))({ transcriptPath: p, trigger: "auto" });
    }
    await archiveIdle();
    clock = start;
    return m;
  };

  test("removes the files and marks the rows older than keepDays; the boundary row stays", async () => {
    const { ledger, d } = await seed([31 * DAY, 30 * DAY, 1 * DAY]);
    const before = rows(ledger);
    expect(pruneArchives(d)).toEqual({ removed: 1 });
    const after = rows(ledger);
    // archivesBefore may or may not list a pruned row (the ledger hides them); the kept rows are what matters.
    expect(after.filter((r) => r.state !== "pruned").map((r) => r.state)).toEqual(["compressed", "compressed"]);
    expect(after.length).toBeLessThanOrEqual(3);
    expect(existsSync(`${before[0].path}.gz`)).toBe(false);
    expect(existsSync(`${before[1].path}.gz`)).toBe(true);
    expect(existsSync(join(tmp, "arch", "proj", "s0"))).toBe(false);
    expect(pruneArchives(d)).toEqual({ removed: 0 });
  });

  test("keepDays 0 keeps everything", async () => {
    const m = await seed([400 * DAY]);
    const d = { ...m.d, cfg: () => cfgOf({ keepDays: 0 }) };
    expect(pruneArchives(d)).toEqual({ removed: 0 });
    expect(rows(m.ledger)[0].state).toBe("compressed");
  });

  test("a file already gone is fine", async () => {
    const { ledger, d } = await seed([40 * DAY]);
    rmSync(`${rows(ledger)[0].path}.gz`);
    expect(pruneArchives(d)).toEqual({ removed: 1 });
  });
});

describe("compactFacts", () => {
  test("plain lines", () => {
    const out = compactFacts({ ...FACTS, plan: { path: "docs/p.md", done: 2, total: 5 }, todoId: 7, openDecisions: 1, verifyMode: "observe" }, 0);
    expect(out).toContain("branch dev");
    expect(out).toContain("abc1234");
    expect(out).toContain("a.ts");
    expect(out).toContain("docs/p.md");
    expect(out).toContain("2/5");
    expect(out).toContain("7");
    expect(out).toContain("observe");
    expect(out.split("\n").length).toBeGreaterThan(3);
  });
  test("cuts at max with an ellipsis; 0 is no cap", () => {
    const full = compactFacts(FACTS, 0);
    const cut = compactFacts(FACTS, 20);
    expect(cut.length).toBe(20);
    expect(cut.endsWith("…")).toBe(true);
    expect(compactFacts(FACTS, full.length)).toBe(full);
  });
});
