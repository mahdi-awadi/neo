import { describe, expect, test } from "bun:test";
import { DEFAULT_VERIFY_CFG, type VerifyCfg } from "../src/engine/verify-cfg";
import type { OrderSize } from "../src/engine/order-size";
import type { ClaimStatus, RequiredKind, WorkKind } from "../src/engine/verdict";
import { impliedKinds, matchesAny, requiredEvidence, type ProfileInput, type ProfilePolicy } from "../src/engine/verify-profile";

const policy = (over: Partial<ProfilePolicy> = {}): ProfilePolicy => ({
  paths: { tests: ["tests/**", "**/*.test.ts"], docs: ["docs/**", "**/*.md"], ui: ["web/**"], migration: ["db/migrations/**"], contract: ["api/**"] },
  heldOut: false,
  ...over,
});
const input = (o: Partial<ProfileInput> & { workKind: WorkKind }): ProfileInput => ({
  size: "standard", claim: "ready" as ClaimStatus, touched: ["src/x.ts"], heldOutAvailable: false, autoItems: 0,
  cfg: DEFAULT_VERIFY_CFG, ...o,
});
const req = (o: Partial<ProfileInput> & { workKind: WorkKind }) => requiredEvidence(input(o));

describe("requiredEvidence table (4.2)", () => {
  // touched = a docs-only path so the union adds nothing but docs for non-docs kinds' rows we check via size
  const sizes: OrderSize[] = ["quick", "standard", "big"];
  const rows: Array<[WorkKind, RequiredKind[], RequiredKind[]]> = [
    // kind, required when review applies, required when it does not
    ["docs", ["checks"], ["checks"]],
    ["chore", ["checks"], ["checks"]],
    ["feature", ["checks", "review"], ["checks"]],
    ["bug", ["checks", "review"], ["checks"]],
    ["ui", ["captures", "checks", "review"], ["captures", "checks"]],
    ["migration", ["checks", "migration", "review"], ["checks", "migration"]],
    ["contract", ["checks", "contract", "review"], ["checks", "contract"]],
  ];
  for (const [kind, withReview, without] of rows) {
    for (const size of sizes) {
      test(`${kind} at ${size}`, () => {
        // a path that is code but implies only `feature`; for docs/chore use a test path (implies nothing)
        const touched = ["tests/a.ts"]; // a test path implies no kind, so only the declared row counts
        const got = req({ workKind: kind, size, touched, policy: policy() });
        expect(got).toEqual(size === "quick" ? without : withReview);
      });
    }
  }
  test("investigate needs nothing", () => {
    expect(req({ workKind: "investigate", touched: ["tests/a.ts"], policy: policy() })).toEqual([]);
  });
});

describe("union (step 1)", () => {
  test("1.5.2 declared docs + touched src/x.ts -> checks + review", () => {
    expect(req({ workKind: "docs", touched: ["src/x.ts"], policy: policy() })).toEqual(["checks", "review"]);
  });
  test("1.5.2 declared feature + a path under paths.ui -> + captures", () => {
    expect(req({ workKind: "feature", touched: ["web/page.tsx"], policy: policy() })).toEqual(["captures", "checks", "review"]);
  });
  test("1.5.2 declared ui with only docs touched still needs captures", () => {
    expect(req({ workKind: "ui", touched: ["docs/a.md"], policy: policy() })).toEqual(["captures", "checks", "review"]);
  });
  test("migration and contract paths imply their kinds", () => {
    expect(req({ workKind: "chore", touched: ["db/migrations/1.sql", "api/x.proto"], policy: policy() }))
      .toEqual(["checks", "contract", "migration", "review"]);
  });
  test("only docs paths imply docs (checks only), default globs without a policy", () => {
    expect(req({ workKind: "docs", touched: ["README.md"] })).toEqual(["checks"]);
    expect(impliedKinds(["README.md", "docs/x/y.png"], undefined, DEFAULT_VERIFY_CFG.pathKinds.docs)).toEqual(["docs"]);
  });
  test("a test-only change implies nothing", () => {
    expect(impliedKinds(["tests/a.test.ts"], policy().paths, ["**/*.md"])).toEqual([]);
  });
  test("code plus docs implies feature, not docs", () => {
    expect(impliedKinds(["src/a.ts", "docs/a.md"], policy().paths, [])).toEqual(["feature"]);
  });
  test("the union never removes evidence a declared kind required", () => {
    for (const k of ["feature", "bug", "ui", "migration", "contract", "docs", "chore"] as WorkKind[]) {
      const base = new Set(req({ workKind: k, touched: ["tests/a.ts"], size: "big", policy: policy() }));
      const withMore = req({ workKind: k, touched: ["tests/a.ts", "README.md", "src/z.ts"], size: "big", policy: policy() });
      for (const r of base) expect(withMore).toContain(r);
    }
  });
});

describe("empty change (step 2)", () => {
  test("finding 1: an empty change keeps its checks for a success claim", () => {
    expect(req({ workKind: "docs", touched: [], policy: policy() })).toEqual(["checks"]);
    expect(req({ workKind: "investigate", touched: [], policy: policy() })).toEqual([]);
  });
  test("a no_change_needed claim keeps checks and gets review", () => {
    expect(req({ workKind: "feature", claim: "no_change_needed", touched: [], size: "quick", policy: policy() })).toEqual(["checks", "review"]);
  });
});

describe("review (step 3)", () => {
  test("below minSize is dropped, at or above is kept", () => {
    expect(req({ workKind: "feature", size: "quick" })).toEqual(["checks"]);
    expect(req({ workKind: "feature", size: "standard" })).toEqual(["checks", "review"]);
    expect(req({ workKind: "feature", size: "big" })).toEqual(["checks", "review"]);
  });
  test("minSize big keeps review only for big", () => {
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, minSize: "big" } };
    expect(req({ workKind: "feature", size: "standard", cfg })).toEqual(["checks"]);
    expect(req({ workKind: "feature", size: "big", cfg })).toEqual(["checks", "review"]);
  });
  test("disabled drops review", () => {
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
    expect(req({ workKind: "feature", size: "big", cfg })).toEqual(["checks"]);
  });
  test("no_change_needed always requires review, even when disabled or quick", () => {
    const cfg: VerifyCfg = { ...DEFAULT_VERIFY_CFG, review: { ...DEFAULT_VERIFY_CFG.review, enabled: false } };
    expect(req({ workKind: "docs", claim: "no_change_needed", size: "quick", cfg, touched: ["docs/a.md"] })).toEqual(["checks", "review"]);
  });
  test("side lanes read-only, ops, test are investigate; code lane keeps the declared kind", () => {
    for (const laneKind of ["read-only", "ops", "test"] as const) {
      expect(req({ workKind: "feature", laneKind, touched: [] })).toEqual([]);
    }
    expect(req({ workKind: "feature", laneKind: "code", size: "big" })).toEqual(["checks", "review"]);
  });
});

describe("held-out and acceptance (steps 4, 5)", () => {
  test("heldout needs policy flag, available suite and a non-test path", () => {
    const p = policy({ heldOut: true });
    expect(req({ workKind: "feature", policy: p, heldOutAvailable: true })).toContain("heldout");
    expect(req({ workKind: "feature", policy: p, heldOutAvailable: false })).not.toContain("heldout");
    expect(req({ workKind: "feature", policy: policy(), heldOutAvailable: true })).not.toContain("heldout");
    expect(req({ workKind: "feature", policy: p, heldOutAvailable: true, touched: ["tests/a.test.ts"] })).not.toContain("heldout");
  });
  test("acceptance when there are required-auto items", () => {
    expect(req({ workKind: "feature", autoItems: 2 })).toContain("acceptance");
    expect(req({ workKind: "feature", autoItems: 0 })).not.toContain("acceptance");
  });
  test("result is sorted and unique", () => {
    const got = req({ workKind: "ui", autoItems: 1, policy: policy({ heldOut: true }), heldOutAvailable: true, touched: ["web/a.tsx", "src/b.ts"] });
    expect(got).toEqual([...new Set(got)].sort());
  });
});

describe("matchesAny", () => {
  test("globs and invalid patterns", () => {
    expect(matchesAny("docs/a/b.md", ["docs/**"])).toBe(true);
    expect(matchesAny("src/a.ts", ["docs/**"])).toBe(false);
    expect(matchesAny("src/a.ts", ["[", "src/*.ts"])).toBe(true);
  });
});

describe("bug profile (W2 T13, AC 2.1.1)", () => {
  const sizes: OrderSize[] = ["quick", "standard", "big"];
  const claims: ClaimStatus[] = ["ready", "no_change_needed"];
  for (const size of sizes) {
    for (const claim of claims) {
      test(`bug + flag adds reproduction: ${claim} at ${size}`, () => {
        const o = { workKind: "bug" as WorkKind, size, claim, touched: ["tests/a.ts"], policy: policy() };
        const base = req(o);
        const got = req({ ...o, bug: true });
        expect(got).toEqual([...base, "reproduction" as RequiredKind].sort());
      });
      test(`bug without the flag is W1's set: ${claim} at ${size}`, () => {
        const o = { workKind: "bug" as WorkKind, size, claim, touched: ["tests/a.ts"], policy: policy() };
        expect(req({ ...o, bug: false })).toEqual(req(o));
        expect(req(o)).not.toContain("reproduction");
      });
    }
  }
  test("a read-only lane with work kind bug adds nothing", () => {
    const o = { workKind: "bug" as WorkKind, laneKind: "read-only" as const, touched: ["tests/a.ts"], policy: policy() };
    expect(req({ ...o, bug: true })).toEqual(req(o));
    expect(req({ ...o, bug: true })).not.toContain("reproduction");
  });
  test("a feature order with the flag has no reproduction", () => {
    expect(req({ workKind: "feature", bug: true, touched: ["src/x.ts"], policy: policy() })).not.toContain("reproduction");
  });
});

describe("requiredEvidence with revision (W5 T18, AC I.1)", () => {
  test("a UI, a migration and a contract file give checks, migration, contract only", () => {
    const got = req({ workKind: "chore", revision: true, size: "big", bug: true, trailers: true, autoItems: 2, heldOutAvailable: true,
      touched: ["web/a.tsx", "db/migrations/001.sql", "api/x.ts"], policy: policy({ heldOut: true }) });
    expect(got).toEqual(["checks", "contract", "migration"]);
  });
  test("a no-claim change still needs checks, and a no_change_needed claim adds no review", () => {
    expect(req({ workKind: "feature", revision: true, claim: "no_change_needed", touched: ["src/x.ts"], policy: policy() })).toEqual(["checks"]);
    expect(req({ workKind: "chore", revision: true, touched: [], policy: policy() })).toEqual(["checks"]);
  });
});

describe("tester (ADR-0115 P1b T9)", () => {
  const on = { ...DEFAULT_VERIFY_CFG, tester: { ...DEFAULT_VERIFY_CFG.tester, enabled: true } };
  test("tester required only with tester items and the knob", () => {
    expect(req({ workKind: "ui", testerItems: 2, cfg: on, policy: policy() })).toContain("tester");
    expect(req({ workKind: "ui", testerItems: 0, cfg: on, policy: policy() })).not.toContain("tester");
    expect(req({ workKind: "ui", testerItems: 2, policy: policy() })).not.toContain("tester"); // knob off (default)
    expect(req({ workKind: "ui", testerItems: 2, tester: true, policy: policy() })).toContain("tester"); // project knob wins
    expect(req({ workKind: "ui", testerItems: 2, tester: false, cfg: on, policy: policy() })).not.toContain("tester");
    expect(req({ workKind: "ui", policy: policy() })).toEqual(req({ workKind: "ui", testerItems: 0, policy: policy() }));
  });
});
