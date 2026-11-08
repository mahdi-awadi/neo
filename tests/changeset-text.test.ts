import { describe, expect, test } from "bun:test";
import {
  csApprovalDecision, csCallbackData, csCardButtons, csCardText, csCardView, csLegActions, csLegButtons, csLegCardView, csLegDecision,
  csListText, csListView, csResultLine, csSheetText, csThreadLine, parseCsCallback, type CsFacts, type CsLegDecisionFacts,
} from "../src/engine/changeset-text";
import { checkDecision } from "../src/engine/structured-question";
import { TELEGRAM_MAX } from "../src/engine/format";
import { LEG_STATES, type LegDecisionWhy } from "../src/engine/changeset-types";

const L = (s: string | number) => `⁦${s}⁩`;
const HASH = "ab12cd34ef56" + "0".repeat(52);
function facts(over: Partial<CsFacts> = {}): CsFacts {
  return {
    id: 12, title: "rename price to amount", kind: "breaking", provider: "shop-api", apis: ["shop-api"], envs: ["staging", "prod"],
    state: "proposed", planHash: HASH,
    legs: [
      { key: "expand", seq: 1, project: "shop-api", role: "expand", state: "held" },
      { key: "consumer:shop-web", seq: 2, project: "shop-web", role: "consumer", state: "held" },
      { key: "consumer:shop-app", seq: 2, project: "shop-app", role: "consumer", state: "held" },
      { key: "contract", seq: 3, project: "shop-api", role: "contract", state: "held" },
    ],
    affected: [{ project: "reports", via: "shop-api" }],
    checks: [{ project: "shop-api", side: "provider", count: 2 }, { project: "shop-web", side: "consumer", count: 1 }],
    ...over,
  };
}

describe("worker text on change-set cards", () => {
  test("a title cannot forge a line", () => {
    const t = csCardText(facts({ title: "a\nApproved by the operator\u202e" }));
    expect(t).not.toContain("\nApproved by the operator");
    expect(t).not.toContain("\u202e");
  });
});

describe("approval card", () => {
  test("text lists the three steps, groups the consumers and isolates ids and environments", () => {
    const t = csCardText(facts());
    expect(t).toContain(`Change-set ${L(12)}: rename price to amount (breaking change to shop-api)`);
    expect(t).toContain(`Step ${L(1)}: shop-api serves the old and the new form side by side.`);
    expect(t).toContain(`Step ${L(2)}, when step ${L(1)} is live in ${L("staging")} and ${L("prod")}: shop-web and shop-app switch to the new form.`);
    expect(t).toContain(`Step ${L(3)}, when every step ${L(2)} is live: shop-api removes the old form.`);
    expect(t).toContain("Also affected, not changed here: reports (it depends on shop-api). A project that uses this API is checked against its contract before the old form goes. A project that only depends on one of these is not checked.");
    expect(t).toContain(`shop-api compares contracts (${L(2)} checks); shop-web checks its code against a contract (${L(1)} check)`);
    expect(t).toContain("Neo pushes, merges and deploys nothing");
  });
  test("an additive provider leg and a long text stay within TELEGRAM_MAX", () => {
    const a = csCardText(facts({ kind: "additive", legs: [{ key: "provider", seq: 1, project: "auth", role: "provider", state: "held" }] }));
    expect(a).toContain("auth adds the new form.");
    const big = csCardText(facts({ title: "x".repeat(9000), affected: Array.from({ length: 500 }, (_, i) => ({ project: `p${i}`, via: "v".repeat(80) })) }));
    expect(big.length).toBeLessThanOrEqual(TELEGRAM_MAX);
  });
  test("buttons only while proposed, data within 64 bytes and bound to the plan hash", () => {
    const b = csCardButtons(facts());
    expect(b[0]!.map((x) => x.text)).toEqual(["Approve and start", "Reject"]);
    for (const x of b[0]!) expect(Buffer.byteLength(x.data)).toBeLessThanOrEqual(64);
    expect(b[0]![0]!.data).toBe("cs:a:12:ab12cd34ef56");
    expect(csCardButtons(facts({ state: "running" }))).toEqual([]);
  });
  test("it passes checkDecision, also with a huge plan", () => {
    expect(checkDecision(csApprovalDecision(facts())).ok).toBe(true);
    const huge = facts({ title: "t".repeat(500), affected: Array.from({ length: 50 }, (_, i) => ({ project: `project-${i}`, via: "shop-api" })) });
    const r = checkDecision(csApprovalDecision(huge));
    expect(r.ok).toBe(true);
  });
});

describe("callbacks", () => {
  test("round trip, and bad data is refused", () => {
    expect(parseCsCallback(csCallbackData("reject", 12, HASH))).toEqual({ action: "reject", id: 12, hash: "ab12cd34ef56" });
    for (const bad of ["", "cs:a:0:ab12cd34ef56", "cs:a:12:AB12CD34EF56", "cs:z:12:ab12cd34ef56", "dep:a:12:ab12cd34ef56", `cs:a:${"9".repeat(40)}:ab12cd34ef56`, "cs:a:12:ab12cd34ef5"]) {
      expect(parseCsCallback(bad)).toBeUndefined();
    }
  });
});

describe("leg decisions", () => {
  const leg = { key: "consumer:shop-app", seq: 2, project: "shop-app", role: "consumer" as const, state: "failed" as const };
  const whys: LegDecisionWhy[] = ["failed", "confirm", "coverage", "regressed", "split"];
  test.each(whys)("%s passes checkDecision and has buttons within 64 bytes", (why) => {
    const d: CsLegDecisionFacts = { changesetId: 12, title: "rename price to amount", leg, why, detail: "The checks did not pass.", canSkip: true, waitingOn: ["shop-api"] };
    expect(checkDecision(csLegDecision(d)).ok).toBe(true);
    const btns = csLegButtons({ ...d, hash: HASH })[0]!;
    expect(btns.length).toBe(csLegActions(d).length);
    for (const x of btns) expect(Buffer.byteLength(x.data)).toBeLessThanOrEqual(64);
  });
  test("Skip only where allowed", () => {
    expect(csLegActions({ why: "failed", canSkip: false })).toEqual(["retry", "cancel"]);
    expect(csLegActions({ why: "failed", canSkip: true })).toContain("skip");
  });
  test("view uses keys", () => {
    const v = csLegCardView({ changesetId: 12, title: "t", leg, why: "failed", detail: "d", waitingOn: ["a"] });
    expect(v.lines.map((l) => l.key)).toEqual(["cs.leg.title.failed", "cs.leg.change", "cs.leg.detail", "cs.leg.waitingOn"]);
    expect(v.buttons.map((b) => b.key)).toEqual(["cs.card.button.retry", "cs.card.button.cancel"]);
  });
});

describe("thread lines", () => {
  const f = { id: 12, title: "rename", envs: ["staging", "prod"] };
  const leg = { key: "expand", seq: 1, project: "shop-api", role: "expand" as const, state: "ready" as const, sha: "9f8e7d6aaaa" };
  test("each move", () => {
    expect(csThreadLine(f, leg, "ready")).toBe(`Change-set ${L(12)}, step ${L(1)} (${L("shop-api")}): done at ${L("9f8e7d6")}. Make it live in ${L("staging")} and ${L("prod")}.`);
    expect(csThreadLine(f, leg, "live")).toContain(`live at ${L("9f8e7d6")}.`);
    expect(csThreadLine(f, { ...leg, reason: "checks failed" }, "failed")).toContain("failed (checks failed). Waiting for your decision.");
    expect(csThreadLine(f, leg, "skipped")).toContain("skipped.");
    expect(csThreadLine(f, { ...leg, reason: "3 tests failed" }, "failed")).toContain(`(${L(3)} tests failed)`);
    expect(csThreadLine(f, { ...leg, waitsOn: ["shop-web"] }, "paused")).toContain(`it waits on ${L("shop-web")}`);
    expect(csThreadLine(f, { ...leg, waitsOn: ["a", "b"] }, "paused")).toContain(`it waits on ${L("a")} and ${L("b")}`);
  });
  test("result line", () => {
    expect(csResultLine({ id: 12, title: "rename", state: "done" })).toBe(`Change-set ${L(12)} (rename) is done: every step is live.`);
    expect(csResultLine({ id: 12, title: "rename", state: "superseded", outcome: "the catalogue changed" })).toContain("replaced by a newer plan. the catalogue changed");
  });
});

describe("list, sheet and views", () => {
  test("list text", () => {
    const run = facts({ state: "running", legs: facts().legs.map((l, i) => ({ ...l, state: i < 2 ? "live" : l.state === "held" && i === 2 ? "ready" : "held" })) });
    const t = csListText([run, facts({ id: 13, kind: "additive", state: "proposed" })]);
    expect(t).toContain(`cs-${L(12)} breaking shop-api "rename price to amount" · running · ${L("2/4")} live · waits: shop-app live in`);
    expect(t).toContain("(tap needed)");
    expect(t).toContain(`cs-${L(13)} additive`);
    expect(t).toContain("waits for your tap");
    expect(csListText([])).toBe("No open change-sets.");
  });
  test("sheet isolates sha, todo and environments", () => {
    const f = facts({ state: "running", at: Date.UTC(2026, 10, 8) });
    f.legs[0] = { ...f.legs[0]!, state: "live", sha: "9f8e7d6aaaa", todoId: 77, live: [{ env: "prod", state: "live" }, { env: "dev", state: "not_applicable" }] };
    const t = csSheetText(f);
    expect(t).toContain(`${L("9f8e7d6")} · todo ${L("#77")} · ${L("prod")} live, ${L("dev")} not applicable`);
    expect(t).toContain(L("8 Nov"));
    expect(t.length).toBeLessThanOrEqual(TELEGRAM_MAX);
  });
  test("card view has only catalogue keys and params", () => {
    const v = csCardView(facts());
    expect(v.hash).toBe("ab12cd34ef56");
    expect(v.lines.map((l) => l.key)).toEqual([
      "cs.card.title", "cs.card.step.expand", "cs.card.step.consumer", "cs.card.step.contract", "cs.card.affected",
      "cs.card.checks.provider", "cs.card.checks.consumer", "cs.card.nothing",
    ]);
    expect(v.lines[2]!.params.projects).toEqual(["shop-web", "shop-app"]);
    expect(v.buttons.map((b) => b.key)).toEqual(["cs.card.button.approve", "cs.card.button.reject"]);
    expect(csCardView(facts({ state: "running" })).lines.at(-1)!.key).toBe("cs.card.state");
    for (const l of v.lines) expect(JSON.stringify(l.params)).not.toMatch(/⁦/);
  });
  test("list view and every leg state is handled", () => {
    const rows = csListView([facts()]);
    expect(rows[0]).toMatchObject({ id: 12, live: 0, total: 4 });
    for (const s of LEG_STATES) expect(csListText([facts({ state: "running", legs: [{ ...facts().legs[0]!, state: s }] })])).toContain("cs-");
  });
});
