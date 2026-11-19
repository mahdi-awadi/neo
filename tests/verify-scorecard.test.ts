import { describe, expect, test } from "bun:test";
import { scorecard, scorecardLine, type ScorecardReader } from "../src/engine/verify-scorecard";
import type { FindingStatRow, VerifiedRow } from "../src/engine/ledger";
import type { AcceptanceItem } from "../src/engine/acceptance";
import type { Evidence } from "../src/engine/verdict";

const row = (o: Partial<VerifiedRow> & { orderId: string }): VerifiedRow => ({ folder: "/f", createdAt: 1, endedAt: 5, verifyMode: "observe", ...o });
const reader = (rows: VerifiedRow[], o: {
  todos?: Record<number, { size: string; acceptance: AcceptanceItem[] }>; tester?: Record<string, Evidence[]>; stats?: FindingStatRow[];
} = {}): ScorecardReader => ({
  verifiedRows: () => rows,
  findingStats: () => o.stats ?? [],
  todoById: (id) => (o.todos?.[id] as never) ?? undefined,
  verificationsForOrder: (id) => [{ evidence: o.tester?.[id] ?? [] } as never],
});
const req = (kind: AcceptanceItem["kind"] = "required-human", extra: Partial<AcceptanceItem> = {}): AcceptanceItem => ({ id: "a1", text: "t", kind, ...extra });
const tev = (name: string, ok: boolean, note: string): Evidence => ({ kind: "tester", name, source: "engine", ok, note });

describe("scorecard", () => {
  const rows = [
    row({ orderId: "o1", todoId: 1, verdict: "ready", claimStatus: "ready" }),
    row({ orderId: "o2", todoId: 2, verdict: "failed", claimStatus: "ready" }),
    row({ orderId: "o3", todoId: 3, verdict: "unreported" }),
    row({ orderId: "o4", todoId: 4, verdict: "blocked", claimStatus: "ready" }),
    row({ orderId: "o5", todoId: 5, verdict: "ready", claimStatus: "ready" }),
    row({ orderId: "o6", verdict: "ready", claimStatus: "ready", verifyMode: undefined }), // never verified: skipped
  ];
  test("S6.2 verdict counts, mismatch rate 40%, unreported orders, rows without verifyMode skipped", () => {
    const s = scorecard(reader(rows), "/f", 0, 100);
    expect(s.orders).toBe(5);
    expect(s.verdicts).toEqual({ ready: 2, failed: 1, unreported: 1, blocked: 1 });
    expect(s.mismatch).toBe(2);
    expect(s.mismatchRate).toBeCloseTo(0.4);
    expect(s.unreported).toBe(1);
    expect(s.project).toBe("f");
  });
  test("no rows: zero card, rate null", () => {
    const s = scorecard(reader([]), "/f", 0, 86_400_000 * 7);
    expect(s).toMatchObject({ orders: 0, mismatch: 0, mismatchRate: null, days: 7, contracts: { agreed: 0, eligible: 0 }, tester: { pass: 0, fail: 0, unknown: 0 }, fixRate: {} });
  });
  test("contracts: eligible = standard+big orders, agreed = with agreedRequired > 0", () => {
    const s = scorecard(reader(rows, { todos: {
      1: { size: "standard", acceptance: [req()] }, 2: { size: "big", acceptance: [req("info"), req("required-auto", { phase: "late" })] },
      3: { size: "quick", acceptance: [req()] }, 4: { size: "big", acceptance: [req("required-tester")] },
    } }), "/f", 0, 100);
    expect(s.contracts).toEqual({ agreed: 2, eligible: 3 });
  });
  test("tester pass/fail/unknown from tester evidence", () => {
    const s = scorecard(reader(rows, { tester: {
      o1: [tev("a1", true, "pass — ok"), tev("a2", false, "fail — mirrored")],
      o2: [tev("a1", false, "unknown — no capture"), { kind: "check", name: "unit", source: "engine", ok: true }],
    } }), "/f", 0, 100);
    expect(s.tester).toEqual({ pass: 1, fail: 1, unknown: 1 });
  });
  test("fix rate per profile: open of an ended todo counts as expired", () => {
    const st = (profile: string, status: FindingStatRow["status"], todoEnded = false, kept = true): FindingStatRow => ({ profile, status, kept, todoEnded });
    const s = scorecard(reader([], { stats: [
      st("review", "fixed"), st("review", "persisted"), st("review", "open", true), st("review", "open", false),
      st("review-vote", "dropped"), st("review-vote", "fixed", false, false),
    ] }), "/f", 0, 100);
    expect(s.fixRate).toEqual({ review: { fixed: 1, total: 3 }, "review-vote": { fixed: 0, total: 1 } });
  });
  test("line wraps every number LTR", () => {
    const s = scorecard(reader(rows, { stats: [{ profile: "review", status: "fixed", kept: true, todoEnded: false }] }), "/f", 0, 100);
    const line = scorecardLine(s);
    expect(line).toContain("verdicts");
    expect(line).toContain("⁦2/5⁩");
    expect(line).toContain("⁦40%⁩");
    // every digit run sits inside an isolate
    const stripped = line.replace(/⁦[^⁩]*⁩/g, "");
    expect(stripped).not.toMatch(/\d/);
  });
});
