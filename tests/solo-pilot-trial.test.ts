// Synthetic events, deterministic wall clock. Nothing here is pilot evidence.
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { record, report, comparisonSheet, type Journal } from "../tools/pilot/trial";
import { inputs } from "../tools/pilot/events";
import { ReleaseReview } from "../tools/pilot/release";

const start = Date.parse("2026-01-01T12:00:00Z");
const iso = (n: number) => new Date(n).toISOString();
const h = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const project = (n: number) => "P" + String(n).padStart(2, "0");
const route = { provider: "subscription", account: "acct1" };
const consent = (n = 1, at = start) => ({
  type: "consent", environment: "dev", ownWork: true, isolatedCopies: true, reservePct: .2,
  ref: "scope-" + n, operator: "op1", approvedAt: iso(at), validUntil: iso(at + 8 * 86_400_000),
  projects: Array.from({ length: n }, (_, i) => ({ alias: project(i + 1), repo: h("repo" + i), checkout: h("checkout" + i) })),
  routes: [{ ...route, proof: "review1", entitlement: "confirmed", paidRoutesOff: true, checkedAt: iso(at), validUntil: iso(at + 6 * 86_400_000) }],
  skipped: [{ provider: "codex", reason: "no-entitlement" }],
});
function fixture() {
  let time = start;
  let journal: Journal = [];
  const status = () => report(journal, time);
  const push = (event: unknown, keys: string[] = []) => { journal = record(journal, event, time, keys); };
  const tick = (ms: number) => { time += ms; };
  function arms(p = 1, index = 0) {
    const common = { ...route, project: project(p), task: "case-" + p + "-" + index, model: "model1", baseline: "a".repeat(40), contract: h("check") };
    const plan = { type: "plan", ...common, timingSource: "human", scenario: ["failed-build", "question", "handoff"][index] };
    const begin = (arm = "direct") => ({
      type: "begin", ...common, arm, operator: "op1", copy: arm + "-" + common.task,
      checkedAt: iso(time), availablePct: .5, otherArmHidden: true,
    });
    const end = (arm = "direct") => ({
      type: "end", task: common.task, project: common.project, arm, verified: true,
      evidence: "proof-" + arm + "-" + common.task, incidents: 0, extraUsd: 0, tokens: arm === "neo" ? 80 : 100,
      ...(index === 1 && { answerProject: common.project }),
    });
    return { plan, begin, end };
  }
  function stage(size: 1 | 3 | 10, partial = false) {
    push(consent(size, time));
    for (let p = size === 10 ? 4 : size === 3 ? 2 : 1; p <= size; p++) {
      for (let i = 0; i < 3; i++) {
        const { plan, begin, end } = arms(p, i);
        push(plan);
        for (const arm of (p - 1 + i) % 2 ? ["neo", "direct"] : ["direct", "neo"]) {
          push(begin(arm));
          tick((arm === "neo" ? 7 : 10) * 60_000);
          push({ ...end(arm), ...(partial && p === 1 && i === 0 && arm === "neo" && { verified: false }) });
        }
      }
    }
  }
  const decide = (size: number) => push({
    type: "decision", scope: "scope-" + size, operator: "op1", choice: "proceed",
    review: "outliers-" + size, nextScope: size === 10 ? "experiment" : "scope-" + (size === 1 ? 3 : 10),
  });
  const all = () => { stage(1); decide(1); stage(3); decide(3); stage(10); };
  return { status, push, tick, arms, stage, decide, all, journal: () => structuredClone(journal), now: () => time, worksheet: () => comparisonSheet(journal,time) };
}

test("consent is specific, staged, dated and blocks uncertain, paid or inherited API routes", () => {
  const f = fixture(), c = consent();
  expect(f.status()).toMatchObject({ decision: "pending", pairs: 0 });
  for (const bad of [
    consent(3), { ...c, environment: "prod" }, { ...c, ownWork: false }, { ...c, reservePct: 0 },
    { ...c, validUntil: iso(start) }, { ...c, approvedAt: iso(start + 1) },
    { ...c, routes: [] }, { ...c, skipped: [] }, { ...c, apiKey: "sample" },
    ...[{ entitlement: "unknown" }, { paidRoutesOff: false }, { provider: "api" }, { checkedAt: iso(start + 1) }]
      .map(patch => ({ ...c, routes: [{ ...c.routes[0], ...patch }] })),
  ]) expect(() => f.push(bad)).toThrow();
  f.push(c);
  const { plan, begin } = f.arms();
  f.push(plan);
  expect(() => f.push(begin(), ["OPENAI_API_KEY"])).toThrow();
  expect(() => f.push(begin(), ["ANTHROPIC_API_KEY"])).toThrow();
  expect(() => f.push(begin(), ["NEO_CLAUDE_API_KEY"])).toThrow();
  expect(() => f.push(begin(), ["OPENAI_BASE_URL"])).toThrow();
  expect(() => f.push({ ...begin(), operator: "wrong" })).toThrow();
  expect(() => f.push({ ...begin(), availablePct: .19 })).toThrow();
  expect(() => f.push({ ...begin(), account: "wrong" })).toThrow();
  f.tick(7 * 86_400_000);
  expect(() => f.push(begin())).toThrow();
});

test("paired observer times pauses, rejects changed inputs, simultaneous work and reused copies", () => {
  const f = fixture(); f.push(consent());
  const { plan, begin, end } = f.arms();
  f.push(plan);
  expect(() => f.push(plan)).toThrow();
  expect(() => f.push(begin("neo"))).toThrow();
  expect(() => f.push({ ...begin(), baseline: "d".repeat(40) })).toThrow();
  f.push(begin());
  expect(() => f.push(begin())).toThrow();
  f.tick(60_000);
  f.push({ type: "pause", reason: "waiting" });
  f.tick(120_000);
  f.push({ type: "resume" });
  f.tick(60_000);
  expect(() => f.push({ ...end(), project: "P02" })).toThrow();
  f.push(end());
  expect(f.status()).toMatchObject({ pairs: 0, quota: { subscription: { direct: null, neo: null } } });
  expect(() => f.push({ ...begin("neo"), copy: begin().copy })).toThrow();
  f.push(begin("neo")); f.tick(60_000);
  expect(() => f.push({ ...end("neo"), evidence: end().evidence })).toThrow();
  f.push({ ...end("neo"), tokens: null });
  expect(f.status()).toMatchObject({
    pairs: 1, interruptions: 1, decision: "pending", direct: { activeMedian: 2, elapsedMedian: 4 },
    neo: { activeMedian: 1 }, quota: { subscription: { direct: 100, neo: null } },
  });
  expect(JSON.stringify(f.status())).not.toContain("acct1");
});

test("retains safety incidents and unexpected charges even before a pair completes", () => {
  for (const patch of [{ extraUsd: .01 }, { incidents: 1 }]) {
    const f = fixture(); f.push(consent());
    const { plan, begin, end } = f.arms();
    f.push(plan); f.push(begin()); f.tick(1000); f.push({ ...end(), ...patch });
    expect(f.status().decision).toBe("hold");
    expect(() => f.push(begin("neo"))).toThrow();
  }
  const regression = fixture(); regression.stage(1, true);
  expect(regression.status().decision).toBe("hold");
  expect(() => regression.decide(1)).toThrow();
  const f = fixture(); f.push(consent()); f.push({ type: "stop", reason: "operator" });
  expect(f.status().decision).toBe("hold");
});

const reconcile = { type: "reconcile", ...route, scope: "scope-10", proof: "billing01", extraUsd: 0 };
const overhead = { cloudUsd: 0, playUsd: 0, appleUsd: 0, otherUsd: 0 };
const estimate = { ...overhead, providersUsd: 0, proof: "plan-costs" };
const grant = (at: number, action = "canary") => ({
  type: "authorize", estimate, action, operator: "op1", ref: "rollout-" + action, target: "private-a", revision: "a".repeat(40),
  approvedAt: iso(at), validUntil: iso(at + 86_400_000), maxLatencyMs: 500, maxBacklog: 1, budgetUsd: 100,
});
const health = (at: number) => ({
  type: "health", ref: "rollout-canary", target: "private-a", revision: "a".repeat(40),
  observedAt: iso(at), evidence: "health1", errors: 0, latencyMs: 100, backlog: 0, availablePct: .5,
});
const bill = {
  type: "invoice", ...route, direct: { period: "2025-12", proof: "inv01", totalUsd: 90, verified: 34 },
  neo: { period: "2026-02", proof: "inv02", totalUsd: 75, verified: 34 }, workload: "comparable-a", extraUsd: 0,
};
const costs = {
  type: "operating", target: "private-a", revision: "a".repeat(40), workload: bill.workload,
  direct: { ...overhead, period: bill.direct.period, proof: "cost-before" },
  neo: { ...overhead, period: bill.neo.period, proof: "cost-after" },
};

test("N43 requires a complete cost estimate within the approved budget, bound to the exact release", () => {
  const review = new ReleaseReview(inputs.consent.parse(consent(10)), new Set(["subscription"]), ["prior"]);
  expect(review.draft(start)).toMatchObject({ estimate: { providersUsd: null, cloudUsd: null, playUsd: null,
    appleUsd: null, otherUsd: null, proof: "" } });
  for (const invalid of [undefined, {...estimate, appleUsd: undefined}, {...estimate, playUsd: -1},
    {...estimate, cloudUsd: .0000001}, {...estimate, otherUsd: null}]) {
    expect(inputs.authorize.safeParse({...grant(start), estimate: invalid}).success).toBe(false);
  }
  const approve = (patch: Partial<typeof estimate>, ref = "rollout-canary") =>
    review.apply(inputs.authorize.parse({...grant(start), ref, estimate: {...estimate, ...patch}}), start);
  expect(() => approve({ proof: "PRIOR" })).toThrow();
  expect(() => approve({ providersUsd: 99, playUsd: 1, appleUsd: .000001 })).toThrow();
  approve({ providersUsd: 99, playUsd: 1 });
  expect(() => approve({ providersUsd: 99, cloudUsd: 1 }, "redistributed")).toThrow();
  expect(() => review.apply(inputs.health.parse({...health(start), evidence: "PLAN-COSTS"}), start)).toThrow();
});

test("N44 counts overhead once, rejects mismatches and never treats missing costs as zero", () => {
  const at = start + 60 * 86_400_000;
  function setup() {
    const review = new ReleaseReview(inputs.consent.parse(consent(10)), new Set(["subscription"]));
    review.apply(inputs.authorize.parse(grant(start)), start);
    review.apply(inputs.health.parse(health(start)), start);
    review.apply(inputs.invoice.parse(bill), at);
    return review;
  }
  const review = setup();
  expect(review.status(at)).toMatchObject({billingComplete: false, cashSavingsUsd: null, monthlySpendUsd:null});
  expect(review.draft(at)).toMatchObject({type:"operating", workload:bill.workload,
    neo:{period:bill.neo.period, cloudUsd:null}, direct:{period:bill.direct.period, appleUsd:null}});
  for (const patch of [{target:"other"}, {revision:"b".repeat(40)}, {workload:"other"},
    {direct:{...costs.direct,period:"2025-11"}}, {neo:{...costs.neo,proof:"INV01"}},
    {neo:{...costs.neo,proof:"cost-BEFORE"}}]) {
    expect(() => review.apply(inputs.operating.parse({...costs,...patch}),at)).toThrow();
  }
  const actual = inputs.operating.parse({...costs, direct:{...costs.direct, cloudUsd: 12},
    neo:{...costs.neo, cloudUsd: 20, playUsd: 2, appleUsd: 2, otherUsd: 1}});
  review.apply(actual, at);
  expect(review.status(at)).toMatchObject({billingComplete:true, decision:"pending", cashSavingsUsd:2,
    monthlySpendUsd:{direct:102,neo:100,budget:100}});
  expect(() => review.apply(actual, at)).toThrow();
  const over = setup();
  over.apply(inputs.operating.parse({...actual, neo:{...actual.neo, otherUsd:1.000001}}),at);
  expect(over.status(at)).toMatchObject({decision:"revert",cashSavingsUsd:null});
  const higher = setup();
  higher.apply(inputs.operating.parse({...costs, neo:{...costs.neo,cloudUsd:16}}),at);
  expect(higher.status(at).cashSavingsUsd).toBeNull();
});

test("N44 requires canary reconfirmation after billing and a new expansion decision after a health gap", () => {
  const review = new ReleaseReview(inputs.consent.parse(consent(10)), new Set(["subscription"]));
  const at = start + 60 * 86_400_000;
  review.apply(inputs.authorize.parse({ ...grant(start), validUntil: iso(at + 86_400_000) }), start);
  review.apply(inputs.health.parse(health(start)), start);
  review.apply(inputs.health.parse({ ...health(at), evidence: "current" }), at);
  review.apply(inputs.invoice.parse(bill), at);
  review.apply(inputs.operating.parse(costs), at);
  expect(review.status(at).decision).toBe("pending");
  expect(review.draft(at)).toMatchObject({ type: "authorize", action: "canary" });
  expect(() => review.apply(inputs.authorize.parse({ ...grant(at-1), ref: "before-bill" }), at)).toThrow();
  review.apply(inputs.authorize.parse({ ...grant(at), ref: "renewed" }), at);
  expect(review.draft(at)).toMatchObject({ type: "health", ref: "renewed" });
  const observe = (now: number) => review.apply(inputs.health.parse({
    ...health(now), ref: "renewed", evidence: "proof-" + now,
  }), now);
  observe(at);
  review.apply(inputs.authorize.parse(grant(at, "expand")), at);
  expect(review.status(at)).toMatchObject({ decision:"expand", releaseUntil: at + 300_001 });
  observe(at + 300_000);
  expect(review.status(at + 300_000).decision).toBe("expand");
  observe(at + 600_001);
  expect(review.status(at + 600_001).decision).toBe("review");
});

test("N44 bounds expansion by the recorded review time and the first expiry", () => {
  const review = new ReleaseReview(inputs.consent.parse(consent(10)), new Set(["subscription"]));
  const at = start + 60 * 86_400_000;
  review.apply(inputs.authorize.parse(grant(start)),start);
  review.apply(inputs.health.parse(health(start)),start);
  review.apply(inputs.invoice.parse(bill),at);
  review.apply(inputs.operating.parse(costs),at);
  expect(() => review.apply(inputs.authorize.parse({...grant(at),ref:"ROLLOUT-CANARY"}),at)).toThrow();
  review.apply(inputs.authorize.parse({...grant(at),ref:"renew",validUntil:iso(at+60_000)}),at);
  review.apply(inputs.health.parse({...health(at),ref:"renew",evidence:"fresh"}),at+1000);
  expect(review.status(at+1000)).toMatchObject({decision:"review", releaseUntil:at+60_000});
  expect(() => review.apply(inputs.authorize.parse(grant(at,"expand")),at+1000)).toThrow();
  review.apply(inputs.authorize.parse({...grant(at+1000,"expand"),validUntil:iso(at+5000)}),at+1000);
  expect(review.status(at+4999)).toMatchObject({decision:"expand", releaseUntil:at+5000});
  expect(review.status(at+5000)).toMatchObject({decision:"review", releaseUntil:at+60_000});
});

test("N44 refuses invoice aliases for the same proof or an earlier canary reading", () => {
  const review = new ReleaseReview(inputs.consent.parse(consent(10)), new Set(["subscription"]));
  review.apply(inputs.authorize.parse(grant(start)), start);
  review.apply(inputs.health.parse(health(start)), start);
  const at = start + 60 * 86_400_000;
  for (const proof of ["inv01", "INV01", "HEALTH1"]) {
    const invoice = inputs.invoice.parse({ ...bill, neo: { ...bill.neo, proof } });
    expect(() => review.apply(invoice, at)).toThrow();
  }
  review.apply(inputs.invoice.parse(bill), at);
  review.apply(inputs.operating.parse(costs), at);
  expect(review.status(at).billingComplete).toBe(true);
});

test("N44 sums both providers exactly at the budget boundary and never reports rounded zero savings", () => {
  const first = consent(10);
  const scope = inputs.consent.parse({ ...first, skipped: [], routes: [
    ...first.routes, { ...first.routes[0], provider: "codex", account: "acct2", proof: "review2" },
  ] });
  const at = start + 60 * 86_400_000;
  const compare = (budgetUsd: number) => {
    const review = new ReleaseReview(scope, new Set(["subscription", "codex"]));
    review.apply(inputs.authorize.parse({ ...grant(start), budgetUsd }), start);
    review.apply(inputs.health.parse(health(start)), start);
    review.apply(inputs.invoice.parse({ ...bill,
      direct: { ...bill.direct, totalUsd: .15 }, neo: { ...bill.neo, totalUsd: .1 },
    }), at);
    review.apply(inputs.invoice.parse({ ...bill, provider: "codex", account: "acct2",
      direct: { ...bill.direct, proof: "inv03", totalUsd: .15 },
      neo: { ...bill.neo, proof: "inv04", totalUsd: .2 },
    }), at);
    if (review.status(at).decision !== "revert") review.apply(inputs.operating.parse(costs), at);
    return review.status(at);
  };
  expect(compare(.3)).toMatchObject({ decision: "pending", billingComplete: true, cashSavingsUsd: null });
  expect(compare(.299999).decision).toBe("revert");
  expect(inputs.invoice.safeParse({ ...bill, neo: { ...bill.neo, totalUsd: .0000001 } }).success).toBe(false);
  expect(inputs.authorize.safeParse({ ...grant(start), budgetUsd: .3000001 }).success).toBe(false);
});

test("one, three and ten checkpoints require cumulative consent, review, invoice reconciliation and separate decisions", () => {
  const f = fixture(); f.stage(1);
  expect(f.status()).toMatchObject({ pairs: 3, decision: "review" });
  expect(() => f.push(consent(3, f.now()))).toThrow();
  f.decide(1); f.stage(3);
  expect(f.status()).toMatchObject({ pairs: 9, decision: "review" });
  f.decide(3); f.stage(10);
  expect(f.status()).toMatchObject({ pairs: 30, decision: "pending", release: { decision: "pending" } });
  expect(() => f.decide(10)).toThrow();
  f.push(reconcile);
  expect(f.status().decision).toBe("review");
  f.decide(10);
  expect(f.status().decision).toBe("proceed");
  expect(() => f.push(health(f.now()))).toThrow();
  expect(() => f.push(grant(f.now(), "expand"))).toThrow();
});

test("sealed historical approvals without estimates preserve the worksheet but cannot report savings or resume", () => {
  const f = fixture();
  f.all(); f.push(reconcile); f.decide(10);
  expect(() => f.push({...grant(f.now()),estimate:undefined})).toThrow();
  f.push(grant(f.now())); f.push(health(f.now()));
  const journal = f.journal();
  const prior = journal.at(-2)!;
  Reflect.deleteProperty(prior.event, "estimate");
  prior.hash = h(JSON.stringify([journal.at(-3)!.hash,prior.at,prior.event]));
  const last = journal.at(-1)!;
  last.hash = h(JSON.stringify([prior.hash,last.at,last.event]));
  expect(report(journal,f.now())).toMatchObject({pairs:30,decision:"hold",reasons:["legacy_release_costs_missing"],
    release:{decision:"revert",cashSavingsUsd:null}});
  expect(comparisonSheet(journal,f.now())).toBe(f.worksheet());
  expect(() => record(journal,bill,f.now())).toThrow();
  last.hash = prior.hash;
  expect(() => report(journal,f.now())).toThrow();
});

test("expansion needs a fresh exact downstream grant and healthy canary, complete billing periods and comparable output", () => {
  const prepare = () => {
    const f = fixture(); f.all(); f.push(reconcile); f.decide(10);
    f.push(grant(f.now())); f.push(health(f.now()));
    return f;
  };
  const f = prepare();
  expect(() => f.push(bill)).toThrow();
  f.tick(60 * 86_400_000);
  expect(f.status().release.decision).not.toBe("review");
  f.push(bill);
  expect(f.status().release).toMatchObject({ billingComplete: false, cashSavingsUsd: null });
  f.push(costs);
  expect(f.status().release.decision).not.toBe("review");
  f.push({ ...grant(f.now()), ref: "recheck" });
  f.push({ ...health(f.now()), ref: "recheck", evidence: "health2" });
  expect(f.status().release).toMatchObject({ decision: "review", cashSavingsUsd: 15 });
  expect(() => f.push({ ...grant(f.now(), "expand"), target: "other" })).toThrow();
  f.push(grant(f.now(), "expand"));
  expect(f.status().release.decision).toBe("expand");
  f.tick(2 * 86_400_000);
  expect(f.status().release.decision).not.toBe("expand");
  for (const patch of [{ errors: 1 }, { availablePct: 0 }, { revision: "c".repeat(40) }, { latencyMs: 999 }]) {
    const g = fixture(); g.all(); g.push(reconcile); g.decide(10); g.push(grant(g.now()));
    g.push({ ...health(g.now()), ...patch });
    expect(g.status().release.decision).toBe("revert");
  }
  for (const patch of [{ verified: 20 }, { totalUsd: 1000 }, { totalUsd: 90 }]) {
    const g = prepare(); g.tick(60 * 86_400_000);
    g.push({ ...bill, neo: { ...bill.neo, ...patch } });
    if (g.status().release.decision !== "revert") g.push(costs);
    expect(g.status().release.cashSavingsUsd).toBeNull();
  }
}, 30_000);

test("CLI records in a private directory, rejects symlinked inputs, hides aliases, and returns a verifiable journal", () => {
  const privateDir = mkdtempSync(join(tmpdir(), "pilot-test-"));
  const dir = join(privateDir, "journal"), file = join(privateDir, "event.json");
  const command = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", "tools/pilot/trial.ts", ...args], {
    env: { PATH: process.env.PATH }, timeout: 12_000,
  });
  expect(command("init", dir).exitCode).toBe(0);
  expect(command("draft", dir).exitCode).toBe(0);
  const draft = JSON.parse(readFileSync(join(dir, "draft-1.json"), "utf8"));
  expect(draft).toMatchObject({ type: "consent", projects: [{ alias: "P01" }], ownWork: null });
  expect(command("record", dir).exitCode).toBe(2);
  const c = consent(1, Date.now() - 1000);
  writeFileSync(file, JSON.stringify(c), { mode: 0o600 });
  symlinkSync(file, file + ".link");
  expect(command("record", dir, file + ".link").exitCode).toBe(2);
  expect(command("record", dir, file).exitCode).toBe(0);
  expect(command("draft", dir).exitCode).toBe(0);
  const planned = JSON.parse(readFileSync(join(dir, "draft-2.json"), "utf8"));
  expect(planned).toMatchObject({ type: "plan", project: "P01", provider: "subscription", account: "acct1" });
  writeFileSync(join(dir, "draft-2.json"), JSON.stringify(fixture().arms().plan));
  expect(command("record", dir).exitCode).toBe(0);
  expect(command("draft", dir).exitCode).toBe(0);
  const begin = JSON.parse(readFileSync(join(dir, "draft-3.json"), "utf8"));
  expect(begin).toMatchObject({ type: "begin", project: "P01", arm: "direct", otherArmHidden: null, checkedAt: "" });
  expect(statSync(join(dir, "observations.json")).mode & 0o777).toBe(0o600);
  const json = command("status", dir);
  expect(json.stdout.toString()).not.toContain("acct1");
  expect(JSON.parse(json.stdout.toString()).decision).toBe("pending");
  const journal = join(dir, "observations.json");
  writeFileSync(journal, readFileSync(journal, "utf8").replace("acct1", "acct2"));
  expect(command("status", dir).exitCode).toBe(2);
}, 60_000);

test("private worksheet includes complete pairs only with no customer, account or task identifiers", () => {
  const f = fixture();
  f.push(consent());
  const { plan, begin, end } = f.arms();
  f.push(plan);
  f.push(begin());
  f.tick(120_000);
  f.push(end());
  expect(f.worksheet().trim().split("\n")).toHaveLength(1);
  f.push(begin("neo"));
  f.tick(60_000);
  f.push({ ...end("neo"), tokens:null });
  const sheet = f.worksheet();
  expect(sheet).toContain("1,P01,subscription,failed-build,direct,2,1,2,1,true,true,100,,0,0,0,0");
  expect(sheet).not.toMatch(/acct1|case-|proof-|model1|repo|op1/);
  const full = fixture();
  full.all();
  expect(full.worksheet().trim().split("\n")).toHaveLength(31);
});

test("timing provenance is fixed before a pair and omitted by historical journals", () => {
  for (const timingSource of ["assistant", undefined]) {
    const f = fixture();
    f.push(consent());
    const { plan, begin, end } = f.arms();
    const { timingSource: _, ...legacy } = plan;
    f.push(timingSource ? { ...legacy, timingSource } : legacy);
    for (const arm of ["direct", "neo"]) {
      f.push(begin(arm));
      f.tick(60_000);
      expect(() => f.push({ ...end(arm), timingSource: "human" })).toThrow();
      f.push(end(arm));
    }
    expect(f.status()).toMatchObject({ jointPasses: 1, activeReduction: null, direct: { activeMedian: null, elapsedMedian: 1 } });
    expect(f.worksheet()).toContain("direct,,,1,1,true,true");
    expect(f.worksheet().trim().endsWith(timingSource ?? "unknown")).toBe(true);
  }
});

test("rollout evidence cannot reuse a pilot arm or the earlier account reconciliation", () => {
  const f = fixture();
  f.all();
  f.push(reconcile);
  f.decide(10);
  f.push(grant(f.now()));
  expect(() => f.push({ ...health(f.now()), evidence: "PROOF-direct-case-1-0" })).toThrow();
  f.push(health(f.now()));
  f.tick(60 * 86_400_000);
  expect(() => f.push({ ...bill, direct: { ...bill.direct, proof: "BILLING01" } })).toThrow();
  f.push(bill);
  expect(() => f.push({...costs, neo:{...costs.neo, proof:"BILLING01"}})).toThrow();
  f.push(costs);
  expect(f.status().release.decision).toBe("pending");
});
