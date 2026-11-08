// W6 T1 (AC F.3): the catalog, changesets and verify.contracts readers, and the domain-type constants.
import { test, expect } from "bun:test";
import { DEFAULT_CATALOG_CFG, DEFAULT_CHANGESETS_CFG, readCatalogCfg, readChangesetsCfg } from "../src/engine/changeset-cfg";
import { CHANGESET_KINDS, CHANGESET_STATES, FINAL_CHANGESET_STATES, LEG_ROLES, LEG_STATES, LIVE_SOURCES } from "../src/engine/changeset-types";
import { DEFAULT_CONTRACTS_CFG, DEFAULT_VERIFY_CFG, readContractsCfg, readVerifyCfg } from "../src/engine/verify-cfg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";

const collect = () => { const w: string[] = []; return { w, warn: (m: string) => w.push(m) }; };

test("types: the closed sets of spec 3.1", () => {
  expect(CHANGESET_KINDS).toEqual(["additive", "breaking"]);
  expect(LEG_ROLES).toEqual(["provider", "expand", "consumer", "contract"]);
  expect(CHANGESET_STATES).toEqual(["proposed", "running", "needs_operator", "done", "cancelled", "rejected", "expired", "superseded"]);
  expect(FINAL_CHANGESET_STATES).toEqual(["done", "cancelled", "rejected", "expired", "superseded"]);
  expect(LEG_STATES).toHaveLength(10);
  expect(LIVE_SOURCES).toEqual(["belief", "probe", "release", "remote", "confirm", "none"]);
});

test("undefined gives every default of spec 13, both switches off, no warning", () => {
  const { w, warn } = collect();
  const c = readCatalogCfg(undefined, warn), s = readChangesetsCfg(undefined, warn);
  expect(c).toEqual(DEFAULT_CATALOG_CFG);
  expect(s).toEqual(DEFAULT_CHANGESETS_CFG);
  expect(c.enabled).toBe(false);
  expect(s.enabled).toBe(false);
  expect(c).toEqual({ enabled: false, file: "neo.yaml", maxBytes: 65536, maxNodes: 5000, maxDepth: 20, maxApis: 20, maxRefs: 100, readEveryMs: 300000, whatChangedDepth: 1 });
  expect(s).toEqual({
    enabled: false, maxLegs: 12, legBriefMaxChars: 8000, legSectionMaxChars: 2500, legWorkClass: "background", defaultSize: "standard",
    proposalTtlMs: 0, notLiveNoticeHours: 48, remoteReadEveryMs: 600000, proposeDeploys: true, proposeRetryMs: 600000,
    handoff: { dir: ".neo/handoffs", maxChars: 12000, contractDiffLines: 300 },
  });
  expect(readContractsCfg(undefined, warn)).toEqual(DEFAULT_CONTRACTS_CFG);
  expect(DEFAULT_CONTRACTS_CFG).toEqual({
    unavailableExits: [125, 126, 127], maxFileBytes: 2097152,
    matrix: { enabled: true, onProposal: true, maxCellsPerRun: 40, unavailableRetryMs: 1800000 },
  });
  expect(w).toEqual([]);
});

test("a non-object value is all defaults; a good value is kept", () => {
  const { w, warn } = collect();
  expect(readCatalogCfg("yes", warn)).toEqual(DEFAULT_CATALOG_CFG);
  expect(readChangesetsCfg([1], warn)).toEqual(DEFAULT_CHANGESETS_CFG);
  const c = readCatalogCfg({ enabled: true, file: "meta/neo.yaml", maxBytes: 100, whatChangedDepth: 0 }, warn);
  expect(c).toMatchObject({ enabled: true, file: "meta/neo.yaml", maxBytes: 100, whatChangedDepth: 0 });
  const s = readChangesetsCfg({ enabled: true, proposalTtlMs: 5, notLiveNoticeHours: 0, defaultSize: "big", legWorkClass: "interactive", handoff: { dir: "h", maxChars: 9 } }, warn);
  expect(s).toMatchObject({ enabled: true, proposalTtlMs: 5, notLiveNoticeHours: 0, defaultSize: "big", legWorkClass: "interactive", handoff: { dir: "h", maxChars: 9, contractDiffLines: 300 } });
  expect(w).toEqual([]);
});

test("each bad value keeps its default with exactly one warning; a bad switch never turns a feature on", () => {
  const bad: Array<[string, unknown, (w: (m: string) => void) => unknown]> = [
    ["catalog.enabled", "true", (warn) => readCatalogCfg({ enabled: "true" }, warn)],
    ["catalog.file", "/etc/neo.yaml", (warn) => readCatalogCfg({ file: "/etc/neo.yaml" }, warn)],
    ["catalog.file", "../neo.yaml", (warn) => readCatalogCfg({ file: "../neo.yaml" }, warn)],
    ["catalog.file", "http://x/neo.yaml", (warn) => readCatalogCfg({ file: "http://x/neo.yaml" }, warn)],
    ["catalog.maxBytes", 0, (warn) => readCatalogCfg({ maxBytes: 0 }, warn)],
    ["catalog.maxNodes", 1.5, (warn) => readCatalogCfg({ maxNodes: 1.5 }, warn)],
    ["catalog.whatChangedDepth", -1, (warn) => readCatalogCfg({ whatChangedDepth: -1 }, warn)],
    ["changesets.enabled", 1, (warn) => readChangesetsCfg({ enabled: 1 }, warn)],
    ["changesets.maxLegs", "12", (warn) => readChangesetsCfg({ maxLegs: "12" }, warn)],
    ["changesets.legWorkClass", "urgent", (warn) => readChangesetsCfg({ legWorkClass: "urgent" }, warn)],
    ["changesets.defaultSize", "huge", (warn) => readChangesetsCfg({ defaultSize: "huge" }, warn)],
    ["changesets.proposalTtlMs", -5, (warn) => readChangesetsCfg({ proposalTtlMs: -5 }, warn)],
    ["changesets.proposeDeploys", "no", (warn) => readChangesetsCfg({ proposeDeploys: "no" }, warn)],
    ["changesets.handoff.dir", "../out", (warn) => readChangesetsCfg({ handoff: { dir: "../out" } }, warn)],
    ["changesets.handoff.dir", "/tmp/h", (warn) => readChangesetsCfg({ handoff: { dir: "/tmp/h" } }, warn)],
    ["changesets.handoff.maxChars", 0, (warn) => readChangesetsCfg({ handoff: { maxChars: 0 } }, warn)],
    ["changesets.handoff", "x", (warn) => readChangesetsCfg({ handoff: "x" }, warn)],
    ["verify.contracts.unavailableExits", [0], (warn) => readContractsCfg({ unavailableExits: [0] }, warn)],
    ["verify.contracts.unavailableExits", [], (warn) => readContractsCfg({ unavailableExits: [] }, warn)],
    ["verify.contracts.maxFileBytes", "big", (warn) => readContractsCfg({ maxFileBytes: "big" }, warn)],
    ["verify.contracts.matrix.enabled", "yes", (warn) => readContractsCfg({ matrix: { enabled: "yes" } }, warn)],
    ["verify.contracts.matrix.maxCellsPerRun", 0, (warn) => readContractsCfg({ matrix: { maxCellsPerRun: 0 } }, warn)],
    ["verify.contracts.matrix", 5, (warn) => readContractsCfg({ matrix: 5 }, warn)],
  ];
  for (const [path, , run] of bad) {
    const { w, warn } = collect();
    const out = run(warn) as Record<string, unknown>;
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(path);
    expect(w[0]).toContain("using the default");
    if (path === "catalog.enabled") expect(out.enabled).toBe(false);
    if (path === "changesets.enabled") expect(out.enabled).toBe(false);
  }
});

test("matrix switches stay on for a bad value (their default), and the bad exit list keeps the default list", () => {
  const { w, warn } = collect();
  const c = readContractsCfg({ unavailableExits: [1, 300], matrix: { enabled: null } }, warn);
  expect(c.unavailableExits).toEqual([125, 126, 127]);
  expect(c.matrix.enabled).toBe(true);
  expect(w).toHaveLength(2);
});

test("readVerifyCfg carries the contracts block; DEFAULT_VERIFY_CFG has the default", () => {
  expect(DEFAULT_VERIFY_CFG.contracts).toEqual(DEFAULT_CONTRACTS_CFG);
  const { w, warn } = collect();
  const v = readVerifyCfg({ contracts: { maxFileBytes: 10, matrix: { onProposal: false } } }, "/tmp/neo", warn);
  expect(v.contracts.maxFileBytes).toBe(10);
  expect(v.contracts.matrix).toMatchObject({ enabled: true, onProposal: false });
  expect(readVerifyCfg(undefined, "/tmp/neo").contracts).toEqual(DEFAULT_CONTRACTS_CFG);
  expect(w).toEqual([]);
});

test("loadConfig fills catalog and changesets, both off", () => {
  const cfg = loadConfig(mkdtempSync(join(tmpdir(), "neo-cs-cfg-")));
  expect(cfg.catalog).toEqual(DEFAULT_CATALOG_CFG);
  expect(cfg.changesets).toEqual(DEFAULT_CHANGESETS_CFG);
  expect(cfg.catalog?.enabled).toBe(false);
  expect(cfg.changesets?.enabled).toBe(false);
});
