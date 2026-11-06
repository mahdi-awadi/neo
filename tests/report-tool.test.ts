import { describe, expect, test } from "bun:test";
import { CLAIM_EVIDENCE_KINDS } from "../src/engine/verdict";
import { normalizeClaim, reportReply, REPORT_ARGS, REPORT_DESCRIPTION, REPORT_TOOL } from "../src/engine/report-tool";

const ok = (raw: unknown) => {
  const r = normalizeClaim(raw);
  if (!r.ok) throw new Error(`expected ok, got ${r.problems.join("; ")}`);
  return r.claim;
};
const bad = (raw: unknown) => {
  const r = normalizeClaim(raw);
  if (r.ok) throw new Error("expected problems");
  return r.problems;
};
const base = { status: "ready", summary: "did it" };
const ev = { kind: "test" as const, ref: "tests/a.test.ts" };

describe("normalizeClaim", () => {
  test("1.1.1 minimal ready claim gets [] arrays and ref null", () => {
    expect(ok(base)).toEqual({ status: "ready", summary: "did it", ran: [], changed: [], ref: null, risks: [], assumptions: [] });
  });
  test("non-object input is a problem", () => {
    for (const raw of [null, undefined, "ready", 5, []]) expect(bad(raw).length).toBeGreaterThan(0);
  });
  test("1.1.2 missing, bundled and unknown statuses are rejected", () => {
    for (const status of [undefined, "ready|blocked", "ready, blocked", "done", "", 3]) {
      expect(bad({ ...base, status }).join(" ")).toContain("status");
    }
  });
  test("every status in CLAIM_STATUSES is accepted with its requirements", () => {
    for (const status of (["ready", "blocked", "failed", "dropped"] as const)) expect(ok({ ...base, status }).status).toBe(status);
    expect(ok({ ...base, status: "no_change_needed", evidence: [ev] }).status).toBe("no_change_needed");
    expect(ok({ ...base, status: "handback", handback: { reason: "stuck" } }).status).toBe("handback");
  });
  test("1.1.3 placeholder PR refs are rejected, real ones pass", () => {
    for (const pr of ["TBD", "N/A", "<pr>", "pending", "0", "#0", "12a", "#", "", "https://example.com/pull/1"]) {
      expect(bad({ ...base, ref: { pr } }).join(" ")).toContain("ref.pr");
    }
    for (const pr of ["12", "#12", "https://github.com/o/r/pull/12", 12]) {
      expect(ok({ ...base, ref: { pr } }).ref).toEqual({ pr: String(pr) });
    }
  });
  test("1.1.3 commit must be 7-40 lowercase hex", () => {
    for (const commit of ["abc123", "a".repeat(41), "ABCDEF1", "zzzzzzz", ""]) {
      expect(bad({ ...base, ref: { commit } }).join(" ")).toContain("ref.commit");
    }
    expect(ok({ ...base, ref: { commit: "abcdef1" } }).ref).toEqual({ commit: "abcdef1" });
    expect(ok({ ...base, ref: { commit: "a".repeat(40) } }).ref?.commit).toBe("a".repeat(40));
  });
  test("empty ref object becomes null", () => {
    expect(ok({ ...base, ref: {} }).ref).toBeNull();
  });
  test("summary limits 1..240, trimmed", () => {
    expect(bad({ ...base, summary: "" }).join(" ")).toContain("summary");
    expect(bad({ ...base, summary: "   " }).join(" ")).toContain("summary");
    expect(bad({ ...base, summary: "x".repeat(241) }).join(" ")).toContain("summary");
    expect(ok({ ...base, summary: "x".repeat(240) }).summary.length).toBe(240);
    expect(ok({ ...base, summary: "  hi  " }).summary).toBe("hi");
  });
  test("ran: at most 30, cmd string and integer exit", () => {
    const one = { cmd: "bun test", exit: 0 };
    expect(ok({ ...base, ran: Array(30).fill(one) }).ran.length).toBe(30);
    expect(bad({ ...base, ran: Array(31).fill(one) }).join(" ")).toContain("ran");
    expect(bad({ ...base, ran: [{ cmd: "", exit: 0 }] }).join(" ")).toContain("ran");
    expect(bad({ ...base, ran: [{ cmd: "x", exit: 1.5 }] }).join(" ")).toContain("ran");
  });
  test("changed: trims, drops empties, dedupes; cap 200", () => {
    expect(ok({ ...base, changed: [" a.ts", "a.ts ", "b.ts", ""] }).changed).toEqual(["a.ts", "b.ts"]);
    const many = Array.from({ length: 200 }, (_, i) => `f${i}.ts`);
    expect(ok({ ...base, changed: many }).changed.length).toBe(200);
    expect(bad({ ...base, changed: [...many, "extra.ts"] }).join(" ")).toContain("changed");
  });
  test("risks and assumptions: at most 10 items of 200 chars", () => {
    for (const key of ["risks", "assumptions"]) {
      expect(ok({ ...base, [key]: Array(10).fill("y".repeat(200)) } as object)[key as "risks"].length).toBe(10);
      expect(bad({ ...base, [key]: Array(11).fill("y") }).join(" ")).toContain(key);
      expect(bad({ ...base, [key]: ["y".repeat(201)] }).join(" ")).toContain(key);
    }
  });
  test("evidence: at most 20, kind from CLAIM_EVIDENCE_KINDS, ref non-empty", () => {
    for (const kind of CLAIM_EVIDENCE_KINDS) expect(ok({ ...base, evidence: [{ kind, ref: "r" }] }).evidence?.length).toBe(1);
    expect(bad({ ...base, evidence: [{ kind: "vibes", ref: "r" }] }).join(" ")).toContain("evidence");
    expect(bad({ ...base, evidence: [{ kind: "test", ref: "" }] }).join(" ")).toContain("evidence");
    expect(ok({ ...base, evidence: Array(20).fill(ev) }).evidence?.length).toBe(20);
    expect(bad({ ...base, evidence: Array(21).fill(ev) }).join(" ")).toContain("evidence");
  });
  test("1.1.5 no_change_needed needs evidence", () => {
    expect(bad({ ...base, status: "no_change_needed" }).join(" ")).toContain("evidence");
    expect(bad({ ...base, status: "no_change_needed", evidence: [] }).join(" ")).toContain("evidence");
    expect(ok({ ...base, status: "no_change_needed", evidence: [ev] }).evidence).toEqual([ev]);
  });
  test("1.1.6 handback needs a reason; only handback may carry one", () => {
    expect(bad({ ...base, status: "handback" }).join(" ")).toContain("handback");
    expect(bad({ ...base, status: "handback", handback: { reason: "  " } }).join(" ")).toContain("handback");
    expect(bad({ ...base, handback: { reason: "why" } }).join(" ")).toContain("handback");
    expect(ok({ ...base, status: "handback", handback: { reason: " why " } }).handback).toEqual({ reason: "why" });
  });
  test("migration: compat enum and a reason", () => {
    expect(ok({ ...base, migration: { compat: "forward_only", reason: "drops col" } }).migration).toEqual({ compat: "forward_only", reason: "drops col" });
    expect(bad({ ...base, migration: { compat: "sideways", reason: "x" } }).join(" ")).toContain("migration");
  });
  test("1.1.4 all problems come back together", () => {
    const p = bad({ status: "done", summary: "", ref: { pr: "TBD", commit: "x" }, changed: "a" });
    expect(p.length).toBeGreaterThanOrEqual(4);
  });
});

describe("report tool surface", () => {
  test("name, description and args", () => {
    expect(REPORT_TOOL).toBe("report");
    expect(REPORT_DESCRIPTION.length).toBeLessThanOrEqual(600);
    expect(REPORT_DESCRIPTION).toContain("Call it once");
    expect(Object.keys(REPORT_ARGS)).toContain("status");
    expect(Object.keys(REPORT_ARGS)).toContain("summary");
  });
  test("1.1.9 ready reply names HEAD short sha and the check names", () => {
    const claim = ok(base);
    const r = reportReply(claim, { headSha: "abcdef1234567890", checks: ["tsc", "unit"], mode: "enforce" });
    expect(r).toContain("abcdef1");
    expect(r).not.toContain("abcdef12");
    expect(r).toContain("tsc");
    expect(r).toContain("unit");
    expect(r).toContain("End your turn now.");
  });
  test("ready reply without sha or checks still ends the turn", () => {
    expect(reportReply(ok(base), { checks: [], mode: "observe" })).toContain("End your turn now.");
  });
  test("other statuses get the short reply", () => {
    const c = ok({ ...base, status: "blocked" });
    expect(reportReply(c, { headSha: "abcdef1234", checks: ["tsc"], mode: "enforce" })).toBe("Recorded. End your turn now.");
  });
});
