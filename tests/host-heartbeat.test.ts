import { describe, expect, test } from "bun:test";
import { DEFAULT_DEPLOY_CFG, type DeployCfg } from "../src/engine/deploy-cfg";
import type { DeployTarget, HostEntry } from "../src/engine/deploy-types";
import { createHostHeartbeat, reconcileKinds, type HostHeartbeatDeps } from "../src/engine/host-heartbeat";
import { fakeTransport, type CallResult } from "../src/engine/host-transport";
import { openLedger } from "../src/engine/ledger";
import type { ProjectRegistry } from "../src/engine/project-registry";
import { EMPTY_GRAPH } from "../src/engine/project-graph";
import { raise } from "../src/engine/attention";

const NOW = 1_000_000;
const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
const host = (name = "prod-1", env: HostEntry["env"] = "prod"): HostEntry => ({
  name, env, local: false, addresses: [], aliases: [], dockerContexts: [], kubeContexts: [], platform: "linux/amd64",
  ssh: { address: "10.0.0.5", port: 22, user: "neo-deploy", key: "/k/key", hostKey: "ssh-ed25519 AAAAhostkey" },
});
const target = (owner: "neo" | "external" = "neo"): DeployTarget => ({
  project: "shop", folder: "/work/shop", env: "prod", host: "prod-1", owner, primary: true, domains: [],
  deployedVersionPath: "/v", imageTag: "{sha7}", identity: "label", prodConfigGlobs: [],
});
const registry = (t: DeployTarget[] = [target()]): ProjectRegistry => ({
  localEnv: () => "dev", hosts: () => [host()], host: (n) => (n === "prod-1" ? host() : undefined),
  targets: (p) => t.filter((x) => x.project === p), target: (p, e) => t.find((x) => x.project === p && x.env === e),
  graph: () => EMPTY_GRAPH, primaryEnv: () => "prod", endpoints: () => ({ names: new Map(), suffixes: [], dockerContexts: new Map(), kubeContexts: new Map() }),
  resolveDomain: () => ({ kind: "unknown" }), problems: () => [],
});
const ok = (verb: string, req: unknown, data: unknown, extra: object = {}): CallResult => ({
  ok: true, res: { v: 1, ok: true, verb: verb as never, opId: (req as { opId: string }).opId, data, shim: { version: "1.2.0", build: "x" }, ...extra } as never,
});
const status = (o: Record<string, unknown> = {}) => ({
  host: "prod-1", env: "prod", platform: "linux/amd64", docker: "27.1", diskFreeMb: 50_000,
  projects: { shop: { services: [{ name: "web", repo: "r/web", image: `r/web@${D1}`, state: "running", restarts: 0 }] } },
  ops: [], locks: [], jobs: [], ...o,
});

interface Rig { hb: ReturnType<typeof createHostHeartbeat>; ledger: ReturnType<typeof openLedger>; calls: Array<{ verb: string }>; set: (s: typeof script) => void; d: HostHeartbeatDeps; state: { belief?: Record<string, string>; active: boolean; logOps: Set<string>; cfg: DeployCfg } }
let script: (verb: string, req: unknown) => CallResult = () => ({ ok: false, error: { kind: "timeout", detail: "x" } });
function rig(s: typeof script, withRow = true, reg = registry()): Rig {
  script = s;
  const ledger = openLedger(":memory:");
  if (withRow) ledger.ensureHostRow("prod-1", "prod", NOW - 10);
  const transport = fakeTransport((_h, verb, req) => script(verb, req));
  const state = { belief: { web: D1 } as Record<string, string> | undefined, active: false, logOps: new Set<string>(), cfg: { ...DEFAULT_DEPLOY_CFG, enabled: true } as DeployCfg };
  const d: HostHeartbeatDeps = {
    registry: reg, transport, ledger, cfg: () => state.cfg, now: () => NOW,
    issuedLogOps: () => state.logOps, liveBelief: () => state.belief, activeDeploy: () => state.active,
    raise: (draft) => { raise(ledger, draft, NOW); },
    reconcile: (scope, drafts) => { reconcileKinds(ledger, scope, drafts, NOW); },
  };
  return { hb: createHostHeartbeat(d), ledger, calls: transport.calls, set: (n) => { script = n; }, d, state };
}
const good = (st: unknown = status()) => (verb: string, req: unknown): CallResult => ok(verb, req, verb === "status" ? st : {});
const open = (r: Rig, kind: string) =>
  r.ledger.attentionProjects("deploy").flatMap((p) => r.ledger.attentionRows(p, "deploy")).filter((x) => x.kind === kind && x.resolvedAt === undefined);

describe("host heartbeat", () => {
  test("a host with no row gets no call", async () => {
    const r = rig(good(), false);
    await r.hb.tick();
    expect(r.calls.length).toBe(0);
  });

  test("deploy off: no call", async () => {
    const r = rig(good());
    r.state.cfg = { ...DEFAULT_DEPLOY_CFG, enabled: false };
    await r.hb.tick();
    expect(r.calls.length).toBe(0);
  });

  test("check creates the row and records host_first_check once", async () => {
    const r = rig(good(), false);
    const msg = await r.hb.check("prod-1");
    expect(r.ledger.hostRow("prod-1")?.reachable).toBe(true);
    expect(r.ledger.listEvents({ kind: "host_first_check" }).length).toBe(1);
    expect(msg).toContain("prod-1");
    await r.hb.check("prod-1");
    expect(r.ledger.listEvents({ kind: "host_first_check" }).length).toBe(1);
  });

  test("check on an unknown host calls nothing", async () => {
    const r = rig(good(), false);
    expect(await r.hb.check("nope")).toContain("unknown");
    expect(r.calls.length).toBe(0);
  });

  test("a good tick stores facts and resolves host_unreachable", async () => {
    const r = rig(() => ({ ok: false, error: { kind: "timeout", detail: "no answer" } }));
    for (let i = 0; i < 3; i++) await r.hb.tick();
    expect(open(r, "host_unreachable").length).toBe(1);
    r.set(good());
    await r.hb.tick();
    const row = r.ledger.hostRow("prod-1")!;
    expect(row).toMatchObject({ reachable: true, fails: 0, shimVersion: "1.2.0", diskFreeMb: 50_000, dockerVersion: "27.1", platform: "linux/amd64" });
    expect(open(r, "host_unreachable").length).toBe(0);
  });

  test("unreachableAfter failures raise it once; fewer do not", async () => {
    const r = rig(() => ({ ok: false, error: { kind: "timeout", detail: "no answer in 5 ms" } }));
    await r.hb.tick(); await r.hb.tick();
    expect(open(r, "host_unreachable").length).toBe(0);
    await r.hb.tick(); await r.hb.tick();
    const items = open(r, "host_unreachable");
    expect(items.length).toBe(1);
    expect(items[0]!.detail).toContain("no answer");
  });

  test("a host key failure says host key mismatch", async () => {
    const r = rig(() => ({ ok: false, error: { kind: "host_key", detail: "host key verification failed" } }));
    r.state.cfg = { ...DEFAULT_DEPLOY_CFG, enabled: true, heartbeat: { everyMs: 1, unreachableAfter: 1 } };
    await r.hb.tick();
    const [item] = open(r, "host_unreachable");
    expect(`${item!.title} ${item!.detail}`).toContain("host key mismatch");
  });

  test("a key problem raises deploy_key_problem and a good tick resolves it", async () => {
    const r = rig(() => ({ ok: false, error: { kind: "key", detail: "key has group or other permissions" } }));
    await r.hb.tick();
    expect(open(r, "deploy_key_problem").length).toBe(1);
    r.set(good());
    await r.hb.tick();
    expect(open(r, "deploy_key_problem").length).toBe(0);
  });

  test("a shim error answer or a malformed status counts as a failure", async () => {
    const r = rig((verb, req) => (verb === "version" ? ok(verb, req, {}) : ok(verb, req, { nonsense: true })));
    await r.hb.tick();
    expect(r.ledger.hostRow("prod-1")).toMatchObject({ reachable: false, fails: 1 });
    expect(r.ledger.hostRow("prod-1")?.lastError).toContain("status");
  });

  test("another host or env raises host_mismatch and stops drift analysis", async () => {
    const r = rig(good(status({ env: "staging", projects: { shop: { services: [{ name: "web", image: `r/web@${D2}`, state: "running", restarts: 0 }] } } })));
    await r.hb.tick();
    expect(open(r, "host_mismatch").length).toBe(1);
    expect(open(r, "host_drift").length).toBe(0);
    r.set(good());
    await r.hb.tick();
    expect(open(r, "host_mismatch").length).toBe(0);
  });

  const drifted = status({ projects: { shop: { services: [{ name: "web", image: `r/web@${D2}`, state: "running", restarts: 0 }] } } });

  test("drift on an owner neo target names the service and both digests", async () => {
    const r = rig(good(drifted));
    await r.hb.tick();
    const [item] = open(r, "host_drift");
    expect(item!.project).toBe("shop");
    expect(item!.detail).toContain("web");
    expect(item!.detail).toContain(D1);
    expect(item!.detail).toContain(D2);
    expect(item!.severity).toBe("normal");
  });

  test("no drift for external, none while a deploy is active, none without a belief", async () => {
    const ext = rig(good(drifted), true, registry([target("external")]));
    await ext.hb.tick();
    expect(open(ext, "host_drift").length).toBe(0);
    const act = rig(good(drifted));
    act.state.active = true;
    await act.hb.tick();
    expect(open(act, "host_drift").length).toBe(0);
    const nb = rig(good(drifted));
    nb.state.belief = undefined;
    await nb.hb.tick();
    expect(open(nb, "host_drift").length).toBe(0);
  });

  test("adopting the running digests (the live belief) resolves drift", async () => {
    const r = rig(good(drifted));
    await r.hb.tick();
    expect(open(r, "host_drift").length).toBe(1);
    r.state.belief = { web: D2 };
    await r.hb.tick();
    expect(open(r, "host_drift").length).toBe(0);
  });

  test("an unknown job op id raises host_unknown_op (high) and freezes; a known one does not", async () => {
    const r = rig(good(status({ ops: [{ opId: "d9.pull.1", verb: "pull", project: "shop", at: NOW - 5, ok: true }] })));
    await r.hb.tick();
    const [item] = open(r, "host_unknown_op");
    expect(item!.severity).toBe("high");
    expect(r.ledger.hostRow("prod-1")?.frozen).toBe(true);
    expect(r.ledger.listEvents({ kind: "host_unknown_op" }).length).toBe(1);
    await r.hb.tick();
    expect(r.ledger.listEvents({ kind: "host_unknown_op" }).length).toBe(1); // not re-recorded
  });

  test("a job op id the engine issued is not unknown", async () => {
    const r = rig(good(status({ ops: [{ opId: "d1.pull.1", verb: "pull", project: "shop", at: NOW - 5, ok: true }] })));
    const ins = r.ledger.insertProposal({
      project: "shop", folder: "/work/shop", env: "prod", host: "prod-1", kind: "deploy", manifest: {} as never, manifestHash: "h",
      proposalKey: "k", sha: "a".repeat(40), digests: {}, migrationCompat: "none", breakGlass: false, proposedBy: "t",
    }, NOW - 100);
    const id = "row" in ins ? ins.row.id : ins.existing.id;
    r.ledger.patchDeploy(id, "checking", { ops: [`d${id}.pull.1`] }, NOW);
    r.set(good(status({ ops: [{ opId: `d${id}.pull.1`, verb: "pull", project: "shop", at: NOW - 5, ok: true }] })));
    await r.hb.tick();
    expect(open(r, "host_unknown_op").length).toBe(0);
    expect(r.ledger.hostRow("prod-1")?.frozen).toBe(false);
  });

  test("a logs op id not in the engine's host_call events is unknown; a known one is not", async () => {
    const r = rig(good(status({ ops: [{ opId: "lg-12345678", verb: "logs", project: "shop", at: NOW - 5, ok: true }] })));
    r.state.logOps = new Set(["lg-12345678"]);
    await r.hb.tick();
    expect(open(r, "host_unknown_op").length).toBe(0);
    r.state.logOps = new Set();
    await r.hb.tick();
    expect(open(r, "host_unknown_op").length).toBe(1);
  });

  test("acknowledge unfreezes, records who, resolves; the same old op does not refreeze (host clock far ahead, still answered)", async () => {
    const op = { seq: 1, opId: "d9.pull.1", verb: "pull", project: "shop", at: NOW + 86_400_000, ok: true };
    const r = rig(good(status({ ops: [op], opsHead: 1, opsFloor: 1, opsCut: false })));
    await r.hb.tick();
    const msg = r.hb.acknowledge("prod-1", "neo");
    expect(msg).toContain("prod-1");
    expect(r.ledger.hostRow("prod-1")).toMatchObject({ frozen: false, ackedBy: "neo" });
    expect(r.ledger.listEvents({ kind: "host_acked" }).length).toBe(1);
    expect(open(r, "host_unknown_op").length).toBe(0);
    await r.hb.tick();
    expect(r.ledger.hostRow("prod-1")?.frozen).toBe(false);
    expect(open(r, "host_unknown_op").length).toBe(0);
    // A line after the acknowledgement is new, whatever the host clock says.
    r.set(good(status({ ops: [{ ...op, seq: 2, opId: "d9.pull.2", at: 1 }, op], opsHead: 2, opsFloor: 1, opsCut: false })));
    await r.hb.tick();
    expect(open(r, "host_unknown_op").length).toBe(1);
  });

  describe("ops cursor per host (fail closed on a window that does not reach it)", () => {
    const known = (r: Rig, n: number) => {
      const ins = r.ledger.insertProposal({
        project: "shop", folder: "/work/shop", env: "prod", host: "prod-1", kind: "deploy", manifest: {} as never, manifestHash: `h${n}`,
        proposalKey: `k${n}`, sha: "a".repeat(40), digests: {}, migrationCompat: "none", breakGlass: false, proposedBy: "t",
      }, NOW - 100);
      const id = "row" in ins ? ins.row.id : ins.existing.id;
      r.ledger.patchDeploy(id, "checking", { ops: [`d${id}.pull.1`] }, NOW);
      return { seq: n, opId: `d${id}.pull.1`, verb: "pull", project: "shop", at: NOW, ok: true };
    };
    const win = (ops: unknown[], head: number, floor: number, cut = false) => good(status({ ops, opsHead: head, opsFloor: floor, opsCut: cut }));

    test("a clean tick stores the head; a window that still reaches it stays quiet", async () => {
      const r = rig(good());
      const a = known(r, 1);
      r.set(win([a], 1, 1));
      await r.hb.tick();
      expect(r.ledger.getMeta("host_ops:prod-1")?.value).toMatchObject({ cursor: 1, head: 1 });
      const b = known(r, 2);
      r.set(win([b, a], 2, 1));
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(0);
      expect(r.ledger.getMeta("host_ops:prod-1")?.value).toMatchObject({ cursor: 2 });
    });

    test("lines rotated away after the cursor are an unknown op", async () => {
      const r = rig(good());
      r.set(win([known(r, 1)], 1, 1));
      await r.hb.tick();
      r.set(win([], 9, 6)); // seq 2..5 are gone from the disk
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(1);
      expect(r.ledger.hostRow("prod-1")?.frozen).toBe(true);
      expect(r.ledger.getMeta("host_ops:prod-1")?.value).toMatchObject({ cursor: 1, head: 9 }); // the cursor does not skip the gap
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(1); // stays open until acknowledged
    });

    test("a cut window whose oldest line is past the cursor is an unknown op; one that reaches it is not", async () => {
      const r = rig(good());
      r.set(win([known(r, 1)], 1, 1));
      await r.hb.tick();
      const later = [known(r, 5), known(r, 6)];
      r.set(win(later, 6, 1, true)); // lines 2..4 exist on the host but are not in the window
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(1);
      r.hb.acknowledge("prod-1", "neo");
      expect(open(r, "host_unknown_op").length).toBe(0);
      const more = [known(r, 7), ...later];
      r.set(win(more, 7, 1, true)); // cursor is 6 now and the window reaches seq 5 <= 7
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(0);
    });

    test("a head below the cursor (log reset) is an unknown op", async () => {
      const r = rig(good());
      r.set(win([known(r, 1), known(r, 2)].reverse(), 2, 1));
      await r.hb.tick();
      r.set(win([], 0, 1));
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(1);
    });

    test("the cursor is per host and an answer without opsHead makes no gap decision", async () => {
      const r = rig(good());
      r.set(win([known(r, 1)], 1, 1));
      await r.hb.tick();
      expect(r.ledger.getMeta("host_ops:other")).toBeUndefined();
      r.set(good(status({ ops: [] }))); // an older shim
      await r.hb.tick();
      expect(open(r, "host_unknown_op").length).toBe(0);
    });
  });

  test("acknowledge on an unknown host changes nothing", () => {
    const r = rig(good());
    expect(r.hb.acknowledge("nope", "neo")).toContain("unknown");
    expect(r.ledger.listEvents({ kind: "host_acked" }).length).toBe(0);
  });

  test("shim_outdated and host_disk_low raise at their thresholds and resolve", async () => {
    const r = rig(good(status({ diskFreeMb: 100 })));
    r.state.cfg = { ...DEFAULT_DEPLOY_CFG, enabled: true, minShimVersion: "1.10.0" };
    await r.hb.tick();
    expect(open(r, "shim_outdated").length).toBe(1);
    expect(open(r, "host_disk_low").length).toBe(1);
    r.state.cfg = { ...DEFAULT_DEPLOY_CFG, enabled: true, minShimVersion: "1.2.0" };
    r.set(good());
    await r.hb.tick();
    expect(open(r, "shim_outdated").length).toBe(0);
    expect(open(r, "host_disk_low").length).toBe(0);
  });

  test("an unreadable shim version is treated as outdated", async () => {
    const r = rig((verb, req) => ok(verb, req, verb === "status" ? status() : {}));
    r.set((verb, req) => {
      const c = ok(verb, req, verb === "status" ? status() : {});
      if (c.ok) (c.res as { shim: { version: string } }).shim.version = "banana";
      return c;
    });
    await r.hb.tick();
    expect(open(r, "shim_outdated").length).toBe(1);
  });

  test("review focus 1: a truncated status drives no drift, unknown-op or mismatch decision", async () => {
    const bad = status({ env: "staging", projects: { shop: { services: [{ name: "web", image: `r/web@${D2}`, state: "running", restarts: 0 }] } },
      ops: [{ opId: "d9.pull.1", verb: "pull", project: "shop", at: NOW - 5, ok: true }], diskFreeMb: 1 });
    const r = rig((verb, req) => ok(verb, req, verb === "status" ? bad : {}, verb === "status" ? { truncated: true } : {}));
    await r.hb.tick();
    for (const k of ["host_drift", "host_unknown_op", "host_mismatch", "host_disk_low"]) expect(open(r, k).length).toBe(0);
    expect(r.ledger.hostRow("prod-1")?.frozen).toBe(false);
    const ev = r.ledger.listEvents({ kind: "host_call" });
    expect(ev.length).toBe(1);
    expect(JSON.stringify(ev[0]!.data)).toContain("truncated");
  });

  test("a truncated status leaves existing drift and unknown-op items open", async () => {
    const r = rig(good(drifted));
    await r.hb.tick();
    expect(open(r, "host_drift").length).toBe(1);
    r.set((verb, req) => ok(verb, req, verb === "status" ? status() : {}, verb === "status" ? { truncated: true } : {}));
    await r.hb.tick();
    expect(open(r, "host_drift").length).toBe(1);
  });

  test("a throwing transport is a failure, not a crash", async () => {
    const r = rig(() => { throw new Error("boom"); });
    await r.hb.tick();
    expect(r.ledger.hostRow("prod-1")).toMatchObject({ reachable: false, fails: 1 });
  });
});
