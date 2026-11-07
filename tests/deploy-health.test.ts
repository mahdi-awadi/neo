import { describe, expect, test } from "bun:test";
import { afterWindow, baselineOf, judgeWindow, type HealthJudgeCfg } from "../src/engine/deploy-health";
import type { DeployManifest, HealthSample, WindowVerdict } from "../src/engine/deploy-types";

const CFG: HealthJudgeCfg = { severeConsecutive: 2, restartDelta: 1, errorRateFactor: 2, minRequests: 50, absErrorRate: 0.02 };
const IMG = "repo/web@sha256:" + "a".repeat(64);
const m = { services: ["web"], images: { web: IMG } } as unknown as DeployManifest;
const svc = (o: Record<string, unknown> = {}) => ({ service: "web", state: "running", health: "healthy", restarts: 0, image: IMG, ...o });
const sample = (at: number, o: Partial<HealthSample> & { svc?: Record<string, unknown> } = {}): HealthSample => {
  const { svc: s, ...rest } = o;
  return { at, reached: true, services: [svc(s)], ...rest } as HealthSample;
};
const ok = (n = 3) => Array.from({ length: n }, (_, i) => sample(i * 1000));
const kind = (s: HealthSample[], b = {}) => judgeWindow(s, b, m, CFG);

describe("judgeWindow severe", () => {
  test("healthy samples are ok", () => expect(kind(ok()).kind).toBe("ok"));
  test("empty window", () => expect(kind([])).toEqual({ kind: "severe", reasons: ["no samples"] }));
  test("service not running", () => {
    const v = kind([sample(0), sample(1, { svc: { state: "exited" } })]);
    expect(v.kind).toBe("severe");
    expect((v as { reasons: string[] }).reasons.join()).toContain("web");
  });
  test("service missing from a sample", () => {
    expect(kind([sample(0, { services: [] })]).kind).toBe("severe");
  });
  test("one failing sample is ok, two in a row severe", () => {
    expect(kind([sample(0), sample(1, { svc: { health: "unhealthy" } }), sample(2)]).kind).toBe("ok");
    const v = kind([sample(0), sample(1, { svc: { health: "unhealthy" } }), sample(2, { svc: { health: "unhealthy" } })]);
    expect(v.kind).toBe("severe");
    expect((v as { reasons: string[] }).reasons[0]).toContain("web");
  });
  test("http status >= 400 or no answer counts as failing", () => {
    const bad = (at: number, h: object) => sample(at, { svc: { http: [h] } });
    expect(kind([bad(0, { url: "u", ok: false, ms: 1 }), bad(1, { url: "u", status: 500, ok: false, ms: 1 })]).kind).toBe("severe");
  });
  test("public health failing twice is severe", () => {
    const p = (at: number) => sample(at, { publicHealth: { ok: false, status: 502 } });
    expect(kind([p(0), p(1)]).kind).toBe("severe");
  });
  test("unreached samples twice are severe, naming the host", () => {
    const u = (at: number) => sample(at, { reached: false, services: [] });
    const v = kind([u(0), u(1)]);
    expect(v.kind).toBe("severe");
  });
  test("restart delta of 1 since the first sample", () => {
    expect(kind([sample(0, { svc: { restarts: 4 } }), sample(1, { svc: { restarts: 5 } })]).kind).toBe("severe");
    expect(kind([sample(0, { svc: { restarts: 4 } }), sample(1, { svc: { restarts: 4 } })]).kind).toBe("ok");
  });
  test("image different or unknown is severe", () => {
    expect(kind([sample(0, { svc: { image: "repo/web@sha256:" + "b".repeat(64) } })]).kind).toBe("severe");
    expect(kind([sample(0, { svc: { image: undefined } })]).kind).toBe("severe");
  });
});

describe("judgeWindow soft", () => {
  const c = (at: number, requests: number, errors: number) => sample(at, { counters: { requests, errors } });
  test("rate over 2x baseline with >= 50 requests is soft", () => {
    expect(kind([c(0, 0, 0), c(1, 100, 10)], { requests: 1000, errors: 10 }).kind).toBe("soft");
  });
  test("rate within 2x baseline is ok", () => {
    expect(kind([c(0, 0, 0), c(1, 100, 1)], { requests: 1000, errors: 10 }).kind).toBe("ok");
  });
  test("under 50 requests never soft", () => {
    expect(kind([c(0, 0, 0), c(1, 49, 49)], { requests: 1000, errors: 0 }).kind).toBe("ok");
  });
  test("zero or unknown baseline uses absErrorRate", () => {
    expect(kind([c(0, 0, 0), c(1, 100, 3)], { requests: 1000, errors: 0 }).kind).toBe("soft");
    expect(kind([c(0, 0, 0), c(1, 100, 3)], {}).kind).toBe("soft");
    expect(kind([c(0, 0, 0), c(1, 100, 2)], {}).kind).toBe("ok");
  });
  test("no counters never soft", () => expect(kind(ok(), { requests: 10, errors: 0 }).kind).toBe("ok"));
  test("severe wins over soft", () => {
    expect(kind([c(0, 0, 0), sample(1, { counters: { requests: 100, errors: 50 }, svc: { state: "exited" } })]).kind).toBe("severe");
  });
});

describe("baselineOf", () => {
  test("deltas", () => {
    const a = sample(1000, { counters: { requests: 10, errors: 1 } }), b = sample(4000, { counters: { requests: 110, errors: 3 } });
    expect(baselineOf(a, b)).toEqual({ requests: 100, errors: 2, spanMs: 3000 });
  });
  test("missing, uncounted or reset counters give none", () => {
    expect(baselineOf(undefined, sample(1))).toEqual({});
    expect(baselineOf(sample(0), sample(1))).toEqual({});
    expect(baselineOf(sample(0, { counters: { requests: 9, errors: 0 } }), sample(1, { counters: { requests: 2, errors: 0 } }))).toEqual({});
  });
});

describe("afterWindow", () => {
  const O: WindowVerdict = { kind: "ok" }, S: WindowVerdict = { kind: "soft", reasons: ["x"] }, X: WindowVerdict = { kind: "severe", reasons: ["y"] };
  test("window 1 ok or soft continues; severe breaches at once", () => {
    expect(afterWindow(0, [O], 2)).toBe("continue");
    expect(afterWindow(0, [S], 2)).toBe("continue");
    expect(afterWindow(0, [X], 2)).toBe("breach");
  });
  test("every pair", () => {
    expect(afterWindow(1, [O, O], 2)).toBe("live");
    expect(afterWindow(1, [S, O], 2)).toBe("live_warn");
    expect(afterWindow(1, [O, S], 2)).toBe("live_warn");
    expect(afterWindow(1, [S, S], 2)).toBe("breach");
    expect(afterWindow(1, [O, X], 2)).toBe("breach");
    expect(afterWindow(1, [S, X], 2)).toBe("breach");
  });
  test("a missing verdict is a breach", () => expect(afterWindow(1, [O], 2)).toBe("breach"));
});
