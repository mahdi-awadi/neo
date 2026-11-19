import { test, expect, spyOn } from "bun:test";
import { profileDeps, resetNeoEnvWarning } from "../src/engine/worker-profile";
import { alwaysStripped, scrubWorkerEnv } from "../src/engine/worker-env";
import type { WorkerPathName } from "../src/config";

const PATHS: WorkerPathName[] = ["company", "project", "dispatch", "loop", "judge", "ingress", "handoff", "secretary", "consult", "review", "tester", "review-vote"];
const workers = Object.fromEntries(PATHS.map((p) => [p, {}])) as Record<WorkerPathName, object>;
const base = { workers, workerEnv: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" } } as never;
const on = (extra: object = {}) => ({ ...(base as object), neoEnv: { enabled: true }, localEnv: "dev", ...extra }) as never;

for (const provider of ["subscription", "codex"] as const) {
  for (const path of PATHS) {
    test(`NEO_ENV is set on ${path} with ${provider}`, () => {
      expect(profileDeps(on(), path, { provider }).env?.NEO_ENV).toBe("dev");
    });
  }
}

test("a staging engine host gives staging", () => {
  expect(profileDeps(on({ localEnv: "staging" }), "dispatch").env?.NEO_ENV).toBe("staging");
});

test("enabled with no localEnv fails closed to dev", () => {
  expect(profileDeps(on({ localEnv: undefined }), "dispatch").env?.NEO_ENV).toBe("dev");
});

test("off: the output equals today's, with no NEO_ENV", () => {
  for (const cfg of [base, { ...(base as object), neoEnv: { enabled: false }, localEnv: "staging" } as never]) {
    for (const path of PATHS) {
      const d = profileDeps(cfg, path, { env: { NEO_ENV: "x", A: "1" } });
      expect(d.env).toEqual({ ...(base as { workerEnv: object }).workerEnv, NEO_ENV: "x", A: "1" });
    }
  }
  expect(profileDeps(base, "loop").env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" });
});

test("a workerEnv or call-site NEO_ENV is ignored, with one warning", () => {
  resetNeoEnvWarning();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const cfg = on({ workerEnv: { NEO_ENV: "prod", K: "v" } });
  expect(profileDeps(cfg, "dispatch").env).toEqual({ K: "v", NEO_ENV: "dev" });
  expect(profileDeps(cfg, "loop", { env: { NEO_ENV: "prod" } }).env?.NEO_ENV).toBe("dev");
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

test("alwaysStripped = relay keys + every imageAuth name", () => {
  const s = alwaysStripped({ relayKeys: ["R"], deploy: { imageAuth: { "ghcr.io": { usernameEnv: "U1", tokenEnv: "T1" }, "r2": { usernameEnv: "U2", tokenEnv: "T2" } } } });
  expect([...s].sort()).toEqual(["R", "T1", "T2", "U1", "U2"]);
  expect([...alwaysStripped({ relayKeys: ["R"] })]).toEqual(["R"]);
});

for (const mode of ["report", "strip"] as const) {
  test(`imageAuth names are absent in ${mode} mode`, () => {
    const relayKeys = alwaysStripped({ relayKeys: [], deploy: { imageAuth: { r: { usernameEnv: "REG_USER", tokenEnv: "REG_TOKEN" } } } });
    const r = scrubWorkerEnv({ REG_USER: "u", REG_TOKEN: "t", KEEP: "k" }, { engineKeys: new Set(), relayKeys, inherit: new Set(), mode });
    expect(r.env).toEqual({ KEEP: "k" });
    expect(r.stripped.sort()).toEqual(["REG_TOKEN", "REG_USER"]);
  });
}
