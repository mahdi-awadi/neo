// Plan v2 track Q (Q.1, Q.3, Q.4): the `resultEvidence`, `review` and `bestOfN` config sections. Every switch is
// off by default (today's behaviour); a bad field keeps its default and warns once.
import { expect, test } from "bun:test";
import { DEFAULT_PROOF_CFG, readProofCfg } from "../src/engine/proof-cfg";

test("defaults: evidence off", () => {
  const c = readProofCfg({});
  expect(c.resultEvidence).toEqual({ enabled: false, maxChars: 20_000, excerptLines: 5, uiLocales: ["ar", "en"] });
  expect(c).toEqual(DEFAULT_PROOF_CFG);
});

test("resultEvidence fields are read; a bad field keeps its default and warns", () => {
  const warns: string[] = [];
  const c = readProofCfg({ resultEvidence: { enabled: true, maxChars: 5000, excerptLines: -1 } }, (m) => warns.push(m));
  expect(c.resultEvidence).toEqual({ enabled: true, maxChars: 5000, excerptLines: 5, uiLocales: ["ar", "en"] });
  expect(warns).toHaveLength(1);
  expect(warns[0]).toContain("resultEvidence.excerptLines");
});

test("review.prProjects: empty by default; a bad value keeps the default", () => {
  expect(readProofCfg({}).review).toEqual({ prProjects: [] });
  expect(readProofCfg({ review: { prProjects: ["shop"] } }).review).toEqual({ prProjects: ["shop"] });
  const warns: string[] = [];
  expect(readProofCfg({ review: { prProjects: "shop" } }, (m) => warns.push(m)).review).toEqual({ prProjects: [] });
  expect(warns[0]).toContain("review.prProjects");
});
