import { describe, expect, test } from "bun:test";
import {
  assignVerdict, todoEndFor, verdictLine,
  type Claim, type Verification, type VerdictInput,
} from "../src/engine/verdict";

const A = "a".repeat(40);
const B = "b".repeat(40);

function claim(status: Claim["status"], over: Partial<Claim> = {}): Claim {
  return { status, summary: `summary ${status}`, ran: [], changed: [], ref: null, risks: [], assumptions: [], ...over };
}
function ver(result: Verification["result"], over: Partial<Verification> = {}): Verification {
  return {
    orderId: "o1", trigger: "settle", workKind: "feature", required: ["checks"], result,
    reason: `reason ${result}`, evidence: [], findings: [], startedAt: 1, endedAt: 2,
    headSha: A, envId: "env", ...over,
  };
}
const settled = { kind: "settled" } as const;
const cut = { kind: "cut", failure: "stall" } as const;

describe("assignVerdict (spec 4.1)", () => {
  test("row 1: no_task_end gives no verdict, whatever else is set", () => {
    for (const why of ["handed_off", "plan_held", "decision_open", "delivered", "no_report_tool"] as const) {
      expect(assignVerdict({ end: { kind: "no_task_end", why }, claim: claim("ready"), last: ver("pass") })).toBeUndefined();
    }
  });
  test("row 2: non-success claims pass through with their summary", () => {
    for (const s of ["blocked", "failed", "dropped"] as const) {
      expect(assignVerdict({ end: settled, claim: claim(s), last: ver("pass") })).toEqual({ verdict: s, reason: `summary ${s}` });
    }
  });
  test("row 2: handback uses handback.reason", () => {
    const c = claim("handback", { handback: { reason: "needs a human" } });
    expect(assignVerdict({ end: settled, claim: c })).toEqual({ verdict: "handback", reason: "needs a human" });
  });
  test("row 2 beats rows 3-13 (cut, settled, pass, fail)", () => {
    expect(assignVerdict({ end: cut, claim: claim("failed"), last: ver("pass"), headNow: A, treeClean: true })?.verdict).toBe("failed");
    expect(assignVerdict({ end: settled, claim: claim("blocked"), last: ver("fail") })?.verdict).toBe("blocked");
    expect(assignVerdict({ end: settled, claim: claim("dropped"), last: ver("pass"), headNow: B })?.verdict).toBe("dropped");
  });
  test("row 3: cut with no claim is unreported", () => {
    expect(assignVerdict({ end: cut })).toEqual({ verdict: "unreported", reason: "the run ended early: stall" });
  });
  test("row 4: cut, success claim, pass at headNow, clean tree keeps the claim", () => {
    for (const s of ["ready", "no_change_needed"] as const) {
      expect(assignVerdict({ end: cut, claim: claim(s), last: ver("pass"), headNow: A, treeClean: true }))
        .toEqual({ verdict: s, reason: "verified before the run ended" });
    }
  });
  test("row 5: cut, success claim otherwise is blocked", () => {
    const base: VerdictInput = { end: cut, claim: claim("ready") };
    const expected = { verdict: "blocked" as const, reason: "the run ended before verification finished: stall" };
    expect(assignVerdict(base)).toEqual(expected);
    expect(assignVerdict({ ...base, last: ver("pass"), headNow: B, treeClean: true })).toEqual(expected);
    expect(assignVerdict({ ...base, last: ver("pass"), headNow: A, treeClean: false })).toEqual(expected);
    expect(assignVerdict({ ...base, last: ver("fail"), headNow: A, treeClean: true })).toEqual(expected);
  });
  test("row 6: settled with no claim is unreported", () => {
    expect(assignVerdict({ end: settled, last: ver("pass") })).toEqual({ verdict: "unreported", reason: "no report" });
  });
  test("row 7: success claim, no verification is blocked", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready") })).toEqual({ verdict: "blocked", reason: "not verified" });
  });
  test("row 8: unavailable is blocked and flagged", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("unavailable", { reason: "git failed" }) }))
      .toEqual({ verdict: "blocked", reason: "git failed", unavailable: true });
  });
  test("row 9: blocked verification is blocked with its reason", () => {
    const r = assignVerdict({ end: settled, claim: claim("ready"), last: ver("blocked", { reason: "uncommitted changes" }) });
    expect(r).toEqual({ verdict: "blocked", reason: "uncommitted changes" });
    expect(r && "unavailable" in r).toBe(false);
  });
  test("row 10: failed verification is failed", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("fail", { reason: "check test failed" }) }))
      .toEqual({ verdict: "failed", reason: "check test failed" });
  });
  test("row 11: pass but HEAD moved is stale", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass"), headNow: B }))
      .toEqual({ verdict: "stale", reason: `HEAD moved after verification: ${A} → ${B}` });
  });
  test("row 11 comes before row 13 and before row 12", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass"), headNow: B })?.verdict).toBe("stale");
    expect(assignVerdict({ end: settled, claim: claim("no_change_needed"), last: ver("pass"), headNow: B })?.verdict).toBe("stale");
  });
  test("row 12: no_change_needed with pass", () => {
    expect(assignVerdict({ end: settled, claim: claim("no_change_needed"), last: ver("pass"), headNow: A }))
      .toEqual({ verdict: "no_change_needed", reason: "the reviewer agrees no change was needed" });
  });
  test("row 13: ready with pass counts passed checks and uses sha7", () => {
    const evidence: Verification["evidence"] = [
      { kind: "check", name: "test", source: "engine", ok: true },
      { kind: "check", name: "tsc", source: "engine", ok: true },
      { kind: "setup", name: "install", source: "engine", ok: true },
      { kind: "review", name: "review", source: "engine", ok: true },
    ];
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass", { evidence }), headNow: A }))
      .toEqual({ verdict: "ready", reason: `2 checks passed at ${"a".repeat(7)}` });
  });
  test("row 13: a pass with headNow unknown is not stale", () => {
    expect(assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass") })?.verdict).toBe("ready");
  });
});

describe("todoEndFor (spec 5)", () => {
  const v = (verdict: Parameters<typeof todoEndFor>[0]["verdict"], over = {}) => ({ verdict, reason: "r", ...over });
  const run = { transient: false };
  test("row 2: transient failure is kept unchanged, before anything else", () => {
    expect(todoEndFor(v("ready"), { failure: "stall", transient: true }, true)).toEqual({ ok: false, failure: "stall" });
    expect(todoEndFor(v("unreported"), { failure: "api:overloaded", transient: true }, false)).toEqual({ ok: false, failure: "api:overloaded" });
  });
  test("row 3: ready with acceptance complete is done", () => {
    expect(todoEndFor(v("ready"), run, true)).toEqual({ ok: true });
  });
  test("row 4: ready with acceptance open awaits acceptance", () => {
    expect(todoEndFor(v("ready"), run, false)).toEqual({ ok: true, awaitingAcceptance: true });
  });
  test("row 5: no_change_needed is done", () => {
    expect(todoEndFor(v("no_change_needed"), run, false)).toEqual({ ok: true });
  });
  test("row 6: blocked + unavailable is verify_unavailable", () => {
    expect(todoEndFor(v("blocked", { unavailable: true }), run, true)).toEqual({ ok: false, failure: "verify_unavailable" });
  });
  test("row 7: stale", () => {
    expect(todoEndFor(v("stale"), run, true)).toEqual({ ok: false, failure: "verdict:stale" });
  });
  test("row 8: anything else is verdict:<verdict>", () => {
    for (const x of ["blocked", "failed", "dropped", "handback", "unreported"] as const) {
      expect(todoEndFor(v(x), run, true)).toEqual({ ok: false, failure: `verdict:${x}` });
    }
  });
});

describe("verdictLine (spec 7.1)", () => {
  test("enforce: verdict and reason", () => {
    expect(verdictLine({ verdict: "ready", reason: "2 checks passed", claim: "ready" }, "enforce")).toBe("verdict: ready — 2 checks passed");
  });
  test("enforce: adds the claim when it differs", () => {
    expect(verdictLine({ verdict: "blocked", reason: "uncommitted changes", claim: "ready" }, "enforce"))
      .toBe("verdict: blocked — uncommitted changes (claimed ready)");
  });
  test("enforce: no claim adds nothing", () => {
    expect(verdictLine({ verdict: "unreported", reason: "no report" }, "enforce")).toBe("verdict: unreported — no report");
  });
  test("enforce: headSha is shown as sha7", () => {
    expect(verdictLine({ verdict: "ready", reason: "ok", claim: "ready", headSha: A }, "enforce")).toBe("verdict: ready — ok (at aaaaaaa)");
  });
  test("observe: undefined when claim equals verdict", () => {
    expect(verdictLine({ verdict: "ready", reason: "ok", claim: "ready" }, "observe")).toBeUndefined();
  });
  test("observe: differing claim", () => {
    expect(verdictLine({ verdict: "blocked", reason: "not verified", claim: "ready" }, "observe"))
      .toBe("claimed ready; Neo's check: blocked — not verified");
  });
  test("observe: no claim", () => {
    expect(verdictLine({ verdict: "unreported", reason: "no report" }, "observe"))
      .toBe("claimed nothing; Neo's check: unreported — no report");
  });
});

describe("row 13 with reproduction evidence (W2 T1)", () => {
  const checkEv = { kind: "check", name: "t", source: "engine", ok: true } as const;
  const repro = (ok: boolean) => ({ kind: "reproduction", name: "reproduced", source: "engine", ok }) as const;
  test("a passing reproduced item names the reproduction", () => {
    const r = assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass", { evidence: [checkEv, repro(true)] }), headNow: A });
    expect(r).toEqual({ verdict: "ready", reason: `1 checks passed at ${A.slice(0, 7)}; the regression test fails on the base commit and passes here` });
  });
  test("without it the reason is W1's text", () => {
    const r = assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass", { evidence: [checkEv] }), headNow: A });
    expect(r).toEqual({ verdict: "ready", reason: `1 checks passed at ${A.slice(0, 7)}` });
  });
  test("a failing reproduced item does not change the text", () => {
    const r = assignVerdict({ end: settled, claim: claim("ready"), last: ver("pass", { evidence: [checkEv, repro(false)] }), headNow: A });
    expect(r?.reason).toBe(`1 checks passed at ${A.slice(0, 7)}`);
  });
});

test("tester is a required and an evidence kind", async () => {
  const { isRequiredKind, isEvidenceKind } = await import("../src/engine/verdict");
  expect(isRequiredKind("tester")).toBe(true);
  expect(isEvidenceKind("tester")).toBe(true);
});
