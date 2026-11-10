// Placement uses queue/ledger facts only: no runtime config, SDK, Git or Docker fixtures.
import { expect, test } from "bun:test";
import { decideMainPlacement, type MainPlacementFacts, type MainPlacement, type MainPlacementReason } from "../src/engine/main-slots";
import { readParallelCfg } from "../src/engine/parallel-cfg";

const cfg = readParallelCfg({ checkImages: { neo: `ghcr.io/neo/checks@sha256:${"a".repeat(64)}` } }, () => {});
const facts = (patch: Partial<MainPlacementFacts> = {}): MainPlacementFacts => ({
  project: "neo", projectFolder: "/projects/neo", configuredSlots: 1,
  activeProjectRuns: 0, reservedProjectRuns: 0, activeHostRuns: 0, reservedHostRuns: 0, hostCap: 3,
  canonicalSession: "none", isQueueHead: true, exclusiveHead: false, exclusiveRunActive: false,
  ownedRetry: false, provider: "subscription", gitAvailable: true, sealedProfileAvailable: true, localExecutorAvailable: true,
  checkImageLocal: true, dockerAvailable: true, frozenChecksAvailable: true,
  paused: false, conflict: false, draining: false, cooldown: false, reserve: false,
  handoff: false, commitFinish: false, unsupported: false,
  ...patch,
});
const wait = (reason: MainPlacementReason): MainPlacement => ({ kind: "wait", reason });

test("placement preserves serial defaults and all holds", () => {
  const cases: [string, Partial<MainPlacementFacts>, MainPlacement][] = [
    ["default", {}, { kind: "canonical" }],
    ["opted in", { configuredSlots: 2 }, { kind: "worktree" }],
    ["serial active main", { activeProjectRuns: 1 }, wait("project_capacity")],
    ["serial reserved main", { reservedProjectRuns: 1 }, wait("project_capacity")],
    ["project cap", { configuredSlots: 2, activeProjectRuns: 1, reservedProjectRuns: 1 }, wait("project_capacity")],
    ["host cap", { configuredSlots: 2, activeHostRuns: 3 }, wait("host_capacity")],
    ["host reservations", { configuredSlots: 2, activeHostRuns: 2, reservedHostRuns: 1 }, wait("host_capacity")],
    ["pause", { paused: true }, wait("queue_paused")],
    ["conflict", { conflict: true }, wait("writer_conflict")],
    ["drain", { draining: true }, wait("engine_draining")],
    ["cooldown", { cooldown: true }, wait("api_cooldown")],
    ["reserve", { reserve: true }, wait("interactive_reserve")],
    ["handoff", { handoff: true }, wait("handoff")],
    ["commit finish", { commitFinish: true }, wait("commit_finish")],
    ["unsupported state", { unsupported: true }, wait("unsupported_state")],
    ["active canonical", { canonicalSession: "active" }, wait("canonical_session")],
    ["idle canonical serial reuse", { canonicalSession: "idle" }, { kind: "canonical" }],
    ["idle canonical must close before pool", { configuredSlots: 2, canonicalSession: "idle" }, wait("canonical_session")],
    ["active canonical blocks pool", { configuredSlots: 2, canonicalSession: "active" }, wait("canonical_session")],
    ["exclusive run", { configuredSlots: 2, exclusiveRunActive: true }, wait("exclusive_run")],
    ["exclusive drains workspaces", { configuredSlots: 2, exclusiveHead: true, activeProjectRuns: 1 }, wait("exclusive_drain")],
    ["exclusive drains reservations", { configuredSlots: 2, exclusiveHead: true, reservedProjectRuns: 1 }, wait("exclusive_drain")],
    ["drained exclusive", { configuredSlots: 2, exclusiveHead: true }, { kind: "canonical" }],
    ["exclusive can reuse idle canonical", { configuredSlots: 2, exclusiveHead: true, canonicalSession: "idle" }, { kind: "canonical" }],
  ];
  for (const [name, patch, expected] of cases) {
    expect(decideMainPlacement(facts(patch), cfg), name).toEqual(expected);
  }
});

test("owned retry never returns to canonical checkout", () => {
  for (const configuredSlots of [1, 2]) {
    expect(decideMainPlacement(facts({ ownedRetry: true, configuredSlots }), cfg)).toEqual({ kind: "worktree" });
    expect(decideMainPlacement(facts({ ownedRetry: true, configuredSlots, activeProjectRuns: configuredSlots }), cfg))
      .toEqual(wait("project_capacity"));
    expect(decideMainPlacement(facts({ ownedRetry: true, configuredSlots, paused: true }), cfg)).toEqual(wait("queue_paused"));
  }
  expect(decideMainPlacement(facts({ ownedRetry: true, exclusiveHead: true }), cfg)).toEqual(wait("owned_retry_exclusive"));
  expect(decideMainPlacement(facts({ ownedRetry: true, canonicalSession: "idle" }), cfg)).toEqual(wait("canonical_session"));
  expect(decideMainPlacement(facts({ ownedRetry: true, activeHostRuns: 3 }), cfg)).toEqual(wait("host_capacity"));
});

test("unsupported provider and non-Git never fall back", () => {
  for (const patch of [{ configuredSlots: 2 }, { ownedRetry: true }]) {
    for (const provider of ["codex", "gemini"] as const) {
      expect(decideMainPlacement(facts({ ...patch, provider }), cfg)).toEqual(wait("unsupported_provider"));
    }
    expect(decideMainPlacement(facts({ ...patch, gitAvailable: false }), cfg)).toEqual(wait("git_unavailable"));
  }
});

test("serial default preserves provider, non-Git, idle-session and host behavior", () => {
  for (const provider of ["subscription", "codex", "gemini"] as const) {
    expect(decideMainPlacement(facts({ provider, gitAvailable: false, sealedProfileAvailable: false,
      dockerAvailable: false, frozenChecksAvailable: false, checkImageLocal: false,
      canonicalSession: "idle", activeHostRuns: 3 }), readParallelCfg(undefined, () => {})))
      .toEqual({ kind: "canonical" });
  }
});

test("exclusive FIFO head prevents overtaking", () => {
  expect(decideMainPlacement(facts({ configuredSlots: 2, exclusiveHead: true, activeProjectRuns: 1 }), cfg))
    .toEqual(wait("exclusive_drain"));
  expect(decideMainPlacement(facts({ configuredSlots: 2, isQueueHead: false }), cfg)).toEqual(wait("fifo_head"));
  expect(decideMainPlacement(facts({ isQueueHead: false, ownedRetry: true }), cfg)).toEqual(wait("fifo_head"));
  expect(decideMainPlacement(facts({ configuredSlots: 2, exclusiveRunActive: true }), cfg)).toEqual(wait("exclusive_run"));
});

test("mandatory parallel containment and frozen check prerequisites fail closed", () => {
  const cases: [Partial<MainPlacementFacts>, MainPlacementReason][] = [
    [{ sealedProfileAvailable: false }, "sealed_profile_unavailable"],
    [{ localExecutorAvailable: false }, "local_executor_unavailable"],
    [{ dockerAvailable: false }, "docker_unavailable"],
    [{ checkImageLocal: false }, "check_image_unavailable"],
    [{ frozenChecksAvailable: false }, "frozen_checks_unavailable"],
  ];
  for (const patch of [{ configuredSlots: 2 }, { ownedRetry: true }]) {
    for (const [missing, reason] of cases) {
      expect(decideMainPlacement(facts({ ...patch, ...missing }), cfg)).toEqual(wait(reason));
    }
    expect(decideMainPlacement(facts(patch), { ...cfg, checkImages: {} })).toEqual(wait("check_image_missing"));
    expect(decideMainPlacement(facts(patch), { ...cfg, portRange: [40000, 40002] })).toEqual(wait("port_range_unavailable"));
  }
});

test("exclusive canonical work retains legacy provider and check prerequisites", () => {
  expect(decideMainPlacement(facts({ configuredSlots: 2, exclusiveHead: true, provider: "codex",
    sealedProfileAvailable: false, checkImageLocal: false, dockerAvailable: false, frozenChecksAvailable: false }),
    { ...cfg, checkImages: {} })).toEqual({ kind: "canonical" });
  expect(decideMainPlacement(facts({ configuredSlots: 2, exclusiveHead: true, reservedHostRuns: 3 }), cfg))
    .toEqual(wait("host_capacity"));
});

test("project and host counts include reservations at exact boundaries", () => {
  expect(decideMainPlacement(facts({ configuredSlots: 3, activeProjectRuns: 1, reservedProjectRuns: 1,
    activeHostRuns: 1, reservedHostRuns: 1 }), cfg)).toEqual({ kind: "worktree" });
  expect(decideMainPlacement(facts({ configuredSlots: 3, activeProjectRuns: 1, reservedProjectRuns: 2 }), cfg))
    .toEqual(wait("project_capacity"));
  expect(decideMainPlacement(facts({ configuredSlots: 3, activeHostRuns: 1, reservedHostRuns: 2 }), cfg))
    .toEqual(wait("host_capacity"));
});

test("legacy holds precede capacity and missing parallel prerequisites", () => {
  const unavailable = { configuredSlots: 2, activeProjectRuns: 2, activeHostRuns: 3,
    provider: "codex" as const, gitAvailable: false, sealedProfileAvailable: false };
  for (const [field, reason] of [["paused", "queue_paused"], ["conflict", "writer_conflict"],
    ["draining", "engine_draining"], ["cooldown", "api_cooldown"], ["reserve", "interactive_reserve"],
    ["handoff", "handoff"], ["commitFinish", "commit_finish"]] as const) {
    expect(decideMainPlacement(facts({ ...unavailable, [field]: true }), cfg)).toEqual(wait(reason));
  }
});

test("malformed capacity facts cannot grant a launch", () => {
  for (const key of ["activeProjectRuns", "reservedProjectRuns", "activeHostRuns", "reservedHostRuns"] as const) {
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(decideMainPlacement(facts({ [key]: value }), cfg)).toEqual(wait("invalid_facts"));
    }
  }
  for (const key of ["configuredSlots", "hostCap"] as const) {
    for (const value of [0, -1, 1.5, NaN, Infinity]) {
      expect(decideMainPlacement(facts({ [key]: value }), cfg)).toEqual(wait("invalid_facts"));
    }
  }
  expect(decideMainPlacement(facts({ configuredSlots: cfg.maxSlotsPerProject + 1 }), cfg)).toEqual(wait("invalid_facts"));
});

test("placement is deterministic and does not mutate facts or config", () => {
  const f = Object.freeze(facts({ configuredSlots: 2 }));
  const config = readParallelCfg({ checkImages: cfg.checkImages }, () => {});
  Object.freeze(config.portRange);
  Object.freeze(config.checkImages);
  Object.freeze(config.checkResources);
  Object.freeze(config);
  expect(decideMainPlacement(f, config)).toEqual({ kind: "worktree" });
  expect(decideMainPlacement(f, config)).toEqual({ kind: "worktree" });
});


test("sealed tools and local executor permit parallel work without an SDK shell sandbox", () => {
  expect(decideMainPlacement(facts({ configuredSlots: 2, sealedProfileAvailable: true, localExecutorAvailable: true }), cfg))
    .toEqual({ kind: "worktree" });
  expect(decideMainPlacement(facts({ sealedProfileAvailable: false, localExecutorAvailable: false }), cfg))
    .toEqual({ kind: "canonical" });
});
