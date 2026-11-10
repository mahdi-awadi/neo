import { describe, expect, test } from "bun:test";
import { OP_ID_RE } from "../src/engine/deploy-protocol";
import { readDeployCfg } from "../src/engine/deploy-cfg";
import { DEPLOY_STATES, type DeployManifest, type DeployState, type HealthSample, type WindowVerdict } from "../src/engine/deploy-types";
import {
  canTransition, FAIL_CLOSED_DEPS, FINAL_STATES, nextAction, opIdFor, revisionMatches, TRANSITIONS, type MachineAction, type MachineCfg, type MachineDeps,
  type MachineFacts, type MachineRow,
} from "../src/engine/deploy-machine";

const D1 = `repo/app@sha256:${"a".repeat(64)}`;
const D0 = `repo/app@sha256:${"b".repeat(64)}`;
const manifest = (o: Partial<DeployManifest> = {}): DeployManifest => ({
  v: 1, kind: "deploy", project: "shop", env: "prod", host: "h1", services: ["app"], images: { app: D1 }, sha: "c0ffee",
  migrations: [], compat: "none", backup: false, autoRollback: true,
  evidence: { verificationId: 1, policyHash: "p" }, verify: { windows: 2, windowMs: 300000, sampleMs: 30000 },
  prodConfigChanged: [], firstNeoDeploy: false, reason: "r", ...o,
});
const cfg: MachineCfg = {
  startWithinMs: 1_800_000, proposalTtlMs: 0, jobPollMs: 10_000, slowStepNoticeMs: 1_800_000, unreachableNoticeMs: 900_000,
  verify: { windows: 2, windowMs: 300_000, sampleMs: 30_000, rollbackWindowMs: 300_000, sampleGapRestart: 3 },
};
const row = (o: Partial<MachineRow> = {}): MachineRow => ({
  id: 42, kind: "deploy", state: "approved", attempt: 1, manifest: manifest(), createdAt: 0, approvedAt: 1000, ...o,
});
const facts = (o: Partial<MachineFacts> = {}): MachineFacts => ({ now: 2000, frozen: false, hostFrozen: false, samples: [], ...o });
const ok = (at: number): HealthSample => ({ at, reached: true, services: [] });
const verdictDeps = (v: WindowVerdict | ((n: number) => WindowVerdict), after: MachineDeps["afterWindow"], rb = true): MachineDeps => ({
  autoRollbackAllowed: () => rb,
  judgeWindow: (s) => (typeof v === "function" ? v(s.length) : v),
  afterWindow: after,
});
const job = (state: "running" | "done" | "failed" | "unknown", opId: string, extra: Partial<NonNullable<MachineFacts["job"]>> = {}) =>
  ({ opId, state, ...extra });

describe("TRANSITIONS table (spec 8.1)", () => {
  const allowed: Array<[DeployState, DeployState]> = [
    ["checking", "proposed"], ["checking", "failed"], ["checking", "superseded"], ["checking", "cancelled"],
    ["proposed", "approved"], ["proposed", "rejected"], ["proposed", "superseded"], ["proposed", "expired"], ["proposed", "cancelled"],
    ["approved", "deploying"], ["approved", "failed"], ["approved", "expired"], ["approved", "cancelled"],
    ["deploying", "deploying"], ["deploying", "verifying"], ["deploying", "failed"], ["deploying", "needs_operator"], ["deploying", "rolling_back"],
    ["verifying", "verifying"], ["verifying", "live"], ["verifying", "rolling_back"], ["verifying", "needs_operator"],
    ["rolling_back", "rolling_back"], ["rolling_back", "rolled_back"], ["rolling_back", "rollback_failed"],
    ["needs_operator", "rolling_back"], ["needs_operator", "live"], ["needs_operator", "failed"],
    ["rollback_failed", "rolling_back"], ["rollback_failed", "failed"],
  ];
  test("every allowed pair is allowed and every other pair is refused", () => {
    const set = new Set(allowed.map(([a, b]) => `${a}>${b}`));
    for (const a of DEPLOY_STATES) for (const b of DEPLOY_STATES) expect(canTransition(a, b)).toBe(set.has(`${a}>${b}`));
  });
  test("final states have no exit; nothing reaches approved except from proposed; live only from verifying or needs_operator", () => {
    for (const s of ["live", "rolled_back", "failed", "rejected", "expired", "superseded", "cancelled"] as const) expect(TRANSITIONS[s]).toEqual([]);
    for (const a of DEPLOY_STATES) if (a !== "proposed") expect(canTransition(a, "approved")).toBe(false);
    for (const a of DEPLOY_STATES) if (a !== "verifying" && a !== "needs_operator") expect(canTransition(a, "live")).toBe(false);
  });
});

describe("opIdFor", () => {
  test("d<id>.<step>.<attempt>", () => expect(opIdFor(42, "pull", 1)).toBe("d42.pull.1"));
});

describe("approved", () => {
  test("no facts -> preflight", () => expect(nextAction(row(), facts(), cfg)).toEqual({ do: "preflight" }));
  test("past startWithinMs -> expired", () => {
    const a = nextAction(row(), facts({ now: 1000 + 1_800_000 }), cfg);
    expect(a).toMatchObject({ do: "move", to: "expired" });
  });
  test("startWithinMs 0 never expires", () => {
    const warnings: string[] = [];
    const configured = readDeployCfg({ startWithinMs: 0 }, (message) => warnings.push(message));
    expect(nextAction(row(), facts({ now: 9e12 }), configured)).toEqual({ do: "preflight" });
    expect(warnings).toEqual([]);
  });
  test("a missing approval time expires the row, never starts it", () => {
    expect(nextAction(row({ approvedAt: undefined }), facts(), cfg)).toMatchObject({ do: "move", to: "expired" });
  });
  test("frozen waits; unreachable waits then notices once", () => {
    expect(nextAction(row(), facts({ frozen: true }), cfg).do).toBe("wait");
    expect(nextAction(row(), facts({ hostFrozen: true }), cfg).do).toBe("wait");
    expect(nextAction(row(), facts({ hostReached: false }), cfg).do).toBe("wait");
    const f = facts({ hostReached: false, unreachableSince: 1500, now: 1500 + 900_000 });
    expect(nextAction(row({ approvedAt: 1500 }), f, cfg)).toMatchObject({ do: "notice", kind: "stuck" });
    expect(nextAction(row({ approvedAt: 1500, stuckNoticed: true }), f, cfg).do).toBe("wait");
  });
});

describe("proposed / checking / final / operator states", () => {
  test("proposed waits for the tap and never approves", () => {
    expect(nextAction(row({ state: "proposed" }), facts({ now: 9e12 }), cfg).do).toBe("wait");
  });
  test("proposalTtlMs expires a proposal", () => {
    expect(nextAction(row({ state: "proposed", createdAt: 0 }), facts({ now: 100 }), { ...cfg, proposalTtlMs: 100 })).toMatchObject({ to: "expired" });
  });
  test("checking, needs_operator, rollback_failed and final states wait", () => {
    for (const s of ["checking", "needs_operator", "rollback_failed", "live", "failed", "rolled_back"] as const) {
      expect(nextAction(row({ state: s }), facts(), cfg).do).toBe("wait");
    }
  });
});

describe("deploying: pull", () => {
  const r = (o: Partial<MachineRow> = {}) => row({ state: "deploying", step: "pull", stepStartedAt: 2000, ...o });
  const id = "d42.pull.1";
  test("no job record -> start_job with the op id and the manifest images", () => {
    const a = nextAction(r(), facts(), cfg) as Extract<MachineAction, { do: "start_job" }>;
    expect(a).toMatchObject({ do: "start_job", step: "pull", verb: "pull", opId: id });
    expect(a.req).toEqual({ opId: id, project: "shop", images: { app: D1 } });
  });
  test("job unknown -> start_job once more", () => {
    expect(nextAction(r(), facts({ job: job("unknown", id) }), cfg).do).toBe("start_job");
  });
  test("a record of another op id is not this step's record", () => {
    expect(nextAction(r(), facts({ job: job("done", "d42.pull.0") }), cfg).do).toBe("start_job");
  });
  test("job running -> poll_job", () => {
    expect(nextAction(r(), facts({ job: job("running", id) }), cfg)).toEqual({ do: "poll_job", opId: id });
  });
  test("one slow_step notice after slowStepNoticeMs", () => {
    const f = facts({ now: 2000 + 1_800_000, job: job("running", id) });
    expect(nextAction(r(), f, cfg)).toMatchObject({ do: "notice", kind: "slow_step" });
    expect(nextAction(r({ slowNoticed: true }), f, cfg).do).toBe("poll_job");
    expect(nextAction(r(), f, { ...cfg, slowStepNoticeMs: 0 }).do).toBe("poll_job");
  });
  test("frozen starts nothing but still polls a running job", () => {
    expect(nextAction(r(), facts({ frozen: true }), cfg).do).toBe("wait");
    expect(nextAction(r(), facts({ frozen: true, job: job("running", id) }), cfg).do).toBe("poll_job");
  });
  test("unreachable host starts and polls nothing", () => {
    expect(nextAction(r(), facts({ hostReached: false }), cfg).do).toBe("wait");
    expect(nextAction(r(), facts({ hostReached: false, job: job("running", id) }), cfg).do).toBe("wait");
  });
  test("done with exactly the manifest digests -> next step up (no migrations)", () => {
    const result = { pulled: { app: { image: D1, revision: "c0ffee" } } };
    expect(nextAction(r(), facts({ job: job("done", id, { result }) }), cfg)).toMatchObject({ do: "move", to: "deploying", step: "up" });
  });
  test("the label rule is the spec's: the full sha or a prefix of 7 or more (review 16)", () => {
    const sha = "c0ffee1234567890c0ffee1234567890c0ffee12";
    expect(revisionMatches(sha, sha)).toBe(true);
    expect(revisionMatches(sha.slice(0, 7), sha)).toBe(true);
    expect(revisionMatches(sha.slice(0, 6), sha)).toBe(false);
    expect(revisionMatches("deadbee", sha)).toBe(false);
    const m = manifest({ sha });
    const ok7 = { pulled: { app: { image: D1, revision: sha.slice(0, 7) } } };
    const bad = { pulled: { app: { image: D1, revision: "deadbee" } } };
    expect(nextAction(r({ manifest: m }), facts({ job: job("done", id, { result: ok7 }) }), cfg)).toMatchObject({ to: "deploying", step: "up" });
    expect(nextAction(r({ manifest: m }), facts({ job: job("done", id, { result: bad }) }), cfg)).toMatchObject({ to: "failed" });
  });
  test("FINAL_STATES is the states with no way out", () => {
    for (const s of DEPLOY_STATES) expect(FINAL_STATES.includes(s)).toBe(TRANSITIONS[s].length === 0);
  });
  test("migrations -> backup then migrate then up", () => {
    const m = manifest({ migrations: ["001.sql"] });
    const result = { pulled: { app: { image: D1 } } };
    expect(nextAction(r({ manifest: m }), facts({ job: job("done", id, { result }) }), cfg)).toMatchObject({ step: "backup" });
  });
  test("an unknown compatibility also takes a backup", () => {
    const m = manifest({ compat: "unknown" });
    const result = { pulled: { app: { image: D1 } } };
    expect(nextAction(r({ manifest: m }), facts({ job: job("done", id, { result }) }), cfg)).toMatchObject({ step: "backup" });
  });
  test("another digest, extra or missing service, bad label, no result, or a failed job -> failed", () => {
    const cases: unknown[] = [
      { pulled: { app: { image: D0 } } },
      { pulled: { app: { image: D1 }, extra: { image: D1 } } },
      { pulled: {} },
      { pulled: { app: { image: D1, revision: "other" } } },
      undefined, "x",
    ];
    for (const result of cases) {
      expect(nextAction(r(), facts({ job: job("done", id, { result }) }), cfg)).toMatchObject({ do: "move", to: "failed" });
    }
    expect(nextAction(r(), facts({ job: job("failed", id) }), cfg)).toMatchObject({ to: "failed" });
  });
});

describe("deploying: backup, migrate, up", () => {
  const mig = manifest({ migrations: ["001.sql"], compat: "backward" });
  test("backup without a restore point -> failed; with one -> migrate and the point is kept", () => {
    const r = row({ state: "deploying", step: "backup", manifest: mig });
    const id = "d42.backup.1";
    for (const result of [{}, { restorePoint: "" }, { restorePoint: 5 }, undefined]) {
      expect(nextAction(r, facts({ job: job("done", id, { result }) }), cfg)).toMatchObject({ to: "failed" });
    }
    expect(nextAction(r, facts({ job: job("failed", id) }), cfg)).toMatchObject({ to: "failed" });
    expect(nextAction(r, facts({ job: job("done", id, { result: { restorePoint: "snap1" } }) }), cfg))
      .toMatchObject({ to: "deploying", step: "migrate", patch: { restorePoint: "snap1" } });
  });
  test("migrate never starts without a restore point", () => {
    const r = row({ state: "deploying", step: "migrate", manifest: mig });
    expect(nextAction(r, facts(), cfg)).toMatchObject({ do: "move", to: "failed" });
    expect(nextAction({ ...r, restorePoint: "snap1" }, facts(), cfg).do).toBe("start_job");
  });
  test("migrate failed (or a non-zero exit) -> needs_operator naming the restore point; done -> up", () => {
    const r = row({ state: "deploying", step: "migrate", manifest: mig, restorePoint: "snap1" });
    const id = "d42.migrate.1";
    const a = nextAction(r, facts({ job: job("failed", id) }), cfg);
    expect(a).toMatchObject({ to: "needs_operator" });
    expect((a as { reason: string }).reason).toContain("snap1");
    expect(nextAction(r, facts({ job: job("done", id, { exit: 3 }) }), cfg)).toMatchObject({ to: "needs_operator" });
    expect(nextAction(r, facts({ job: job("done", id, { exit: 0 }) }), cfg)).toMatchObject({ to: "deploying", step: "up" });
  });
  test("a migrate job runs with no engine timeout: still running after a day is polled", () => {
    const r = row({ state: "deploying", step: "migrate", manifest: mig, restorePoint: "s", slowNoticed: true, stepStartedAt: 0 });
    expect(nextAction(r, facts({ now: 86_400_000, job: job("running", "d42.migrate.1") }), cfg).do).toBe("poll_job");
  });
  const up = (m: DeployManifest, extra: Partial<MachineRow> = {}) => row({ state: "deploying", step: "up", manifest: m, prevDigests: { app: D0 }, ...extra });
  const rbDeps = (rb: boolean) => verdictDeps({ kind: "ok" }, () => "live", rb);
  test("up done -> verifying window1 starting now", () => {
    expect(nextAction(up(manifest()), facts({ job: job("done", "d42.up.1") }), cfg, rbDeps(true)))
      .toMatchObject({ to: "verifying", step: "window1", patch: { windowStartedAt: 2000 } });
  });
  test("up failed -> rolling_back for none/backward", () => {
    expect(nextAction(up(manifest()), facts({ job: job("failed", "d42.up.1") }), cfg, rbDeps(true)))
      .toMatchObject({ to: "rolling_back", step: "rb_up" });
  });
  test("up failed -> needs_operator when compat forbids, no previous images, autoRollback off, frozen, or no deps", () => {
    const f = facts({ job: job("failed", "d42.up.1") });
    expect(nextAction(up(manifest()), f, cfg, rbDeps(false))).toMatchObject({ to: "needs_operator" });
    expect(nextAction(up(manifest(), { prevDigests: undefined }), f, cfg, rbDeps(true))).toMatchObject({ to: "needs_operator" });
    expect(nextAction(up(manifest({ autoRollback: false })), f, cfg, rbDeps(true))).toMatchObject({ to: "needs_operator" });
    expect(nextAction(up(manifest()), { ...f, frozen: true }, cfg, rbDeps(true))).toMatchObject({ to: "needs_operator" });
    expect(nextAction(up(manifest()), f, cfg)).toMatchObject({ to: "needs_operator" });
  });
  test("an unknown step holds the row for the operator", () => {
    expect(nextAction(row({ state: "deploying", step: "window1" }), facts(), cfg)).toMatchObject({ to: "needs_operator" });
  });
  test("deploying without a step starts at pull", () => {
    expect(nextAction(row({ state: "deploying" }), facts(), cfg)).toMatchObject({ do: "start_job", step: "pull" });
  });
});

describe("verifying", () => {
  const W = 300_000;
  const v = (o: Partial<MachineRow> = {}) => row({ state: "verifying", step: "window1", windowStartedAt: 10_000, prevDigests: { app: D0 }, verdicts: [], ...o });
  const at = (now: number, samples: HealthSample[], o: Partial<MachineFacts> = {}) => facts({ now, samples, ...o });
  const sev: WindowVerdict = { kind: "severe", reasons: ["down"] };
  const soft: WindowVerdict = { kind: "soft", reasons: ["errors"] };
  const good: WindowVerdict = { kind: "ok" };
  const after = (r: "continue" | "live" | "live_warn" | "breach") => () => r;

  test("an empty window not yet over asks for a sample, then waits for the next one is due", () => {
    expect(nextAction(v(), at(20_000, []), cfg, verdictDeps(good, after("live")))).toEqual({ do: "sample" });
    expect(nextAction(v(), at(50_000, [ok(40_000)]), cfg, verdictDeps(good, after("live"))))
      .toEqual({ do: "wait", why: "next sample", at: 70_000 });
    expect(nextAction(v(), at(75_000, [ok(40_000)]), cfg, verdictDeps(good, after("live")))).toEqual({ do: "sample" });
  });
  test("a severe verdict acts at once -> rolling_back for none/backward", () => {
    expect(nextAction(v(), at(40_000, [ok(30_000)]), cfg, verdictDeps(sev, after("breach"))))
      .toMatchObject({ to: "rolling_back", step: "rb_up" });
  });
  test("a severe verdict with forward_only/unknown -> needs_operator", () => {
    expect(nextAction(v(), at(40_000, [ok(30_000)]), cfg, verdictDeps(sev, after("breach"), false))).toMatchObject({ to: "needs_operator" });
  });
  test("a severe verdict while frozen -> needs_operator (no rollback)", () => {
    expect(nextAction(v(), at(40_000, [ok(30_000)], { frozen: true }), cfg, verdictDeps(sev, after("breach")))).toMatchObject({ to: "needs_operator" });
    expect(nextAction(v(), at(40_000, [ok(30_000)], { hostFrozen: true }), cfg, verdictDeps(sev, after("breach")))).toMatchObject({ to: "needs_operator" });
  });
  test("a severe verdict from samples that never reached the host -> needs_operator, never a rollback", () => {
    const dead: HealthSample = { at: 30_000, reached: false, services: [] };
    expect(nextAction(v(), at(40_000, [dead]), cfg, verdictDeps(sev, after("breach")))).toMatchObject({ to: "needs_operator" });
  });
  test("no samples in a whole window (gap rule loosened) -> needs_operator", () => {
    const loose = { ...cfg, verify: { ...cfg.verify, sampleGapRestart: 100 } };
    expect(nextAction(v(), at(10_000 + W, []), loose, verdictDeps(good, after("live")))).toMatchObject({ to: "needs_operator" });
  });
  test("a sample gap restarts the window", () => {
    const a = nextAction(v(), at(10_000 + 31_000 * 3 + 1000, [ok(11_000)]), cfg, verdictDeps(good, after("live")));
    expect(a).toMatchObject({ to: "verifying", step: "window1", patch: { windowStartedAt: 10_000 + 31_000 * 3 + 1000 } });
  });
  test("an outage past the window end restarts the window instead of judging it (review 11)", () => {
    const now = 10_000 + W + 200_000;
    const a = nextAction(v(), at(now, [ok(11_000)]), cfg, verdictDeps(good, after("live")));
    expect(a).toMatchObject({ do: "move", to: "verifying", step: "window1", patch: { windowStartedAt: now } });
    const none = nextAction(v(), at(now, []), cfg, verdictDeps(good, after("live")));
    expect(none).toMatchObject({ do: "move", to: "verifying", patch: { windowStartedAt: now } });
  });
  test("a gap of exactly sampleGapRestart x sampleMs does not restart", () => {
    const a = nextAction(v(), at(11_000 + 90_000, [ok(11_000)]), cfg, verdictDeps(good, after("live")));
    expect(a.do).not.toBe("move");
  });
  test("an unreachable host: wait, one stuck notice, no rollback", () => {
    const f = at(40_000, [], { hostReached: false, unreachableSince: 0 });
    expect(nextAction(v(), f, cfg, verdictDeps(sev, after("breach"))).do).toBe("wait");
    expect(nextAction(v(), { ...f, now: 900_000 }, cfg, verdictDeps(sev, after("breach")))).toMatchObject({ do: "notice", kind: "stuck" });
  });
  test("window 1 over: ok-> live, soft -> window2, live_warn -> live with a warning, breach -> rollback", () => {
    const f = at(10_000 + W, [ok(10_000 + W - 5000)]);
    expect(nextAction(v(), f, cfg, verdictDeps(good, after("live")))).toMatchObject({ do: "move", to: "live" });
    expect(nextAction(v(), f, cfg, verdictDeps(soft, after("continue")))).toMatchObject({ to: "verifying", step: "window2", patch: { windowStartedAt: 10_000 + W, verdicts: [soft] } });
    expect(nextAction(v(), f, cfg, verdictDeps(soft, after("live_warn")))).toMatchObject({ to: "live", patch: { outcome: expect.any(String) } });
    expect(nextAction(v(), f, cfg, verdictDeps(soft, after("breach")))).toMatchObject({ to: "rolling_back" });
  });
  test("afterWindow gets the index and the verdicts so far", () => {
    const seen: unknown[] = [];
    const deps = verdictDeps(soft, (i, vs, n) => (seen.push([i, vs, n]), "live"));
    nextAction(v({ step: "window2", verdicts: [soft] }), at(10_000 + W, [ok(10_000 + W - 1000)]), cfg, deps);
    expect(seen).toEqual([[1, [soft, soft], 2]]);
  });
  test("a soft window mid-way waits for the window to end", () => {
    expect(nextAction(v(), at(60_000, [ok(50_000)]), cfg, verdictDeps(soft, after("breach"))).do).toBe("wait");
  });
  test("a missing window start restarts the window instead of judging", () => {
    expect(nextAction(v({ windowStartedAt: undefined }), at(60_000, [ok(50_000)]), cfg, verdictDeps(good, after("live"))))
      .toMatchObject({ to: "verifying", patch: { windowStartedAt: 60_000 } });
  });
  test("without wired deps the machine never reaches live", () => {
    const a = nextAction(v(), at(10_000 + W, [ok(10_000 + W - 1000)]), cfg);
    expect(a).toMatchObject({ to: "needs_operator" });
    expect(FAIL_CLOSED_DEPS.afterWindow(0, [], 2)).toBe("breach");
  });
  test("a thrown judge holds the row", () => {
    const deps: MachineDeps = { ...FAIL_CLOSED_DEPS, judgeWindow: () => { throw new Error("boom"); } };
    expect(nextAction(v(), at(40_000, [ok(35_000)]), cfg, deps).do).toBe("wait");
  });
});

describe("rolling_back", () => {
  const r = (o: Partial<MachineRow> = {}) => row({ state: "rolling_back", step: "rb_up", prevDigests: { app: D0 }, ...o });
  const deps = verdictDeps({ kind: "ok" }, () => "live");
  test("rb_up starts with the previous images", () => {
    const a = nextAction(r(), facts(), cfg, deps) as Extract<MachineAction, { do: "start_job" }>;
    expect(a).toMatchObject({ do: "start_job", step: "rb_up", verb: "up", opId: "d42.rb_up.1" });
    expect(a.req).toEqual({ opId: "d42.rb_up.1", project: "shop", images: { app: D0 }, services: ["app"] });
  });
  test("frozen: a rollback does not start; unreachable: waits", () => {
    expect(nextAction(r(), facts({ frozen: true }), cfg, deps).do).toBe("wait");
    expect(nextAction(r(), facts({ hostReached: false }), cfg, deps).do).toBe("wait");
  });
  test("no previous images -> rollback_failed", () => {
    expect(nextAction(r({ prevDigests: undefined }), facts(), cfg, deps)).toMatchObject({ to: "rollback_failed" });
  });
  test("rb_up done -> rb_window; failed -> rollback_failed", () => {
    expect(nextAction(r(), facts({ job: job("done", "d42.rb_up.1") }), cfg, deps)).toMatchObject({ to: "rolling_back", step: "rb_window", patch: { windowStartedAt: 2000 } });
    expect(nextAction(r(), facts({ job: job("failed", "d42.rb_up.1") }), cfg, deps)).toMatchObject({ to: "rollback_failed" });
  });
  test("rb_window: judged against the previous images; severe -> rollback_failed; over and clean -> rolled_back", () => {
    const w = r({ step: "rb_window", windowStartedAt: 10_000 });
    let seenImages: unknown;
    const spy: MachineDeps = { ...deps, judgeWindow: (_s, _b, m) => (seenImages = m.images, { kind: "ok" }) };
    expect(nextAction(w, facts({ now: 10_000 + 300_000, samples: [ok(300_000)] }), cfg, spy)).toMatchObject({ to: "rolled_back" });
    expect(seenImages).toEqual({ app: D0 });
    expect(nextAction(w, facts({ now: 50_000, samples: [ok(40_000)] }), cfg, verdictDeps({ kind: "severe", reasons: ["x"] }, () => "live")))
      .toMatchObject({ to: "rollback_failed" });
    expect(nextAction(w, facts({ now: 50_000, samples: [ok(40_000)] }), cfg, deps).do).toBe("wait");
  });
  test("rb_window: an outage past the window end restarts the window (review 11)", () => {
    const w = r({ step: "rb_window", windowStartedAt: 10_000 });
    const now = 10_000 + 300_000 + 200_000;
    expect(nextAction(w, facts({ now, samples: [ok(11_000)] }), cfg, deps)).toMatchObject({ to: "rolling_back", step: "rb_window", patch: { windowStartedAt: now } });
  });
  test("rb_window: a soft verdict does not fail a rollback; no samples at the end fail it", () => {
    const w = r({ step: "rb_window", windowStartedAt: 10_000 });
    expect(nextAction(w, facts({ now: 10_000 + 300_000, samples: [ok(300_000)] }), cfg, verdictDeps({ kind: "soft", reasons: ["e"] }, () => "live")))
      .toMatchObject({ to: "rolled_back" });
    expect(nextAction(w, facts({ now: 10_000 + 300_000, samples: [] }), { ...cfg, verify: { ...cfg.verify, sampleGapRestart: 100 } }, deps))
      .toMatchObject({ to: "rollback_failed" });
  });
});

describe("no path reaches approved or live from a missing fact", () => {
  test("every action over a sweep of rows and facts is a table move", () => {
    const deps = verdictDeps({ kind: "ok" }, () => "live");
    for (const state of DEPLOY_STATES) {
      for (const step of [undefined, "pull", "backup", "migrate", "up", "window1", "window2", "rb_up", "rb_window"] as const) {
        for (const jobState of [undefined, "running", "done", "failed", "unknown"] as const) {
          const r = row({ state, step, approvedAt: undefined });
          const f = facts({ job: jobState ? job(jobState, `d42.${step ?? "pull"}.1`) : undefined });
          const a = nextAction(r, f, cfg, deps);
          if (a.do === "move") expect(canTransition(state, a.to)).toBe(true);
          if (a.do === "move" && (a.to === "approved" || a.to === "live")) {
            expect(state === "verifying" || state === "needs_operator").toBe(true);
          }
        }
      }
    }
  });
  test("deploying with a done job that has no result never moves on", () => {
    for (const step of ["pull", "backup"] as const) {
      const a = nextAction(row({ state: "deploying", step }), facts({ job: job("done", `d42.${step}.1`) }), cfg);
      expect(a).toMatchObject({ to: "failed" });
    }
  });
});

test("every op id the machine makes is one the protocol accepts, from the first deploy on", () => {
  for (const id of [1, 9, 10, 12345]) {
    for (const step of ["up", "pull", "backup", "migrate", "rb_up"] as const) {
      for (const attempt of [1, 2, 9, 10]) expect(OP_ID_RE.test(opIdFor(id, step as never, attempt))).toBe(true);
    }
  }
  expect(opIdFor(42, "pull" as never, 1)).toBe("d42.pull.1"); // the spec's shape stays when it is long enough
});
